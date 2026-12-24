import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:qing_mobile/core/cert_error_presenter.dart';
import 'package:qing_mobile/l10n/generated/app_localizations.dart';
import 'package:qing_mobile/state/locale_controller.dart';
import 'package:qing_mobile/widgets/cert_progress_overlay.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() {
    LocaleController.updateEffectiveLocale(const Locale('zh'));
  });

  Widget buildApp(CertProgressController ctrl) {
    return MaterialApp(
      locale: const Locale('zh'),
      localizationsDelegates: AppLocalizations.localizationsDelegates,
      supportedLocales: AppLocalizations.supportedLocales,
      builder: (context, child) => CertProgressOverlayHost(
        controller: ctrl,
        child: child ?? const SizedBox.shrink(),
      ),
      home: const Scaffold(
        body: Center(child: Text('Underlying Page')),
      ),
    );
  }

  test('resolveCertError maps every structured error code to distinct reason and hint', () async {
    final l10n = await AppLocalizations.delegate.load(const Locale('zh'));
    final codes = [
      'root_not_found',
      'root_denied',
      'root_exec_failed',
      'desktop_addr_empty',
      'desktop_timeout',
      'desktop_unreachable',
      'desktop_http_401_403',
      'desktop_http_404',
      'desktop_http_5xx',
      'desktop_http_other',
      'desktop_invalid_pem',
      'module_pack_failed',
      'module_invalid_ca',
      'module_no_space',
      'module_read_only',
      'module_api_unsupported',
      'module_zip_corrupt',
      'module_pending_reboot',
      'module_perm_denied',
      'module_flash_failed',
      'module_not_installed',
      'module_bad_action',
      'hot_invalid_hash',
      'hot_src_missing',
      'hot_invalid_pem',
      'hot_write_failed',
      'hot_slot_exhausted',
      'hot_lock_busy',
      'hot_mount_failed',
      'hot_script_error',
    ];
    for (final code in codes) {
      final info = resolveCertError(l10n, {
        'ok': false,
        'errorCode': code,
        'exitCode': 8,
        'errorDetail': 'sample raw log',
      });
      expect(info.code, code);
      expect(info.title, isNotEmpty, reason: 'missing title for $code');
      expect(info.hint, isNotEmpty, reason: 'missing hint for $code');
      expect(info.detail, contains('sample raw log'));
      expect(info.isManualFallback, isFalse);
    }

    final manual = resolveCertError(l10n, {
      'ok': false,
      'manualFallback': true,
      'errorCode': 'module_no_cli',
      'savedPath': 'Download/qing-cert-module.zip',
    });
    expect(manual.isManualFallback, isTrue);
    expect(manual.title, '需手动刷入模块');
    expect(manual.hint, contains('Download/qing-cert-module.zip'));
  });

  testWidgets('collapses on outside tap, drags freely, re-expands, and auto-dismisses on success', (tester) async {
    final ctrl = CertProgressController();
    addTearDown(ctrl.dispose);

    await tester.pumpWidget(buildApp(ctrl));
    expect(find.byKey(const ValueKey('cert_prog_scrim')), findsNothing);

    ctrl.start(
      opType: 'flash',
      stage: 'pack_module',
      progress: 0.44,
      listenProgressStream: false,
    );
    await tester.pumpAndSettle();

    expect(find.text('正在刷入证书模块'), findsOneWidget);
    expect(find.text('正在打包证书模块…'), findsOneWidget);
    expect(find.text('44%'), findsOneWidget);

    await tester.tapAt(const Offset(12, 12));
    await tester.pumpAndSettle();

    final pillFinder = find.byKey(const ValueKey('cert_prog_floating_pill'));
    expect(pillFinder, findsOneWidget);
    expect(find.text('刷入模块 · 44%'), findsOneWidget);

    ctrl.update(stage: 'flash_module', progress: 0.72, detail: '- Android 14 (API 34)');
    await tester.pump();
    expect(find.text('刷入模块 · 72%'), findsOneWidget);

    final before = tester.getTopLeft(pillFinder);
    await tester.drag(pillFinder, const Offset(-140, -180));
    await tester.pumpAndSettle();
    final after = tester.getTopLeft(pillFinder);
    expect((after.dx - before.dx).abs(), greaterThan(100));
    expect((after.dy - before.dy).abs(), greaterThan(120));

    await tester.tap(pillFinder);
    await tester.pumpAndSettle();
    expect(find.text('正在刷入证书模块'), findsOneWidget);
    expect(find.text('- Android 14 (API 34)'), findsOneWidget);

    ctrl.finish(ok: true, message: '已刷入模块');
    await tester.pump();
    expect(find.text('操作完成'), findsOneWidget);
    expect(find.text('已刷入模块'), findsOneWidget);
    await tester.pump(const Duration(milliseconds: 950));
    await tester.pumpAndSettle();
    expect(ctrl.active, isFalse);
    expect(find.byKey(const ValueKey('cert_prog_scrim')), findsNothing);
  });

  testWidgets('failure stays open with hint, collapsible raw details, copy button, and manual close', (tester) async {
    String copiedText = '';
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') {
        final args = Map<String, dynamic>.from(call.arguments as Map);
        copiedText = (args['text'] as String?) ?? '';
      }
      return null;
    });
    addTearDown(() {
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(SystemChannels.platform, null);
    });

    final l10n = await AppLocalizations.delegate.load(const Locale('zh'));
    final ctrl = CertProgressController();
    addTearDown(ctrl.dispose);

    await tester.pumpWidget(buildApp(ctrl));

    ctrl.start(
      opType: 'hot_update',
      stage: 'hot_mount',
      progress: 0.75,
      listenProgressStream: false,
    );
    await tester.pumpAndSettle();

    final errInfo = resolveCertError(l10n, {
      'ok': false,
      'errorCode': 'hot_lock_busy',
      'exitCode': 8,
      'errorDetail': 'error=busy',
    });
    ctrl.finish(ok: false, error: errInfo);
    await tester.pumpAndSettle();

    // 等待超过 3 秒，确认失败态不会自动关闭
    await tester.pump(const Duration(seconds: 4));
    expect(ctrl.active, isTrue);
    expect(find.text('证书模块正忙（锁冲突）'), findsOneWidget);
    expect(find.textContaining('残留了旧锁文件'), findsOneWidget);

    // 原始详情默认折叠，点击展开后显示退出码与原始输出
    expect(find.textContaining('error=busy'), findsNothing);
    await tester.tap(find.byKey(const ValueKey('cert_prog_details_toggle')));
    await tester.pumpAndSettle();
    expect(find.textContaining('退出码：8'), findsOneWidget);
    expect(find.textContaining('error=busy'), findsOneWidget);

    // 复制日志
    await tester.tap(find.byKey(const ValueKey('cert_prog_copy_btn')));
    await tester.pump();
    expect(copiedText, contains('证书模块正忙（锁冲突）'));
    expect(copiedText, contains('error=busy'));
    expect(find.text('已复制'), findsOneWidget);

    // 点击空白处收起为持续停留的错误浮窗，再点击展开并手动关闭
    await tester.tapAt(const Offset(12, 12));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('cert_prog_floating_pill')), findsOneWidget);
    await tester.pump(const Duration(seconds: 4));
    expect(ctrl.active, isTrue);

    await tester.tap(find.byKey(const ValueKey('cert_prog_floating_pill')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('cert_prog_close_btn')));
    await tester.pumpAndSettle();
    expect(ctrl.active, isFalse);
  });

  testWidgets('manual fallback renders amber guidance with saved zip path', (tester) async {
    final l10n = await AppLocalizations.delegate.load(const Locale('zh'));
    final ctrl = CertProgressController();
    addTearDown(ctrl.dispose);

    await tester.pumpWidget(buildApp(ctrl));

    ctrl.start(opType: 'flash', stage: 'flash_module', progress: 0.9, listenProgressStream: false);
    await tester.pumpAndSettle();

    final info = resolveCertError(l10n, {
      'ok': false,
      'manualFallback': true,
      'errorCode': 'module_no_cli',
      'savedPath': 'Download/qing-cert-module.zip',
    });
    ctrl.finish(ok: false, error: info);
    await tester.pumpAndSettle();

    expect(find.text('需手动刷入模块'), findsOneWidget);
    expect(find.textContaining('Download/qing-cert-module.zip'), findsOneWidget);
    await tester.pump(const Duration(seconds: 3));
    expect(ctrl.active, isTrue);
  });
}
