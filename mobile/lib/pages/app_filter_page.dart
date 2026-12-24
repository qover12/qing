import 'dart:async';
import 'dart:typed_data';
import 'package:flutter/material.dart';
import '../core/native_bridge.dart';
import '../state/capture_controller.dart';
import '../theme/qing_theme.dart';
import '../widgets/glass_nav_bar.dart';
import '../l10n/generated/app_localizations.dart';
import '../state/locale_controller.dart';

class AppFilterPage extends StatefulWidget {
  final CaptureController ctrl;

  const AppFilterPage({super.key, required this.ctrl});

  @override
  State<AppFilterPage> createState() => _AppFilterPageState();
}

class _AppFilterPageState extends State<AppFilterPage> {
  static const double _kRowHeight = 60.0;
  static const double _kHeaderHeight = 32.0;

  late String _mode;
  late Set<String> _selected;
  // 进入页面或切换模式时快照已选集合，勾选时不立即跳行以防误触
  late Set<String> _pinnedSnapshot;

  bool _includeSystem = false;
  bool _loading = false;
  bool _hasLoadedCurrent = false;
  String _query = '';
  List<InstalledApp> _apps = const [];

  final ScrollController _scrollCtrl = ScrollController();
  Timer? _prefetchDebounce;
  List<_ListEntry> _entries = const [];
  List<InstalledApp> _lastFilteredApps = const [];

  @override
  void initState() {
    super.initState();
    _mode = widget.ctrl.prefs.filterMode;
    _selected = widget.ctrl.prefs.filterPackages.toSet();
    _pinnedSnapshot = Set<String>.from(_selected);

    // 仅在非「全部」模式时按需加载列表，避免进入即扫描耗电
    if (_mode != 'all') {
      _initUserAppsFromCacheOrLoad();
    }
  }

  @override
  void dispose() {
    _prefetchDebounce?.cancel();
    _scrollCtrl.dispose();
    super.dispose();
  }

  void _initUserAppsFromCacheOrLoad() {
    final cached = widget.ctrl.cachedUserApps;
    if (!_includeSystem && cached != null) {
      _apps = cached;
      _loading = false;
      _hasLoadedCurrent = true;
      _rebuildEntries();
      _scheduleViewportPrefetch(immediate: true);
      return;
    }
    _loadApps();
  }

  Future<void> _loadApps() async {
    if (_loading) return;
    setState(() => _loading = true);
    try {
      final list = await widget.ctrl.loadInstalledApps(
        includeSystem: _includeSystem,
      );
      if (!mounted) return;
      setState(() {
        _apps = list;
        _hasLoadedCurrent = true;
        _loading = false;
        _rebuildEntries();
      });
      _scheduleViewportPrefetch(immediate: true);
    } catch (_) {
      if (mounted) setState(() => _loading = false);
    }
  }

  void _onModeChanged(String next) {
    if (_mode == next) return;
    setState(() {
      _mode = next;
      _pinnedSnapshot = Set<String>.from(_selected);
      if (_mode != 'all') {
        _rebuildEntries();
      }
    });
    if (_mode != 'all' && !_hasLoadedCurrent) {
      _initUserAppsFromCacheOrLoad();
    } else if (_mode != 'all') {
      _scheduleViewportPrefetch(immediate: true);
    }
  }

  void _onQueryChanged(String value) {
    setState(() {
      _query = value;
      _rebuildEntries();
    });
    _scheduleViewportPrefetch(immediate: false);
  }

  void _onToggleSystem(bool includeSys) {
    if (_includeSystem == includeSys) return;
    setState(() {
      _includeSystem = includeSys;
      _hasLoadedCurrent = false;
      // 切回用户应用时若已有内存缓存则秒切，不闪加载态
      if (!includeSys && widget.ctrl.cachedUserApps != null) {
        _apps = widget.ctrl.cachedUserApps!;
        _hasLoadedCurrent = true;
        _rebuildEntries();
      }
    });
    if (!_hasLoadedCurrent) {
      _loadApps();
    } else {
      _scheduleViewportPrefetch(immediate: true);
    }
  }

  void _rebuildEntries() {
    final q = _query.trim().toLowerCase();
    final filtered = <InstalledApp>[];
    for (final a in _apps) {
      if (q.isEmpty ||
          a.label.toLowerCase().contains(q) ||
          a.pkg.toLowerCase().contains(q)) {
        filtered.add(a);
      }
    }
    _lastFilteredApps = filtered;

    if (filtered.isEmpty) {
      _entries = const [];
      return;
    }

    final pinned = <InstalledApp>[];
    final others = <InstalledApp>[];
    for (final a in filtered) {
      if (_pinnedSnapshot.contains(a.pkg)) {
        pinned.add(a);
      } else {
        others.add(a);
      }
    }

    final next = <_ListEntry>[];
    if (pinned.isNotEmpty) {
      next.add(_ListEntry.header(isPinned: true, count: pinned.length));
      for (final a in pinned) {
        next.add(_ListEntry.app(a));
      }
      if (others.isNotEmpty) {
        next.add(_ListEntry.header(isPinned: false, count: others.length));
      }
    }
    for (final a in others) {
      next.add(_ListEntry.app(a));
    }
    _entries = next;
  }

  void _scheduleViewportPrefetch({required bool immediate}) {
    _prefetchDebounce?.cancel();
    if (immediate) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _prefetchVisibleIcons();
      });
      return;
    }
    _prefetchDebounce = Timer(const Duration(milliseconds: 90), () {
      if (mounted) _prefetchVisibleIcons();
    });
  }

  void _prefetchVisibleIcons() {
    if (_entries.isEmpty) return;
    final offset = _scrollCtrl.hasClients ? _scrollCtrl.offset : 0.0;
    final viewportHeight = _scrollCtrl.hasClients
        ? _scrollCtrl.position.viewportDimension
        : 720.0;
    final firstIdx = (offset / _kRowHeight).floor().clamp(0, _entries.length);
    final visibleCount = (viewportHeight / _kRowHeight).ceil();
    final start = (firstIdx - 3).clamp(0, _entries.length);
    final end = (firstIdx + visibleCount + 6).clamp(0, _entries.length);

    final pkgs = <String>[];
    for (var i = start; i < end; i++) {
      final entry = _entries[i];
      if (entry.app != null && !widget.ctrl.isIconCached(entry.app!.pkg)) {
        pkgs.add(entry.app!.pkg);
      }
    }
    if (pkgs.isEmpty && _lastFilteredApps.isNotEmpty && start == 0) {
      for (final a in _lastFilteredApps.take(20)) {
        if (!widget.ctrl.isIconCached(a.pkg)) pkgs.add(a.pkg);
      }
    }
    if (pkgs.isNotEmpty) {
      widget.ctrl.prefetchIcons(pkgs);
    }
  }

  Future<void> _save() async {
    if (_mode == 'whitelist' && _selected.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(AppLocalizations.of(context)!.appFilterErrAllowlistEmpty),
        ),
      );
      return;
    }
    final wasRunning = widget.ctrl.status.capturing;
    try {
      await widget.ctrl.updatePrefs({
        'filterMode': _mode,
        'filterPackages': _selected.toList()..sort(),
      });
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(AppLocalizations.of(context)!.appFilterSaveErr('$e')),
        ),
      );
      return;
    }
    var reapplyOk = true;
    String? reapplyErr;
    if (wasRunning) {
      try {
        final res = await NativeBridge.startCapture();
        reapplyOk = res['ok'] == true && res['started'] == true;
        if (!reapplyOk) {
          reapplyErr = (res['error'] as String?) ??
              LocaleController.currentL10n.appFilterReapplyFallback;
        }
      } catch (e) {
        reapplyOk = false;
        reapplyErr = '$e';
      }
    }
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(
          !wasRunning
              ? AppLocalizations.of(context)!.appFilterSavedOnly
              : (reapplyOk
                  ? AppLocalizations.of(context)!.appFilterSavedReapplied
                  : AppLocalizations.of(context)!
                      .appFilterSavedRestartFail(reapplyErr ?? '')),
        ),
      ),
    );
    Navigator.of(context).pop();
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context)!;
    final cs = Theme.of(context).colorScheme;
    final accent = cs.primary;

    return Scaffold(
      appBar: AppBar(
        title: Text(l10n.appFilterTitle),
        actions: [
          TextButton(
            onPressed: _save,
            child: Text(
              l10n.commonSave,
              style: TextStyle(fontWeight: FontWeight.w700, color: accent),
            ),
          ),
        ],
      ),
      body: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(14, 10, 14, 8),
            child: QingSegmentedTabs<String>(
              items: [
                ('all', l10n.appFilterModeAll),
                ('whitelist', l10n.appFilterModeWhitelist),
                ('blacklist', l10n.appFilterModeBlacklist),
              ],
              selected: _mode,
              onChanged: _onModeChanged,
            ),
          ),
          if (_mode != 'all') ...[
            Padding(
              padding: const EdgeInsets.fromLTRB(14, 2, 14, 6),
              child: Row(
                children: [
                  Expanded(
                    child: TextField(
                      onChanged: _onQueryChanged,
                      decoration: InputDecoration(
                        hintText: l10n.appFilterSearchHint,
                        prefixIcon: const Icon(Icons.search_rounded, size: 19),
                        isDense: true,
                        border: const OutlineInputBorder(),
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  FilterChip(
                    label: Text(
                      l10n.appFilterSystemApps,
                      style: const TextStyle(fontSize: 12),
                    ),
                    selected: _includeSystem,
                    showCheckmark: false,
                    selectedColor: accent,
                    labelStyle: TextStyle(
                      color: _includeSystem ? inkOnAccent(accent) : null,
                    ),
                    onSelected: _onToggleSystem,
                  ),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 2),
              child: Row(
                children: [
                  Text(
                    l10n.appFilterSelectedAppsCount(_selected.length),
                    style: TextStyle(
                      fontSize: 12,
                      color: cs.onSurfaceVariant,
                    ),
                  ),
                  const Spacer(),
                  if (_selected.isNotEmpty)
                    TextButton(
                      onPressed: () => setState(() => _selected.clear()),
                      child: Text(l10n.appFilterClearSelection),
                    ),
                ],
              ),
            ),
            if (_loading && _apps.isNotEmpty)
              const LinearProgressIndicator(minHeight: 2)
            else
              const Divider(height: 1),
            Expanded(
              child: _loading && _apps.isEmpty
                  ? _AppSkeletonList(rowHeight: _kRowHeight)
                  : NotificationListener<ScrollNotification>(
                      onNotification: (n) {
                        if (n is ScrollEndNotification) {
                          _scheduleViewportPrefetch(immediate: true);
                        } else if (n is ScrollUpdateNotification) {
                          _scheduleViewportPrefetch(immediate: false);
                        }
                        return false;
                      },
                      child: ListView.builder(
                        controller: _scrollCtrl,
                        itemCount: _entries.length,
                        itemBuilder: (context, i) {
                          final entry = _entries[i];
                          if (entry.isHeader) {
                            return Container(
                              height: _kHeaderHeight,
                              padding: const EdgeInsets.symmetric(horizontal: 14),
                              alignment: Alignment.centerLeft,
                              color: cs.surfaceContainerHighest
                                  .withValues(alpha: 0.45),
                              child: Text(
                                entry.isPinnedHeader
                                    ? l10n.appFilterSelectedAppsCount(entry.count)
                                    : l10n.commonAll,
                                style: TextStyle(
                                  fontSize: 11.5,
                                  fontWeight: FontWeight.w600,
                                  color: cs.onSurfaceVariant,
                                ),
                              ),
                            );
                          }
                          final app = entry.app!;
                          final checked = _selected.contains(app.pkg);
                          return _AppFilterRow(
                            key: ValueKey(app.pkg),
                            ctrl: widget.ctrl,
                            app: app,
                            checked: checked,
                            height: _kRowHeight,
                            onToggle: () {
                              setState(() {
                                if (checked) {
                                  _selected.remove(app.pkg);
                                } else {
                                  _selected.add(app.pkg);
                                }
                              });
                            },
                          );
                        },
                      ),
                    ),
            ),
          ] else
            Expanded(
              child: Center(
                child: Padding(
                  padding: const EdgeInsets.all(28),
                  child: Text(
                    l10n.appFilterAllModeHint,
                    textAlign: TextAlign.center,
                    style: TextStyle(
                      fontSize: 13,
                      height: 1.55,
                      color: cs.onSurfaceVariant,
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

class _ListEntry {
  final InstalledApp? app;
  final bool isPinnedHeader;
  final int count;

  const _ListEntry.app(InstalledApp this.app)
      : isPinnedHeader = false,
        count = 0;

  const _ListEntry.header({required bool isPinned, required this.count})
      : app = null,
        isPinnedHeader = isPinned;

  bool get isHeader => app == null;
}

class _AppFilterRow extends StatelessWidget {
  final CaptureController ctrl;
  final InstalledApp app;
  final bool checked;
  final double height;
  final VoidCallback onToggle;

  const _AppFilterRow({
    super.key,
    required this.ctrl,
    required this.app,
    required this.checked,
    required this.height,
    required this.onToggle,
  });

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return RepaintBoundary(
      child: InkWell(
        onTap: onToggle,
        child: SizedBox(
          height: height,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 14),
            child: Row(
              children: [
                _AppIconView(
                  ctrl: ctrl,
                  pkg: app.pkg,
                  label: app.label,
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    mainAxisAlignment: MainAxisAlignment.center,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        app.label,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                          fontSize: 14,
                          fontWeight: FontWeight.w500,
                        ),
                      ),
                      const SizedBox(height: 1),
                      Text(
                        app.pkg,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 11.5,
                          color: cs.onSurfaceVariant,
                        ),
                      ),
                    ],
                  ),
                ),
                Checkbox(
                  value: checked,
                  onChanged: (_) => onToggle(),
                  materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  visualDensity: VisualDensity.compact,
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// 独立监听 iconsVersion，仅重绘图标区域并在到位后 150ms 淡入。
class _AppIconView extends StatelessWidget {
  final CaptureController ctrl;
  final String pkg;
  final String label;

  const _AppIconView({
    required this.ctrl,
    required this.pkg,
    required this.label,
  });

  static Color _avatarColor(String seed, Brightness brightness) {
    final hash = seed.codeUnits.fold<int>(0, (h, c) => (h * 31 + c) & 0x7fffffff);
    final hue = (hash % 360).toDouble();
    final isDark = brightness == Brightness.dark;
    return HSLColor.fromAHSL(
      1.0,
      hue,
      isDark ? 0.34 : 0.42,
      isDark ? 0.30 : 0.86,
    ).toColor();
  }

  static String _initial(String label, String pkg) {
    final text = label.trim().isNotEmpty ? label.trim() : pkg.trim();
    if (text.isEmpty) return '?';
    return String.fromCharCode(text.runes.first).toUpperCase();
  }

  @override
  Widget build(BuildContext context) {
    final brightness = Theme.of(context).brightness;
    final isDark = brightness == Brightness.dark;
    final bg = _avatarColor(pkg, brightness);
    final fg = isDark
        ? Colors.white.withValues(alpha: 0.88)
        : Colors.black.withValues(alpha: 0.72);
    final initial = _initial(label, pkg);

    return ListenableBuilder(
      listenable: ctrl.iconsVersion,
      builder: (context, _) {
        final Uint8List? bytes = ctrl.peekIcon(pkg);
        return Container(
          width: 36,
          height: 36,
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(9),
            color: bg,
          ),
          clipBehavior: Clip.antiAlias,
          child: AnimatedSwitcher(
            duration: const Duration(milliseconds: 150),
            switchInCurve: Curves.easeOut,
            switchOutCurve: Curves.easeIn,
            child: bytes != null
                ? Image.memory(
                    bytes,
                    key: const ValueKey('img'),
                    width: 36,
                    height: 36,
                    fit: BoxFit.cover,
                    gaplessPlayback: true,
                    cacheWidth: 96,
                    cacheHeight: 96,
                  )
                : Center(
                    key: const ValueKey('placeholder'),
                    child: Text(
                      initial,
                      style: TextStyle(
                        fontSize: 15,
                        fontWeight: FontWeight.w600,
                        color: fg,
                      ),
                    ),
                  ),
          ),
        );
      },
    );
  }
}

/// 静态骨架占位（无动画 Ticker，冷加载阶段零额外 GPU/CPU 唤醒）。
class _AppSkeletonList extends StatelessWidget {
  final double rowHeight;

  const _AppSkeletonList({required this.rowHeight});

  @override
  Widget build(BuildContext context) {
    final barColor = Theme.of(context)
        .colorScheme
        .surfaceContainerHighest
        .withValues(alpha: 0.75);

    return ListView.builder(
      physics: const NeverScrollableScrollPhysics(),
      itemCount: 10,
      itemBuilder: (context, i) {
        final titleW = (i % 3 == 0) ? 132.0 : ((i % 3 == 1) ? 98.0 : 156.0);
        final subW = (i % 2 == 0) ? 176.0 : 140.0;
        return SizedBox(
          height: rowHeight,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 14),
            child: Row(
              children: [
                Container(
                  width: 36,
                  height: 36,
                  decoration: BoxDecoration(
                    color: barColor,
                    borderRadius: BorderRadius.circular(9),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    mainAxisAlignment: MainAxisAlignment.center,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Container(
                        width: titleW,
                        height: 12,
                        decoration: BoxDecoration(
                          color: barColor,
                          borderRadius: BorderRadius.circular(4),
                        ),
                      ),
                      const SizedBox(height: 6),
                      Container(
                        width: subW,
                        height: 9.5,
                        decoration: BoxDecoration(
                          color: barColor.withValues(alpha: 0.55),
                          borderRadius: BorderRadius.circular(4),
                        ),
                      ),
                    ],
                  ),
                ),
                Container(
                  width: 18,
                  height: 18,
                  decoration: BoxDecoration(
                    color: barColor.withValues(alpha: 0.65),
                    borderRadius: BorderRadius.circular(4),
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
