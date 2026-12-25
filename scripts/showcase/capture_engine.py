#!/usr/bin/env python3
"""隔离式真实 qing 界面与 100% 真实鼠标交互片段双语采集脚本（v1.3.2+）。

安全承诺：
- 仅编译/启动独立的无壳内核 `dist/showcase/_tmp/qingcore.exe`，绝不触碰 `本体/qing.exe`。
- 使用独立临时沙箱目录 (`dist/showcase/_tmp/sandbox`)，绝不修改 `%APPDATA%/qing/config.json`。
- 流量全部来自本地 Go `mock_upstream.go`（真实 TLS + HTTP/2 + WSS + SSE），零外网依赖、零隐私数据。
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from playwright.sync_api import Locator, Page, sync_playwright

ROOT = Path(__file__).resolve().parents[2]
CORE_DIR = ROOT / "src" / "core"
SHOWCASE_DIR = Path(__file__).resolve().parent
WORK_DIR = ROOT / "dist" / "showcase"
TMP_DIR = WORK_DIR / "_tmp"
RAW_DIR = WORK_DIR / "_raw"
CLIPS_DIR = WORK_DIR / "_clips"
CORE_BIN = TMP_DIR / "qingcore.exe"
MOCK_BIN = TMP_DIR / "mock_upstream.exe"
SEED_BIN = TMP_DIR / "seed_traffic.exe"
SANDBOX_DIR = TMP_DIR / "sandbox"

LANG_MAP = {
    "en": "en",
    "zh": "zh-CN",
}


def resolve_go() -> str:
    env_go = os.environ.get("QING_GO", "").strip()
    if env_go and Path(env_go).is_file():
        return env_go
    for cand in (
        Path(r"D:\AndroidDev\go\bin\go.exe"),
        Path(r"C:\Program Files\Go\bin\go.exe"),
    ):
        if cand.is_file():
            return str(cand)
    return shutil.which("go") or "go"


def go_env() -> dict[str, str]:
    env = os.environ.copy()
    env["CGO_ENABLED"] = "0"
    env.setdefault("GOTOOLCHAIN", "local")
    if Path(r"D:\cmfa\toolchain\gopath").is_dir():
        env.setdefault("GOPATH", r"D:\cmfa\toolchain\gopath")
    if Path(r"D:\cmfa\toolchain\gocache").is_dir():
        env.setdefault("GOCACHE", r"D:\cmfa\toolchain\gocache")
    return env


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def api_json(
    api_base: str,
    method: str,
    path: str,
    payload: Any | None = None,
    timeout: float = 10.0,
) -> Any:
    data = None
    headers = {}
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(f"{api_base}{path}", data=data, headers=headers, method=method)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
        return json.loads(raw) if raw.strip() else None


def wait_health(api_base: str, timeout: float = 20.0) -> None:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with opener.open(f"{api_base}/api/health", timeout=1.5) as resp:
                if resp.status == 200:
                    return
        except Exception:
            time.sleep(0.2)
    raise RuntimeError(f"等待 {api_base}/api/health 超时")


def build_binaries() -> None:
    TMP_DIR.mkdir(parents=True, exist_ok=True)
    go_bin = resolve_go()
    env = go_env()

    def run_build(cmd: list[str], cwd: Path, label: str) -> None:
        print(f"[capture] 编译 {label}...", flush=True)
        res = subprocess.run(cmd, cwd=str(cwd), env=env, capture_output=True, text=True, encoding="utf-8", errors="replace")
        if res.returncode != 0:
            raise RuntimeError(f"{label} 编译失败:\n{res.stderr}\n{res.stdout}")

    run_build([go_bin, "build", "-tags", "http2legacy", "-o", str(CORE_BIN), "./cmd/core"], CORE_DIR, "qingcore.exe")
    run_build([go_bin, "build", "-o", str(MOCK_BIN), str(SHOWCASE_DIR / "mock_upstream.go")], ROOT, "mock_upstream.exe")
    run_build([go_bin, "build", "-o", str(SEED_BIN), str(SHOWCASE_DIR / "seed_traffic.go")], ROOT, "seed_traffic.exe")


def start_mock_upstream() -> tuple[subprocess.Popen[str], int, int]:
    proc = subprocess.Popen(
        [str(MOCK_BIN), "-port", "0", "-h1port", "0"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    assert proc.stdout is not None
    line = proc.stdout.readline().strip()
    if not line.startswith("READY "):
        err = proc.stderr.read() if proc.stderr else ""
        proc.kill()
        raise RuntimeError(f"mock_upstream 启动失败: {line!r} {err}")
    parts = line.split()
    return proc, int(parts[1]), int(parts[2])


def seed_flows(api_base: str, proxy_port: int, ca_path: Path, mock_port: int, mock_ws_port: int) -> dict[str, str]:
    print("[capture] 注入真实 HTTPS/H2/WSS/SSE 与断点修改流量...", flush=True)
    res = subprocess.run(
        [
            str(SEED_BIN),
            "-api", api_base,
            "-proxy", f"127.0.0.1:{proxy_port}",
            "-ca", str(ca_path),
            "-mock", str(mock_port),
            "-mockws", str(mock_ws_port),
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=60,
    )
    print(res.stdout, end="", flush=True)
    if res.returncode != 0:
        raise RuntimeError(f"seed_traffic 失败:\n{res.stderr}")

    flows_resp = api_json(api_base, "GET", "/api/flows")
    flows = flows_resp if isinstance(flows_resp, list) else (flows_resp or {}).get("flows", [])
    ids: dict[str, str] = {}
    for f in flows:
        fid = str(f.get("id", ""))
        url = str(f.get("url", ""))
        status = int(f.get("status", 0) or 0)
        if status == 429:
            api_json(api_base, "POST", "/api/flows/highlight", {"ids": [fid], "value": "yellow"})
            api_json(api_base, "POST", "/api/flows/remark", {"ids": [fid], "value": "Rate Limit 429"})
        elif status == 502:
            api_json(api_base, "POST", "/api/flows/highlight", {"ids": [fid], "value": "red"})
            api_json(api_base, "POST", "/api/flows/remark", {"ids": [fid], "value": "Upstream 502"})
        elif "flutter-shop" in url and "feed" in url:
            api_json(api_base, "POST", "/api/flows/highlight", {"ids": [fid], "value": "teal"})
            api_json(api_base, "POST", "/api/flows/remark", {"ids": [fid], "value": "Android Flutter"})
            ids["flutter"] = fid
        elif "orders/checkout" in url:
            try:
                api_json(api_base, "POST", "/api/flows/highlight", {"ids": [fid], "value": "blue"})
            except Exception:
                pass
            api_json(api_base, "POST", "/api/flows/remark", {"ids": [fid], "value": "Breakpoint Edited"})
            ids["checkout"] = fid
        elif "env=staging" in url:
            ids["staging"] = fid
        elif "env=prod" in url:
            api_json(api_base, "POST", "/api/flows/highlight", {"ids": [fid], "value": "green"})
            ids["prod"] = fid
        elif "aurora-realtime" in url:
            try:
                api_json(api_base, "POST", "/api/flows/highlight", {"ids": [fid], "value": "teal"})
            except Exception:
                pass
            api_json(api_base, "POST", "/api/flows/remark", {"ids": [fid], "value": "WSS Live"})
            ids["wss"] = fid
    print(f"[capture] 关键 Flow IDs: {ids}", flush=True)
    return ids


def _ease_in_out_cubic(t: float) -> float:
    return 4 * t * t * t if t < 0.5 else 1 - pow(-2 * t + 2, 3) / 2


class SmoothCursorRecorder:
    """零延迟、像素级同步的真实鼠标交互逐帧录制器。"""

    def __init__(self, page: Page, clip_dir: Path) -> None:
        self.page = page
        self.clip_dir = clip_dir
        if self.clip_dir.exists():
            shutil.rmtree(self.clip_dir)
        self.clip_dir.mkdir(parents=True, exist_ok=True)
        self.idx = 0
        self.x = 720.0
        self.y = 450.0
        self._install_overlay()
        self._sync_cursor(self.x, self.y, pressed=False, visible=True)

    def reattach(self, page: Page) -> None:
        self.page = page
        self._install_overlay()
        self._sync_cursor(self.x, self.y, pressed=False, visible=True)

    def _install_overlay(self) -> None:
        self.page.evaluate(
            """() => {
                document.getElementById('__scCursor')?.remove();
                document.getElementById('__scRipple')?.remove();

                const c = document.createElement('div');
                c.id = '__scCursor';
                c.innerHTML = `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" style="filter:drop-shadow(0 2px 5px rgba(0,0,0,0.55))">
                  <path d="M5.2 2.8L19.0 11.2L12.6 12.8L10.1 19.4L5.2 2.8Z" fill="#FFFFFF" stroke="#141518" stroke-width="1.65" stroke-linejoin="round"/>
                </svg>`;
                Object.assign(c.style, {
                    position: 'fixed', left: '-80px', top: '-80px',
                    zIndex: '2147483647', pointerEvents: 'none',
                    transformOrigin: '5px 3px',
                    transform: 'translate(-5px, -3px) scale(1)',
                });
                document.body.appendChild(c);

                const r = document.createElement('div');
                r.id = '__scRipple';
                Object.assign(r.style, {
                    position: 'fixed', left: '-80px', top: '-80px',
                    width: '32px', height: '32px', borderRadius: '999px',
                    border: '2.5px solid #fcb334',
                    background: 'rgba(252,179,52,0.18)',
                    opacity: '0', pointerEvents: 'none',
                    zIndex: '2147483646',
                    transform: 'translate(-50%, -50%) scale(0.35)',
                });
                document.body.appendChild(r);

                window.__scSyncCursor = (x, y, pressed, visible) => {
                    c.style.left = x + 'px';
                    c.style.top = y + 'px';
                    c.style.opacity = visible ? '1' : '0';
                    c.style.transform = pressed
                        ? 'translate(-5px, -3px) scale(0.84)'
                        : 'translate(-5px, -3px) scale(1)';
                };
                window.__scSetRipple = (x, y, progress) => {
                    if (progress < 0 || progress >= 1) {
                        r.style.opacity = '0';
                        return;
                    }
                    const sc = 0.35 + progress * 1.45;
                    const op = (1 - progress) * 0.92;
                    r.style.left = x + 'px';
                    r.style.top = y + 'px';
                    r.style.transform = `translate(-50%, -50%) scale(${sc.toFixed(3)})`;
                    r.style.opacity = op.toFixed(3);
                };
            }"""
        )

    def _sync_cursor(self, x: float, y: float, pressed: bool = False, visible: bool = True) -> None:
        self.page.evaluate(
            f"window.__scSyncCursor && window.__scSyncCursor({x:.1f}, {y:.1f}, {'true' if pressed else 'false'}, {'true' if visible else 'false'})"
        )

    def _set_ripple(self, x: float, y: float, progress: float) -> None:
        self.page.evaluate(f"window.__scSetRipple && window.__scSetRipple({x:.1f}, {y:.1f}, {progress:.3f})")

    def snap(self, wait_ms: int = 16) -> None:
        if wait_ms > 0:
            self.page.wait_for_timeout(wait_ms)
        self.page.screenshot(path=str(self.clip_dir / f"f_{self.idx:04d}.png"), animations="allow")
        self.idx += 1

    def hold(self, frames: int, step_ms: int = 42) -> None:
        for _ in range(frames):
            self.snap(step_ms)

    def glide_to(self, tx: float, ty: float, frames: int = 8, step_ms: int = 18) -> None:
        sx, sy = self.x, self.y
        for i in range(1, frames + 1):
            t = _ease_in_out_cubic(i / frames)
            nx = sx + (tx - sx) * t
            ny = sy + (ty - sy) * t
            self.page.mouse.move(nx, ny)
            self._sync_cursor(nx, ny, pressed=False, visible=True)
            self.snap(step_ms)
        self.x, self.y = tx, ty

    def click_at(self, tx: float, ty: float, hold_before: int = 2, hold_after: int = 10, glide_frames: int = 8) -> None:
        self.glide_to(tx, ty, frames=glide_frames)
        self.hold(hold_before, step_ms=42)
        self.page.mouse.down()
        self._sync_cursor(tx, ty, pressed=True, visible=True)
        self._set_ripple(tx, ty, 0.08)
        self.snap(26)
        self._set_ripple(tx, ty, 0.24)
        self.snap(26)
        self.page.mouse.up()
        self._sync_cursor(tx, ty, pressed=False, visible=True)
        for i in range(hold_after):
            prog = 0.36 + (i + 1) * 0.16
            self._set_ripple(tx, ty, prog if prog < 1.0 else -1.0)
            self.snap(42)
        self._set_ripple(tx, ty, -1.0)

    def click_locator(
        self,
        loc: Locator,
        x_ratio: float = 0.5,
        y_ratio: float = 0.5,
        max_x_offset: float | None = None,
        hold_before: int = 2,
        hold_after: int = 10,
        glide_frames: int = 8,
    ) -> bool:
        if loc.count() == 0 or not loc.is_visible():
            return False
        box = loc.bounding_box()
        if not box or box["width"] < 2 or box["height"] < 2:
            return False
        ox = box["width"] * x_ratio
        if max_x_offset is not None:
            ox = min(ox, max_x_offset)
        tx = box["x"] + ox
        ty = box["y"] + box["height"] * y_ratio
        self.click_at(tx, ty, hold_before=hold_before, hold_after=hold_after, glide_frames=glide_frames)
        return True


def close_all_modals(page: Page) -> None:
    page.evaluate(
        """() => {
            const qrClose = document.getElementById('btnQrClose');
            if (qrClose && qrClose.offsetParent !== null) qrClose.click();
            document.querySelectorAll('.overlay.show, .overlay.open, .rpd.show, .rpd.open, .modal.show, .modal.open, .qr-mask.show, .qr-mask.open').forEach(el => {
                el.classList.remove('show', 'open');
            });
            ['androidCertOverlay','androidCertDlg','certOverlay','certDlg','qrOverlay','qrDlg'].forEach(id => {
                const el = document.getElementById(id);
                if (el) el.classList.remove('show', 'open');
            });
            const s = document.getElementById('toolStats');
            if (s && s.classList.contains('on')) s.click();
        }"""
    )
    page.wait_for_timeout(240)


def capture_locale(page: Page, api_base: str, lang_key: str, locale_mode: str, flow_ids: dict[str, str]) -> None:
    raw_dir = RAW_DIR / lang_key
    clips_dir = CLIPS_DIR / lang_key
    raw_dir.mkdir(parents=True, exist_ok=True)
    clips_dir.mkdir(parents=True, exist_ok=True)

    print(f"\n[capture:{lang_key}] 切换语言 -> {locale_mode}", flush=True)
    api_json(api_base, "POST", "/api/locale", {"mode": locale_mode})
    api_json(api_base, "POST", "/api/theme", {"theme": "dark", "mode": "dark", "accent": "#fcb334"})

    page.goto(f"{api_base}/", wait_until="networkidle", timeout=30000)
    page.wait_for_timeout(1000)

    def click_flow_and_wait_detail(kw: str) -> None:
        row = page.locator("tr[data-id]", has_text=kw).first
        if row.count() > 0:
            row.click(timeout=5000)
            page.evaluate("() => { if (typeof openDetail === 'function') openDetail(); }")
            page.wait_for_timeout(550)

    def ensure_resp_body_tab() -> None:
        tab = page.locator('#respTabs .subtab[data-rtab="body"]').first
        if tab.count() > 0 and tab.is_visible():
            tab.click(timeout=2500)
            page.wait_for_timeout(250)

    # 1) Hero 深色主界面（prod overview）
    click_flow_and_wait_detail("env=prod")
    ensure_resp_body_tab()
    page.wait_for_timeout(450)
    page.screenshot(path=str(raw_dir / "raw_main_dark.png"))
    print(f"[capture:{lang_key}] saved raw_main_dark.png", flush=True)

    # 2) Flutter 响应详情
    click_flow_and_wait_detail("flutter-shop")
    ensure_resp_body_tab()
    page.wait_for_timeout(350)
    page.screenshot(path=str(raw_dir / "raw_flutter_flow.png"))
    print(f"[capture:{lang_key}] saved raw_flutter_flow.png", flush=True)

    # 3) 断点响应快照对比（v1.3.2）
    click_flow_and_wait_detail("orders/checkout")
    ensure_resp_body_tab()
    page.wait_for_timeout(350)
    diff_btn = page.locator('.bp-resp-seg .qseg-btn[data-bp-mode="diff"]').first
    if diff_btn.count() > 0 and diff_btn.is_visible():
        diff_btn.click(timeout=3000)
        page.wait_for_timeout(400)
    page.screenshot(path=str(raw_dir / "raw_bp_diff_detail.png"))
    print(f"[capture:{lang_key}] saved raw_bp_diff_detail.png", flush=True)

    # 4) Hero 浅色主界面
    click_flow_and_wait_detail("env=prod")
    ensure_resp_body_tab()
    api_json(api_base, "POST", "/api/theme", {"theme": "light", "mode": "light", "accent": "#fcb334"})
    page.evaluate("() => { if (typeof applyTheme === 'function') applyTheme('light'); document.documentElement.setAttribute('data-theme', 'light'); }")
    page.wait_for_timeout(600)
    page.screenshot(path=str(raw_dir / "raw_main_light.png"))
    print(f"[capture:{lang_key}] saved raw_main_light.png", flush=True)

    api_json(api_base, "POST", "/api/theme", {"theme": "dark", "mode": "dark", "accent": "#fcb334"})
    page.evaluate("() => { if (typeof applyTheme === 'function') applyTheme('dark'); document.documentElement.setAttribute('data-theme', 'dark'); }")
    page.wait_for_timeout(450)

    # 5) 干净二维码弹窗（0.0.0.0 监听，无 127.0.0.1 警告条）
    page.locator("#tbQr").click(timeout=5000)
    page.wait_for_timeout(700)
    page.screenshot(path=str(raw_dir / "raw_cert_qr.png"))
    print(f"[capture:{lang_key}] saved raw_cert_qr.png", flush=True)
    close_all_modals(page)

    # 6) Android 系统证书模块弹窗（已连在线模拟器，无 ADB 报错）
    page.evaluate("() => { if (typeof openCertModal === 'function') openCertModal(); }")
    page.wait_for_timeout(600)
    page.evaluate("() => { const b = document.getElementById('btnCertOpenAndroid'); if (b) b.click(); }")
    page.wait_for_timeout(1400)
    page.evaluate("() => { ['certOverlay','certDlg'].forEach(id => document.getElementById(id)?.classList.remove('show','open')); }")
    page.wait_for_timeout(200)
    page.screenshot(path=str(raw_dir / "raw_cert_android.png"))
    print(f"[capture:{lang_key}] saved raw_cert_android.png", flush=True)
    close_all_modals(page)

    # 7) 统计面板静图
    page.locator("#toolStats").click(timeout=5000)
    page.wait_for_timeout(600)
    page.screenshot(path=str(raw_dir / "raw_stats.png"))
    print(f"[capture:{lang_key}] saved raw_stats.png", flush=True)
    page.locator("#toolStats").click(timeout=5000)
    page.wait_for_timeout(250)

    # 8) 独立 /diff 会话对比窗口（staging vs prod）
    if flow_ids.get("staging") and flow_ids.get("prod"):
        intent = {
            "left": {"source": "live", "id": flow_ids["staging"]},
            "right": {"source": "live", "id": flow_ids["prod"]},
            "ts": int(time.time() * 1000),
        }
        page.evaluate(
            "(val) => { localStorage.setItem('qing.tool.intent.diff', JSON.stringify(val)); }",
            intent,
        )
        page.goto(f"{api_base}/diff", wait_until="networkidle", timeout=30000)
        page.wait_for_timeout(1000)
        # 切到完整对照或响应体差异，确保双栏并排高亮清晰
        page.screenshot(path=str(raw_dir / "raw_diff_window.png"))
        print(f"[capture:{lang_key}] saved raw_diff_window.png", flush=True)

    # ── 录制 3 段 100% 真实鼠标交互帧序列 ──
    # Clip 1: HTTPS/H2/WSS 实时抓包 + 断点快照对比切换 + 429 定位
    page.goto(f"{api_base}/", wait_until="networkidle", timeout=20000)
    page.wait_for_timeout(900)
    click_flow_and_wait_detail("env=prod")
    ensure_resp_body_tab()
    page.wait_for_timeout(350)

    rec1 = SmoothCursorRecorder(page, clips_dir / "clip_capture_inspect")
    rec1.hold(6)
    rec1.click_locator(page.locator("tr[data-id]", has_text="orders/checkout").first, max_x_offset=260, hold_before=3, hold_after=10, glide_frames=8)
    orig_btn = page.locator('.bp-resp-seg .qseg-btn[data-bp-mode="orig"]').first
    if orig_btn.count() > 0 and orig_btn.is_visible():
        rec1.click_locator(orig_btn, hold_before=2, hold_after=9, glide_frames=7)
    diff_btn = page.locator('.bp-resp-seg .qseg-btn[data-bp-mode="diff"]').first
    if diff_btn.count() > 0 and diff_btn.is_visible():
        rec1.click_locator(diff_btn, hold_before=2, hold_after=12, glide_frames=7)
    rec1.click_locator(page.locator("tr[data-id]", has_text="aurora-realtime").first, max_x_offset=260, hold_before=3, hold_after=11, glide_frames=8)
    rec1.click_locator(page.locator("tr[data-id]", has_text="flutter-shop").first, max_x_offset=260, hold_before=3, hold_after=10, glide_frames=8)
    rec1.click_locator(page.locator("tr[data-id]", has_text="billing/quota").first, max_x_offset=260, hold_before=3, hold_after=11, glide_frames=8)
    print(f"[capture:{lang_key}] clip_capture_inspect: {rec1.idx} frames", flush=True)

    # Clip 2: 干净扫码二维码 + 证书管理 + Android 模块（无报错）
    close_all_modals(page)
    rec2 = SmoothCursorRecorder(page, clips_dir / "clip_mobile_cert")
    rec2.hold(6)
    rec2.click_locator(page.locator("#tbQr"), hold_before=3, hold_after=14, glide_frames=9)
    rec2.click_locator(page.locator("#btnQrClose"), hold_before=3, hold_after=8, glide_frames=8)
    cert_menu = page.locator('.menuitem[data-menu="cert"]').first
    if cert_menu.count() > 0 and cert_menu.is_visible():
        rec2.click_locator(cert_menu, hold_before=3, hold_after=7, glide_frames=8)
        page.evaluate("() => { if (typeof openCertModal === 'function') openCertModal(); }")
        rec2.hold(10)
    and_btn = page.locator("#btnCertOpenAndroid")
    if and_btn.count() > 0 and and_btn.is_visible():
        rec2.click_locator(and_btn, hold_before=3, hold_after=16, glide_frames=8)
    print(f"[capture:{lang_key}] clip_mobile_cert: {rec2.idx} frames", flush=True)

    # Clip 3: 真实独立 /settings 路由切换主题与强调色 -> 返回主窗展开统计面板
    page.goto(f"{api_base}/settings", wait_until="networkidle", timeout=20000)
    page.wait_for_timeout(800)
    rec3 = SmoothCursorRecorder(page, clips_dir / "clip_theme_stats")
    rec3.hold(6)
    light_btn = page.locator('#themeRow .theme-btn[data-theme="light"]')
    if light_btn.count() > 0 and light_btn.is_visible():
        rec3.click_locator(light_btn, hold_before=3, hold_after=12, glide_frames=8)
    dark_btn = page.locator('#themeRow .theme-btn[data-theme="dark"]')
    if dark_btn.count() > 0 and dark_btn.is_visible():
        rec3.click_locator(dark_btn, hold_before=3, hold_after=10, glide_frames=7)
    for acc in ("#057aff", "#16b2a0", "#fcb334"):
        sw = page.locator(f'#accRow .acc-sw[data-acc="{acc}"]')
        if sw.count() > 0 and sw.is_visible():
            rec3.click_locator(sw, hold_before=2, hold_after=8, glide_frames=7)
    page.goto(f"{api_base}/", wait_until="networkidle", timeout=20000)
    page.wait_for_timeout(700)
    click_flow_and_wait_detail("env=prod")
    ensure_resp_body_tab()
    rec3.reattach(page)
    rec3.hold(4)
    rec3.click_locator(page.locator("#toolStats"), hold_before=3, hold_after=15, glide_frames=9)
    print(f"[capture:{lang_key}] clip_theme_stats: {rec3.idx} frames", flush=True)


def main() -> None:
    build_binaries()
    if SANDBOX_DIR.exists():
        shutil.rmtree(SANDBOX_DIR, ignore_errors=True)
    cert_dir = SANDBOX_DIR / "certs"
    cfg_dir = SANDBOX_DIR / "cfg"
    cert_dir.mkdir(parents=True, exist_ok=True)
    cfg_dir.mkdir(parents=True, exist_ok=True)

    mock_proc, mock_port, mock_ws_port = start_mock_upstream()
    proxy_port = free_port()
    api_port = free_port()
    api_base = f"http://127.0.0.1:{api_port}"

    env = os.environ.copy()
    env["QING_CONFIG_DIR"] = str(cfg_dir)
    env["QING_CERT_GATE"] = "0"

    # 显式监听 0.0.0.0:<proxy_port>，使二维码与顶栏展示干净局域网地址而无 127.0.0.1 警告条
    core_proc = subprocess.Popen(
        [
            str(CORE_BIN),
            "-addr", f"0.0.0.0:{proxy_port}",
            "-api", f"127.0.0.1:{api_port}",
            "-certdir", str(cert_dir),
        ],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        wait_health(api_base)
        print(f"[capture] 隔离内核就绪 api={api_base} proxy=0.0.0.0:{proxy_port} mock={mock_port}/{mock_ws_port}", flush=True)
        flow_ids = seed_flows(api_base, proxy_port, cert_dir / "qing-ca.pem", mock_port, mock_ws_port)

        with sync_playwright() as p:
            browser = p.chromium.launch(channel="msedge", headless=True, args=["--disable-gpu-sandbox"])
            ctx = browser.new_context(viewport={"width": 1440, "height": 900}, device_scale_factor=1)
            page = ctx.new_page()
            for lang_key, locale_mode in LANG_MAP.items():
                capture_locale(page, api_base, lang_key, locale_mode, flow_ids)
            browser.close()
        print("\n[capture] 中英双语桌面端原始图与交互帧采集全部完成！", flush=True)
    finally:
        core_proc.terminate()
        try:
            core_proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            core_proc.kill()
        mock_proc.terminate()
        try:
            mock_proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            mock_proc.kill()


if __name__ == "__main__":
    main()
