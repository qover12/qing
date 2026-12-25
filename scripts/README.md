# 构建与工具脚本（`scripts/`）

本目录集中存放跨平台构建、应用打包与图标生成脚本，与产品源码（`src/`、`frontend/`、`mobile/`）解耦。

| 脚本 | 用途 |
|---|---|
| `build-frontend.sh` | 构建 `frontend/` 新前端产物到 `src/core/internal/uisrv/dist/app/`（供内核 `go:embed`） |
| `build-windows.sh` | Linux / MinGW 交叉编译 Windows GUI 可执行文件（`src/core/cmd/desktop` + `src/assets/app.rc`）并打包 zip |
| `build-macos.sh` | macOS 本地构建入口（编译 `src/core/cmd/desktop-mac` + 调用 `build-macos-app.py` 打包 `.app` 与 zip） |
| `build-macos-app.py` | 将 darwin 二进制、外置 UI 与 `src/assets/icon.icns` 组装为 `qing.app`（ad-hoc 签名 + zip） |
| `build-android-core.ps1` | 通过环境变量探测 Go 与 Android NDK，交叉编译 `libqingcore.so`（`arm64-v8a` / `x86_64`） |
| `build-android-apk.ps1` | 构建 Android APK（支持 `-Release`、`-SkipCore`、`-UseAliyunMirror`） |
| `build-magisk-zip.py` | 打包内置 Android Root 系统证书模块 `qing-cert-magisk` zip（供桌面端与 Android 端内嵌） |
| `preflight.py` | 推送与发版前统一预检门禁（版本、Magisk 包、i18n、多平台 `go vet`、Linux 测试交叉编译、前端图标/令牌/类型/lint 检查，支持 `--with-test`） |
| `check-desktop-crossplatform.py` | 校验 `cmd/desktop` 跨平台桩函数签名与符号一致性 |
| `check-i18n.py` | 校验全端 5 语种词典齐备性与占位符一致性 |
| `gen-release-meta.py` | 生成并校验多平台发布元数据 `latest.json` |
| `release-notes.py` | 组装 Release Notes 并支持 `--check` 校验多端版本号与 `CHANGELOG.md` 一致性 |
| `sync-cnb-release.py` | 同步发布产物至 CNB Release 国内直链 |
| `gen-third-party-notices.py` | 扫描并生成/校验根目录 `THIRD_PARTY_NOTICES.md` 第三方开源许可声明 |
| `gradle-aliyun-mirror.gradle` | 可选的 Gradle 国内镜像初始化脚本（按需传 `--init-script` 或 `-UseAliyunMirror`） |
| `make_icns.py` | 由 `src/assets/icon_master_1024.png`（或 `icon.ico`）生成 macOS `src/assets/icon.icns` |
| `round_mac_icon.swift` | macOS CoreGraphics 圆角遮罩工具（由 `make_icns.py` 调用） |
| `crop_png.py` | PNG 裁切放大辅助工具 |

macOS 打包链路自动化断言位于 [`tests/test_macos_packaging.py`](../tests/test_macos_packaging.py)。
