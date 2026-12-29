import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../core/cert_error_presenter.dart';
import '../core/kernel_api_ext.dart';
import '../core/native_bridge.dart';
import '../state/capture_controller.dart';
import '../theme/qing_theme.dart';
import '../widgets/cert_progress_overlay.dart';
import '../widgets/confirm_dialog.dart';
import '../l10n/generated/app_localizations.dart';
import '../state/locale_controller.dart';

/// CA 证书管理页（本机独立根 CA 与多桌面端根 CA 解耦共存）：
/// - 区块 1：手机本机独立根 CA（专用于独立模式抓包，严格按 SHA-256 指纹校验是否安装生效）
/// - 区块 2：已配对桌面端根 CA 列表（每台电脑独立展示状态，支持热追加至模块/系统/用户共存）
/// - 区块 3：真正过期或无主孤立的失效 qing 证书清理（绝不误伤在用的本机/桌面端证书）
/// - 区块 4：高级折叠详情与模块内所有共存证书列表
class CertPage extends StatefulWidget {
  final CaptureController ctrl;

  const CertPage({super.key, required this.ctrl});

  @override
  State<CertPage> createState() => _CertPageState();
}

class _CertPageState extends State<CertPage> with WidgetsBindingObserver {
  CertStatus _cert = const CertStatus();
  bool _loading = true;
  bool _busy = false;
  bool _needsRebootBanner = false;
  bool _refreshInFlight = false;
  bool _pendingSilentRefresh = false;
  String _lastStatusKey = '';
  final Set<String> _expandedCertGroups = {};

  String _computeStatusKey() {
    final p = widget.ctrl.prefs;
    final st = widget.ctrl.status;
    final deskSig = p.desktops.map((d) => '${d.id}:${d.caSha256}').join(',');
    return '${p.mode}|${p.activeDesktopId}|${st.coreRunning}|${st.caHash}|$deskSig';
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _lastStatusKey = _computeStatusKey();
    widget.ctrl.statusVersion.addListener(_onStatusChanged);
    _refresh();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      // 从系统 KeyChain 安装用户证书或 Root 管理器返回时立即刷新真实信任库状态。
      _refresh(silent: true);
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    widget.ctrl.statusVersion.removeListener(_onStatusChanged);
    super.dispose();
  }

  void _onStatusChanged() {
    if (!mounted) return;
    final nextKey = _computeStatusKey();
    if (nextKey == _lastStatusKey) return;
    _lastStatusKey = nextKey;
    _refresh(silent: true);
  }

  Future<void> _refresh({bool silent = false}) async {
    if (_refreshInFlight) {
      if (silent) _pendingSilentRefresh = true;
      return;
    }
    _refreshInFlight = true;
    if (mounted && !silent) setState(() => _loading = true);
    try {
      final st = await NativeBridge.getCertStatus();
      if (mounted) {
        setState(() {
          _cert = st;
          if (st.moduleInstalled && st.moduleState == 'active') {
            _needsRebootBanner = false;
          }
        });
      }
    } finally {
      _refreshInFlight = false;
      if (mounted) setState(() => _loading = false);
      if (_pendingSilentRefresh && mounted) {
        _pendingSilentRefresh = false;
        _refresh(silent: true);
      }
    }
  }

  Future<void> _installModule({
    required String action,
    bool forceReinstall = false,
  }) async {
    final trackProgress = action == 'install' ||
        action == 'overwrite' ||
        action == 'add' ||
        action == 'reapply';
    final initialOp =
        (action == 'install' || forceReinstall) ? 'flash' : 'hot_update';
    if (trackProgress) {
      CertProgressController.instance.start(opType: initialOp);
    }
    setState(() => _busy = true);
    try {
      final res = await NativeBridge.certModuleAction(
        action: action,
        forceReinstall: forceReinstall,
      );
      final ok = res['ok'] == true;
      if (ok) {
        final msg = (res['message'] as String?) ??
            LocaleController.currentL10n.certModOpOk;
        if (trackProgress) {
          CertProgressController.instance.finish(ok: true, message: msg);
        }
        if (!mounted) return;
        if (res['needsReboot'] == true) {
          setState(() => _needsRebootBanner = true);
        }
        _toast(msg);
      } else {
        final errInfo = resolveCertError(
          LocaleController.currentL10n,
          res,
          fallbackOpType: initialOp,
        );
        if (trackProgress) {
          CertProgressController.instance.finish(ok: false, error: errInfo);
        } else if (mounted) {
          _toast('${errInfo.title}\n${errInfo.hint}');
        }
        if (!mounted) return;
        if (errInfo.isManualFallback) {
          setState(() => _needsRebootBanner = true);
        }
      }
      await _refresh();
    } catch (e) {
      final errInfo = resolveCertError(
        LocaleController.currentL10n,
        {'error': '$e'},
        fallbackOpType: initialOp,
      );
      if (trackProgress) {
        CertProgressController.instance.finish(ok: false, error: errInfo);
      } else if (mounted) {
        _toast('${errInfo.title}: $e');
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _installSystemRoot() async {
    if (CertProgressController.instance.running) return;
    CertProgressController.instance.start(
      opType: 'system_install',
      stage: 'check_root',
      progress: 0.06,
    );
    setState(() => _busy = true);
    try {
      final res = await NativeBridge.installSystemCertRoot();
      final ok = res['ok'] == true;
      final l10n = LocaleController.currentL10n;
      if (ok) {
        final partialAppFail = (res['partialAppFail'] as num?)?.toInt() ?? 0;
        final msg = (res['message'] as String?) ?? l10n.certSysInstallOk;
        if (partialAppFail > 0) {
          CertProgressController.instance.finish(
            ok: false,
            error: CertErrorInfo(
              code: 'system_direct_partial',
              title: msg,
              hint: l10n.certDirectPartialHint(partialAppFail),
              detail: (res['detail'] as String?) ?? '',
              isManualFallback: true,
            ),
          );
        } else {
          CertProgressController.instance.finish(ok: true, message: msg);
        }
        if (!mounted) return;
        _toast(msg);
      } else {
        final errInfo = resolveCertError(
          l10n,
          res,
          fallbackOpType: 'system_install',
        );
        CertProgressController.instance.finish(ok: false, error: errInfo);
      }
      await _refresh();
    } catch (e) {
      final errInfo = resolveCertError(
        LocaleController.currentL10n,
        {'error': '$e'},
        fallbackOpType: 'system_install',
      );
      CertProgressController.instance.finish(ok: false, error: errInfo);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _removeDirectSystemCert({
    required String sha256,
    required String hashFile,
    required String displayName,
    bool isExternalOrLegacy = false,
  }) async {
    final l10n = AppLocalizations.of(context)!;
    final confirmed = await showDangerConfirmDialog(
      context,
      title: isExternalOrLegacy
          ? l10n.certRemoveSystemCertBtn
          : l10n.certRemoveDirectTitle,
      message: isExternalOrLegacy
          ? l10n.certRemoveSystemOtherMsg(displayName)
          : l10n.certRemoveDirectMsg(displayName),
      confirmLabel: isExternalOrLegacy
          ? l10n.certRemoveSystemCertBtn
          : l10n.certRemoveDirectBtn,
    );
    if (!confirmed || !mounted) return;
    if (CertProgressController.instance.running) return;
    CertProgressController.instance.start(
      opType: 'system_remove',
      stage: 'check_root',
      progress: 0.08,
    );
    setState(() => _busy = true);
    try {
      final res = await NativeBridge.removeSystemCertDirect(
        sha256: sha256,
        hashFile: hashFile,
      );
      final ok = res['ok'] == true;
      final curL10n = LocaleController.currentL10n;
      if (ok) {
        final msg = (res['message'] as String?) ?? curL10n.certRemoveDirectOk;
        CertProgressController.instance.finish(ok: true, message: msg);
        if (mounted) _toast(msg);
      } else {
        final errInfo = resolveCertError(
          curL10n,
          res,
          fallbackOpType: 'delete_cert',
        );
        CertProgressController.instance.finish(ok: false, error: errInfo);
        if (mounted) _toast(curL10n.certRemoveDirectFail(errInfo.title));
      }
      await _refresh();
    } catch (e) {
      final curL10n = LocaleController.currentL10n;
      final errInfo = resolveCertError(
        curL10n,
        {'error': '$e'},
        fallbackOpType: 'delete_cert',
      );
      CertProgressController.instance.finish(ok: false, error: errInfo);
      if (mounted) _toast(curL10n.certRemoveDirectFail('$e'));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _installUser() async {
    setState(() => _busy = true);
    try {
      final res = await NativeBridge.installUserCert();
      if (!mounted) return;
      _toast(
        res['ok'] == true
            ? LocaleController.currentL10n.certExportedLocalMsg('${res['savedPath'] ?? 'Download'}')
            : LocaleController.currentL10n.certInstallFailErr('${res['error'] ?? ""}'),
      );
      await _refresh();
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _installDesktopCert(
    DesktopCertStatus desk,
    String method,
  ) async {
    final isModule = method == 'module' || method == 'auto_module';
    final isSystem = method == 'system';
    final trackProgress = isModule || isSystem;
    if (trackProgress) {
      if (CertProgressController.instance.running) return;
      CertProgressController.instance.start(
        opType: isSystem ? 'system_install' : 'hot_update',
        stage: 'fetch_desktop_ca',
        progress: 0.08,
      );
    }
    setState(() => _busy = true);
    try {
      final res = await NativeBridge.installDesktopCert(
        desktopId: desk.desktopId,
        controlAddr: desk.controlAddr,
        desktopName: desk.displayName,
        method: method,
      );
      final ok = res['ok'] == true;
      if (ok) {
        final partialAppFail = (res['partialAppFail'] as num?)?.toInt() ?? 0;
        final curL10n = LocaleController.currentL10n;
        final msg = (res['message'] as String?) ??
            (method == 'user'
                ? curL10n.certExportedDeskMsg(desk.displayName)
                : curL10n.certInstalledDeskOk(desk.displayName));
        if (trackProgress) {
          if (isSystem && partialAppFail > 0) {
            CertProgressController.instance.finish(
              ok: false,
              error: CertErrorInfo(
                code: 'system_direct_partial',
                title: msg,
                hint: curL10n.certDirectPartialHint(partialAppFail),
                detail: (res['detail'] as String?) ?? '',
                isManualFallback: true,
              ),
            );
          } else {
            CertProgressController.instance.finish(ok: true, message: msg);
          }
        }
        if (!mounted) return;
        if (res['needsReboot'] == true) {
          setState(() => _needsRebootBanner = true);
        }
        _toast(msg);
      } else {
        final errInfo = resolveCertError(
          LocaleController.currentL10n,
          res,
          fallbackOpType: 'hot_update',
        );
        if (trackProgress) {
          CertProgressController.instance.finish(ok: false, error: errInfo);
        } else if (mounted) {
          _toast('${errInfo.title}\n${errInfo.hint}');
        }
        if (!mounted) return;
        if (errInfo.isManualFallback) {
          setState(() => _needsRebootBanner = true);
        }
      }
      await _refresh();
    } catch (e) {
      final errInfo = resolveCertError(
        LocaleController.currentL10n,
        {'error': '$e'},
        fallbackOpType: 'hot_update',
      );
      if (trackProgress) {
        CertProgressController.instance.finish(ok: false, error: errInfo);
      } else if (mounted) {
        _toast('${errInfo.title}: $e');
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _deleteCerts(
    List<String> fileNames, {
    bool force = false,
  }) async {
    if (fileNames.isEmpty) return;
    setState(() => _busy = true);
    try {
      final res = await NativeBridge.deleteStaleCerts(fileNames, force: force);
      if (!mounted) return;
      _toast(
        res['ok'] == true
            ? ((res['message'] as String?) ?? LocaleController.currentL10n.certDeletedOne)
            : ((res['error'] as String?) ?? LocaleController.currentL10n.historyDeleteFail),
      );
      await _refresh();
    } catch (e) {
      if (mounted) _toast(LocaleController.currentL10n.certDeleteErr('$e'));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _confirmDeleteModuleCert(CertEntryInfo c) async {
    final isProtected = (c.isCurrentCA || c.isKnownDesktopCA) && !c.expired;
    final roleDesc = c.isCurrentCA
        ? LocaleController.currentL10n.certRoleLocal
        : (c.isKnownDesktopCA
            ? LocaleController.currentL10n.certRolePairedDesk(c.ownerLabel.isNotEmpty ? c.ownerLabel : c.subjectCN)
            : (c.expired
                ? LocaleController.currentL10n.certRoleExpired
                : (c.stale ? LocaleController.currentL10n.certRoleStale : LocaleController.currentL10n.certRoleThirdParty)));
    final msg = isProtected
        ? LocaleController.currentL10n.certForceDeleteWarn(c.subjectCN, c.fileName, roleDesc)
        : LocaleController.currentL10n.certNormalDeleteMsg(c.subjectCN, c.fileName, roleDesc);
    final ok = await showDangerConfirmDialog(
      context,
      title: isProtected ? LocaleController.currentL10n.certForceDeleteTitle : LocaleController.currentL10n.certDeleteTitle,
      message: msg,
      confirmLabel: isProtected ? LocaleController.currentL10n.certForceDeleteBtn : LocaleController.currentL10n.commonDelete,
    );
    if (!ok || !mounted) return;
    await _deleteCerts([c.fileName], force: isProtected);
  }

  Future<void> _confirmCleanStaleCerts(List<CertEntryInfo> targets) async {
    if (targets.isEmpty) {
      _toast(LocaleController.currentL10n.certNoStale);
      return;
    }
    final ok = await showDangerConfirmDialog(
      context,
      title: AppLocalizations.of(context)!.certCleanStaleTitle,
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            AppLocalizations.of(context)!.certCleanStaleDesc(targets.length),
            style: const TextStyle(fontSize: 13),
          ),
          const SizedBox(height: 8),
          ConstrainedBox(
            constraints: const BoxConstraints(maxHeight: 180),
            child: SingleChildScrollView(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: targets
                    .map(
                      (c) => Padding(
                        padding: const EdgeInsets.only(bottom: 4),
                        child: Text(
                          '• ${c.subjectCN} (${c.fileName}) · ${c.expired ? AppLocalizations.of(context)!.certExpiredShort : AppLocalizations.of(context)!.certRoleStale}',
                          style: const TextStyle(
                            fontSize: 12,
                            fontFamily: 'monospace',
                          ),
                        ),
                      ),
                    )
                    .toList(),
              ),
            ),
          ),
        ],
      ),
      confirmLabel: LocaleController.currentL10n.certConfirmClean,
    );
    if (!ok || !mounted) return;
    await _installModule(action: 'clean_stale');
  }

  Future<void> _confirmRebootDevice() async {
    if (_busy) return;
    final l10n = AppLocalizations.of(context)!;
    final ok = await showDangerConfirmDialog(
      context,
      title: l10n.certRebootTitle,
      message: l10n.certRebootMsg,
      confirmLabel: l10n.certRebootBtn,
    );
    if (!ok || !mounted) return;
    final res = await NativeBridge.rebootDevice();
    if (res['ok'] != true && mounted) {
      _toast(LocaleController.currentL10n.certManualRebootHint);
    }
  }

  void _toast(String msg) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(msg)));
  }

  String _frameworkLabel(String fw) {
    return formatRootFrameworkLabel(
      fw,
      fallbackNoRoot: AppLocalizations.of(context)!.certNoRootDetected,
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final accent = theme.colorScheme.primary;
    final effectiveOk = _cert.effectiveInstalled;
    final bool isModulePendingReboot =
        _cert.moduleInstalled && _cert.moduleState == 'pending_reboot';
    final bool opt1ShowsPendingRebootCard = !effectiveOk &&
        isModulePendingReboot &&
        _cert.currentCAInModule &&
        !(_cert.hasRoot && !_cert.supportsModule && !_cert.moduleInstalled);
    final bool localTempWithPendingModule = effectiveOk &&
        _cert.effectiveVia != 'module' &&
        isModulePendingReboot &&
        _cert.currentCAInModule;
    final bool anyDesktopTempWithPendingModule = isModulePendingReboot &&
        _cert.desktopCerts.any(
          (d) =>
              d.effectiveInstalled &&
              d.effectiveVia != 'module' &&
              d.inModule,
        );
    final bool showTopRebootBanner =
        (_needsRebootBanner || isModulePendingReboot) &&
            !opt1ShowsPendingRebootCard;
    final bool useSoftRebootBanner =
        localTempWithPendingModule || anyDesktopTempWithPendingModule;

    return Scaffold(
      appBar: AppBar(
        title: Text(AppLocalizations.of(context)!.certTitle),
        actions: [
          IconButton(
            tooltip: AppLocalizations.of(context)!.certRefreshStatusTip,
            onPressed: _loading || _busy ? null : () => _refresh(),
            icon: const Icon(Icons.refresh_rounded),
          ),
        ],
      ),
      body: _loading
          ? const Center(child: CircularProgressIndicator())
          : ListView(
              padding: const EdgeInsets.fromLTRB(14, 12, 14, 108),
              children: [
                if (showTopRebootBanner)
                  _buildRebootBanner(theme, soft: useSoftRebootBanner),
                if (_cert.moduleState == 'inactive_mount')
                  _buildInactiveMountBanner(theme),
                if (_cert.moduleInstalled &&
                    (_cert.moduleState == 'disabled' ||
                        _cert.moduleState == 'pending_remove'))
                  _buildModuleDisabledBanner(theme),
                if (_cert.caExpired)
                  _buildExpiredBanner(theme),

                // ① 手机本机独立根 CA 状态（仅用于独立模式抓包，与桌面端证书彻底解耦）
                if (effectiveOk)
                  _buildInstalledHeroCard(theme)
                else
                  _buildNotInstalledStatusCard(theme, accent),

                // ② 仅在本机独立 CA 尚未绝对生效时，展示安装引导（按 Root 环境自适应排序）
                if (!effectiveOk) ...[
                  const SizedBox(height: 12),
                  if (_cert.hasRoot &&
                      !_cert.supportsModule &&
                      !_cert.moduleInstalled) ...[
                    _buildSystemDirectCard(theme, primary: true, accent: accent),
                    const SizedBox(height: 10),
                    _buildUnsupportedModuleCollapsedCard(theme, accent),
                  ] else ...[
                    _buildModuleInstallCard(theme, accent),
                    const SizedBox(height: 10),
                    _buildSystemDirectCard(
                      theme,
                      primary: false,
                      accent: accent,
                      deemphasizeForActiveModule:
                          _cert.moduleInstalled && _cert.moduleState == 'active',
                    ),
                  ],
                  const SizedBox(height: 10),
                  _buildUserCertCard(theme, accent),
                ],

                // ③ 已配对多桌面端根 CA 管理（每台桌面端独立检测与热追加共存）
                if (_cert.desktopCerts.isNotEmpty) ...[
                  const SizedBox(height: 16),
                  _buildDesktopCertsSection(theme, accent),
                ],

                // ④ 真正过期或无主遗留的孤立 qing 证书
                if (_cert.staleCerts.isNotEmpty) ...[
                  const SizedBox(height: 14),
                  _buildStaleCertsCard(theme),
                ],

                // ⑤ 折叠区：本机指纹与模块内全部共存证书明细
                const SizedBox(height: 14),
                _buildAdvancedExpansion(theme),
              ],
            ),
    );
  }

  Widget _buildRebootBanner(ThemeData theme, {bool soft = false}) {
    final l10n = AppLocalizations.of(context)!;
    const sky = Color(0xFF0284C7);
    if (soft) {
      return Padding(
        padding: const EdgeInsets.only(bottom: 12),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
          decoration: BoxDecoration(
            color: sky.withValues(alpha: 0.08),
            borderRadius: BorderRadius.circular(12),
            border: Border.all(color: sky.withValues(alpha: 0.25)),
          ),
          child: Row(
            children: [
              const Icon(Icons.restart_alt_rounded, color: sky, size: 18),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  l10n.certModuleRebootSoftHint,
                  style: TextStyle(
                    fontSize: 12,
                    height: 1.35,
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                ),
              ),
              const SizedBox(width: 6),
              TextButton(
                style: TextButton.styleFrom(
                  foregroundColor: sky,
                  padding: const EdgeInsets.symmetric(horizontal: 10),
                  minimumSize: const Size(0, 32),
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                onPressed: _busy ? null : _confirmRebootDevice,
                child: Text(
                  l10n.certRebootBtn,
                  style: const TextStyle(fontWeight: FontWeight.w700),
                ),
              ),
            ],
          ),
        ),
      );
    }
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Card(
        color: sky.withValues(alpha: 0.14),
        child: Padding(
          padding: const EdgeInsets.all(14),
          child: Row(
            children: [
              const Icon(Icons.restart_alt_rounded, color: sky),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  l10n.certModuleRebootHint,
                  style: const TextStyle(
                      fontSize: 12.5, fontWeight: FontWeight.w600),
                ),
              ),
              const SizedBox(width: 8),
              FilledButton.tonal(
                onPressed: _busy ? null : _confirmRebootDevice,
                child: Text(l10n.certRebootTitle),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildInactiveMountBanner(ThemeData theme) {
    const warn = Color(0xFFD97706);
    final l10n = AppLocalizations.of(context)!;
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Card(
        color: warn.withValues(alpha: 0.12),
        child: Padding(
          padding: const EdgeInsets.all(14),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  const Icon(Icons.warning_amber_rounded, color: warn),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      l10n.certModuleNotMounted,
                      style: const TextStyle(
                          fontSize: 12.5, fontWeight: FontWeight.w600),
                    ),
                  ),
                ],
              ),
              if (_cert.hasRoot) ...[
                const SizedBox(height: 10),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    FilledButton.tonalIcon(
                      onPressed: _busy
                          ? null
                          : () => _installModule(action: 'reapply'),
                      icon: const Icon(Icons.sync_rounded, size: 16),
                      label: Text(l10n.certReapplyModuleBtn),
                    ),
                    OutlinedButton.icon(
                      onPressed: _busy ? null : _confirmRebootDevice,
                      icon: const Icon(Icons.restart_alt_rounded, size: 16),
                      label: Text(l10n.certRebootTitle),
                    ),
                  ],
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildModuleDisabledBanner(ThemeData theme) {
    const warn = Color(0xFFD97706);
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Card(
        color: warn.withValues(alpha: 0.12),
        child: Padding(
          padding: const EdgeInsets.all(14),
          child: Row(
            children: [
              const Icon(Icons.extension_off_rounded, color: warn),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  AppLocalizations.of(context)!.certModuleDisabledWarn,
                  style: const TextStyle(
                    fontSize: 12.5,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildExpiredBanner(ThemeData theme) {
    const err = Color(0xFFDC2626);
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Card(
        color: err.withValues(alpha: 0.12),
        child: Padding(
          padding: EdgeInsets.all(14),
          child: Row(
            children: [
              Icon(Icons.error_outline_rounded, color: err),
              SizedBox(width: 10),
              Expanded(
                child: Text(
                  AppLocalizations.of(context)!.certLocalExpiredWarn,
                  style: TextStyle(
                    fontSize: 12.5,
                    fontWeight: FontWeight.w600,
                    color: err,
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildInstalledHeroCard(ThemeData theme) {
    final l10n = AppLocalizations.of(context)!;
    final isDark = theme.brightness == Brightness.dark;
    final via = _cert.effectiveVia;
    final isModule = via == 'module';
    final isDirect = via == 'system_direct';

    final Color tone = isModule
        ? const Color(0xFF16A34A)
        : (isDirect ? const Color(0xFFD97706) : const Color(0xFF0284C7));
    final IconData leadingIcon = isModule
        ? Icons.check_rounded
        : (isDirect ? Icons.bolt_rounded : Icons.verified_user_rounded);
    final IconData tagIcon = isModule
        ? Icons.verified_rounded
        : (isDirect ? Icons.schedule_rounded : Icons.info_outline_rounded);
    final String heroTitle = isModule
        ? l10n.certLocalReadyModule
        : (isDirect ? l10n.certLocalReadyDirect : l10n.certLocalReadyOther);
    final String tagText = isModule
        ? l10n.certPermanentTag
        : (isDirect ? l10n.certLocalDirectTag : l10n.certBadgeSystemOther);
    final String viaText = isModule
        ? l10n.certModuleActiveVer(_cert.moduleVersion.isEmpty
            ? _cert.moduleTargetVersion
            : _cert.moduleVersion)
        : (isDirect
            ? l10n.certDirectActiveVerified
            : l10n.certOtherSystemActiveVerified);
    final bool pendingInModule = _cert.moduleInstalled &&
        _cert.moduleState == 'pending_reboot' &&
        _cert.currentCAInModule;
    final bool inactiveInModule = _cert.moduleInstalled &&
        _cert.moduleState == 'inactive_mount' &&
        _cert.currentCAInModule;
    final bool disabledInModule = _cert.moduleInstalled &&
        (_cert.moduleState == 'disabled' ||
            _cert.moduleState == 'pending_remove') &&
        _cert.currentCAInModule;
    final String noteText = isModule
        ? l10n.certLocalDecoupledNote
        : (pendingInModule
            ? l10n.certLocalPendingPermanentNote
            : (isDirect
                ? l10n.certLocalDirectNote
                : l10n.certLocalOtherSystemNote));
    final String moduleActionLabel = _cert.moduleInstalled
        ? l10n.certAppendToModuleBtn
        : l10n.certSwitchToModuleBtn;
    final String envLabel = _cert.release.trim().isNotEmpty
        ? 'Android ${_cert.release} · ${_frameworkLabel(_cert.rootFramework)}'
        : _frameworkLabel(_cert.rootFramework);
    final bool canOfferModule = _cert.hasRoot &&
        (_cert.supportsModule || _cert.moduleInstalled) &&
        !pendingInModule &&
        !inactiveInModule &&
        !disabledInModule;

    return Container(
      padding: const EdgeInsets.all(20),
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(18),
        gradient: LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: isDark
              ? [
                  tone.withValues(alpha: 0.22),
                  const Color(0xFF1A1D24),
                ]
              : [
                  tone.withValues(alpha: 0.12),
                  Colors.white,
                ],
        ),
        border: Border.all(color: tone.withValues(alpha: 0.45), width: 1.2),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                width: 52,
                height: 52,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: tone.withValues(alpha: 0.18),
                  border: Border.all(color: tone.withValues(alpha: 0.55)),
                ),
                child: Icon(
                  leadingIcon,
                  color: tone,
                  size: 30,
                ),
              ),
              const SizedBox(width: 14),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Wrap(
                      spacing: 8,
                      runSpacing: 4,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      children: [
                        Text(
                          heroTitle,
                          style: const TextStyle(
                            fontSize: 16.5,
                            fontWeight: FontWeight.w800,
                          ),
                        ),
                        Container(
                          padding: const EdgeInsets.symmetric(
                              horizontal: 8, vertical: 2),
                          decoration: BoxDecoration(
                            color: tone.withValues(alpha: 0.16),
                            borderRadius: BorderRadius.circular(20),
                          ),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Icon(tagIcon, size: 13, color: tone),
                              const SizedBox(width: 3),
                              Text(
                                tagText,
                                style: TextStyle(
                                  fontSize: 11,
                                  fontWeight: FontWeight.w700,
                                  color: tone,
                                ),
                              ),
                            ],
                          ),
                        ),
                        Container(
                          key: const ValueKey('cert_installed_env_pill'),
                          padding: const EdgeInsets.symmetric(
                              horizontal: 8, vertical: 2),
                          decoration: BoxDecoration(
                            color: theme.colorScheme.surfaceContainerHighest
                                .withValues(alpha: isDark ? 0.55 : 0.78),
                            borderRadius: BorderRadius.circular(20),
                            border: Border.all(
                              color: theme.colorScheme.outlineVariant
                                  .withValues(alpha: 0.55),
                            ),
                          ),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Icon(
                                _cert.hasRoot
                                    ? Icons.admin_panel_settings_outlined
                                    : Icons.phone_android_rounded,
                                size: 12.5,
                                color: theme.colorScheme.onSurfaceVariant,
                              ),
                              const SizedBox(width: 3),
                              Flexible(
                                child: Text(
                                  envLabel,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    fontSize: 11,
                                    fontWeight: FontWeight.w600,
                                    color: theme.colorScheme.onSurfaceVariant,
                                  ),
                                ),
                              ),
                            ],
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 6),
                    Text(
                      viaText,
                      style: TextStyle(
                        fontSize: 12.5,
                        fontWeight: FontWeight.w600,
                        color: tone,
                      ),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      noteText,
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
          if (!isModule) ...[
            const SizedBox(height: 12),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                if (pendingInModule)
                  _buildModulePendingTag(l10n.certModulePendingPermanentTag),
                if (inactiveInModule && _cert.hasRoot)
                  FilledButton.tonalIcon(
                    onPressed: _busy
                        ? null
                        : () => _installModule(action: 'reapply'),
                    icon: const Icon(Icons.sync_rounded, size: 16),
                    label: Text(l10n.certReapplyModuleBtn),
                  ),
                if (canOfferModule)
                  FilledButton.tonalIcon(
                    onPressed: _busy
                        ? null
                        : () => _installModule(
                              action: !_cert.moduleInstalled
                                  ? 'install'
                                  : (_cert.moduleNeedsUpgrade
                                      ? 'overwrite'
                                      : 'add'),
                            ),
                    icon: const Icon(Icons.extension_rounded, size: 16),
                    label: Text(moduleActionLabel),
                  ),
                if (_cert.hasRoot)
                  OutlinedButton.icon(
                    style: OutlinedButton.styleFrom(
                      foregroundColor: const Color(0xFFDC2626),
                    ),
                    onPressed: _busy
                        ? null
                        : () => _removeDirectSystemCert(
                              sha256: _cert.sha256,
                              hashFile: _cert.caHashFile,
                              displayName: l10n.certLocalCaShort,
                              isExternalOrLegacy: !isDirect,
                            ),
                    icon: const Icon(Icons.delete_outline_rounded, size: 16),
                    label: Text(isDirect
                        ? l10n.certRemoveDirectBtn
                        : l10n.certRemoveSystemCertBtn),
                  ),
              ],
            ),
          ],
        ],
      ),
    );
  }

  Widget _buildNotInstalledStatusCard(ThemeData theme, Color accent) {
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Icon(Icons.verified_user_outlined, color: accent, size: 22),
                const SizedBox(width: 8),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        AppLocalizations.of(context)!.certLocalCardTitle,
                        style: TextStyle(
                          fontSize: 15.5,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        'Android ${_cert.release} · ${_frameworkLabel(_cert.rootFramework)}',
                        style: TextStyle(
                          fontSize: 11.5,
                          color: theme.colorScheme.onSurfaceVariant,
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
            const SizedBox(height: 10),
            Container(
              width: double.infinity,
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
              decoration: BoxDecoration(
                color: accent.withValues(alpha: 0.12),
                borderRadius: BorderRadius.circular(10),
              ),
              child: Text(
                AppLocalizations.of(context)!.certLocalCardDesc,
                style: TextStyle(fontSize: 12, height: 1.45),
              ),
            ),
            const SizedBox(height: 12),
            _statusRow(AppLocalizations.of(context)!.certRowModuleHasLocal, _cert.currentCAInModule),
            const SizedBox(height: 6),
            _statusRow(AppLocalizations.of(context)!.certRowSystemVerified, _cert.systemInstalled),
            const SizedBox(height: 6),
            _statusRow(AppLocalizations.of(context)!.certRowUserCa, _cert.userInstalled),
          ],
        ),
      ),
    );
  }

  Widget _buildDesktopCertsSection(ThemeData theme, Color accent) {
    const green = Color(0xFF16A34A);
    const warn = Color(0xFFF59E0B);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.only(left: 2, bottom: 8),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                AppLocalizations.of(context)!.certPairedDeskSec,
                style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w700),
              ),
              const SizedBox(height: 2),
              Text(
                AppLocalizations.of(context)!.certPairedDeskSub,
                style: TextStyle(
                  fontSize: 11.5,
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
            ],
          ),
        ),
        ...widget.ctrl.endpointStore
            .groupDesktopCerts(_cert.desktopCerts, widget.ctrl.groupedDesktops)
            .map((g) {
          final d = g.primary;
          final ok = d.effectiveInstalled;
          final via = d.effectiveVia;
          final isModule = via == 'module';
          final isDirect = via == 'system_direct';
          final isOtherSys = via == 'system_other' || via == 'system';
          final bool deskPendingInMod = _cert.moduleInstalled &&
              _cert.moduleState == 'pending_reboot' &&
              d.inModule;
          final bool deskInactiveInMod = _cert.moduleInstalled &&
              _cert.moduleState == 'inactive_mount' &&
              d.inModule;
          final bool deskDisabledInMod = _cert.moduleInstalled &&
              (_cert.moduleState == 'disabled' ||
                  _cert.moduleState == 'pending_remove') &&
              d.inModule;
          const directTone = Color(0xFFD97706);
          const otherSysTone = Color(0xFF0284C7);
          final expanded = _expandedCertGroups.contains(g.groupKey);
          final l10n = AppLocalizations.of(context)!;
          final badgeColor = (!ok && deskPendingInMod)
              ? otherSysTone
              : ((!ok && deskInactiveInMod)
                  ? directTone
                  : switch (via) {
                      'module' => green,
                      'system_direct' => directTone,
                      'system_other' || 'system' => otherSysTone,
                      'user' => warn,
                      _ => theme.colorScheme.outline,
                    });
          final badgeText = (!ok && deskPendingInMod)
              ? l10n.certBadgePendingReboot
              : ((!ok && deskInactiveInMod)
                  ? l10n.certBadgeInactiveMount
                  : switch (via) {
                      'module' => l10n.certBadgeModule,
                      'system_direct' => l10n.certBadgeSystemDirect,
                      'system_other' || 'system' => l10n.certBadgeSystemOther,
                      'user' => l10n.certBadgeUser,
                      _ => l10n.certBadgeNotInstalled,
                    });
          final leadingIcon = isModule
              ? Icons.verified_rounded
              : (isDirect
                  ? Icons.bolt_rounded
                  : (isOtherSys
                      ? Icons.verified_user_rounded
                      : Icons.desktop_windows_rounded));
          final leadingColor = ok ? badgeColor : accent;
          return Padding(
            padding: const EdgeInsets.only(bottom: 10),
            child: Card(
              child: Padding(
                padding: const EdgeInsets.all(14),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Icon(
                          leadingIcon,
                          size: 20,
                          color: leadingColor,
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            d.displayName,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              fontSize: 14.5,
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                        ),
                        Container(
                          padding: const EdgeInsets.symmetric(
                              horizontal: 8, vertical: 2),
                          decoration: BoxDecoration(
                            color: badgeColor.withValues(alpha: 0.16),
                            borderRadius: BorderRadius.circular(12),
                          ),
                          child: Text(
                            badgeText,
                            style: TextStyle(
                              fontSize: 11,
                              fontWeight: FontWeight.w700,
                              color: badgeColor,
                            ),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 5),
                    Wrap(
                      spacing: 6,
                      runSpacing: 4,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      children: [
                        Text(
                          g.activeProxyAddr,
                          style: TextStyle(
                            fontSize: 12,
                            fontFamily: 'monospace',
                            color: theme.colorScheme.onSurfaceVariant,
                          ),
                        ),
                        if (g.extraEndpointCount > 0)
                          Container(
                            padding: const EdgeInsets.symmetric(
                                horizontal: 6, vertical: 1),
                            decoration: BoxDecoration(
                              color: theme.colorScheme.surfaceContainerHighest,
                              borderRadius: BorderRadius.circular(8),
                            ),
                            child: Text(
                              l10n.certExtraAddrsCount(
                                  '${g.extraEndpointCount}'),
                              style: TextStyle(
                                fontSize: 10.5,
                                fontWeight: FontWeight.w600,
                                color: theme.colorScheme.onSurfaceVariant,
                              ),
                            ),
                          ),
                        if (d.caHashFile.isNotEmpty)
                          Text(
                            '· ${d.caHashFile}',
                            style: TextStyle(
                              fontSize: 11.5,
                              fontFamily: 'monospace',
                              color: theme.colorScheme.onSurfaceVariant,
                            ),
                          ),
                      ],
                    ),
                    if (g.endpoints.length > 1) ...[
                      const SizedBox(height: 6),
                      InkWell(
                        borderRadius: BorderRadius.circular(6),
                        onTap: () => setState(() {
                          if (expanded) {
                            _expandedCertGroups.remove(g.groupKey);
                          } else {
                            _expandedCertGroups.add(g.groupKey);
                          }
                        }),
                        child: Padding(
                          padding: const EdgeInsets.symmetric(vertical: 2),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Icon(
                                expanded
                                    ? Icons.expand_less_rounded
                                    : Icons.expand_more_rounded,
                                size: 17,
                                color: theme.colorScheme.onSurfaceVariant,
                              ),
                              const SizedBox(width: 2),
                              Text(
                                l10n.certExpandAddrsTip(
                                    '${g.endpoints.length}'),
                                style: TextStyle(
                                  fontSize: 11.5,
                                  color: theme.colorScheme.onSurfaceVariant,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                      if (expanded) ...[
                        const SizedBox(height: 6),
                        Container(
                          width: double.infinity,
                          padding: const EdgeInsets.symmetric(
                              horizontal: 10, vertical: 6),
                          decoration: BoxDecoration(
                            color: theme.colorScheme.surfaceContainerHighest
                                .withValues(alpha: 0.45),
                            borderRadius: BorderRadius.circular(10),
                          ),
                          child: Column(
                            children: g.endpoints.map((ep) {
                              final isAct = ep.normalizedKey ==
                                  g.activeProxyAddr.trim().toLowerCase();
                              return InkWell(
                                borderRadius: BorderRadius.circular(6),
                                onTap: () async {
                                  await Clipboard.setData(
                                      ClipboardData(text: ep.proxyAddr));
                                  if (!mounted) return;
                                  _toast(l10n.certAddrCopiedToast(ep.proxyAddr));
                                },
                                child: Padding(
                                  padding:
                                      const EdgeInsets.symmetric(vertical: 4),
                                  child: Row(
                                    children: [
                                      Expanded(
                                        child: Text(
                                          ep.label.isNotEmpty
                                              ? '${ep.proxyAddr}  ·  ${ep.label}'
                                              : ep.proxyAddr,
                                          maxLines: 1,
                                          overflow: TextOverflow.ellipsis,
                                          style: const TextStyle(
                                            fontSize: 12,
                                            fontFamily: 'monospace',
                                          ),
                                        ),
                                      ),
                                      if (isAct)
                                        Container(
                                          margin:
                                              const EdgeInsets.only(right: 6),
                                          padding: const EdgeInsets.symmetric(
                                              horizontal: 5, vertical: 1),
                                          decoration: BoxDecoration(
                                            color: green.withValues(alpha: 0.14),
                                            borderRadius:
                                                BorderRadius.circular(6),
                                          ),
                                          child: Text(
                                            l10n.certActiveAddrBadge,
                                            style: const TextStyle(
                                              fontSize: 10,
                                              fontWeight: FontWeight.w700,
                                              color: green,
                                            ),
                                          ),
                                        ),
                                      Icon(
                                        Icons.copy_rounded,
                                        size: 14,
                                        color:
                                            theme.colorScheme.onSurfaceVariant,
                                      ),
                                    ],
                                  ),
                                ),
                              );
                            }).toList(),
                          ),
                        ),
                      ],
                    ],
                    if (!ok) ...[
                      const SizedBox(height: 10),
                      Wrap(
                        spacing: 8,
                        runSpacing: 8,
                        children: [
                          if (deskPendingInMod && _cert.hasRoot)
                            FilledButton.tonalIcon(
                              onPressed: _busy ? null : _confirmRebootDevice,
                              icon: const Icon(Icons.restart_alt_rounded,
                                  size: 16),
                              label: Text(l10n.certRebootTitle),
                            )
                          else if (deskInactiveInMod && _cert.hasRoot)
                            FilledButton.tonalIcon(
                              onPressed: _busy
                                  ? null
                                  : () => _installModule(action: 'reapply'),
                              icon: const Icon(Icons.sync_rounded, size: 16),
                              label: Text(l10n.certReapplyModuleBtn),
                            )
                          else if (!deskDisabledInMod &&
                              _cert.hasRoot &&
                              (_cert.supportsModule || _cert.moduleInstalled))
                            FilledButton.tonalIcon(
                              onPressed: _busy
                                  ? null
                                  : () => _installDesktopCert(d, 'module'),
                              icon: const Icon(Icons.extension_rounded,
                                  size: 16),
                              label: Text(_cert.moduleInstalled
                                  ? (_cert.moduleState == 'pending_reboot'
                                      ? l10n.certAddToModuleTempBtn
                                      : l10n.certHotAppendModule)
                                  : l10n.certFlashModule),
                            ),
                          if (_cert.hasRoot)
                            (_cert.supportsModule || _cert.moduleInstalled)
                                ? OutlinedButton(
                                    onPressed: _busy
                                        ? null
                                        : () =>
                                            _installDesktopCert(d, 'system'),
                                    child: Text(l10n.certRootSystemBtn),
                                  )
                                : FilledButton.tonalIcon(
                                    onPressed: _busy
                                        ? null
                                        : () =>
                                            _installDesktopCert(d, 'system'),
                                    icon: const Icon(Icons.bolt_rounded,
                                        size: 16),
                                    label: Text(l10n.certRootSystemBtn),
                                  ),
                          OutlinedButton(
                            onPressed: _busy
                                ? null
                                : () => _installDesktopCert(d, 'user'),
                            child: Text(l10n.certUserCertBtn),
                          ),
                        ],
                      ),
                    ] else if (!isModule && _cert.hasRoot) ...[
                      const SizedBox(height: 10),
                      Wrap(
                        spacing: 8,
                        runSpacing: 8,
                        crossAxisAlignment: WrapCrossAlignment.center,
                        children: [
                          if (deskPendingInMod)
                            _buildModulePendingTag(
                                l10n.certDeskModulePendingPermanent)
                          else if (deskInactiveInMod)
                            FilledButton.tonalIcon(
                              onPressed: _busy
                                  ? null
                                  : () => _installModule(action: 'reapply'),
                              icon: const Icon(Icons.sync_rounded, size: 16),
                              label: Text(l10n.certReapplyModuleBtn),
                            )
                          else if (!deskDisabledInMod &&
                              (_cert.supportsModule || _cert.moduleInstalled))
                            FilledButton.tonalIcon(
                              onPressed: _busy
                                  ? null
                                  : () => _installDesktopCert(d, 'module'),
                              icon: const Icon(Icons.extension_rounded,
                                  size: 16),
                              label: Text(_cert.moduleInstalled
                                  ? l10n.certAppendToModuleBtn
                                  : l10n.certSwitchToModuleBtn),
                            ),
                          if (isDirect || isOtherSys)
                            OutlinedButton.icon(
                              style: OutlinedButton.styleFrom(
                                foregroundColor: const Color(0xFFDC2626),
                              ),
                              onPressed: _busy
                                  ? null
                                  : () => _removeDirectSystemCert(
                                        sha256: d.caSha256,
                                        hashFile: d.caHashFile,
                                        displayName: d.displayName,
                                        isExternalOrLegacy: !isDirect,
                                      ),
                              icon: const Icon(Icons.delete_outline_rounded,
                                  size: 16),
                              label: Text(isDirect
                                  ? l10n.certRemoveDirectBtn
                                  : l10n.certRemoveSystemCertBtn),
                            ),
                        ],
                      ),
                    ],
                  ],
                ),
              ),
            ),
          );
        }),
      ],
    );
  }

  Widget _buildStaleCertsCard(ThemeData theme) {
    const warn = Color(0xFFF59E0B);
    final names = _cert.staleCerts.map((e) => e.fileName).toList();
    return Card(
      color: warn.withValues(alpha: 0.10),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(14),
        side: BorderSide(color: warn.withValues(alpha: 0.45)),
      ),
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                const Icon(Icons.warning_amber_rounded, color: warn, size: 20),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    AppLocalizations.of(context)!.certStaleBanner(_cert.staleCerts.length),
                    style: const TextStyle(
                      fontSize: 13.5,
                      fontWeight: FontWeight.w700,
                      color: warn,
                    ),
                  ),
                ),
                FilledButton.tonal(
                  onPressed: _busy
                      ? null
                      : () async {
                          final ok = await showDangerConfirmDialog(
                            context,
                            title: AppLocalizations.of(context)!.certCleanStaleShortTitle,
                            message:
                                AppLocalizations.of(context)!.certCleanAllStaleMsg(_cert.staleCerts.length),
                            confirmLabel: LocaleController.currentL10n.certConfirmClean,
                          );
                          if (!ok || !mounted) return;
                          await _deleteCerts(names);
                        },
                  style: FilledButton.styleFrom(
                    foregroundColor: const Color(0xFFDC2626),
                    padding: const EdgeInsets.symmetric(horizontal: 12),
                  ),
                  child: Text(AppLocalizations.of(context)!.certOneTapClean),
                ),
              ],
            ),
            const SizedBox(height: 8),
            ..._cert.staleCerts.map(
              (c) => Padding(
                padding: const EdgeInsets.only(top: 4),
                child: Row(
                  children: [
                    Expanded(
                      child: Text(
                        AppLocalizations.of(context)!.certStaleItemMeta(c.subjectCN, c.fileName, c.notAfter, c.expired ? AppLocalizations.of(context)!.certExpiredShort : AppLocalizations.of(context)!.certStaleOrphanTag),
                        style: TextStyle(
                          fontSize: 11.5,
                          color: theme.colorScheme.onSurfaceVariant,
                        ),
                      ),
                    ),
                    IconButton(
                      visualDensity: VisualDensity.compact,
                      tooltip: AppLocalizations.of(context)!.certDeleteThisCert,
                      icon: const Icon(
                        Icons.delete_outline_rounded,
                        size: 18,
                        color: Color(0xFFDC2626),
                      ),
                      onPressed: _busy
                          ? null
                          : () => _confirmDeleteModuleCert(c),
                    ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildModulePendingTag(String text) {
    const sky = Color(0xFF0284C7);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
      decoration: BoxDecoration(
        color: sky.withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: sky.withValues(alpha: 0.32)),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          const Icon(Icons.restart_alt_rounded, size: 15, color: sky),
          const SizedBox(width: 5),
          Flexible(
            child: Text(
              text,
              style: const TextStyle(
                fontSize: 12,
                fontWeight: FontWeight.w700,
                color: sky,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildModuleInstallCard(ThemeData theme, Color accent) {
    final l10n = AppLocalizations.of(context)!;
    final modInstalled = _cert.moduleInstalled;
    final bool isPendingLocal = modInstalled &&
        _cert.moduleState == 'pending_reboot' &&
        _cert.currentCAInModule;
    final bool isInactiveLocal = modInstalled &&
        _cert.moduleState == 'inactive_mount' &&
        _cert.currentCAInModule;
    final bool isDisabledMod = modInstalled &&
        (_cert.moduleState == 'disabled' ||
            _cert.moduleState == 'pending_remove');
    final bool isPendingMissingLocal = modInstalled &&
        _cert.moduleState == 'pending_reboot' &&
        !_cert.currentCAInModule;

    const sky = Color(0xFF0284C7);
    const warn = Color(0xFFD97706);

    final Color badgeTone =
        isPendingLocal ? sky : (isInactiveLocal ? warn : accent);
    final String badgeLabel = isPendingLocal
        ? l10n.certOpt1PendingRebootTag
        : (isInactiveLocal
            ? l10n.certBadgeInactiveMount
            : l10n.certPermanentTag);
    final String descText = isPendingLocal
        ? l10n.certOpt1PendingRebootDesc
        : (isDisabledMod ? l10n.certOpt1DisabledHint : l10n.certOpt1Desc);

    final String btnLabel = isPendingLocal
        ? l10n.certRebootTitle
        : (isInactiveLocal
            ? l10n.certReapplyModuleBtn
            : (isPendingMissingLocal
                ? l10n.certOpt1AddPendingBtn
                : (!modInstalled
                    ? l10n.certOpt1FlashBtn(_cert.moduleTargetVersion)
                    : (_cert.moduleNeedsUpgrade
                        ? l10n.certOpt1UpgradeBtn
                        : l10n.certOpt1HotAddBtn))));
    final IconData btnIcon = isPendingLocal
        ? Icons.restart_alt_rounded
        : (isInactiveLocal ? Icons.sync_rounded : Icons.extension_rounded);
    final Color btnBg =
        isPendingLocal ? sky : (isInactiveLocal ? warn : accent);

    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    l10n.certOpt1Title,
                    style: const TextStyle(
                        fontSize: 15, fontWeight: FontWeight.w700),
                  ),
                ),
                Container(
                  padding:
                      const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                  decoration: BoxDecoration(
                    color: badgeTone.withValues(alpha: 0.16),
                    borderRadius: BorderRadius.circular(6),
                  ),
                  child: Text(
                    badgeLabel,
                    style: TextStyle(
                      fontSize: 10.5,
                      fontWeight: FontWeight.w700,
                      color: (isPendingLocal || isInactiveLocal)
                          ? badgeTone
                          : readableAccentText(
                              accent,
                              theme.brightness,
                            ),
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 6),
            Text(
              descText,
              style: TextStyle(
                fontSize: 12.5,
                height: 1.45,
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
            if (!isDisabledMod) ...[
              const SizedBox(height: 12),
              SizedBox(
                width: double.infinity,
                child: FilledButton.icon(
                  style: FilledButton.styleFrom(
                    backgroundColor: btnBg,
                    foregroundColor: (isPendingLocal || isInactiveLocal)
                        ? Colors.white
                        : inkOnAccent(accent),
                  ),
                  onPressed: _busy
                      ? null
                      : () {
                          if (isPendingLocal) {
                            _confirmRebootDevice();
                          } else if (isInactiveLocal) {
                            _installModule(action: 'reapply');
                          } else {
                            _installModule(
                              action: !modInstalled
                                  ? 'install'
                                  : (_cert.moduleNeedsUpgrade
                                      ? 'overwrite'
                                      : 'add'),
                            );
                          }
                        },
                  icon: Icon(btnIcon),
                  label: Text(
                    btnLabel,
                    style: const TextStyle(fontWeight: FontWeight.w700),
                  ),
                ),
              ),
            ],
            if (!_cert.hasRoot) ...[
              const SizedBox(height: 6),
              Text(
                l10n.certNoSuHint,
                style: TextStyle(
                  fontSize: 11.5,
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }

  Widget _buildUnsupportedModuleCollapsedCard(ThemeData theme, Color accent) {
    final l10n = AppLocalizations.of(context)!;
    return Card(
      clipBehavior: Clip.antiAlias,
      child: ExpansionTile(
        leading: Icon(
          Icons.extension_off_outlined,
          size: 20,
          color: theme.colorScheme.onSurfaceVariant,
        ),
        title: Text(
          l10n.certOpt1Title,
          style: TextStyle(
            fontSize: 13.5,
            fontWeight: FontWeight.w600,
            color: theme.colorScheme.onSurfaceVariant,
          ),
        ),
        subtitle: Text(
          l10n.certNoModuleFrameworkHint,
          maxLines: 2,
          overflow: TextOverflow.ellipsis,
          style: TextStyle(
            fontSize: 11.5,
            color: theme.colorScheme.onSurfaceVariant,
          ),
        ),
        childrenPadding: const EdgeInsets.fromLTRB(16, 0, 16, 14),
        children: [
          Text(
            l10n.certNoModuleFrameworkHint,
            style: TextStyle(
              fontSize: 12,
              height: 1.45,
              color: theme.colorScheme.onSurfaceVariant,
            ),
          ),
          const SizedBox(height: 10),
          SizedBox(
            width: double.infinity,
            child: OutlinedButton.icon(
              onPressed: _busy ? null : () => _installModule(action: 'install'),
              icon: const Icon(Icons.extension_rounded, size: 17),
              label: Text(l10n.certOpt1FlashBtn(_cert.moduleTargetVersion)),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildSystemDirectCard(
    ThemeData theme, {
    bool primary = false,
    Color? accent,
    bool deemphasizeForActiveModule = false,
  }) {
    final l10n = AppLocalizations.of(context)!;
    final effectiveAccent = accent ?? theme.colorScheme.primary;
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    l10n.certOpt2Title,
                    style: const TextStyle(
                        fontSize: 14.5, fontWeight: FontWeight.w700),
                  ),
                ),
                if (primary)
                  Container(
                    padding:
                        const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                    decoration: BoxDecoration(
                      color: effectiveAccent.withValues(alpha: 0.16),
                      borderRadius: BorderRadius.circular(6),
                    ),
                    child: Text(
                      l10n.certDirectRecommendedTag,
                      style: TextStyle(
                        fontSize: 10.5,
                        fontWeight: FontWeight.w700,
                        color: readableAccentText(
                          effectiveAccent,
                          theme.brightness,
                        ),
                      ),
                    ),
                  ),
              ],
            ),
            const SizedBox(height: 6),
            Text(
              l10n.certOpt2Desc,
              style: TextStyle(
                fontSize: 12.5,
                height: 1.45,
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
            if (deemphasizeForActiveModule) ...[
              const SizedBox(height: 6),
              Text(
                l10n.certDirectModuleActiveHint,
                style: TextStyle(
                  fontSize: 11.5,
                  height: 1.4,
                  color: const Color(0xFFD97706),
                ),
              ),
            ],
            const SizedBox(height: 10),
            SizedBox(
              width: double.infinity,
              child: primary
                  ? FilledButton.icon(
                      style: FilledButton.styleFrom(
                        backgroundColor: effectiveAccent,
                        foregroundColor: inkOnAccent(effectiveAccent),
                      ),
                      onPressed: _busy ? null : _installSystemRoot,
                      icon: const Icon(Icons.bolt_rounded),
                      label: Text(
                        l10n.certOpt2BtnReady,
                        style: const TextStyle(fontWeight: FontWeight.w700),
                      ),
                    )
                  : OutlinedButton.icon(
                      onPressed: _busy ? null : _installSystemRoot,
                      icon: const Icon(Icons.admin_panel_settings_outlined),
                      label: Text(
                        _cert.hasRoot
                            ? l10n.certOpt2BtnReady
                            : l10n.certOpt2BtnNoSu,
                      ),
                    ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildUserCertCard(ThemeData theme, Color accent) {
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              AppLocalizations.of(context)!.certOpt3Title,
              style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w700),
            ),
            const SizedBox(height: 6),
            Text(
              AppLocalizations.of(context)!.certOpt3Desc,
              style: TextStyle(
                fontSize: 12.5,
                height: 1.45,
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
            const SizedBox(height: 10),
            SizedBox(
              width: double.infinity,
              child: OutlinedButton.icon(
                onPressed: _busy ? null : _installUser,
                icon: const Icon(Icons.download_rounded),
                label: Text(AppLocalizations.of(context)!.certOpt3Btn),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildAdvancedExpansion(ThemeData theme) {
    return Card(
      clipBehavior: Clip.antiAlias,
      child: ExpansionTile(
        title: Text(
          AppLocalizations.of(context)!.certDetailsTitle,
          style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600),
        ),
        subtitle: Text(
          _cert.caHashFile.isNotEmpty
              ? AppLocalizations.of(context)!.certDetailsSubMeta(_cert.caHashFile, _cert.caNotAfter.isEmpty ? '-' : _cert.caNotAfter)
              : AppLocalizations.of(context)!.certDetailsSubHint,
          style: TextStyle(
            fontSize: 11.5,
            color: theme.colorScheme.onSurfaceVariant,
          ),
        ),
        childrenPadding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
        children: [
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              OutlinedButton.icon(
                onPressed: _busy
                    ? null
                    : () async {
                        setState(() => _busy = true);
                        try {
                          final b64 =
                              await widget.ctrl.api.downloadCertP12Base64();
                          if (!mounted) return;
                          if (b64 == null || b64.isEmpty) {
                            _toast(LocaleController.currentL10n.certExportP12Fail);
                            return;
                          }
                          final res =
                              await NativeBridge.exportAndShareBinaryFile(
                            fileName: 'qing-ca.p12',
                            base64Content: b64,
                            mimeType: 'application/x-pkcs12',
                            share: true,
                          );
                          if (!mounted) return;
                          _toast(res['ok'] == true
                              ? LocaleController.currentL10n.certExportedP12
                              : LocaleController.currentL10n.captureListExportFailErr('${res['error'] ?? LocaleController.currentL10n.historyUnknownError}'));
                        } catch (e) {
                          if (mounted) _toast(LocaleController.currentL10n.certExportP12Ex('$e'));
                        } finally {
                          if (mounted) setState(() => _busy = false);
                        }
                      },
                icon: const Icon(Icons.key_rounded, size: 17),
                label: Text(AppLocalizations.of(context)!.certExportP12Btn),
              ),
              OutlinedButton.icon(
                style: OutlinedButton.styleFrom(
                  foregroundColor: const Color(0xFFDC2626),
                ),
                onPressed: _busy
                    ? null
                    : () async {
                        final ok = await showDangerConfirmDialog(
                          context,
                          title: AppLocalizations.of(context)!.certRegenTitle,
                          message:
                              AppLocalizations.of(context)!.certRegenMsg,
                          confirmLabel: AppLocalizations.of(context)!.certRegenBtn,
                        );
                        if (!ok || !mounted) return;
                        setState(() => _busy = true);
                        final (genOk, err) =
                            await widget.ctrl.api.regenerateRootCA();
                        if (!mounted) return;
                        setState(() => _busy = false);
                        _toast(genOk
                            ? LocaleController.currentL10n.certRegenOk
                            : LocaleController.currentL10n.certRegenFail(err));
                        if (genOk) await _refresh();
                      },
                icon: const Icon(Icons.autorenew_rounded, size: 17),
                label: Text(AppLocalizations.of(context)!.certRegenFullBtn),
              ),
            ],
          ),
          const SizedBox(height: 10),
          if (_cert.sha256.isNotEmpty)
            InkWell(
              onTap: () {
                Clipboard.setData(ClipboardData(text: _cert.sha256));
                _toast(LocaleController.currentL10n.certCopiedSha256);
              },
              child: Container(
                width: double.infinity,
                padding: const EdgeInsets.all(10),
                decoration: BoxDecoration(
                  color: theme.colorScheme.surfaceContainerHighest
                      .withValues(alpha: 0.5),
                  borderRadius: BorderRadius.circular(10),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      AppLocalizations.of(context)!.certSysFileLabel(_cert.caHashFile),
                      style: const TextStyle(
                          fontSize: 12, fontFamily: 'monospace'),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      AppLocalizations.of(context)!.certSha256TapCopy(_cert.sha256),
                      style: TextStyle(
                        fontSize: 11,
                        fontFamily: 'monospace',
                        color: theme.colorScheme.onSurfaceVariant,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          if (_cert.moduleInstalled) ...[
            const SizedBox(height: 12),
            Row(
              children: [
                Text(
                  AppLocalizations.of(context)!.certModuleCertsSec(_cert.moduleCerts.length),
                  style: const TextStyle(
                      fontSize: 12.5, fontWeight: FontWeight.w700),
                ),
                const Spacer(),
                TextButton(
                  style: TextButton.styleFrom(
                    foregroundColor: const Color(0xFFDC2626),
                  ),
                  onPressed: _busy
                      ? null
                      : () {
                          final staleTargets = _cert.moduleCerts
                              .where((c) =>
                                  (c.stale || c.expired) &&
                                  !c.isCurrentCA &&
                                  !c.isKnownDesktopCA)
                              .toList();
                          _confirmCleanStaleCerts(staleTargets);
                        },
                  child: Text(AppLocalizations.of(context)!.certCleanOrphanBtn),
                ),
              ],
            ),
            ..._cert.moduleCerts.map(
              (c) {
                final tag = c.isCurrentCA
                    ? AppLocalizations.of(context)!.certLocalCaShort
                    : (c.isKnownDesktopCA
                        ? c.ownerLabel
                        : (c.expired
                            ? AppLocalizations.of(context)!.certExpiredShort
                            : (c.stale ? LocaleController.currentL10n.certRoleStale : LocaleController.currentL10n.certRoleThirdParty)));
                final tagColor = c.isCurrentCA
                    ? const Color(0xFF16A34A)
                    : (c.isKnownDesktopCA
                        ? const Color(0xFF0284C7)
                        : (c.stale
                            ? const Color(0xFFF59E0B)
                            : theme.colorScheme.onSurfaceVariant));
                return ListTile(
                  dense: true,
                  contentPadding: EdgeInsets.zero,
                  title: Text(
                    '${c.subjectCN} (${c.fileName})',
                    style: const TextStyle(fontSize: 12.5),
                  ),
                  subtitle: Text(
                    AppLocalizations.of(context)!.certExpiresTag(c.notAfter, tag),
                    style: TextStyle(fontSize: 11, color: tagColor),
                  ),
                  trailing: IconButton(
                    tooltip: (c.isCurrentCA || c.isKnownDesktopCA) && !c.expired
                        ? AppLocalizations.of(context)!.certForceDeleteShort
                        : AppLocalizations.of(context)!.certDeleteThisCert,
                    icon: const Icon(
                      Icons.delete_outline_rounded,
                      size: 18,
                      color: Color(0xFFDC2626),
                    ),
                    onPressed: _busy ? null : () => _confirmDeleteModuleCert(c),
                  ),
                );
              },
            ),
          ],
        ],
      ),
    );
  }

  Widget _statusRow(String label, bool ok) {
    final color = ok ? const Color(0xFF16A34A) : const Color(0xFF9CA3AF);
    return Row(
      children: [
        Icon(
          ok
              ? Icons.check_circle_rounded
              : Icons.radio_button_unchecked_rounded,
          size: 18,
          color: color,
        ),
        const SizedBox(width: 8),
        Expanded(child: Text(label, style: const TextStyle(fontSize: 13))),
        Text(
          ok ? AppLocalizations.of(context)!.commonReady : AppLocalizations.of(context)!.commonDisabled,
          style: TextStyle(
            fontSize: 12,
            fontWeight: FontWeight.w600,
            color: color,
          ),
        ),
      ],
    );
  }
}
