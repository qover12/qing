import '../l10n/generated/app_localizations.dart';

/// 证书刷入 / 热更新 / 拉取桌面端 CA 的结构化错误展示模型。
class CertErrorInfo {
  final String code;
  final String title;
  final String hint;
  final String detail;
  final bool isManualFallback;
  final bool canExportModule;

  const CertErrorInfo({
    required this.code,
    required this.title,
    required this.hint,
    this.detail = '',
    this.isManualFallback = false,
    this.canExportModule = false,
  });

  String toClipboardText(AppLocalizations l10n) {
    final parts = <String>[
      if (title.isNotEmpty) title,
      if (hint.isNotEmpty) hint,
      if (code.isNotEmpty) 'code=$code',
      if (detail.isNotEmpty) detail,
    ];
    return parts.join('\n');
  }
}

/// 将原生返回的结构化字段（errorCode / exitCode / savedPath / errorDetail / error）
/// 映射为当前语言的「简明原因 + 解决建议 + 原始错误详情」。
CertErrorInfo resolveCertError(
  AppLocalizations l10n,
  Map<dynamic, dynamic> res, {
  String fallbackOpType = 'hot_update',
}) {
  final rawCode = ((res['errorCode'] as String?) ?? '').trim();
  final manualFallback =
      res['manualFallback'] == true || rawCode == 'module_no_cli';
  final savedPath = ((res['savedPath'] as String?) ?? '').trim();
  final rawDetail = ((res['errorDetail'] as String?) ?? '').trim();
  final rawError = ((res['error'] as String?) ?? '').trim();
  final exitCode = (res['exitCode'] as num?)?.toInt();

  final code = manualFallback
      ? 'module_no_cli'
      : (rawCode.isNotEmpty
          ? rawCode
          : (fallbackOpType == 'flash'
              ? 'module_flash_failed'
              : 'hot_update_failed'));

  final (title, hint) = switch (code) {
    'module_no_cli' => (
        l10n.certErrManualTitle,
        l10n.certErrManualHint(
          savedPath.isNotEmpty ? savedPath : 'Download/qing-cert-module.zip',
        ),
      ),
    'root_not_found' => (
        l10n.certErrReasonRootNotFound,
        l10n.certErrHintRootNotFound,
      ),
    'root_denied' => (
        l10n.certErrReasonRootDenied,
        l10n.certErrHintRootDenied,
      ),
    'root_exec_failed' => (
        l10n.certErrReasonRootExec,
        l10n.certErrHintRootExec,
      ),
    'desktop_addr_empty' => (
        l10n.certErrReasonDeskAddrEmpty,
        l10n.certErrHintDeskAddrEmpty,
      ),
    'desktop_timeout' => (
        l10n.certErrReasonDeskTimeout,
        l10n.certErrHintDeskTimeout,
      ),
    'desktop_unreachable' => (
        l10n.certErrReasonDeskUnreachable,
        l10n.certErrHintDeskUnreachable,
      ),
    'desktop_http_401_403' => (
        l10n.certErrReasonDesk401403,
        l10n.certErrHintDesk401403,
      ),
    'desktop_http_404' => (
        l10n.certErrReasonDesk404,
        l10n.certErrHintDesk404,
      ),
    'desktop_http_5xx' => (
        l10n.certErrReasonDesk5xx,
        l10n.certErrHintDesk5xx,
      ),
    'desktop_http_other' => (
        l10n.certErrReasonDeskHttpOther,
        l10n.certErrHintDeskHttpOther,
      ),
    'desktop_invalid_pem' => (
        l10n.certErrReasonDeskInvalidPem,
        l10n.certErrHintDeskInvalidPem,
      ),
    'module_pack_failed' => (
        l10n.certErrReasonModPack,
        l10n.certErrHintModPack,
      ),
    'module_invalid_ca' => (
        l10n.certErrReasonModInvalidCa,
        l10n.certErrHintModInvalidCa,
      ),
    'module_no_space' => (
        l10n.certErrReasonModNoSpace,
        l10n.certErrHintModNoSpace,
      ),
    'module_read_only' => (
        l10n.certErrReasonModReadOnly,
        l10n.certErrHintModReadOnly,
      ),
    'module_api_unsupported' => (
        l10n.certErrReasonModApiUnsupported,
        l10n.certErrHintModApiUnsupported,
      ),
    'module_uapi_mismatch' => (
        l10n.certErrReasonModUapiMismatch,
        l10n.certErrHintModUapiMismatch,
      ),
    'module_zip_corrupt' => (
        l10n.certErrReasonModZipCorrupt,
        l10n.certErrHintModZipCorrupt,
      ),
    'module_pending_reboot' => (
        l10n.certErrReasonModPendingReboot,
        l10n.certErrHintModPendingReboot,
      ),
    'module_perm_denied' => (
        l10n.certErrReasonModPermDenied,
        l10n.certErrHintModPermDenied,
      ),
    'module_flash_failed' => (
        l10n.certErrReasonModFlashFailed,
        l10n.certErrHintModFlashFailed,
      ),
    'module_not_installed' => (
        l10n.certErrReasonModNotInstalled,
        l10n.certErrHintModNotInstalled,
      ),
    'module_bad_action' => (
        l10n.certErrReasonModBadAction,
        l10n.certErrHintModBadAction,
      ),
    'hot_invalid_hash' => (
        l10n.certErrReasonHotInvalidHash,
        l10n.certErrHintHotInvalidHash,
      ),
    'hot_src_missing' => (
        l10n.certErrReasonHotSrcMissing,
        l10n.certErrHintHotSrcMissing,
      ),
    'hot_invalid_pem' => (
        l10n.certErrReasonHotInvalidPem,
        l10n.certErrHintHotInvalidPem,
      ),
    'hot_write_failed' => (
        l10n.certErrReasonHotWriteFailed,
        l10n.certErrHintHotWriteFailed,
      ),
    'hot_slot_exhausted' => (
        l10n.certErrReasonHotSlotExhausted,
        l10n.certErrHintHotSlotExhausted,
      ),
    'hot_lock_busy' => (
        l10n.certErrReasonHotLockBusy,
        l10n.certErrHintHotLockBusy,
      ),
    'hot_mount_failed' => (
        l10n.certErrReasonHotMountFailed,
        l10n.certErrHintHotMountFailed,
      ),
    'hot_script_error' => (
        l10n.certErrReasonHotScriptError,
        l10n.certErrHintHotScriptError,
      ),
    _ => fallbackOpType == 'flash'
        ? (l10n.certErrReasonModFlashFailed, l10n.certErrHintModFlashFailed)
        : (l10n.certErrReasonHotFailed, l10n.certErrHintHotFailed),
  };

  final detailLines = <String>[];
  if (exitCode != null && exitCode != 0 && !manualFallback) {
    detailLines.add(l10n.certErrExitCodeFmt(exitCode));
  }
  final bodyDetail = rawDetail.isNotEmpty ? rawDetail : rawError;
  if (bodyDetail.isNotEmpty) {
    detailLines.add(bodyDetail);
  }

  return CertErrorInfo(
    code: code,
    title: title,
    hint: hint,
    detail: detailLines.join('\n'),
    isManualFallback: manualFallback,
    canExportModule: res['canExportModule'] == true,
  );
}
