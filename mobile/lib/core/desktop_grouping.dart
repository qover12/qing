import 'dart:convert';
import 'package:shared_preferences/shared_preferences.dart';
import 'native_bridge.dart';

/// 拆分地址为 `(host, port)`，兼容 IPv4 与 `[IPv6]:port`。
({String host, String port}) splitHostPort(String rawAddr) {
  final s = rawAddr.trim();
  if (s.isEmpty) return (host: '', port: '');
  if (s.startsWith('[')) {
    final end = s.indexOf(']');
    if (end > 0) {
      final host = s.substring(1, end);
      final rest = end + 1 < s.length ? s.substring(end + 1) : '';
      if (rest.startsWith(':')) {
        return (host: host, port: rest.substring(1));
      }
      return (host: host, port: '');
    }
  }
  final colon = s.lastIndexOf(':');
  if (colon > 0 && colon < s.length - 1) {
    final maybePort = s.substring(colon + 1);
    if (int.tryParse(maybePort) != null) {
      return (host: s.substring(0, colon), port: maybePort);
    }
  }
  return (host: s, port: '');
}

/// 生成桌面端聚合主键：
/// 1. 外部代理（generic）始终按 profile.id 独立分组，不与 Qing 桌面端混组；
/// 2. Qing 桌面端优先按 `desktopId` 聚合；
/// 3. 无 `desktopId` 时回落 `caSha256`；
/// 4. 仍为空时按 `profile.id` 兜底。
String desktopGroupKey(DesktopProfile p) {
  if (!p.isQingDesktop) return 'ext:${p.id}';
  final did = p.desktopId.trim().toLowerCase();
  if (did.isNotEmpty) return 'did:$did';
  final sha = p.caSha256.trim().toLowerCase();
  if (sha.isNotEmpty) return 'ca:$sha';
  return 'pid:${p.id}';
}

/// 生成证书状态聚合主键，与桌面端保持同口径。
String desktopCertGroupKey(DesktopCertStatus d) {
  final did = d.desktopId.trim().toLowerCase();
  if (did.isNotEmpty) return 'did:$did';
  final sha = d.caSha256.trim().toLowerCase();
  if (sha.isNotEmpty) return 'ca:$sha';
  return 'addr:${d.proxyAddr.trim().toLowerCase()}';
}

/// 同一台桌面端下的一个连接端点（IP:端口）。
class DesktopEndpoint {
  final String proxyAddr;
  final String controlAddr;
  final String label;
  final int lastUsedAt;
  final bool? lastProbeOk;

  const DesktopEndpoint({
    required this.proxyAddr,
    this.controlAddr = '',
    this.label = '',
    this.lastUsedAt = 0,
    this.lastProbeOk,
  });

  String get normalizedKey => normalizeProxyAddrKey(proxyAddr);

  String get effectiveControlAddr {
    if (controlAddr.trim().isNotEmpty) return controlAddr.trim();
    if (proxyAddr.trim().isEmpty) return '';
    return replaceAddressPort(proxyAddr, 9001);
  }

  DesktopEndpoint copyWith({
    String? proxyAddr,
    String? controlAddr,
    String? label,
    int? lastUsedAt,
    bool? lastProbeOk,
  }) {
    return DesktopEndpoint(
      proxyAddr: proxyAddr ?? this.proxyAddr,
      controlAddr: controlAddr ?? this.controlAddr,
      label: label ?? this.label,
      lastUsedAt: lastUsedAt ?? this.lastUsedAt,
      lastProbeOk: lastProbeOk ?? this.lastProbeOk,
    );
  }

  Map<String, dynamic> toJson() => {
        'proxyAddr': proxyAddr,
        'controlAddr': controlAddr,
        'label': label,
        'lastUsedAt': lastUsedAt,
      };

  factory DesktopEndpoint.fromJson(Map<String, dynamic> m) {
    return DesktopEndpoint(
      proxyAddr: ((m['proxyAddr'] as String?) ?? '').trim(),
      controlAddr: ((m['controlAddr'] as String?) ?? '').trim(),
      label: ((m['label'] as String?) ?? '').trim(),
      lastUsedAt: (m['lastUsedAt'] as num?)?.toInt() ?? 0,
    );
  }
}

/// 聚合后的协同目标（一台 Qing 桌面端或一个外部代理）。
class GroupedDesktopTarget {
  final String groupKey;
  final DesktopProfile activeProfile;
  final List<DesktopProfile> memberProfiles;
  final List<DesktopEndpoint> endpoints;
  final int activeEndpointIndex;
  final bool isGroupActive;

  const GroupedDesktopTarget({
    required this.groupKey,
    required this.activeProfile,
    required this.memberProfiles,
    required this.endpoints,
    required this.activeEndpointIndex,
    required this.isGroupActive,
  });

  bool get isQingDesktop => activeProfile.isQingDesktop;
  String get displayName => activeProfile.displayName;
  String get defaultName => activeProfile.defaultName;
  String get customName => activeProfile.customName;
  String get desktopId => activeProfile.desktopId;
  String get caSha256 => activeProfile.caSha256;
  String get caHashFile => activeProfile.caHashFile;

  DesktopEndpoint get activeEndpoint {
    if (endpoints.isEmpty) {
      return DesktopEndpoint(
        proxyAddr: activeProfile.proxyAddr,
        controlAddr: activeProfile.effectiveControlAddr,
        lastUsedAt: activeProfile.lastUsedAt,
      );
    }
    final idx = activeEndpointIndex.clamp(0, endpoints.length - 1);
    return endpoints[idx];
  }

  int get extraEndpointCount => endpoints.length > 1 ? endpoints.length - 1 : 0;
}

/// 局域网发现端点状态。
enum DiscoveredEndpointState {
  current,
  newIp,
  newPort,
  unpaired,
}

class DiscoveredEndpointItem {
  final DiscoveredDesktop raw;
  final DiscoveredEndpointState state;

  const DiscoveredEndpointItem({
    required this.raw,
    required this.state,
  });
}

/// 按 `desktopId` 聚合后的局域网发现桌面端。
class GroupedDiscoveredDesktop {
  final String groupKey;
  final String name;
  final String desktopId;
  final bool capturing;
  final GroupedDesktopTarget? matchedTarget;
  final List<DiscoveredEndpointItem> endpoints;

  const GroupedDiscoveredDesktop({
    required this.groupKey,
    required this.name,
    required this.desktopId,
    required this.capturing,
    required this.matchedTarget,
    required this.endpoints,
  });

  String get displayName => matchedTarget?.displayName ?? name;
  bool get hasNewIp =>
      endpoints.any((e) => e.state == DiscoveredEndpointState.newIp);
  bool get hasNewPort =>
      endpoints.any((e) => e.state == DiscoveredEndpointState.newPort);
  bool get isPaired => matchedTarget != null;
}

/// 证书页去重后的桌面端根 CA 条目。
class GroupedDesktopCert {
  final String groupKey;
  final DesktopCertStatus primary;
  final List<DesktopEndpoint> endpoints;
  final String activeProxyAddr;

  const GroupedDesktopCert({
    required this.groupKey,
    required this.primary,
    required this.endpoints,
    required this.activeProxyAddr,
  });

  int get extraEndpointCount => endpoints.length > 1 ? endpoints.length - 1 : 0;
}

/// Flutter 侧轻量端点历史与短标签存储（与原生 QingPrefs 无耦合）。
class DesktopEndpointStore {
  static const String _prefsKey = 'qing.collab.endpoints.v1';

  final Map<String, List<DesktopEndpoint>> _cache = {};
  bool _loaded = false;

  bool get isLoaded => _loaded;

  Future<void> ensureLoaded() async {
    if (_loaded) return;
    try {
      final prefs = await SharedPreferences.getInstance();
      final raw = prefs.getString(_prefsKey);
      if (raw != null && raw.isNotEmpty) {
        final decoded = jsonDecode(raw);
        if (decoded is Map) {
          _cache.clear();
          decoded.forEach((k, v) {
            if (k is String && v is List) {
              final list = <DesktopEndpoint>[];
              for (final item in v) {
                if (item is Map) {
                  final ep = DesktopEndpoint.fromJson(
                    Map<String, dynamic>.from(item),
                  );
                  if (ep.proxyAddr.isNotEmpty) list.add(ep);
                }
              }
              if (list.isNotEmpty) _cache[k] = list;
            }
          });
        }
      }
    } catch (_) {
      // 读取异常时安全降级为空缓存，不阻断主流程。
    } finally {
      _loaded = true;
    }
  }

  Future<void> _persist() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      final out = <String, dynamic>{};
      _cache.forEach((k, v) {
        out[k] = v.map((e) => e.toJson()).toList();
      });
      await prefs.setString(_prefsKey, jsonEncode(out));
    } catch (_) {}
  }

  List<DesktopEndpoint> endpointsFor(String groupKey) =>
      List.unmodifiable(_cache[groupKey] ?? const []);

  Future<void> recordEndpoint(
    String groupKey, {
    required String proxyAddr,
    String controlAddr = '',
    String? label,
    int? lastUsedAt,
  }) async {
    final addr = proxyAddr.trim();
    if (groupKey.isEmpty || addr.isEmpty) return;
    await ensureLoaded();
    final key = addr.toLowerCase();
    final list = List<DesktopEndpoint>.from(_cache[groupKey] ?? const []);
    final idx = list.indexWhere((e) => e.normalizedKey == key);
    final now = lastUsedAt ?? DateTime.now().millisecondsSinceEpoch;
    if (idx >= 0) {
      final prev = list[idx];
      list[idx] = prev.copyWith(
        proxyAddr: addr,
        controlAddr:
            controlAddr.trim().isNotEmpty ? controlAddr.trim() : prev.controlAddr,
        label: label != null ? label.trim() : prev.label,
        lastUsedAt: now > prev.lastUsedAt ? now : prev.lastUsedAt,
      );
    } else {
      list.add(DesktopEndpoint(
        proxyAddr: addr,
        controlAddr: controlAddr.trim(),
        label: (label ?? '').trim(),
        lastUsedAt: now,
      ));
    }
    _cache[groupKey] = list;
    await _persist();
  }

  Future<void> setEndpointLabel(
    String groupKey,
    String proxyAddr,
    String label,
  ) async {
    final addr = proxyAddr.trim();
    if (groupKey.isEmpty || addr.isEmpty) return;
    await ensureLoaded();
    final key = addr.toLowerCase();
    final list = List<DesktopEndpoint>.from(_cache[groupKey] ?? const []);
    final idx = list.indexWhere((e) => e.normalizedKey == key);
    if (idx >= 0) {
      list[idx] = list[idx].copyWith(label: label.trim());
    } else {
      list.add(DesktopEndpoint(
        proxyAddr: addr,
        label: label.trim(),
        lastUsedAt: DateTime.now().millisecondsSinceEpoch,
      ));
    }
    _cache[groupKey] = list;
    await _persist();
  }

  Future<void> removeEndpoint(String groupKey, String proxyAddr) async {
    final key = proxyAddr.trim().toLowerCase();
    if (groupKey.isEmpty || key.isEmpty) return;
    await ensureLoaded();
    final list = List<DesktopEndpoint>.from(_cache[groupKey] ?? const []);
    list.removeWhere((e) => e.normalizedKey == key);
    if (list.isEmpty) {
      _cache.remove(groupKey);
    } else {
      _cache[groupKey] = list;
    }
    await _persist();
  }

  Future<void> removeGroup(String groupKey) async {
    if (groupKey.isEmpty) return;
    await ensureLoaded();
    _cache.remove(groupKey);
    await _persist();
  }

  /// 桌面端 desktopId 刷新后将旧分组缓存的端点历史与标签平滑迁入新分组，避免丢失既有端点信息。
  Future<void> migrateGroupKey(String oldGroupKey, String newGroupKey) async {
    if (oldGroupKey.isEmpty ||
        newGroupKey.isEmpty ||
        oldGroupKey == newGroupKey) {
      return;
    }
    await ensureLoaded();
    final oldList = _cache.remove(oldGroupKey);
    if (oldList == null || oldList.isEmpty) return;
    final merged = <String, DesktopEndpoint>{};
    for (final ep in oldList) {
      if (ep.proxyAddr.trim().isEmpty) continue;
      merged[ep.normalizedKey] = ep;
    }
    for (final ep in (_cache[newGroupKey] ?? const <DesktopEndpoint>[])) {
      if (ep.proxyAddr.trim().isEmpty) continue;
      final prev = merged[ep.normalizedKey];
      if (prev != null) {
        merged[ep.normalizedKey] = ep.copyWith(
          controlAddr:
              ep.controlAddr.trim().isNotEmpty ? ep.controlAddr : prev.controlAddr,
          label: ep.label.trim().isNotEmpty ? ep.label : prev.label,
          lastUsedAt: ep.lastUsedAt > prev.lastUsedAt ? ep.lastUsedAt : prev.lastUsedAt,
        );
      } else {
        merged[ep.normalizedKey] = ep;
      }
    }
    _cache[newGroupKey] = merged.values.toList();
    await _persist();
  }

  /// 将平铺的 `DesktopProfile` 列表聚合为 `GroupedDesktopTarget` 列表。
  ///
  /// 兜底防重：
  /// - 同一 `desktopId` / `caSha256` 的 Qing 条目自动归入同组；
  /// - 同归一化 `IP:端口` 下，缺 `desktopId` 的 Qing 条目或无认证 HTTP 外部代理自动归并到对应 Qing 组；
  /// - 同归一化 `IP:端口` 且同协议的外部代理自动归并；
  /// - 带账号密码或 SOCKS5 的外部代理与 Qing 桌面端保持严格隔离。
  List<GroupedDesktopTarget> groupDesktops(
    List<DesktopProfile> profiles, {
    required String activeDesktopId,
    Map<String, bool> probeResults = const {},
  }) {
    final order = <String>[];
    final buckets = <String, List<DesktopProfile>>{};
    final qingByAddr = <String, String>{};
    final extByAddrProto = <String, String>{};

    // 第一轮：先归桶有强标识的 Qing 条目，确保同 IP:端口 的弱标识/旧条目能优先吸附到主组。
    for (final p in profiles) {
      if (!p.isQingDesktop) continue;
      final did = p.desktopId.trim().toLowerCase();
      final sha = p.caSha256.trim().toLowerCase();
      if (did.isEmpty && sha.isEmpty) continue;
      final gk = desktopGroupKey(p);
      if (!buckets.containsKey(gk)) {
        order.add(gk);
        buckets[gk] = [];
      }
      buckets[gk]!.add(p);
      final addrKey = normalizeProxyAddrKey(p.proxyAddr);
      if (addrKey.isNotEmpty) {
        qingByAddr.putIfAbsent(addrKey, () => gk);
      }
    }

    // 第二轮：归桶剩余条目（无强标识 Qing 条目、外部代理）。
    for (final p in profiles) {
      final addrKey = normalizeProxyAddrKey(p.proxyAddr);
      if (p.isQingDesktop) {
        final did = p.desktopId.trim().toLowerCase();
        final sha = p.caSha256.trim().toLowerCase();
        if (did.isNotEmpty || sha.isNotEmpty) continue;
        final gk = (addrKey.isNotEmpty ? qingByAddr[addrKey] : null) ??
            desktopGroupKey(p);
        if (!buckets.containsKey(gk)) {
          order.add(gk);
          buckets[gk] = [];
        }
        buckets[gk]!.add(p);
        if (addrKey.isNotEmpty) {
          qingByAddr.putIfAbsent(addrKey, () => gk);
        }
        continue;
      }

      if (p.isPlainHttpExternal && addrKey.isNotEmpty) {
        final targetQing = qingByAddr[addrKey];
        if (targetQing != null) {
          buckets[targetQing]!.add(p);
          continue;
        }
      }

      final extKey = addrKey.isNotEmpty
          ? '$addrKey|${p.normalizedProxyType}'
          : '';
      final gk = (extKey.isNotEmpty ? extByAddrProto[extKey] : null) ??
          desktopGroupKey(p);
      if (!buckets.containsKey(gk)) {
        order.add(gk);
        buckets[gk] = [];
      }
      buckets[gk]!.add(p);
      if (extKey.isNotEmpty) {
        extByAddrProto.putIfAbsent(extKey, () => gk);
      }
    }

    final result = <GroupedDesktopTarget>[];
    for (final gk in order) {
      final members = buckets[gk]!;
      // 若组内同时存在 Qing 与被吸收的无认证 HTTP 外部代理，主条目优先取 Qing 并在缺少别名时继承旧别名。
      final qingMembers = members.where((m) => m.isQingDesktop).toList();
      final candidateMembers = qingMembers.isNotEmpty ? qingMembers : members;
      final baseActiveMember = candidateMembers.firstWhere(
        (m) => m.id == activeDesktopId,
        orElse: () {
          final sorted = List<DesktopProfile>.from(candidateMembers)
            ..sort((a, b) => b.lastUsedAt.compareTo(a.lastUsedAt));
          return sorted.first;
        },
      );
      final inheritedCustomName = baseActiveMember.customName.trim().isNotEmpty
          ? baseActiveMember.customName
          : members
              .map((m) => m.customName.trim())
              .firstWhere((n) => n.isNotEmpty, orElse: () => '');
      final activeMember = inheritedCustomName != baseActiveMember.customName
          ? DesktopProfile(
              id: baseActiveMember.id,
              proxyAddr: baseActiveMember.proxyAddr,
              controlAddr: baseActiveMember.controlAddr,
              token: baseActiveMember.token,
              defaultName: baseActiveMember.defaultName,
              customName: inheritedCustomName,
              desktopId: baseActiveMember.desktopId,
              caSha256: baseActiveMember.caSha256,
              caHashFile: baseActiveMember.caHashFile,
              lastUsedAt: baseActiveMember.lastUsedAt,
              kind: baseActiveMember.kind,
              proxyType: baseActiveMember.proxyType,
              username: baseActiveMember.username,
              hasPassword: baseActiveMember.hasPassword,
            )
          : baseActiveMember;
      final isGroupActive = members.any((m) => m.id == activeDesktopId);

      // 合并成员 profile 的地址与持久化端点缓存（保持去重）。
      final epMap = <String, DesktopEndpoint>{};
      final stored = _cache[gk] ?? const [];
      for (final e in stored) {
        if (e.proxyAddr.trim().isEmpty) continue;
        epMap[e.normalizedKey] = e;
      }
      for (final m in members) {
        final addr = m.proxyAddr.trim();
        if (addr.isEmpty) continue;
        final k = normalizeProxyAddrKey(addr);
        final prev = epMap[k];
        if (prev != null) {
          epMap[k] = prev.copyWith(
            proxyAddr: addr,
            controlAddr: m.effectiveControlAddr.isNotEmpty
                ? m.effectiveControlAddr
                : prev.controlAddr,
            lastUsedAt: m.lastUsedAt > prev.lastUsedAt
                ? m.lastUsedAt
                : prev.lastUsedAt,
          );
        } else {
          epMap[k] = DesktopEndpoint(
            proxyAddr: addr,
            controlAddr: m.effectiveControlAddr,
            lastUsedAt: m.lastUsedAt,
          );
        }
      }

      // 附加当前会话探测状态。
      final activeKey = normalizeProxyAddrKey(activeMember.proxyAddr);
      final merged = epMap.values.map((e) {
        final probed = probeResults['$gk|${e.normalizedKey}'];
        return probed != null ? e.copyWith(lastProbeOk: probed) : e;
      }).toList()
        ..sort((a, b) {
          final aActive = a.normalizedKey == activeKey;
          final bActive = b.normalizedKey == activeKey;
          if (aActive != bActive) return aActive ? -1 : 1;
          return b.lastUsedAt.compareTo(a.lastUsedAt);
        });

      final activeIdx = merged.indexWhere((e) => e.normalizedKey == activeKey);
      result.add(GroupedDesktopTarget(
        groupKey: gk,
        activeProfile: activeMember,
        memberProfiles: members,
        endpoints: merged,
        activeEndpointIndex: activeIdx >= 0 ? activeIdx : 0,
        isGroupActive: isGroupActive,
      ));
    }
    return result;
  }

  /// 按 `desktopId` 聚合局域网发现结果，并标记「当前 / 新 IP / 新端口 / 未配对」。
  List<GroupedDiscoveredDesktop> groupDiscovered(
    List<DiscoveredDesktop> discovered,
    List<GroupedDesktopTarget> savedTargets,
  ) {
    final order = <String>[];
    final buckets = <String, List<DiscoveredDesktop>>{};

    for (final d in discovered) {
      final did = d.desktopId.trim().toLowerCase();
      final gk = did.isNotEmpty
          ? 'did:$did'
          : 'addr:${splitHostPort(d.address).host.toLowerCase()}|${d.name.trim().toLowerCase()}';
      if (!buckets.containsKey(gk)) {
        order.add(gk);
        buckets[gk] = [];
      }
      buckets[gk]!.add(d);
    }

    final result = <GroupedDiscoveredDesktop>[];
    for (final gk in order) {
      final rawList = buckets[gk]!;
      // 去重同一地址（保留抓包态更积极或信息更全的一条）。
      final dedup = <String, DiscoveredDesktop>{};
      for (final d in rawList) {
        final k = d.address.trim().toLowerCase();
        if (k.isEmpty) continue;
        final prev = dedup[k];
        if (prev == null || (d.capturing && !prev.capturing)) {
          dedup[k] = d;
        }
      }
      final uniq = dedup.values.toList();
      if (uniq.isEmpty) continue;
      final rep = uniq.first;

      // 查找匹配的已配对桌面端。
      GroupedDesktopTarget? matched;
      if (rep.desktopId.trim().isNotEmpty) {
        final targetDid = rep.desktopId.trim().toLowerCase();
        for (final t in savedTargets) {
          if (t.isQingDesktop && t.desktopId.trim().toLowerCase() == targetDid) {
            matched = t;
            break;
          }
        }
      }
      if (matched == null) {
        final addrs = uniq.map((e) => e.address.trim().toLowerCase()).toSet();
        for (final t in savedTargets) {
          if (t.isQingDesktop &&
              t.endpoints.any((ep) => addrs.contains(ep.normalizedKey))) {
            matched = t;
            break;
          }
        }
      }
      if (matched == null) {
        final hosts = uniq
            .map((e) => splitHostPort(e.address).host.toLowerCase())
            .where((h) => h.isNotEmpty)
            .toSet();
        for (final t in savedTargets) {
          if (t.isQingDesktop &&
              t.endpoints.any((ep) => hosts
                  .contains(splitHostPort(ep.proxyAddr).host.toLowerCase()))) {
            matched = t;
            break;
          }
        }
      }

      final activeAddr = matched?.activeEndpoint.normalizedKey ?? '';
      final activeHost =
          splitHostPort(matched?.activeEndpoint.proxyAddr ?? '').host.toLowerCase();

      final items = uniq.map((d) {
        DiscoveredEndpointState st;
        if (matched == null) {
          st = DiscoveredEndpointState.unpaired;
        } else {
          final k = d.address.trim().toLowerCase();
          final host = splitHostPort(d.address).host.toLowerCase();
          if (k == activeAddr) {
            st = DiscoveredEndpointState.current;
          } else if (activeHost.isNotEmpty && host == activeHost) {
            st = DiscoveredEndpointState.newPort;
          } else {
            st = DiscoveredEndpointState.newIp;
          }
        }
        return DiscoveredEndpointItem(raw: d, state: st);
      }).toList()
        ..sort((a, b) {
          int rank(DiscoveredEndpointState s) => switch (s) {
                DiscoveredEndpointState.current => 0,
                DiscoveredEndpointState.newIp => 1,
                DiscoveredEndpointState.newPort => 2,
                DiscoveredEndpointState.unpaired => 3,
              };
          final r = rank(a.state).compareTo(rank(b.state));
          if (r != 0) return r;
          return a.raw.address.compareTo(b.raw.address);
        });

      result.add(GroupedDiscoveredDesktop(
        groupKey: gk,
        name: rep.name,
        desktopId: rep.desktopId,
        capturing: uniq.any((e) => e.capturing),
        matchedTarget: matched,
        endpoints: items,
      ));
    }
    return result;
  }

  /// 按 `desktopId` / `caSha256` 合并去重证书页的桌面端根 CA 列表。
  List<GroupedDesktopCert> groupDesktopCerts(
    List<DesktopCertStatus> certs,
    List<GroupedDesktopTarget> savedTargets,
  ) {
    final targetByKey = <String, GroupedDesktopTarget>{};
    for (final t in savedTargets) {
      if (t.isQingDesktop) {
        targetByKey[t.groupKey] = t;
      }
    }

    final order = <String>[];
    final buckets = <String, List<DesktopCertStatus>>{};
    for (final c in certs) {
      final gk = desktopCertGroupKey(c);
      if (!buckets.containsKey(gk)) {
        order.add(gk);
        buckets[gk] = [];
      }
      buckets[gk]!.add(c);
    }

    final out = <GroupedDesktopCert>[];
    for (final gk in order) {
      final list = buckets[gk]!;
      // 优先选择已生效或模块安装的那条记录作为主展示状态。
      final primary = list.firstWhere(
        (c) => c.effectiveInstalled,
        orElse: () => list.first,
      );
      final matched = targetByKey[gk];
      final epMap = <String, DesktopEndpoint>{};
      if (matched != null) {
        for (final ep in matched.endpoints) {
          epMap[ep.normalizedKey] = ep;
        }
      }
      for (final c in list) {
        final addr = c.proxyAddr.trim();
        if (addr.isEmpty) continue;
        epMap.putIfAbsent(
          addr.toLowerCase(),
          () => DesktopEndpoint(
            proxyAddr: addr,
            controlAddr: c.controlAddr,
          ),
        );
      }
      final activeAddr = matched?.activeEndpoint.proxyAddr.isNotEmpty == true
          ? matched!.activeEndpoint.proxyAddr
          : primary.proxyAddr;
      final endpoints = epMap.values.toList()
        ..sort((a, b) {
          final aAct = a.normalizedKey == activeAddr.trim().toLowerCase();
          final bAct = b.normalizedKey == activeAddr.trim().toLowerCase();
          if (aAct != bAct) return aAct ? -1 : 1;
          return a.proxyAddr.compareTo(b.proxyAddr);
        });
      out.add(GroupedDesktopCert(
        groupKey: gk,
        primary: primary,
        endpoints: endpoints,
        activeProxyAddr: activeAddr,
      ));
    }
    return out;
  }
}
