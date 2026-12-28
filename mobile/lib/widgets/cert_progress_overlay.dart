import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../core/cert_error_presenter.dart';
import '../core/native_bridge.dart';
import '../l10n/generated/app_localizations.dart';
import '../theme/qing_motion.dart';

/// 全局证书操作（刷入模块 / 热更新证书）进度状态控制器。
/// 挂载在 MaterialApp.builder 顶层，切换底部 Tab 或跳转页面时浮窗仍持续悬浮展示；
/// 失败或需手动刷入时保持停留（不自动关闭），方便用户查看建议、展开原始详情与复制日志。
class CertProgressController extends ChangeNotifier {
  CertProgressController();

  static final CertProgressController instance = CertProgressController();

  bool active = false;
  bool running = false;
  bool collapsed = false;
  String opType = 'hot_update'; // flash | hot_update
  String stage = 'prepare';
  String detail = '';
  double progress = 0.0;
  bool? succeeded;
  String resultMessage = '';
  CertErrorInfo? errorInfo;
  bool detailsExpanded = false;

  Timer? _autoDismissTimer;
  StreamSubscription<CertProgressEvent>? _progressSub;

  void start({
    required String opType,
    String stage = 'prepare',
    double progress = 0.04,
    bool listenProgressStream = true,
  }) {
    _autoDismissTimer?.cancel();
    _progressSub?.cancel();

    active = true;
    running = true;
    collapsed = false;
    this.opType = opType;
    this.stage = stage;
    detail = '';
    this.progress = progress.clamp(0.0, 1.0);
    succeeded = null;
    resultMessage = '';
    errorInfo = null;
    detailsExpanded = false;
    notifyListeners();

    if (listenProgressStream) {
      try {
        _progressSub = NativeBridge.certProgressStream().listen(
          (ev) {
            if (!active || !running) return;
            update(
              opType: ev.opType,
              stage: ev.stage,
              progress: ev.progress,
              detail: ev.detail,
            );
          },
          onError: (_) {},
        );
      } catch (_) {}
    }
  }

  void update({
    String? opType,
    String? stage,
    double? progress,
    String? detail,
  }) {
    if (!active || !running) return;
    if (opType != null && opType.isNotEmpty) {
      this.opType = opType;
    }
    if (stage != null && stage.isNotEmpty) {
      this.stage = stage;
    }
    if (progress != null) {
      // 运行中进度只增不减，避免脚本回调偶发重叠导致进度条回跳。
      final clamped = progress.clamp(0.0, 1.0);
      if (clamped >= this.progress) {
        this.progress = clamped;
      }
    }
    if (detail != null && detail.isNotEmpty) {
      this.detail = detail;
    }
    notifyListeners();
  }

  void finish({
    required bool ok,
    String message = '',
    CertErrorInfo? error,
  }) {
    if (!active) return;
    _progressSub?.cancel();
    _progressSub = null;
    _autoDismissTimer?.cancel();

    running = false;
    succeeded = ok && error == null;
    stage = succeeded == true ? 'done' : 'failed';
    if (succeeded == true) {
      progress = 1.0;
      errorInfo = null;
      resultMessage = message;
      notifyListeners();

      final delay = collapsed
          ? const Duration(milliseconds: 2500)
          : const Duration(milliseconds: 900);
      _autoDismissTimer = Timer(delay, dismiss);
    } else {
      errorInfo = error;
      resultMessage = error?.title ?? message;
      detailsExpanded = false;
      // 失败或需手动刷入时保持弹窗/浮窗停留，等待用户确认处理或关闭。
      notifyListeners();
    }
  }

  void toggleDetails() {
    if (!active) return;
    detailsExpanded = !detailsExpanded;
    notifyListeners();
  }

  void collapse() {
    if (!active || collapsed) return;
    collapsed = true;
    if (!running && succeeded == true) {
      _autoDismissTimer?.cancel();
      _autoDismissTimer = Timer(const Duration(milliseconds: 2500), dismiss);
    }
    notifyListeners();
  }

  void expand() {
    if (!active || !collapsed) return;
    collapsed = false;
    notifyListeners();
  }

  void dismiss() {
    _autoDismissTimer?.cancel();
    _autoDismissTimer = null;
    _progressSub?.cancel();
    _progressSub = null;
    if (!active) return;
    active = false;
    running = false;
    collapsed = false;
    detail = '';
    resultMessage = '';
    errorInfo = null;
    detailsExpanded = false;
    succeeded = null;
    progress = 0.0;
    notifyListeners();
  }

  @override
  void dispose() {
    _autoDismissTimer?.cancel();
    _progressSub?.cancel();
    super.dispose();
  }
}

/// 包裹整个 App 的证书操作进度浮层宿主：
/// - 展开态：居中卡片 + 半透明遮罩（点击空白处收起为可自由拖动的小浮窗，不中断后台执行）
/// - 收起态：安全区内自由拖动的小浮窗，松手停在当前位置不强制贴边，点击可重新展开
class CertProgressOverlayHost extends StatefulWidget {
  final Widget child;
  final CertProgressController? controller;
  final Future<Map<String, dynamic>> Function()? onExportModuleZip;

  const CertProgressOverlayHost({
    super.key,
    required this.child,
    this.controller,
    this.onExportModuleZip,
  });

  @override
  State<CertProgressOverlayHost> createState() =>
      _CertProgressOverlayHostState();
}

class _CertProgressOverlayHostState extends State<CertProgressOverlayHost> {
  static const double _pillWidth = 228.0;
  static const double _pillHeight = 56.0;
  static const double _edgeMargin = 8.0;

  Offset? _pillOffset;
  bool _copiedFeedback = false;
  Timer? _copyTimer;
  bool _exportingZip = false;
  String? _exportFeedback;
  bool _exportOk = false;
  CertErrorInfo? _lastErrorRef;

  CertProgressController get _ctrl =>
      widget.controller ?? CertProgressController.instance;

  @override
  void dispose() {
    _copyTimer?.cancel();
    super.dispose();
  }

  Future<void> _exportModuleZip(AppLocalizations l10n) async {
    if (_exportingZip) return;
    setState(() {
      _exportingZip = true;
      _exportFeedback = null;
    });
    try {
      final res = widget.onExportModuleZip != null
          ? await widget.onExportModuleZip!()
          : await NativeBridge.certModuleAction(action: 'export_zip');
      if (!mounted) return;
      final ok = res['ok'] == true;
      final savedPath = ((res['savedPath'] as String?) ?? '').trim();
      final errMsg = ((res['error'] as String?) ?? '').trim();
      setState(() {
        _exportingZip = false;
        _exportOk = ok;
        _exportFeedback = ok
            ? l10n.certErrExportedModuleZipFmt(
                savedPath.isNotEmpty
                    ? savedPath
                    : 'Download/qing-cert-module.zip',
              )
            : (errMsg.isNotEmpty
                ? errMsg
                : l10n.certErrExportModuleZipFailed);
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _exportingZip = false;
        _exportOk = false;
        _exportFeedback = l10n.certErrExportModuleZipFailed;
      });
    }
  }

  Offset _clampOffset(Offset raw, Size size, EdgeInsets safePadding) {
    final maxX = (size.width - _pillWidth - _edgeMargin)
        .clamp(_edgeMargin, double.infinity);
    final minY = safePadding.top + _edgeMargin;
    final maxY = (size.height - safePadding.bottom - _pillHeight - _edgeMargin)
        .clamp(minY, double.infinity);
    return Offset(
      raw.dx.clamp(_edgeMargin, maxX),
      raw.dy.clamp(minY, maxY),
    );
  }

  String _stageText(AppLocalizations l10n, CertProgressController c) {
    if (!c.running) {
      if (c.errorInfo != null) return c.errorInfo!.hint;
      if (c.resultMessage.isNotEmpty) return c.resultMessage;
    }
    return switch (c.stage) {
      'fetch_desktop_ca' => l10n.certProgStageFetchDesktopCa,
      'check_root' => l10n.certProgStageCheckRoot,
      'inspect_module' => l10n.certProgStageInspectModule,
      'clean_stale' => l10n.certProgStageCleanStale,
      'pack_module' => l10n.certProgStagePackModule,
      'flash_module' => l10n.certProgStageFlashModule,
      'patch_scripts' => l10n.certProgStagePatchScripts,
      'hot_mount' => l10n.certProgStageHotMount,
      'done' => l10n.certProgStageDone,
      'failed' => l10n.certProgStageFailed,
      _ => l10n.certProgStagePrepare,
    };
  }

  String _modalTitle(AppLocalizations l10n, CertProgressController c) {
    if (!c.running) {
      if (c.errorInfo != null) return c.errorInfo!.title;
      return c.succeeded == true
          ? l10n.certProgTitleDone
          : l10n.certProgTitleFailed;
    }
    return switch (c.opType) {
      'flash' => l10n.certProgTitleFlash,
      'system_install' => l10n.certProgTitleSystemInstall,
      'system_remove' => l10n.certProgTitleSystemRemove,
      _ => l10n.certProgTitleHotUpdate,
    };
  }

  String _pillTitle(AppLocalizations l10n, CertProgressController c) {
    if (!c.running) {
      if (c.errorInfo != null) return c.errorInfo!.title;
      return c.succeeded == true
          ? l10n.certProgTitleDone
          : l10n.certProgTitleFailed;
    }
    final pct = (c.progress * 100).round().clamp(0, 100);
    return switch (c.opType) {
      'flash' => l10n.certProgPillFlash(pct),
      'system_install' => l10n.certProgPillSystemInstall(pct),
      'system_remove' => l10n.certProgPillSystemRemove(pct),
      _ => l10n.certProgPillHotUpdate(pct),
    };
  }

  Color _statusColor(ThemeData theme, CertProgressController c) {
    if (c.running) return theme.colorScheme.primary;
    if (c.succeeded == true) return const Color(0xFF16A34A);
    if (c.errorInfo?.isManualFallback == true) return const Color(0xFFD97706);
    return const Color(0xFFDC2626);
  }

  IconData _statusIcon(CertProgressController c) {
    if (c.running) {
      return c.opType == 'flash'
          ? Icons.extension_rounded
          : Icons.autorenew_rounded;
    }
    if (c.succeeded == true) return Icons.check_rounded;
    if (c.errorInfo?.isManualFallback == true) return Icons.folder_zip_rounded;
    return Icons.error_outline_rounded;
  }

  Future<void> _copyErrorLog(AppLocalizations l10n, CertProgressController c) async {
    final text = c.errorInfo != null
        ? c.errorInfo!.toClipboardText(l10n)
        : [c.resultMessage, c.detail].where((s) => s.isNotEmpty).join('\n');
    if (text.isEmpty) return;
    await Clipboard.setData(ClipboardData(text: text));
    if (!mounted) return;
    _copyTimer?.cancel();
    setState(() => _copiedFeedback = true);
    _copyTimer = Timer(const Duration(milliseconds: 1600), () {
      if (mounted) setState(() => _copiedFeedback = false);
    });
  }

  @override
  Widget build(BuildContext context) {
    return Stack(
      fit: StackFit.expand,
      children: [
        widget.child,
        Positioned.fill(
          child: ListenableBuilder(
            listenable: _ctrl,
            builder: (context, _) {
              final l10n = AppLocalizations.of(context);
              final isVisible = _ctrl.active && l10n != null;
              final Widget overlay;
              if (!isVisible) {
                overlay = const SizedBox.shrink(key: ValueKey('cert_prog_off'));
              } else if (_ctrl.collapsed) {
                overlay = KeyedSubtree(
                  key: const ValueKey('cert_prog_pill'),
                  child: _buildFloatingPill(context, l10n, _ctrl),
                );
              } else {
                overlay = KeyedSubtree(
                  key: const ValueKey('cert_prog_modal'),
                  child: _buildExpandedModal(context, l10n, _ctrl),
                );
              }
              return IgnorePointer(
                ignoring: !isVisible,
                child: AnimatedSwitcher(
                  duration: QingMotion.durationOf(context, QingMotion.fast),
                  reverseDuration:
                      QingMotion.durationOf(context, QingMotion.micro),
                  switchInCurve: QingMotion.emphasizedDecel,
                  switchOutCurve: QingMotion.emphasizedAccel,
                  child: overlay,
                ),
              );
            },
          ),
        ),
      ],
    );
  }

  Widget _buildExpandedModal(
    BuildContext context,
    AppLocalizations l10n,
    CertProgressController c,
  ) {
    final theme = Theme.of(context);
    final statusColor = _statusColor(theme, c);
    final isFailed = !c.running && c.succeeded != true;
    final pct = (c.progress * 100).round().clamp(0, 100);
    final rawDetail = isFailed
        ? (c.errorInfo?.detail.isNotEmpty == true
            ? c.errorInfo!.detail
            : c.detail)
        : c.detail;
    if (!identical(_lastErrorRef, c.errorInfo)) {
      _lastErrorRef = c.errorInfo;
      _exportingZip = false;
      _exportFeedback = null;
      _exportOk = false;
    }

    return Material(
      color: Colors.black.withValues(alpha: 0.44),
      child: GestureDetector(
          key: const ValueKey('cert_prog_scrim'),
          behavior: HitTestBehavior.opaque,
          // 进行中或失败时点击空白处都收起为可拖动浮窗，仅成功收尾点击直接关闭。
          onTap: (c.running || isFailed) ? c.collapse : c.dismiss,
          child: Center(
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 24),
              child: GestureDetector(
                onTap: () {},
                child: ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 344),
                  child: Container(
                    padding: const EdgeInsets.fromLTRB(18, 16, 14, 16),
                    decoration: BoxDecoration(
                      color: theme.colorScheme.surface,
                      borderRadius: BorderRadius.circular(20),
                      border: Border.all(
                        color: isFailed
                            ? statusColor.withValues(alpha: 0.45)
                            : theme.colorScheme.outlineVariant
                                .withValues(alpha: 0.55),
                      ),
                      boxShadow: [
                        BoxShadow(
                          color: Colors.black.withValues(alpha: 0.24),
                          blurRadius: 24,
                          offset: const Offset(0, 10),
                        ),
                      ],
                    ),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            SizedBox(
                              width: 36,
                              height: 36,
                              child: Stack(
                                alignment: Alignment.center,
                                children: [
                                  CircularProgressIndicator(
                                    value: c.running
                                        ? (c.progress > 0 ? c.progress : null)
                                        : 1.0,
                                    strokeWidth: 3,
                                    color: statusColor,
                                    backgroundColor:
                                        statusColor.withValues(alpha: 0.16),
                                  ),
                                  Icon(
                                    _statusIcon(c),
                                    size: 18,
                                    color: statusColor,
                                  ),
                                ],
                              ),
                            ),
                            const SizedBox(width: 12),
                            Expanded(
                              child: Text(
                                _modalTitle(l10n, c),
                                style: TextStyle(
                                  fontSize: 15.5,
                                  fontWeight: FontWeight.w700,
                                  color: isFailed ? statusColor : null,
                                ),
                              ),
                            ),
                            Semantics(
                              button: true,
                              label: c.running
                                  ? l10n.certProgCollapseTip
                                  : l10n.commonClose,
                              child: IconButton(
                                key: const ValueKey('cert_prog_collapse_btn'),
                                visualDensity: VisualDensity.compact,
                                icon: Icon(
                                  c.running
                                      ? Icons.close_fullscreen_rounded
                                      : Icons.close_rounded,
                                  size: 19,
                                ),
                                onPressed: c.running ? c.collapse : c.dismiss,
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 12),
                        if (isFailed) ...[
                          Container(
                            width: double.infinity,
                            padding: const EdgeInsets.all(11),
                            decoration: BoxDecoration(
                              color: statusColor.withValues(alpha: 0.09),
                              borderRadius: BorderRadius.circular(10),
                              border: Border.all(
                                color: statusColor.withValues(alpha: 0.22),
                              ),
                            ),
                            child: Text(
                              _stageText(l10n, c),
                              style: TextStyle(
                                fontSize: 12.5,
                                height: 1.45,
                                color: theme.colorScheme.onSurface,
                              ),
                            ),
                          ),
                          if (rawDetail.isNotEmpty) ...[
                            const SizedBox(height: 8),
                            InkWell(
                              key: const ValueKey('cert_prog_details_toggle'),
                              borderRadius: BorderRadius.circular(8),
                              onTap: c.toggleDetails,
                              child: Padding(
                                padding:
                                    const EdgeInsets.symmetric(vertical: 4),
                                child: Row(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    Icon(
                                      c.detailsExpanded
                                          ? Icons.expand_less_rounded
                                          : Icons.expand_more_rounded,
                                      size: 18,
                                      color: theme.colorScheme.onSurfaceVariant,
                                    ),
                                    const SizedBox(width: 4),
                                    Text(
                                      c.detailsExpanded
                                          ? l10n.certErrDetailsHide
                                          : l10n.certErrDetailsToggle,
                                      style: TextStyle(
                                        fontSize: 12,
                                        fontWeight: FontWeight.w600,
                                        color:
                                            theme.colorScheme.onSurfaceVariant,
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                            ),
                            AnimatedSize(
                              duration: QingMotion.durationOf(
                                context,
                                QingMotion.fast,
                              ),
                              curve: QingMotion.emphasizedDecel,
                              alignment: Alignment.topCenter,
                              child: c.detailsExpanded
                                  ? Padding(
                                      padding: const EdgeInsets.only(top: 4),
                                      child: ConstrainedBox(
                                        constraints: const BoxConstraints(
                                          maxHeight: 140,
                                        ),
                                        child: Container(
                                          width: double.infinity,
                                          padding: const EdgeInsets.all(10),
                                          decoration: BoxDecoration(
                                            color: theme.colorScheme
                                                .surfaceContainerHighest
                                                .withValues(alpha: 0.72),
                                            borderRadius:
                                                BorderRadius.circular(8),
                                          ),
                                          child: SingleChildScrollView(
                                            child: Text(
                                              rawDetail,
                                              style: TextStyle(
                                                fontSize: 11,
                                                height: 1.38,
                                                fontFamily: 'monospace',
                                                color: theme.colorScheme
                                                    .onSurfaceVariant,
                                              ),
                                            ),
                                          ),
                                        ),
                                      ),
                                    )
                                  : const SizedBox.shrink(),
                            ),
                          ],
                          if (_exportFeedback != null) ...[
                            const SizedBox(height: 10),
                            Container(
                              key: const ValueKey('cert_prog_export_feedback'),
                              width: double.infinity,
                              padding: const EdgeInsets.symmetric(
                                horizontal: 10,
                                vertical: 8,
                              ),
                              decoration: BoxDecoration(
                                color: (_exportOk
                                        ? const Color(0xFF16A34A)
                                        : const Color(0xFFDC2626))
                                    .withValues(alpha: 0.10),
                                borderRadius: BorderRadius.circular(8),
                                border: Border.all(
                                  color: (_exportOk
                                          ? const Color(0xFF16A34A)
                                          : const Color(0xFFDC2626))
                                      .withValues(alpha: 0.28),
                                ),
                              ),
                              child: Text(
                                _exportFeedback!,
                                style: TextStyle(
                                  fontSize: 12,
                                  height: 1.35,
                                  color: _exportOk
                                      ? const Color(0xFF15803D)
                                      : const Color(0xFFB91C1C),
                                  fontWeight: FontWeight.w500,
                                ),
                              ),
                            ),
                          ],
                          const SizedBox(height: 12),
                          SizedBox(
                            width: double.infinity,
                            child: Wrap(
                              alignment: WrapAlignment.end,
                              crossAxisAlignment: WrapCrossAlignment.center,
                              spacing: 6,
                              runSpacing: 6,
                              children: [
                                if (c.errorInfo?.canExportModule == true)
                                  OutlinedButton.icon(
                                    key: const ValueKey(
                                      'cert_prog_export_zip_btn',
                                    ),
                                    onPressed: _exportingZip
                                        ? null
                                        : () => _exportModuleZip(l10n),
                                    icon: _exportingZip
                                        ? const SizedBox(
                                            width: 14,
                                            height: 14,
                                            child: CircularProgressIndicator(
                                              strokeWidth: 2,
                                            ),
                                          )
                                        : const Icon(
                                            Icons.folder_zip_outlined,
                                            size: 16,
                                          ),
                                    label: Text(l10n.certErrExportModuleZip),
                                  ),
                                TextButton.icon(
                                  key: const ValueKey('cert_prog_copy_btn'),
                                  onPressed: () => _copyErrorLog(l10n, c),
                                  icon: Icon(
                                    _copiedFeedback
                                        ? Icons.check_rounded
                                        : Icons.copy_rounded,
                                    size: 16,
                                  ),
                                  label: Text(
                                    _copiedFeedback
                                        ? l10n.certErrCopiedLog
                                        : l10n.certErrCopyLog,
                                  ),
                                ),
                                FilledButton(
                                  key: const ValueKey('cert_prog_close_btn'),
                                  onPressed: c.dismiss,
                                  child: Text(l10n.commonClose),
                                ),
                              ],
                            ),
                          ),
                        ] else ...[
                          Row(
                            children: [
                              Expanded(
                                child: Text(
                                  _stageText(l10n, c),
                                  maxLines: 2,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    fontSize: 13,
                                    color: theme.colorScheme.onSurfaceVariant,
                                  ),
                                ),
                              ),
                              const SizedBox(width: 8),
                              Text(
                                '$pct%',
                                style: TextStyle(
                                  fontSize: 13,
                                  fontWeight: FontWeight.w700,
                                  color: statusColor,
                                  fontFeatures: const [
                                    FontFeature.tabularFigures(),
                                  ],
                                ),
                              ),
                            ],
                          ),
                          const SizedBox(height: 8),
                          ClipRRect(
                            borderRadius: BorderRadius.circular(999),
                            child: TweenAnimationBuilder<double>(
                              tween: Tween<double>(end: c.progress),
                              duration: QingMotion.durationOf(
                                context,
                                QingMotion.fast,
                              ),
                              curve: QingMotion.emphasizedDecel,
                              builder: (context, val, _) {
                                return LinearProgressIndicator(
                                  value:
                                      c.running && c.progress <= 0 ? null : val,
                                  minHeight: 6,
                                  color: statusColor,
                                  backgroundColor:
                                      statusColor.withValues(alpha: 0.14),
                                );
                              },
                            ),
                          ),
                          if (rawDetail.isNotEmpty) ...[
                            const SizedBox(height: 10),
                            Container(
                              width: double.infinity,
                              padding: const EdgeInsets.symmetric(
                                horizontal: 10,
                                vertical: 7,
                              ),
                              decoration: BoxDecoration(
                                color: theme.colorScheme.surfaceContainerHighest
                                    .withValues(alpha: 0.65),
                                borderRadius: BorderRadius.circular(8),
                              ),
                              child: Text(
                                rawDetail,
                                maxLines: 2,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  fontSize: 11,
                                  height: 1.35,
                                  fontFamily: 'monospace',
                                  color: theme.colorScheme.onSurfaceVariant,
                                ),
                              ),
                            ),
                          ],
                          if (c.running) ...[
                            const SizedBox(height: 10),
                            Center(
                              child: Text(
                                l10n.certProgCollapseHint,
                                style: TextStyle(
                                  fontSize: 11,
                                  color: theme.colorScheme.onSurfaceVariant
                                      .withValues(alpha: 0.78),
                                ),
                              ),
                            ),
                          ],
                        ],
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
  }

  Widget _buildFloatingPill(
    BuildContext context,
    AppLocalizations l10n,
    CertProgressController c,
  ) {
    final theme = Theme.of(context);
    final statusColor = _statusColor(theme, c);
    final isFailed = !c.running && c.succeeded != true;
    final safePadding = MediaQuery.paddingOf(context);

    return LayoutBuilder(
      builder: (context, constraints) {
        final vp = Size(constraints.maxWidth, constraints.maxHeight);
        final defaultOffset = Offset(
          vp.width - _pillWidth - 14,
          vp.height - safePadding.bottom - _pillHeight - 108,
        );
        final pos = _clampOffset(_pillOffset ?? defaultOffset, vp, safePadding);

        return Stack(
          children: [
            Positioned(
              left: pos.dx,
              top: pos.dy,
              width: _pillWidth,
              height: _pillHeight,
              child: GestureDetector(
                key: const ValueKey('cert_prog_floating_pill'),
                onPanUpdate: (details) {
                  setState(() {
                    _pillOffset = _clampOffset(
                      pos + details.delta,
                      vp,
                      safePadding,
                    );
                  });
                },
                onTap: (c.running || isFailed) ? c.expand : c.dismiss,
                child: Semantics(
                  button: true,
                  label: (c.running || isFailed)
                      ? l10n.certProgExpandTip
                      : l10n.commonClose,
                  child: Material(
                    color: const Color(0xEB1A1D24),
                    borderRadius: BorderRadius.circular(22),
                    elevation: 10,
                    shadowColor: Colors.black.withValues(alpha: 0.45),
                    child: Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 11,
                        vertical: 8,
                      ),
                      decoration: BoxDecoration(
                        borderRadius: BorderRadius.circular(22),
                        border: Border.all(
                          color: isFailed
                              ? statusColor.withValues(alpha: 0.72)
                              : Colors.white.withValues(alpha: 0.22),
                        ),
                      ),
                      child: Row(
                        children: [
                          SizedBox(
                            width: 26,
                            height: 26,
                            child: Stack(
                              alignment: Alignment.center,
                              children: [
                                CircularProgressIndicator(
                                  value: c.running
                                      ? (c.progress > 0 ? c.progress : null)
                                      : 1.0,
                                  strokeWidth: 2.6,
                                  color: statusColor,
                                  backgroundColor:
                                      Colors.white.withValues(alpha: 0.16),
                                ),
                                Icon(
                                  _statusIcon(c),
                                  size: 13,
                                  color: Colors.white,
                                ),
                              ],
                            ),
                          ),
                          const SizedBox(width: 9),
                          Expanded(
                            child: Column(
                              mainAxisAlignment: MainAxisAlignment.center,
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  _pillTitle(l10n, c),
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: const TextStyle(
                                    fontSize: 12,
                                    fontWeight: FontWeight.w700,
                                    color: Colors.white,
                                    fontFeatures: [
                                      FontFeature.tabularFigures(),
                                    ],
                                  ),
                                ),
                                const SizedBox(height: 1),
                                Text(
                                  _stageText(l10n, c),
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: const TextStyle(
                                    fontSize: 10.5,
                                    color: Color(0xCCCBD5E1),
                                  ),
                                ),
                              ],
                            ),
                          ),
                          const SizedBox(width: 4),
                          Icon(
                            (c.running || isFailed)
                                ? Icons.open_in_full_rounded
                                : Icons.close_rounded,
                            size: 14,
                            color: Colors.white.withValues(alpha: 0.72),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ],
        );
      },
    );
  }
}
