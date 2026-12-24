import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:qing_mobile/core/app_info.dart';
import 'package:qing_mobile/core/native_bridge.dart';
import 'package:qing_mobile/l10n/generated/app_localizations.dart';
import 'package:qing_mobile/pages/settings_page.dart';
import 'package:qing_mobile/state/capture_controller.dart';
import 'package:qing_mobile/state/locale_controller.dart';
import 'package:qing_mobile/state/update_controller.dart';
import 'package:qing_mobile/theme/qing_motion.dart';
import 'package:qing_mobile/theme/qing_theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

Widget _wrapApp(
  Widget home, {
  bool disableAnimations = false,
}) {
  return MaterialApp(
    locale: const Locale('zh'),
    supportedLocales: AppLocalizations.supportedLocales,
    localizationsDelegates: AppLocalizations.localizationsDelegates,
    theme: buildQingTheme(kDefaultAccentColor, Brightness.light),
    builder: (context, child) {
      final mq = MediaQuery.of(context);
      return MediaQuery(
        data: mq.copyWith(disableAnimations: disableAnimations),
        child: child ?? const SizedBox.shrink(),
      );
    },
    home: home,
  );
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    LocaleController.updateEffectiveLocale(const Locale('zh'));
  });

  testWidgets('设置页有更新时仅显示新版本红标，不再显示「可升级至xxx」副标题', (tester) async {
    final captureCtrl = CaptureController();
    final themeCtrl = ThemeController();
    final localeCtrl = LocaleController();
    final updateCtrl = UpdateController()
      ..appInfo = const AppMetadata(
        versionName: '1.0.1',
        versionCode: 2,
        packageName: 'com.qing.proxy',
        supportedAbis: ['arm64-v8a'],
        primaryAbi: 'arm64-v8a',
        androidRelease: '15',
        sdkInt: 35,
        manufacturer: 'Google',
        model: 'Pixel 9',
        signingKind: 'release',
      )
      ..infoLoaded = true
      ..lastResult = UpdateCheckResult(
        ok: true,
        currentVersion: '1.0.1',
        latestVersion: 'v2.0.0',
        hasUpdate: true,
        releaseName: 'qing v2.0.0',
        publishedAt: '2026-12-23T00:00:00Z',
        notes: 'test',
        htmlUrl: 'https://github.com/qover12/qing/releases/tag/v2.0.0',
        assets: const [],
        checkedAt: DateTime(2026, 12, 23, 12, 0),
      );

    await tester.pumpWidget(
      _wrapApp(
        SettingsPage(
          ctrl: captureCtrl,
          themeCtrl: themeCtrl,
          localeCtrl: localeCtrl,
          updateCtrl: updateCtrl,
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.scrollUntilVisible(
      find.text('关于 Qing 抓包工具'),
      200,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.pumpAndSettle();

    expect(find.text('新版本 v2.0.0'), findsOneWidget);
    expect(find.text('版本 v1.0.1 (2)'), findsOneWidget);
    expect(find.textContaining('可升级至'), findsNothing);
    expect(tester.takeException(), isNull);

    updateCtrl.dispose();
    localeCtrl.dispose();
    themeCtrl.dispose();
    captureCtrl.dispose();
  });

  testWidgets('QingPressable 按下微缩放并在松手后恢复', (tester) async {
    await tester.pumpWidget(
      _wrapApp(
        const Scaffold(
          body: Center(
            child: QingPressable(
              pressedScale: 0.92,
              child: SizedBox(width: 120, height: 48, child: Text('Press')),
            ),
          ),
        ),
      ),
    );

    final gesture = await tester.startGesture(tester.getCenter(find.text('Press')));
    await tester.pump(const Duration(milliseconds: 120));
    final downScale = tester.widget<AnimatedScale>(find.byType(AnimatedScale));
    expect(downScale.scale, 0.92);

    await gesture.up();
    await tester.pumpAndSettle();
    final upScale = tester.widget<AnimatedScale>(find.byType(AnimatedScale));
    expect(upScale.scale, 1.0);
  });

  testWidgets('showQingDialog 与 showQingSheet 正常打开并返回结果', (tester) async {
    String? dialogRes;
    String? sheetRes;

    await tester.pumpWidget(
      _wrapApp(
        Scaffold(
          body: Builder(
            builder: (ctx) => Column(
              children: [
                TextButton(
                  onPressed: () async {
                    dialogRes = await showQingDialog<String>(
                      context: ctx,
                      builder: (dCtx) => AlertDialog(
                        title: const Text('测试弹窗'),
                        actions: [
                          TextButton(
                            onPressed: () => Navigator.pop(dCtx, 'dlg_ok'),
                            child: const Text('确定'),
                          ),
                        ],
                      ),
                    );
                  },
                  child: const Text('打开弹窗'),
                ),
                TextButton(
                  onPressed: () async {
                    sheetRes = await showQingSheet<String>(
                      context: ctx,
                      showDragHandle: true,
                      builder: (sCtx) => SafeArea(
                        child: TextButton(
                          onPressed: () => Navigator.pop(sCtx, 'sheet_ok'),
                          child: const Text('关闭抽屉'),
                        ),
                      ),
                    );
                  },
                  child: const Text('打开抽屉'),
                ),
              ],
            ),
          ),
        ),
      ),
    );

    await tester.tap(find.text('打开弹窗'));
    await tester.pumpAndSettle();
    expect(find.text('测试弹窗'), findsOneWidget);
    await tester.tap(find.text('确定'));
    await tester.pumpAndSettle();
    expect(dialogRes, 'dlg_ok');

    await tester.tap(find.text('打开抽屉'));
    await tester.pumpAndSettle();
    expect(find.text('关闭抽屉'), findsOneWidget);
    await tester.tap(find.text('关闭抽屉'));
    await tester.pumpAndSettle();
    expect(sheetRes, 'sheet_ok');
    expect(tester.takeException(), isNull);
  });

  testWidgets('qingPageRoute 与 qingImageRoute 支持减少动态效果降级', (tester) async {
    await tester.pumpWidget(
      _wrapApp(
        disableAnimations: true,
        Scaffold(
          body: Builder(
            builder: (ctx) => Column(
              children: [
                TextButton(
                  onPressed: () => Navigator.of(ctx).push(
                    qingPageRoute(
                      const Scaffold(body: Text('二级页')),
                    ),
                  ),
                  child: const Text('进二级页'),
                ),
                TextButton(
                  onPressed: () => Navigator.of(ctx).push(
                    qingImageRoute(
                      const Scaffold(body: Text('预览图')),
                    ),
                  ),
                  child: const Text('进预览'),
                ),
              ],
            ),
          ),
        ),
      ),
    );

    expect(
      QingMotion.durationOf(
        tester.element(find.text('进二级页')),
        QingMotion.medium,
      ),
      Duration.zero,
    );

    await tester.tap(find.text('进二级页'));
    await tester.pumpAndSettle();
    expect(find.text('二级页'), findsOneWidget);
    Navigator.of(tester.element(find.text('二级页'))).pop();
    await tester.pumpAndSettle();

    await tester.tap(find.text('进预览'));
    await tester.pumpAndSettle();
    expect(find.text('预览图'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('qingPageRoute 返回中间帧保持实心不透明并完整横滑退出', (tester) async {
    const detailKey = ValueKey('detail_scaffold');
    await tester.pumpWidget(
      _wrapApp(
        Scaffold(
          body: Builder(
            builder: (ctx) => TextButton(
              onPressed: () => Navigator.of(ctx).push(
                qingPageRoute(
                  const Scaffold(
                    key: detailKey,
                    body: Center(child: Text('详情页')),
                  ),
                ),
              ),
              child: const Text('打开详情'),
            ),
          ),
        ),
      ),
    );

    final screenWidth =
        tester.view.physicalSize.width / tester.view.devicePixelRatio;
    await tester.tap(find.text('打开详情'));
    await tester.pumpAndSettle();
    expect(tester.getTopLeft(find.byKey(detailKey)).dx, 0.0);
    expect(
      find.ancestor(
        of: find.byKey(detailKey),
        matching: find.byType(FadeTransition),
      ),
      findsNothing,
    );

    // 触发返回，检查 t=80ms 与 t=160ms（routePop = 320ms）均处于屏幕内可见横滑状态
    Navigator.of(tester.element(find.byKey(detailKey))).pop();
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 80));
    final earlyDx = tester.getTopLeft(find.byKey(detailKey)).dx;
    expect(earlyDx, greaterThan(screenWidth * 0.08));
    expect(earlyDx, lessThan(screenWidth * 0.65));

    await tester.pump(const Duration(milliseconds: 80));
    final midDx = tester.getTopLeft(find.byKey(detailKey)).dx;
    expect(midDx, greaterThan(earlyDx));
    expect(midDx, lessThan(screenWidth));
    // 仍无 FadeTransition 包裹，确保不会出现原地淡出消失
    expect(
      find.ancestor(
        of: find.byKey(detailKey),
        matching: find.byType(FadeTransition),
      ),
      findsNothing,
    );

    await tester.pumpAndSettle();
    expect(find.byKey(detailKey), findsNothing);
    expect(find.text('打开详情'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
