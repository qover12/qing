//go:build windows

package main

// 启动画面：WebView2 就绪并完成主界面首帧绘制之前，在主窗口正上方叠一层独立的
// WS_POPUP|WS_EX_LAYERED|WS_EX_NOACTIVATE|WS_EX_TRANSPARENT 所属分层覆盖窗，
// 由独立后台线程以 60fps 直接向 DWM 提交离屏 32bpp DIB（UpdateLayeredWindowIndirect）。
//
// 为什么不用主窗口 WM_TIMER + WM_PAINT：
// 1. webview.New 初始化 WebView2 期间主 UI 线程会间歇阻塞在 COM 调用里，WM_TIMER 被饥饿导致掉帧；
// 2. 直接在屏幕 DC 上 FillRect + BitBlt + DrawTextW 缺少整窗双缓冲，高频刷新肉眼频闪；
// 3. 分层覆盖窗可让 WebView2 子控件在其背后先显示并完成真实首帧合成，再以硬件加速 alpha 255→0 平滑淡出。

import (
	"math"
	"runtime"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"qing/core/internal/i18n"
	"qing/core/internal/uisrv"
)

const (
	wmBootScreenDone   = 0x0400 + 0x74 // WM_APP + 0x74：启动画面淡出结束，销毁分层窗（UI 线程）
	wmBootWidgetReveal = 0x0400 + 0x79 // WM_APP + 0x79：在遮罩背后显示 WebView2 子控件（UI 线程）

	bootIconDIP       = 48.0
	bootIconGapDIP    = 18.0
	bootRingDIP       = 28.0
	bootRingStrokeDIP = 2.0
	bootGapDIP        = 14.0
	bootTextDIP       = 13.5
	bootSpinMS        = 850
	bootTickMS        = 16
	bootFadeMS        = 180

	dibRGBColors  = 0      // DIB_RGB_COLORS
	biRGB         = 0      // BI_RGB
	wmPaint       = 0x000F // WM_PAINT
	transparentBk = 1      // SetBkMode(TRANSPARENT)
	fwNormal      = 400
	charsetCN     = 1 // DEFAULT_CHARSET

	dtCenter     = 0x0001
	dtVCenter    = 0x0004
	dtSingleLine = 0x0020

	wsExTransparent = 0x00000020
	ulwAlpha        = 0x00000002
	acSrcOver       = 0x00
	diNormal        = 0x0003
)

var (
	procBeginPaint               = user32.NewProc("BeginPaint")
	procEndPaint                 = user32.NewProc("EndPaint")
	procDrawTextW                = user32.NewProc("DrawTextW")
	procDrawIconEx               = user32.NewProc("DrawIconEx")
	procUpdateWindow             = user32.NewProc("UpdateWindow")
	procFindWindowExW            = user32.NewProc("FindWindowExW")
	procInvalidateRect           = user32.NewProc("InvalidateRect")
	procUpdateLayeredWindow      = user32.NewProc("UpdateLayeredWindow")
	procUpdateLayeredWindowIndir = user32.NewProc("UpdateLayeredWindowIndirect")
	procClientToScreenBoot       = user32.NewProc("ClientToScreen")
	procSetBkMode                = gdi32Ext.NewProc("SetBkMode")
	procSetTextColor             = gdi32Ext.NewProc("SetTextColor")
	procSelectObject             = gdi32Ext.NewProc("SelectObject")
	procCreateCompatibleDC       = gdi32Ext.NewProc("CreateCompatibleDC")
	procDeleteDC                 = gdi32Ext.NewProc("DeleteDC")
	procDeleteObject             = gdi32Ext.NewProc("DeleteObject")
	procCreateDIBSection         = gdi32Ext.NewProc("CreateDIBSection")
	procCreateFontW              = gdi32Ext.NewProc("CreateFontW")
	procGetTickCount64           = kernel32.NewProc("GetTickCount64")
	procDestroyWindow            = user32.NewProc("DestroyWindow")
	procSetWindowTextW           = user32.NewProc("SetWindowTextW")
)

type paintStruct struct {
	Hdc         uintptr
	FErase      int32
	RcPaint     winRect
	FRestore    int32
	FIncUpdate  int32
	RgbReserved [32]byte
}

type bitmapInfoHeader struct {
	Size          uint32
	Width         int32
	Height        int32
	Planes        uint16
	BitCount      uint16
	Compression   uint32
	SizeImage     uint32
	XPelsPerMeter int32
	YPelsPerMeter int32
	ClrUsed       uint32
	ClrImportant  uint32
}

type winSize struct {
	CX int32
	CY int32
}

type blendFunction struct {
	BlendOp             byte
	BlendFlags          byte
	SourceConstantAlpha byte
	AlphaFormat         byte
}

type updateLayeredWindowInfo struct {
	CbSize   uint32
	_pad0    uint32
	HdcDst   uintptr
	PptDst   *winPoint
	Psize    *winSize
	HdcSrc   uintptr
	PptSrc   *winPoint
	CrKey    uint32
	_pad1    uint32
	Pblend   *blendFunction
	DwFlags  uint32
	_pad2    uint32
	PrcDirty *winRect
}

var (
	bootMu             sync.Mutex
	bootActive         bool
	bootInstalledFlag  bool
	bootInstalledTheme string
	bootHwnd           uintptr
	bootCoverHwnd      uintptr
	bootBG             [3]byte
	bootTrack          [3]byte
	bootAccent         [3]byte
	bootText           [3]byte
	bootBrush          uintptr
	bootTargetX        int32
	bootTargetY        int32
	bootTargetW        int32
	bootTargetH        int32
	bootScale          float64
	bootStopCh         chan struct{}
	bootFadeCh         chan struct{}
	bootFadeOnce       sync.Once
	bootStopOnce       sync.Once
	bootClassOnce      sync.Once
)

// bootCanvas 持有仅由后台渲染线程独占访问的离屏 DIB 与 GDI 对象，
// 零锁竞争且彻底避免跨线程争抢 DC。
type bootCanvas struct {
	memDC    uintptr
	dib      uintptr
	bits     unsafe.Pointer
	w, h     int
	scale    float64
	bg       [3]byte
	track    [3]byte
	accent   [3]byte
	text     [3]byte
	label    string
	font     uintptr
	icon     uintptr
	ringCX   int
	ringCY   int
	ringIn   float64
	ringOut  float64
	ringRect winRect
}

func (c *bootCanvas) destroy() {
	if c.font != 0 {
		procDeleteObject.Call(c.font)
		c.font = 0
	}
	if c.memDC != 0 {
		procDeleteDC.Call(c.memDC)
		c.memDC = 0
	}
	if c.dib != 0 {
		procDeleteObject.Call(c.dib)
		c.dib = 0
	}
	c.bits = nil
	c.w, c.h = 0, 0
}

func (c *bootCanvas) rebuild(w, h int, scale float64) bool {
	if w <= 0 || h <= 0 {
		return false
	}
	if scale <= 0 {
		scale = 1
	}
	if c.memDC != 0 && c.w == w && c.h == h && math.Abs(c.scale-scale) < 0.01 {
		return true
	}
	if c.memDC != 0 {
		procDeleteDC.Call(c.memDC)
		c.memDC = 0
	}
	if c.dib != 0 {
		procDeleteObject.Call(c.dib)
		c.dib = 0
	}
	c.bits = nil

	memDC, _, _ := procCreateCompatibleDC.Call(0)
	if memDC == 0 {
		return false
	}
	bmi := bitmapInfoHeader{
		Size:        uint32(unsafe.Sizeof(bitmapInfoHeader{})),
		Width:       int32(w),
		Height:      int32(h), // 正值 = 自底向上 32bpp BGRA
		Planes:      1,
		BitCount:    32,
		Compression: biRGB,
	}
	var bits unsafe.Pointer
	dib, _, _ := procCreateDIBSection.Call(memDC, uintptr(unsafe.Pointer(&bmi)),
		dibRGBColors, uintptr(unsafe.Pointer(&bits)), 0, 0)
	if dib == 0 || bits == nil {
		procDeleteDC.Call(memDC)
		return false
	}
	procSelectObject.Call(memDC, dib)
	c.memDC, c.dib, c.bits = memDC, dib, bits
	c.w, c.h, c.scale = w, h, scale

	// 铺满实色主题底（AlphaFormat=0 仅使用 SourceConstantAlpha，故 GDI 绘制绝不产生透明洞）。
	buf := unsafe.Slice((*byte)(bits), w*h*4)
	b0, g0, r0 := c.bg[2], c.bg[1], c.bg[0]
	for i := 0; i < w*h; i++ {
		o := i * 4
		buf[o+0] = b0
		buf[o+1] = g0
		buf[o+2] = r0
		buf[o+3] = 255
	}

	// 居中垂直排布：应用图标 + 间距 + 旋转圆环 + 间距 + 文案。
	iconSz := int(math.Round(bootIconDIP * scale))
	if iconSz < 24 {
		iconSz = 24
	}
	ringD := bootRingDIP * scale
	outer := ringD / 2
	inner := outer - bootRingStrokeDIP*scale
	textH := bootTextDIP * scale * 1.45

	hasIcon := c.ensureIcon(iconSz)
	totalH := ringD + bootGapDIP*scale + textH
	if hasIcon {
		totalH += float64(iconSz) + bootIconGapDIP*scale
	}
	top := (float64(h) - totalH) / 2
	cx := float64(w) / 2

	curY := top
	if hasIcon {
		ix := int(math.Round(cx)) - iconSz/2
		iy := int(math.Round(curY))
		procDrawIconEx.Call(memDC, uintptr(ix), uintptr(iy), c.icon,
			uintptr(iconSz), uintptr(iconSz), 0, 0, diNormal)
		curY += float64(iconSz) + bootIconGapDIP*scale
	}

	cy := curY + outer
	c.ringCX = int(math.Round(cx))
	c.ringCY = int(math.Round(cy))
	c.ringIn = inner
	c.ringOut = outer
	pad := int(math.Ceil(outer)) + 3
	x0 := clampInt(c.ringCX-pad, 0, w)
	y0 := clampInt(c.ringCY-pad, 0, h)
	x1 := clampInt(c.ringCX+pad, 0, w)
	y1 := clampInt(c.ringCY+pad, 0, h)
	c.ringRect = winRect{Left: int32(x0), Top: int32(y0), Right: int32(x1), Bottom: int32(y1)}

	// 绘制底部文案（只画一次，后续每帧仅更新 ringRect）。
	if c.font != 0 {
		procDeleteObject.Call(c.font)
		c.font = 0
	}
	if face, err := syscall.UTF16PtrFromString("Microsoft YaHei UI"); err == nil {
		fontH := -int32(math.Round(bootTextDIP * scale))
		f, _, _ := procCreateFontW.Call(
			uintptr(uint32(fontH)), 0, 0, 0, fwNormal, 0, 0, 0,
			charsetCN, 0, 0, 0, 0,
			uintptr(unsafe.Pointer(face)))
		c.font = f
	}
	var oldFont uintptr
	if c.font != 0 {
		oldFont, _, _ = procSelectObject.Call(memDC, c.font)
	}
	procSetBkMode.Call(memDC, transparentBk)
	procSetTextColor.Call(memDC, colorRef(c.text))
	tt := int32(math.Round(curY + ringD + bootGapDIP*scale))
	span := int32(math.Ceil(textH))
	if lbl, err := syscall.UTF16PtrFromString(c.label); err == nil {
		lr := winRect{Left: 0, Top: tt, Right: int32(w), Bottom: tt + span}
		procDrawTextW.Call(memDC, uintptr(unsafe.Pointer(lbl)), ^uintptr(0),
			uintptr(unsafe.Pointer(&lr)), dtCenter|dtVCenter|dtSingleLine)
	}
	if oldFont != 0 {
		procSelectObject.Call(memDC, oldFont)
	}
	return true
}

func (c *bootCanvas) ensureIcon(size int) bool {
	if c.icon != 0 {
		return true
	}
	hInst, _, _ := procGetModuleHandle.Call(0)
	if hInst == 0 {
		return false
	}
	const appIconResID = 1
	h, _, _ := procLoadImage.Call(hInst, appIconResID, imageIcon, uintptr(size), uintptr(size), lrShared)
	c.icon = h
	return h != 0
}

func (c *bootCanvas) paintRing(start uint64) {
	if c.bits == nil || c.w <= 0 || c.h <= 0 {
		return
	}
	buf := unsafe.Slice((*byte)(c.bits), c.w*c.h*4)
	x0, y0 := int(c.ringRect.Left), int(c.ringRect.Top)
	x1, y1 := int(c.ringRect.Right), int(c.ringRect.Bottom)
	b0, g0, r0 := c.bg[2], c.bg[1], c.bg[0]
	for py := y0; py < y1; py++ {
		row := (c.h - 1 - py) * c.w * 4
		for px := x0; px < x1; px++ {
			o := row + px*4
			buf[o+0] = b0
			buf[o+1] = g0
			buf[o+2] = r0
			buf[o+3] = 255
		}
	}
	angle := -0.75 * math.Pi
	if progress := float64((startNow()-start)%bootSpinMS) / float64(bootSpinMS); progress > 0 {
		angle += progress * 2 * math.Pi
	}
	drawSpinnerRing(buf, c.w, c.h, float64(c.ringCX), float64(c.ringCY),
		c.ringIn, c.ringOut, angle, math.Pi/2, c.track, c.accent)
}

func (c *bootCanvas) present(cover uintptr, dstX, dstY int32, alpha byte, dirty *winRect) {
	if cover == 0 || c.memDC == 0 || c.w <= 0 || c.h <= 0 {
		return
	}
	ptDst := winPoint{X: dstX, Y: dstY}
	ptSrc := winPoint{X: 0, Y: 0}
	sz := winSize{CX: int32(c.w), CY: int32(c.h)}
	// AlphaFormat=0：整帧不透明 RGB + 全局 SourceConstantAlpha 硬件淡出，完全免疫 GDI alpha 归零问题。
	bf := blendFunction{
		BlendOp:             acSrcOver,
		BlendFlags:          0,
		SourceConstantAlpha: alpha,
		AlphaFormat:         0,
	}
	if dirty != nil && procUpdateLayeredWindowIndir.Find() == nil {
		info := updateLayeredWindowInfo{
			CbSize:   uint32(unsafe.Sizeof(updateLayeredWindowInfo{})),
			HdcDst:   0,
			PptDst:   &ptDst,
			Psize:    &sz,
			HdcSrc:   c.memDC,
			PptSrc:   &ptSrc,
			CrKey:    0,
			Pblend:   &bf,
			DwFlags:  ulwAlpha,
			PrcDirty: dirty,
		}
		if r, _, _ := procUpdateLayeredWindowIndir.Call(cover, uintptr(unsafe.Pointer(&info))); r != 0 {
			return
		}
	}
	procUpdateLayeredWindow.Call(
		cover, 0,
		uintptr(unsafe.Pointer(&ptDst)),
		uintptr(unsafe.Pointer(&sz)),
		c.memDC,
		uintptr(unsafe.Pointer(&ptSrc)),
		0,
		uintptr(unsafe.Pointer(&bf)),
		ulwAlpha,
	)
}

func registerBootCoverClass() uintptr {
	hInst, _, _ := procGetModuleHandle.Call(0)
	bootClassOnce.Do(func() {
		cn, err := syscall.UTF16PtrFromString("QingBootCover")
		if err != nil {
			return
		}
		wc := wndClassExW{
			CbSize:    uint32(unsafe.Sizeof(wndClassExW{})),
			WndProc:   procDefWindowProcW.Addr(),
			Instance:  hInst,
			ClassName: cn,
		}
		procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))
	})
	return hInst
}

func clientScreenRect(hwnd uintptr) (x, y, w, h int32) {
	var rc winRect
	procGetClientRect.Call(hwnd, uintptr(unsafe.Pointer(&rc)))
	pt := winPoint{X: rc.Left, Y: rc.Top}
	procClientToScreenBoot.Call(hwnd, uintptr(unsafe.Pointer(&pt)))
	return pt.X, pt.Y, rc.Right - rc.Left, rc.Bottom - rc.Top
}

// installBootScreen 在原生窗口刚创建、WebView2 尚未初始化时调用（C 回调，UI 线程）。
// 显示前一步到位完成几何、背景刷、DWM 边框主题、窗口图标、标题与自绘标题栏子类化，
// 避免 webview.New 返回后再触发多次框架重绘闪烁。
func installBootScreen(hwnd uintptr, effectiveTheme string) {
	if hwnd == 0 {
		return
	}
	bg := hexToRGB(webViewBgHex(effectiveTheme))
	track := blendRGB(bg, [3]byte{0x80, 0x80, 0x80}, 0.22)
	// 转圈弧跟随浅/深外观取中性前景色（对齐 tokens.css 的 --fg2），避免深色主题色叠深色底不可见。
	accent := [3]byte{0xb3, 0xb3, 0xb5}
	if effectiveTheme == "light" {
		accent = [3]byte{0x55, 0x57, 0x5a}
	}
	text := [3]byte{0x99, 0x99, 0x99} // --fg3

	bootMu.Lock()
	if bootHwnd != 0 && bootHwnd != hwnd {
		bootMu.Unlock()
		return
	}
	bootHwnd = hwnd
	bootBG, bootTrack, bootAccent, bootText = bg, track, accent, text
	if bootBrush != 0 {
		procDeleteObject.Call(bootBrush)
	}
	bootBrush, _, _ = procCreateSolidBrush.Call(colorRef(bg))
	bootActive = true
	bootInstalledFlag = true
	bootInstalledTheme = effectiveTheme
	bootStopCh = make(chan struct{})
	bootFadeCh = make(chan struct{})
	bootFadeOnce = sync.Once{}
	bootStopOnce = sync.Once{}
	bootMu.Unlock()

	applyMainWindowGeom(hwnd)
	setWindowClassBackground(hwnd, webViewBgHex(effectiveTheme))
	applyWindowTheme(hwnd, effectiveTheme != "light")
	applyWindowIconEx(hwnd, selfExePath(), false)
	extendClientArea(hwnd)

	mainWinHwnd = hwnd
	sw := uintptr(swShow)
	if pendingMaximize {
		sw = swMaximize
	}
	if title, err := syscall.UTF16PtrFromString("qing"); err == nil {
		procSetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(title)))
	}
	procShowWindow.Call(hwnd, sw)
	procUpdateWindow.Call(hwnd)

	// 创建所属分层覆盖窗（不加 WS_EX_TOOLWINDOW，避免触发关闭子窗连带退出 WebView2 的系统坑）。
	x, y, w, h := clientScreenRect(hwnd)
	scale := dpiScale(hwnd)
	hInst := registerBootCoverClass()
	var cover uintptr
	if cn, err := syscall.UTF16PtrFromString("QingBootCover"); err == nil {
		cover, _, _ = procCreateWindowExW.Call(
			wsExLayered|wsExNoActivate|wsExTransparent,
			uintptr(unsafe.Pointer(cn)),
			0,
			wsPopup,
			uintptr(x), uintptr(y), uintptr(w), uintptr(h),
			hwnd, 0, hInst, 0,
		)
	}

	bootMu.Lock()
	bootCoverHwnd = cover
	bootTargetX, bootTargetY, bootTargetW, bootTargetH = x, y, w, h
	bootScale = scale
	stopCh := bootStopCh
	fadeCh := bootFadeCh
	bootMu.Unlock()

	if cover != 0 {
		start := startNow()
		canvas := &bootCanvas{
			bg:     bg,
			track:  track,
			accent: accent,
			text:   text,
			label:  shellT(i18n.KeyShellBootStarting),
		}
		if canvas.rebuild(int(w), int(h), scale) {
			canvas.paintRing(start)
			canvas.present(cover, x, y, 255, nil)
		}
		procShowWindow.Call(cover, swShowNoActivate)
		go runBootAnimLoop(hwnd, cover, canvas, start, stopCh, fadeCh)
	}

	uisrv.StartupLog("boot", "bootScreen", "native-layered", "maximize", pendingMaximize)
}

// runBootAnimLoop 在独立 OS 线程上以 60fps 驱动旋转与 180ms 淡出，
// 不受主 UI 线程初始化 WebView2 阻塞影响，彻底消灭掉帧与屏闪。
func runBootAnimLoop(hwnd, cover uintptr, canvas *bootCanvas, start uint64, stopCh, fadeCh <-chan struct{}) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer canvas.destroy()

	ticker := time.NewTicker(bootTickMS * time.Millisecond)
	defer ticker.Stop()

	var (
		fading    bool
		fadeStart uint64
		lastX     int32 = math.MinInt32
		lastY     int32 = math.MinInt32
	)

	for {
		select {
		case <-stopCh:
			return
		case <-fadeCh:
			if !fading {
				fading = true
				fadeStart = startNow()
			}
		case <-ticker.C:
		}

		// 检查是否刚进入淡出阶段（非阻塞）。
		if !fading {
			select {
			case <-fadeCh:
				fading = true
				fadeStart = startNow()
			default:
			}
		}
		select {
		case <-stopCh:
			return
		default:
		}

		bootMu.Lock()
		active := bootActive && bootCoverHwnd == cover
		tx, ty, tw, th := bootTargetX, bootTargetY, bootTargetW, bootTargetH
		sc := bootScale
		bootMu.Unlock()
		if !active {
			return
		}

		alpha := byte(255)
		if fading {
			elapsed := startNow() - fadeStart
			if elapsed >= bootFadeMS {
				canvas.present(cover, tx, ty, 0, nil)
				procPostMessageW.Call(hwnd, wmBootScreenDone, 0, 0)
				return
			}
			t := float64(elapsed) / float64(bootFadeMS)
			rem := 1.0 - t
			alpha = byte(math.Round(255.0 * rem * rem))
		}

		resized := canvas.w != int(tw) || canvas.h != int(th) || math.Abs(canvas.scale-sc) >= 0.01
		moved := tx != lastX || ty != lastY
		if resized {
			if !canvas.rebuild(int(tw), int(th), sc) {
				continue
			}
		}
		canvas.paintRing(start)

		var dirty *winRect
		if !resized && !moved && !fading {
			dirty = &canvas.ringRect
		}
		canvas.present(cover, tx, ty, alpha, dirty)
		lastX, lastY = tx, ty
	}
}

// bootScreenInstalled 报告主窗是否已由 installBootScreen 完成前置几何/外观/显示初始化。
func bootScreenInstalled() (bool, string) {
	bootMu.Lock()
	defer bootMu.Unlock()
	return bootInstalledFlag, bootInstalledTheme
}

// syncBootCoverBounds 在主窗移动/缩放时同步分层覆盖窗的目标屏幕矩形。
func syncBootCoverBounds(hwnd uintptr) {
	bootMu.Lock()
	if !bootActive || bootHwnd != hwnd || bootCoverHwnd == 0 {
		bootMu.Unlock()
		return
	}
	bootMu.Unlock()

	x, y, w, h := clientScreenRect(hwnd)
	sc := dpiScale(hwnd)
	bootMu.Lock()
	bootTargetX, bootTargetY, bootTargetW, bootTargetH = x, y, w, h
	bootScale = sc
	bootMu.Unlock()
}

// showWebViewWidget 显示主窗口里的 WebView2 子控件（窗口类名 webview_widget）。
func showWebViewWidget(hwnd uintptr) {
	cls, err := syscall.UTF16PtrFromString("webview_widget")
	if err != nil {
		return
	}
	child, _, _ := procFindWindowExW.Call(hwnd, 0, uintptr(unsafe.Pointer(cls)), 0)
	if child == 0 {
		return
	}
	procShowWindow.Call(child, uintptr(swShow))
	procUpdateWindow.Call(child)
}

// revealBootWebView 请求 UI 线程在分层启动层背后显示 WebView2 子控件（可从任意 goroutine 调用）。
func revealBootWebView(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	procPostMessageW.Call(hwnd, wmBootWidgetReveal, 0, 0)
}

// fadeOutBootScreen 触发原生分层启动层的 180ms 平滑淡出（幂等，可从任意 goroutine 调用）。
func fadeOutBootScreen(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	bootMu.Lock()
	active := bootActive
	cover := bootCoverHwnd
	fadeCh := bootFadeCh
	bootMu.Unlock()
	if !active {
		return
	}
	if cover == 0 || fadeCh == nil {
		procPostMessageW.Call(hwnd, wmBootScreenDone, 0, 0)
		return
	}
	bootFadeOnce.Do(func() { close(fadeCh) })
}

// finishBootScreen 立即结束启动画面（异常/退出快路径，可从任意 goroutine 调用）。
func finishBootScreen(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	procPostMessageW.Call(hwnd, wmBootScreenDone, 0, 0)
}

// stopBootScreen 在 UI 线程收尾：停止后台渲染线程、销毁分层窗、释放画刷。
func stopBootScreen(hwnd uintptr) {
	bootMu.Lock()
	active := bootActive
	bootActive = false
	bootHwnd = 0
	cover := bootCoverHwnd
	bootCoverHwnd = 0
	brush := bootBrush
	bootBrush = 0
	stopCh := bootStopCh
	bootStopCh = nil
	bootFadeCh = nil
	bootMu.Unlock()

	if stopCh != nil {
		bootStopOnce.Do(func() { close(stopCh) })
	}
	if cover != 0 {
		procDestroyWindow.Call(cover)
	}
	if brush != 0 {
		procDeleteObject.Call(brush)
	}
	if active {
		procInvalidateRect.Call(hwnd, 0, 0)
	}
}

// paintBootScreen 仅为主窗底层填充与启动画面一致的主题纯色底（防止分层窗销毁或拖动间隙露底）。
func paintBootScreen(hwnd, hdc uintptr) {
	bootMu.Lock()
	active := bootActive
	brush := bootBrush
	bootMu.Unlock()
	if !active || brush == 0 {
		return
	}
	var rc winRect
	procGetClientRect.Call(hwnd, uintptr(unsafe.Pointer(&rc)))
	procFillRect.Call(hdc, uintptr(unsafe.Pointer(&rc)), brush)
}

func bootScreenOwns(hwnd uintptr) bool {
	bootMu.Lock()
	defer bootMu.Unlock()
	return bootHwnd != 0 && hwnd == bootHwnd
}

func bootScreenActive() bool {
	bootMu.Lock()
	defer bootMu.Unlock()
	return bootActive
}

func startNow() uint64 {
	v, _, _ := procGetTickCount64.Call()
	return uint64(v)
}

// drawSpinnerRing 在 BGRA（自底向上）缓冲上画抗锯齿圆环：整圈轨道 + 高亮旋转弧。
func drawSpinnerRing(buf []byte, w, h int, cx, cy, inner, outer, startRad, sweep float64, track, accent [3]byte) {
	const twoPi = 2 * math.Pi
	r := outer + 1
	x0, x1 := clampInt(int(cx-r), 0, w), clampInt(int(cx+r)+1, 0, w)
	y0, y1 := clampInt(int(cy-r), 0, h), clampInt(int(cy+r)+1, 0, h)
	for py := y0; py < y1; py++ {
		dy := float64(py) + 0.5 - cy
		row := (h - 1 - py) * w * 4
		for px := x0; px < x1; px++ {
			dx := float64(px) + 0.5 - cx
			d := math.Hypot(dx, dy)
			cov := math.Min(outer-d, d-inner) + 0.5
			if cov <= 0 {
				continue
			}
			if cov > 1 {
				cov = 1
			}
			arc := false
			rel := math.Atan2(dy, dx) - startRad
			for rel < 0 {
				rel += twoPi
			}
			for rel >= twoPi {
				rel -= twoPi
			}
			if rel < sweep {
				arc = true
				if e := math.Min(rel, sweep-rel) * d; e < 1 {
					cov *= e
				}
			}
			c := track
			if arc {
				c = accent
			}
			o := row + px*4
			buf[o+0] = byte(float64(buf[o+0])*(1-cov) + float64(c[2])*cov)
			buf[o+1] = byte(float64(buf[o+1])*(1-cov) + float64(c[1])*cov)
			buf[o+2] = byte(float64(buf[o+2])*(1-cov) + float64(c[0])*cov)
			buf[o+3] = 255
		}
	}
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func hexToRGB(s string) [3]byte {
	var out [3]byte
	if len(s) != 6 {
		return out
	}
	for i := 0; i < 3; i++ {
		hi := hexDigit(s[i*2])
		lo := hexDigit(s[i*2+1])
		if hi < 0 || lo < 0 {
			return [3]byte{}
		}
		out[i] = byte(hi<<4 | lo)
	}
	return out
}

func hexDigit(c byte) int {
	switch {
	case c >= '0' && c <= '9':
		return int(c - '0')
	case c >= 'a' && c <= 'f':
		return int(c-'a') + 10
	case c >= 'A' && c <= 'F':
		return int(c-'A') + 10
	}
	return -1
}

func blendRGB(bg, fg [3]byte, alpha float64) [3]byte {
	var out [3]byte
	for i := 0; i < 3; i++ {
		out[i] = byte(float64(bg[i])*(1-alpha) + float64(fg[i])*alpha + 0.5)
	}
	return out
}

func colorRef(c [3]byte) uintptr {
	return uintptr(c[0]) | uintptr(c[1])<<8 | uintptr(c[2])<<16
}

func dpiScale(hwnd uintptr) float64 {
	if dpi, _, _ := procGetDpiForWindow.Call(hwnd); dpi != 0 {
		return float64(dpi) / 96
	}
	return 1
}
