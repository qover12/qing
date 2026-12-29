import 'dart:async';
import 'package:flutter/material.dart';
import 'core/native_bridge.dart';
import 'pages/about_page.dart';
import 'pages/breakpoint_page.dart';
import 'pages/capture_list_page.dart';
import 'pages/cert_page.dart';
import 'pages/collab_page.dart';
import 'pages/settings_page.dart';
import 'pages/tools_page.dart';
import 'state/capture_controller.dart';
import 'state/locale_controller.dart';
import 'state/update_controller.dart';
import 'l10n/generated/app_localizations.dart';
import 'theme/qing_motion.dart';
import 'theme/qing_theme.dart';
import 'widgets/cert_progress_overlay.dart';
import 'widgets/glass_nav_bar.dart';

void main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final themeCtrl = ThemeController();
  final localeCtrl = LocaleController();
  await Future.wait([themeCtrl.load(), localeCtrl.load()]);
  runApp(QingMobileApp(themeCtrl: themeCtrl, localeCtrl: localeCtrl));
}

/// 全局路由焦点与弹窗深度守卫：
/// 1. 在一级/二级页面（PageRoute）之间切换时清除残余焦点，防止返回页面后弹出输入法；
/// 2. 统计 PopupRoute 深度，供自动更新提醒弹窗避让已有对话框/底部抽屉。
class _UnfocusOnRouteChangeObserver extends NavigatorObserver {
  VoidCallback? onPopupIdle;
  int _popupDepth = 0;

  bool get hasPopup => _popupDepth > 0;

  void _clearFocus({bool postFrame = false}) {
    FocusManager.instance.primaryFocus?.unfocus();
    if (postFrame) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        FocusManager.instance.primaryFocus?.unfocus();
      });
    }
  }

  void _notifyIdleIfNeeded() {
    if (_popupDepth == 0 && onPopupIdle != null) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (_popupDepth == 0) onPopupIdle?.call();
      });
    }
  }

  @override
  void didPush(Route<dynamic> route, Route<dynamic>? previousRoute) {
    if (route is PopupRoute) {
      _popupDepth++;
    } else if (previousRoute != null && route is PageRoute) {
      _clearFocus();
    }
    super.didPush(route, previousRoute);
  }

  @override
  void didPop(Route<dynamic> route, Route<dynamic>? previousRoute) {
    if (route is PopupRoute) {
      _popupDepth = (_popupDepth - 1).clamp(0, 999);
      _notifyIdleIfNeeded();
    } else if (route is PageRoute) {
      _clearFocus(postFrame: true);
    }
    super.didPop(route, previousRoute);
  }

  @override
  void didRemove(Route<dynamic> route, Route<dynamic>? previousRoute) {
    if (route is PopupRoute) {
      _popupDepth = (_popupDepth - 1).clamp(0, 999);
      _notifyIdleIfNeeded();
    }
    super.didRemove(route, previousRoute);
  }

  @override
  void didReplace({Route<dynamic>? newRoute, Route<dynamic>? oldRoute}) {
    if (oldRoute is PopupRoute) {
      _popupDepth = (_popupDepth - 1).clamp(0, 999);
    }
    if (newRoute is PopupRoute) {
      _popupDepth++;
    } else if (newRoute is PageRoute) {
      _clearFocus();
    }
    _notifyIdleIfNeeded();
    super.didReplace(newRoute: newRoute, oldRoute: oldRoute);
  }
}

class QingMobileApp extends StatefulWidget {
  final ThemeController themeCtrl;
  final LocaleController localeCtrl;

  const QingMobileApp({
    super.key,
    required this.themeCtrl,
    required this.localeCtrl,
  });

  @override
  State<QingMobileApp> createState() => _QingMobileAppState();
}

class _QingMobileAppState extends State<QingMobileApp>
    with WidgetsBindingObserver {
  final GlobalKey<NavigatorState> _navKey = GlobalKey<NavigatorState>();
  final _routeObserver = _UnfocusOnRouteChangeObserver();
  final CaptureController _captureCtrl = CaptureController();
  final UpdateController _updateCtrl = UpdateController();
  bool _showingUpdatePrompt = false;
  AppLifecycleState _lifecycleState = AppLifecycleState.resumed;
  Timer? _promptCooldownTimer;
  static const Duration _promptIdleCooldown = Duration(milliseconds: 1200);

  // 缓存 ThemeData，避免任何普通状态变化重算主题
  Color? _cachedAccent;
  ThemeData? _lightTheme;
  ThemeData? _darkTheme;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _routeObserver.onPopupIdle = () => _scheduleUpdatePrompt(withCooldown: true);
    _updateCtrl.promptNotifier.addListener(_tryShowUpdatePrompt);
    CertProgressController.instance.addListener(_onCertProgressChanged);
    _captureCtrl.onExternalRoute = _handleExternalRoute;
    _captureCtrl.init();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _updateCtrl.init(allowAutoCheck: true);
    });
    NativeBridge.updateOverlayAccent(widget.themeCtrl.accent.toARGB32());
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _lifecycleState = state;
    if (state == AppLifecycleState.resumed) {
      _captureCtrl.syncOnResume();
      _updateCtrl.maybeAutoCheck();
      _tryShowUpdatePrompt();
    }
  }

  @override
  void didChangeMetrics() {
    super.didChangeMetrics();
    if (_updateCtrl.promptNotifier.value == null) return;
    _scheduleUpdatePrompt(withCooldown: true);
  }

  void _onCertProgressChanged() {
    if (_updateCtrl.promptNotifier.value == null) return;
    if (!_isCertOverlayBlocking()) {
      _scheduleUpdatePrompt(withCooldown: true);
    }
  }

  bool _isCertOverlayBlocking() =>
      CertProgressController.instance.running ||
      CertProgressController.instance.active;

  bool _isEditingOrKeyboardOpen(BuildContext navCtx) {
    if ((View.maybeOf(navCtx)?.viewInsets.bottom ?? 0) > 0) return true;
    final focusCtx = FocusManager.instance.primaryFocus?.context;
    if (focusCtx == null) return false;
    return focusCtx.widget is EditableText ||
        focusCtx.findAncestorWidgetOfExactType<EditableText>() != null;
  }

  bool _canShowUpdatePromptNow(BuildContext navCtx) {
    return mounted &&
        !_showingUpdatePrompt &&
        _lifecycleState == AppLifecycleState.resumed &&
        !_routeObserver.hasPopup &&
        !_isCertOverlayBlocking() &&
        !_isEditingOrKeyboardOpen(navCtx);
  }

  void _scheduleUpdatePrompt({bool withCooldown = false}) {
    if (!mounted || _updateCtrl.promptNotifier.value == null) return;
    _promptCooldownTimer?.cancel();
    _promptCooldownTimer = null;
    if (withCooldown) {
      // 弹窗/键盘/任务浮窗刚关闭时留出安静缓冲，避免打断连贯的二级操作。
      _promptCooldownTimer = Timer(_promptIdleCooldown, _tryShowUpdatePrompt);
      return;
    }
    _tryShowUpdatePrompt();
  }

  void _tryShowUpdatePrompt() {
    final pending = _updateCtrl.promptNotifier.value;
    if (pending == null) return;
    if (!_updateCtrl.shouldPromptFor(pending)) {
      _updateCtrl.promptNotifier.value = null;
      return;
    }
    final navCtx = _navKey.currentState?.overlay?.context;
    if (navCtx == null || !navCtx.mounted) return;
    if (!_canShowUpdatePromptNow(navCtx)) return;
    _promptCooldownTimer?.cancel();
    _promptCooldownTimer = null;
    _showingUpdatePrompt = true;
    WidgetsBinding.instance.addPostFrameCallback((_) async {
      try {
        final ctx = _navKey.currentState?.overlay?.context;
        if (ctx == null || !ctx.mounted ||
            !mounted ||
            _lifecycleState != AppLifecycleState.resumed ||
            _routeObserver.hasPopup ||
            _isCertOverlayBlocking() ||
            _isEditingOrKeyboardOpen(ctx)) {
          return;
        }
        final latestPending = _updateCtrl.promptNotifier.value;
        if (latestPending == null ||
            !_updateCtrl.shouldPromptFor(latestPending)) {
          _updateCtrl.promptNotifier.value = null;
          return;
        }
        _updateCtrl.promptNotifier.value = null;
        await showUpdatePromptDialog(
          ctx,
          updateCtrl: _updateCtrl,
          result: latestPending,
          canOpenDownloadSheet: () =>
              mounted &&
              _lifecycleState == AppLifecycleState.resumed &&
              !_routeObserver.hasPopup,
        );
      } finally {
        _showingUpdatePrompt = false;
      }
    });
  }

  @override
  void didChangeLocales(List<Locale>? locales) {
    super.didChangeLocales(locales);
    if (widget.localeCtrl.mode == 'system') {
      final resolved = LocaleController.resolveSupportedLocales(locales);
      LocaleController.updateEffectiveLocale(resolved);
      if (_captureCtrl.status.coreRunning &&
          _captureCtrl.status.apiAddr.isNotEmpty) {
        LocaleController.syncLocalKernelLocale(
          _captureCtrl.status.apiAddr,
          mode: 'system',
        );
      }
    }
  }

  void _handleExternalRoute(String route) {
    if (route == 'breakpoint') {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        _navKey.currentState?.push(
          qingPageRoute(
            BreakpointPage(ctrl: _captureCtrl, initialTab: 0),
          ),
        );
      });
    }
  }

  void _ensureThemes(Color accent) {
    if (_cachedAccent == accent && _lightTheme != null && _darkTheme != null) {
      return;
    }
    _cachedAccent = accent;
    _lightTheme = buildQingTheme(accent, Brightness.light);
    _darkTheme = buildQingTheme(accent, Brightness.dark);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _promptCooldownTimer?.cancel();
    _promptCooldownTimer = null;
    CertProgressController.instance.removeListener(_onCertProgressChanged);
    _routeObserver.onPopupIdle = null;
    _updateCtrl.promptNotifier.removeListener(_tryShowUpdatePrompt);
    _updateCtrl.dispose();
    _captureCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    // 顶层 MaterialApp 仅订阅主题与语言变更，彻底与高频抓包流解耦
    return ListenableBuilder(
      listenable: Listenable.merge([widget.themeCtrl, widget.localeCtrl]),
      builder: (context, _) {
        final accent = widget.themeCtrl.accent;
        _ensureThemes(accent);

        return MaterialApp(
          navigatorKey: _navKey,
          navigatorObservers: [_routeObserver],
          title: 'Qing',
          debugShowCheckedModeBanner: false,
          locale: widget.localeCtrl.toFlutterLocale(),
          supportedLocales: AppLocalizations.supportedLocales,
          localizationsDelegates: AppLocalizations.localizationsDelegates,
          localeListResolutionCallback: (deviceLocales, _) {
            final resolved =
                LocaleController.resolveSupportedLocales(deviceLocales);
            LocaleController.updateEffectiveLocale(resolved);
            return resolved;
          },
          themeMode: widget.themeCtrl.themeMode,
          theme: _lightTheme,
          darkTheme: _darkTheme,
          builder: (context, child) => CertProgressOverlayHost(
            child: child ?? const SizedBox.shrink(),
          ),
          home: _MainShell(
            captureCtrl: _captureCtrl,
            themeCtrl: widget.themeCtrl,
            localeCtrl: widget.localeCtrl,
            updateCtrl: _updateCtrl,
          ),
        );
      },
    );
  }
}

class _MainShell extends StatefulWidget {
  final CaptureController captureCtrl;
  final ThemeController themeCtrl;
  final LocaleController localeCtrl;
  final UpdateController updateCtrl;

  const _MainShell({
    required this.captureCtrl,
    required this.themeCtrl,
    required this.localeCtrl,
    required this.updateCtrl,
  });

  @override
  State<_MainShell> createState() => _MainShellState();
}

class _MainShellState extends State<_MainShell> {
  int _tabIndex = 0;
  bool _navDragging = false;

  void _switchTab(int idx) {
    if (idx == _tabIndex) return;
    FocusManager.instance.primaryFocus?.unfocus();
    setState(() => _tabIndex = idx);
  }

  @override
  Widget build(BuildContext context) {
    return GestureDetector(
      behavior: HitTestBehavior.translucent,
      onTap: () => FocusManager.instance.primaryFocus?.unfocus(),
      child: Scaffold(
        extendBody: true,
        body: _SmoothIndexedTabs(
          index: _tabIndex,
          animateTransition: !_navDragging,
          children: [
            CaptureListPage(
              ctrl: widget.captureCtrl,
              onOpenCollabTab: () => _switchTab(2),
              onOpenCertTab: () => _switchTab(3),
            ),
            ToolsPage(ctrl: widget.captureCtrl),
            CollabPage(ctrl: widget.captureCtrl),
            CertPage(ctrl: widget.captureCtrl),
            SettingsPage(
              ctrl: widget.captureCtrl,
              themeCtrl: widget.themeCtrl,
              localeCtrl: widget.localeCtrl,
              updateCtrl: widget.updateCtrl,
            ),
          ],
        ),
        bottomNavigationBar: ListenableBuilder(
          listenable: Listenable.merge([
            widget.captureCtrl.pendingBpNotifier,
            widget.updateCtrl.badgeVersionNotifier,
            widget.themeCtrl,
          ]),
          builder: (context, _) {
            final l10n = AppLocalizations.of(context)!;
            final pendingBp = widget.captureCtrl.pendingBpNotifier.value;
            final hasUpdateDot =
                widget.updateCtrl.badgeVersionNotifier.value.isNotEmpty;
            return GlassFloatingNavBar(
              selectedIndex: _tabIndex,
              glassStyle: widget.themeCtrl.navGlassStyle,
              onSelected: _switchTab,
              onDragStateChanged: (dragging) => _navDragging = dragging,
              items: [
                GlassNavItem(
                  icon: Icons.radar_outlined,
                  selectedIcon: Icons.radar_rounded,
                  label: l10n.navCapture,
                ),
                GlassNavItem(
                  icon: Icons.construction_outlined,
                  selectedIcon: Icons.construction_rounded,
                  label: l10n.navTools,
                  badgeCount: pendingBp,
                ),
                GlassNavItem(
                  icon: Icons.desktop_windows_outlined,
                  selectedIcon: Icons.desktop_windows_rounded,
                  label: l10n.navCollab,
                ),
                GlassNavItem(
                  icon: Icons.verified_user_outlined,
                  selectedIcon: Icons.verified_user_rounded,
                  label: l10n.navCert,
                ),
                GlassNavItem(
                  icon: Icons.settings_outlined,
                  selectedIcon: Icons.settings_rounded,
                  label: l10n.navSettings,
                  showDot: hasUpdateDot,
                ),
              ],
            );
          },
        ),
      ),
    );
  }
}

/// 保持各 Tab 页面状态存活的同时提供零闪底交叉淡入（Cross-Fade）：
/// - 固定子节点槽位顺序（不重排、不卸载状态）；
/// - 过渡期间底层页保持 100% 不透明，仅对顶层页做透明度渐变，杜绝露底色或暗闪；
/// - 过渡结束后立即把非当前页置回 `Offstage` 且关闭 `TickerMode`，零闲置合成开销；
/// - 拖拽液态透镜连切或开启「减少动态效果」时保持瞬切。
class _SmoothIndexedTabs extends StatefulWidget {
  final int index;
  final bool animateTransition;
  final List<Widget> children;

  const _SmoothIndexedTabs({
    required this.index,
    this.animateTransition = true,
    required this.children,
  });

  @override
  State<_SmoothIndexedTabs> createState() => _SmoothIndexedTabsState();
}

class _SmoothIndexedTabsState extends State<_SmoothIndexedTabs>
    with SingleTickerProviderStateMixin {
  late final AnimationController _anim;
  late final Animation<double> _curved;
  int? _previousIndex;

  @override
  void initState() {
    super.initState();
    _anim = AnimationController(
      vsync: this,
      duration: QingMotion.tabSwitch,
      value: 1.0,
    );
    _curved = CurvedAnimation(
      parent: _anim,
      curve: Curves.easeOutCubic,
    );
    _anim.addStatusListener((status) {
      if (status == AnimationStatus.completed && _previousIndex != null) {
        if (mounted) {
          setState(() => _previousIndex = null);
        }
      }
    });
  }

  @override
  void didUpdateWidget(covariant _SmoothIndexedTabs oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.index != widget.index) {
      if (widget.animateTransition && !QingMotion.isReduced(context)) {
        _previousIndex = oldWidget.index;
        _anim.forward(from: 0.0);
      } else {
        _previousIndex = null;
        _anim.value = 1.0;
      }
    }
  }

  @override
  void dispose() {
    _anim.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final activeIdx = widget.index;
    final prevIdx = _previousIndex;
    final transitioning =
        prevIdx != null && prevIdx != activeIdx && !QingMotion.isReduced(context);

    return AnimatedBuilder(
      animation: _curved,
      builder: (context, _) {
        final t = _curved.value.clamp(0.0, 1.0);
        // 固定 Stack 顺序下，始终让靠下的一页保持 1.0 不透明，靠上的一页做渐变，
        // 确保任一帧总合成不透明度恒为 100%，不露底色、不闪暗。
        final activeOnTop = transitioning && activeIdx > prevIdx;
        return Stack(
          fit: StackFit.expand,
          children: List<Widget>.generate(widget.children.length, (i) {
            final isActive = i == activeIdx;
            final isPrev = transitioning && i == prevIdx;
            final visible = isActive || isPrev;

            // 保持固定 Opacity 包装层级避免动画结束移除节点时卸载页面 State；
            // opacity == 1.0 时 Flutter RenderOpacity 会跳过 saveLayer，零额外开销。
            final double opacity;
            if (isActive && transitioning && activeOnTop) {
              opacity = t;
            } else if (isPrev && !activeOnTop) {
              opacity = 1.0 - t;
            } else {
              opacity = 1.0;
            }

            return Offstage(
              offstage: !visible,
              child: TickerMode(
                enabled: visible,
                child: IgnorePointer(
                  ignoring: !isActive,
                  child: Opacity(
                    opacity: opacity,
                    child: widget.children[i],
                  ),
                ),
              ),
            );
          }),
        );
      },
    );
  }
}
