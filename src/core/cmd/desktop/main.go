// Command desktop 是 Windows 绿色版入口。
//
// 编译后为单个 exe：双击即启动抓包内核，并在原生窗口中打开界面
// （Windows 上使用系统自带的 WebView2 渲染，无需浏览器、无需外部依赖）。
//
// 交叉编译（在 Linux 上产出 Windows exe）：
//
// GOOS=windows GOARCH=amd64 CGO_ENABLED=1 \
// CC=x86_64-w64-mingw32-gcc CXX=x86_64-w64-mingw32-g++ \
// go build -ldflags "-H windowsgui -s -w" -o qing.exe ./cmd/desktop
//
// 说明：-H windowsgui 让程序成为无控制台的 GUI 程序（不弹黑框）。
package main

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	webview "github.com/webview/webview_go"

	"qing/core/internal/certmgr"
	"qing/core/internal/i18n"
	"qing/core/internal/proxy"
	"qing/core/internal/tun"
	"qing/core/internal/uisrv"
	"qing/core/internal/webprofile"
)

const (
	proxyAddr = ":9000"
	// UI/管理 API 首选监听地址。绑定所有网卡（":9001"），
	// 供手机通过局域网打开「证书二维码」页面（/cert）下载根 CA；
	// 非本机来源由 uisrv 的局域网白名单中间件限制，只能访问证书页与证书下载。
	// 若 9001 被其他进程占用或发生双栈分裂/回环劫持，StartUIServer 会自动顺延至空闲端口。
	uiListenAddr = ":9001"
)

// mainWebView 是主窗口的 WebView 实例。
// 子窗口（脚本列表 / 编辑器 / 模板）里也要打开同族子窗口 —— webview 的创建必须调度到
// 主窗实例所在的 UI 线程，所以统一从这里取（见 bpwindows_windows.go 的 childWin.create）。
var mainWebView webview.WebView

// uiServerRef 是后端 Server 的全局引用，供「运行期才需要读配置」的窗口回调使用
// （例如子窗口之间互开时现取当前主题）。在 main 里、任何窗口 Bind 之前赋值。
var uiServerRef *uisrv.Server

// mainWindowHwnd 记录主窗口原生句柄，供外部文件热启动 Named Pipe 回调主动恢复并置前主窗。
var mainWindowHwnd atomic.Uintptr

// currentDarkTheme 返回当前生效主题是否为深色。
// fallback 用于 Server 还没就绪的极端早期路径，保持调用方原来的判断结果。
func currentDarkTheme(fallback bool) bool {
	if uiServerRef == nil {
		return fallback
	}
	return uiServerRef.EffectiveThemeOrDefault() != "light"
}

func main() {
	// --prewarm：仅用于让本地安全软件完成对新构建二进制的一次性扫描预热。
	// 部分安全软件对首次运行的二进制会在进程创建前同步扫描阻塞数秒，
	// 构建发布后空跑一次该参数即可避免首次正式启动时的冷启动延迟。
	// 必须放在最前面：不写启动日志、不进单实例、不建窗口、不碰系统代理。
	if len(os.Args) > 1 && os.Args[1] == "--prewarm" {
		return
	}
	// --tun-helper：由主程序按需弹 UAC 拉起的无界面提权子进程，仅持有 Wintun 驱动与路由表。
	// 必须早于单实例保护、AppModel 接力与 WebView2 初始化。
	if tun.RunTUNHelper(os.Args[1:]) {
		return
	}
	// 提前从配置文件读取语言设置，供单实例提示、原生启动屏与早期报错对话框使用，避免闪系统语言。
	if bootLocale := initialEffectiveLocale(certsDir()); bootLocale != "" {
		i18n.SetActiveLocale(bootLocale)
	}
	// 提前解析外部传入的抓包文件路径（资源管理器「打开方式」/ CLI）。
	extPaths := parseExternalOpenArgs(os.Args[1:])
	// 重复双击快速探活：如果已有实例运行，先经 Named Pipe 转发外部文件路径（如有），
	// 再把旧主窗带到前台并退出，避免再走一遍 AppModel COM 激活接力。
	if singleInstanceAlreadyRunning() {
		if len(extPaths) > 0 && forwardExternalOpenPaths(extPaths) {
			return
		}
		notifyAlreadyRunning()
		return
	}
	// AppModel 激活接力：本机已注册 Sparse Package 且直接双击本体 exe 时，
	// 通过 IApplicationActivationManager 以包身份重新激活自身并立刻退出，
	// 让 WebView2 全家桶全部继承包身份并在任务管理器中收纳进 qing 主分组。
	// 未注册的普通绿色版机器会直接跳过，零副作用。
	if tryRelaunchAsPackagedApp() {
		return
	}
	t0 := time.Now()
	uisrv.StartupLog("boot-start")
	// A20 单实例保护：必须是**第一条**语句 —— 早于证书管理器、抓包内核、
	// 以及任何系统代理动作。理由见 singleinstance_windows.go 的详细说明：
	// 第二个实例自己起不来却会照常走完启动流程，并在退出时把第一个实例设好的
	// 系统代理清掉（用户表现为「关掉多出来的窗口，抓包就断了」）。
	if singleInstanceTaken() {
		if len(extPaths) > 0 && forwardExternalOpenPaths(extPaths) {
			return
		}
		notifyAlreadyRunning()
		return
	}
	// 首实例拿到互斥体后立刻开启 Named Pipe 监听（早于 WebView2 初始化），
	// 接住资源管理器多选文件并发拉起的次实例路径或跨权限置前请求，并由首实例自行置前主窗。
	stopExtPipe := startExternalOpenPipeServer(func(paths []string) {
		if len(paths) > 0 {
			uisrv.StartupLog("ext-open", "n", len(paths))
			uisrv.EnqueueExternalOpenFiles(paths)
		}
		bringMainWindowToFront(mainWindowHwnd.Load())
	})
	defer stopExtPipe()
	// 携带外部文件冷启动：本次强制抑制自动调试（不改持久化配置），路径先入队待前端消费。
	if len(extPaths) > 0 {
		uisrv.StartupLog("ext-open", "mode", "cold", "n", len(extPaths))
		uisrv.SuppressAutoDebugOnNextLaunch()
		uisrv.EnqueueExternalOpenFiles(extPaths)
	}
	// 单实例检查通过后再接管崩溃输出，避免重复实例抢写或误报 crash-prev。
	uisrv.InitCrashLog()
	uisrv.ApplyDefaultMemLimit()
	// 进程树护栏：将当前进程纳入带 KILL_ON_JOB_CLOSE 的 Win32 Job Object，
	// 确保 qing 崩溃或被任务管理器强杀时，WebView2 全家桶及残留子进程全部随内核自动清理。
	// 必须在 webview.New 与后台 goroutine 之前完成；失败仅记日志、不阻断启动。
	if err := installProcessJobGuard(); err != nil {
		uisrv.StartupLog("job-object", "ok", false, "err", err.Error())
	} else {
		uisrv.StartupLog("job-object", "ok", true)
	}

	// 让 webview 创建的窗口**不要自动显示**，改由我们摆好几何、页面内容就绪后
	// 再显示（见 third_party/webview_go/libs/webview/include/webview.h 的
	// QING_WEBVIEW_DEFER_SHOW 补丁）。必须在任何 webview.New 之前设置。
	//
	// 不这么做的话：webview 创建窗口时先设 640×480 并 ShowWindow+UpdateWindow
	// （同步画一帧），用户会看到「先闪一个小窗，再跳到目标大小/位置」。
	_ = os.Setenv("QING_WEBVIEW_DEFER_SHOW", "1")

	// 同理，WebView2 子控件也先别显示：主窗口先自绘启动画面，等页面首帧
	// （页面自带同款 #bootMask）画上来再显示控件 —— 交接处两帧画面一致，
	// 不会出现「圆环消失几十毫秒」的空档（见 bootscreen_windows.go）。
	// 只对主窗口生效：New 返回后立刻改回 0，子窗口照旧由库自动显示。
	_ = os.Setenv("QING_WEBVIEW_DEFER_WIDGET", "1")

	// 证书目录：绿色软件放在 exe 同级的 certs 目录
	certDir := certsDir()

	// ============ 后端初始化（后台 goroutine）============
	// 把「证书管理器 → MITM 内核 → 配置装载 → UI 服务 → 残留代理清理/初始监听 →
	// 端口就绪」整段搬进后台 goroutine，与主线程随后的 webview.New(false) 重叠 ——
	// webview.New 内部同步泵消息直到 WebView2 就绪（冷启动可达 10s+），
	// 这段等待正是被重叠的对象。改造前是「后端全部跑完才 webview.New」的串行结构。
	//
	// 约定：goroutine 内**绝不** fatal/os.Exit（会在子 goroutine 里退出，且可能持有锁）；
	// 所有错误经 buffered channel 回传，由主线程汇合后统一 fatal。
	// 各阶段时刻在 goroutine 内取 time.Since(t0)，随结果一起回传供启动日志使用。
	type backendResult struct {
		api        *uisrv.Server
		uiURL      string
		uiPort     int
		uiFallback bool
		err        error
		tCert      int64
		tProxyNew  int64
		tLoads     int64
		tUisrvNew  int64
		tRecover   int64
		tListen    int64
		tUIServer  int64
		tWaitReady int64
		tDone      int64 // 后端 goroutine 全部完成时刻（相对 t0，ms）
	}
	// 提前注册桌面壳诊断指标，避免后端 HTTP 端口先于 WebView2 初始化就绪期间 /api/debug/memstats 缺少 extra.desktop。
	uisrv.RegisterMemStatsProvider("desktop", desktopMemStats)
	ch := make(chan backendResult, 1)
	go func() {
		var r backendResult

		// 1) 启动证书管理器
		cm, err := certmgr.NewManager(certDir)
		if err != nil {
			r.err = fmt.Errorf("%s: %w", shellT(i18n.KeyShellErrCertInitFail, "err", err), err)
			ch <- r
			return
		}
		r.tCert = time.Since(t0).Milliseconds()

		// 2) 启动 MITM 抓包内核并并发加载各独立规则/配置文件（有依赖关系的两组保持串行）。
		srv := proxy.New(proxyAddr, cm)
		r.tProxyNew = time.Since(t0).Milliseconds()
		srv.StartHostsWatch("", 0)
		var loadWG sync.WaitGroup
		runLoad := func(fn func()) {
			loadWG.Add(1)
			go func() {
				defer loadWG.Done()
				fn()
			}()
		}
		// LoadRewriteConfig 依赖 LoadRules 先装载 s.rules；LoadExtConfig 依赖 LoadExtRules。
		runLoad(func() {
			srv.LoadRules()
			srv.LoadRewriteConfig()
		})
		runLoad(func() { srv.LoadBreakpoints() })
		runLoad(func() { srv.LoadGatewayConfig() })
		runLoad(func() { srv.LoadThrottleConfig() })
		runLoad(func() { srv.LoadReverseProxyConfig() })
		runLoad(func() {
			srv.LoadExtRules()
			srv.LoadExtConfig()
		})
		runLoad(func() {
			srv.LoadAIConfig()
			srv.LoadAIChanges()
		})
		runLoad(func() { srv.LoadDevices() })
		runLoad(func() { srv.InitAutoHL() })
		loadWG.Wait()
		r.tLoads = time.Since(t0).Milliseconds()

		// 3) 启动内嵌 UI + 管理 API（同一端口，UI 与 API 同源）
		api := uisrv.New(srv, cm, uisrv.Config{
			ProxyType:   "http",
			ListenIP:    "127.0.0.1",
			Port:        9000,
			AutoDecrypt: true,   // 默认开启自动解密
			Theme:       "dark", // 默认深色（可在设置中改为浅色/跟随系统）
			// 需求3：是否启动即抓包由「自动调试」决定（默认关闭）。
			// 这里的 Capturing 只是"无配置文件时"的初值，New 会按 autoDebug 覆盖。
			Capturing:            false,
			AutoDebug:            false,
			EnforceCertTrustGate: true,
		})
		r.tUisrvNew = time.Since(t0).Milliseconds()
		// 「另存为」桥：桌面壳有窗口线程 ⇒ 注册系统对话框实现；
		// 无窗口内核（cmd/core）不注册 ⇒ /api/savefile 回 501（前端提示「仅桌面版支持导出」）。
		uisrv.SetSaveFileHook(newSaveFileHook())
		// 「打开文件」桥：导入会话文件时用系统对话框（可多选），同 savefile 同构。
		uisrv.SetOpenFileHook(newOpenFileHook())
		// 「在资源管理器中定位」桥：导出成功后 toast 的「打开文件夹」。
		uisrv.SetRevealHook(newRevealHook())
		// 「选择文件夹 / 文件」桥：设置里的路径输入点一下就选。
		// 与上面两个同构：桌面壳注册实现，无窗口内核不注册 ⇒ 501 ⇒ 前端不画按钮。
		uisrv.SetPickHook(newPickHook())
		// 「界面字体」枚举桥：设置里可选本机系统字体（GDI 枚举，
		// 见 fontlist_windows.go）。同构：内核/浏览器模式不注册 ⇒ 501 ⇒ 前端回退精选列表。
		uisrv.SetFontListHook(newFontListHook())
		// 代理端口直连入口：手机访问 http://<抓包IP>:<抓包端口>/ 直接回证书安装页
		srv.SetDirectHandler(api.CertPortalHandler())
		// 0) 启动兜底（jfix4/jfix6）：仅清理「指向上次抓包端口」的残留系统代理——
		// 这通常是进程崩溃来不及执行 Shutdown 留下的（ProxyEnable=1 但端口已死，
		// WebView2 启动后会整体断网）。必须按持久化端口精确匹配：FlClash 等常驻
		// 代理也指向本机（如 127.0.0.1:7890），宽松清理会把它误清导致用户断网。
		//
		// jfix6：额外传入配置里的 listenIP。原实现只认「当前网卡 IP」，
		// 配置的监听 IP（如 192.168.1.100）一旦不再是本机网卡地址，残留代理就认不出来、
		// 清不掉，于是界面首屏被导去死端口 → 一启动就白屏/报错。
		//
		// （P2-2）改为走 api.RecoverStaleSystemProxy：优先用「上次写进注册表的原文」
		// 精确认领。旧路径只在"那个端口上没人监听"时才清，端口一旦被无关程序占用，
		// 残留就永远清不掉。精确匹配不看端口存活，且对不上时仍退回旧判据，行为不倒退。
		// （清理逻辑整体收敛到 uisrv 内，本文件不再直接依赖 sysops。）
		//
		// 提速（本轮）：该步骤移出关键路径 —— 它是冷启动第二耗时项（实测约 1.9s），
		// 现在与 webview.New 的 WebView2 就绪等待重叠，不再串行拖慢首屏。
		api.RecoverStaleSystemProxy()
		r.tRecover = time.Since(t0).Milliseconds()
		// 先起管理端口并立即预编译主窗首页 HTML 与 CSS/JS Bundle，使 WebView2 导航命中纯内存缓存；
		// 自动调试开启时的代理监听与系统代理写入并行在后台落完，不再阻塞首页加载。
		bind, berr := api.StartUIServer(uiListenAddr, true)
		if berr != nil {
			r.err = fmt.Errorf("%s", shellT(i18n.KeyShellErrUiStartFail, "err", berr))
			ch <- r
			return
		}
		r.uiURL = bind.LocalURL
		r.uiPort = bind.Port
		r.uiFallback = bind.Fallback
		r.tUIServer = time.Since(t0).Milliseconds()
		r.tWaitReady = r.tUIServer
		go api.PrewarmMainHTML()
		go func() {
			api.ApplyInitialListen()
			api.StartAIScheduler()
		}()
		r.tListen = time.Since(t0).Milliseconds()

		r.api = api
		r.tDone = time.Since(t0).Milliseconds()
		ch <- r
	}()

	// ============ 主线程：WebView2 环境准备 ============
	// 以下三件事配置 WebView2 的运行环境 / 用户数据目录，**必须在 webview.New 之前**、
	// 且必须在主线程完成（环境变量要被 webview.New 同步泵消息阶段创建的浏览器进程继承）。
	// 4a) 让 WebView2 完全不走系统代理（详见 disableWebViewProxy 的说明）。
	disableWebViewProxy()
	// 4a-2) 让 WebView2 的首屏底色跟随当前主题。
	// 不这么做的话，深色主题下窗口显示那一瞬间会「黑 → 白 → 深色内容」闪一下
	// （见 third_party 的 QING_WEBVIEW_BG 补丁）。同样必须在 New 之前设置。
	//
	// 注意：此刻后端 goroutine 才刚起步、api 尚未构建，因此这里用 initialEffectiveTheme
	// 直接读配置，语义与 api.EffectiveThemeOrDefault 的启动态一致（见该函数注释）。
	bootTheme := initialEffectiveTheme(certDir)
	setWebViewBackground(bootTheme)
	// 主窗 WebView2 背景先透明：控件刚显示、页面还没画出第一帧时，
	// 让下面自绘的启动画面继续可见，避免露一帧空白。
	_ = os.Setenv("QING_WEBVIEW_BG_ALPHA", "0")
	// 4a-3) 启动画面：不再起独立 splash 小窗，改成「主窗口提前显示 + 客户区自绘」。
	// 回调在 webview_create 内部、原生窗口刚创建时执行（此时 WebView2 还没初始化，
	// 但 embed 会同步泵消息，所以自绘与定时器都正常）。先摆几何再显示，
	// 用户看到的第一帧就是记忆里的大窗口；画面与页面 #bootMask 同款。
	webview.SetWindowCreatedHandler(func(hwnd uintptr) {
		installBootScreen(hwnd, bootTheme)
	})
	tSplash := time.Since(t0).Milliseconds()
	// 4b) 创建窗口前先「认领」旧的 WebView2 用户数据目录：
	// webview 按 exe 文件名生成该目录（%APPDATA%\<exe名>），改名后新目录是空的，
	// 用户的历史批次/列宽/布局等 localStorage 会读不到（文件其实还在旧目录里）。
	adoptWebViewProfile()

	// 4c) 打开原生窗口（WebView2）—— 与上面的后端 goroutine **并发**执行。
	// webview.New 内部同步泵消息直到 WebView2 就绪；这段时间后端初始化在并行跑。
	w := webview.New(false)
	mainWebView = w
	// 主窗之后才创建的子窗口照旧不透明。
	_ = os.Setenv("QING_WEBVIEW_BG_ALPHA", "255")
	// 主窗口的子控件已按上面的开关延后显示；后续窗口照旧自动显示。
	_ = os.Setenv("QING_WEBVIEW_DEFER_WIDGET", "0")
	tWebviewNew := time.Since(t0).Milliseconds()
	// 4c-1) 上报「关闭 WebView2 自动填充」的结果（见 third_party/webview_go 的
	// disable_autofill 补丁）。壳层是无控制台的 windowsgui，log.Printf 会被丢弃，
	// 所以走 startup.log 这个已有出口 —— 否则真机上无从判断该设置到底生效没有。
	// bit0=常规自动填充已关（消除 Edge「保存的信息」下拉），bit1=密码回填已关。
	// state=-1 表示非 Windows 后端或窗口未创建；0 表示老运行时取不到接口。
	afState := webview.AutofillState()
	uisrv.StartupLog("webview2-autofill",
		"state", afState, "general", afState&1 != 0, "password", afState&2 != 0)
	// ：抹掉浏览器痕迹的回读结果（见 third_party/webview_go 的
	// strip_browser_traces / recheck_browser_traces 补丁）。
	// ⚠ 这里记的是**导航前**的值；官方文档说这类设置在 NavigationStarting 之后
	// 要到下次顶层导航才生效 ⇒ 真值看 firstPaint 钩子里那次（phase=post-nav）。
	btPre := webview.BrowserTracesState()
	uisrv.StartupLog("webview2-traces", "phase", "pre-nav", "state", btPre,
		"ctxMenuOff", btPre&1 != 0, "errPageOff", btPre&2 != 0,
		"accelOff", btPre&4 != 0, "zoomOff", btPre&8 != 0,
		"pinchOff", btPre&16 != 0, "swipeOff", btPre&32 != 0)
	defer w.Destroy()
	hwnd := uintptr(w.Window())
	mainWindowHwnd.Store(hwnd)

	// ============ 汇合后端 ============
	// webview.New 返回后等待后端 goroutine 结束；错误统一在主线程 fatal（先销毁窗口）。
	be := <-ch
	tJoin := time.Since(t0).Milliseconds()
	if be.err != nil {
		finishBootScreen(hwnd)
		w.Destroy()
		showFatalError(shellT(i18n.KeyShellErrBackendStartFail), be.err)
		return
	}
	api := be.api
	uiURL := be.uiURL
	uiServerRef = api
	setChildPoolUIURL(uiURL)
	api.SetOnLocaleChange(func(effective string) {
		syncAllChildTitles(effective)
	})
	uisrv.SetBreakpointPrewarmHook(func(wantReq, wantResp bool) {
		syncBreakpointPrewarm(w, hwnd, uiURL, wantReq, wantResp)
	})
	api.SetBreakpointPendingHook(func(phase string, count int, flowID, ruleName string) {
		notifyBreakpointHit(w, hwnd, uiURL, phase, count)
	})

	// 启动画面交接（单层零闪淡出）：
	// 1) bootMaskHidden：网页已撤掉 #bootMask，先在分层启动窗背后显示 webview_widget 解除 rAF 节流，
	//    同时设 250ms 兜底防 rAF 异常延迟；
	// 2) mainReady：主界面经两帧 rAF 确认像素已提交合成器，立即触发原生启动层 180ms 平滑淡出；
	// 3) 10s 终极兜底：仅防前端脚本致命崩溃导致启动层残留，不再 2.5s 提前腰斩正常启动。
	var (
		mainFirstPaintOnce sync.Once
		revealWidgetOnce   sync.Once
		fadeOutOnce        sync.Once
	)
	triggerReveal := func(reason string) {
		revealWidgetOnce.Do(func() {
			uisrv.StartupLog("boot", "widgetRevealBy", reason)
			revealBootWebView(hwnd)
			time.AfterFunc(250*time.Millisecond, func() {
				fadeOutOnce.Do(func() {
					uisrv.StartupLog("boot", "splashFadeBy", "reveal-fallback-250ms")
					fadeOutBootScreen(hwnd)
				})
			})
		})
	}
	triggerFadeOut := func(reason string) {
		triggerReveal(reason)
		fadeOutOnce.Do(func() {
			uisrv.StartupLog("boot", "splashClosedBy", reason)
			fadeOutBootScreen(hwnd)
		})
	}
	uisrv.SetBootHook(func(_ string, marks map[string]float64) {
		if _, ok := marks["firstPaint"]; ok {
			mainFirstPaintOnce.Do(func() {
				w.Dispatch(func() {
					w.Eval("window.__qingStaleHover && window.__qingStaleHover()")
				})
				bt := webview.BrowserTracesState()
				uisrv.StartupLog("webview2-traces", "phase", "post-nav", "state", bt,
					"ctxMenuOff", bt&1 != 0, "errPageOff", bt&2 != 0,
					"accelOff", bt&4 != 0, "zoomOff", bt&8 != 0,
					"pinchOff", bt&16 != 0, "swipeOff", bt&32 != 0)
				go func() {
					time.Sleep(400 * time.Millisecond)
					api.PrewarmChildHTMLs()
				}()
				scheduleChildShellWarmup(w, 1200*time.Millisecond)
				wantReq, wantResp := api.BreakpointPrewarmNeeds()
				scheduleStartupBreakpointPrewarm(w, hwnd, uiURL, wantReq, wantResp)
			})
		}
		if _, ok := marks["bootMaskHidden"]; ok {
			triggerReveal("bootMaskHidden")
		}
		if _, ok := marks["mainReady"]; ok {
			triggerFadeOut("mainReady")
		}
	})
	time.AfterFunc(10*time.Second, func() { triggerFadeOut("fallback-10s") })

	bootPrepped, bootPreppedTheme := bootScreenInstalled()
	effectiveTheme := api.EffectiveThemeOrDefault()
	if !bootPrepped {
		w.SetTitle("qing")
		restoreMainWindowGeom(w, hwnd)
		setWindowClassBackground(hwnd, webViewBgHex(effectiveTheme))
	} else if effectiveTheme != bootPreppedTheme {
		setWindowClassBackground(hwnd, webViewBgHex(effectiveTheme))
	}

	// 自定义标题栏：绑定窗口控制函数（必须在 Navigate 之前完成 Bind）。
	setupWindowControls(w, hwnd)

	// 统一绑定全部独立窗口打开与断点激活函数（必须在 Navigate 之前 Bind）。
	bindAllWindowOpeners(w, w, hwnd, uiURL, effectiveTheme != "light")
	tBinds := time.Since(t0).Milliseconds()

	w.Navigate(uiURL + "/")
	tNav := time.Since(t0).Milliseconds()

	showMainWindow(hwnd)
	tShow := time.Since(t0).Milliseconds()

	uisrv.StartupLog("boot",
		"total", time.Since(t0).Milliseconds(),
		"backendDone", be.tDone, "webviewNew", tWebviewNew, "join", tJoin,
		"binds", tBinds, "nav", tNav, "show", tShow,
		"bootScreen", tSplash,
		"cert", be.tCert, "proxyNew", be.tProxyNew, "loads", be.tLoads,
		"uisrvNew", be.tUisrvNew, "recoverProxy", be.tRecover, "listen", be.tListen,
		"uiServer", be.tUIServer, "waitReady", be.tWaitReady,
		"uiPort", be.uiPort, "uiFallback", be.uiFallback)

	// 窗口边框与图标已在 installBootScreen 首次显示前一步到位应用，
	// 仅在非 Windows 路径或后端加载主题与早期配置不一致时补刷，避免启动期重复框架重绘闪烁。
	if !bootPrepped || effectiveTheme != bootPreppedTheme {
		applyWindowTheme(hwnd, effectiveTheme != "light")
	}
	if !bootPrepped {
		applyWindowIcon(hwnd, selfExePath())
	}
	themeCh := api.SubscribeTheme()
	defer api.UnsubscribeTheme(themeCh)
	go func() {
		for effective := range themeCh {
			dark := effective != "light"
			// 主题改变后新开的子窗口要拿到新底色：QING_WEBVIEW_BG 在每次
			// webview.New → embed 时读取，只改一次会一直沿用启动时的值。
			setWebViewBackground(effective)
			setWindowClassBackground(hwnd, webViewBgHex(effective))
			// 丢掉系统明暗的 2s 缓存：否则紧随其后的新子窗口可能按旧值取底色。
			uisrv.InvalidateSystemTheme()
			// 同步主窗与全部已登记存活子窗的原生标题栏/边框，并通知可见窗口复核内核主题。
			syncAllWindowsTheme(hwnd, dark)
			invalidateChildPoolTheme(effective)
		}
	}()

	// 支持 Ctrl+C 退出（仅调试时有效）
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	go func() { <-sig; w.Terminate() }()

	// 跟踪窗口几何：位置/大小/最大化状态一变就落盘，供下次启动恢复
	go trackMainWindowGeom(hwnd, mainWinGeomName)

	w.Run() // 阻塞直到窗口关闭
	uisrv.StartupLog("close", "ev", "run-return", "dt", closeElapsedMS())

	// 正常退出：停止抓包监听，并仅清理「指向本程序抓包端口」的系统代理
	// （jfix2：兼容局域网 IP / socks= / 多协议写法；不误伤同机其他代理软件）。
	// 若进程崩溃来不及执行，下次启动时 ResetOwnedSystemProxy 会按本端口兜底清掉残留。
	api.Shutdown()
	uisrv.StartupLog("close", "ev", "shutdown-done", "dt", closeElapsedMS())
}

// selfExePath 返回当前可执行文件的绝对路径。
// 用于让窗口从 exe 自身加载图标资源，保证绿色版被复制/改名后依然取到正确图标。
func selfExePath() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	return exe
}

// webViewBgHex 返回主题对应的页面底色，取值与 index.html 的 --bg 保持一致
// （深色 #2b2b2b / 浅色 #ffffff）。
func webViewBgHex(effectiveTheme string) string {
	if effectiveTheme == "light" {
		return "ffffff"
	}
	return "2b2b2b"
}

// setWebViewBackground 让 WebView2 的首屏底色跟随主题（**必须在创建窗口前调用**）。
//
// 目的：窗口采用「页面内容就绪后才显示」的策略，但显示的那一瞬间 WebView2 仍可能
// 还没把首帧推上屏。底色若与页面不一致（尤其在深色主题下默认是白的），用户就会
// 看到「黑 → 白 → 深色内容」的闪烁。对齐底色后，即使抢跑也看不出接缝。
func setWebViewBackground(effectiveTheme string) {
	_ = os.Setenv("QING_WEBVIEW_BG", webViewBgHex(effectiveTheme))
}

// initialEffectiveTheme 在「后端（uisrv.New）尚未构建」时，从配置文件里探出启动瞬间
// 实际生效的明暗主题，供创建 WebView2 之前设置首屏底色（QING_WEBVIEW_BG）。
//
// 为什么需要它：提速（本轮）后 webview.New 与后端初始化并发执行，调用
// setWebViewBackground 时 api 还不存在，拿不到 api.EffectiveThemeOrDefault。
// 本函数直接读配置，语义与该方法的**启动态**一致：启动时 cfg.EffectiveTheme 尚未被
// 前端回写（loadConfig 也不恢复它），故等价于「cfg.Theme == "light" → light，否则 dark」。
//
// 候选路径与 uisrv.chooseConfigPath 的取值顺序一致（QING_CONFIG_DIR > 全局
// 都没有则返回出厂默认 dark。
func initialEffectiveTheme(certDir string) string {
	for _, p := range initialConfigCandidates(certDir) {
		data, err := os.ReadFile(p)
		if err != nil {
			continue // 该候选不存在 → 试下一个（对应 chooseConfigPath 的迁移回退）
		}
		var probe struct {
			Theme string `json:"theme"`
		}
		if json.Unmarshal(data, &probe) != nil {
			return "dark" // 文件存在但损坏 → 内核 loadConfig 静默保留默认（dark）
		}
		if probe.Theme == "light" {
			return "light"
		}
		// theme=system：必须读 Windows 的应用外观，否则浅色系统上首屏仍是近黑（黑底根因）。
		return uisrv.ResolveThemeMode(probe.Theme)
	}
	return "dark" // 无任何配置文件（首次运行）→ 深色默认
}

// initialEffectiveLocale 在后端 uisrv.New 尚未就绪时提前从配置文件读取生效语言，
// 供 Windows 原生自绘启动屏、单实例提示与早期致命错误对话框使用，避免应用语言与系统语言不一致时闪烁。
func initialEffectiveLocale(certDir string) string {
	for _, p := range initialConfigCandidates(certDir) {
		data, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		var probe struct {
			Locale string `json:"locale"`
		}
		if json.Unmarshal(data, &probe) != nil {
			return i18n.EffectiveSystemLocale()
		}
		mode := i18n.NormalizeMode(probe.Locale)
		if mode != i18n.ModeSystem {
			return mode
		}
		return i18n.EffectiveSystemLocale()
	}
	return i18n.EffectiveSystemLocale()
}

// initialConfigCandidates 返回读取主题时的配置文件候选路径（按优先级）。
// 顺序与 internal/uisrv 的 chooseConfigPath 保持一致，避免与内核实际读取的位置漂移。
func initialConfigCandidates(certDir string) []string {
	if td := strings.TrimSpace(os.Getenv("QING_CONFIG_DIR")); td != "" {
		return []string{filepath.Join(td, "config.json")}
	}
	var out []string
	if dir, err := os.UserConfigDir(); err == nil && dir != "" {
		out = append(out,
			filepath.Join(dir, "qing", "config.json"),
		)
	}
	if certDir != "" {
		out = append(out, filepath.Join(certDir, "config.json"))
	}
	return out
}

// certsDir 返回 exe 同级的 certs 目录，保证绿色软件可随包携带。
func certsDir() string {
	exe, err := os.Executable()
	if err != nil {
		return "./certs"
	}
	dir := dir(exe)
	return dir + string(os.PathSeparator) + "certs"
}

func dir(p string) string {
	for i := len(p) - 1; i >= 0; i-- {
		if p[i] == '/' || p[i] == '\\' {
			return p[:i]
		}
	}
	return "."
}

// disableWebViewProxy 让 WebView2（也就是界面自身）彻底不走系统代理。
//
// 为什么必须这么做（实测故障链）：
// 1. 程序勾选「配置回环」时把 ProxyOverride 写成 `<-loopback>`，含义是
// **连 127.0.0.1 的流量也走代理**（为了能抓本机服务，是刻意设计）。
// 2. 可界面自己就住在 http://127.0.0.1:9001，同样属于回环流量。
// 3. 于是只要系统代理还指向一个**不可用的地址**（抓包未开启、监听没起来、
// 或者机器上别家代理挂了），界面的首屏请求就会被导去死端口 →
// WebView2 直接渲染出 Chromium 的报错页，表现为「一启动就白屏/报错」。
//
// 给浏览器进程加 --no-proxy-server 后，界面与系统代理彻底解耦：无论代理在不在、
// 通不通，界面永远直连本机 9001 —— 效果等同于原生应用。
//
// 注意：只影响 WebView2 这一个浏览器进程；本程序作为抓包代理对**其他程序**的
// 代理能力完全不受影响。已存在同名环境变量时只追加，不覆盖（保留用户自己的
// 调试参数，例如 --remote-debugging-port）。
func disableWebViewProxy() {
	const key = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"
	flags := []string{
		"--no-proxy-server",
		"--no-first-run",
		"--disable-background-networking",
		"--disable-sync",
		"--disable-extensions",
		"--disable-component-update",
	}

	cur := strings.TrimSpace(os.Getenv(key))
	for _, flag := range flags {
		if strings.Contains(cur, flag) {
			continue
		}
		if cur == "" {
			cur = flag
		} else {
			cur += " " + flag
		}
	}
	_ = os.Setenv(key, cur)
}

// adoptWebViewProfile 在创建 WebView2 窗口之前，认领旧的用户数据目录。
//
// 为什么需要：webview 按 exe 文件名生成用户数据目录（%APPDATA%\<exe名>），
// 界面的 localStorage（历史批次、列宽、布局、快捷键、主题、代码配色）
// 全存在那里。改一次 exe 名就等于换一个空目录，用户数据会「看起来全丢了」。
//
// 失败只记日志、不影响启动：最坏情况退化为全新目录（等同首次运行）。
func adoptWebViewProfile() {
	appData := os.Getenv("APPDATA")
	if appData == "" {
		return // 非 Windows，无此机制
	}
	exe, err := os.Executable()
	if err != nil {
		return
	}
	plan, err := webprofile.Ensure(appData, filepath.Base(exe))
	if err != nil {
		log.Printf("认领旧 WebView2 用户数据目录失败: %v", err)
		return
	}
	switch plan.Action {
	case "adopt":
		src := filepath.Base(plan.Source.Dir)
		reason := "最后使用 " + plan.Source.ModTime.Format("2006-01-02 15:04")
		if plan.Source.HasHistory {
			reason = "含历史批次，" + reason
		}
		log.Printf("已认领旧浏览器数据目录: %s -> %s（%s）",
			src, filepath.Base(plan.CurrentDir), reason)
	case "first-run":
		log.Printf("未发现可认领的旧浏览器数据目录，按首次运行处理")
	}
}
