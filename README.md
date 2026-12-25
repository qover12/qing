<div align="center">

# qing

**Open-source, cross-platform HTTP/HTTPS MITM proxy & network debugging workbench powered by Go.**
Inspect, intercept, diff, and debug HTTP/2, WebSocket, gRPC, Protobuf, and Android Flutter traffic across **Windows, macOS, and Android** — with built-in AI & MCP support.

<p>
  <strong>English</strong> ·
  <a href="README_ZH.md">简体中文</a> ·
  <a href="https://github.com/qover12/qing/releases/tag/v1.3.2">Download v1.3.2</a> ·
  <a href="https://github.com/qover12/qing/releases">All Releases</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="https://github.com/qover12/qing/issues">Issues</a> ·
  <a href="LICENSE">MIT License</a>
</p>

<p>
  <img alt="Platforms" src="https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Android-2b2d34?style=flat-square">
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT-4ade80?style=flat-square"></a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/showcase/hero-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="assets/showcase/hero-light.png">
  <img alt="qing cross-platform HTTP(S) traffic inspector" src="assets/showcase/hero-dark.png" width="100%">
</picture>

</div>

---

## Why qing?

- **MIT Open-Source & Native Speed** — Built on a single Go MITM core with lightweight native shells (`WebView2` on Windows, `Wails v3 / WKWebView` on macOS, `Flutter + Kotlin VPNService` on Android). No Electron overhead and no paywall.
- **Full-Stack Protocol Support** — Decrypt and inspect **HTTP/1.1, HTTP/2 (RFC 8441), WebSocket, SSE, gRPC (Server Reflection & `.proto`), Protobuf, SOCKS4/5**, plus **Windows TUN** transparent capture with embedded `wintun`.
- **Android & Flutter HTTPS Capture Out of the Box** — Capture on-device or pair with desktop via LAN QR code. Ships with `qing-cert-magisk` (Android 8–17, Magisk / KernelSU / SukiSU / APatch) using dual-path slot offset for **WebView/Chrome and legacy/modern Flutter (`libflutter.so`)**, plus coexistence with Clash / Mihomo / CMFA.
- **Powerful Traffic Interception & Diffing** — Nested-folder **Rewrite, Breakpoint** (with original / unsaved draft / final response snapshot switching & diff), **App-level Gateway, Mirror, Python Scripting, Throttling, Reverse Proxy**, standalone **Session Diff** window, and built-in **REST / WebSocket / gRPC** clients.
- **Optional AI Debugging Assistant & MCP Server** — Bring-your-own-API multi-conversation AI sidebar with local project context, `/` Skills, `@` workspace file references, pure-Go instant decoders (Base64 / JWT / timestamps / compressed streams), and a local **MCP Server** for external AI agents.
- **5-Language Native UI & Easy Migration** — Zero-reload switching across **简体中文, 繁體中文, English, 日本語, 한국어**; double-click or import `.har`, `.saz`, and `.chlsj` capture archives directly.

---

## Quick Download & Start

Grab the latest prebuilt binaries from **[GitHub Releases](https://github.com/qover12/qing/releases)** (current: **[v1.3.2](https://github.com/qover12/qing/releases/tag/v1.3.2)**) and verify integrity against `SHA256SUMS.txt`:

| Platform | Artifact | Notes |
|---|---|---|
| **Windows (x64)** | `qing-v*-windows-amd64.zip` | Extract and run `qing.exe` (uses built-in WebView2 on Windows 10/11; includes embedded `wintun` for TUN mode) |
| **macOS (Apple Silicon / Intel)** | `qing-*-mac-arm64.zip` / `qing-*-mac-amd64.zip` | Drag `qing.app` to `/Applications` (unsigned CI build — see Gatekeeper tip below) |
| **Android (Phone / Emulator)** | `qing-v*-android-arm64-v8a.apk` / `*-x86_64.apk` | Signed release APK; works standalone via VPNService or paired with desktop over LAN |

> **30-Second Start**: Launch **qing** → install the locally generated Root CA in one click (Windows / macOS Keychain, iOS `.mobileconfig` via QR, or Android `qing-cert-magisk`) → toggle **System Proxy** or **TUN** to start inspecting traffic immediately.
>
> **macOS Gatekeeper Note**: CI cross-compiled macOS builds are currently unsigned and unnotarized. If macOS blocks the first launch, run:
> ```bash
> xattr -cr /Applications/qing.app
> ```

---

## Visual Showcase

<!-- Drag dist/showcase/qing-showcase-1080p.mp4 into GitHub's web README editor to embed the native video player -->
<!-- Video link not ready yet; uncomment once the demo video is published
<p align="center">
  <a href="https://qover12.github.io/qing/#video">
    <img alt="qing demo video cover" src="assets/showcase/video-poster.png" width="100%">
  </a>
</p>
-->

| Real-Time HTTPS Capture & Inspection | Multi-Device Collab & Android Flutter |
| :---: | :---: |
| <img alt="Real-time HTTPS capture and inspection" src="assets/showcase/capture-inspect.png" width="100%"> | <img alt="Multi-device collaboration and Android Flutter capture" src="assets/showcase/mobile-collab-flutter.png" width="100%"> |

<p align="center">
  <img alt="Dual themes and traffic statistics" src="assets/showcase/themes-appearance.png" width="100%">
</p>

<details>
<summary>Show animated workflow previews (GIF)</summary>

| Capture & Inspect | Cert & Mobile Collab | Themes & Traffic Stats |
| :---: | :---: | :---: |
| <img alt="Capture and inspect GIF" src="assets/showcase/demo-capture-inspect.gif" width="100%"> | <img alt="Cert and mobile collab GIF" src="assets/showcase/demo-mobile-cert.gif" width="100%"> | <img alt="Themes and stats GIF" src="assets/showcase/demo-theme-stats.gif" width="100%"> |

</details>

---

## Feature Matrix

| Area | Capabilities |
|---|---|
| **MITM & Protocols** | HTTP/1.1, HTTP/2 (RFC 8441 Extended CONNECT), WebSocket, SSE, gRPC, SOCKS4/5, QUIC-to-TCP fallback, Windows TUN transparent capture (embedded `wintun` + route rollback), smart third-party TUN bypass (`tun_bypass`), configurable DNS cache |
| **Certificates & SSL** | Dynamic per-machine Root CA & pre-generated leaf RSA key pool; Windows/macOS one-click trust; deterministic iOS `.mobileconfig` + `/cert` QR guide; Android `qing-cert-magisk` module; automatic SSL pinning fallback with dedicated `/ssl-autobypass` manager |
| **Inspection & Diff** | Auto gzip / deflate / **brotli** decompression; JSON folding, Hex viewer, Protobuf decoding (with `.proto` & gRPC Reflection), image viewer, structured KV tables, 15 syntax themes (CodeMirror 6 + highlight.js), standalone 5-tab **Session Diff** window |
| **Traffic Interception** | Persistent **Rewrite**, **Breakpoint** (original / draft / final response snapshots & diff), **App-level Gateway** (L4 & L7 process/package matching), **Mirror** (domain mapping), **Python Scripting**, **Network Throttling**, **Reverse Proxy**, arbitrary-depth rule folders with live drag-and-drop sorting |
| **API Testing Workbench** | Built-in **REST**, **WebSocket**, and **gRPC** clients; collections, environments & dynamic variables, Cookie Jar, cURL / Postman / OpenAPI / HAR import & export |
| **History & File Formats** | Multi-criteria search & filter, batch auto-archiving, rename/star, external double-click open, and import/export across **`.har`**, **`.saz`**, and **`.chlsj`** |
| **Multi-Device Collab** | LAN QR pairing with 128-bit `pairToken`, stable cross-platform desktop grouping, standalone or desktop-synced Android capture, coexistence & app metadata sync with Clash / Mihomo / CMFA |
| **AI Assistant & MCP** | Multi-conversation AI workspace sidebar, local project binding, `/` Skills, `@` file mentions, interactive prompt cards, pure-Go decoders, and local MCP Server for programmatic inspection |
| **UX & Localization** | 5 languages (**简体中文, 繁體中文, English, 日本語, 한국어**), Dark / Light / System themes, live accent colors, customizable quick bar & global shortcuts, native macOS menu bar, in-app multi-mirror updates |

---

## Certificate & Flutter Capture Scope

- **Windows / macOS Desktop**: One-click local Root CA installation covering standard browsers and desktop apps (Windows also provides TUN transparent capture for proxy-unaware processes).
- **Android Standard Apps / Browsers**: Android 8.0+, supporting user CA export (for debug builds or apps trusting user CAs) or system-store installation via built-in `qing-cert-magisk`.
- **Android Flutter Apps**:
  - **OS & Root**: **Android 8.0–17 (API 26–37)** with **Magisk, KernelSU, SukiSU, or APatch** (mountless `post-fs-data`, zero background daemon, hot-updatable; Android 14–17 uses `/system` + `/apex` slot-offset dual paths, Android 8–13 falls back to `/system/etc/security/cacerts`).
  - **Traffic Takeover**: Dart/Flutter ignores system HTTP proxies — capture via `qing`'s built-in Android VPNService or Clash / Mihomo / CMFA TUN + `fake-ip` mode, and disable system **Private DNS**.
  - **Limitations**: Non-rooted devices cannot decrypt Release apps that enforce Certificate Pinning or ignore user CAs; pinned hosts automatically fall back to direct blind tunneling to keep connectivity intact.

---

## Platform & Module Status

| Target / Module | Path | Stack | Status |
|---|---|---|---|
| **Core Engine** | `src/core/` | Go 1.26+ (CI 1.27.x) · HTTP/1.1 · HTTP/2 (RFC 8441) · WebSocket · SSE · gRPC · SOCKS5 · MCP | Stable |
| **Windows Desktop** | `src/core/cmd/desktop/` | WebView2 (CGO) + embedded UI (single `qing.exe`) | Stable |
| **macOS Desktop** | `src/core/cmd/desktop-mac/` | Wails v3 + WKWebView (`purego`, no CGO, `.app` bundle) | Usable (unsigned / unnotarized) |
| **Android App** | `mobile/` | Flutter + Kotlin VPNService + `libqingcore.so` (standalone & LAN collab) | Usable / Active |
| **Progressive Frontend** | `frontend/` | Vite + Svelte 5 (Runes) + TypeScript (migrated incrementally, `/qr` ready) | In Progress |

---

<details>
<summary><strong>Build from Source & Project Structure</strong> (for contributors & developers)</summary>

### Prerequisites

- **Go 1.26+** (minimum per `src/core/go.mod`; CI and releases use **Go 1.27.x**)
- **Node.js 22+** (for `frontend/` and icon sprite builds; unbuilt routes fall back to the embedded UI)
- **Windows**: MinGW-w64 (`gcc`) + WebView2 Runtime; keep the repo under an **ASCII-only path**
- **macOS**: No CGO required (`purego` cross-compiles from any OS); Python 3 for `.app` packaging
- **Android**: Flutter SDK + JDK 17/21 + Android SDK & NDK

> **Important**: Always pass **`-tags http2legacy`** to `go build` / `go test` / `go vet` so RFC 8441 (WebSocket over HTTP/2) remains enabled.

### Build Commands

```bash
# 1. Build the progressive frontend (optional)
cd frontend && npm ci && npm run build && cd ..

# 2. Run Go unit tests
cd src/core
go test -tags http2legacy ./internal/...

# 3. Build Windows desktop GUI (local MinGW)
CGO_ENABLED=0 go build -tags http2legacy -o ../../dist/qingcore.exe ./cmd/core
CGO_ENABLED=1 go build -tags http2legacy -ldflags "-H windowsgui -s -w" -o ../../dist/qing.exe ./cmd/desktop
# Or cross-compile from Linux: ./scripts/build-windows.sh

# 4. Build macOS .app (purego, no CGO — cross-compiles from any OS)
GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 go build -tags "http2legacy purego" -o ../../dist/qing ./cmd/desktop-mac
GOOS=darwin GOARCH=amd64 CGO_ENABLED=0 go build -tags "http2legacy purego" -o ../../dist/qing-amd64 ./cmd/desktop-mac
python3 ../../scripts/build-macos-app.py --binary ../../dist/qing --arch arm64 --out ../../dist --version 1.3.2
# Or build natively on macOS: ./scripts/build-macos.sh
```

```powershell
# 5. Build Android Release APK (add -UseAliyunMirror if needed)
pwsh -File scripts/build-android-apk.ps1 -Release
```

### Architecture & Directory Layout

```text
src/
  core/                      # Go module (module qing/core)
    cmd/desktop/             #   Windows desktop shell (WebView2, multi-window, single-instance)
    cmd/desktop-mac/         #   macOS desktop shell (Wails v3 purego, no CGO)
    cmd/androidlib/          #   Android c-shared core library (libqingcore.so)
    cmd/core/                #   Headless core (automation / testing)
    internal/proxy/          #   MITM core, rewrite/breakpoint/gateway/mirror/script/throttle engines
    internal/uisrv/          #   Management API, SSE streaming & embedded UI (index.html + web/{css,js})
    internal/certmgr/        #   Dynamic Root CA & per-host leaf cert issuance
    internal/rest|history|ai|mcpsrv|socks5|tun|tunbridge|sysops|sysnet|sysproc/
  third_party/webview_go/    # Patched WebView2 Go binding (referenced via go.mod replace)
  assets/                    # App icons & Windows resources (app.rc, icon.ico, icon.icns)
assets/icons/                # SVG icon sources (Google Material Symbols Outlined, Apache-2.0)
frontend/                    # Progressive Svelte 5 + Vite frontend (builds into uisrv/dist/app/)
i18n/                        # Single source of truth for 5-language dictionaries
mobile/                      # Flutter + Kotlin Android app
scripts/                     # Cross-platform build, packaging & preflight scripts
tests/                       # Playwright E2E regression suite & macOS packaging tests
tools/                       # Design token & style consistency checks
```

For full contributor conventions and preflight checks, see [CONTRIBUTING.md](CONTRIBUTING.md).

</details>

---

## Security & Disclaimer

**qing** is a man-in-the-middle (MITM) debugging proxy that generates a unique local Root CA and may configure system proxy or TUN routes. **Use it only on devices, applications, and network traffic that you own or are explicitly authorized to inspect.** See [SECURITY.md](SECURITY.md) for our trust model and private vulnerability reporting process.

> Ecosystem disclaimer: **qing** supports coexistence and app-metadata sync with Clash / Mihomo / CMFA, and is not officially affiliated with or endorsed by those projects.

## Community & License

- Have a question, workflow tip, or feature idea? Open an **[Issue](https://github.com/qover12/qing/issues)** or join the repository **Discussions** tab.
- Pull Requests are warmly welcome — see **[CONTRIBUTING.md](CONTRIBUTING.md)**.
- Licensed under the **[MIT License](LICENSE)**. Third-party notices are listed in **[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)**.
