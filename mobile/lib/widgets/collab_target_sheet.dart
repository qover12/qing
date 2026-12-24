import 'package:flutter/material.dart';
import '../core/desktop_grouping.dart';
import '../l10n/generated/app_localizations.dart';
import '../state/capture_controller.dart';
import '../state/locale_controller.dart';
import '../theme/qing_motion.dart';
import '../theme/qing_theme.dart';
import 'qing_ui_kit.dart';

/// 统一的端点胶囊组件：展示 `IP:端口` + 可选短标签 + 探测状态点/加载指示器。
class EndpointChip extends StatelessWidget {
  final DesktopEndpoint endpoint;
  final bool isActive;
  final bool probing;
  final bool disabled;
  final Color accent;
  final VoidCallback? onTap;
  final VoidCallback? onLongPress;
  final String? badgeText;
  final Color? badgeColor;

  const EndpointChip({
    super.key,
    required this.endpoint,
    required this.accent,
    this.isActive = false,
    this.probing = false,
    this.disabled = false,
    this.onTap,
    this.onLongPress,
    this.badgeText,
    this.badgeColor,
  });

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final isDark = theme.brightness == Brightness.dark;
    const green = Color(0xFF16A34A);
    const red = Color(0xFFDC2626);

    final Color dotColor;
    if (endpoint.lastProbeOk == false) {
      dotColor = red;
    } else if (isActive || endpoint.lastProbeOk == true) {
      dotColor = green;
    } else {
      dotColor = theme.colorScheme.outline.withValues(alpha: 0.65);
    }

    final borderColor = endpoint.lastProbeOk == false
        ? red.withValues(alpha: 0.72)
        : (isActive
            ? accent.withValues(alpha: 0.8)
            : (badgeColor?.withValues(alpha: 0.65) ??
                theme.colorScheme.outlineVariant));
    final bgColor = isActive
        ? accent.withValues(alpha: isDark ? 0.2 : 0.12)
        : (endpoint.lastProbeOk == false
            ? red.withValues(alpha: isDark ? 0.16 : 0.08)
            : theme.colorScheme.surfaceContainerHighest
                .withValues(alpha: isDark ? 0.45 : 0.6));

    return Material(
      color: bgColor,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(10),
        side: BorderSide(color: borderColor, width: isActive ? 1.25 : 0.9),
      ),
      child: InkWell(
        borderRadius: BorderRadius.circular(10),
        onTap: (disabled || probing) ? null : onTap,
        onLongPress: disabled ? null : onLongPress,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (probing)
                SizedBox(
                  width: 11,
                  height: 11,
                  child: CircularProgressIndicator(
                    strokeWidth: 1.8,
                    color: accent,
                  ),
                )
              else
                Container(
                  width: 7,
                  height: 7,
                  decoration: BoxDecoration(
                    color: dotColor,
                    shape: BoxShape.circle,
                  ),
                ),
              const SizedBox(width: 6),
              Text(
                endpoint.proxyAddr,
                style: TextStyle(
                  fontSize: 12,
                  fontFamily: 'monospace',
                  fontWeight: isActive ? FontWeight.w700 : FontWeight.w500,
                  color: isActive
                      ? readableAccentText(accent, theme.brightness)
                      : theme.colorScheme.onSurface,
                ),
              ),
              if (endpoint.label.isNotEmpty) ...[
                const SizedBox(width: 5),
                Text(
                  '· ${endpoint.label}',
                  style: TextStyle(
                    fontSize: 11,
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                ),
              ],
              if (badgeText != null && badgeText!.isNotEmpty) ...[
                const SizedBox(width: 6),
                Container(
                  padding:
                      const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                  decoration: BoxDecoration(
                    color: (badgeColor ?? accent).withValues(alpha: 0.16),
                    borderRadius: BorderRadius.circular(6),
                  ),
                  child: Text(
                    badgeText!,
                    style: TextStyle(
                      fontSize: 9.5,
                      fontWeight: FontWeight.w700,
                      color: badgeColor ??
                          readableAccentText(accent, theme.brightness),
                    ),
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

/// 弹出「编辑端点短标签」对话框。
Future<String?> showEndpointLabelDialog(
  BuildContext context, {
  required String proxyAddr,
  required String initialLabel,
}) async {
  final ctrl = TextEditingController(text: initialLabel);
  final result = await showQingDialog<String>(
    context: context,
    builder: (ctx) => AlertDialog(
      title: Text(AppLocalizations.of(ctx)!.collabEpLabelTitle),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            proxyAddr,
            style: const TextStyle(
              fontSize: 12.5,
              fontFamily: 'monospace',
              fontWeight: FontWeight.w600,
            ),
          ),
          const SizedBox(height: 10),
          TextField(
            controller: ctrl,
            autofocus: true,
            maxLength: 16,
            decoration: InputDecoration(
              hintText: AppLocalizations.of(ctx)!.collabEpLabelHint,
              isDense: true,
              border: const OutlineInputBorder(),
            ),
          ),
        ],
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(ctx),
          child: Text(AppLocalizations.of(ctx)!.commonCancel),
        ),
        FilledButton(
          onPressed: () => Navigator.pop(ctx, ctrl.text.trim()),
          child: Text(AppLocalizations.of(ctx)!.commonSave),
        ),
      ],
    ),
  );
  ctrl.dispose();
  return result;
}

/// 弹出「切换协同目标与端点」BottomSheet（协同页与抓包页协同态共用）。
Future<void> showCollabTargetPickerSheet(
  BuildContext context,
  CaptureController ctrl, {
  void Function(String msg)? onToast,
}) async {
  await showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    showDragHandle: true,
    builder: (sheetCtx) => _CollabTargetPickerSheetBody(
      ctrl: ctrl,
      onToast: onToast ??
          (msg) {
            if (!context.mounted) return;
            showQingToast(context, msg);
          },
    ),
  );
}

class _CollabTargetPickerSheetBody extends StatefulWidget {
  final CaptureController ctrl;
  final void Function(String msg) onToast;

  const _CollabTargetPickerSheetBody({
    required this.ctrl,
    required this.onToast,
  });

  @override
  State<_CollabTargetPickerSheetBody> createState() =>
      _CollabTargetPickerSheetBodyState();
}

class _CollabTargetPickerSheetBodyState
    extends State<_CollabTargetPickerSheetBody> {
  String? _probingKey;
  String? _errorMsg;

  Future<void> _selectGroup(GroupedDesktopTarget target) async {
    final err = await widget.ctrl.selectDesktop(
      target.activeProfile.id,
      switchMode: true,
    );
    if (!mounted) return;
    if (err != null) {
      setState(() => _errorMsg = err);
      return;
    }
    widget.onToast(
      LocaleController.currentL10n.collabSwitchedTarget(target.displayName),
    );
    Navigator.pop(context);
  }

  Future<void> _switchEndpoint(
    GroupedDesktopTarget target,
    DesktopEndpoint ep,
  ) async {
    final key = '${target.groupKey}|${ep.normalizedKey}';
    setState(() {
      _probingKey = key;
      _errorMsg = null;
    });
    final res = await widget.ctrl.switchDesktopEndpoint(
      target,
      ep,
      switchMode: true,
    );
    if (!mounted) return;
    setState(() => _probingKey = null);
    if (res.ok) {
      widget.onToast(
        LocaleController.currentL10n.collabEpSwitchedToast(ep.proxyAddr),
      );
      Navigator.pop(context);
    } else if (res.idConflict) {
      setState(() {
        _errorMsg = LocaleController.currentL10n.collabEpIdConflict;
      });
    } else {
      setState(() {
        _errorMsg = LocaleController.currentL10n.collabEpProbeFail(
          ep.proxyAddr,
          res.error ?? LocaleController.currentL10n.commonNoResponse,
        );
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final accent = theme.colorScheme.primary;
    final l10n = AppLocalizations.of(context)!;

    return AnimatedBuilder(
      animation: widget.ctrl.statusVersion,
      builder: (ctx, _) {
        final groups = widget.ctrl.groupedDesktops;
        return SafeArea(
          child: ConstrainedBox(
            constraints: BoxConstraints(
              maxHeight: MediaQuery.of(context).size.height * 0.72,
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(18, 2, 18, 10),
                  child: Row(
                    children: [
                      Text(
                        l10n.collabEpPickerTitle,
                        style: const TextStyle(
                          fontSize: 16,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                      const SizedBox(width: 8),
                      Text(
                        '(${groups.length})',
                        style: TextStyle(
                          fontSize: 13.5,
                          color: theme.colorScheme.onSurfaceVariant,
                        ),
                      ),
                    ],
                  ),
                ),
                if (_errorMsg != null)
                  Padding(
                    padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
                    child: Container(
                      width: double.infinity,
                      padding: const EdgeInsets.symmetric(
                        horizontal: 12,
                        vertical: 8,
                      ),
                      decoration: BoxDecoration(
                        color: const Color(0xFFDC2626).withValues(alpha: 0.12),
                        borderRadius: BorderRadius.circular(10),
                      ),
                      child: Text(
                        _errorMsg!,
                        style: const TextStyle(
                          fontSize: 12,
                          color: Color(0xFFDC2626),
                        ),
                      ),
                    ),
                  ),
                Flexible(
                  child: ListView.separated(
                    shrinkWrap: true,
                    padding: const EdgeInsets.fromLTRB(12, 0, 12, 16),
                    itemCount: groups.length,
                    separatorBuilder: (_, __) => const SizedBox(height: 8),
                    itemBuilder: (_, i) {
                      final g = groups[i];
                      final isCollabActive = g.isGroupActive &&
                          widget.ctrl.prefs.mode == 'collaborative';
                      return Card(
                        margin: EdgeInsets.zero,
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(14),
                          side: isCollabActive
                              ? BorderSide(
                                  color: accent.withValues(alpha: 0.72),
                                  width: 1.25,
                                )
                              : BorderSide(
                                  color: theme.colorScheme.outlineVariant
                                      .withValues(alpha: 0.55),
                                ),
                        ),
                        child: InkWell(
                          borderRadius: BorderRadius.circular(14),
                          onTap: _probingKey != null
                              ? null
                              : () => _selectGroup(g),
                          child: Padding(
                            padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Row(
                                  children: [
                                    Icon(
                                      g.isQingDesktop
                                          ? Icons.desktop_windows_rounded
                                          : Icons.lan_outlined,
                                      size: 19,
                                      color: isCollabActive
                                          ? accent
                                          : theme.colorScheme.onSurfaceVariant,
                                    ),
                                    const SizedBox(width: 8),
                                    Expanded(
                                      child: Text(
                                        g.displayName,
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                        style: const TextStyle(
                                          fontSize: 14.5,
                                          fontWeight: FontWeight.w700,
                                        ),
                                      ),
                                    ),
                                    if (!g.isQingDesktop)
                                      _SheetTag(
                                        text: g.activeProfile.normalizedProxyType
                                            .toUpperCase(),
                                        color: const Color(0xFF0284C7),
                                      )
                                    else if (g.extraEndpointCount > 0)
                                      _SheetTag(
                                        text: l10n.collabEpExtraCount(
                                          '${g.extraEndpointCount}',
                                        ),
                                        color: theme
                                            .colorScheme.onSurfaceVariant,
                                      ),
                                    if (isCollabActive) ...[
                                      const SizedBox(width: 6),
                                      _SheetTag(
                                        text: l10n.collabEpActiveBadge,
                                        color: accent,
                                      ),
                                    ],
                                  ],
                                ),
                                if (g.endpoints.length == 1) ...[
                                  const SizedBox(height: 5),
                                  Text(
                                    g.activeEndpoint.proxyAddr,
                                    style: TextStyle(
                                      fontSize: 12,
                                      fontFamily: 'monospace',
                                      color: theme.colorScheme.onSurfaceVariant,
                                    ),
                                  ),
                                ] else ...[
                                  const SizedBox(height: 9),
                                  Wrap(
                                    spacing: 6,
                                    runSpacing: 6,
                                    children: g.endpoints.map((ep) {
                                      final epKey =
                                          '${g.groupKey}|${ep.normalizedKey}';
                                      final epActive = g.isGroupActive &&
                                          ep.normalizedKey ==
                                              g.activeEndpoint.normalizedKey;
                                      return EndpointChip(
                                        endpoint: ep,
                                        accent: accent,
                                        isActive: epActive,
                                        probing: _probingKey == epKey,
                                        disabled: _probingKey != null &&
                                            _probingKey != epKey,
                                        onTap: () => _switchEndpoint(g, ep),
                                      );
                                    }).toList(),
                                  ),
                                ],
                              ],
                            ),
                          ),
                        ),
                      );
                    },
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }
}

/// 弹出「管理端点」BottomSheet：编辑端点短标签、探测切换、删除备用端点。
Future<void> showEndpointManageSheet(
  BuildContext context,
  CaptureController ctrl,
  GroupedDesktopTarget initialTarget, {
  void Function(String msg)? onToast,
}) async {
  await showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    showDragHandle: true,
    builder: (sheetCtx) => _EndpointManageSheetBody(
      ctrl: ctrl,
      groupKey: initialTarget.groupKey,
      onToast: onToast ??
          (msg) {
            if (!context.mounted) return;
            showQingToast(context, msg);
          },
    ),
  );
}

class _EndpointManageSheetBody extends StatefulWidget {
  final CaptureController ctrl;
  final String groupKey;
  final void Function(String msg) onToast;

  const _EndpointManageSheetBody({
    required this.ctrl,
    required this.groupKey,
    required this.onToast,
  });

  @override
  State<_EndpointManageSheetBody> createState() =>
      _EndpointManageSheetBodyState();
}

class _EndpointManageSheetBodyState extends State<_EndpointManageSheetBody> {
  String? _probingAddr;
  String? _errorMsg;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final accent = theme.colorScheme.primary;
    final l10n = AppLocalizations.of(context)!;

    return AnimatedBuilder(
      animation: widget.ctrl.statusVersion,
      builder: (ctx, _) {
        final groups = widget.ctrl.groupedDesktops;
        GroupedDesktopTarget? target;
        for (final g in groups) {
          if (g.groupKey == widget.groupKey) {
            target = g;
            break;
          }
        }
        if (target == null) {
          return const SizedBox.shrink();
        }
        final current = target;
        final canDelete = current.endpoints.length > 1;

        return SafeArea(
          child: ConstrainedBox(
            constraints: BoxConstraints(
              maxHeight: MediaQuery.of(context).size.height * 0.68,
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(18, 2, 18, 4),
                  child: Text(
                    l10n.collabEpManageTitle(current.displayName),
                    style: const TextStyle(
                      fontSize: 16,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
                Padding(
                  padding: const EdgeInsets.fromLTRB(18, 0, 18, 10),
                  child: Text(
                    canDelete
                        ? l10n.collabEpSectionHint
                        : l10n.collabEpKeepOneHint,
                    style: TextStyle(
                      fontSize: 12,
                      color: theme.colorScheme.onSurfaceVariant,
                    ),
                  ),
                ),
                if (_errorMsg != null)
                  Padding(
                    padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
                    child: Container(
                      width: double.infinity,
                      padding: const EdgeInsets.symmetric(
                        horizontal: 12,
                        vertical: 8,
                      ),
                      decoration: BoxDecoration(
                        color: const Color(0xFFDC2626).withValues(alpha: 0.12),
                        borderRadius: BorderRadius.circular(10),
                      ),
                      child: Text(
                        _errorMsg!,
                        style: const TextStyle(
                          fontSize: 12,
                          color: Color(0xFFDC2626),
                        ),
                      ),
                    ),
                  ),
                Flexible(
                  child: ListView.separated(
                    shrinkWrap: true,
                    padding: const EdgeInsets.fromLTRB(12, 0, 12, 16),
                    itemCount: current.endpoints.length,
                    separatorBuilder: (_, __) => const Divider(height: 1),
                    itemBuilder: (_, i) {
                      final ep = current.endpoints[i];
                      final isActive = ep.normalizedKey ==
                          current.activeEndpoint.normalizedKey;
                      final isBusy = _probingAddr == ep.normalizedKey;
                      return ListTile(
                        contentPadding:
                            const EdgeInsets.symmetric(horizontal: 8),
                        leading: isBusy
                            ? SizedBox(
                                width: 18,
                                height: 18,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                  color: accent,
                                ),
                              )
                            : Icon(
                                isActive
                                    ? Icons.radio_button_checked_rounded
                                    : Icons.radio_button_off_rounded,
                                color: isActive
                                    ? accent
                                    : theme.colorScheme.onSurfaceVariant,
                                size: 20,
                              ),
                        title: Row(
                          children: [
                            Flexible(
                              child: Text(
                                ep.proxyAddr,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: const TextStyle(
                                  fontSize: 13.5,
                                  fontFamily: 'monospace',
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            ),
                            if (isActive) ...[
                              const SizedBox(width: 6),
                              _SheetTag(
                                text: l10n.collabEpActiveBadge,
                                color: accent,
                              ),
                            ],
                          ],
                        ),
                        subtitle: ep.label.isNotEmpty
                            ? Text(
                                ep.label,
                                style: TextStyle(
                                  fontSize: 12,
                                  color: theme.colorScheme.onSurfaceVariant,
                                ),
                              )
                            : null,
                        onTap: isBusy
                            ? null
                            : () async {
                                setState(() {
                                  _probingAddr = ep.normalizedKey;
                                  _errorMsg = null;
                                });
                                final res = await widget.ctrl
                                    .switchDesktopEndpoint(current, ep);
                                if (!mounted) return;
                                setState(() => _probingAddr = null);
                                if (res.ok) {
                                  widget.onToast(
                                    LocaleController.currentL10n
                                        .collabEpSwitchedToast(ep.proxyAddr),
                                  );
                                } else if (res.idConflict) {
                                  setState(() {
                                    _errorMsg = LocaleController
                                        .currentL10n.collabEpIdConflict;
                                  });
                                } else {
                                  setState(() {
                                    _errorMsg = LocaleController.currentL10n
                                        .collabEpProbeFail(
                                      ep.proxyAddr,
                                      res.error ??
                                          LocaleController
                                              .currentL10n.commonNoResponse,
                                    );
                                  });
                                }
                              },
                        trailing: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            IconButton(
                              tooltip: l10n.collabEpLabelTitle,
                              icon: const Icon(Icons.label_outline_rounded,
                                  size: 19),
                              onPressed: () async {
                                final next = await showEndpointLabelDialog(
                                  context,
                                  proxyAddr: ep.proxyAddr,
                                  initialLabel: ep.label,
                                );
                                if (next == null) return;
                                await widget.ctrl.setEndpointLabel(
                                  current.groupKey,
                                  ep.proxyAddr,
                                  next,
                                );
                                if (!mounted) return;
                                widget.onToast(
                                  LocaleController.currentL10n
                                      .collabEpSavedLabel,
                                );
                              },
                            ),
                            if (!isActive && canDelete)
                              IconButton(
                                tooltip: l10n.collabEpDeleteTitle,
                                icon: const Icon(Icons.delete_outline_rounded,
                                    size: 19),
                                onPressed: () async {
                                  final ok = await showQingDialog<bool>(
                                    context: context,
                                    builder: (dCtx) => AlertDialog(
                                      title: Text(AppLocalizations.of(dCtx)!
                                          .collabEpDeleteTitle),
                                      content: Text(AppLocalizations.of(dCtx)!
                                          .collabEpDeleteConfirm(ep.proxyAddr)),
                                      actions: [
                                        TextButton(
                                          onPressed: () =>
                                              Navigator.pop(dCtx, false),
                                          child: Text(AppLocalizations.of(dCtx)!
                                              .commonCancel),
                                        ),
                                        FilledButton(
                                          onPressed: () =>
                                              Navigator.pop(dCtx, true),
                                          child: Text(AppLocalizations.of(dCtx)!
                                              .commonDelete),
                                        ),
                                      ],
                                    ),
                                  );
                                  if (ok != true) return;
                                  final removed = await widget.ctrl
                                      .removeEndpoint(current, ep);
                                  if (!mounted) return;
                                  if (removed) {
                                    widget.onToast(
                                      LocaleController.currentL10n
                                          .collabEpRemovedToast(ep.proxyAddr),
                                    );
                                  }
                                },
                              ),
                          ],
                        ),
                      );
                    },
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }
}

class _SheetTag extends StatelessWidget {
  final String text;
  final Color color;

  const _SheetTag({required this.text, required this.color});

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.14),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Text(
        text,
        style: TextStyle(
          fontSize: 10.5,
          fontWeight: FontWeight.w700,
          color: color,
        ),
      ),
    );
  }
}
