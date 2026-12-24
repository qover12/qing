import 'dart:async';
import 'package:flutter/material.dart';
import '../core/desktop_grouping.dart';
import '../core/native_bridge.dart';
import '../state/capture_controller.dart';
import '../theme/qing_theme.dart';
import '../widgets/collab_target_sheet.dart';
import '../widgets/confirm_dialog.dart';
import '../widgets/glass_nav_bar.dart';
import '../widgets/qing_ui_kit.dart';
import 'qr_scan_page.dart';
import '../l10n/generated/app_localizations.dart';
import '../state/locale_controller.dart';
import '../theme/qing_motion.dart';

class CollabPage extends StatefulWidget {
  final CaptureController ctrl;

  const CollabPage({super.key, required this.ctrl});

  @override
  State<CollabPage> createState() => _CollabPageState();
}

class _CollabPageState extends State<CollabPage> with WidgetsBindingObserver {
  static const Duration _autoRescanInterval = Duration(seconds: 12);
  static const int _autoMissThreshold = 2;

  late final TextEditingController _addrCtrl;
  late final TextEditingController _nameCtrl;
  late final TextEditingController _extUserCtrl;
  late final TextEditingController _extPassCtrl;
  final FocusNode _addrFocus = FocusNode();
  String _addKind = 'qing'; // qing | generic
  String _extProto = 'http'; // http | socks5
  bool _extPassObscure = true;
  bool _discovering = false;
  bool _testing = false;
  bool _syncing = false;
  String? _testMessage;
  bool _testOk = false;
  List<DiscoveredDesktop> _discovered = const [];
  final Map<String, int> _missedCounts = {};
  Timer? _autoScanTimer;
  Timer? _netDebounceTimer;
  String _lastNetworkLabel = '';
  bool _isForeground = true;
  String? _probingEndpointKey;
  final Map<String, String> _selectedDiscAddr = {};

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _addrCtrl = TextEditingController(text: widget.ctrl.prefs.collabAddr);
    _nameCtrl = TextEditingController();
    _extUserCtrl = TextEditingController();
    _extPassCtrl = TextEditingController();
    _lastNetworkLabel = widget.ctrl.status.underlyingNetwork;
    widget.ctrl.statusVersion.addListener(_onStatusChanged);
    _discover(isAuto: false);
    _startAutoScanTimer();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    widget.ctrl.statusVersion.removeListener(_onStatusChanged);
    _stopAutoScanTimer();
    _netDebounceTimer?.cancel();
    _addrFocus.dispose();
    _addrCtrl.dispose();
    _nameCtrl.dispose();
    _extUserCtrl.dispose();
    _extPassCtrl.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      _isForeground = true;
      _startAutoScanTimer();
      _discover(isAuto: false);
    } else if (state == AppLifecycleState.paused ||
        state == AppLifecycleState.inactive ||
        state == AppLifecycleState.detached) {
      _isForeground = false;
      _stopAutoScanTimer();
    }
  }

  void _startAutoScanTimer() {
    _autoScanTimer?.cancel();
    if (!_isForeground) return;
    _autoScanTimer = Timer.periodic(_autoRescanInterval, (_) {
      if (!mounted || !_isForeground || _discovering || _testing) return;
      _discover(isAuto: true);
    });
  }

  void _stopAutoScanTimer() {
    _autoScanTimer?.cancel();
    _autoScanTimer = null;
  }

  void _onStatusChanged() {
    final nextNet = widget.ctrl.status.underlyingNetwork;
    if (nextNet != _lastNetworkLabel) {
      _lastNetworkLabel = nextNet;
      if (!_isForeground) return;
      _netDebounceTimer?.cancel();
      _netDebounceTimer = Timer(const Duration(milliseconds: 600), () {
        if (!mounted || !_isForeground || _testing) return;
        _discover(isAuto: false);
      });
    }
  }

  String _discKey(DiscoveredDesktop d) => d.address.trim().toLowerCase();

  Future<void> _discover({bool isAuto = false}) async {
    if (_discovering) return;
    if (!isAuto) {
      setState(() => _discovering = true);
    } else {
      _discovering = true;
    }
    try {
      final list = await NativeBridge.discoverDesktops(timeoutMs: 1400);
      if (!mounted) return;
      setState(() {
        if (!isAuto) {
          _discovered = list;
          _missedCounts.clear();
          for (final d in list) {
            _missedCounts[_discKey(d)] = 0;
          }
        } else {
          final freshByKey = <String, DiscoveredDesktop>{};
          for (final d in list) {
            freshByKey[_discKey(d)] = d;
          }
          final merged = <DiscoveredDesktop>[...list];
          for (final old in _discovered) {
            final k = _discKey(old);
            if (freshByKey.containsKey(k)) {
              _missedCounts[k] = 0;
              continue;
            }
            // 自动重扫连续 2 次未响应才移除，抵御 Wi-Fi 偶发广播丢包造成的闪烁。
            final misses = (_missedCounts[k] ?? 0) + 1;
            _missedCounts[k] = misses;
            if (misses < _autoMissThreshold) {
              merged.add(old);
            } else {
              _missedCounts.remove(k);
            }
          }
          for (final k in freshByKey.keys) {
            _missedCounts[k] = 0;
          }
          _discovered = merged;
        }
      });
    } catch (_) {
      // 局域网广播异常时保持当前列表，不抛出未捕获异步错误
    } finally {
      if (mounted) {
        if (!isAuto) {
          setState(() => _discovering = false);
        } else {
          _discovering = false;
        }
      }
    }
  }

  void _removeDiscoveredEndpoint(String proxyAddr) {
    final targetKey = _normalizeAddr(proxyAddr).toLowerCase();
    if (targetKey.isEmpty) return;
    setState(() {
      _discovered = _discovered
          .where((d) => _discKey(d) != targetKey)
          .toList(growable: false);
      _missedCounts.remove(targetKey);
      _selectedDiscAddr.removeWhere((_, v) => v.trim().toLowerCase() == targetKey);
    });
  }

  bool _isNonQingResponseError(String errText) {
    final s = errText.toLowerCase();
    return s.contains('not qing') ||
        s.contains('unexpected status') ||
        s.contains('invalid character') ||
        s.contains('cannot unmarshal') ||
        s.contains('decode') ||
        s.contains('http 404') ||
        s.contains('http 405') ||
        s.contains('http 502') ||
        s.contains('http 400');
  }

  bool _hasExplicitPort(String addr) {
    final s = _normalizeAddr(addr);
    if (s.isEmpty) return false;
    if (s.startsWith('[')) {
      final closeIdx = s.indexOf(']');
      if (closeIdx < 0 || closeIdx + 1 >= s.length || s[closeIdx + 1] != ':') {
        return false;
      }
      final p = int.tryParse(s.substring(closeIdx + 2)) ?? 0;
      return p > 0 && p <= 65535;
    }
    final colon = s.lastIndexOf(':');
    if (colon <= 0) return false;
    final p = int.tryParse(s.substring(colon + 1)) ?? 0;
    return p > 0 && p <= 65535;
  }

  Future<void> _pairAndPing(
    String rawAddr, {
    String fallbackName = '',
    bool fromDiscovery = false,
    String? targetProfileId,
    String expectedDesktopId = '',
  }) async {
    _addrFocus.unfocus();
    final trimmed = rawAddr.trim();
    if (trimmed.isEmpty) {
      _toast(LocaleController.currentL10n.collabErrInvalidAddr, isError: true);
      return;
    }
    final customAlias = _nameCtrl.text.trim();
    final normAddr = _normalizeAddr(trimmed);
    final labelName = fallbackName.trim().isNotEmpty ? fallbackName.trim() : normAddr;

    setState(() {
      _testing = true;
      _testMessage = null;
    });

    try {
      final targetToPing = trimmed;
      final res = await NativeBridge.pingDesktop(targetToPing);
      if (!mounted) return;
      final ok = res['ok'] == true;

      // 彻底禁止直连失败时静默切到局域网其他桌面端，防止多机环境下错连或覆写既有配置。
      final info = (res['info'] as Map?) ?? const {};

      if (!ok) {
        final l10n = LocaleController.currentL10n;
        final errText = ((res['error'] as String?) ?? '').trim().isNotEmpty
            ? (res['error'] as String).trim()
            : l10n.commonNoResponse;

        if (_isNonQingResponseError(errText)) {
          final msg = l10n.collabDiscNonQingPort(normAddr);
          setState(() {
            _testOk = false;
            _testMessage = msg;
          });
          _toast(
            msg,
            isError: true,
            action: SnackBarAction(
              label: l10n.collabSwitchToExtAction,
              textColor: Colors.white,
              onPressed: () {
                if (!mounted) return;
                setState(() {
                  _addKind = 'generic';
                  _addrCtrl.text = normAddr;
                  _testMessage = null;
                });
              },
            ),
          );
          return;
        }

        if (fromDiscovery) {
          _removeDiscoveredEndpoint(normAddr);
          final msg = l10n.collabDiscOfflineRemoved(labelName, normAddr);
          setState(() {
            _testOk = false;
            _testMessage = msg;
          });
          _toast(msg, isError: true);
          return;
        }

        // Qing 桌面端与外部代理严格解耦：直连失败仅在表单内联报错提示，绝不静默降级覆写为外部代理。
        final msg = l10n.collabQingConnectFail(normAddr, errText);
        setState(() {
          _testOk = false;
          _testMessage = msg;
        });
        return;
      }

      final proxyAddr =
          ((info['proxyAddr'] as String?) ?? '').trim().isNotEmpty
              ? (info['proxyAddr'] as String).trim()
              : _normalizeAddr(targetToPing);
      final uiPort = (info['uiPort'] as num?)?.toInt() ?? 9001;
      final controlAddr =
          ((info['controlAddr'] as String?) ?? '').trim().isNotEmpty
              ? (info['controlAddr'] as String).trim()
              : replaceAddressPort(proxyAddr, uiPort);
      final capturing = info['capturing'] == true;
      final defaultName = (info['name'] as String?)?.trim().isNotEmpty == true
          ? (info['name'] as String).trim()
          : (fallbackName.trim().isNotEmpty ? fallbackName.trim() : proxyAddr);
      final desktopId = ((info['desktopId'] as String?) ?? '').trim();
      final caSha256 = (info['caSha256'] as String?) ?? '';
      final caHashFile = (info['caHashFile'] as String?) ?? '';

      final wantDid = expectedDesktopId.trim();
      if (wantDid.isNotEmpty &&
          desktopId.isNotEmpty &&
          wantDid.toLowerCase() != desktopId.toLowerCase()) {
        final msg = LocaleController.currentL10n.collabDiscIdMismatch(
          proxyAddr,
          labelName,
        );
        setState(() {
          _testOk = false;
          _testMessage = msg;
        });
        _toast(msg, isError: true);
        return;
      }

      _addrCtrl.text = proxyAddr;

      final saved = await widget.ctrl.upsertDesktop(
        id: targetProfileId,
        proxyAddr: proxyAddr,
        controlAddr: controlAddr,
        token: '',
        defaultName: defaultName,
        customName: customAlias.isNotEmpty ? customAlias : null,
        desktopId: desktopId,
        caSha256: caSha256,
        caHashFile: caHashFile,
        kind: 'qing',
        setActive: true,
        switchMode: true,
      );
      if (!mounted) return;
      widget.ctrl.setCollabPreflightSnapshot(
        state: capturing
            ? CollabPreflightState.ready
            : CollabPreflightState.desktopStopped,
      );
      _nameCtrl.clear();

      var certNote = '';
      final certRes = await NativeBridge.installDesktopCert(
        desktopId: saved?.id ?? '',
        controlAddr: controlAddr,
        desktopName: saved?.displayName ?? defaultName,
        method: 'auto_module',
      );
      if (certRes['autoInstalled'] == true) {
        certNote = certRes['alreadyInstalled'] == true
            ? LocaleController.currentL10n.collabCaActiveNote
            : LocaleController.currentL10n.collabCaAutoAddedNote;
      } else if (certRes['needsManualInstall'] == true) {
        certNote = LocaleController.currentL10n.collabCaNeedInstallNote;
      }

      await _syncAppsNow(controlAddr, silent: true);
      if (!mounted) return;

      final displayName = saved?.displayName ?? defaultName;
      final capHint = capturing
          ? LocaleController.currentL10n.collabDeskCapturing
          : LocaleController.currentL10n.collabDeskStoppedHint;
      setState(() {
        _testOk = true;
        _testMessage = LocaleController.currentL10n.collabConnectedDeskMsg(displayName, capHint, certNote);
      });
      _toast(LocaleController.currentL10n.collabSavedSwitchToast(displayName));
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _testOk = false;
        _testMessage = '${LocaleController.currentL10n.commonSaveFailedPlain}: $e';
      });
    } finally {
      if (mounted) setState(() => _testing = false);
    }
  }

  Future<bool> _confirmSaveDespiteProbeFailure(String addr, String err) async {
    final res = await showQingDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(AppLocalizations.of(ctx)!.collabProbeFailTitle),
        content: Text(AppLocalizations.of(ctx)!.collabProbeFailMsg(addr, err)),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: Text(AppLocalizations.of(ctx)!.commonCancel),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(AppLocalizations.of(ctx)!.collabSaveAnywayBtn),
          ),
        ],
      ),
    );
    return res == true;
  }

  Future<void> _saveExternalProxy() async {
    _addrFocus.unfocus();
    final raw = _addrCtrl.text.trim();
    if (raw.isEmpty) {
      _toast(LocaleController.currentL10n.collabErrInvalidAddr);
      return;
    }
    var proto = _extProto;
    if (raw.toLowerCase().startsWith('socks5://') ||
        raw.toLowerCase().startsWith('socks5h://')) {
      proto = 'socks5';
      if (_extProto != 'socks5') {
        setState(() => _extProto = 'socks5');
      }
    }
    final normProxy = _normalizeAddr(raw);
    if (!_hasExplicitPort(normProxy)) {
      setState(() {
        _testOk = false;
        _testMessage = LocaleController.currentL10n.collabErrNeedPort;
      });
      return;
    }

    final customAlias = _nameCtrl.text.trim();
    final username = _extUserCtrl.text.trim();
    final password = _extPassCtrl.text;

    setState(() {
      _testing = true;
      _testMessage = null;
    });

    try {
      final probe = await NativeBridge.probeExternalProxy(
        proxyType: proto,
        proxyAddr: normProxy,
        username: username,
        password: password,
      );
      if (!mounted) return;
      final probeOk = probe['ok'] == true;
      final latencyMs = (probe['latencyMs'] as num?)?.toInt() ?? 0;

      if (!probeOk) {
        final err = ((probe['error'] as String?) ?? '').trim().isNotEmpty
            ? (probe['error'] as String).trim()
            : LocaleController.currentL10n.commonNoResponse;
        setState(() => _testing = false);
        final forceSave = await _confirmSaveDespiteProbeFailure(normProxy, err);
        if (!mounted) return;
        if (!forceSave) {
          setState(() {
            _testOk = false;
            _testMessage = err;
          });
          return;
        }
        setState(() => _testing = true);
      }

      final saved = await widget.ctrl.upsertDesktop(
        proxyAddr: normProxy,
        controlAddr: '',
        token: '',
        defaultName: normProxy,
        customName: customAlias.isNotEmpty ? customAlias : null,
        kind: 'generic',
        proxyType: proto,
        username: username,
        password: password.isNotEmpty ? password : null,
        clearPassword: password.isEmpty,
        setActive: true,
        switchMode: true,
      );
      if (!mounted) return;
      widget.ctrl.setCollabPreflightSnapshot(
        state: probeOk
            ? CollabPreflightState.ready
            : CollabPreflightState.unreachable,
        message: probeOk
            ? ''
            : (((probe['error'] as String?) ?? '').trim().isNotEmpty
                ? (probe['error'] as String).trim()
                : LocaleController.currentL10n.commonNoResponse),
        latencyMs: probeOk && latencyMs >= 0 ? latencyMs : null,
      );
      _addrCtrl.text = normProxy;
      _nameCtrl.clear();
      _extUserCtrl.clear();
      _extPassCtrl.clear();
      final displayName = saved?.displayName ?? normProxy;
      final protoLabel = proto.toUpperCase();
      setState(() {
        _testOk = true;
        _testMessage = probeOk
            ? LocaleController.currentL10n.collabSavedExtProbeOk(
                '$latencyMs',
                displayName,
                protoLabel,
                normProxy,
              )
            : LocaleController.currentL10n.collabSavedExtOffline(
                displayName,
                protoLabel,
                normProxy,
              );
      });
      _toast(LocaleController.currentL10n.collabSavedExtToast(displayName));
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _testOk = false;
        _testMessage = '${LocaleController.currentL10n.commonSaveFailedPlain}: $e';
      });
    } finally {
      if (mounted) setState(() => _testing = false);
    }
  }

  Future<void> _editExternalProxyDialog(DesktopProfile desk) async {
    final aliasCtrl = TextEditingController(text: desk.customName);
    final addrCtrl = TextEditingController(text: desk.proxyAddr);
    final userCtrl = TextEditingController(text: desk.username);
    final passCtrl = TextEditingController();
    var proto = desk.normalizedProxyType;
    var clearPass = false;
    var obscure = true;
    String? addrErr;

    final form = await showQingDialog<Map<String, dynamic>>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDlgState) => AlertDialog(
          title: Text(AppLocalizations.of(ctx)!.collabEditExtTitle),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                QingSegmentedTabs<String>(
                  items: const [
                    ('http', 'HTTP'),
                    ('socks5', 'SOCKS5'),
                  ],
                  selected: proto,
                  onChanged: (v) => setDlgState(() => proto = v),
                ),
                const SizedBox(height: 12),
                TextField(
                  controller: addrCtrl,
                  decoration: InputDecoration(
                    labelText: AppLocalizations.of(ctx)!.collabAddrLabel,
                    hintText: AppLocalizations.of(ctx)!.collabAddrHint,
                    errorText: addrErr,
                    isDense: true,
                    border: const OutlineInputBorder(),
                  ),
                  onChanged: (_) {
                    if (addrErr != null) setDlgState(() => addrErr = null);
                  },
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: aliasCtrl,
                  decoration: InputDecoration(
                    labelText: AppLocalizations.of(ctx)!.collabNoteNameLabel,
                    hintText: AppLocalizations.of(ctx)!.collabNoteNameHint,
                    isDense: true,
                    border: const OutlineInputBorder(),
                  ),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: userCtrl,
                  decoration: InputDecoration(
                    labelText: AppLocalizations.of(ctx)!.collabUsernameLabel,
                    hintText: AppLocalizations.of(ctx)!.collabUsernameHint,
                    isDense: true,
                    border: const OutlineInputBorder(),
                  ),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: passCtrl,
                  obscureText: obscure,
                  enabled: !clearPass,
                  decoration: InputDecoration(
                    labelText: AppLocalizations.of(ctx)!.collabPasswordLabel,
                    hintText: desk.hasPassword
                        ? AppLocalizations.of(ctx)!.collabPasswordKeepHint
                        : AppLocalizations.of(ctx)!.collabPasswordHint,
                    isDense: true,
                    border: const OutlineInputBorder(),
                    suffixIcon: IconButton(
                      icon: Icon(
                        obscure ? Icons.visibility_outlined : Icons.visibility_off_outlined,
                        size: 18,
                      ),
                      onPressed: () => setDlgState(() => obscure = !obscure),
                    ),
                  ),
                ),
                if (desk.hasPassword) ...[
                  const SizedBox(height: 4),
                  CheckboxListTile(
                    dense: true,
                    contentPadding: EdgeInsets.zero,
                    controlAffinity: ListTileControlAffinity.leading,
                    title: Text(
                      AppLocalizations.of(ctx)!.collabClearPassword,
                      style: const TextStyle(fontSize: 13),
                    ),
                    value: clearPass,
                    onChanged: (v) => setDlgState(() {
                      clearPass = v == true;
                      if (clearPass) passCtrl.clear();
                    }),
                  ),
                ],
              ],
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx),
              child: Text(AppLocalizations.of(ctx)!.commonCancel),
            ),
            FilledButton(
              onPressed: () {
                final norm = _normalizeAddr(addrCtrl.text);
                if (!_hasExplicitPort(norm)) {
                  setDlgState(() => addrErr = AppLocalizations.of(ctx)!.collabErrNeedPort);
                  return;
                }
                Navigator.pop(ctx, {
                  'proxyAddr': norm,
                  'proxyType': proto,
                  'customName': aliasCtrl.text.trim(),
                  'username': userCtrl.text.trim(),
                  'password': passCtrl.text,
                  'clearPassword': clearPass,
                });
              },
              child: Text(AppLocalizations.of(ctx)!.commonSave),
            ),
          ],
        ),
      ),
    );
    aliasCtrl.dispose();
    addrCtrl.dispose();
    userCtrl.dispose();
    passCtrl.dispose();
    if (form == null || !mounted) return;

    final nextAddr = form['proxyAddr'] as String;
    final nextProto = form['proxyType'] as String;
    final nextCustom = form['customName'] as String;
    final nextUser = form['username'] as String;
    final nextPass = form['password'] as String;
    final nextClearPass = form['clearPassword'] == true;

    setState(() => _testing = true);
    try {
      final probe = await NativeBridge.probeExternalProxy(
        proxyType: nextProto,
        proxyAddr: nextAddr,
        username: nextUser,
        password: nextPass,
        profileId: desk.id,
        clearPassword: nextClearPass,
      );
      if (!mounted) return;
      if (probe['ok'] != true) {
        final err = ((probe['error'] as String?) ?? '').trim().isNotEmpty
            ? (probe['error'] as String).trim()
            : LocaleController.currentL10n.commonNoResponse;
        setState(() => _testing = false);
        final forceSave = await _confirmSaveDespiteProbeFailure(nextAddr, err);
        if (!mounted || !forceSave) return;
        setState(() => _testing = true);
      }

      final saved = await widget.ctrl.upsertDesktop(
        id: desk.id,
        proxyAddr: nextAddr,
        controlAddr: '',
        token: '',
        defaultName: nextAddr,
        customName: nextCustom,
        kind: 'generic',
        proxyType: nextProto,
        username: nextUser,
        password: nextPass.isNotEmpty ? nextPass : null,
        clearPassword: nextClearPass,
        setActive: widget.ctrl.prefs.activeDesktopId == desk.id,
        switchMode: widget.ctrl.prefs.mode == 'collaborative',
      );
      if (!mounted) return;
      if (widget.ctrl.prefs.activeDesktopId == desk.id) {
        _addrCtrl.text = nextAddr;
      }
      _toast(LocaleController.currentL10n.collabExtUpdatedToast(saved?.displayName ?? nextAddr));
    } finally {
      if (mounted) setState(() => _testing = false);
    }
  }

  Future<void> _switchDesktop(DesktopProfile desk) async {
    setState(() => _testing = true);
    try {
      final err = await widget.ctrl.selectDesktop(desk.id, switchMode: true);
      if (!mounted) return;
      if (err != null) {
        _toast(err);
      } else {
        _addrCtrl.text = desk.proxyAddr;
        _toast(LocaleController.currentL10n.collabSwitchedTarget(desk.displayName));
        if (desk.isQingDesktop && desk.effectiveControlAddr.isNotEmpty) {
          await _syncAppsNow(desk.effectiveControlAddr, silent: true);
        }
      }
    } finally {
      if (mounted) setState(() => _testing = false);
    }
  }

  Future<void> _renameDesktopDialog(DesktopProfile desk) async {
    final ctrl = TextEditingController(text: desk.customName);
    final result = await showQingDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(AppLocalizations.of(ctx)!.collabCustomNameTitle),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              AppLocalizations.of(ctx)!.collabDefaultNameInfo(desk.defaultName.isNotEmpty ? desk.defaultName : desk.proxyAddr),
              style: TextStyle(
                fontSize: 12.5,
                color: Theme.of(ctx).colorScheme.onSurfaceVariant,
              ),
            ),
            const SizedBox(height: 10),
            TextField(
              controller: ctrl,
              autofocus: true,
              decoration: InputDecoration(
                labelText: AppLocalizations.of(ctx)!.collabCustomNameLabel,
                hintText: AppLocalizations.of(ctx)!.collabCustomNameHint,
                isDense: true,
                border: OutlineInputBorder(),
              ),
            ),
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx),
            child: Text(AppLocalizations.of(ctx)!.commonCancel),
          ),
          if (desk.customName.isNotEmpty)
            TextButton(
              onPressed: () => Navigator.pop(ctx, ''),
              child: Text(AppLocalizations.of(ctx)!.collabRestoreDefault),
            ),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, ctrl.text.trim()),
            child: Text(AppLocalizations.of(ctx)!.commonSave),
          ),
        ],
      ),
    );
    ctrl.dispose();
    if (result == null || !mounted) return;
    final ok = await widget.ctrl.renameDesktop(desk.id, result);
    if (!mounted) return;
    _toast(ok
        ? (result.isEmpty ? LocaleController.currentL10n.collabRestoredDefaultName : LocaleController.currentL10n.historyRenamedTo(result))
        : LocaleController.currentL10n.collabRenameFail);
  }

  Future<void> _deleteDesktopConfirm(DesktopProfile desk) async {
    final ok = await showDangerConfirmDialog(
      context,
      title: AppLocalizations.of(context)!.collabRemoveTitle,
      message: AppLocalizations.of(context)!.collabRemoveMsg(desk.displayName, desk.proxyAddr),
      confirmLabel: AppLocalizations.of(context)!.collabRemoveBtn,
    );
    if (!ok || !mounted) return;
    try {
      final deleted = await widget.ctrl.deleteDesktop(desk.id);
      if (!mounted) return;
      _addrCtrl.text = widget.ctrl.prefs.collabAddr;
      _toast(
        deleted ? LocaleController.currentL10n.collabRemovedOk(desk.displayName) : LocaleController.currentL10n.collabRemovedFail(desk.displayName),
      );
    } catch (e) {
      if (!mounted) return;
      _toast(LocaleController.currentL10n.collabRemoveErr('$e'));
    }
  }

  Future<void> _syncAppsNow(
    String addr, {
    bool silent = false,
    bool force = false,
  }) async {
    if (addr.trim().isEmpty) return;
    setState(() => _syncing = true);
    try {
      final res = await NativeBridge.syncAppInfo(addr: addr, force: force);
      if (!mounted) return;
      if (!silent) {
        if (res['ok'] == true) {
          final already = res['alreadySynced'] == true;
          final pushed = res['pushed'] ?? res['count'] ?? 0;
          final icons = res['icons'] ?? 0;
          _toast(
            already
                ? LocaleController.currentL10n.collabAppsUpToDate('${res['count'] ?? 0}')
                : LocaleController.currentL10n.collabAppsSynced('$pushed', '$icons'),
          );
        } else {
          _toast(LocaleController.currentL10n.collabPushFail('${res['error'] ?? ""}'));
        }
      }
    } finally {
      if (mounted) setState(() => _syncing = false);
    }
  }

  Future<void> _scanQr() async {
    _addrFocus.unfocus();
    final scanned = await Navigator.of(context).push<String>(
      qingPageRoute(const QrScanPage()),
    );
    if (scanned == null || scanned.trim().isEmpty) return;
    await _pairAndPing(scanned);
  }

  String _normalizeAddr(String raw) {
    var s = raw.trim();
    s = s.replaceFirst(RegExp(r'^(https?|socks5h?|qing)://', caseSensitive: false), '');
    final slash = s.indexOf('/');
    if (slash >= 0) s = s.substring(0, slash);
    final q = s.indexOf('?');
    if (q >= 0) s = s.substring(0, q);
    final at = s.lastIndexOf('@');
    if (at >= 0) s = s.substring(at + 1);
    return s.trim();
  }

  void _toast(
    String msg, {
    bool isError = false,
    SnackBarAction? action,
  }) {
    if (!mounted) return;
    showQingToast(context, msg, isError: isError, action: action);
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: widget.ctrl.statusVersion,
      builder: (context, _) {
        final theme = Theme.of(context);
        final accent = theme.colorScheme.primary;
        final prefs = widget.ctrl.prefs;
        final groupedTargets = widget.ctrl.groupedDesktops;
        final activeGroup = widget.ctrl.activeGroupedDesktop;
        final groupedDiscovered = widget.ctrl.endpointStore
            .groupDiscovered(_discovered, groupedTargets);
        final paired = prefs.collabAddr.isNotEmpty;

        return Scaffold(
          appBar: AppBar(
            title: Text(AppLocalizations.of(context)!.collabTitle),
            actions: [
              IconButton(
                tooltip: AppLocalizations.of(context)!.collabRefreshLanTip,
                onPressed: _discovering ? null : _discover,
                icon: _discovering
                    ? const SizedBox(
                        width: 18,
                        height: 18,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : const Icon(Icons.refresh_rounded),
              ),
            ],
          ),
          body: ListView(
            padding: const EdgeInsets.fromLTRB(14, 12, 14, 108),
            children: [
              // 1. 当前激活客户端主卡（多 IP/端口胶囊直切 + BottomSheet 切换器）
              if (activeGroup != null) ...[
                _buildActiveDesktopCard(
                  theme: theme,
                  accent: accent,
                  target: activeGroup,
                  totalTargets: groupedTargets.length,
                  isCollabMode: prefs.mode == 'collaborative',
                ),
                const SizedBox(height: 12),
              ],

              // 2. 添加 / 配对新目标（显式区分 Qing 桌面端与外部代理，彻底消除 9001 端口劫持与误降级）
              Card(
                child: Padding(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        AppLocalizations.of(context)!.collabAddTargetTitle,
                        style: const TextStyle(
                            fontSize: 15.5, fontWeight: FontWeight.w700),
                      ),
                      const SizedBox(height: 10),
                      QingSegmentedTabs<String>(
                        items: [
                          ('qing', AppLocalizations.of(context)!.collabTypeQing),
                          ('generic', AppLocalizations.of(context)!.collabTypeExt),
                        ],
                        selected: _addKind,
                        onChanged: _testing
                            ? (_) {}
                            : (v) => setState(() {
                                  _addKind = v;
                                  _testMessage = null;
                                }),
                      ),
                      const SizedBox(height: 8),
                      Text(
                        _addKind == 'qing'
                            ? AppLocalizations.of(context)!.collabAddQingDesc
                            : AppLocalizations.of(context)!.collabAddExtDesc,
                        style: TextStyle(
                          fontSize: 12.5,
                          height: 1.45,
                          color: theme.colorScheme.onSurfaceVariant,
                        ),
                      ),
                      const SizedBox(height: 12),
                      if (_addKind == 'qing') ...[
                        SizedBox(
                          width: double.infinity,
                          child: FilledButton.icon(
                            style: FilledButton.styleFrom(
                              backgroundColor: accent,
                              foregroundColor: inkOnAccent(accent),
                              padding: const EdgeInsets.symmetric(vertical: 12),
                            ),
                            onPressed: _testing ? null : _scanQr,
                            icon: const Icon(Icons.qr_code_scanner_rounded),
                            label: Text(
                              AppLocalizations.of(context)!.collabScanQrBtn,
                              style: const TextStyle(fontWeight: FontWeight.w700),
                            ),
                          ),
                        ),
                        const SizedBox(height: 14),
                      ] else ...[
                        Row(
                          children: [
                            Text(
                              AppLocalizations.of(context)!.collabProtoLabel,
                              style: TextStyle(
                                fontSize: 12.5,
                                fontWeight: FontWeight.w600,
                                color: theme.colorScheme.onSurfaceVariant,
                              ),
                            ),
                            const SizedBox(width: 10),
                            Expanded(
                              child: QingSegmentedTabs<String>(
                                items: const [
                                  ('http', 'HTTP'),
                                  ('socks5', 'SOCKS5'),
                                ],
                                selected: _extProto,
                                onChanged: _testing
                                    ? (_) {}
                                    : (v) => setState(() => _extProto = v),
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 12),
                      ],
                      Row(
                        children: [
                          Expanded(
                            child: TextField(
                              controller: _addrCtrl,
                              focusNode: _addrFocus,
                              decoration: InputDecoration(
                                labelText: AppLocalizations.of(context)!.collabAddrLabel,
                                hintText:
                                    AppLocalizations.of(context)!.collabAddrHint,
                                isDense: true,
                                border: const OutlineInputBorder(),
                              ),
                            ),
                          ),
                          const SizedBox(width: 8),
                          FilledButton.tonal(
                            onPressed: _testing
                                ? null
                                : () => _addKind == 'qing'
                                    ? _pairAndPing(_addrCtrl.text)
                                    : _saveExternalProxy(),
                            child: _testing
                                ? const SizedBox(
                                    width: 16,
                                    height: 16,
                                    child: CircularProgressIndicator(
                                        strokeWidth: 2),
                                  )
                                : Text(_addKind == 'qing'
                                    ? AppLocalizations.of(context)!.collabConnectSaveBtn
                                    : AppLocalizations.of(context)!.collabSaveExtBtn),
                          ),
                        ],
                      ),
                      if (_addKind == 'generic') ...[
                        const SizedBox(height: 10),
                        Row(
                          children: [
                            Expanded(
                              child: TextField(
                                controller: _extUserCtrl,
                                decoration: InputDecoration(
                                  labelText: AppLocalizations.of(context)!.collabUsernameLabel,
                                  hintText: AppLocalizations.of(context)!.collabUsernameHint,
                                  isDense: true,
                                  border: const OutlineInputBorder(),
                                ),
                              ),
                            ),
                            const SizedBox(width: 8),
                            Expanded(
                              child: TextField(
                                controller: _extPassCtrl,
                                obscureText: _extPassObscure,
                                decoration: InputDecoration(
                                  labelText: AppLocalizations.of(context)!.collabPasswordLabel,
                                  hintText: AppLocalizations.of(context)!.collabPasswordHint,
                                  isDense: true,
                                  border: const OutlineInputBorder(),
                                  suffixIcon: IconButton(
                                    icon: Icon(
                                      _extPassObscure
                                          ? Icons.visibility_outlined
                                          : Icons.visibility_off_outlined,
                                      size: 18,
                                    ),
                                    onPressed: () => setState(
                                        () => _extPassObscure = !_extPassObscure),
                                  ),
                                ),
                              ),
                            ),
                          ],
                        ),
                      ],
                      const SizedBox(height: 10),
                      TextField(
                        controller: _nameCtrl,
                        decoration: InputDecoration(
                          labelText: AppLocalizations.of(context)!.collabNoteNameLabel,
                          hintText: AppLocalizations.of(context)!.collabNoteNameHint,
                          isDense: true,
                          border: const OutlineInputBorder(),
                        ),
                      ),
                      if (_testMessage != null) ...[
                        const SizedBox(height: 10),
                        Container(
                          width: double.infinity,
                          padding: const EdgeInsets.all(10),
                          decoration: BoxDecoration(
                            color: (_testOk
                                    ? const Color(0xFF16A34A)
                                    : const Color(0xFFDC2626))
                                .withValues(alpha: 0.12),
                            borderRadius: BorderRadius.circular(8),
                          ),
                          child: Text(
                            _testMessage!,
                            style: TextStyle(
                              fontSize: 12.5,
                              height: 1.4,
                              color: _testOk
                                  ? const Color(0xFF16A34A)
                                  : const Color(0xFFDC2626),
                            ),
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
              ),
              const SizedBox(height: 14),

              // 3. 局域网自动发现
              Row(
                children: [
                  Text(
                    AppLocalizations.of(context)!.collabLanDiscoveryTitle,
                    style:
                        TextStyle(fontSize: 14, fontWeight: FontWeight.w700),
                  ),
                  const Spacer(),
                  TextButton(
                    onPressed: _discovering ? null : _discover,
                    child: Text(_discovering ? AppLocalizations.of(context)!.collabSearching : AppLocalizations.of(context)!.collabRescan),
                  ),
                ],
              ),
              if (groupedDiscovered.isEmpty)
                Card(
                  child: Padding(
                    padding: const EdgeInsets.all(14),
                    child: Text(
                      _discovering
                          ? AppLocalizations.of(context)!.collabBroadcastingHint
                          : AppLocalizations.of(context)!.collabNoLanFound,
                      style: TextStyle(
                        fontSize: 12.5,
                        color: theme.colorScheme.onSurfaceVariant,
                      ),
                    ),
                  ),
                )
              else
                ...groupedDiscovered.map((g) {
                  final l10n = AppLocalizations.of(context)!;
                  final preferred = g.endpoints.firstWhere(
                    (e) =>
                        e.raw.address.toLowerCase() ==
                        (_selectedDiscAddr[g.groupKey] ?? '').toLowerCase(),
                    orElse: () => g.endpoints.firstWhere(
                      (e) => e.state == DiscoveredEndpointState.newIp,
                      orElse: () => g.endpoints.firstWhere(
                        (e) => e.state == DiscoveredEndpointState.newPort,
                        orElse: () => g.endpoints.first,
                      ),
                    ),
                  );
                  final isCurrentSel =
                      preferred.state == DiscoveredEndpointState.current;
                  final hasNewAddr = g.hasNewIp || g.hasNewPort;
                  final badgeColor = hasNewAddr
                      ? const Color(0xFFD97706)
                      : const Color(0xFF16A34A);
                  final actionLabel = !g.isPaired
                      ? l10n.collabConnectBtn
                      : (isCurrentSel
                          ? l10n.collabEpReprobeBtn
                          : l10n.collabEpUpdateSwitchBtn);

                  return Padding(
                    padding: const EdgeInsets.only(bottom: 8),
                    child: Card(
                      child: Padding(
                        padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Row(
                              children: [
                                Icon(Icons.computer_rounded,
                                    color: accent, size: 20),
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
                                if (g.isPaired) ...[
                                  const SizedBox(width: 6),
                                  Container(
                                    padding: const EdgeInsets.symmetric(
                                      horizontal: 7,
                                      vertical: 2,
                                    ),
                                    decoration: BoxDecoration(
                                      color: badgeColor.withValues(alpha: 0.14),
                                      borderRadius: BorderRadius.circular(10),
                                    ),
                                    child: Text(
                                      hasNewAddr
                                          ? l10n.collabEpDiscMultiHint
                                          : l10n.collabDiscTagSaved,
                                      style: TextStyle(
                                        fontSize: 10.5,
                                        fontWeight: FontWeight.w700,
                                        color: badgeColor,
                                      ),
                                    ),
                                  ),
                                ],
                              ],
                            ),
                            const SizedBox(height: 4),
                            Text(
                              [
                                if (g.matchedTarget != null &&
                                    g.name.isNotEmpty &&
                                    g.name != g.displayName)
                                  l10n.collabOrigName(g.name),
                                g.capturing
                                    ? l10n.collabDiscStateRun
                                    : l10n.collabDiscStateIdle,
                                if (g.endpoints.length > 1)
                                  l10n.collabEpDiscTapHint,
                              ].join(' · '),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontSize: 12,
                                color: theme.colorScheme.onSurfaceVariant,
                              ),
                            ),
                            const SizedBox(height: 10),
                            Wrap(
                              spacing: 6,
                              runSpacing: 6,
                              children: g.endpoints.map((item) {
                                final isSel = item.raw.address.toLowerCase() ==
                                    preferred.raw.address.toLowerCase();
                                final (badge, color) = switch (item.state) {
                                  DiscoveredEndpointState.current => (
                                      l10n.collabEpActiveBadge,
                                      const Color(0xFF16A34A),
                                    ),
                                  DiscoveredEndpointState.newIp => (
                                      l10n.collabEpNewIpBadge,
                                      const Color(0xFFD97706),
                                    ),
                                  DiscoveredEndpointState.newPort => (
                                      l10n.collabEpNewPortBadge,
                                      const Color(0xFF0284C7),
                                    ),
                                  DiscoveredEndpointState.unpaired => (
                                      null,
                                      null,
                                    ),
                                };
                                return EndpointChip(
                                  endpoint: DesktopEndpoint(
                                    proxyAddr: item.raw.address,
                                  ),
                                  accent: accent,
                                  isActive: isSel,
                                  badgeText: badge,
                                  badgeColor: color,
                                  disabled: _testing,
                                  onTap: () => setState(() {
                                    _selectedDiscAddr[g.groupKey] =
                                        item.raw.address;
                                  }),
                                );
                              }).toList(),
                            ),
                            const SizedBox(height: 10),
                            Align(
                              alignment: Alignment.centerRight,
                              child: FilledButton.tonal(
                                onPressed: _testing
                                    ? null
                                    : () => _pairAndPing(
                                          'http://${preferred.raw.address}/?ui=${preferred.raw.uiPort}',
                                          fallbackName: g.displayName,
                                          fromDiscovery: true,
                                          targetProfileId:
                                              g.matchedTarget?.activeProfile.id,
                                          expectedDesktopId:
                                              g.matchedTarget?.desktopId ??
                                                  g.desktopId,
                                        ),
                                child: Text(actionLabel),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  );
                }),

              if (paired) ...[
                const SizedBox(height: 14),
                Text(
                  AppLocalizations.of(context)!.collabCurrentActionsSec,
                  style: TextStyle(fontSize: 14, fontWeight: FontWeight.w700),
                ),
                const SizedBox(height: 8),
                Card(
                  child: Column(
                    children: [
                      if (prefs.activeDesktop?.isQingDesktop ?? true) ...[
                        ListTile(
                          leading: const Icon(Icons.sync_rounded),
                          title: Text(
                            AppLocalizations.of(context)!.collabResyncAppsTitle(prefs.activeDesktopDisplayName),
                          ),
                          subtitle: Text(
                              AppLocalizations.of(context)!.collabResyncAppsSub),
                          trailing: _syncing
                              ? const SizedBox(
                                  width: 18,
                                  height: 18,
                                  child:
                                      CircularProgressIndicator(strokeWidth: 2),
                                )
                              : const Icon(Icons.chevron_right_rounded),
                          onTap: _syncing
                              ? null
                              : () => _syncAppsNow(
                                    prefs.effectiveCollabControlAddr,
                                    force: true,
                                  ),
                        ),
                        const Divider(),
                      ],
                      ListTile(
                        leading: const Icon(Icons.swap_horiz_rounded),
                        title: Text(
                          prefs.mode == 'collaborative'
                              ? AppLocalizations.of(context)!.collabToggleCollabOn
                              : AppLocalizations.of(context)!.collabToggleCollabOff,
                        ),
                        subtitle: Text(
                          AppLocalizations.of(context)!.collabToggleCollabSub,
                        ),
                        onTap: () async {
                          final next = prefs.mode == 'collaborative'
                              ? 'standalone'
                              : 'collaborative';
                          await widget.ctrl.updatePrefs({'mode': next});
                          if (!mounted) return;
                          _toast(next == 'collaborative'
                              ? LocaleController.currentL10n.collabSwitchedCollab
                              : LocaleController.currentL10n.collabSwitchedStandalone);
                        },
                      ),
                    ],
                  ),
                ),
              ],
            ],
          ),
        );
      },
    );
  }

  Future<void> _onTapEndpointChip(
    GroupedDesktopTarget target,
    DesktopEndpoint ep,
  ) async {
    final key = '${target.groupKey}|${ep.normalizedKey}';
    setState(() {
      _probingEndpointKey = key;
      _testMessage = null;
    });
    final res = await widget.ctrl.switchDesktopEndpoint(
      target,
      ep,
      switchMode: true,
    );
    if (!mounted) return;
    setState(() => _probingEndpointKey = null);
    if (res.ok) {
      _addrCtrl.text = ep.proxyAddr;
      _toast(LocaleController.currentL10n.collabEpSwitchedToast(ep.proxyAddr));
      setState(() {
        _testOk = true;
        _testMessage =
            LocaleController.currentL10n.collabEpSwitchedToast(ep.proxyAddr);
      });
    } else if (res.idConflict) {
      setState(() {
        _testOk = false;
        _testMessage = LocaleController.currentL10n.collabEpIdConflict;
      });
      _toast(LocaleController.currentL10n.collabEpIdConflict);
    } else {
      final msg = LocaleController.currentL10n.collabEpProbeFail(
        ep.proxyAddr,
        res.error ?? LocaleController.currentL10n.commonNoResponse,
      );
      setState(() {
        _testOk = false;
        _testMessage = msg;
      });
      _toast(msg);
    }
  }

  Widget _buildActiveDesktopCard({
    required ThemeData theme,
    required Color accent,
    required GroupedDesktopTarget target,
    required int totalTargets,
    required bool isCollabMode,
  }) {
    final l10n = AppLocalizations.of(context)!;
    final selected = target.activeProfile;
    final shortCa = target.caSha256.length >= 10
        ? '${target.caSha256.substring(0, 6)}…${target.caSha256.substring(target.caSha256.length - 4)}'
        : '';
    final metaParts = <String>[
      if (target.customName.isNotEmpty &&
          target.defaultName.isNotEmpty &&
          target.customName != target.defaultName)
        l10n.collabOrigName(target.defaultName),
      if (!target.isQingDesktop) selected.normalizedProxyType.toUpperCase(),
      if (!target.isQingDesktop && selected.username.isNotEmpty)
        selected.username,
      if (target.isQingDesktop && shortCa.isNotEmpty) 'CA $shortCa',
    ];

    return Card(
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(14),
        side: isCollabMode
            ? BorderSide(color: accent.withValues(alpha: 0.72), width: 1.3)
            : BorderSide.none,
      ),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 12, 10, 12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                Icon(
                  isCollabMode
                      ? Icons.check_circle_rounded
                      : (target.isQingDesktop
                          ? Icons.desktop_windows_rounded
                          : Icons.lan_outlined),
                  size: 20,
                  color: isCollabMode
                      ? accent
                      : theme.colorScheme.onSurfaceVariant,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Wrap(
                        spacing: 6,
                        runSpacing: 4,
                        crossAxisAlignment: WrapCrossAlignment.center,
                        children: [
                          Text(
                            target.displayName,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              fontSize: 15,
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                          Container(
                            padding: const EdgeInsets.symmetric(
                                horizontal: 7, vertical: 2),
                            decoration: BoxDecoration(
                              color: (target.isQingDesktop
                                      ? accent
                                      : const Color(0xFF0284C7))
                                  .withValues(alpha: 0.14),
                              borderRadius: BorderRadius.circular(12),
                            ),
                            child: Text(
                              target.isQingDesktop
                                  ? l10n.collabTagQingDesktop
                                  : '${l10n.collabTagExtProxy} · ${selected.normalizedProxyType.toUpperCase()}',
                              style: TextStyle(
                                fontSize: 10,
                                fontWeight: FontWeight.w700,
                                color: target.isQingDesktop
                                    ? readableAccentText(
                                        accent, theme.brightness)
                                    : const Color(0xFF0284C7),
                              ),
                            ),
                          ),
                          if (selected.hasAuth)
                            Container(
                              padding: const EdgeInsets.symmetric(
                                  horizontal: 7, vertical: 2),
                              decoration: BoxDecoration(
                                color: const Color(0xFF16A34A)
                                    .withValues(alpha: 0.14),
                                borderRadius: BorderRadius.circular(12),
                              ),
                              child: Text(
                                l10n.collabAuthTag,
                                style: const TextStyle(
                                  fontSize: 10,
                                  fontWeight: FontWeight.w700,
                                  color: Color(0xFF16A34A),
                                ),
                              ),
                            ),
                          if (isCollabMode)
                            Container(
                              padding: const EdgeInsets.symmetric(
                                  horizontal: 7, vertical: 2),
                              decoration: BoxDecoration(
                                color: accent.withValues(alpha: 0.16),
                                borderRadius: BorderRadius.circular(12),
                              ),
                              child: Text(
                                l10n.collabActiveTag,
                                style: TextStyle(
                                  fontSize: 10,
                                  fontWeight: FontWeight.w700,
                                  color: readableAccentText(
                                      accent, theme.brightness),
                                ),
                              ),
                            ),
                        ],
                      ),
                      if (metaParts.isNotEmpty) ...[
                        const SizedBox(height: 2),
                        Text(
                          metaParts.join(' · '),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 11.5,
                            color: theme.colorScheme.onSurfaceVariant,
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
                IconButton(
                  tooltip: target.isQingDesktop
                      ? l10n.collabCustomNameTip
                      : l10n.collabEditExtTip,
                  visualDensity: VisualDensity.compact,
                  constraints:
                      const BoxConstraints(minWidth: 34, minHeight: 34),
                  padding: EdgeInsets.zero,
                  icon: const Icon(Icons.edit_outlined, size: 19),
                  onPressed: _testing
                      ? null
                      : () => target.isQingDesktop
                          ? _renameDesktopDialog(selected)
                          : _editExternalProxyDialog(selected),
                ),
                IconButton(
                  tooltip: l10n.collabRemoveDesktopTip,
                  visualDensity: VisualDensity.compact,
                  constraints:
                      const BoxConstraints(minWidth: 34, minHeight: 34),
                  padding: EdgeInsets.zero,
                  icon: const Icon(Icons.delete_outline_rounded, size: 19),
                  onPressed:
                      _testing ? null : () => _deleteDesktopConfirm(selected),
                ),
              ],
            ),
            const SizedBox(height: 10),
            Text(
              l10n.collabEpSectionHint,
              style: TextStyle(
                fontSize: 11.5,
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
            const SizedBox(height: 7),
            Padding(
              padding: const EdgeInsets.only(right: 4),
              child: Wrap(
                spacing: 7,
                runSpacing: 7,
                children: target.endpoints.map((ep) {
                  final epKey = '${target.groupKey}|${ep.normalizedKey}';
                  final epActive = ep.normalizedKey ==
                      target.activeEndpoint.normalizedKey;
                  return EndpointChip(
                    endpoint: ep,
                    accent: accent,
                    isActive: epActive,
                    probing: _probingEndpointKey == epKey,
                    disabled: _testing ||
                        (_probingEndpointKey != null &&
                            _probingEndpointKey != epKey),
                    onTap: () => _onTapEndpointChip(target, ep),
                    onLongPress: () async {
                      final next = await showEndpointLabelDialog(
                        context,
                        proxyAddr: ep.proxyAddr,
                        initialLabel: ep.label,
                      );
                      if (next == null) return;
                      await widget.ctrl.setEndpointLabel(
                        target.groupKey,
                        ep.proxyAddr,
                        next,
                      );
                      if (!mounted) return;
                      _toast(LocaleController.currentL10n.collabEpSavedLabel);
                    },
                  );
                }).toList(),
              ),
            ),
            const SizedBox(height: 10),
            Padding(
              padding: const EdgeInsets.only(right: 4),
              child: Row(
                children: [
                  Expanded(
                    child: OutlinedButton.icon(
                      onPressed: _testing
                          ? null
                          : () => showCollabTargetPickerSheet(
                                context,
                                widget.ctrl,
                                onToast: _toast,
                              ),
                      icon: const Icon(Icons.swap_horiz_rounded, size: 17),
                      label: Text(
                        l10n.collabEpSwitchBtn('$totalTargets'),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                  ),
                  if (target.isQingDesktop) ...[
                    const SizedBox(width: 8),
                    OutlinedButton.icon(
                      onPressed: _testing
                          ? null
                          : () => showEndpointManageSheet(
                                context,
                                widget.ctrl,
                                target,
                                onToast: _toast,
                              ),
                      icon: const Icon(Icons.tune_rounded, size: 16),
                      label: Text(l10n.collabEpManageBtn),
                    ),
                  ],
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}
