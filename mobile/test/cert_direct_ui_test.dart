import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:qing_mobile/core/cert_error_presenter.dart';
import 'package:qing_mobile/core/native_bridge.dart';
import 'package:qing_mobile/l10n/generated/app_localizations.dart';
import 'package:qing_mobile/pages/cert_page.dart';
import 'package:qing_mobile/state/capture_controller.dart';
import 'package:qing_mobile/state/locale_controller.dart';
import 'package:qing_mobile/widgets/cert_progress_overlay.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _nativeChannel = MethodChannel('com.qing.proxy/native');

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Map<String, dynamic> certStatusPayload;
  late List<MethodCall> recordedCalls;

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    LocaleController.updateEffectiveLocale(const Locale('zh'));
    recordedCalls = <MethodCall>[];
    certStatusPayload = <String, dynamic>{
      'release': '15',
      'sdkInt': 35,
      'rootFramework': 'KernelSU',
      'hasRoot': true,
      'moduleInstalled': false,
      'currentCAInModule': false,
      'systemInstalled': true,
      'effectiveInstalled': true,
      'effectiveVia': 'system_direct',
      'caHashFile': '72981d00.0',
      'caNotAfter': '2036-01-01',
      'sha256':
          '11223344556677889900AABBCCDDEEFF11223344556677889900AABBCCDDEEFF',
      'desktopCerts': <Map<String, dynamic>>[],
    };

    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(_nativeChannel, (call) async {
      recordedCalls.add(call);
      switch (call.method) {
        case 'getCertStatus':
          return certStatusPayload;
        case 'removeSystemCertDirect':
          return <String, dynamic>{
            'ok': true,
            'removed': 2,
            'message': '已移除直装系统证书（72981d00.0）',
          };
        default:
          return <String, dynamic>{'ok': true};
      }
    });
  });

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(_nativeChannel, null);
  });

  Future<void> pumpCertPage(WidgetTester tester, CaptureController ctrl) async {
    tester.view.physicalSize = const Size(360, 800);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(() {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
    });

    await tester.pumpWidget(
      MaterialApp(
        locale: const Locale('zh'),
        localizationsDelegates: AppLocalizations.localizationsDelegates,
        supportedLocales: AppLocalizations.supportedLocales,
        home: CertPage(ctrl: ctrl),
      ),
    );
    await tester.pumpAndSettle();
  }

  testWidgets('本机 system_direct 展示琥珀区分标签、转模块按钮与移除直装入口，并支持确认移除',
      (tester) async {
    final ctrl = CaptureController();
    addTearDown(ctrl.dispose);

    await pumpCertPage(tester, ctrl);

    expect(find.text('本机独立证书已临时直装'), findsOneWidget);
    expect(find.text('本次开机可用'), findsOneWidget);
    expect(find.byKey(const ValueKey('cert_installed_env_pill')), findsOneWidget);
    expect(find.text('Android 15 · KernelSU'), findsOneWidget);
    expect(find.text('非模块 Root 系统直装（重启失效 · SHA-256 已核验）'), findsOneWidget);
    expect(find.text('转为模块安装（永久）'), findsOneWidget);
    expect(find.text('移除直装证书'), findsOneWidget);

    await tester.tap(find.text('移除直装证书'));
    await tester.pumpAndSettle();
    expect(find.text('移除直装系统证书'), findsOneWidget);

    await tester.tap(find.widgetWithText(FilledButton, '移除直装证书'));
    await tester.pumpAndSettle();

    final rmCall = recordedCalls.firstWhere(
      (c) => c.method == 'removeSystemCertDirect',
    );
    final args = Map<String, dynamic>.from(rmCall.arguments as Map);
    expect(args['hashFile'], '72981d00.0');
    expect(
      args['sha256'],
      '11223344556677889900AABBCCDDEEFF11223344556677889900AABBCCDDEEFF',
    );
    await tester.pump(const Duration(seconds: 2));
    expect(tester.takeException(), isNull);
  });

  testWidgets('本机 system_other 展示外部/旧版标题与移除系统证书入口，兼容老版本清理',
      (tester) async {
    certStatusPayload['effectiveVia'] = 'system_other';
    final ctrl = CaptureController();
    addTearDown(ctrl.dispose);

    await pumpCertPage(tester, ctrl);

    expect(find.text('本机独立证书已生效（外部/旧版）'), findsOneWidget);
    expect(find.text('系统生效（外部）'), findsOneWidget);
    expect(find.text('外部系统级证书生效（非本模块安装 · SHA-256 已核验）'), findsOneWidget);
    expect(find.text('转为模块安装（永久）'), findsOneWidget);
    expect(find.text('移除系统证书'), findsOneWidget);
    expect(find.text('移除直装证书'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('无模块框架 Root 环境置顶推荐临时直装并折叠模块安装卡片', (tester) async {
    certStatusPayload['rootFramework'] = 'root';
    certStatusPayload['supportsModule'] = false;
    certStatusPayload['systemInstalled'] = false;
    certStatusPayload['effectiveInstalled'] = false;
    certStatusPayload['effectiveVia'] = 'none';
    final ctrl = CaptureController();
    addTearDown(ctrl.dispose);

    await pumpCertPage(tester, ctrl);

    expect(find.text('当前环境推荐'), findsOneWidget);
    expect(find.widgetWithText(FilledButton, 'Root 一键注入本机系统证书'), findsOneWidget);
    expect(find.textContaining('未检测到 Magisk / KernelSU / APatch'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('模块被禁用时展示提醒横幅', (tester) async {
    certStatusPayload['moduleInstalled'] = true;
    certStatusPayload['moduleState'] = 'disabled';
    final ctrl = CaptureController();
    addTearDown(ctrl.dispose);

    await pumpCertPage(tester, ctrl);

    expect(find.textContaining('已禁用或待卸载状态'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('桌面端证书列表在 360dp 窄屏区分 module / system_direct / system_other 零溢出',
      (tester) async {
    certStatusPayload['moduleInstalled'] = true;
    certStatusPayload['effectiveVia'] = 'module';
    certStatusPayload['currentCAInModule'] = true;
    certStatusPayload['desktopCerts'] = <Map<String, dynamic>>[
      {
        'desktopId': 'd1',
        'displayName': '工作站-模块',
        'proxyAddr': '192.168.1.10:8888',
        'caSha256': 'AA',
        'caHashFile': 'aaaa0001.0',
        'inModule': true,
        'systemInstalled': true,
        'effectiveInstalled': true,
        'effectiveVia': 'module',
      },
      {
        'desktopId': 'd2',
        'displayName': '工作站-直装',
        'proxyAddr': '192.168.1.11:8888',
        'caSha256': 'BB',
        'caHashFile': 'bbbb0002.0',
        'inModule': false,
        'systemInstalled': true,
        'effectiveInstalled': true,
        'effectiveVia': 'system_direct',
      },
      {
        'desktopId': 'd3',
        'displayName': '工作站-外部',
        'proxyAddr': '192.168.1.12:8888',
        'caSha256': 'CC',
        'caHashFile': 'cccc0003.0',
        'inModule': false,
        'systemInstalled': true,
        'effectiveInstalled': true,
        'effectiveVia': 'system_other',
      },
    ];
    final ctrl = CaptureController();
    addTearDown(ctrl.dispose);

    await pumpCertPage(tester, ctrl);

    expect(find.text('本机独立证书已生效（永久）'), findsOneWidget);
    expect(find.text('模块生效'), findsOneWidget);
    expect(find.text('系统直装（重启失效）'), findsOneWidget);
    expect(find.text('系统生效（外部）'), findsOneWidget);
    expect(find.text('加入证书模块（永久）'), findsNWidgets(2));
    expect(find.text('移除直装证书'), findsOneWidget);
    expect(find.text('移除系统证书'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  test('Root 管理器细分标识格式化与 supportsModule 缺省推断覆盖全系列分支', () {
    expect(
      formatRootFrameworkLabel('finasu', fallbackNoRoot: '未检测到 Root'),
      'FinaSU',
    );
    expect(
      formatRootFrameworkLabel('sukisu', fallbackNoRoot: '未检测到 Root'),
      'SukiSU',
    );
    expect(
      formatRootFrameworkLabel('ksun', fallbackNoRoot: '未检测到 Root'),
      'KernelSU-Next',
    );
    expect(
      formatRootFrameworkLabel('ksu', fallbackNoRoot: '未检测到 Root'),
      'KernelSU',
    );
    expect(
      formatRootFrameworkLabel('folkpatch', fallbackNoRoot: '未检测到 Root'),
      'FolkPatch',
    );
    expect(
      formatRootFrameworkLabel('apatch', fallbackNoRoot: '未检测到 Root'),
      'APatch',
    );
    expect(
      formatRootFrameworkLabel('magisk', fallbackNoRoot: '未检测到 Root'),
      'Magisk',
    );
    expect(
      formatRootFrameworkLabel('root', fallbackNoRoot: '未检测到 Root'),
      'Root',
    );

    for (final fw in ['finasu', 'sukisu', 'ksun', 'ksu', 'folkpatch', 'apatch', 'magisk']) {
      final st = CertStatus.fromMap({'rootFramework': fw, 'hasRoot': true});
      expect(st.supportsModule, isTrue);
      expect(st.moduleTargetVersion, 'v1.1.0');
    }
    expect(
      CertStatus.fromMap({'rootFramework': 'root', 'hasRoot': true}).supportsModule,
      isFalse,
    );
  });

  testWidgets('FinaSU 模块生效后在顶部主卡片展示 Android 版本与 FinaSU 胶囊且 360dp 零溢出',
      (tester) async {
    certStatusPayload['release'] = '17';
    certStatusPayload['sdkInt'] = 36;
    certStatusPayload['rootFramework'] = 'finasu';
    certStatusPayload['supportsModule'] = true;
    certStatusPayload['moduleInstalled'] = true;
    certStatusPayload['moduleState'] = 'active';
    certStatusPayload['currentCAInModule'] = true;
    certStatusPayload['systemInstalled'] = true;
    certStatusPayload['effectiveInstalled'] = true;
    certStatusPayload['effectiveVia'] = 'module';
    final ctrl = CaptureController();
    addTearDown(ctrl.dispose);

    await pumpCertPage(tester, ctrl);

    expect(find.text('本机独立证书已生效（永久）'), findsOneWidget);
    expect(find.text('永久生效'), findsOneWidget);
    expect(find.byKey(const ValueKey('cert_installed_env_pill')), findsOneWidget);
    expect(find.text('Android 17 · FinaSU'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('UAPI 冲突错误弹窗支持按需导出模块包且 360dp 零溢出', (tester) async {
    tester.view.physicalSize = const Size(360, 800);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(() {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
    });

    final prog = CertProgressController();
    addTearDown(prog.dispose);
    var exported = false;

    await tester.pumpWidget(
      MaterialApp(
        locale: const Locale('zh'),
        localizationsDelegates: AppLocalizations.localizationsDelegates,
        supportedLocales: AppLocalizations.supportedLocales,
        home: CertProgressOverlayHost(
          controller: prog,
          onExportModuleZip: () async {
            exported = true;
            return {'ok': true, 'savedPath': 'Download/qing-cert-module.zip'};
          },
          child: const Scaffold(body: SizedBox.expand()),
        ),
      ),
    );
    await tester.pumpAndSettle();

    final l10n = AppLocalizations.of(tester.element(find.byType(Scaffold)))!;
    prog.start(opType: 'flash', listenProgressStream: false);
    prog.finish(
      ok: false,
      error: resolveCertError(
        l10n,
        const {
          'errorCode': 'module_uapi_mismatch',
          'exitCode': 1,
          'canExportModule': true,
          'errorDetail': 'Error: UAPI version mismatch: kernel=0, ksud=7.',
        },
        fallbackOpType: 'flash',
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('KernelSU 版本不匹配（UAPI 冲突）'), findsOneWidget);
    expect(find.byKey(const ValueKey('cert_prog_export_zip_btn')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('cert_prog_export_zip_btn')));
    await tester.pumpAndSettle();

    expect(exported, isTrue);
    expect(find.byKey(const ValueKey('cert_prog_export_feedback')), findsOneWidget);
    expect(find.textContaining('Download/qing-cert-module.zip'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('已装临时/外部证书后刷入模块（待重启）：隐藏刷入/加入模块主按钮，展示重启转永久标签与顶部弱提示条',
      (tester) async {
    certStatusPayload['moduleInstalled'] = true;
    certStatusPayload['moduleState'] = 'pending_reboot';
    certStatusPayload['currentCAInModule'] = true;
    certStatusPayload['effectiveInstalled'] = true;
    certStatusPayload['effectiveVia'] = 'system_direct';
    certStatusPayload['desktopCerts'] = <Map<String, dynamic>>[
      {
        'desktopId': 'd1',
        'displayName': '工作站-直装待重启',
        'proxyAddr': '192.168.1.10:8888',
        'caSha256': 'AA',
        'caHashFile': 'aaaa0001.0',
        'inModule': true,
        'systemInstalled': true,
        'effectiveInstalled': true,
        'effectiveVia': 'system_direct',
      },
    ];
    final ctrl = CaptureController();
    addTearDown(ctrl.dispose);

    await pumpCertPage(tester, ctrl);

    expect(find.textContaining('方便时重启设备即可转为永久生效'), findsOneWidget);
    expect(find.text('模块已刷入 · 重启后转永久'), findsOneWidget);
    expect(find.text('已加入模块 · 重启后转永久'), findsOneWidget);
    expect(find.text('转为模块安装（永久）'), findsNothing);
    expect(find.text('加入证书模块（永久）'), findsNothing);
    expect(find.text('移除直装证书'), findsNWidgets(2));
    expect(tester.takeException(), isNull);
  });

  testWidgets('未装临时证书仅刷入模块待重启：方案一转为待重启状态卡且顶部不重复显示重启横幅，保留方案二应急',
      (tester) async {
    certStatusPayload['moduleInstalled'] = true;
    certStatusPayload['moduleState'] = 'pending_reboot';
    certStatusPayload['currentCAInModule'] = true;
    certStatusPayload['systemInstalled'] = false;
    certStatusPayload['effectiveInstalled'] = false;
    certStatusPayload['effectiveVia'] = 'none';
    final ctrl = CaptureController();
    addTearDown(ctrl.dispose);

    await pumpCertPage(tester, ctrl);

    expect(find.text('证书模块已刷入，重启设备后即可永久生效。'), findsNothing);
    expect(find.text('待重启生效'), findsOneWidget);
    expect(find.widgetWithText(FilledButton, '立即重启设备'), findsOneWidget);
    expect(find.textContaining('一键刷入证书模块'), findsNothing);
    expect(find.textContaining('免重启热追加本机 CA'), findsNothing);
    expect(find.text('Root 一键注入本机系统证书'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('模块未挂载（inactive_mount）展示重新热应用入口并触发 reapply 动作',
      (tester) async {
    certStatusPayload['moduleInstalled'] = true;
    certStatusPayload['moduleState'] = 'inactive_mount';
    certStatusPayload['currentCAInModule'] = true;
    certStatusPayload['systemInstalled'] = false;
    certStatusPayload['effectiveInstalled'] = false;
    certStatusPayload['effectiveVia'] = 'none';
    final ctrl = CaptureController();
    addTearDown(ctrl.dispose);

    await pumpCertPage(tester, ctrl);

    expect(find.text('重新热应用模块'), findsWidgets);
    expect(find.textContaining('免重启热追加本机 CA'), findsNothing);

    await tester.tap(find.text('重新热应用模块').first);
    await tester.pumpAndSettle();
    await tester.pump(const Duration(seconds: 2));
    await tester.pumpAndSettle();

    final reapplyCall = recordedCalls.firstWhere(
      (c) => c.method == 'certModuleAction',
    );
    final args = Map<String, dynamic>.from(reapplyCall.arguments as Map);
    expect(args['action'], 'reapply');
    expect(tester.takeException(), isNull);
  });
}
