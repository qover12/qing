<div align="center">

# qing

**基于 Go MITM 内核的开源跨平台 HTTP/HTTPS 抓包与网络调试工作台。**
覆盖 **Windows、macOS 与 Android**，开箱支持 HTTP/2、WebSocket、gRPC、Protobuf、Android Flutter 抓包，以及可选 AI 助手与本地 MCP 服务。

<p>
  <a href="README.md">English</a> ·
  <strong>简体中文</strong> ·
  <a href="https://github.com/qover12/qing/releases/tag/v1.3.2">下载 v1.3.2</a> ·
  <a href="https://github.com/qover12/qing/releases">全部版本</a> ·
  <a href="CHANGELOG.md">更新日志</a> ·
  <a href="https://github.com/qover12/qing/issues">问题反馈</a> ·
  <a href="LICENSE">MIT License</a>
</p>

<p>
  <img alt="Platforms" src="https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Android-2b2d34?style=flat-square">
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT-4ade80?style=flat-square"></a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/showcase/hero-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="assets/showcase/hero-light.png">
  <img alt="qing 开源跨平台 HTTP(S) 抓包调试工具" src="assets/showcase/hero-dark.png" width="100%">
</picture>

</div>

---

## 为什么选择 qing？

- **MIT 免费开源，原生轻量无套壳** — 单一 Go MITM 内核搭配轻量原生壳（Windows `WebView2` 单文件、macOS `Wails v3 / WKWebView`、Android `Flutter + Kotlin VPNService`），拒绝 Electron 内存膨胀与订阅付费墙。
- **全协议抓包与深度解码** — 原生支持 **HTTP/1.1、HTTP/2（RFC 8441）、WebSocket、SSE、gRPC（服务端反射 & `.proto`）、Protobuf 解码、SOCKS4/5**，以及内嵌 `wintun` 驱动的 **Windows TUN 透明代理**。
- **开箱即用的 Android 与 Flutter HTTPS 抓包** — 支持手机单体抓包与局域网扫码桌面协同；内置 `qing-cert-magisk` 模块（兼容 Android 8–17 及 Magisk / KernelSU / SukiSU / APatch），槽位错位双路径同时搞定 **WebView/Chrome 与新老版 Flutter（`libflutter.so`）**，并可与 Clash / Mihomo / CMFA 共存。
- **专业流量干预、对比与接口调试台** — 支持多级文件夹**重写、断点**（保留上游原始响应 / 草稿 / 最终响应快照并支持对比）、**应用级网关、镜像、Python 脚本、弱网限速、反向代理**，内置独立 **会话对比（Diff）** 窗口以及 **REST / WebSocket / gRPC** 调试台。
- **AI 调试工作区与本地 MCP Server** — 可选独立 AI 助手侧边栏（自备模型 API），支持多对话并发、绑定本地项目、`/` 技能与 `@` 文件引用、纯 Go 毫秒级解码工具，并提供本地 **MCP Server** 供外部 AI Agent 调用。
- **5 语种原生体验与无缝迁移** — 运行时零刷新切换 **简体中文、繁體中文、English、日本語、한국어**；支持直接双击打开与导入 **`.har`、`.saz`、`.chlsj`** 抓包文件。

---

## 快速下载与 30 秒上手

前往 **[GitHub Releases](https://github.com/qover12/qing/releases)**（当前最新：**[v1.3.2](https://github.com/qover12/qing/releases/tag/v1.3.2)**）下载对应平台预构建包，并可对照 `SHA256SUMS.txt` 校验文件完整性：

| 平台 | 发布包 | 使用说明 |
|---|---|---|
| **Windows (x64)** | `qing-v*-windows-amd64.zip` | 解压即运行 `qing.exe`（Windows 10/11 通常已预装 WebView2；内嵌 `wintun` 免手动下载驱动） |
| **macOS (Apple Silicon / Intel)** | `qing-*-mac-arm64.zip` / `qing-*-mac-amd64.zip` | 解压后拖入 `/Applications`（当前为未公证开源 CI 构建，首次放行见下方命令） |
| **Android (真机 / 模拟器)** | `qing-v*-android-arm64-v8a.apk` / `*-x86_64.apk` | 正式签名包；支持手机独立 VPN 抓包或局域网扫码与桌面端协同 |

> **30 秒上手**：启动 **qing** → 一键安装本机动态生成的根 CA 证书（Windows / macOS 钥匙串、iOS 扫码 `.mobileconfig` 或 Android `qing-cert-magisk`）→ 开启 **系统代理** 或 **TUN 透明抓包**，即可开始实时抓包分析。
>
> **macOS 首次运行提示**：当前 CI 交叉编译的 macOS 构建未进行 Apple 签名与公证，若首次打开遇 Gatekeeper 提示「已损坏」或「无法验证开发者」，在终端执行以下命令后重新打开即可：
> ```bash
> xattr -cr /Applications/qing.app
> ```

---

## 界面预览

<!-- 在 GitHub 网页编辑本 README 时，直接将 dist/showcase/qing-showcase-1080p.mp4 拖入此处即可替换为 GitHub 原生视频播放器 -->
<!-- 暂未补充视频链接，先注释隐藏；补齐后取消注释即可恢复
<p align="center">
  <a href="https://qover12.github.io/qing/#video">
    <img alt="qing 演示视频封面" src="assets/showcase/video-poster.png" width="100%">
  </a>
</p>
-->

| 实时 HTTPS 解密与结构化检视 | 多端协同与 Android Flutter 抓包 |
| :---: | :---: |
| <img alt="实时 HTTPS 抓包与详情检视" src="assets/showcase/capture-inspect.png" width="100%"> | <img alt="多端协同与 Android Flutter 抓包" src="assets/showcase/mobile-collab-flutter.png" width="100%"> |

<p align="center">
  <img alt="深浅双主题与流量统计报表" src="assets/showcase/themes-appearance.png" width="100%">
</p>

<details>
<summary>展开查看核心操作动态预览（GIF）</summary>

| 实时抓包与详情检视 | 证书与多端协同 | 主题切换与流量统计 |
| :---: | :---: | :---: |
| <img alt="实时抓包动图" src="assets/showcase/demo-capture-inspect.gif" width="100%"> | <img alt="证书与多端协同动图" src="assets/showcase/demo-mobile-cert.gif" width="100%"> | <img alt="主题切换与统计动图" src="assets/showcase/demo-theme-stats.gif" width="100%"> |

</details>

---

## 完整能力一览

| 模块 | 说明 |
|---|---|
| **抓包内核与协议** | HTTP/1.1、HTTP/2（RFC 8441 Extended CONNECT）、WebSocket、SSE、gRPC、SOCKS4/5、UDP/QUIC 回落、Windows TUN 透明代理（内嵌 `wintun` 与异常路由自动回滚）、智能绕过本机第三方 TUN（`tun_bypass`）、可配置内存 DNS 缓存 |
| **证书与 SSL 治理** | 首次启动动态生成本机专属根 CA 与 RSA-2048 叶子私钥预生成池；Windows/macOS 一键信任；iOS `.mobileconfig` 描述文件与 `/cert` 扫码引导页；Android `qing-cert-magisk` 模块；TLS Pinning 自动降级直通与独立 `/ssl-autobypass` 管理窗口 |
| **解码与会话对比** | 自动解压 gzip / deflate / **brotli**；JSON 折叠、Hex、Protobuf（支持 `.proto` 与 gRPC 反射）、图片预览、结构化 KV 表格、15 套代码配色（CodeMirror 6 + highlight.js）；独立 5 维度 **会话对比（Diff）** 窗口 |
| **流量干预引擎** | **重写**、**断点**（挂起/修改/超时/中止自动保留原始响应与草稿快照并支持视图对比）、**应用级网关**（L4/L7 按进程名/包名匹配）、**镜像**（域名映射）、**Python 脚本**、**弱网限速**、**反向代理**；全站支持任意深度规则文件夹与实时拖拽排序 |
| **接口调试工作台** | 内置 **REST、WebSocket、gRPC** 调试客户端；支持集合、环境变量与动态变量、Cookie Jar、以及 cURL / Postman / OpenAPI / HAR 导入导出 |
| **检索、历史与格式** | 多条件组合筛选；会话按批次自动归档、重命名、星标；支持桌面端外部双击打开与导入/导出 **`.har`、`.saz`、`.chlsj`** 文件 |
| **多端协同与生态** | 局域网扫码配对（128-bit `pairToken` 鉴权）、跨平台桌面设备分组识别；Android 端支持单体抓包与协同切换，兼容 Clash / Mihomo / CMFA 共存与应用元信息同步 |
| **AI 助手与 MCP** | 多对话并发与本地项目工作区侧边栏、`/` 技能与 `@` 文件引用、交互式提问卡片、纯 Go 内置解码工具（Base64 / JWT / 时间戳 / 压缩流），以及本地 MCP Server |
| **外观与多语言** | **简体中文、繁體中文、English、日本語、한국어** 5 语种实时切换；深/浅/跟随系统主题与实时强调色、自定义快捷操作栏与全局快捷键、macOS 原生菜单栏、应用内多源镜像直下更新 |

---

## 证书与 Flutter 抓包适用范围

- **Windows / macOS 桌面端**：内置一键安装本机根 CA，覆盖常规浏览器与桌面应用（Windows 另支持 TUN 透明代理，可接管不走系统代理的进程）。
- **Android 常规 App / 浏览器**：支持 Android 8.0+，提供用户证书导出（适用于信任用户 CA 的应用或调试包），或通过内置 `qing-cert-magisk` 写入系统信任区。
- **Android Flutter 应用抓包**：
  - **系统与 Root 环境**：支持 **Android 8.0–17（API 26–37）**，兼容 **Magisk、KernelSU、SukiSU、APatch**（`post-fs-data` 无痕挂载、零后台常驻、支持热更新；Android 14–17 走 `/system` + `/apex` 槽位错位双路径，Android 8–13 自动回退 `/system/etc/security/cacerts`）。
  - **流量接管要求**：Dart/Flutter 默认不走系统 HTTP 代理，需通过 VPN/TUN 模式接管流量（使用 `qing` Android 端内置 VPNService，或配合 Clash / Mihomo / CMFA 的 TUN + `fake-ip` 模式），并关闭系统「私人 DNS」。
  - **边界说明**：未 Root 设备上启用强制证书固定（Certificate Pinning）或不信任用户 CA 的 Release 应用无法仅靠证书解密；对 Pinning 站点，工具支持自动降级直连以避免断网。

---

## 平台与模块成熟度

| 端 / 模块 | 目录 | 技术栈 | 当前状态 |
|---|---|---|---|
| **核心引擎** | `src/core/` | Go 1.26+（CI 1.27.x）· HTTP/1.1 · HTTP/2 (RFC 8441) · WebSocket · SSE · gRPC · SOCKS5 · MCP | 稳定可用 |
| **Windows 桌面端** | `src/core/cmd/desktop/` | WebView2 (CGO) + 内嵌前端（单文件 `qing.exe`） | 稳定可用 |
| **macOS 桌面端** | `src/core/cmd/desktop-mac/` | Wails v3 + WKWebView（`purego` 无 CGO，`.app` 包） | 可用（未签名/未公证，首次需手动放行） |
| **Android 客户端** | `mobile/` | Flutter + Kotlin VPNService + `libqingcore.so`（单体抓包 + 桌面协同） | 可用 / 持续演进 |
| **渐进式新前端** | `frontend/` | Vite + Svelte 5 (Runes) + TypeScript（按页面渐进迁移，当前含 `/qr`） | 渐进迁移中 |

---

<details>
<summary><strong>从源码构建与项目目录结构</strong>（面向开发者与贡献者）</summary>

### 前置环境

- **Go 1.26+**（`src/core/go.mod` 最低要求；CI 与正式发布构建使用 **Go 1.27.x**）
- **Node.js 22+**（构建 `frontend/` 新前端与更新图标 Sprite；不构建前端时已迁移路由会自动回退到内置前端）
- **Windows**：MinGW-w64 (`gcc`) + WebView2 Runtime；请将仓库置于**纯英文路径**下，避免 CGO 与 Flutter 构建异常
- **macOS**：无需 CGO（`purego` 模式支持任意 OS 交叉编译），打包 `.app` 需要 Python 3
- **Android**：Flutter SDK + JDK 17/21 + Android SDK & NDK

> **重要提示**：所有 `go build` / `go test` / `go vet` 命令**必须携带 `-tags http2legacy`**，以保持 `x/net` 原生 HTTP/2 实现并确保 RFC 8441（HTTP/2 上的 WebSocket）正常工作。

### 构建命令

```bash
# 1. 构建渐进式新前端（可选）
cd frontend && npm ci && npm run build && cd ..

# 2. 运行 Go 单元测试
cd src/core
go test -tags http2legacy ./internal/...

# 3. 构建 Windows 桌面端（本机 MinGW）
CGO_ENABLED=0 go build -tags http2legacy -o ../../dist/qingcore.exe ./cmd/core
CGO_ENABLED=1 go build -tags http2legacy -ldflags "-H windowsgui -s -w" -o ../../dist/qing.exe ./cmd/desktop
# 或在 Linux 下交叉编译打包：./scripts/build-windows.sh

# 4. 构建 macOS .app（purego 无 CGO，支持任意 OS 交叉编译）
GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 go build -tags "http2legacy purego" -o ../../dist/qing ./cmd/desktop-mac
GOOS=darwin GOARCH=amd64 CGO_ENABLED=0 go build -tags "http2legacy purego" -o ../../dist/qing-amd64 ./cmd/desktop-mac
python3 ../../scripts/build-macos-app.py --binary ../../dist/qing --arch arm64 --out ../../dist --version 1.3.2
# 或 macOS 本机一键构建打包：./scripts/build-macos.sh
```

```powershell
# 5. 编译 Go Android 动态库 + 构建 Release APK（国内网络可附加 -UseAliyunMirror）
pwsh -File scripts/build-android-apk.ps1 -Release
```

### 架构与目录结构

```text
src/
  core/                      # Go 模块（module qing/core）
    cmd/desktop/             #   Windows 桌面壳（WebView2、多窗口、单实例）
    cmd/desktop-mac/         #   macOS 桌面壳（Wails v3 purego 无 CGO）
    cmd/androidlib/          #   Android c-shared 内核库（libqingcore.so）
    cmd/core/                #   无窗口内核（自动化测试 / 无头模式）
    internal/proxy/          #   MITM 抓包内核、重写/断点/网关/镜像/脚本/限速引擎
    internal/uisrv/          #   管理 API、SSE 流式推送与内嵌 UI（index.html + web/{css,js}）
    internal/certmgr/        #   根 CA 与叶子证书动态签发
    internal/rest|history|ai|mcpsrv|socks5|tun|tunbridge|sysops|sysnet|sysproc/
  third_party/webview_go/    # 打过补丁的 WebView2 Go 绑定（由 go.mod replace 指向）
  assets/                    # 应用图标与 Windows 资源定义（app.rc、icon.ico、icon.icns）
assets/icons/                # 全站 SVG 图标源（Google Material Symbols Outlined，Apache-2.0）
frontend/                    # 渐进式 Svelte 5 + Vite 新前端（输出至 src/core/internal/uisrv/dist/app/）
i18n/                        # 5 语种国际化单一真源词典
mobile/                      # Flutter + Kotlin Android 客户端
scripts/                     # 跨平台构建、打包与前置校验脚本
tests/                       # Playwright E2E 回归套件与 macOS 打包断言
tools/                       # 前端设计令牌与样式一致性检查工具
```

完整开发约定与预检清单见 [CONTRIBUTING.md](CONTRIBUTING.md)。

</details>

---

## 安全与免责声明

本工具为**中间人（MITM）抓包代理**：解密 HTTPS 需要在受信任设备上安装本机动态生成的根 CA 证书，并按需修改系统代理或 TUN 路由配置。
**请仅在你本人拥有或已获明确书面授权的设备、应用与网络流量上使用。** 严禁用于未授权流量拦截、窃听或规避安全机制。安全模型与漏洞私密上报方式见 [SECURITY.md](SECURITY.md)。

> 生态兼容说明：本项目支持与 Clash / Mihomo / CMFA 协同或共存，但与上述项目无任何官方关联或背书。

## 社区与开源许可

- 使用交流、抓包排障或功能建议，欢迎在仓库 **Discussions** 标签页交流或提交 **[Issue](https://github.com/qover12/qing/issues)**。
- 欢迎提交 Pull Request，参与方式见 **[CONTRIBUTING.md](CONTRIBUTING.md)**。
- 本项目基于 **[MIT License](LICENSE)** 开源；内嵌及引用的第三方组件许可详见 **[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)**。
