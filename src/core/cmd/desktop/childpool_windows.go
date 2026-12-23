//go:build windows

package main

// 通用子窗隐藏常驻空壳池 + 「业务首帧就绪再显示（350ms 兜底）」统一调度。
//
// 设计目标：
// 1. 跳过每次打开子窗口时 CreateCoreWebView2Controller 的 120~250ms 固定开销：
//    主窗首帧完成后在空闲期后台预建 1 个隐藏 about:blank 空壳并预注入全部通用 Bind 与样式图标
//    （不执行 TrySuspend，零唤醒解冻迟滞）。任意子窗打开时直接接管该空壳、设置几何与子类化后 Navigate，
//    等当前子窗显窗完成（reveal）后再延迟 2.5s 空闲补回下一个空壳，避免补池撞上首屏渲染。
// 2. 彻底消除子窗口打开时的纯底色空白期：
//    Navigate 后不再立刻 ShowWindow，而是等前端 hideBootMask() 触发 window.childWinReady() 时
//    立即显示（正常一步出完整界面），同时挂 350ms 超时兜底防止接口慢时无响应。
// 3. 进程退出零残留：
//    主窗 WM_CLOSE 级联调用 closeChildShellPoolNow()，销毁池中未领用的隐藏空壳，
//    确保 webview 引用计数归零。

import (
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	webview "github.com/webview/webview_go"

	"qing/core/internal/uisrv"
)

const (
	childShellRefillDelay   = 2500 * time.Millisecond
	childWinShowFallbackMS  = 350 * time.Millisecond
	childShellPoolDisableEn = "QING_CHILD_POOL"
)

type childShowTiming struct {
	showWinMS int64
	focusMS   int64
	ovMS      int64
	valid     bool
}

type pooledChildShell struct {
	view     webview.WebView
	hwnd     uintptr
	theme    string
	prebound bool
}

var (
	childPoolMu        sync.Mutex
	childPoolIdle      *pooledChildShell
	childPoolUIURL     string
	childPoolClosing   int32
	childPoolWarmTok   = new(byte)
	childPoolRefillMu  sync.Mutex
	childPoolRefillTmr *time.Timer

	// childReadyMu / childReadyCbs 存放预绑定空壳的 childWinReady 回调（按 hwnd 索引），
	// 使认领空壳时无需再调用同步 COM v.Bind("childWinReady", ...)。
	childReadyMu  sync.Mutex
	childReadyCbs = map[uintptr]func(){}

	childShowTimingMu sync.Mutex
	childShowTimings  = map[uintptr]childShowTiming{}
)

func recordChildShowTiming(hwnd uintptr, showWinMS, focusMS, ovMS int64) {
	if hwnd == 0 {
		return
	}
	if showWinMS < 0 {
		showWinMS = 0
	}
	if focusMS < 0 {
		focusMS = 0
	}
	if ovMS < 0 {
		ovMS = 0
	}
	childShowTimingMu.Lock()
	childShowTimings[hwnd] = childShowTiming{
		showWinMS: showWinMS,
		focusMS:   focusMS,
		ovMS:      ovMS,
		valid:     true,
	}
	childShowTimingMu.Unlock()
}

func takeChildShowTiming(hwnd uintptr) childShowTiming {
	if hwnd == 0 {
		return childShowTiming{}
	}
	childShowTimingMu.Lock()
	t := childShowTimings[hwnd]
	delete(childShowTimings, hwnd)
	childShowTimingMu.Unlock()
	return t
}

func clearChildShowTiming(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	childShowTimingMu.Lock()
	delete(childShowTimings, hwnd)
	childShowTimingMu.Unlock()
}

func registerChildReadyCallback(hwnd uintptr, fn func()) {
	if hwnd == 0 || fn == nil {
		return
	}
	childReadyMu.Lock()
	childReadyCbs[hwnd] = fn
	childReadyMu.Unlock()
}

func clearChildReadyCallback(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	childReadyMu.Lock()
	delete(childReadyCbs, hwnd)
	childReadyMu.Unlock()
}

func triggerChildReadyCallback(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	childReadyMu.Lock()
	fn := childReadyCbs[hwnd]
	delete(childReadyCbs, hwnd)
	childReadyMu.Unlock()
	if fn != nil {
		fn()
	}
}

// setChildPoolUIURL 记录当前进程的内嵌 UI 基地址，供后台预热空壳提前注入通用开窗 Bind。
func setChildPoolUIURL(uiURL string) {
	childPoolMu.Lock()
	childPoolUIURL = uiURL
	childPoolMu.Unlock()
}

// childPoolStatus 返回通用空壳池当前的只读诊断快照（供 /api/debug/memstats 使用）。
func childPoolStatus() (ready bool, theme string, prebound bool) {
	childPoolMu.Lock()
	defer childPoolMu.Unlock()
	if childPoolIdle == nil {
		return false, "", false
	}
	return true, childPoolIdle.theme, childPoolIdle.prebound
}

// childPoolEnabled 默认开启；显式 QING_CHILD_POOL=0/false/off 可关闭用于排障对比。
func childPoolEnabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(childShellPoolDisableEn))) {
	case "0", "false", "off", "no", "disable", "disabled":
		return false
	}
	return true
}

// scheduleChildShellWarmup 预约在空闲延迟后于 UI 线程预建 1 个通用隐藏空壳。
func scheduleChildShellWarmup(mainWin webview.WebView, delay time.Duration) {
	if !childPoolEnabled() || mainWin == nil || atomic.LoadInt32(&childPoolClosing) != 0 {
		return
	}
	childPoolMu.Lock()
	hasIdle := childPoolIdle != nil
	childPoolMu.Unlock()
	if hasIdle {
		return
	}
	childPoolRefillMu.Lock()
	if childPoolRefillTmr != nil {
		childPoolRefillTmr.Stop()
	}
	childPoolRefillTmr = time.AfterFunc(delay, func() {
		if atomic.LoadInt32(&childPoolClosing) != 0 || mainWin == nil {
			return
		}
		childPoolMu.Lock()
		already := childPoolIdle != nil
		childPoolMu.Unlock()
		if already {
			return
		}
		if !beginWindowCreate(childPoolWarmTok) {
			return
		}
		enqueueWindowCreate(mainWin, childPoolWarmTok, func() {
			createPooledChildShellOnUI(mainWin)
		})
	})
	childPoolRefillMu.Unlock()
}

// createPooledChildShellOnUI 在 UI 线程创建一个隐藏 about:blank 通用空壳并挂起降内存。
func createPooledChildShellOnUI(mainWin webview.WebView) {
	if !childPoolEnabled() || atomic.LoadInt32(&childPoolClosing) != 0 {
		return
	}
	childPoolMu.Lock()
	already := childPoolIdle != nil
	uiURL := childPoolUIURL
	childPoolMu.Unlock()
	if already {
		return
	}

	tWarm := time.Now()
	theme := "dark"
	if !currentDarkTheme(true) {
		theme = "light"
	}
	setWebViewBackground(theme)

	v := webview.New(false)
	if v == nil {
		return
	}
	hwnd := uintptr(v.Window())
	if hwnd == 0 {
		v.Destroy()
		return
	}
	// 保持隐藏（QING_WEBVIEW_DEFER_SHOW=1）：先预设任务栏样式、应用图标（不刷框架）与主题边框，
	// 再预注入全部通用 Bind（不登记 windowViews、不子类化，零 timerOverlay/覆盖窗开销），
	// 认领时可跳过同步 COM 注入与重复样式设置；取消 TrySuspend 避免唤醒解冻迟滞。
	if ex, _, _ := procGetWindowLongPtrW.Call(hwnd, gwlExStyle); ex != 0 {
		procSetWindowLongPtrW.Call(hwnd, gwlExStyle, ex|wsExAppWindow)
	}
	applyWindowIconEx(hwnd, selfExePath(), false)
	applyWindowTheme(hwnd, theme != "light")
	prebound := false
	if uiURL != "" && mainWinHwnd != 0 {
		bindChildWindowControlsOnly(v, hwnd)
		bindAllWindowOpeners(v, mainWin, mainWinHwnd, uiURL, theme != "light")
		prebound = true
	}
	setWindowClassBackground(hwnd, webViewBgHex(theme))
	v.Navigate("about:blank")

	shell := &pooledChildShell{view: v, hwnd: hwnd, theme: theme, prebound: prebound}
	childPoolMu.Lock()
	if atomic.LoadInt32(&childPoolClosing) != 0 || childPoolIdle != nil {
		childPoolMu.Unlock()
		procDestroyWindow.Call(hwnd)
		v.Destroy()
		return
	}
	childPoolIdle = shell
	childPoolMu.Unlock()

	uisrv.StartupLog("child-pool", "ev", "warmed", "theme", theme, "prebound", prebound, "suspended", false, "ms", time.Since(tWarm).Milliseconds())
}

// takeChildPoolShell 从空壳池取出待认领的空壳或标记未命中原因，隔离纯状态判定以便复用与单测。
// 命中时返回 (hit, nil, "")；主题不匹配或句柄失效时返回 (nil, stale, missReason) 供调用方销毁。
func takeChildPoolShell(theme string, isAlive func(uintptr) bool) (hit *pooledChildShell, stale *pooledChildShell, missReason string) {
	if !childPoolEnabled() {
		return nil, nil, "disabled"
	}
	if atomic.LoadInt32(&childPoolClosing) != 0 {
		return nil, nil, "closing"
	}
	childPoolMu.Lock()
	shell := childPoolIdle
	childPoolIdle = nil
	childPoolMu.Unlock()

	if shell == nil || shell.view == nil || shell.hwnd == 0 {
		return nil, nil, "empty"
	}
	if isAlive != nil && isAlive(shell.hwnd) {
		// 预热空壳的 WebView2 默认底色在创建时已固定；主题不一致时丢弃重建，避免新子窗首帧错色闪烁。
		if shell.theme == "" || shell.theme == theme {
			return shell, nil, ""
		}
		return nil, shell, "theme_mismatch"
	}
	return nil, shell, "dead"
}

// acquireChildWebView 优先从通用空壳池认领一个已就绪的 WebView2 窗口（跳过建 Controller 耗时）；
// 池空或壳失效时无缝回落到 webview.New(false)。
// 补池（scheduleChildShellWarmup）不再在认领瞬间触发，改由显窗完成后延迟 2.5s 空闲补池，
// 避免新空壳创建阻塞刚打开的子窗首屏渲染。
// 返回值：view, hwnd, fromPool, prebound（已预注入通用 Bind）, missReason（未命中原因，命中为空）。
// **必须在 UI 线程调用**。
func acquireChildWebView(theme string) (webview.WebView, uintptr, bool, bool, string) {
	setWebViewBackground(theme)

	hit, stale, missReason := takeChildPoolShell(theme, func(hwnd uintptr) bool {
		alive, _, _ := procIsWindow.Call(hwnd)
		return alive != 0
	})
	if hit != nil {
		setWindowClassBackground(hit.hwnd, webViewBgHex(theme))
		return hit.view, hit.hwnd, true, hit.prebound, ""
	}
	if stale != nil {
		if missReason == "theme_mismatch" {
			procDestroyWindow.Call(stale.hwnd)
		}
		stale.view.Destroy()
	}

	v := webview.New(false)
	if v == nil {
		scheduleChildShellWarmup(mainWebView, childShellRefillDelay)
		return nil, 0, false, false, missReason
	}
	hwnd := uintptr(v.Window())
	if hwnd == 0 {
		v.Destroy()
		scheduleChildShellWarmup(mainWebView, childShellRefillDelay)
		return nil, 0, false, false, missReason
	}
	setWindowClassBackground(hwnd, webViewBgHex(theme))
	return v, hwnd, false, false, missReason
}

// invalidateChildPoolTheme 在主题切换后丢弃底色过期的隐藏空壳，并在空闲期按新主题补充。
func invalidateChildPoolTheme(theme string) {
	if atomic.LoadInt32(&childPoolClosing) != 0 || mainWebView == nil {
		return
	}
	childPoolMu.Lock()
	shell := childPoolIdle
	if shell == nil || shell.theme == theme {
		childPoolMu.Unlock()
		return
	}
	childPoolIdle = nil
	childPoolMu.Unlock()

	mainWebView.Dispatch(func() {
		if shell.hwnd != 0 {
			if alive, _, _ := procIsWindow.Call(shell.hwnd); alive != 0 {
				procDestroyWindow.Call(shell.hwnd)
			}
		}
		if shell.view != nil {
			shell.view.Destroy()
		}
		scheduleChildShellWarmup(mainWebView, childShellRefillDelay)
	})
}

// closeChildShellPoolNow 在主窗口关闭时销毁池内隐藏空壳，防止 webview 引用计数未归零导致进程残留。
func closeChildShellPoolNow() {
	atomic.StoreInt32(&childPoolClosing, 1)
	childPoolRefillMu.Lock()
	if childPoolRefillTmr != nil {
		childPoolRefillTmr.Stop()
		childPoolRefillTmr = nil
	}
	childPoolRefillMu.Unlock()

	childPoolMu.Lock()
	shell := childPoolIdle
	childPoolIdle = nil
	childPoolMu.Unlock()

	if shell == nil {
		return
	}
	if shell.hwnd != 0 {
		if alive, _, _ := procIsWindow.Call(shell.hwnd); alive != 0 {
			procDestroyWindow.Call(shell.hwnd)
		}
	}
	if shell.view != nil {
		shell.view.Destroy()
	}
}

// bindChildReadyShow 为新创建的子窗口绑定「业务首帧就绪再显示（350ms 兜底）」：
// - 必须在 v.Navigate(...) 之前调用，返回 startFallback 供 Navigate 之后立即触发兜底定时器；
// - 前端 hideBootMask() 触发 window.childWinReady() 时立刻在 UI 线程显示窗口；
// - 若页面或接口偏慢，350ms 到期自动显示窗口（此时页面 #bootMask 已就位）。
func bindChildReadyShow(v webview.WebView, hwnd uintptr, route string, tStart time.Time, acquireMS int64, fromPool, prebound bool, missReason string, showFn func()) (startFallback func()) {
	var (
		once    sync.Once
		navMu   sync.Mutex
		tNav    time.Time
		setupMS int64
	)
	reveal := func(by string) {
		once.Do(func() {
			clearChildReadyCallback(hwnd)
			tReveal := time.Now()
			doShow := func() {
				// 显窗完成后（含提前关闭路径）再预约空闲补池，彻底避开子窗首屏渲染窗口期。
				defer scheduleChildShellWarmup(mainWebView, childShellRefillDelay)
				if alive, _, _ := procIsWindow.Call(hwnd); alive == 0 {
					return
				}
				tShowStart := time.Now()
				showFn()
				tShowEnd := time.Now()
				st := takeChildShowTiming(hwnd)
				navMu.Lock()
				navAt := tNav
				sMS := setupMS
				navMu.Unlock()
				var navMS, waitMS int64
				if !navAt.IsZero() {
					navMS = tShowEnd.Sub(navAt).Milliseconds()
					waitMS = tReveal.Sub(navAt).Milliseconds()
					if waitMS < 0 {
						waitMS = 0
					}
				}
				dispMS := tShowStart.Sub(tReveal).Milliseconds()
				if dispMS < 0 {
					dispMS = 0
				}
				showMS := tShowEnd.Sub(tShowStart).Milliseconds()
				if showMS < 0 {
					showMS = 0
				}
				if missReason == "" {
					missReason = "-"
				}
				uisrv.StartupLog("child-open",
					"route", route,
					"ms", tShowEnd.Sub(tStart).Milliseconds(),
					"acqMs", acquireMS,
					"setupMs", sMS,
					"navMs", navMS,
					"waitMs", waitMS,
					"dispMs", dispMS,
					"showMs", showMS,
					"showWinMs", st.showWinMS,
					"focusMs", st.focusMS,
					"ovMs", st.ovMS,
					"pool", fromPool,
					"prebound", prebound,
					"miss", missReason,
					"by", by)
			}
			if mainWebView != nil {
				mainWebView.Dispatch(doShow)
			} else {
				doShow()
			}
		})
	}
	if prebound {
		registerChildReadyCallback(hwnd, func() {
			reveal("ready")
		})
	} else {
		v.Bind("childWinReady", func() {
			reveal("ready")
		})
	}
	return func() {
		now := time.Now()
		navMu.Lock()
		tNav = now
		setupMS = now.Sub(tStart).Milliseconds() - acquireMS
		if setupMS < 0 {
			setupMS = 0
		}
		navMu.Unlock()
		time.AfterFunc(childWinShowFallbackMS, func() {
			reveal("timeout")
		})
	}
}
