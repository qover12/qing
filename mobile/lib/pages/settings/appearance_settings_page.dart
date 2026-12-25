import 'package:flutter/material.dart';
import '../../core/native_bridge.dart';
import '../../l10n/generated/app_localizations.dart';
import '../../state/locale_controller.dart';
import '../../theme/qing_theme.dart';
import '../../widgets/glass_nav_bar.dart';
import '../../widgets/qing_ui_kit.dart';
import 'settings_widgets.dart';
import '../../theme/qing_motion.dart';

/// 二级设置页：外观模式、界面语言与强调色配置（APK 多语言试点页）。
class AppearanceSettingsPage extends StatefulWidget {
  final ThemeController themeCtrl;
  final LocaleController? localeCtrl;
  final String? kernelApiAddr;

  const AppearanceSettingsPage({
    super.key,
    required this.themeCtrl,
    this.localeCtrl,
    this.kernelApiAddr,
  });

  @override
  State<AppearanceSettingsPage> createState() => _AppearanceSettingsPageState();
}

class _AppearanceSettingsPageState extends State<AppearanceSettingsPage> {
  late Listenable _listenable;

  @override
  void initState() {
    super.initState();
    _listenable = _buildListenable();
  }

  @override
  void didUpdateWidget(covariant AppearanceSettingsPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.themeCtrl != widget.themeCtrl ||
        oldWidget.localeCtrl != widget.localeCtrl) {
      _listenable = _buildListenable();
    }
  }

  Listenable _buildListenable() {
    return widget.localeCtrl == null
        ? widget.themeCtrl
        : Listenable.merge([widget.themeCtrl, widget.localeCtrl!]);
  }

  String _accentName(AppLocalizations l10n, String hex) {
    return localizedAccentName(l10n, hex);
  }

  Future<void> _showCustomAccentDialog(AppLocalizations l10n) async {
    final ctrl = TextEditingController(text: widget.themeCtrl.accentHex);
    String? errMsg;
    await showQingDialog<void>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDlg) {
          final preview = parseHexColor(ctrl.text);
          return AlertDialog(
            title: Text(l10n.appearanceCustomAccentTitle),
            content: Row(
              children: [
                Container(
                  width: 36,
                  height: 36,
                  decoration: BoxDecoration(
                    color: preview ?? Colors.transparent,
                    shape: BoxShape.circle,
                    border: Border.all(
                      color: Theme.of(ctx).colorScheme.outlineVariant,
                    ),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: TextField(
                    controller: ctrl,
                    autofocus: true,
                    style: const TextStyle(fontFamily: 'monospace'),
                    decoration: InputDecoration(
                      labelText: l10n.appearanceCustomAccentLabel,
                      hintText: '#38bdf8',
                      errorText: errMsg,
                      isDense: true,
                    ),
                    onChanged: (_) => setDlg(() => errMsg = null),
                  ),
                ),
              ],
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(ctx),
                child: Text(l10n.commonCancel),
              ),
              FilledButton(
                onPressed: () async {
                  final ok = await widget.themeCtrl.setCustomAccentHex(ctrl.text);
                  if (!ok) {
                    if (ctx.mounted) {
                      setDlg(() => errMsg = l10n.appearanceCustomAccentError);
                    }
                    return;
                  }
                  NativeBridge.updateOverlayAccent(
                    widget.themeCtrl.accent.toARGB32(),
                  );
                  if (ctx.mounted) Navigator.pop(ctx);
                },
                child: Text(l10n.commonApply),
              ),
            ],
          );
        },
      ),
    );
    ctrl.dispose();
  }

  Widget _buildLanguageSection(BuildContext context, AppLocalizations l10n, LocaleController localeCtrl) {
    final theme = Theme.of(context);
    final accent = widget.themeCtrl.accent;
    final options = <(String, String)>[
      ('system', l10n.commonFollowSystem),
      ...kSupportedLocaleOptions.map((o) => (o.mode, o.nativeName)),
    ];
    return SettingsSectionCard(
      title: l10n.appearanceLanguage,
      children: [
        Padding(
          padding: const EdgeInsets.all(14),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: options.map((entry) {
                  final mode = entry.$1;
                  final label = entry.$2;
                  final selected = localeCtrl.mode == mode;
                  return ChoiceChip(
                    key: ValueKey('locale_$mode'),
                    label: Text(label),
                    selected: selected,
                    showCheckmark: false,
                    chipAnimationStyle: kQingChipNoJumpAnimation,
                    selectedColor: accent.withValues(alpha: 0.22),
                    side: BorderSide(
                      color: selected
                          ? accent
                          : theme.colorScheme.outlineVariant,
                      width: 1.2,
                    ),
                    labelStyle: TextStyle(
                      fontSize: 12.5,
                      fontWeight: FontWeight.w600,
                      color: selected
                          ? theme.colorScheme.onSurface
                          : theme.colorScheme.onSurfaceVariant,
                    ),
                    onSelected: (_) {
                      if (selected) return;
                      localeCtrl.setMode(
                        mode,
                        kernelApiAddr: widget.kernelApiAddr,
                      );
                    },
                  );
                }).toList(),
              ),
              const SizedBox(height: 8),
              Text(
                l10n.appearanceLanguageHint,
                style: TextStyle(
                  fontSize: 12,
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
            ],
          ),
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: _listenable,
      builder: (context, _) {
        final l10n = AppLocalizations.of(context)!;
        final theme = Theme.of(context);
        final accent = widget.themeCtrl.accent;
        final accentHex = widget.themeCtrl.accentHex;
        final accentLabel = _accentName(l10n, accentHex);

        return Scaffold(
          appBar: AppBar(title: Text(l10n.appearanceTitle)),
          body: ListView(
            padding: const EdgeInsets.fromLTRB(14, 10, 14, 32),
            children: [
              // 1. 界面实时预览
              SettingsSectionCard(
                title: l10n.appearancePreview,
                children: [
                  Padding(
                    padding: const EdgeInsets.all(14),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            const QingBadgeTag(
                              text: 'GET',
                              color: Color(0xFF10B981),
                              mono: true,
                            ),
                            const SizedBox(width: 6),
                            const QingBadgeTag(
                              text: '200',
                              color: Color(0xFF16A34A),
                              mono: true,
                            ),
                            const SizedBox(width: 6),
                            Flexible(
                              child: QingBadgeTag(
                                text: 'HTTPS',
                                color: accent,
                                filled: true,
                              ),
                            ),
                            const Spacer(),
                            Text(
                              '42 ms',
                              style: TextStyle(
                                fontSize: 11.5,
                                fontFamily: 'monospace',
                                color: theme.colorScheme.onSurfaceVariant,
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 8),
                        Text(
                          'api.example.com/v2/profile',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 13.5,
                            fontWeight: FontWeight.w600,
                            fontFamily: 'monospace',
                            color: theme.colorScheme.onSurface,
                          ),
                        ),
                        const SizedBox(height: 12),
                        Row(
                          children: [
                            Expanded(
                              child: FilledButton.icon(
                                style: FilledButton.styleFrom(
                                  backgroundColor: accent,
                                  foregroundColor: inkOnAccent(accent),
                                  visualDensity: VisualDensity.compact,
                                ),
                                onPressed: () {},
                                icon: const Icon(Icons.play_arrow_rounded, size: 17),
                                label: Text(
                                  l10n.appearanceAccentButton,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ],
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 16),

              // 2. 界面语言
              if (widget.localeCtrl != null) ...[
                _buildLanguageSection(context, l10n, widget.localeCtrl!),
                const SizedBox(height: 16),
              ],

              // 3. 外观模式
              SettingsSectionCard(
                title: l10n.appearanceThemeMode,
                children: [
                  Padding(
                    padding: const EdgeInsets.all(14),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        QingSegmentedTabs<ThemeMode>(
                          items: [
                            (ThemeMode.system, l10n.commonFollowSystem),
                            (ThemeMode.light, l10n.appearanceThemeLight),
                            (ThemeMode.dark, l10n.appearanceThemeDark),
                          ],
                          selected: widget.themeCtrl.themeMode,
                          onChanged: widget.themeCtrl.setThemeMode,
                        ),
                        const SizedBox(height: 8),
                        Text(
                          l10n.appearanceThemeSystemHint,
                          style: TextStyle(
                            fontSize: 12,
                            color: theme.colorScheme.onSurfaceVariant,
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 16),

              // 4. 主题强调色
              SettingsSectionCard(
                title: l10n.appearanceAccentTitle,
                headerTrailing: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Container(
                      width: 10,
                      height: 10,
                      decoration: BoxDecoration(
                        color: accent,
                        shape: BoxShape.circle,
                        border: Border.all(
                          color: theme.colorScheme.outlineVariant,
                          width: 0.8,
                        ),
                      ),
                    ),
                    const SizedBox(width: 6),
                    Text(
                      '$accentLabel ${accentHex.toUpperCase()}',
                      style: TextStyle(
                        fontSize: 11.5,
                        fontFamily: 'monospace',
                        fontWeight: FontWeight.w600,
                        color: theme.colorScheme.onSurfaceVariant,
                      ),
                    ),
                  ],
                ),
                children: [
                  Padding(
                    padding: const EdgeInsets.all(14),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          l10n.appearanceAccentHint,
                          style: TextStyle(
                            fontSize: 12,
                            height: 1.4,
                            color: theme.colorScheme.onSurfaceVariant,
                          ),
                        ),
                        const SizedBox(height: 12),
                        Wrap(
                          spacing: 10,
                          runSpacing: 10,
                          children: [
                            ...kQingAccents.map((sw) {
                              final selected = accentHex == sw.hex;
                              final swName = localizedAccentName(
                                l10n,
                                sw.hex,
                                fallback: sw.name,
                              );
                              return Tooltip(
                                message: swName,
                                child: QingPressable(
                                  pressedScale: 0.9,
                                  child: InkWell(
                                    borderRadius: BorderRadius.circular(20),
                                    onTap: () {
                                      QingHaptics.selection();
                                      widget.themeCtrl.setAccent(sw);
                                      NativeBridge.updateOverlayAccent(
                                        sw.color.toARGB32(),
                                      );
                                    },
                                    child: AnimatedContainer(
                                      duration: QingMotion.durationOf(
                                        context,
                                        QingMotion.micro,
                                      ),
                                      curve: QingMotion.emphasizedDecel,
                                    width: 36,
                                    height: 36,
                                    decoration: BoxDecoration(
                                      color: sw.color,
                                      shape: BoxShape.circle,
                                      border: Border.all(
                                        color: selected
                                            ? theme.colorScheme.onSurface
                                            : Colors.transparent,
                                        width: 2.4,
                                      ),
                                      boxShadow: selected
                                          ? [
                                              BoxShadow(
                                                color: sw.color
                                                    .withValues(alpha: 0.45),
                                                blurRadius: 8,
                                              ),
                                            ]
                                          : null,
                                    ),
                                    child: selected
                                        ? Icon(
                                            Icons.check_rounded,
                                            size: 18,
                                            color: inkOnAccent(sw.color),
                                          )
                                        : null,
                                    ),
                                  ),
                                ),
                              );
                            }),
                            Tooltip(
                              message: l10n.appearanceCustomAccentTitle,
                              child: InkWell(
                                borderRadius: BorderRadius.circular(20),
                                onTap: () => _showCustomAccentDialog(l10n),
                                child: Container(
                                  width: 36,
                                  height: 36,
                                  decoration: BoxDecoration(
                                    shape: BoxShape.circle,
                                    border: Border.all(
                                      color: theme.colorScheme.outlineVariant,
                                      width: 1.5,
                                    ),
                                  ),
                                  child: const Icon(Icons.colorize_rounded,
                                      size: 18),
                                ),
                              ),
                            ),
                          ],
                        ),
                      ],
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 16),

              // 5. 底部导航玻璃
              SettingsSectionCard(
                title: l10n.appearanceNavGlassTitle,
                children: [
                  Padding(
                    padding: const EdgeInsets.fromLTRB(14, 14, 14, 12),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        // 实时预览条：悬浮在彩色徽标/文字之上，切换材质即时对比透光与磨砂质感
                        ClipRRect(
                          borderRadius: BorderRadius.circular(14),
                          child: SizedBox(
                            height: 82,
                            child: Stack(
                              fit: StackFit.expand,
                              children: [
                                DecoratedBox(
                                  decoration: BoxDecoration(
                                    color: theme.scaffoldBackgroundColor,
                                    border: Border.all(
                                      color: theme.colorScheme.outlineVariant
                                          .withValues(alpha: 0.5),
                                    ),
                                    borderRadius: BorderRadius.circular(14),
                                  ),
                                  child: Padding(
                                    padding: const EdgeInsets.symmetric(
                                      horizontal: 12,
                                      vertical: 8,
                                    ),
                                    child: Wrap(
                                      spacing: 8,
                                      runSpacing: 6,
                                      alignment: WrapAlignment.spaceAround,
                                      children: [
                                        const QingBadgeTag(
                                          text: 'GET 200',
                                          color: Color(0xFF10B981),
                                          mono: true,
                                          filled: true,
                                        ),
                                        const QingBadgeTag(
                                          text: 'POST 201',
                                          color: Color(0xFFF59E0B),
                                          mono: true,
                                          filled: true,
                                        ),
                                        QingBadgeTag(
                                          text: 'HTTPS /api/v2',
                                          color: accent,
                                          mono: true,
                                          filled: true,
                                        ),
                                        const QingBadgeTag(
                                          text: 'PUT 204',
                                          color: Color(0xFF3B82F6),
                                          mono: true,
                                          filled: true,
                                        ),
                                        const QingBadgeTag(
                                          text: 'DELETE 404',
                                          color: Color(0xFFEF4444),
                                          mono: true,
                                          filled: true,
                                        ),
                                        const QingBadgeTag(
                                          text: 'PATCH 200',
                                          color: Color(0xFF8B5CF6),
                                          mono: true,
                                          filled: true,
                                        ),
                                      ],
                                    ),
                                  ),
                                ),
                                Align(
                                  alignment: Alignment.center,
                                  child: IgnorePointer(
                                    child: MediaQuery.removePadding(
                                      context: context,
                                      removeBottom: true,
                                      child: GlassFloatingNavBar(
                                        selectedIndex: 0,
                                        glassStyle:
                                            widget.themeCtrl.navGlassStyle,
                                        onSelected: (_) {},
                                        items: [
                                          GlassNavItem(
                                            icon: Icons.radar_outlined,
                                            selectedIcon: Icons.radar_rounded,
                                            label: l10n.navCapture,
                                          ),
                                          GlassNavItem(
                                            icon: Icons.construction_outlined,
                                            selectedIcon:
                                                Icons.construction_rounded,
                                            label: l10n.navTools,
                                          ),
                                          GlassNavItem(
                                            icon: Icons.settings_outlined,
                                            selectedIcon:
                                                Icons.settings_rounded,
                                            label: l10n.navSettings,
                                          ),
                                        ],
                                      ),
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ),
                        const SizedBox(height: 12),
                        QingSegmentedTabs<NavGlassStyle>(
                          items: [
                            (NavGlassStyle.clear, l10n.appearanceNavGlassClear),
                            (
                              NavGlassStyle.frosted,
                              l10n.appearanceNavGlassFrosted,
                            ),
                          ],
                          selected: widget.themeCtrl.navGlassStyle,
                          onChanged: widget.themeCtrl.setNavGlassStyle,
                        ),
                        const SizedBox(height: 8),
                        Text(
                          l10n.appearanceNavGlassHint,
                          style: TextStyle(
                            fontSize: 12,
                            height: 1.35,
                            color: theme.colorScheme.onSurfaceVariant,
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ],
          ),
        );
      },
    );
  }
}
