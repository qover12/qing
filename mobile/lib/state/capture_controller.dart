import 'dart:async';
import 'dart:collection';
import 'dart:convert';
import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';
import '../core/desktop_grouping.dart';
import '../core/kernel_api.dart';
import '../core/kernel_api_ext.dart';
import '../core/native_bridge.dart';
import 'locale_controller.dart';

enum CollabPreflightState {
  unconfigured,
  checking,
  ready,
  desktopStopped,
  unreachable,
}

class CaptureController extends ChangeNotifier {
  final KernelApi api = KernelApi();
  final KernelApi desktopApi = KernelApi(collabMode: true);
  final DesktopEndpointStore endpointStore = DesktopEndpointStore();
  final Map<String, bool> endpointProbeStates = {};

  List<GroupedDesktopTarget> get groupedDesktops => endpointStore.groupDesktops(
        prefs.desktops,
        activeDesktopId: prefs.activeDesktopId,
        probeResults: endpointProbeStates,
      );

  GroupedDesktopTarget? get activeGroupedDesktop {
    final list = groupedDesktops;
    if (list.isEmpty) return null;
    for (final g in list) {
      if (g.isGroupActive) return g;
    }
    return list.first;
  }

  CaptureStatus status = const CaptureStatus();
  CapturePrefs prefs = const CapturePrefs();
  bool initializing = true;
  bool pausedUi = false;
  bool overlayGranted = false;
  bool overlayRunning = false;
  bool batteryOptIgnored = true;
  bool batteryBackgroundRestricted = false;
  bool batteryOptDismissed = false;
  bool notificationGranted = true;
  bool captureBusy = false;
  Timer? _captureBusyGuard;
  Timer? _resumeRecheckTimer;
  String? initError;
  String? flowsError;

  /// 是否应视为后台保活已就绪：系统白名单已开启，或未受系统强制后台限制且用户已确认在 ROM 省电页放行。
  bool get batteryOptEffectivelyOk =>
      batteryOptIgnored || (!batteryBackgroundRestricted && batteryOptDismissed);

  bool get isCollabConnecting =>
      prefs.mode == 'collaborative' &&
      status.capturing &&
      status.collabState == 'connecting';

  // 未抓包态协同目标预检状态机（切换模式/目标、冷启动、回前台时自动快速探测）
  CollabPreflightState collabPreflightState = CollabPreflightState.unconfigured;
  String collabPreflightMessage = '';
  int? collabPreflightLatencyMs;
  bool collabWakingDesktop = false;
  int _preflightSeq = 0;
  String _preflightTargetKey = '';

  bool get isCollabPreflightBlockingStart =>
      prefs.mode == 'collaborative' &&
      !status.capturing &&
      collabPreflightState == CollabPreflightState.unreachable;

  String _currentPreflightTargetKey() {
    final active = prefs.activeDesktop;
    return '${prefs.activeDesktopId}|${active?.kind ?? 'qing'}|${prefs.collabAddr.trim()}|${prefs.effectiveCollabControlAddr.trim()}';
  }

  void _resetPreflightBeforeSwitch({required bool hasTarget}) {
    _preflightSeq++;
    collabPreflightMessage = '';
    collabPreflightLatencyMs = null;
    if (!hasTarget) {
      collabPreflightState = CollabPreflightState.unconfigured;
      _preflightTargetKey = '';
    } else {
      collabPreflightState = CollabPreflightState.checking;
      _preflightTargetKey = _currentPreflightTargetKey();
    }
  }

  void _applyEndpointProbeState(String probeKey, bool ok) {
    if (probeKey.isEmpty) return;
    endpointProbeStates[probeKey] = ok;
  }

  String _activeEndpointProbeKey() {
    final active = prefs.activeDesktop;
    final addr = prefs.collabAddr.trim().toLowerCase();
    if (active == null || addr.isEmpty) return '';
    return '${desktopGroupKey(active)}|$addr';
  }

  /// 由配对/编辑流程写入已探测的预检快照，避免切回抓包页重复探测或闪回旧状态。
  void setCollabPreflightSnapshot({
    required CollabPreflightState state,
    String message = '',
    int? latencyMs,
  }) {
    _preflightSeq++;
    _preflightTargetKey = _currentPreflightTargetKey();
    collabPreflightState = state;
    collabPreflightMessage = message;
    collabPreflightLatencyMs = latencyMs;
    _bumpStatus();
  }

  /// 未抓包时快速预检协同目标（Qing 桌面端 / 外部代理）。
  /// 采用单次短超时探测 + 序列号防竞态，确保切换后不拖沓、不闪回“就绪”。
  Future<void> runCollabPreflight({bool force = false}) async {
    if (_disposed || prefs.mode != 'collaborative' || status.capturing) {
      return;
    }
    final proxyAddr = prefs.collabAddr.trim();
    if (proxyAddr.isEmpty) {
      _preflightSeq++;
      collabPreflightState = CollabPreflightState.unconfigured;
      collabPreflightMessage = '';
      collabPreflightLatencyMs = null;
      _preflightTargetKey = '';
      _bumpStatus();
      return;
    }

    final targetKey = _currentPreflightTargetKey();
    if (!force &&
        collabPreflightState == CollabPreflightState.checking &&
        _preflightTargetKey == targetKey) {
      return;
    }

    final mySeq = ++_preflightSeq;
    final active = prefs.activeDesktop;
    final isQing = active?.isQingDesktop ?? true;
    final ctrlAddr = prefs.effectiveCollabControlAddr.trim();
    final probeKey = _activeEndpointProbeKey();

    collabPreflightState = CollabPreflightState.checking;
    collabPreflightMessage = '';
    collabPreflightLatencyMs = null;
    _preflightTargetKey = targetKey;
    _bumpStatus();

    final l10n = LocaleController.currentL10n;
    try {
      if (!isQing && active != null) {
        final res = await NativeBridge.probeExternalProxy(
          proxyType: active.normalizedProxyType,
          proxyAddr: active.proxyAddr,
          username: active.username,
          profileId: active.id,
          timeoutMs: 1800,
        ).timeout(const Duration(milliseconds: 2200));
        if (_disposed ||
            mySeq != _preflightSeq ||
            prefs.mode != 'collaborative' ||
            status.capturing) {
          return;
        }
        if (res['ok'] == true) {
          final latency = (res['latencyMs'] as num?)?.toInt();
          collabPreflightState = CollabPreflightState.ready;
          collabPreflightLatencyMs = (latency != null && latency >= 0) ? latency : null;
          collabPreflightMessage = '';
          _applyEndpointProbeState(probeKey, true);
        } else {
          final err = ((res['error'] as String?) ?? '').trim();
          collabPreflightState = CollabPreflightState.unreachable;
          collabPreflightMessage = err.isNotEmpty ? err : l10n.commonNoResponse;
          _applyEndpointProbeState(probeKey, false);
        }
      } else {
        final targetAddr = ctrlAddr.isNotEmpty ? ctrlAddr : proxyAddr;
        final res = await NativeBridge.pingDesktop(targetAddr)
            .timeout(const Duration(milliseconds: 2200));
        if (_disposed ||
            mySeq != _preflightSeq ||
            prefs.mode != 'collaborative' ||
            status.capturing) {
          return;
        }
        if (res['ok'] != true) {
          final err = ((res['error'] as String?) ?? '').trim();
          collabPreflightState = CollabPreflightState.unreachable;
          collabPreflightMessage = err.isNotEmpty ? err : l10n.commonNoResponse;
          _applyEndpointProbeState(probeKey, false);
        } else {
          final info = (res['info'] as Map?) ?? const {};
          final freshDid = ((info['desktopId'] as String?) ?? '').trim();
          final freshName = ((info['name'] as String?) ?? '').trim();
          final freshSha = ((info['caSha256'] as String?) ?? '')
              .trim()
              .replaceAll(':', '')
              .toUpperCase();
          final freshHash = ((info['caHashFile'] as String?) ?? '').trim();
          final freshProxy =
              ((info['proxyAddr'] as String?) ?? '').trim().isNotEmpty
                  ? (info['proxyAddr'] as String).trim()
                  : proxyAddr;
          final freshUiPort = (info['uiPort'] as num?)?.toInt() ?? 9001;
          final freshCtrl =
              ((info['controlAddr'] as String?) ?? '').trim().isNotEmpty
                  ? (info['controlAddr'] as String).trim()
                  : (ctrlAddr.isNotEmpty
                      ? ctrlAddr
                      : replaceAddressPort(freshProxy, freshUiPort));
          final metaChanged = active != null &&
              ((freshDid.isNotEmpty &&
                      freshDid.toLowerCase() !=
                          active.desktopId.trim().toLowerCase()) ||
                  (freshProxy.isNotEmpty && freshProxy != active.proxyAddr) ||
                  (freshName.isNotEmpty && freshName != active.defaultName) ||
                  (freshSha.isNotEmpty &&
                      freshSha !=
                          active.caSha256
                              .trim()
                              .replaceAll(':', '')
                              .toUpperCase()) ||
                  (freshHash.isNotEmpty && freshHash != active.caHashFile));
          if (metaChanged) {
            final prevGroupKey = desktopGroupKey(active);
            try {
              final upd = await NativeBridge.confirmDesktopEndpointUpdate(
                profileId: active.id,
                desktopId: freshDid,
                proxyAddr: freshProxy,
                controlAddr: freshCtrl,
                defaultName: freshName,
                caSha256: freshSha,
                caHashFile: freshHash,
                reconnect: false,
              );
              if (upd['ok'] == true) {
                if (upd['prefs'] is Map) {
                  prefs = CapturePrefs.fromMap(upd['prefs'] as Map);
                } else {
                  prefs = await NativeBridge.getPrefs();
                }
                final nextActive = prefs.activeDesktop;
                if (nextActive != null) {
                  await endpointStore.migrateGroupKey(
                    prevGroupKey,
                    desktopGroupKey(nextActive),
                  );
                }
                _syncDesktopApiFromPrefs();
                _preflightTargetKey = _currentPreflightTargetKey();
              }
            } catch (_) {}
          }
          if (_disposed ||
              mySeq != _preflightSeq ||
              prefs.mode != 'collaborative' ||
              status.capturing) {
            return;
          }
          final deskCapturing = info['capturing'] == true;
          collabPreflightState = deskCapturing
              ? CollabPreflightState.ready
              : CollabPreflightState.desktopStopped;
          collabPreflightMessage = '';
          _applyEndpointProbeState(_activeEndpointProbeKey(), true);
        }
      }
    } on TimeoutException {
      if (_disposed ||
          mySeq != _preflightSeq ||
          prefs.mode != 'collaborative' ||
          status.capturing) {
        return;
      }
      collabPreflightState = CollabPreflightState.unreachable;
      collabPreflightMessage = l10n.captureListCollabPreflightTimeout;
      _applyEndpointProbeState(probeKey, false);
    } catch (e) {
      if (_disposed ||
          mySeq != _preflightSeq ||
          prefs.mode != 'collaborative' ||
          status.capturing) {
        return;
      }
      collabPreflightState = CollabPreflightState.unreachable;
      collabPreflightMessage = '$e';
      _applyEndpointProbeState(probeKey, false);
    }
    _bumpStatus();
  }

  /// 未抓包态快捷唤起桌面端抓包，成功后直接标记预检就绪。
  Future<String?> wakeCollabDesktopFromIdle() async {
    if (collabWakingDesktop) return null;
    final active = prefs.activeDesktop;
    if (active != null && !active.isQingDesktop) return null;
    final ctrlAddr = prefs.effectiveCollabControlAddr.trim();
    if (ctrlAddr.isEmpty) {
      return LocaleController.currentL10n.controllerCollabNeedDesktop;
    }
    collabWakingDesktop = true;
    _bumpStatus();
    try {
      final res = await NativeBridge.requestDesktopStartCapture(
        controlAddr: ctrlAddr,
        token: prefs.collabToken.trim(),
        profileId: prefs.activeDesktopId,
        expectedDesktopId: active?.desktopId ?? '',
      );
      if (res['ok'] == true) {
        prefs = await NativeBridge.getPrefs();
        _syncDesktopApiFromPrefs();
        status = await NativeBridge.getStatus();
        collabPreflightState = CollabPreflightState.ready;
        collabPreflightMessage = '';
        _applyEndpointProbeState(_activeEndpointProbeKey(), true);
        return null;
      }
      final err = ((res['error'] as String?) ?? '').trim();
      collabPreflightState = CollabPreflightState.unreachable;
      collabPreflightMessage = err.isNotEmpty
          ? err
          : LocaleController.currentL10n.controllerCollabUnreachable;
      return collabPreflightMessage;
    } catch (e) {
      collabPreflightState = CollabPreflightState.unreachable;
      collabPreflightMessage = '$e';
      return LocaleController.currentL10n.controllerCollabReconnectFailed('$e');
    } finally {
      collabWakingDesktop = false;
      _bumpStatus();
    }
  }

  // 协同模式断流检测与一键重连状态（以原生 QingVpnService 后台守护状态为权威真源）
  String collabAlertKind = ''; // '' | reconnecting | desktop_stopped | unreachable | ip_changed
  String collabAlertMessage = '';
  bool collabReconnecting = false;
  bool _collabChecking = false;
  Timer? _collabHealthTimer;

  bool get hasCollabAlert =>
      prefs.mode == 'collaborative' &&
      status.capturing &&
      collabAlertKind.isNotEmpty;

  bool get hasCollabCandidate =>
      prefs.mode == 'collaborative' &&
      status.hasCollabCandidate &&
      status.collabCandidateProfileId == prefs.activeDesktopId;

  // 细粒度 Notifier，避免高并发抓包流触发顶层 MaterialApp 与非相关 Tab 重建
  final ValueNotifier<int> pendingBpNotifier = ValueNotifier<int>(0);
  final ValueNotifier<int> flowsVersion = ValueNotifier<int>(0);
  final ValueNotifier<int> statusVersion = ValueNotifier<int>(0);
  final ValueNotifier<int> iconsVersion = ValueNotifier<int>(0);

  int get pendingBreakpointCount => pendingBpNotifier.value;
  set pendingBreakpointCount(int v) => pendingBpNotifier.value = v;

  /// 是否处于协同模式且目标为 Qing 桌面端（用于按需同步桌面端规则到本机）。
  bool get isCollabRulesActive =>
      prefs.mode == 'collaborative' &&
      (prefs.activeDesktop?.isQingDesktop ?? true) &&
      prefs.effectiveCollabControlAddr.isNotEmpty;

  /// 工具页与 4 大规则子页始终指向手机本机嵌入式内核（协同模式下已置灰禁用，只走桌面端设置）。
  KernelApi get rulesApi => api;

  // 通知栏/悬浮窗点击触发的外部深链路由回调
  void Function(String route)? onExternalRoute;

  final List<FlowItem> _flows = [];
  final Map<String, int> _flowIndex = {};
  final Map<String, String> appLabels = {};
  static const int _maxIconCacheSize = 150;
  final LinkedHashMap<String, Uint8List?> _appIcons = LinkedHashMap<String, Uint8List?>();
  final Set<String> _iconPending = {};
  List<InstalledApp>? _cachedUserApps;
  Future<List<InstalledApp>>? _userAppsFuture;

  // SSE 批量合批缓冲（最多 100ms 刷一次 UI，彻底消除高并发流量导致的卡顿）
  static const int _maxPausedBuffer = 2000;
  final List<FlowItem> _incomingBatch = [];
  final List<FlowItem> _pausedBuffer = [];
  bool _pausedOverflow = false;
  int _clearedSeq = 0;
  Timer? _batchFlushTimer;
  Timer? _iconFlushTimer;
  Timer? _searchDebounce;
  Timer? _overlayRefreshTimer;
  bool _disposed = false;
  int _searchSeq = 0;
  int _toggleOpSeq = 0;
  bool _toggleInFlight = false;
  final Set<String> _queriedAppMetaPkgs = <String>{};

  int get pausedBufferCount => _pausedBuffer.length;
  bool get pausedOverflow => _pausedOverflow;

  // 缓存筛选结果，避免每次 build 全量扫描 3000 条流量
  List<FlowItem>? _cachedFiltered;
  List<String>? _cachedPackages;

  // 列表筛选条件与服务端全文搜索
  String searchQuery = '';
  String quickFilter = 'all'; // all | https | http | ws | sse | json | 2xx | 3xx | err | intercepted | highlighted
  String appFilterPkg = ''; // 空表示不按单应用过滤
  String methodFilter = ''; // 空表示全部方法

  // 服务端全文搜索状态（支持按头/体/正则/大小写/取反搜索内核全量会话）
  String searchField = 'all'; // all | url | reqHeader | reqBody | respHeader | respBody | remark
  String searchOp = 'contains'; // contains | regex | wildcard
  bool searchCaseSensitive = false;
  bool searchNegate = false;
  bool serverSearchActive = false;
  bool serverSearchBusy = false;
  bool serverSearchTruncated = false;
  String? serverSearchError;
  Set<String>? _serverSearchHitIds;

  // 本地桌面端对齐偏好
  static const _keyAutoMarkRead = 'qing.auto_mark_read';
  static const _keyAutoSaveHistory = 'qing.auto_save_history';
  bool autoMarkReadOnView = true;
  bool autoSaveHistory = true;

  // 单次抓包周期自动保存状态（每次开始→停止抓包对应一个批次）
  bool _wasCapturing = false;
  String _histCycleId = '';
  int _histCycleStartedAt = 0;
  final Set<String> _histSavedIds = <String>{};
  final Map<String, String> _histSavedWS = <String, String>{};
  bool _histSaving = false;
  String? _histPendingEndReason;
  Timer? _histAutoTimer;

  // 组合筛选 / 排序 / Filter 表达式 / 域名树 / 已保存筛选 / Diff 基准
  bool filterExprMode = false;
  final Set<String> filterProtocols = <String>{};
  final Set<String> filterContentTypes = <String>{};
  final Set<String> filterStatusGroups = <String>{};
  String sortMode = 'time_desc'; // time_desc|time_asc|duration_desc|size_desc|status_desc
  bool groupByDomain = false;
  List<SavedFilterPreset> savedFilters = const [];
  String diffAnchorId = '';
  FlowItem? diffAnchorFlow;

  bool get hasComboFilters =>
      filterProtocols.isNotEmpty ||
      filterContentTypes.isNotEmpty ||
      filterStatusGroups.isNotEmpty ||
      sortMode != 'time_desc';

  int get activeComboFilterCount =>
      filterProtocols.length +
      filterContentTypes.length +
      filterStatusGroups.length +
      (sortMode != 'time_desc' ? 1 : 0);

  bool get hasAdvancedSearchOptions =>
      searchField != 'all' ||
      searchOp != 'contains' ||
      searchCaseSensitive ||
      searchNegate;

  StreamSubscription<CaptureStatus>? _statusSub;
  StreamSubscription<FlowItem>? _flowSub;
  Timer? _statsTimer;

  List<FlowItem> get allFlows => _flows;

  void _invalidateFlowCaches() {
    _cachedFiltered = null;
    _cachedPackages = null;
  }

  void _bumpFlows() {
    if (_disposed) return;
    _invalidateFlowCaches();
    flowsVersion.value++;
  }

  void _bumpStatus() {
    if (_disposed) return;
    statusVersion.value++;
    notifyListeners();
  }

  void _syncDesktopApiFromPrefs() {
    // 切换至外部代理或清空目标时同步清空 desktopApi 地址，防止残留上一台桌面端地址。
    desktopApi.updateAddr(prefs.effectiveCollabControlAddr, token: '');
  }

  List<FlowItem> get filteredFlows {
    final cached = _cachedFiltered;
    if (cached != null) return cached;
    final q = searchQuery.trim().toLowerCase();
    final hitSet = serverSearchActive ? _serverSearchHitIds : null;
    final res = _flows.where((f) {
      if (appFilterPkg.isNotEmpty && f.appPackage != appFilterPkg) {
        return false;
      }
      if (methodFilter.isNotEmpty &&
          f.method.toUpperCase() != methodFilter.toUpperCase()) {
        return false;
      }
      switch (quickFilter) {
        case 'https':
          if (!f.isHttps) return false;
        case 'http':
          if (f.scheme.toLowerCase() != 'http' || f.isWebSocket) return false;
        case 'ws':
          if (!f.isWebSocket) return false;
        case 'sse':
          if (!f.isSSE) return false;
        case 'json':
          if (!f.respContentType.toLowerCase().contains('json')) return false;
        case '2xx':
          if (f.statusCode < 200 || f.statusCode >= 300) return false;
        case '3xx':
          if (f.statusCode < 300 || f.statusCode >= 400) return false;
        case 'err':
          if (f.error.isEmpty && f.statusCode < 400) return false;
        case 'intercepted':
          if (!f.hasInterceptors) return false;
        case 'highlighted':
          if (f.highlight.isEmpty && f.remark.isEmpty) return false;
      }
      if (hitSet != null) {
        if (!hitSet.contains(f.id)) return false;
      } else if (q.isNotEmpty) {
        if (filterExprMode) {
          if (!_matchFilterExpr(f, q)) return false;
        } else {
          final label = appLabels[f.appPackage]?.toLowerCase() ?? '';
          final hit = f.url.toLowerCase().contains(q) ||
              f.host.toLowerCase().contains(q) ||
              f.method.toLowerCase().contains(q) ||
              f.appPackage.toLowerCase().contains(q) ||
              f.remark.toLowerCase().contains(q) ||
              label.contains(q) ||
              f.statusCode.toString().contains(q);
          if (!hit) return false;
        }
      }
      if (filterProtocols.isNotEmpty) {
        final okProto = filterProtocols.any((p) => switch (p) {
              'https' => f.isHttps && !f.isWebSocket,
              'http' => !f.isHttps && !f.isWebSocket && f.scheme.toLowerCase() == 'http',
              'ws' => f.isWebSocket,
              'sse' => f.isSSE,
              'dns' => f.scheme.toLowerCase() == 'dns' || f.path.toLowerCase().contains('/dns-query'),
              'tcp' => f.scheme.toLowerCase() == 'tcp',
              _ => false,
            });
        if (!okProto) return false;
      }
      if (filterContentTypes.isNotEmpty) {
        final ct = '${f.respContentType} ${f.reqContentType}'.toLowerCase();
        final okCt = filterContentTypes.any((t) => switch (t) {
              'json' => ct.contains('json'),
              'html' => ct.contains('html'),
              'js' => ct.contains('javascript'),
              'css' => ct.contains('css'),
              'image' => ct.contains('image/'),
              'form' => ct.contains('x-www-form-urlencoded') || ct.contains('multipart/'),
              'xml' => ct.contains('xml'),
              'binary' => ct.contains('octet-stream') || ct.contains('protobuf') || ct.contains('grpc'),
              _ => false,
            });
        if (!okCt) return false;
      }
      if (filterStatusGroups.isNotEmpty) {
        final s = f.statusCode;
        final okSt = filterStatusGroups.any((g) => switch (g) {
              '1xx' => s >= 100 && s < 200,
              '2xx' => s >= 200 && s < 300,
              '3xx' => s >= 300 && s < 400,
              '4xx' => s >= 400 && s < 500,
              '5xx' => s >= 500 && s < 600,
              'err' => f.error.isNotEmpty || s >= 400,
              _ => false,
            });
        if (!okSt) return false;
      }
      return true;
    }).toList();
    if (sortMode != 'time_desc') {
      res.sort((a, b) => switch (sortMode) {
            'time_asc' => (a.time?.millisecondsSinceEpoch ?? 0)
                .compareTo(b.time?.millisecondsSinceEpoch ?? 0),
            'duration_desc' => b.durationMs.compareTo(a.durationMs),
            'size_desc' => b.respSize.compareTo(a.respSize),
            'status_desc' => b.statusCode.compareTo(a.statusCode),
            _ => 0,
          });
    }
    _cachedFiltered = res;
    return res;
  }

  bool _matchFilterExpr(FlowItem f, String expr) {
    final tokens = expr.split(RegExp(r'\s+')).where((t) => t.isNotEmpty);
    final label = appLabels[f.appPackage]?.toLowerCase() ?? '';
    for (final raw in tokens) {
      final neg = raw.startsWith('-') && raw.length > 1;
      final tok = neg ? raw.substring(1) : raw;
      bool matched;
      final colon = tok.indexOf(':');
      if (colon > 0) {
        final k = tok.substring(0, colon);
        final v = tok.substring(colon + 1);
        matched = switch (k) {
          'host' || 'domain' => f.host.toLowerCase().contains(v),
          'method' || 'm' => f.method.toLowerCase() == v,
          'path' => f.path.toLowerCase().contains(v),
          'url' => f.url.toLowerCase().contains(v),
          'type' || 'ct' => f.respContentType.toLowerCase().contains(v) ||
              f.reqContentType.toLowerCase().contains(v),
          'app' => f.appPackage.toLowerCase().contains(v) || label.contains(v),
          'remark' => f.remark.toLowerCase().contains(v),
          'status' || 'code' => _matchStatusExpr(f.statusCode, v),
          _ => f.url.toLowerCase().contains(tok),
        };
      } else {
        matched = f.url.toLowerCase().contains(tok) ||
            f.host.toLowerCase().contains(tok) ||
            f.method.toLowerCase().contains(tok) ||
            f.remark.toLowerCase().contains(tok) ||
            f.statusCode.toString().contains(tok);
      }
      if (neg ? matched : !matched) return false;
    }
    return true;
  }

  bool _matchStatusExpr(int code, String expr) {
    if (expr.endsWith('xx') && expr.length == 3) {
      final d = int.tryParse(expr[0]);
      if (d != null) return code >= d * 100 && code < (d + 1) * 100;
    }
    if (expr.startsWith('>=')) {
      final n = int.tryParse(expr.substring(2));
      return n != null && code >= n;
    }
    if (expr.startsWith('<=')) {
      final n = int.tryParse(expr.substring(2));
      return n != null && code <= n;
    }
    if (expr.startsWith('!=')) {
      final n = int.tryParse(expr.substring(2));
      return n != null && code != n;
    }
    if (expr.startsWith('>')) {
      final n = int.tryParse(expr.substring(1));
      return n != null && code > n;
    }
    if (expr.startsWith('<')) {
      final n = int.tryParse(expr.substring(1));
      return n != null && code < n;
    }
    return code.toString() == expr;
  }

  List<String> get capturedPackages {
    final cached = _cachedPackages;
    if (cached != null) return cached;
    final set = <String>{};
    for (final f in _flows) {
      if (f.appPackage.isNotEmpty) set.add(f.appPackage);
    }
    final list = set.toList()..sort();
    _cachedPackages = list;
    return list;
  }

  Future<void> init() async {
    initError = null;
    try {
      final sp = await SharedPreferences.getInstance();
      autoMarkReadOnView = sp.getBool(_keyAutoMarkRead) ?? true;
      autoSaveHistory = sp.getBool(_keyAutoSaveHistory) ?? true;
    } catch (_) {}
    await endpointStore.ensureLoaded();
    try {
      prefs = await NativeBridge.getPrefs();
      _syncDesktopApiFromPrefs();
      status = await NativeBridge.ensureCoreStarted();
      _syncPermissionFlagsFromStatus(status);
      api.updateAddr(status.apiAddr);
      if (status.coreRunning && status.apiAddr.isNotEmpty) {
        LocaleController.syncLocalKernelLocale(status.apiAddr);
      }
      if (!status.coreRunning && status.apiAddr.isEmpty) {
        initError = LocaleController.currentL10n.controllerKernelNotReadyRetry;
      }
      await refreshOverlayStatus();
      await refreshBatteryOptimizationStatus();
      await refreshNotificationStatus();
    } catch (e) {
      initError = LocaleController.currentL10n.controllerKernelInitFailed('$e');
    }

    initializing = false;
    if (prefs.mode == 'collaborative' && !status.capturing) {
      _resetPreflightBeforeSwitch(hasTarget: prefs.collabAddr.trim().isNotEmpty);
      unawaited(runCollabPreflight(force: true));
    }
    _bumpStatus();

    _statusSub = NativeBridge.statusStream().listen((st) {
      final wasCoreRunning = status.coreRunning;
      final addrChanged = st.apiAddr.isNotEmpty && st.apiAddr != status.apiAddr;
      final collabEndpointChanged =
          (st.collabAddr.isNotEmpty && st.collabAddr != prefs.collabAddr) ||
              (st.collabApiAddr.isNotEmpty &&
                  st.collabApiAddr != prefs.collabApiAddr);
      status = st;
      overlayRunning = st.overlayRunning;
      _syncPermissionFlagsFromStatus(st);
      if (!_toggleInFlight) {
        _clearCaptureBusy();
      }
      _applyNativeCollabState(st);
      if (st.pendingBreakpoints >= 0 &&
          st.pendingBreakpoints != pendingBpNotifier.value) {
        pendingBpNotifier.value = st.pendingBreakpoints;
      }
      if (addrChanged) {
        api.updateAddr(st.apiAddr);
      }
      if (st.coreRunning &&
          st.apiAddr.isNotEmpty &&
          (!wasCoreRunning || addrChanged)) {
        LocaleController.syncLocalKernelLocale(st.apiAddr);
      }
      if (collabEndpointChanged) {
        // 原生自动寻回更新了桌面端 IP/端口时，立即同步 Flutter 侧 prefs 与规则 API 地址。
        unawaited(_refreshPrefsFromNative());
      }
      if (st.openRoute.isNotEmpty) {
        onExternalRoute?.call(st.openRoute);
      }
      _bumpStatus();
      _syncHistoryAutoSaveLifecycle();
    });

    await refreshFlows();
    await refreshAppMeta();
    await refreshPendingBreakpoints();
    _startFlowStream();
    _syncHistoryAutoSaveLifecycle();

    final route = await NativeBridge.consumePendingRoute();
    if (route.isNotEmpty) {
      onExternalRoute?.call(route);
    }

    // 轻量定时刷新连接统计 & 挂起断点数（仅单体模式下轮询；协同模式隐藏连接统计且断点交由桌面端，零后台轮询省电）
    _statsTimer = Timer.periodic(const Duration(seconds: 2), (_) async {
      if (prefs.mode == 'collaborative') {
        if (pendingBpNotifier.value != 0) {
          pendingBpNotifier.value = 0;
        }
        return;
      }
      try {
        var statusDirty = false;
        final next = await NativeBridge.getStatus();
        final permChanged = _syncPermissionFlagsFromStatus(next);
        if (next.activeConns != status.activeConns ||
            next.totalConns != status.totalConns ||
            next.capturing != status.capturing ||
            next.coreRunning != status.coreRunning ||
            next.tunRunning != status.tunRunning ||
            next.underlyingNetwork != status.underlyingNetwork ||
            next.overlayRunning != status.overlayRunning ||
            permChanged) {
          status = next;
          overlayRunning = next.overlayRunning;
          statusDirty = true;
        }
        final pending = await api.fetchPendingBreakpoints();
        if (pending.length != pendingBpNotifier.value) {
          pendingBpNotifier.value = pending.length;
        }
        if (statusDirty) {
          _bumpStatus();
          _syncHistoryAutoSaveLifecycle();
        }
      } catch (_) {}
    });

    // 协同模式前台每 5 秒同步一次原生守护状态快照（真实探活与断线自动寻回由原生 QingVpnService 后台执行，不因切后台暂停）
    _collabHealthTimer = Timer.periodic(
      const Duration(seconds: 5),
      (_) => _syncNativeCollabSnapshot(),
    );
  }

  bool _syncPermissionFlagsFromStatus(CaptureStatus st) {
    final changed = batteryOptIgnored != st.batteryOptIgnored ||
        batteryBackgroundRestricted != st.batteryBackgroundRestricted ||
        batteryOptDismissed != st.batteryOptDismissed ||
        notificationGranted != st.notificationGranted;
    batteryOptIgnored = st.batteryOptIgnored;
    batteryBackgroundRestricted = st.batteryBackgroundRestricted;
    batteryOptDismissed = st.batteryOptDismissed;
    notificationGranted = st.notificationGranted;
    return changed;
  }

  void _clearCaptureBusy() {
    _captureBusyGuard?.cancel();
    _captureBusyGuard = null;
    captureBusy = false;
  }

  void _armCaptureBusyGuard() {
    _captureBusyGuard?.cancel();
    _captureBusyGuard = Timer(const Duration(seconds: 6), () async {
      if (!captureBusy) return;
      captureBusy = false;
      try {
        final st = await NativeBridge.getStatus();
        status = st;
        overlayRunning = st.overlayRunning;
        _syncPermissionFlagsFromStatus(st);
        _applyNativeCollabState(st);
      } catch (_) {}
      _bumpStatus();
    });
  }

  Future<void> _refreshPrefsFromNative() async {
    try {
      prefs = await NativeBridge.getPrefs();
      _syncDesktopApiFromPrefs();
      _bumpStatus();
    } catch (_) {}
  }

  void _applyNativeCollabState(CaptureStatus st) {
    if (!st.capturing || prefs.mode != 'collaborative') {
      collabAlertKind = '';
      collabAlertMessage = '';
      return;
    }
    switch (st.collabState) {
      case 'reconnecting':
      case 'desktop_stopped':
      case 'unreachable':
      case 'ip_changed':
        collabAlertKind = st.collabState;
        collabAlertMessage = st.collabMessage;
      case 'connected':
      case 'connecting':
      case '':
        collabAlertKind = '';
        collabAlertMessage = '';
      default:
        break;
    }
  }

  void _clearCollabAlert({bool dismissNotif = false, bool notify = true}) {
    final changed = collabAlertKind.isNotEmpty || collabAlertMessage.isNotEmpty;
    collabAlertKind = '';
    collabAlertMessage = '';
    if (dismissNotif) {
      NativeBridge.clearCollabAlertNotification();
    }
    if (changed && notify) {
      _bumpStatus();
    }
  }

  void _setCollabAlert(
    String kind,
    String title,
    String message, {
    bool needsRePair = false,
  }) {
    final changed = collabAlertKind != kind || collabAlertMessage != message;
    collabAlertKind = kind;
    collabAlertMessage = message;
    NativeBridge.showCollabAlertNotification(
      title: title,
      message: message,
      needsRePair: needsRePair,
    );
    if (changed) {
      _bumpStatus();
    }
  }

  Future<void> _syncNativeCollabSnapshot({bool force = false}) async {
    if (_collabChecking ||
        captureBusy ||
        collabReconnecting ||
        (!force && (prefs.mode != 'collaborative' || !status.capturing))) {
      return;
    }
    _collabChecking = true;
    try {
      final st = await NativeBridge.getStatus();
      final endpointChanged =
          (st.collabAddr.isNotEmpty && st.collabAddr != prefs.collabAddr) ||
              (st.collabApiAddr.isNotEmpty &&
                  st.collabApiAddr != prefs.collabApiAddr);
      final permChanged = _syncPermissionFlagsFromStatus(st);
      final changed = st.capturing != status.capturing ||
          st.coreRunning != status.coreRunning ||
          st.tunRunning != status.tunRunning ||
          st.collabState != status.collabState ||
          st.collabMessage != status.collabMessage ||
          st.underlyingNetwork != status.underlyingNetwork ||
          st.collabConsecFailures != status.collabConsecFailures ||
          st.collabLastError != status.collabLastError ||
          st.collabAddr != status.collabAddr ||
          st.collabCandidateProfileId != status.collabCandidateProfileId ||
          st.collabCandidateNewProxyAddr != status.collabCandidateNewProxyAddr ||
          st.overlayRunning != status.overlayRunning ||
          permChanged;
      status = st;
      overlayRunning = st.overlayRunning;
      _applyNativeCollabState(st);
      if (endpointChanged) {
        prefs = await NativeBridge.getPrefs();
        _syncDesktopApiFromPrefs();
      }
      if (changed || endpointChanged) {
        _bumpStatus();
      }
    } catch (_) {
    } finally {
      _collabChecking = false;
    }
  }

  /// 一键重连并远程唤起桌面端抓包（自动同步桌面端最新代理端口并热重载 TUN 目标）。
  Future<String?> reconnectCollabDesktop() async {
    if (collabReconnecting) return null;
    if (prefs.activeDesktop != null && !prefs.activeDesktop!.isQingDesktop) {
      _clearCollabAlert(dismissNotif: true, notify: true);
      return null;
    }
    final ctrlAddr = prefs.effectiveCollabControlAddr;
    if (ctrlAddr.isEmpty) {
      return LocaleController.currentL10n.controllerCollabNeedDesktop;
    }
    final token = prefs.collabToken.trim();

    collabReconnecting = true;
    _bumpStatus();
    try {
      final res = await NativeBridge.requestDesktopStartCapture(
        controlAddr: ctrlAddr,
        token: token,
        profileId: prefs.activeDesktopId,
        expectedDesktopId: prefs.activeDesktop?.desktopId ?? '',
      );
      if (res['ok'] == true) {
        prefs = await NativeBridge.getPrefs();
        _syncDesktopApiFromPrefs();
        status = await NativeBridge.getStatus();
        _clearCollabAlert(dismissNotif: true, notify: false);
        return null;
      }
      status = await NativeBridge.getStatus();
      _applyNativeCollabState(status);
      final err = (res['error'] as String?)?.trim().isNotEmpty == true
          ? (res['error'] as String).trim()
          : LocaleController.currentL10n.controllerCollabUnreachable;
      if (!status.hasCollabCandidate) {
        _setCollabAlert(
          'unreachable',
          LocaleController.currentL10n.controllerCollabReconnectTitle,
          err,
        );
      }
      return err;
    } catch (e) {
      final err = LocaleController.currentL10n.controllerCollabReconnectFailed('$e');
      _setCollabAlert('unreachable', LocaleController.currentL10n.controllerCollabReconnectTitle, err);
      return err;
    } finally {
      collabReconnecting = false;
      _bumpStatus();
    }
  }

  /// 用户在异常卡片手动确认后，按 targetId + desktopId 原位更新新 IP（保留自定义名）并重连。
  Future<String?> confirmCollabEndpointUpdate() async {
    if (collabReconnecting) return null;
    final profileId = status.collabCandidateProfileId;
    final newProxy = status.collabCandidateNewProxyAddr;
    final newCtrl = status.collabCandidateNewControlAddr;
    if (profileId.isEmpty || newProxy.isEmpty) {
      return LocaleController.currentL10n.controllerCollabUnreachable;
    }
    collabReconnecting = true;
    _bumpStatus();
    try {
      final res = await NativeBridge.confirmDesktopEndpointUpdate(
        profileId: profileId,
        desktopId: status.collabCandidateDesktopId,
        proxyAddr: newProxy,
        controlAddr: newCtrl,
        defaultName: status.collabCandidateName,
        caSha256: status.collabCandidateCaSha256,
        caHashFile: status.collabCandidateCaHashFile,
        reconnect: true,
      );
      if (res['ok'] == true) {
        if (res['prefs'] is Map) {
          prefs = CapturePrefs.fromMap(res['prefs'] as Map);
        } else {
          prefs = await NativeBridge.getPrefs();
        }
        _syncDesktopApiFromPrefs();
        status = await NativeBridge.getStatus();
        _clearCollabAlert(dismissNotif: true, notify: false);
        return null;
      }
      return (res['error'] as String?)?.trim().isNotEmpty == true
          ? (res['error'] as String).trim()
          : LocaleController.currentL10n.controllerCollabUnreachable;
    } catch (e) {
      return LocaleController.currentL10n.controllerCollabReconnectFailed('$e');
    } finally {
      collabReconnecting = false;
      _bumpStatus();
    }
  }

  /// 解析 `"f-<N>"` 形式的会话序号；非标准 ID 返回 0。
  static int parseFlowSeq(String id) {
    if (!id.startsWith('f-')) return 0;
    return int.tryParse(id.substring(2)) ?? 0;
  }

  bool _isClearedFlow(FlowItem f) {
    if (_clearedSeq <= 0) return false;
    final seq = parseFlowSeq(f.id);
    return seq > 0 && seq <= _clearedSeq;
  }

  void _startFlowStream() {
    _flowSub?.cancel();
    _flowSub = api.watchFlows(onReconnected: () {
      if (pausedUi) {
        _pausedOverflow = true;
      } else {
        syncFlowsSnapshot();
      }
    }).listen((f) {
      if (_isClearedFlow(f)) return;
      if (pausedUi) {
        if (_pausedBuffer.length < _maxPausedBuffer) {
          _pausedBuffer.add(f);
        } else {
          _pausedOverflow = true;
        }
        return;
      }
      _incomingBatch.add(f);
      _batchFlushTimer ??= Timer(
        const Duration(milliseconds: 100),
        _flushIncomingFlows,
      );
    });
  }

  void _flushIncomingFlows() {
    _batchFlushTimer = null;
    if (_incomingBatch.isEmpty) return;
    final batch = List<FlowItem>.from(_incomingBatch);
    _incomingBatch.clear();
    applyIncomingBatch(batch);
  }

  /// 将一批事件按 ID 去重合并后应用到列表（避免同批出现 start+finish 或插入偏移导致同 ID 重复行）。
  @visibleForTesting
  void applyIncomingBatch(List<FlowItem> batch) {
    if (batch.isEmpty) return;
    // 1) 同批内按 id 归并：保留每个 id 的最新事件，且按首次出现顺序保持时间序
    final mergedById = <String, FlowItem>{};
    final order = <String>[];
    for (final f in batch) {
      if (f.id.isEmpty || _isClearedFlow(f)) continue;
      if (!mergedById.containsKey(f.id)) {
        order.add(f.id);
      }
      mergedById[f.id] = f;
    }
    if (order.isEmpty) return;

    var needMeta = false;
    final toInsert = <FlowItem>[];
    for (final id in order) {
      final f = mergedById[id]!;
      if (f.appPackage.isNotEmpty &&
          !appLabels.containsKey(f.appPackage) &&
          _queriedAppMetaPkgs.add(f.appPackage)) {
        needMeta = true;
      }
      final idx = _flowIndex[id];
      if (idx != null && idx < _flows.length && _flows[idx].id == id) {
        _flows[idx] = f;
      } else {
        toInsert.add(f);
      }
    }

    var needIndexRebuild = false;
    if (toInsert.isNotEmpty) {
      // toInsert 为从旧到新，列表头部为最新，因此倒序一次性头插
      _flows.insertAll(0, toInsert.reversed);
      needIndexRebuild = true;
    }
    if (_flows.length > 3000) {
      _flows.removeRange(3000, _flows.length);
      needIndexRebuild = true;
    }
    if (needIndexRebuild) {
      _rebuildIndex();
    }
    _bumpFlows();
    if (needMeta) {
      refreshAppMeta();
    }
  }

  void _rebuildIndex() {
    _flowIndex.clear();
    for (var i = 0; i < _flows.length; i++) {
      _flowIndex[_flows[i].id] = i;
    }
  }

  /// 拉取内核快照并与本地列表按 ID 合并校准（不粗暴丢弃本地更早历史行）。
  Future<void> syncFlowsSnapshot() async {
    try {
      final list = await api.fetchFlows(limit: 500);
      applyIncomingBatch(list);
      _flows.sort((a, b) {
        final sb = parseFlowSeq(b.id);
        final sa = parseFlowSeq(a.id);
        if (sb != sa) return sb.compareTo(sa);
        final tb = b.time?.millisecondsSinceEpoch ?? 0;
        final ta = a.time?.millisecondsSinceEpoch ?? 0;
        return tb.compareTo(ta);
      });
      _rebuildIndex();
      _bumpFlows();
    } catch (_) {}
  }

  /// 内核初始化或拉取流量失败后的手动重试入口。
  Future<void> retryInit() async {
    initError = null;
    flowsError = null;
    initializing = true;
    _bumpStatus();
    try {
      prefs = await NativeBridge.getPrefs();
      _syncDesktopApiFromPrefs();
      status = await NativeBridge.ensureCoreStarted();
      api.updateAddr(status.apiAddr);
      if (status.coreRunning && status.apiAddr.isNotEmpty) {
        LocaleController.syncLocalKernelLocale(status.apiAddr);
      }
      if (!status.coreRunning && status.apiAddr.isEmpty) {
        initError = LocaleController.currentL10n.controllerKernelNotReadyLater;
      }
      _syncPermissionFlagsFromStatus(status);
      await refreshOverlayStatus();
      await refreshBatteryOptimizationStatus();
      await refreshNotificationStatus();
    } catch (e) {
      initError = LocaleController.currentL10n.controllerKernelInitFailed('$e');
    } finally {
      initializing = false;
      _bumpStatus();
    }
    if (initError == null) {
      await refreshFlows();
      await refreshAppMeta();
      await refreshPendingBreakpoints();
      _startFlowStream();
    }
  }

  Future<void> refreshFlows() async {
    try {
      final list = await api.fetchFlows(limit: 500);
      flowsError = null;
      _batchFlushTimer?.cancel();
      _batchFlushTimer = null;
      _incomingBatch.clear();
      _flows
        ..clear()
        ..addAll(list.where((f) => !_isClearedFlow(f)).toList().reversed);
      _rebuildIndex();
      _bumpFlows();
    } catch (e) {
      flowsError = LocaleController.currentL10n.controllerRefreshFlowsFailed('$e');
      _bumpFlows();
    }
  }

  Future<void> refreshAppMeta() async {
    try {
      final meta = await api.fetchAppMeta();
      if (meta.isNotEmpty) {
        appLabels.addAll(meta);
        _bumpFlows();
      }
    } catch (_) {}
  }

  Future<void> refreshOverlayStatus() async {
    try {
      final m = await NativeBridge.getOverlayStatus();
      final nextGranted = m['granted'] == true;
      final nextRunning = m['running'] == true;
      if (nextGranted != overlayGranted || nextRunning != overlayRunning) {
        overlayGranted = nextGranted;
        overlayRunning = nextRunning;
        _bumpStatus();
      }
    } catch (_) {}
  }

  Future<void> refreshBatteryOptimizationStatus() async {
    try {
      final m = await NativeBridge.getBatteryOptimizationStatus();
      final nextIgnoring = m['ignoring'] != false;
      final nextRestricted = m['backgroundRestricted'] == true;
      final nextDismissed = m['dismissed'] == true;
      if (nextIgnoring != batteryOptIgnored ||
          nextRestricted != batteryBackgroundRestricted ||
          nextDismissed != batteryOptDismissed) {
        batteryOptIgnored = nextIgnoring;
        batteryBackgroundRestricted = nextRestricted;
        batteryOptDismissed = nextDismissed;
        _bumpStatus();
      }
    } catch (_) {}
  }

  Future<void> setBatteryOptDismissed(bool dismissed) async {
    try {
      final m = await NativeBridge.setBatteryOptDismissed(dismissed);
      batteryOptDismissed = m['dismissed'] == true;
      if (m.containsKey('ignoring')) {
        batteryOptIgnored = m['ignoring'] != false;
      }
      if (m.containsKey('backgroundRestricted')) {
        batteryBackgroundRestricted = m['backgroundRestricted'] == true;
      }
      _bumpStatus();
    } catch (_) {}
  }

  Future<void> refreshNotificationStatus() async {
    try {
      final m = await NativeBridge.getNotificationStatus();
      final next = m['granted'] != false;
      if (next != notificationGranted) {
        notificationGranted = next;
        _bumpStatus();
      }
    } catch (_) {}
  }

  Future<bool> openNotificationSettings() async {
    final res = await NativeBridge.openNotificationSettings();
    await refreshNotificationStatus();
    return res['ok'] == true;
  }

  Future<bool> requestIgnoreBatteryOptimizations() async {
    final res = await NativeBridge.requestIgnoreBatteryOptimizations();
    await refreshBatteryOptimizationStatus();
    return res['ok'] == true;
  }

  Future<void> syncOnResume() async {
    await refreshBatteryOptimizationStatus();
    await refreshNotificationStatus();
    await refreshOverlayStatus();
    await _syncNativeCollabSnapshot(force: true);
    if (prefs.mode == 'collaborative' && !status.capturing) {
      unawaited(runCollabPreflight(force: true));
    }
    // 部分定制 ROM 在系统权限/电池优化页返回后异步写盘存在百毫秒延迟，补做一次轻量复检。
    _resumeRecheckTimer?.cancel();
    _resumeRecheckTimer = Timer(const Duration(milliseconds: 450), () {
      unawaited(refreshBatteryOptimizationStatus());
      unawaited(refreshNotificationStatus());
      unawaited(refreshOverlayStatus());
    });
  }

  Future<Map<String, dynamic>> setOverlayEnabled(bool enabled) async {
    final res = await NativeBridge.setOverlayEnabled(enabled);
    if (res['ok'] == true) {
      // startService 异步落盘期间直接采用原生预期值，避免抢跑 refreshOverlayStatus 导致开关瞬间弹回。
      overlayGranted = res['granted'] == true || overlayGranted;
      overlayRunning = res['running'] == true;
      _bumpStatus();
      _overlayRefreshTimer?.cancel();
      _overlayRefreshTimer = Timer(const Duration(milliseconds: 350), () {
        if (!_disposed) unawaited(refreshOverlayStatus());
      });
    } else {
      await refreshOverlayStatus();
    }
    return res;
  }

  Future<void> refreshPendingBreakpoints() async {
    if (prefs.mode == 'collaborative') {
      if (pendingBpNotifier.value != 0) pendingBpNotifier.value = 0;
      return;
    }
    try {
      final list = await api.fetchPendingBreakpoints();
      pendingBpNotifier.value = list.length;
    } catch (_) {}
  }

  List<InstalledApp>? get cachedUserApps => _cachedUserApps;

  /// 加载已安装应用列表：用户应用常驻内存缓存，系统应用按需拉取不常驻。
  Future<List<InstalledApp>> loadInstalledApps({
    bool includeSystem = false,
    bool forceRefresh = false,
  }) async {
    if (includeSystem) {
      return NativeBridge.listInstalledApps(includeSystem: true);
    }
    if (!forceRefresh && _cachedUserApps != null) {
      return _cachedUserApps!;
    }
    final existing = _userAppsFuture;
    if (!forceRefresh && existing != null) return existing;
    final fut = NativeBridge.listInstalledApps(includeSystem: false).then((list) {
      _cachedUserApps = List.unmodifiable(list);
      for (final a in list) {
        if (a.label.isNotEmpty) appLabels.putIfAbsent(a.pkg, () => a.label);
      }
      return _cachedUserApps!;
    }).whenComplete(() {
      _userAppsFuture = null;
    });
    _userAppsFuture = fut;
    return fut;
  }

  Uint8List? peekIcon(String pkg) {
    if (pkg.isEmpty || !_appIcons.containsKey(pkg)) return null;
    final val = _appIcons.remove(pkg);
    _appIcons[pkg] = val;
    return val;
  }

  bool isIconCached(String pkg) => _appIcons.containsKey(pkg);

  void _putIcon(String pkg, Uint8List? bytes) {
    _appIcons.remove(pkg);
    _appIcons[pkg] = bytes;
    while (_appIcons.length > _maxIconCacheSize) {
      _appIcons.remove(_appIcons.keys.first);
    }
  }

  /// 批量预取指定包名图标，单批最多 24 个，就绪后仅触发一次局部刷新通知。
  Future<void> prefetchIcons(Iterable<String> pkgs) async {
    final batch = <String>[];
    final seen = <String>{};
    for (final raw in pkgs) {
      final pkg = raw.trim();
      if (pkg.isEmpty || !seen.add(pkg)) continue;
      if (_appIcons.containsKey(pkg) || _iconPending.contains(pkg)) continue;
      _iconPending.add(pkg);
      batch.add(pkg);
      if (batch.length >= 24) break;
    }
    if (batch.isEmpty) return;
    try {
      final map = await NativeBridge.getAppIconsBase64(batch, sizePx: 96);
      if (_disposed) return;
      var updated = false;
      for (final pkg in batch) {
        final b64 = map[pkg] ?? '';
        _putIcon(pkg, b64.isNotEmpty ? base64Decode(b64) : null);
        updated = true;
      }
      if (updated) {
        _iconFlushTimer?.cancel();
        _iconFlushTimer = null;
        iconsVersion.value++;
      }
    } catch (_) {
      // ignore batch error and let retry happen on next view
    } finally {
      for (final pkg in batch) {
        _iconPending.remove(pkg);
      }
    }
  }

  Uint8List? iconForPackage(String pkg) {
    if (pkg.isEmpty) return null;
    if (_appIcons.containsKey(pkg)) return peekIcon(pkg);
    if (_iconPending.add(pkg)) {
      NativeBridge.getAppIconBase64(pkg).then((b64) {
        if (_disposed) return;
        _putIcon(pkg, b64.isNotEmpty ? base64Decode(b64) : null);
        _iconPending.remove(pkg);
        // 合并 120ms 内的图标加载回调为一次刷新，避免逐个触发重绘
        _iconFlushTimer ??= Timer(const Duration(milliseconds: 120), () {
          _iconFlushTimer = null;
          if (!_disposed) iconsVersion.value++;
        });
      }).catchError((_) {
        _iconPending.remove(pkg);
      });
    }
    return null;
  }

  String labelForPackage(String pkg) {
    if (pkg.isEmpty) return LocaleController.currentL10n.controllerUnknownApp;
    return appLabels[pkg] ?? pkg;
  }

  /// 一键启停抓包：
  /// - 立即乐观更新 UI 过渡态，消除点击迟滞；
  /// - 协同模式下自动检测并通知桌面端开启抓包（支持桌面端停抓时直接配对后一键起抓）；
  /// - 实际 VPN/TUN 启停已完全异步化在后台线程执行。
  Future<String?> toggleCapture() async {
    if (captureBusy) return null;

    if (status.capturing) {
      final prevCapturing = status.capturing;
      final mySeq = ++_toggleOpSeq;
      _toggleInFlight = true;
      captureBusy = true;
      status = status.copyWith(capturing: false);
      _bumpStatus();
      try {
        await NativeBridge.stopCapture();
        _clearCollabAlert(dismissNotif: true, notify: false);
        _syncHistoryAutoSaveLifecycle();
        return null;
      } catch (e) {
        status = status.copyWith(capturing: prevCapturing);
        try {
          status = await NativeBridge.getStatus();
        } catch (_) {}
        return LocaleController.currentL10n.controllerStopFailed('$e');
      } finally {
        if (mySeq == _toggleOpSeq) {
          _toggleInFlight = false;
          captureBusy = false;
          _bumpStatus();
        }
      }
    }

    if (prefs.mode == 'collaborative' && prefs.collabAddr.trim().isEmpty) {
      return LocaleController.currentL10n.controllerCollabNeedTarget;
    }

    captureBusy = true;
    _bumpStatus();
    try {
      // 协同模式：先秒启 VPN，再并行后台唤起/寻回桌面端（不阻塞 VPN 启动；若异常由协同健康守护弹窗与通知提示）。
      final isQingTarget = prefs.activeDesktop?.isQingDesktop ?? true;
      final wakeupProfileId = prefs.activeDesktopId;
      final wakeupCtrlAddr = prefs.effectiveCollabControlAddr;
      final wakeupToken = prefs.collabToken.trim();
      final wakeupExpectedDid = prefs.activeDesktop?.desktopId ?? '';

      status = status.copyWith(capturing: true);
      _bumpStatus();

      final res = await NativeBridge.startCapture();
      if (res['ok'] != true) {
        status = status.copyWith(capturing: false);
        _clearCaptureBusy();
        _bumpStatus();
        return (res['error'] as String?) ?? LocaleController.currentL10n.controllerStartFailed;
      }
      _armCaptureBusyGuard();
      _syncHistoryAutoSaveLifecycle();

      if (prefs.mode == 'collaborative' && isQingTarget && wakeupCtrlAddr.isNotEmpty) {
        unawaited(_wakeupDesktopInBackground(
          controlAddr: wakeupCtrlAddr,
          token: wakeupToken,
          profileId: wakeupProfileId,
          expectedDesktopId: wakeupExpectedDid,
        ));
      }
      return null;
    } catch (e) {
      status = status.copyWith(capturing: false);
      _clearCaptureBusy();
      _bumpStatus();
      return LocaleController.currentL10n.controllerStartErr('$e');
    }
  }

  Future<void> _wakeupDesktopInBackground({
    required String controlAddr,
    required String token,
    required String profileId,
    required String expectedDesktopId,
  }) async {
    try {
      final startDesk = await NativeBridge.requestDesktopStartCapture(
        controlAddr: controlAddr,
        token: token,
        profileId: profileId,
        expectedDesktopId: expectedDesktopId,
      );
      if (prefs.activeDesktopId != profileId || !status.capturing) return;
      if (startDesk['ok'] == true) {
        prefs = await NativeBridge.getPrefs();
        _syncDesktopApiFromPrefs();
        _clearCollabAlert(dismissNotif: true, notify: false);
        status = await NativeBridge.getStatus();
        _bumpStatus();
      } else {
        await _syncNativeCollabSnapshot(force: true);
      }
    } catch (_) {}
  }

  Future<void> updatePrefs(Map<String, dynamic> patch) async {
    final prevMode = prefs.mode;
    final prevTarget = _currentPreflightTargetKey();
    prefs = await NativeBridge.savePrefs(patch);
    _syncDesktopApiFromPrefs();
    _clearCollabAlert(dismissNotif: true, notify: false);
    status = await NativeBridge.getStatus();
    final enteredCollab = prefs.mode == 'collaborative' && prevMode != 'collaborative';
    final targetChanged =
        prefs.mode == 'collaborative' && _currentPreflightTargetKey() != prevTarget;
    if ((enteredCollab || targetChanged) && !status.capturing) {
      _resetPreflightBeforeSwitch(hasTarget: prefs.collabAddr.trim().isNotEmpty);
      _bumpStatus();
      unawaited(runCollabPreflight(force: true));
      return;
    }
    _bumpStatus();
  }

  Future<DesktopProfile?> upsertDesktop({
    required String proxyAddr,
    String controlAddr = '',
    String token = '',
    required String defaultName,
    String? customName,
    String desktopId = '',
    String caSha256 = '',
    String caHashFile = '',
    String? id,
    bool setActive = true,
    bool switchMode = true,
    String kind = 'qing',
    String proxyType = 'http',
    String? username,
    String? password,
    bool clearPassword = false,
  }) async {
    final prevProfiles = prefs.desktops;
    final res = await NativeBridge.upsertDesktop(
      proxyAddr: proxyAddr,
      controlAddr: controlAddr,
      token: token,
      defaultName: defaultName,
      customName: customName,
      desktopId: desktopId,
      caSha256: caSha256,
      caHashFile: caHashFile,
      id: id,
      setActive: setActive,
      switchMode: switchMode,
      kind: kind,
      proxyType: proxyType,
      username: username,
      password: password,
      clearPassword: clearPassword,
    );
    if (res['prefs'] is Map) {
      prefs = CapturePrefs.fromMap(res['prefs'] as Map);
    } else {
      prefs = await NativeBridge.getPrefs();
    }
    _syncDesktopApiFromPrefs();
    status = await NativeBridge.getStatus();
    _bumpStatus();
    if (res['desktop'] is Map) {
      final saved = DesktopProfile.fromMap(res['desktop'] as Map);
      final newGroupKey = desktopGroupKey(saved);
      for (final old in prevProfiles) {
        if (old.id == saved.id) {
          await endpointStore.migrateGroupKey(desktopGroupKey(old), newGroupKey);
          break;
        }
      }
      await endpointStore.recordEndpoint(
        newGroupKey,
        proxyAddr: saved.proxyAddr,
        controlAddr: saved.effectiveControlAddr,
        lastUsedAt: saved.lastUsedAt > 0
            ? saved.lastUsedAt
            : DateTime.now().millisecondsSinceEpoch,
      );
      if (saved.proxyAddr.trim().isNotEmpty) {
        endpointProbeStates[
                '$newGroupKey|${saved.proxyAddr.trim().toLowerCase()}'] =
            true;
      }
      return saved;
    }
    return null;
  }

  /// 切换同一桌面端的另一端点（IP:端口）：先直连探测可达，再以对端最新元数据原位更新并切换。
  /// 探测失败时返回明确错误并保留原激活端点，绝不静默切换。
  Future<({bool ok, String? error})> switchDesktopEndpoint(
    GroupedDesktopTarget target,
    DesktopEndpoint ep, {
    bool switchMode = true,
  }) async {
    final addr = ep.proxyAddr.trim();
    if (addr.isEmpty) {
      return (ok: false, error: LocaleController.currentL10n.collabErrInvalidAddr);
    }
    final probeKey = '${target.groupKey}|${ep.normalizedKey}';
    if (!target.isQingDesktop) {
      final err = await selectDesktop(target.activeProfile.id, switchMode: switchMode);
      return (ok: err == null, error: err);
    }

    try {
      final res = await NativeBridge.pingDesktop(addr);
      if (res['ok'] != true) {
        endpointProbeStates[probeKey] = false;
        _bumpStatus();
        final errText = ((res['error'] as String?) ?? '').trim().isNotEmpty
            ? (res['error'] as String).trim()
            : LocaleController.currentL10n.commonNoResponse;
        return (ok: false, error: errText);
      }

      final info = (res['info'] as Map?) ?? const {};
      final freshDid = ((info['desktopId'] as String?) ?? '').trim();

      final nextProxy =
          ((info['proxyAddr'] as String?) ?? '').trim().isNotEmpty
              ? (info['proxyAddr'] as String).trim()
              : addr;
      final uiPort = (info['uiPort'] as num?)?.toInt() ?? 9001;
      final nextCtrl =
          ((info['controlAddr'] as String?) ?? '').trim().isNotEmpty
              ? (info['controlAddr'] as String).trim()
              : (ep.controlAddr.trim().isNotEmpty
                  ? ep.controlAddr.trim()
                  : replaceAddressPort(nextProxy, uiPort));
      final freshName = ((info['name'] as String?) ?? '').trim();
      final freshSha = ((info['caSha256'] as String?) ?? '').trim();
      final freshHash = ((info['caHashFile'] as String?) ?? '').trim();

      final saved = await upsertDesktop(
        id: target.activeProfile.id,
        proxyAddr: nextProxy,
        controlAddr: nextCtrl,
        token: target.activeProfile.token,
        defaultName: freshName.isNotEmpty ? freshName : target.defaultName,
        desktopId: freshDid.isNotEmpty ? freshDid : target.desktopId,
        caSha256: freshSha.isNotEmpty ? freshSha : target.caSha256,
        caHashFile: freshHash.isNotEmpty ? freshHash : target.caHashFile,
        kind: 'qing',
        setActive: true,
        switchMode: switchMode,
      );
      endpointProbeStates[probeKey] = true;
      if (saved != null) {
        endpointProbeStates[
                '${desktopGroupKey(saved)}|${nextProxy.trim().toLowerCase()}'] =
            true;
      }
      _preflightSeq++;
      _preflightTargetKey = _currentPreflightTargetKey();
      collabPreflightState = info['capturing'] == true
          ? CollabPreflightState.ready
          : CollabPreflightState.desktopStopped;
      collabPreflightMessage = '';
      collabPreflightLatencyMs = null;
      _clearCollabAlert(dismissNotif: true, notify: false);
      _bumpStatus();
      return (ok: true, error: null);
    } catch (e) {
      endpointProbeStates[probeKey] = false;
      _bumpStatus();
      return (ok: false, error: '$e');
    }
  }

  Future<void> setEndpointLabel(
    String groupKey,
    String proxyAddr,
    String label,
  ) async {
    await endpointStore.setEndpointLabel(groupKey, proxyAddr, label);
    _bumpStatus();
  }

  Future<bool> removeEndpoint(
    GroupedDesktopTarget target,
    DesktopEndpoint ep,
  ) async {
    if (target.endpoints.length <= 1) return false;
    final activeKey = target.activeEndpoint.normalizedKey;
    if (ep.normalizedKey == activeKey) return false;
    await endpointStore.removeEndpoint(target.groupKey, ep.proxyAddr);
    endpointProbeStates.remove('${target.groupKey}|${ep.normalizedKey}');
    // 若该端点恰好对应一条冗余的旧 DesktopProfile，也一并清理。
    for (final m in target.memberProfiles) {
      if (m.id != target.activeProfile.id &&
          m.proxyAddr.trim().toLowerCase() == ep.normalizedKey) {
        await NativeBridge.deleteDesktop(m.id);
      }
    }
    prefs = await NativeBridge.getPrefs();
    _syncDesktopApiFromPrefs();
    _bumpStatus();
    return true;
  }

  Future<bool> deleteGroupedDesktop(GroupedDesktopTarget target) async {
    var ok = true;
    for (final m in target.memberProfiles) {
      final res = await NativeBridge.deleteDesktop(m.id);
      if (res['ok'] != true) ok = false;
    }
    await endpointStore.removeGroup(target.groupKey);
    endpointProbeStates.removeWhere((k, _) => k.startsWith('${target.groupKey}|'));
    prefs = await NativeBridge.getPrefs();
    _syncDesktopApiFromPrefs();
    status = await NativeBridge.getStatus();
    _bumpStatus();
    return ok;
  }

  Future<String?> selectDesktop(String id, {bool switchMode = true}) async {
    final res = await NativeBridge.selectDesktop(id, switchMode: switchMode);
    if (res['ok'] != true) {
      return (res['error'] as String?) ?? LocaleController.currentL10n.controllerSwitchDesktopFailed;
    }
    if (res['prefs'] is Map) {
      prefs = CapturePrefs.fromMap(res['prefs'] as Map);
    } else {
      prefs = await NativeBridge.getPrefs();
    }
    _syncDesktopApiFromPrefs();
    _clearCollabAlert(dismissNotif: true, notify: false);
    status = await NativeBridge.getStatus();
    if (prefs.mode == 'collaborative' && !status.capturing) {
      _resetPreflightBeforeSwitch(hasTarget: prefs.collabAddr.trim().isNotEmpty);
    }
    _bumpStatus();

    // 切换立即生效并返回，后台单次快速探测同时更新预检状态与元数据（严格绑定 id 与 seq 防止切台竞态）。
    final ctrlAddr = prefs.effectiveCollabControlAddr;
    final isQing = prefs.activeDesktop?.isQingDesktop ?? true;
    final wasCapturing = status.capturing && prefs.mode == 'collaborative';
    if (prefs.mode == 'collaborative' && !status.capturing && !isQing) {
      unawaited(runCollabPreflight(force: true));
      return null;
    }
    if (ctrlAddr.isNotEmpty) {
      final token = prefs.collabToken;
      final expectedDid = prefs.activeDesktop?.desktopId ?? '';
      unawaited(_probeAndWakeAfterSelect(
        id: id,
        ctrlAddr: ctrlAddr,
        token: token,
        expectedDesktopId: expectedDid,
        isQing: isQing,
        shouldWakeup: wasCapturing && isQing,
        switchMode: switchMode,
        preflightSeq: _preflightSeq,
      ));
    } else if (prefs.mode == 'collaborative' && !status.capturing) {
      unawaited(runCollabPreflight(force: true));
    }
    return null;
  }

  Future<void> _probeAndWakeAfterSelect({
    required String id,
    required String ctrlAddr,
    required String token,
    required String expectedDesktopId,
    required bool isQing,
    required bool shouldWakeup,
    required bool switchMode,
    required int preflightSeq,
  }) async {
    final l10n = LocaleController.currentL10n;
    final probeKey = _activeEndpointProbeKey();
    try {
      final ping = await NativeBridge.pingDesktop(ctrlAddr)
          .timeout(const Duration(milliseconds: 2200));
      if (prefs.activeDesktopId != id) return;
      final ok = ping['ok'] == true;
      if (!ok && prefs.mode == 'collaborative' && !status.capturing && preflightSeq == _preflightSeq) {
        final err = ((ping['error'] as String?) ?? '').trim();
        collabPreflightState = CollabPreflightState.unreachable;
        collabPreflightMessage = err.isNotEmpty ? err : l10n.commonNoResponse;
        _applyEndpointProbeState(probeKey, false);
        _bumpStatus();
      } else if (ok && ping['info'] is Map) {
        final info = ping['info'] as Map;
        final freshName = (info['name'] as String?)?.trim() ?? '';
        final freshDid = (info['desktopId'] as String?)?.trim() ?? '';
        final freshSha = (info['caSha256'] as String?)?.trim() ?? '';
        final freshHash = (info['caHashFile'] as String?)?.trim() ?? '';
        final active = prefs.activeDesktop;
        if (prefs.mode == 'collaborative' && !status.capturing && preflightSeq == _preflightSeq) {
          collabPreflightState = info['capturing'] == true
              ? CollabPreflightState.ready
              : CollabPreflightState.desktopStopped;
          collabPreflightMessage = '';
          _applyEndpointProbeState(probeKey, true);
          _bumpStatus();
        }
        if (active != null &&
            active.id == id &&
            (freshName.isNotEmpty || freshDid.isNotEmpty || freshSha.isNotEmpty)) {
          await upsertDesktop(
            id: active.id,
            proxyAddr: active.proxyAddr,
            controlAddr: active.effectiveControlAddr,
            token: active.token,
            defaultName: freshName.isNotEmpty ? freshName : active.defaultName,
            desktopId: freshDid.isNotEmpty ? freshDid : active.desktopId,
            caSha256: freshSha.isNotEmpty ? freshSha : active.caSha256,
            caHashFile: freshHash.isNotEmpty ? freshHash : active.caHashFile,
            setActive: true,
            switchMode: switchMode,
          );
        }
      }
    } on TimeoutException {
      if (prefs.activeDesktopId == id &&
          prefs.mode == 'collaborative' &&
          !status.capturing &&
          preflightSeq == _preflightSeq) {
        collabPreflightState = CollabPreflightState.unreachable;
        collabPreflightMessage = l10n.captureListCollabPreflightTimeout;
        _applyEndpointProbeState(probeKey, false);
        _bumpStatus();
      }
    } catch (e) {
      if (prefs.activeDesktopId == id &&
          prefs.mode == 'collaborative' &&
          !status.capturing &&
          preflightSeq == _preflightSeq) {
        collabPreflightState = CollabPreflightState.unreachable;
        collabPreflightMessage = '$e';
        _applyEndpointProbeState(probeKey, false);
        _bumpStatus();
      }
    }
    if (shouldWakeup &&
        status.capturing &&
        prefs.mode == 'collaborative' &&
        prefs.activeDesktopId == id &&
        isQing) {
      try {
        await NativeBridge.requestDesktopStartCapture(
          controlAddr: ctrlAddr,
          token: token,
          profileId: id,
          expectedDesktopId: expectedDesktopId,
        );
        if (prefs.activeDesktopId == id) {
          status = await NativeBridge.getStatus();
          _bumpStatus();
        }
      } catch (_) {}
    }
  }

  Future<bool> renameDesktop(String id, String customName) async {
    final res = await NativeBridge.renameDesktop(id, customName);
    if (res['prefs'] is Map) {
      prefs = CapturePrefs.fromMap(res['prefs'] as Map);
    } else {
      prefs = await NativeBridge.getPrefs();
    }
    status = await NativeBridge.getStatus();
    _bumpStatus();
    return res['ok'] == true;
  }

  Future<bool> deleteDesktop(String id) async {
    final res = await NativeBridge.deleteDesktop(id);
    if (res['prefs'] is Map) {
      prefs = CapturePrefs.fromMap(res['prefs'] as Map);
    } else {
      prefs = await NativeBridge.getPrefs();
    }
    _syncDesktopApiFromPrefs();
    status = await NativeBridge.getStatus();
    _bumpStatus();
    return res['ok'] == true;
  }

  /// 将桌面端协同规则手动同步到手机本机内核（支持合并追加或覆盖本机）。
  Future<Map<String, dynamic>> syncDesktopRulesToLocal({
    required bool syncRewrite,
    required bool syncBreakpoint,
    required bool syncGateway,
    required bool syncThrottle,
    bool syncAutoHighlight = false,
    bool syncSslProxying = false,
    required bool overwrite,
  }) async {
    if (!isCollabRulesActive) {
      return {'ok': false, 'error': LocaleController.currentL10n.controllerSyncNotCollab};
    }
    try {
      final bundle = await desktopApi.fetchCollabRulesBundle();
      if (bundle == null) {
        return {'ok': false, 'error': LocaleController.currentL10n.controllerSyncFetchFailed};
      }
      final summary = <String>[];

      if (syncRewrite) {
        if (overwrite) {
          await api.saveRewriteConfig(
            enabled: bundle.rewriteEnabled,
            folders: bundle.rewriteFolders,
          );
          final err = await api.saveRewriteRules(bundle.rewriteRules);
          if (err != null) return {'ok': false, 'error': LocaleController.currentL10n.controllerSyncRewriteErr(err)};
          summary.add(LocaleController.currentL10n.controllerSyncRewriteReplace(bundle.rewriteRules.length));
        } else {
          final localCfg = await api.fetchRewriteConfigOrNull();
          final local = await api.fetchRewriteRulesOrNull();
          if (localCfg == null || local == null) {
            return {'ok': false, 'error': LocaleController.currentL10n.controllerSyncRewriteReadErr};
          }
          final mergedFolders =
              {...localCfg.folders, ...bundle.rewriteFolders}.toList();
          final cfgOk = await api.saveRewriteConfig(folders: mergedFolders);
          if (!cfgOk) {
            return {'ok': false, 'error': LocaleController.currentL10n.controllerSyncRewriteFolderErr};
          }
          final merged = List<RewriteRule>.from(local);
          final existingKeys = local
              .map((e) => e.id.isNotEmpty ? e.id : '${e.name}|${e.urlPattern}')
              .toSet();
          var added = 0;
          for (final r in bundle.rewriteRules) {
            final k = r.id.isNotEmpty ? r.id : '${r.name}|${r.urlPattern}';
            if (existingKeys.add(k)) {
              merged.add(r);
              added++;
            }
          }
          final err = await api.saveRewriteRules(merged);
          if (err != null) return {'ok': false, 'error': LocaleController.currentL10n.controllerSyncRewriteErr(err)};
          summary.add(LocaleController.currentL10n.controllerSyncRewriteMerge(added));
        }
      }

      if (syncBreakpoint) {
        if (bundle.breakpointTimeoutSec > 0) {
          await api.saveBreakpointTimeout(bundle.breakpointTimeoutSec);
        }
        if (overwrite) {
          final err = await api.saveBreakpoints(bundle.breakpoints);
          if (err != null) return {'ok': false, 'error': LocaleController.currentL10n.controllerSyncBpErr(err)};
          summary.add(LocaleController.currentL10n.controllerSyncBpReplace(bundle.breakpoints.items.length));
        } else {
          final local = await api.fetchBreakpointsOrNull();
          if (local == null) {
            return {'ok': false, 'error': LocaleController.currentL10n.controllerSyncBpReadErr};
          }
          final existing = local.items
              .map((e) => e.id.isNotEmpty ? e.id : '${e.name}|${e.urlPattern}')
              .toSet();
          final mergedItems = List<BreakpointRule>.from(local.items);
          var added = 0;
          for (final item in bundle.breakpoints.items) {
            final k =
                item.id.isNotEmpty ? item.id : '${item.name}|${item.urlPattern}';
            if (existing.add(k)) {
              mergedItems.add(item);
              added++;
            }
          }
          final folders = {...local.folders, ...bundle.breakpoints.folders}.toList();
          final err = await api.saveBreakpoints(
            BreakpointStoreData(
              enabled: local.enabled || bundle.breakpoints.enabled,
              folders: folders,
              items: mergedItems,
            ),
          );
          if (err != null) return {'ok': false, 'error': LocaleController.currentL10n.controllerSyncBpErr(err)};
          summary.add(LocaleController.currentL10n.controllerSyncBpMerge(added));
        }
      }

      if (syncGateway) {
        if (overwrite) {
          final err = await api.saveGateway(bundle.gateway);
          if (err != null) return {'ok': false, 'error': LocaleController.currentL10n.controllerSyncGwErr(err)};
          summary.add(LocaleController.currentL10n.controllerSyncGwReplace(bundle.gateway.gateways.length));
        } else {
          final local = await api.fetchGatewayOrNull();
          if (local == null) {
            return {'ok': false, 'error': LocaleController.currentL10n.controllerSyncGwReadErr};
          }
          final existing = local.gateways
              .map((e) => e.id.isNotEmpty ? e.id : '${e.name}|${e.action}')
              .toSet();
          final merged = List<GatewayEntryItem>.from(local.gateways);
          var added = 0;
          for (final g in bundle.gateway.gateways) {
            final k = g.id.isNotEmpty ? g.id : '${g.name}|${g.action}';
            if (existing.add(k)) {
              merged.add(g);
              added++;
            }
          }
          final folders = {...local.folders, ...bundle.gateway.folders}.toList();
          final err = await api.saveGateway(
            GatewayConfigData(
              enabled: local.enabled || bundle.gateway.enabled,
              folders: folders,
              gateways: merged,
              suspendSec: local.suspendSec,
            ),
          );
          if (err != null) return {'ok': false, 'error': LocaleController.currentL10n.controllerSyncGwErr(err)};
          summary.add(LocaleController.currentL10n.controllerSyncGwMerge(added));
        }
      }

      if (syncThrottle) {
        if (overwrite) {
          final err = await api.saveThrottle(bundle.throttle);
          if (err != null) return {'ok': false, 'error': LocaleController.currentL10n.controllerSyncThErr(err)};
          summary.add(LocaleController.currentL10n.controllerSyncThReplace(bundle.throttle.profiles.length));
        } else {
          final local = await api.fetchThrottleOrNull();
          if (local == null) {
            return {'ok': false, 'error': LocaleController.currentL10n.controllerSyncThReadErr};
          }
          final existing = local.profiles
              .map((e) => e.id.isNotEmpty ? e.id : '${e.name}|${e.host}')
              .toSet();
          final merged = List<ThrottleProfileItem>.from(local.profiles);
          var added = 0;
          for (final p in bundle.throttle.profiles) {
            final k = p.id.isNotEmpty ? p.id : '${p.name}|${p.host}';
            if (existing.add(k)) {
              merged.add(p);
              added++;
            }
          }
          final err = await api.saveThrottle(
            ThrottleConfigData(
              enabled: local.enabled || bundle.throttle.enabled,
              profiles: merged,
              index: local.index,
              deviceScope: local.deviceScope,
              deviceIds: List<String>.from(local.deviceIds),
            ),
          );
          if (err != null) return {'ok': false, 'error': LocaleController.currentL10n.controllerSyncThErr(err)};
          summary.add(LocaleController.currentL10n.controllerSyncThMerge(added));
        }
      }

      if (syncAutoHighlight && bundle.autoHighlightJson != null) {
        final cfg = AutoHighlightConfigData.fromJson(bundle.autoHighlightJson!);
        final err = await api.saveAutoHighlight(cfg);
        if (err != null) return {'ok': false, 'error': LocaleController.currentL10n.controllerSyncHlErr(err)};
        summary.add(LocaleController.currentL10n.controllerSyncHlDone);
      }

      if (syncSslProxying && bundle.sslProxyingJson != null) {
        final cfg = SSLProxyingConfigData.fromJson(bundle.sslProxyingJson!);
        final err = await api.saveSSLProxying(cfg);
        if (err != null) return {'ok': false, 'error': LocaleController.currentL10n.controllerSyncSslErr(err)};
        summary.add(LocaleController.currentL10n.controllerSyncSslDone);
      }

      return {
        'ok': true,
        'message': summary.isEmpty
            ? LocaleController.currentL10n.controllerSyncEmpty
            : LocaleController.currentL10n.controllerSyncDone(summary.join(' · ')),
      };
    } catch (e) {
      return {'ok': false, 'error': LocaleController.currentL10n.controllerSyncFailed('$e')};
    }
  }

  Future<bool> clearFlows() async {
    final clearedSeq = await api.clearFlows();
    if (clearedSeq == null) {
      return false;
    }
    if (clearedSeq > _clearedSeq) {
      _clearedSeq = clearedSeq;
    }
    _batchFlushTimer?.cancel();
    _batchFlushTimer = null;
    _incomingBatch.clear();
    _pausedBuffer.clear();
    _pausedOverflow = false;
    _flows.clear();
    _flowIndex.clear();
    resetHistoryAutoSaveCache();
    _bumpFlows();
    return true;
  }

  /// 重置当前周期已自动归档的会话 ID 缓存（清空列表、删除批次或清空历史后调用）。
  void resetHistoryAutoSaveCache() {
    _histSavedIds.clear();
    _histSavedWS.clear();
  }

  void _beginHistCycle() {
    final now = DateTime.now().millisecondsSinceEpoch;
    _histCycleId = 'cap-$now';
    _histCycleStartedAt = now;
    _histPendingEndReason = null;
    resetHistoryAutoSaveCache();
  }

  void _ensureHistAutoTimer() {
    if (_histAutoTimer != null) return;
    _histAutoTimer = Timer.periodic(const Duration(seconds: 30), (_) {
      unawaited(_flushHistoryCycle(LocaleController.currentL10n.controllerHistoryAutoSave));
    });
  }

  void _stopHistAutoTimer() {
    _histAutoTimer?.cancel();
    _histAutoTimer = null;
  }

  void _syncHistoryAutoSaveLifecycle() {
    if (_disposed) return;
    final standaloneCapturing =
        status.capturing && prefs.mode != 'collaborative';
    if (standaloneCapturing && !_wasCapturing) {
      _wasCapturing = true;
      if (autoSaveHistory) {
        _beginHistCycle();
        _ensureHistAutoTimer();
      }
      return;
    }
    if (!standaloneCapturing && _wasCapturing) {
      _wasCapturing = false;
      _stopHistAutoTimer();
      if (autoSaveHistory && _histCycleId.isNotEmpty) {
        unawaited(_flushHistoryCycle(LocaleController.currentL10n.controllerHistoryStopSave, endCycle: true));
      } else {
        _histCycleId = '';
        _histCycleStartedAt = 0;
        _histPendingEndReason = null;
      }
      return;
    }
    if (standaloneCapturing && autoSaveHistory) {
      if (_histCycleId.isEmpty) _beginHistCycle();
      _ensureHistAutoTimer();
    } else if (!standaloneCapturing) {
      _stopHistAutoTimer();
    }
  }

  String _wsHistSig(FlowItem f) =>
      '${f.wsClosed ? 1 : 0}:${f.totalSize}:${f.durationMs}';

  Future<void> _flushHistoryCycle(
    String reason, {
    bool endCycle = false,
  }) async {
    if (_disposed || !autoSaveHistory || !status.coreRunning) {
      if (endCycle) {
        _histCycleId = '';
        _histCycleStartedAt = 0;
        _histPendingEndReason = null;
      }
      return;
    }
    if (_histCycleId.isEmpty) {
      if (endCycle) return;
      _beginHistCycle();
    }
    if (_histSaving) {
      if (endCycle) _histPendingEndReason = reason;
      return;
    }

    final candidates = <FlowItem>[];
    for (final f in _flows) {
      if (f.pending || f.id.isEmpty) continue;
      if (f.url.isEmpty && f.path.isEmpty) continue;
      if (f.isWebSocket) {
        final sig = _wsHistSig(f);
        if (_histSavedWS[f.id] == sig) continue;
        candidates.add(f);
      } else if (!_histSavedIds.contains(f.id)) {
        candidates.add(f);
      }
    }

    final cycleId = _histCycleId;
    final cycleStart = _histCycleStartedAt;
    if (candidates.isEmpty) {
      if (endCycle) {
        _histCycleId = '';
        _histCycleStartedAt = 0;
        _histPendingEndReason = null;
      }
      return;
    }

    _histSaving = true;
    try {
      final ids = candidates.map((f) => f.id).toList();
      final res = await api.saveHistorySnapshot(
        ids,
        appRunId: cycleId,
        startedAt: cycleStart,
        reason: reason,
      );
      if (res['ok'] == true) {
        for (final f in candidates) {
          if (f.isWebSocket) {
            _histSavedWS[f.id] = _wsHistSig(f);
          } else {
            _histSavedIds.add(f.id);
          }
        }
      }
    } catch (_) {
      // 自动保存失败保持静默，未标记的会话会在下一周期或停抓时重试
    } finally {
      _histSaving = false;
      final pendingEnd = _histPendingEndReason;
      if (endCycle || pendingEnd != null) {
        _histPendingEndReason = null;
        if (pendingEnd != null && !_disposed && _histCycleId == cycleId) {
          unawaited(_flushHistoryCycle(pendingEnd, endCycle: true));
        } else if (_histCycleId == cycleId) {
          _histCycleId = '';
          _histCycleStartedAt = 0;
        }
      }
    }
  }

  Future<void> setAutoSaveHistory(bool enabled) async {
    autoSaveHistory = enabled;
    if (!enabled) {
      _stopHistAutoTimer();
    } else if (status.capturing && prefs.mode != 'collaborative') {
      if (_histCycleId.isEmpty) _beginHistCycle();
      _ensureHistAutoTimer();
    }
    _bumpStatus();
    try {
      final sp = await SharedPreferences.getInstance();
      await sp.setBool(_keyAutoSaveHistory, enabled);
    } catch (_) {}
  }

  Future<void> setAutoMarkReadOnView(bool enabled) async {
    autoMarkReadOnView = enabled;
    _bumpStatus();
    try {
      final sp = await SharedPreferences.getInstance();
      await sp.setBool(_keyAutoMarkRead, enabled);
    } catch (_) {}
  }

  /// 更新单条/多条会话高亮，立即本地生效并同步内核。
  Future<bool> setFlowsHighlight(List<String> ids, String value) async {
    if (ids.isEmpty) return true;
    final idSet = ids.toSet();
    final prev = <String, String>{};
    for (var i = 0; i < _flows.length; i++) {
      final f = _flows[i];
      if (idSet.contains(f.id)) {
        prev[f.id] = f.highlight;
        _flows[i] = f.copyWith(highlight: value);
      }
    }
    _bumpFlows();
    final ok = await api.setFlowsHighlight(ids, value);
    if (!ok) {
      for (var i = 0; i < _flows.length; i++) {
        final p = prev[_flows[i].id];
        if (p != null) _flows[i] = _flows[i].copyWith(highlight: p);
      }
      _bumpFlows();
    }
    return ok;
  }

  /// 更新单条/多条会话已阅状态（失败时回滚乐观状态）。
  Future<bool> setFlowsRead(List<String> ids, bool read) async {
    if (ids.isEmpty) return true;
    final idSet = ids.toSet();
    final prevRead = <String, bool>{};
    var changed = false;
    for (var i = 0; i < _flows.length; i++) {
      final f = _flows[i];
      if (idSet.contains(f.id) && f.read != read) {
        prevRead[f.id] = f.read;
        _flows[i] = f.copyWith(read: read);
        changed = true;
      }
    }
    if (changed) _bumpFlows();
    final ok = await api.setFlowsRead(ids, read);
    if (!ok && prevRead.isNotEmpty) {
      for (var i = 0; i < _flows.length; i++) {
        final f = _flows[i];
        if (prevRead.containsKey(f.id)) {
          _flows[i] = f.copyWith(read: prevRead[f.id]!);
        }
      }
      _bumpFlows();
    }
    return ok;
  }

  /// 更新单条/多条会话备注。
  Future<String?> setFlowsRemark(List<String> ids, String remark) async {
    if (ids.isEmpty) return null;
    final trimmed = remark.trim();
    final err = await api.setFlowsRemark(ids, trimmed);
    if (err != null) return err;
    final idSet = ids.toSet();
    for (var i = 0; i < _flows.length; i++) {
      if (idSet.contains(_flows[i].id)) {
        _flows[i] = _flows[i].copyWith(remark: trimmed);
      }
    }
    _bumpFlows();
    return null;
  }

  /// 删除指定会话列表。
  Future<int> deleteFlowsByIds(List<String> ids) async {
    if (ids.isEmpty) return 0;
    var deleted = 0;
    final removedIds = <String>{};
    for (final id in ids) {
      if (await api.deleteFlowById(id)) {
        deleted++;
        removedIds.add(id);
      }
    }
    if (removedIds.isNotEmpty) {
      _flows.removeWhere((f) => removedIds.contains(f.id));
      _pausedBuffer.removeWhere((f) => removedIds.contains(f.id));
      if (removedIds.contains(diffAnchorId)) {
        diffAnchorId = '';
        diffAnchorFlow = null;
      }
      _rebuildIndex();
      _bumpFlows();
    }
    return deleted;
  }

  void applySearchQueryImmediately(String v) {
    _searchDebounce?.cancel();
    _searchSeq++;
    searchQuery = v;
    if (v.trim().isEmpty || filterExprMode) {
      serverSearchActive = false;
      serverSearchBusy = false;
      serverSearchTruncated = false;
      serverSearchError = null;
      _serverSearchHitIds = null;
    }
    _bumpFlows();
  }

  void setSearchQuery(String v) {
    _searchDebounce?.cancel();
    if (v.isEmpty) {
      _searchSeq++;
      searchQuery = '';
      serverSearchActive = false;
      serverSearchBusy = false;
      serverSearchTruncated = false;
      serverSearchError = null;
      _serverSearchHitIds = null;
      _bumpFlows();
      return;
    }
    _searchDebounce = Timer(const Duration(milliseconds: 160), () {
      searchQuery = v;
      if (!filterExprMode && (hasAdvancedSearchOptions || serverSearchActive)) {
        unawaited(runServerSearch());
      } else {
        _searchSeq++;
        serverSearchActive = false;
        serverSearchBusy = false;
        _serverSearchHitIds = null;
        _bumpFlows();
      }
    });
  }

  Future<void> runServerSearch({
    String? field,
    String? op,
    bool? caseSensitive,
    bool? negate,
  }) async {
    final mySeq = ++_searchSeq;
    if (field != null) searchField = field;
    if (op != null) searchOp = op;
    if (caseSensitive != null) searchCaseSensitive = caseSensitive;
    if (negate != null) searchNegate = negate;

    final q = searchQuery.trim();
    if (q.isEmpty || filterExprMode) {
      serverSearchActive = false;
      serverSearchBusy = false;
      serverSearchTruncated = false;
      serverSearchError = null;
      _serverSearchHitIds = null;
      _bumpFlows();
      return;
    }
    serverSearchActive = true;
    serverSearchBusy = true;
    serverSearchError = null;
    _bumpFlows();
    final fields = searchField == 'all' ? const <String>[] : <String>[searchField];
    final res = await api.searchFlows(
      query: q,
      fields: fields,
      op: searchOp,
      caseSensitive: searchCaseSensitive,
      deep: searchField == 'reqBody' ||
          searchField == 'respBody' ||
          searchField == 'all',
      negate: searchNegate,
    );
    if (_disposed || mySeq != _searchSeq) return;
    serverSearchBusy = false;
    if (res.error.isNotEmpty) {
      serverSearchError = res.error;
      _serverSearchHitIds = null;
    } else {
      serverSearchError = null;
      serverSearchTruncated = res.truncated;
      _serverSearchHitIds = res.ids.toSet();
    }
    _bumpFlows();
  }

  void clearAdvancedSearch() {
    _searchDebounce?.cancel();
    _searchSeq++;
    searchField = 'all';
    searchOp = 'contains';
    searchCaseSensitive = false;
    searchNegate = false;
    serverSearchActive = false;
    serverSearchBusy = false;
    serverSearchTruncated = false;
    serverSearchError = null;
    _serverSearchHitIds = null;
    _bumpFlows();
  }

  void setQuickFilter(String v) {
    if (quickFilter == v) return;
    quickFilter = v;
    _bumpFlows();
  }

  void setAppFilterPkg(String pkg) {
    if (appFilterPkg == pkg) return;
    appFilterPkg = pkg;
    _bumpFlows();
  }

  void setMethodFilter(String m) {
    if (methodFilter == m) return;
    methodFilter = m;
    _bumpFlows();
  }

  void setFilterExprMode(bool on) {
    if (filterExprMode == on) return;
    filterExprMode = on;
    if (on) {
      _searchSeq++;
      serverSearchActive = false;
      serverSearchBusy = false;
      _serverSearchHitIds = null;
    }
    _bumpFlows();
  }

  void setSortMode(String mode) {
    if (sortMode == mode) return;
    sortMode = mode;
    _bumpFlows();
  }

  void toggleGroupByDomain() {
    groupByDomain = !groupByDomain;
    _bumpFlows();
  }

  void setComboFilters({
    Set<String>? protocols,
    Set<String>? contentTypes,
    Set<String>? statusGroups,
    String? nextSortMode,
  }) {
    if (protocols != null) {
      filterProtocols
        ..clear()
        ..addAll(protocols);
    }
    if (contentTypes != null) {
      filterContentTypes
        ..clear()
        ..addAll(contentTypes);
    }
    if (statusGroups != null) {
      filterStatusGroups
        ..clear()
        ..addAll(statusGroups);
    }
    if (nextSortMode != null) sortMode = nextSortMode;
    _bumpFlows();
  }

  void clearAllFilters() {
    searchQuery = '';
    quickFilter = 'all';
    appFilterPkg = '';
    methodFilter = '';
    filterProtocols.clear();
    filterContentTypes.clear();
    filterStatusGroups.clear();
    sortMode = 'time_desc';
    clearAdvancedSearch();
  }

  void setDiffAnchor(String flowId, {FlowItem? flow}) {
    diffAnchorId = flowId;
    diffAnchorFlow = flow ?? flowByIdLocal(flowId);
    _bumpFlows();
  }

  FlowItem? flowByIdLocal(String id) {
    if (id.isEmpty) return null;
    for (final f in _flows) {
      if (f.id == id) return f;
    }
    if (diffAnchorFlow != null && diffAnchorFlow!.id == id) {
      return diffAnchorFlow;
    }
    return null;
  }

  Future<void> loadSavedFilters() async {
    savedFilters = await api.fetchSavedFilters();
    _bumpStatus();
  }

  Future<bool> saveCurrentFilterPreset(String name, String expr) async {
    final next = [
      ...savedFilters.where((e) => e.name != name),
      SavedFilterPreset(name: name, expression: expr),
    ];
    final ok = await api.saveSavedFilters(next);
    if (ok) {
      savedFilters = next;
      _bumpStatus();
    }
    return ok;
  }

  Future<bool> removeSavedFilterPreset(String name) async {
    final next = savedFilters.where((e) => e.name != name).toList();
    final ok = await api.saveSavedFilters(next);
    if (ok) {
      savedFilters = next;
      _bumpStatus();
    }
    return ok;
  }

  void togglePauseUi() {
    pausedUi = !pausedUi;
    _bumpStatus();
    if (!pausedUi) {
      final overflow = _pausedOverflow;
      _pausedOverflow = false;
      final pending = List<FlowItem>.from(_pausedBuffer);
      _pausedBuffer.clear();
      if (pending.isNotEmpty) {
        applyIncomingBatch(pending);
      }
      if (overflow) {
        syncFlowsSnapshot();
      }
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _statusSub?.cancel();
    _flowSub?.cancel();
    _statsTimer?.cancel();
    _collabHealthTimer?.cancel();
    _captureBusyGuard?.cancel();
    _resumeRecheckTimer?.cancel();
    _batchFlushTimer?.cancel();
    _iconFlushTimer?.cancel();
    _searchDebounce?.cancel();
    _overlayRefreshTimer?.cancel();
    _histAutoTimer?.cancel();
    pendingBpNotifier.dispose();
    flowsVersion.dispose();
    statusVersion.dispose();
    iconsVersion.dispose();
    super.dispose();
  }
}
