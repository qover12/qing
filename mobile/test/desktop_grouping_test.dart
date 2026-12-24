import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:qing_mobile/core/desktop_grouping.dart';
import 'package:qing_mobile/core/native_bridge.dart';

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
  });

  test('groups profiles with same desktopId into one target with multiple endpoints', () async {
    final store = DesktopEndpointStore();
    await store.ensureLoaded();

    final p1 = const DesktopProfile(
      id: 'p1',
      desktopId: 'dt-abc',
      proxyAddr: '192.168.1.10:9000',
      controlAddr: '192.168.1.10:9001',
      defaultName: 'Office-PC',
      caSha256: 'sha111',
      lastUsedAt: 200,
    );
    final p2 = const DesktopProfile(
      id: 'p2',
      desktopId: 'dt-abc',
      proxyAddr: '192.168.31.5:9000',
      controlAddr: '192.168.31.5:9001',
      defaultName: 'Office-PC',
      caSha256: 'sha111',
      lastUsedAt: 100,
    );
    final ext = const DesktopProfile(
      id: 'ext1',
      kind: 'generic',
      proxyType: 'socks5',
      proxyAddr: '127.0.0.1:1080',
      defaultName: 'Local-SOCKS',
    );

    final groups = store.groupDesktops([p1, p2, ext], activeDesktopId: 'p1');
    expect(groups.length, 2);
    expect(groups[0].displayName, 'Office-PC');
    expect(groups[0].endpoints.length, 2);
    expect(groups[0].extraEndpointCount, 1);
    expect(groups[0].activeEndpoint.proxyAddr, '192.168.1.10:9000');
    expect(groups[1].isQingDesktop, isFalse);
  });

  test('persists endpoint labels and removes backup endpoint cleanly', () async {
    final store = DesktopEndpointStore();
    await store.ensureLoaded();
    await store.recordEndpoint(
      'did:dt-abc',
      proxyAddr: '192.168.1.10:9000',
      label: '有线',
    );
    await store.recordEndpoint(
      'did:dt-abc',
      proxyAddr: '192.168.1.10:9002',
      label: '调试端口',
    );

    final list = store.endpointsFor('did:dt-abc');
    expect(list.length, 2);
    expect(list.firstWhere((e) => e.proxyAddr == '192.168.1.10:9002').label, '调试端口');

    await store.setEndpointLabel('did:dt-abc', '192.168.1.10:9000', '公司 Wi-Fi');
    expect(
      store.endpointsFor('did:dt-abc').firstWhere((e) => e.proxyAddr == '192.168.1.10:9000').label,
      '公司 Wi-Fi',
    );

    await store.removeEndpoint('did:dt-abc', '192.168.1.10:9002');
    expect(store.endpointsFor('did:dt-abc').length, 1);
  });

  test('groups discovered endpoints and distinguishes current, newIp, and newPort', () async {
    final store = DesktopEndpointStore();
    await store.ensureLoaded();

    final saved = store.groupDesktops([
      const DesktopProfile(
        id: 'p1',
        desktopId: 'dt-abc',
        proxyAddr: '192.168.1.10:9000',
        defaultName: 'Office-PC',
      ),
    ], activeDesktopId: 'p1');

    final discovered = [
      const DiscoveredDesktop(
        host: '192.168.1.10',
        proxyPort: 9000,
        uiPort: 9001,
        name: 'Office-PC',
        desktopId: 'dt-abc',
        capturing: true,
      ),
      const DiscoveredDesktop(
        host: '192.168.1.10',
        proxyPort: 9002,
        uiPort: 9001,
        name: 'Office-PC',
        desktopId: 'dt-abc',
        capturing: false,
      ),
      const DiscoveredDesktop(
        host: '192.168.31.8',
        proxyPort: 9000,
        uiPort: 9001,
        name: 'Office-PC',
        desktopId: 'dt-abc',
        capturing: true,
      ),
    ];

    final grouped = store.groupDiscovered(discovered, saved);
    expect(grouped.length, 1);
    final eps = grouped.first.endpoints;
    expect(eps.length, 3);
    expect(eps.firstWhere((e) => e.raw.address == '192.168.1.10:9000').state, DiscoveredEndpointState.current);
    expect(eps.firstWhere((e) => e.raw.address == '192.168.1.10:9002').state, DiscoveredEndpointState.newPort);
    expect(eps.firstWhere((e) => e.raw.address == '192.168.31.8:9000').state, DiscoveredEndpointState.newIp);
  });

  test('deduplicates desktop certs sharing same desktopId or CA fingerprint', () async {
    final store = DesktopEndpointStore();
    await store.ensureLoaded();

    final certs = [
      const DesktopCertStatus(
        desktopId: 'dt-abc',
        displayName: 'Office-PC',
        proxyAddr: '192.168.1.10:9000',
        caSha256: 'sha111',
        inModule: true,
        effectiveInstalled: true,
        effectiveVia: 'module',
      ),
      const DesktopCertStatus(
        desktopId: 'dt-abc',
        displayName: 'Office-PC',
        proxyAddr: '192.168.31.5:9000',
        caSha256: 'sha111',
        inModule: true,
        effectiveInstalled: true,
        effectiveVia: 'module',
      ),
    ];
    final grouped = store.groupDesktopCerts(certs, const []);
    expect(grouped.length, 1);
    expect(grouped.first.endpoints.length, 2);
    expect(grouped.first.extraEndpointCount, 1);
  });

  test('merges same IP:port Qing desktop with plain HTTP external proxy and inherits alias', () async {
    final store = DesktopEndpointStore();
    await store.ensureLoaded();

    final qing = const DesktopProfile(
      id: 'q1',
      desktopId: 'dt-home',
      proxyAddr: '192.168.31.103:8888',
      controlAddr: '192.168.31.103:9001',
      defaultName: 'DESKTOP-PO0RPAF',
      kind: 'qing',
      lastUsedAt: 300,
    );
    final plainExt = const DesktopProfile(
      id: 'e1',
      proxyAddr: 'http://192.168.31.103:8888/',
      defaultName: '192.168.31.103:8888',
      customName: '家里电脑',
      kind: 'generic',
      proxyType: 'http',
      lastUsedAt: 200,
    );
    final qingNoId = const DesktopProfile(
      id: 'q2',
      proxyAddr: '[::ffff:192.168.31.103]:8888',
      defaultName: 'Old-Home',
      kind: 'qing',
      lastUsedAt: 100,
    );

    final groups = store.groupDesktops([qing, plainExt, qingNoId], activeDesktopId: 'e1');
    expect(groups.length, 1);
    expect(groups.first.isQingDesktop, isTrue);
    expect(groups.first.activeProfile.id, 'q1');
    expect(groups.first.displayName, '家里电脑');
    expect(groups.first.isGroupActive, isTrue);
    expect(groups.first.endpoints.length, 1);
  });

  test('keeps authenticated or SOCKS5 external proxy separate from Qing desktop on same IP:port', () async {
    final store = DesktopEndpointStore();
    await store.ensureLoaded();

    final qing = const DesktopProfile(
      id: 'q1',
      desktopId: 'dt-office',
      proxyAddr: '10.10.0.88:8888',
      defaultName: 'Office-PC',
      kind: 'qing',
    );
    final authHttp = const DesktopProfile(
      id: 'e-auth',
      proxyAddr: '10.10.0.88:8888',
      defaultName: 'Auth-HTTP',
      kind: 'generic',
      proxyType: 'http',
      username: 'alice',
    );
    final socks = const DesktopProfile(
      id: 'e-socks',
      proxyAddr: '10.10.0.88:8888',
      defaultName: 'Local-SOCKS',
      kind: 'generic',
      proxyType: 'socks5',
    );

    final groups = store.groupDesktops([qing, authHttp, socks], activeDesktopId: 'q1');
    expect(groups.length, 3);
  });

  test('normalizes proxy addresses and avoids misclassifying legacy Qing records as generic', () {
    expect(normalizeProxyAddrKey('HTTP://192.168.31.103:8888/path?a=1'), '192.168.31.103:8888');
    expect(normalizeProxyAddrKey('user:pass@192.168.31.103:8888'), '192.168.31.103:8888');
    expect(normalizeProxyAddrKey('[::ffff:192.168.31.103]:8888'), '192.168.31.103:8888');

    final legacyQing = DesktopProfile.fromMap({
      'id': 'legacy-1',
      'proxyAddr': '192.168.31.103:8888',
      'defaultName': '家里电脑',
    });
    expect(legacyQing.isQingDesktop, isTrue);

    final legacySocks = DesktopProfile.fromMap({
      'id': 'legacy-2',
      'proxyAddr': '127.0.0.1:1080',
      'proxyType': 'socks5',
    });
    expect(legacySocks.isQingDesktop, isFalse);

    final legacyAuth = DesktopProfile.fromMap({
      'id': 'legacy-3',
      'proxyAddr': '10.0.0.2:8080',
      'username': 'bob',
    });
    expect(legacyAuth.isQingDesktop, isFalse);
  });
}
