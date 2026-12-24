import 'dart:ui' show lerpDouble;
import 'package:flutter/cupertino.dart'
    show
        CupertinoFullscreenDialogTransition,
        CupertinoPageTransitionsBuilder;
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

/// 移动端统一动效令牌与可复用原语（对齐液态玻璃导航栏的灵动弹性风）：
/// - 统一时长、缓动曲线与弹簧参数；
/// - 全局尊重系统「减少动态效果」（`MediaQuery.maybeDisableAnimationsOf`）；
/// - 提供 `QingPressable`、`QingAnimatedScaleFade`、`QingEmptyEntrance`、
///   `qingPageRoute`、`qingImageRoute`、`showQingSheet`、`showQingDialog`。
abstract final class QingMotion {
  // ── 时长令牌 ─────────────────────────────────────────────────────────────
  static const Duration instant = Duration.zero;
  static const Duration pressIn = Duration(milliseconds: 90);
  static const Duration pressOut = Duration(milliseconds: 190);
  static const Duration micro = Duration(milliseconds: 160);
  static const Duration fast = Duration(milliseconds: 210);
  static const Duration tabSwitch = Duration(milliseconds: 180);
  static const Duration medium = Duration(milliseconds: 280);
  static const Duration routePush = Duration(milliseconds: 350);
  static const Duration routePop = Duration(milliseconds: 320);
  static const Duration sheetEnter = Duration(milliseconds: 340);
  static const Duration sheetExit = Duration(milliseconds: 230);
  static const Duration dialogEnter = Duration(milliseconds: 260);
  static const Duration dialogExit = Duration(milliseconds: 180);

  // ── 曲线令牌 ─────────────────────────────────────────────────────────────
  /// 柔和强减速（类 iOS 流体停靠，起手利落、落点丝滑）。
  static const Curve emphasizedDecel = Cubic(0.22, 1.0, 0.36, 1.0);

  /// 干脆退场加速曲线。
  static const Curve emphasizedAccel = Cubic(0.40, 0.0, 1.0, 1.0);

  /// 底部抽屉专用起手快、零过冲减速曲线（避免底部边缘出现漏底缝隙）。
  static const Curve sheetDecel = Cubic(0.18, 1.0, 0.30, 1.0);

  /// 居中弹窗轻微弹性落点（约 2~3% 微回弹，不晃眼）。
  static const Curve dialogSpringCurve = Cubic(0.20, 1.08, 0.36, 1.0);

  /// 二级页面实心横滑主曲线（推入/返回均起手清晰、中段流畅可见、落点柔顺）。
  static const Curve routeSlide = Cubic(0.32, 0.08, 0.24, 1.0);

  // ── 弹簧物理参数（对齐 GlassFloatingNavBar: stiffness 420 / damping 33）──
  static const SpringDescription lensSpring = SpringDescription(
    mass: 1.0,
    stiffness: 420.0,
    damping: 33.0,
  );

  static const SpringDescription gentleSpring = SpringDescription(
    mass: 1.0,
    stiffness: 380.0,
    damping: 32.0,
  );

  static const SpringDescription snappySpring = SpringDescription(
    mass: 1.0,
    stiffness: 520.0,
    damping: 36.0,
  );

  // ── 无障碍降级 ───────────────────────────────────────────────────────────
  static bool isReduced(BuildContext context) {
    return MediaQuery.maybeDisableAnimationsOf(context) ?? false;
  }

  static Duration durationOf(BuildContext context, Duration normal) {
    return isReduced(context) ? Duration.zero : normal;
  }

  static AnimationStyle sheetAnimationStyle(BuildContext context) {
    if (isReduced(context)) return AnimationStyle.noAnimation;
    return const AnimationStyle(
      duration: sheetEnter,
      reverseDuration: sheetExit,
      curve: sheetDecel,
      reverseCurve: emphasizedAccel,
    );
  }
}

/// 语义化轻触觉反馈封装。
abstract final class QingHaptics {
  static void selection() => HapticFeedback.selectionClick();
  static void light() => HapticFeedback.lightImpact();
  static void medium() => HapticFeedback.mediumImpact();
}

/// 不抢占手势竞争的微缩放按压反馈包装器：
/// 使用底层 `Listener` 监听按下/抬起/取消，可安全包在 `ListTile` / `InkWell` / `Card` 外层。
class QingPressable extends StatefulWidget {
  final Widget child;
  final double pressedScale;
  final bool enabled;
  final HitTestBehavior behavior;

  const QingPressable({
    super.key,
    required this.child,
    this.pressedScale = 0.975,
    this.enabled = true,
    this.behavior = HitTestBehavior.translucent,
  });

  @override
  State<QingPressable> createState() => _QingPressableState();
}

class _QingPressableState extends State<QingPressable> {
  bool _pressed = false;
  int? _pointer;

  void _setPressed(bool value) {
    if (_pressed == value) return;
    setState(() => _pressed = value);
  }

  @override
  void didUpdateWidget(covariant QingPressable oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!widget.enabled && _pressed) {
      _pressed = false;
      _pointer = null;
    }
  }

  @override
  Widget build(BuildContext context) {
    final reduced = QingMotion.isReduced(context);
    final active = widget.enabled && !reduced;
    return Listener(
      behavior: widget.behavior,
      onPointerDown: active
          ? (e) {
              if (_pointer != null) return;
              _pointer = e.pointer;
              _setPressed(true);
            }
          : null,
      onPointerUp: (e) {
        if (e.pointer != _pointer) return;
        _pointer = null;
        _setPressed(false);
      },
      onPointerCancel: (e) {
        if (e.pointer != _pointer) return;
        _pointer = null;
        _setPressed(false);
      },
      child: AnimatedScale(
        scale: (active && _pressed) ? widget.pressedScale : 1.0,
        duration: reduced
            ? Duration.zero
            : (_pressed ? QingMotion.pressIn : QingMotion.pressOut),
        curve: _pressed ? Curves.easeOut : QingMotion.emphasizedDecel,
        child: widget.child,
      ),
    );
  }
}

/// 徽标/红点/状态条的柔和显现与消失容器（缩放 + 淡入）。
class QingAnimatedScaleFade extends StatelessWidget {
  final Widget? child;
  final Duration duration;
  final Alignment alignment;

  const QingAnimatedScaleFade({
    super.key,
    required this.child,
    this.duration = QingMotion.fast,
    this.alignment = Alignment.center,
  });

  @override
  Widget build(BuildContext context) {
    final d = QingMotion.durationOf(context, duration);
    return AnimatedSwitcher(
      duration: d,
      reverseDuration: d == Duration.zero ? Duration.zero : QingMotion.micro,
      switchInCurve: QingMotion.emphasizedDecel,
      switchOutCurve: QingMotion.emphasizedAccel,
      transitionBuilder: (node, anim) {
        return FadeTransition(
          opacity: anim,
          child: ScaleTransition(
            scale: Tween<double>(begin: 0.86, end: 1.0).animate(anim),
            alignment: alignment,
            child: node,
          ),
        );
      },
      child: child ?? const SizedBox.shrink(key: ValueKey('__empty__')),
    );
  }
}

/// 空状态首次展现时的轻量上浮淡入（仅执行一次，不干扰后续重绘）。
class QingEmptyEntrance extends StatelessWidget {
  final Widget child;
  final Duration duration;
  final double offsetY;

  const QingEmptyEntrance({
    super.key,
    required this.child,
    this.duration = QingMotion.medium,
    this.offsetY = 12.0,
  });

  @override
  Widget build(BuildContext context) {
    if (QingMotion.isReduced(context)) return child;
    return TweenAnimationBuilder<double>(
      tween: Tween<double>(begin: 0.0, end: 1.0),
      duration: duration,
      curve: QingMotion.emphasizedDecel,
      builder: (context, t, body) {
        return Opacity(
          opacity: t.clamp(0.0, 1.0),
          child: Transform.translate(
            offset: Offset(0, offsetY * (1.0 - t)),
            child: body,
          ),
        );
      },
      child: child,
    );
  }
}

/// 统一二级页面路由：
/// - 灵动减速曲线推入/干脆加速退场；
/// - 底层页面轻微左移视差 + 柔和压暗遮罩；
/// - 支持左侧边缘右滑跟手返回，松手按位置/速度弹簧回弹或完成 pop；
/// - 尊重系统「减少动态效果」设置。
PageRoute<T> qingPageRoute<T>(
  Widget page, {
  bool fullscreenDialog = false,
  RouteSettings? settings,
}) {
  return _QingPageRoute<T>(
    builder: (_) => page,
    fullscreenDialog: fullscreenDialog,
    settings: settings,
  );
}

class _QingPageRoute<T> extends PageRoute<T> {
  final WidgetBuilder builder;

  _QingPageRoute({
    required this.builder,
    super.fullscreenDialog,
    super.settings,
  });

  @override
  Color? get barrierColor => null;

  @override
  String? get barrierLabel => null;

  @override
  bool get maintainState => true;

  @override
  Duration get transitionDuration => QingMotion.routePush;

  @override
  Duration get reverseTransitionDuration => QingMotion.routePop;

  @override
  Widget buildPage(
    BuildContext context,
    Animation<double> animation,
    Animation<double> secondaryAnimation,
  ) {
    return builder(context);
  }

  @override
  Widget buildTransitions(
    BuildContext context,
    Animation<double> animation,
    Animation<double> secondaryAnimation,
    Widget child,
  ) {
    if (QingMotion.isReduced(context)) return child;

    final dragging = navigator?.userGestureInProgress ?? false;

    if (fullscreenDialog) {
      return CupertinoFullscreenDialogTransition(
        primaryRouteAnimation: animation,
        secondaryRouteAnimation: secondaryAnimation,
        linearTransition: dragging,
        child: child,
      );
    }

    // 原生 iOS 实心全屏横滑：100% 屏宽推入/滑出、全程不透明无淡出、
    // 底层页面 -30% → 0% 强视差 + 左缘渐变阴影，并保留边缘右滑跟手返回。
    final transition = _QingSlideTransition(
      primaryRouteAnimation: animation,
      secondaryRouteAnimation: secondaryAnimation,
      linearTransition: dragging,
      child: child,
    );

    return _EdgeBackGestureDetector<T>(
      enabledCallback: () => _isPopGestureEnabled(),
      onStartPopGesture: () => _startPopGesture(),
      child: transition,
    );
  }

  bool _isPopGestureEnabled() {
    if (isFirst) return false;
    if (willHandlePopInternally) return false;
    if (popDisposition == RoutePopDisposition.doNotPop) return false;
    if (fullscreenDialog) return false;
    if (animation!.status != AnimationStatus.completed) return false;
    if (secondaryAnimation!.status != AnimationStatus.dismissed) return false;
    if (navigator!.userGestureInProgress) return false;
    return true;
  }

  _EdgeBackGestureController<T> _startPopGesture() {
    return _EdgeBackGestureController<T>(
      navigator: navigator!,
      controller: controller!,
    );
  }
}

class _EdgeBackGestureDetector<T> extends StatefulWidget {
  final Widget child;
  final bool Function() enabledCallback;
  final _EdgeBackGestureController<T> Function() onStartPopGesture;

  const _EdgeBackGestureDetector({
    required this.child,
    required this.enabledCallback,
    required this.onStartPopGesture,
  });

  @override
  State<_EdgeBackGestureDetector<T>> createState() =>
      _EdgeBackGestureDetectorState<T>();
}

class _EdgeBackGestureDetectorState<T>
    extends State<_EdgeBackGestureDetector<T>> {
  static const double _edgeWidth = 22.0;

  _EdgeBackGestureController<T>? _backController;
  late HorizontalDragGestureRecognizer _recognizer;

  @override
  void initState() {
    super.initState();
    _recognizer = HorizontalDragGestureRecognizer(debugOwner: this)
      ..onStart = _handleDragStart
      ..onUpdate = _handleDragUpdate
      ..onEnd = _handleDragEnd
      ..onCancel = _handleDragCancel;
  }

  @override
  void dispose() {
    _recognizer.dispose();
    super.dispose();
  }

  void _handleDragStart(DragStartDetails details) {
    _backController = widget.onStartPopGesture();
  }

  void _handleDragUpdate(DragUpdateDetails details) {
    final width = context.size?.width ?? 1.0;
    _backController?.dragUpdate(details.primaryDelta! / width);
  }

  void _handleDragEnd(DragEndDetails details) {
    final width = context.size?.width ?? 1.0;
    _backController?.dragEnd(details.velocity.pixelsPerSecond.dx / width);
    _backController = null;
  }

  void _handleDragCancel() {
    _backController?.dragEnd(0.0);
    _backController = null;
  }

  void _handlePointerDown(PointerDownEvent event) {
    if (widget.enabledCallback()) {
      _recognizer.addPointer(event);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Stack(
      fit: StackFit.passthrough,
      children: [
        widget.child,
        PositionedDirectional(
          start: 0,
          width: _edgeWidth,
          top: 0,
          bottom: 0,
          child: Listener(
            onPointerDown: _handlePointerDown,
            behavior: HitTestBehavior.translucent,
          ),
        ),
      ],
    );
  }
}

class _EdgeBackGestureController<T> {
  final NavigatorState navigator;
  final AnimationController controller;

  _EdgeBackGestureController({
    required this.navigator,
    required this.controller,
  }) {
    navigator.didStartUserGesture();
  }

  void dragUpdate(double delta) {
    controller.value = (controller.value - delta).clamp(0.0, 1.0);
  }

  void dragEnd(double velocity) {
    const double minFlingVelocity = 1.0;
    final bool animateForward;
    if (velocity.abs() >= minFlingVelocity) {
      animateForward = velocity <= 0;
    } else {
      animateForward = controller.value > 0.55;
    }

    if (animateForward) {
      final durationMs =
          lerpDouble(80, 280, 1.0 - controller.value)!.round();
      controller.animateTo(
        1.0,
        duration: Duration(milliseconds: durationMs),
        curve: QingMotion.routeSlide,
      );
    } else {
      navigator.pop();
      if (controller.isAnimating) {
        final durationMs = lerpDouble(100, 260, controller.value)!.round();
        controller.animateBack(
          0.0,
          duration: Duration(milliseconds: durationMs),
          curve: QingMotion.routeSlide.flipped,
        );
      }
    }

    if (controller.isAnimating) {
      late final AnimationStatusListener statusListener;
      statusListener = (status) {
        if (navigator.mounted) {
          navigator.didStopUserGesture();
        }
        controller.removeStatusListener(statusListener);
      };
      controller.addStatusListener(statusListener);
    } else {
      navigator.didStopUserGesture();
    }
  }
}

class _QingSlideTransition extends StatefulWidget {
  final Animation<double> primaryRouteAnimation;
  final Animation<double> secondaryRouteAnimation;
  final bool linearTransition;
  final Widget child;

  const _QingSlideTransition({
    required this.primaryRouteAnimation,
    required this.secondaryRouteAnimation,
    required this.linearTransition,
    required this.child,
  });

  @override
  State<_QingSlideTransition> createState() => _QingSlideTransitionState();
}

class _QingSlideTransitionState extends State<_QingSlideTransition> {
  static final Animatable<Offset> _kRightToCenter = Tween<Offset>(
    begin: const Offset(1.0, 0.0),
    end: Offset.zero,
  );
  static final Animatable<Offset> _kCenterToLeft = Tween<Offset>(
    begin: Offset.zero,
    end: const Offset(-0.30, 0.0),
  );

  CurvedAnimation? _primaryCurve;
  CurvedAnimation? _secondaryCurve;
  late Animation<Offset> _primaryPos;
  late Animation<Offset> _secondaryPos;

  @override
  void initState() {
    super.initState();
    _setupAnimations();
  }

  @override
  void didUpdateWidget(covariant _QingSlideTransition oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.primaryRouteAnimation != widget.primaryRouteAnimation ||
        oldWidget.secondaryRouteAnimation != widget.secondaryRouteAnimation ||
        oldWidget.linearTransition != widget.linearTransition) {
      _disposeCurves();
      _setupAnimations();
    }
  }

  void _disposeCurves() {
    _primaryCurve?.dispose();
    _primaryCurve = null;
    _secondaryCurve?.dispose();
    _secondaryCurve = null;
  }

  void _setupAnimations() {
    if (widget.linearTransition) {
      _primaryPos = widget.primaryRouteAnimation.drive(_kRightToCenter);
      _secondaryPos = widget.secondaryRouteAnimation.drive(_kCenterToLeft);
    } else {
      _primaryCurve = CurvedAnimation(
        parent: widget.primaryRouteAnimation,
        curve: QingMotion.routeSlide,
        reverseCurve: QingMotion.routeSlide.flipped,
      );
      _secondaryCurve = CurvedAnimation(
        parent: widget.secondaryRouteAnimation,
        curve: QingMotion.routeSlide,
        reverseCurve: QingMotion.routeSlide.flipped,
      );
      _primaryPos = _primaryCurve!.drive(_kRightToCenter);
      _secondaryPos = _secondaryCurve!.drive(_kCenterToLeft);
    }
  }

  @override
  void dispose() {
    _disposeCurves();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final textDirection = Directionality.of(context);
    final edgeAlpha = widget.primaryRouteAnimation;
    final secondaryAnim = _secondaryCurve ?? widget.secondaryRouteAnimation;
    return SlideTransition(
      position: _secondaryPos,
      textDirection: textDirection,
      transformHitTests: false,
      child: Stack(
        fit: StackFit.passthrough,
        children: [
          SlideTransition(
            position: _primaryPos,
            textDirection: textDirection,
            child: AnimatedBuilder(
              animation: edgeAlpha,
              builder: (context, body) {
                final a = (edgeAlpha.value * (1.0 - edgeAlpha.value) * 4.0)
                    .clamp(0.0, 1.0);
                if (a <= 0.001) return body!;
                return DecoratedBox(
                  decoration: BoxDecoration(
                    boxShadow: [
                      BoxShadow(
                        color: Colors.black.withValues(alpha: 0.16 * a),
                        blurRadius: 18,
                        offset: const Offset(-5, 0),
                      ),
                    ],
                  ),
                  child: body,
                );
              },
              child: widget.child,
            ),
          ),
          // 底层页面被推进覆盖时柔暗遮罩，返回时平滑撤去
          IgnorePointer(
            child: AnimatedBuilder(
              animation: secondaryAnim,
              builder: (context, _) {
                final alpha = (secondaryAnim.value * 0.12).clamp(0.0, 0.12);
                if (alpha <= 0.001) return const SizedBox.shrink();
                return ColoredBox(
                  color: Colors.black.withValues(alpha: alpha),
                );
              },
            ),
          ),
        ],
      ),
    );
  }
}

/// 图片全屏预览路由（柔和淡入 + 轻微缩放聚焦）。
PageRoute<T> qingImageRoute<T>(Widget page) {
  return PageRouteBuilder<T>(
    opaque: true,
    transitionDuration: QingMotion.medium,
    reverseTransitionDuration: QingMotion.fast,
    pageBuilder: (context, animation, secondaryAnimation) => page,
    transitionsBuilder: (context, animation, secondaryAnimation, child) {
      if (QingMotion.isReduced(context)) return child;
      final curved = CurvedAnimation(
        parent: animation,
        curve: QingMotion.emphasizedDecel,
        reverseCurve: QingMotion.emphasizedAccel,
      );
      return FadeTransition(
        opacity: curved,
        child: ScaleTransition(
          scale: Tween<double>(begin: 0.93, end: 1.0).animate(curved),
          child: child,
        ),
      );
    },
  );
}

/// 统一底部弹窗封装：保留 Flutter 原生拖拽跟手/速度回弹与键盘避让，
/// 应用灵动无过冲上滑曲线、柔和遮罩与系统「减少动态效果」降级。
Future<T?> showQingSheet<T>({
  required BuildContext context,
  required WidgetBuilder builder,
  Color? backgroundColor,
  String? barrierLabel,
  double? elevation,
  ShapeBorder? shape,
  Clip? clipBehavior,
  BoxConstraints? constraints,
  Color? barrierColor,
  bool isScrollControlled = false,
  bool useRootNavigator = false,
  bool isDismissible = true,
  bool enableDrag = true,
  bool? showDragHandle,
  bool useSafeArea = false,
  RouteSettings? routeSettings,
  Offset? anchorPoint,
  AnimationStyle? sheetAnimationStyle,
}) {
  final isDark = Theme.of(context).brightness == Brightness.dark;
  return showModalBottomSheet<T>(
    context: context,
    builder: builder,
    backgroundColor: backgroundColor,
    barrierLabel: barrierLabel,
    elevation: elevation,
    shape: shape,
    clipBehavior: clipBehavior ?? Clip.antiAlias,
    constraints: constraints,
    barrierColor:
        barrierColor ?? Colors.black.withValues(alpha: isDark ? 0.56 : 0.42),
    isScrollControlled: isScrollControlled,
    useRootNavigator: useRootNavigator,
    isDismissible: isDismissible,
    enableDrag: enableDrag,
    showDragHandle: showDragHandle,
    useSafeArea: useSafeArea,
    routeSettings: routeSettings,
    anchorPoint: anchorPoint,
    sheetAnimationStyle:
        sheetAnimationStyle ?? QingMotion.sheetAnimationStyle(context),
  );
}

/// 统一居中弹窗封装：0.94 → 1.0 轻微弹性缩放 + 淡入 + 柔和遮罩渐显。
Future<T?> showQingDialog<T>({
  required BuildContext context,
  required WidgetBuilder builder,
  bool barrierDismissible = true,
  Color? barrierColor,
  String? barrierLabel,
  bool useSafeArea = true,
  bool useRootNavigator = true,
  RouteSettings? routeSettings,
  Offset? anchorPoint,
}) {
  final isDark = Theme.of(context).brightness == Brightness.dark;
  final reduced = QingMotion.isReduced(context);
  final themes = InheritedTheme.capture(
    from: context,
    to: Navigator.of(context, rootNavigator: useRootNavigator).context,
  );
  final effectiveBarrierLabel =
      barrierLabel ?? MaterialLocalizations.of(context).modalBarrierDismissLabel;
  return showGeneralDialog<T>(
    context: context,
    barrierDismissible: barrierDismissible,
    barrierLabel: effectiveBarrierLabel,
    barrierColor:
        barrierColor ?? Colors.black.withValues(alpha: isDark ? 0.58 : 0.44),
    useRootNavigator: useRootNavigator,
    routeSettings: routeSettings,
    anchorPoint: anchorPoint,
    transitionDuration:
        reduced ? Duration.zero : QingMotion.dialogEnter,
    pageBuilder: (dialogContext, animation, secondaryAnimation) {
      Widget dialog = Builder(builder: builder);
      if (useSafeArea) {
        dialog = SafeArea(child: dialog);
      }
      return themes.wrap(dialog);
    },
    transitionBuilder: (dialogContext, animation, secondaryAnimation, child) {
      if (reduced) return child;
      final isReversing = animation.status == AnimationStatus.reverse;
      final scaleAnim = CurvedAnimation(
        parent: animation,
        curve: QingMotion.dialogSpringCurve,
        reverseCurve: QingMotion.emphasizedAccel,
      );
      final fadeAnim = CurvedAnimation(
        parent: animation,
        curve: const Interval(0.0, 0.72, curve: Curves.easeOut),
        reverseCurve: QingMotion.emphasizedAccel,
      );
      return FadeTransition(
        opacity: fadeAnim,
        child: ScaleTransition(
          scale: Tween<double>(
            begin: isReversing ? 0.96 : 0.94,
            end: 1.0,
          ).animate(scaleAnim),
          child: child,
        ),
      );
    },
  );
}

/// 供 `ThemeData.pageTransitionsTheme` 使用的兜底页面转场构建器。
class QingPageTransitionsTheme extends PageTransitionsTheme {
  const QingPageTransitionsTheme()
      : super(
          builders: const {
            TargetPlatform.android: CupertinoPageTransitionsBuilder(),
            TargetPlatform.iOS: CupertinoPageTransitionsBuilder(),
            TargetPlatform.macOS: CupertinoPageTransitionsBuilder(),
            TargetPlatform.linux: CupertinoPageTransitionsBuilder(),
            TargetPlatform.windows: CupertinoPageTransitionsBuilder(),
          },
        );
}
