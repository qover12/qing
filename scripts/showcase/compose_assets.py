#!/usr/bin/env python3
"""产品级双语精装展示图与轻量化循环动图合成脚本（v1.3.2+）。

输出目录：
- assets/showcase/en/ 与 assets/showcase/zh/，每套包含：
  - hero-dark.png (1920x1200, 无硬编码小版本号)
  - hero-light.png (1920x1200)
  - capture-inspect.png (1920x1200, 01 真实 HTTPS/H2/WSS 抓包与检视)
  - mobile-collab-flutter.png (1920x1200, 02 扫码/Android模块 + 真机 5-Tab 液态玻璃实拍)
  - themes-appearance.png (1920x1200, 03 深浅双主题 + 统计报表)
  - breakpoint-diff.png (1920x1200, 04 断点响应快照对比 + 独立 5 维 Diff 窗口)
  - demo-capture-inspect.gif (800px, 12fps)
  - demo-mobile-cert.gif (800px, 12fps)
  - demo-theme-stats.gif (800px, 12fps)
"""

from __future__ import annotations

import base64
import subprocess
from pathlib import Path

import imageio_ffmpeg
from PIL import Image
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
RAW_ROOT = ROOT / "dist" / "showcase" / "_raw"
CLIPS_ROOT = ROOT / "dist" / "showcase" / "_clips"
OUT_ROOT = ROOT / "assets" / "showcase"
TMP_DIR = ROOT / "dist" / "showcase" / "_tmp"
ICON_PATH = ROOT / "src" / "assets" / "icon_master_1024.png"

COPY = {
    "en": {
        "hero_hl_a": "Open-Source Cross-Platform ",
        "hero_hl_b": "HTTP(S) Traffic Inspector",
        "hero_sub": "Go MITM Core · HTTP/2 (RFC 8441) · WebSocket · gRPC & Protobuf · Android Flutter · AI & MCP",
        "hero_pill": "Go MITM Core · MIT Open Source",
        "s1_pill": "01 · REAL-TIME HTTPS / HTTP2 / WSS",
        "s1_title": "Real-Time HTTPS Decryption & Deep Inspection",
        "s1_sub": "Native HTTP/2, WebSocket & SSE · Auto gzip / brotli · JSON / Hex / Protobuf · Color highlights & remarks",
        "s1_tag1": "HTTPS · HTTP/2 · WSS",
        "s1_tag2": "Auto Pinning Fallback",
        "s1_sublabel": "Android Flutter (BoringSSL) · Decrypted JSON",
        "s1_chip1": "Zero-Config Local Root CA",
        "s1_chip2": "Spot 429 / 502 & WSS Live Frames",
        "s2_pill": "02 · MULTI-DEVICE COLLAB & ANDROID FLUTTER",
        "s2_title": "Scan to Pair & Native Android 5-Tab Liquid Glass",
        "s2_sub": "Clean LAN QR pairing & Android system CA module + real Android 15 5-tab client screenshot",
        "s2_tag": "Android 8–17 · Magisk / KSU / APatch",
        "s2_c1_t": "LAN QR Certificate & Pairing",
        "s2_c1_tag": "Desktop Real UI",
        "s2_c2_t": "Android System CA Module",
        "s2_c2_tag": "qing-cert-magisk",
        "s2_c2_info": "<b>Dual-path slot offset</b>: covers both <b>/system</b> and <b>/apex</b> on Android 14–17 for WebView/Chrome & legacy/modern <b>libflutter.so</b>, with zero background daemon.",
        "s2_phone_badge": "Real Android 15 · 5-Tab Liquid Glass",
        "s3_pill": "03 · THEMES, ACCENTS & TRAFFIC STATS",
        "s3_title": "Dual Themes, 16 Accents & Live Traffic Statistics",
        "s3_sub": "Seamless dark & light mode · 15 syntax palettes · Real-time aggregation by host, status, protocol & MIME",
        "s3_tag": "5 Languages · Multi-Window Live Sync",
        "s3_dark": "● Dark Mode",
        "s3_light": "☀ Light Mode",
        "s3_stats_cap": "Traffic Stats · Live Aggregation",
        "s3_stats_r": "CSV Export",
        "s3_swatches": [
            ("#fcb334", "Amber"), ("#057aff", "Blue"), ("#16b2a0", "Teal"),
            ("#63ba46", "Green"), ("#6064eb", "Indigo"), ("#e0383e", "Coral"),
            ("#f7509e", "Rose"), ("#989898", "Graphite"),
        ],
        "s3_note": "16 Live Accents · 15 Code Themes · Custom Local Fonts",
        "s4_pill": "04 · BREAKPOINT SNAPSHOTS & SESSION DIFF",
        "s4_title": "Standalone 5-Tab Session Diff & Breakpoint Snapshots",
        "s4_sub": "Side-by-side staging vs prod JSON diff with character highlights + inline original vs modified breakpoint diff",
        "s4_tag1": "5 Dimensions · Minimap",
        "s4_tag2": "Original / Draft / Actual",
        "s4_sublabel": "Breakpoint Response Snapshot · Original vs Modified",
        "s4_chip1": "Noise-Key Ignore & JSON Key Sort",
        "s4_chip2": "Archive Full Breakpoint Snapshots in History",
    },
    "zh": {
        "hero_hl_a": "开源跨平台 ",
        "hero_hl_b": "HTTP(S) 抓包调试工作台",
        "hero_sub": "Go MITM 内核 · HTTP/2 (RFC 8441) · WebSocket · gRPC & Protobuf · Android Flutter · AI & MCP",
        "hero_pill": "Go MITM 内核 · MIT 开源",
        "s1_pill": "01 · 实时 HTTPS / HTTP2 / WSS 抓包",
        "s1_title": "实时 HTTPS 解密与结构化深度检视",
        "s1_sub": "原生 HTTP/2、WebSocket 与 SSE · gzip / brotli 自动解压 · JSON / Hex / Protobuf · 高亮与备注归档",
        "s1_tag1": "HTTPS · HTTP/2 · WSS",
        "s1_tag2": "Pinning 自动降级直通",
        "s1_sublabel": "Android Flutter (BoringSSL) · 自动解析高亮",
        "s1_chip1": "动态生成本机专属根 CA",
        "s1_chip2": "429 / 502 异常与 WSS 帧一眼定位",
        "s2_pill": "02 · 多端协同与 ANDROID 液态玻璃客户端",
        "s2_title": "扫码即配对，Android Flutter 无痕解密",
        "s2_sub": "桌面端局域网扫码与 qing-cert-magisk 模块弹窗 + Android 15 真实 5-Tab 液态玻璃客户端实拍",
        "s2_tag": "Android 8–17 · Magisk / KSU / APatch",
        "s2_c1_t": "局域网扫码安装证书与配对",
        "s2_c1_tag": "桌面端实景",
        "s2_c2_t": "Android 系统证书模块",
        "s2_c2_tag": "qing-cert-magisk",
        "s2_c2_info": "<b>槽位错位双路径设计</b>：Android 14–17 同时覆盖 <b>/system</b> 与 <b>/apex</b> 信任区，兼顾 WebView/Chrome 与新老版 <b>libflutter.so</b> HTTPS 抓包，零后台常驻。",
        "s2_phone_badge": "Android 15 实拍 · 5-Tab 液态玻璃",
        "s3_pill": "03 · 深浅双主题、16 色强调色与流量统计",
        "s3_title": "深浅双主题、16 色强调色与实时流量统计",
        "s3_sub": "深炭黑 × 清爽冷白无缝切换 · 15 套代码配色方案 · 按域名/状态码/协议实时多维聚合",
        "s3_tag": "5 语种实时切换 · 跨窗口同步",
        "s3_dark": "● 深色模式 · Dark",
        "s3_light": "☀ 浅色模式 · Light",
        "s3_stats_cap": "流量统计报表 · 实时聚合",
        "s3_stats_r": "导出 CSV",
        "s3_swatches": [
            ("#fcb334", "琥珀黄"), ("#057aff", "科技蓝"), ("#16b2a0", "薄荷青"),
            ("#63ba46", "青草绿"), ("#6064eb", "靛青紫"), ("#e0383e", "珊瑚红"),
            ("#f7509e", "樱花粉"), ("#989898", "石墨灰"),
        ],
        "s3_note": "16 套实时强调色 · 15 套代码高亮配色 · 本机字体可选",
        "s4_pill": "04 · 断点响应快照与独立会话对比",
        "s4_title": "独立 5 维会话对比（Diff）与断点响应快照",
        "s4_sub": "并排双栏 JSON 字符级差异高亮 + 断点挂起修改后保留上游原始响应、草稿与最终响应内联对比",
        "s4_tag1": "5 维度页签 · 概览条",
        "s4_tag2": "原始 / 草稿 / 实际收到",
        "s4_sublabel": "断点响应快照 · 上游原始响应 vs 实际修改响应",
        "s4_chip1": "动态噪音忽略与 JSON 键排序",
        "s4_chip2": "历史批次完整归档断点快照",
    },
}


def img_data_uri(path: Path) -> str:
    if not path.is_file():
        raise FileNotFoundError(f"缺少原始素材: {path}")
    b64 = base64.b64encode(path.read_bytes()).decode("ascii")
    return f"data:image/png;base64,{b64}"


def optimize_png(path: Path, max_colors: int = 256) -> None:
    img = Image.open(path)
    orig_size = path.stat().st_size
    if orig_size > 850_000:
        q = img.convert("RGB").quantize(colors=max_colors, method=Image.Quantize.FASTOCTREE, dither=Image.Dither.NONE)
        q.save(path, format="PNG", optimize=True)
    else:
        img.save(path, format="PNG", optimize=True)


def render_html_to_png(page, html: str, out_path: Path, width: int, height: int) -> None:
    page.set_viewport_size({"width": width, "height": height})
    page.set_content(html, wait_until="load")
    page.wait_for_timeout(180)
    page.screenshot(path=str(out_path))
    optimize_png(out_path)
    kb = out_path.stat().st_size / 1024
    print(f"[compose] {out_path.relative_to(OUT_ROOT)} ({width}x{height}, {kb:.0f} KB)", flush=True)


BASE_CSS = """
* { box-sizing: border-box; margin: 0; padding: 0; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
  overflow: hidden;
  -webkit-font-smoothing: antialiased;
}
.canvas {
  position: relative;
  width: 100vw;
  height: 100vh;
  overflow: hidden;
  background: radial-gradient(circle at 22% 16%, rgba(252,179,52,0.18), transparent 44%),
              radial-gradient(circle at 82% 84%, rgba(56,130,246,0.14), transparent 46%),
              linear-gradient(155deg, #0d0f13 0%, #15171d 52%, #111216 100%);
  color: #f3f4f6;
}
.canvas.light {
  background: radial-gradient(circle at 20% 14%, rgba(252,179,52,0.24), transparent 46%),
              radial-gradient(circle at 84% 86%, rgba(59,130,246,0.14), transparent 48%),
              linear-gradient(155deg, #f8f9fb 0%, #edf0f5 55%, #f3f5f8 100%);
  color: #151821;
}
.grid {
  position: absolute;
  inset: 0;
  background-image: radial-gradient(rgba(255,255,255,0.06) 1px, transparent 1px);
  background-size: 32px 32px;
  mask-image: linear-gradient(180deg, rgba(0,0,0,0.65) 0%, rgba(0,0,0,0.12) 100%);
}
.canvas.light .grid {
  background-image: radial-gradient(rgba(15,23,42,0.06) 1px, transparent 1px);
}
.win {
  border-radius: 16px;
  overflow: hidden;
  border: 1px solid rgba(255,255,255,0.14);
  box-shadow: 0 36px 96px rgba(0,0,0,0.64), 0 8px 24px rgba(0,0,0,0.42), inset 0 1px 0 rgba(255,255,255,0.12);
  background: #1c1c1c;
}
.canvas.light .win {
  border: 1px solid rgba(15,23,42,0.12);
  box-shadow: 0 30px 80px rgba(15,23,42,0.16), 0 8px 20px rgba(15,23,42,0.08);
  background: #ffffff;
}
.win img { display: block; width: 100%; height: auto; }
.pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 14px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.02em;
  background: rgba(252,179,52,0.14);
  color: #fcb334;
  border: 1px solid rgba(252,179,52,0.34);
}
.canvas.light .pill {
  background: rgba(252,179,52,0.18);
  color: #b87404;
  border-color: rgba(224,150,18,0.35);
}
.glass-chip {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 9px 16px;
  border-radius: 12px;
  background: rgba(28,30,36,0.82);
  border: 1px solid rgba(255,255,255,0.14);
  backdrop-filter: blur(18px);
  color: #e5e7eb;
  font-size: 14px;
  font-weight: 600;
  box-shadow: 0 14px 34px rgba(0,0,0,0.44);
}
.dot { width: 8px; height: 8px; border-radius: 999px; background: #fcb334; box-shadow: 0 0 10px #fcb334; }
.dot.green { background: #4ade80; box-shadow: 0 0 10px #4ade80; }
.dot.teal { background: #2dd4bf; box-shadow: 0 0 10px #2dd4bf; }
.dot.purple { background: #a78bfa; box-shadow: 0 0 10px #a78bfa; }
"""


def build_hero_html(c: dict, shot_uri: str, icon_uri: str, light: bool) -> str:
    cls = "canvas light" if light else "canvas"
    sub_color = "#4b5563" if light else "#9ca3af"
    title_color = "#14171f" if light else "#f9fafb"
    accent_color = "#c9830a" if light else "#fcb334"
    return f"""<!doctype html><html><head><meta charset="utf-8"><style>
    {BASE_CSS}
    .header {{
      position: relative; z-index: 2;
      padding: 58px 80px 0;
      display: flex; align-items: flex-end; justify-content: space-between;
    }}
    .brand-row {{ display: flex; align-items: center; gap: 18px; margin-bottom: 14px; }}
    .brand-row img {{ width: 52px; height: 52px; border-radius: 13px; box-shadow: 0 10px 26px rgba(0,0,0,0.28); }}
    .brand-name {{ font-size: 46px; font-weight: 800; letter-spacing: -0.03em; color: {title_color}; line-height: 1; }}
    .headline {{ font-size: 26px; font-weight: 700; color: {title_color}; letter-spacing: -0.015em; }}
    .headline span {{ color: {accent_color}; }}
    .sub {{ font-size: 16px; color: {sub_color}; margin-top: 6px; }}
    .badges {{ display: flex; flex-direction: column; align-items: flex-end; gap: 10px; }}
    .meta-row {{ display: flex; gap: 10px; font-size: 13px; color: {sub_color}; font-weight: 600; }}
    .meta-tag {{
      padding: 5px 12px; border-radius: 999px;
      background: {'rgba(15,23,42,0.06)' if light else 'rgba(255,255,255,0.06)'};
      border: 1px solid {'rgba(15,23,42,0.1)' if light else 'rgba(255,255,255,0.1)'};
    }}
    .win-wrap {{ position: relative; z-index: 2; margin: 40px 80px 0; }}
    </style></head><body>
    <div class="{cls}">
      <div class="grid"></div>
      <div class="header">
        <div>
          <div class="brand-row">
            <img src="{icon_uri}" alt="qing">
            <div class="brand-name">qing</div>
          </div>
          <div class="headline">{c["hero_hl_a"]}<span>{c["hero_hl_b"]}</span></div>
          <div class="sub">{c["hero_sub"]}</div>
        </div>
        <div class="badges">
          <div class="pill"><span class="dot"></span>{c["hero_pill"]}</div>
          <div class="meta-row">
            <span class="meta-tag">Windows</span>
            <span class="meta-tag">macOS</span>
            <span class="meta-tag">Android</span>
          </div>
        </div>
      </div>
      <div class="win-wrap">
        <div class="win"><img src="{shot_uri}" alt="qing main"></div>
      </div>
    </div>
    </body></html>"""


def build_capture_inspect_html(c: dict, main_uri: str, flutter_uri: str) -> str:
    return f"""<!doctype html><html><head><meta charset="utf-8"><style>
    {BASE_CSS}
    .top {{ position: relative; z-index: 2; padding: 54px 76px 0; display: flex; justify-content: space-between; align-items: flex-end; }}
    .title {{ font-size: 38px; font-weight: 800; letter-spacing: -0.025em; margin-top: 12px; }}
    .sub {{ font-size: 16px; color: #9ca3af; margin-top: 6px; }}
    .tags {{ display: flex; gap: 10px; }}
    .main-win {{ position: absolute; left: 76px; top: 214px; width: 1460px; z-index: 2; }}
    .sub-win {{
      position: absolute; right: 64px; bottom: 54px; width: 650px; z-index: 4;
      border-radius: 16px; overflow: hidden;
      border: 1.5px solid rgba(252,179,52,0.52);
      box-shadow: 0 32px 84px rgba(0,0,0,0.72), 0 0 0 1px rgba(0,0,0,0.5);
    }}
    .sub-label {{
      position: absolute; right: 86px; bottom: 454px; z-index: 5;
      background: #fcb334; color: #191814; font-size: 12.5px; font-weight: 700;
      padding: 5px 12px; border-radius: 999px; box-shadow: 0 8px 20px rgba(0,0,0,0.4);
    }}
    .crop-box {{ width: 100%; height: 390px; overflow: hidden; background: #1c1c1c; }}
    .crop-box img {{ width: 1440px; transform: translate(-790px, -472px); display: block; }}
    .chip-1 {{ position: absolute; left: 76px; bottom: 56px; z-index: 5; }}
    .chip-2 {{ position: absolute; left: 368px; bottom: 56px; z-index: 5; }}
    </style></head><body>
    <div class="canvas">
      <div class="grid"></div>
      <div class="top">
        <div>
          <div class="pill"><span class="dot"></span>{c["s1_pill"]}</div>
          <div class="title">{c["s1_title"]}</div>
          <div class="sub">{c["s1_sub"]}</div>
        </div>
        <div class="tags">
          <div class="glass-chip"><span class="dot green"></span>{c["s1_tag1"]}</div>
          <div class="glass-chip"><span class="dot teal"></span>{c["s1_tag2"]}</div>
        </div>
      </div>
      <div class="main-win win"><img src="{main_uri}" alt="capture"></div>
      <div class="sub-label">{c["s1_sublabel"]}</div>
      <div class="sub-win"><div class="crop-box"><img src="{flutter_uri}" alt="detail crop"></div></div>
      <div class="glass-chip chip-1"><span class="dot"></span>{c["s1_chip1"]}</div>
      <div class="glass-chip chip-2"><span class="dot green"></span>{c["s1_chip2"]}</div>
    </div>
    </body></html>"""


def build_mobile_collab_html(c: dict, qr_uri: str, android_uri: str, mobile_real_uri: str) -> str:
    return f"""<!doctype html><html><head><meta charset="utf-8"><style>
    {BASE_CSS}
    .top {{ position: relative; z-index: 2; padding: 52px 76px 0; display: flex; justify-content: space-between; align-items: flex-end; }}
    .title {{ font-size: 38px; font-weight: 800; letter-spacing: -0.025em; margin-top: 12px; }}
    .sub {{ font-size: 16px; color: #9ca3af; margin-top: 6px; }}
    .stage {{
      position: relative; z-index: 2;
      margin: 40px 76px 0;
      display: grid;
      grid-template-columns: 1fr 1fr 446px;
      gap: 30px;
      align-items: center;
      height: 830px;
    }}
    .desk-card {{
      position: relative;
      border-radius: 18px; overflow: hidden;
      border: 1px solid rgba(255,255,255,0.14);
      background: #1d1e22;
      box-shadow: 0 32px 84px rgba(0,0,0,0.62);
    }}
    .desk-card .card-head {{
      padding: 14px 18px;
      display: flex; align-items: center; justify-content: space-between;
      border-bottom: 1px solid rgba(255,255,255,0.08);
      font-size: 13.5px; font-weight: 600; color: #e5e7eb;
    }}
    .desk-card .card-head span.tag {{
      font-size: 11px; color: #fcb334; background: rgba(252,179,52,0.14);
      padding: 3px 9px; border-radius: 999px;
    }}
    .qr-crop {{ width: 100%; height: 610px; overflow: hidden; position: relative; background: #1c1c1c; }}
    .qr-crop img {{ position: absolute; width: 1320px; left: 50%; top: 50%; transform: translate(-50%, -50%); }}
    .and-crop {{ width: 100%; height: 470px; overflow: hidden; position: relative; background: #1c1c1c; }}
    .and-crop img {{ position: absolute; width: 1380px; left: 50%; top: 50%; transform: translate(-50%, -50%); }}
    .info-strip {{
      padding: 16px 20px;
      background: rgba(255,255,255,0.03);
      border-top: 1px solid rgba(255,255,255,0.07);
      font-size: 13px; color: #9ca3af; line-height: 1.6;
    }}
    .info-strip b {{ color: #f3f4f6; }}
    .phone-col {{ display: flex; flex-direction: column; align-items: center; gap: 14px; }}
    .phone {{
      width: 422px;
      height: 752px;
      border-radius: 44px;
      padding: 11px;
      background: linear-gradient(145deg, #3c3e45 0%, #1c1d22 50%, #2a2b31 100%);
      box-shadow: 0 38px 94px rgba(0,0,0,0.72), inset 0 1px 1px rgba(255,255,255,0.28);
    }}
    .phone-screen {{
      width: 100%; height: 100%;
      border-radius: 34px;
      background: #141518;
      overflow: hidden;
      position: relative;
    }}
    .phone-screen img {{
      width: 100%; height: 100%;
      object-fit: cover;
      object-position: center top;
      display: block;
    }}
    .phone-cap {{
      font-size: 12.5px; font-weight: 600; color: #cbd5e1;
      background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.12);
      padding: 5px 14px; border-radius: 999px;
    }}
    </style></head><body>
    <div class="canvas">
      <div class="grid"></div>
      <div class="top">
        <div>
          <div class="pill"><span class="dot teal"></span>{c["s2_pill"]}</div>
          <div class="title">{c["s2_title"]}</div>
          <div class="sub">{c["s2_sub"]}</div>
        </div>
        <div class="glass-chip"><span class="dot green"></span>{c["s2_tag"]}</div>
      </div>

      <div class="stage">
        <div class="desk-card">
          <div class="card-head">
            <span>{c["s2_c1_t"]}</span>
            <span class="tag">{c["s2_c1_tag"]}</span>
          </div>
          <div class="qr-crop"><img src="{qr_uri}" alt="QR"></div>
        </div>

        <div class="desk-card">
          <div class="card-head">
            <span>{c["s2_c2_t"]}</span>
            <span class="tag">{c["s2_c2_tag"]}</span>
          </div>
          <div class="and-crop"><img src="{android_uri}" alt="Android cert dialog"></div>
          <div class="info-strip">{c["s2_c2_info"]}</div>
        </div>

        <div class="phone-col">
          <div class="phone">
            <div class="phone-screen">
              <img src="{mobile_real_uri}" alt="Real Android 15 qing mobile client">
            </div>
          </div>
          <div class="phone-cap">{c["s2_phone_badge"]}</div>
        </div>
      </div>
    </div>
    </body></html>"""


def build_themes_html(c: dict, dark_uri: str, light_uri: str, stats_uri: str) -> str:
    sw_html = "".join(
        f'<span style="display:inline-flex;align-items:center;gap:6px;padding:6px 11px;border-radius:999px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.1);font-size:12px;color:#e5e7eb">'
        f'<i style="width:10px;height:10px;border-radius:999px;background:{col};display:inline-block"></i>{name}</span>'
        for col, name in c["s3_swatches"]
    )
    return f"""<!doctype html><html><head><meta charset="utf-8"><style>
    {BASE_CSS}
    .top {{ position: relative; z-index: 2; padding: 52px 76px 0; display: flex; justify-content: space-between; align-items: flex-end; }}
    .title {{ font-size: 38px; font-weight: 800; letter-spacing: -0.025em; margin-top: 12px; }}
    .sub {{ font-size: 16px; color: #9ca3af; margin-top: 6px; }}
    .compare {{
      position: relative; z-index: 2;
      margin: 38px 76px 0;
      width: 1768px; height: 730px;
      border-radius: 18px;
      overflow: hidden;
      border: 1px solid rgba(255,255,255,0.14);
      box-shadow: 0 36px 94px rgba(0,0,0,0.64);
      background: #1c1c1c;
    }}
    .compare img {{ position: absolute; left: 0; top: 0; width: 100%; height: auto; }}
    .compare .light-layer {{
      position: absolute; inset: 0;
      clip-path: polygon(54% 0, 100% 0, 100% 100%, 42% 100%);
    }}
    .split-line {{ position: absolute; inset: 0; pointer-events: none; }}
    .badge-dark {{ position: absolute; left: 26px; bottom: 22px; z-index: 5; background: rgba(20,22,26,0.88); color: #f3f4f6; padding: 6px 14px; border-radius: 999px; font-size: 13px; font-weight: 600; border: 1px solid rgba(255,255,255,0.18); }}
    .badge-light {{ position: absolute; right: 26px; top: 20px; z-index: 5; background: rgba(255,255,255,0.92); color: #14171f; padding: 6px 14px; border-radius: 999px; font-size: 13px; font-weight: 600; border: 1px solid rgba(15,23,42,0.12); }}
    .stats-float {{
      position: absolute; right: 104px; bottom: 242px; width: 322px; z-index: 6;
      border-radius: 14px; overflow: hidden;
      border: 1.5px solid rgba(252,179,52,0.55);
      box-shadow: 0 28px 72px rgba(0,0,0,0.68);
      background: #1c1c1c;
    }}
    .stats-float-cap {{
      padding: 9px 14px; background: #232428; border-bottom: 1px solid rgba(255,255,255,0.08);
      font-size: 12px; font-weight: 700; color: #fcb334; display: flex; justify-content: space-between;
    }}
    .stats-crop {{ width: 322px; height: 356px; overflow: hidden; }}
    .stats-crop img {{ width: 1440px; transform: translate(-44px, -78px); display: block; }}
    .swatch-bar {{
      position: relative; z-index: 2;
      margin: 26px 76px 0;
      display: flex; align-items: center; justify-content: space-between;
    }}
    .swatches {{ display: flex; gap: 10px; flex-wrap: wrap; }}
    .sw-note {{ font-size: 13.5px; color: #9ca3af; font-weight: 600; }}
    </style></head><body>
    <div class="canvas">
      <div class="grid"></div>
      <div class="top">
        <div>
          <div class="pill"><span class="dot"></span>{c["s3_pill"]}</div>
          <div class="title">{c["s3_title"]}</div>
          <div class="sub">{c["s3_sub"]}</div>
        </div>
        <div class="glass-chip"><span class="dot teal"></span>{c["s3_tag"]}</div>
      </div>

      <div class="compare">
        <img src="{dark_uri}" alt="dark theme">
        <div class="light-layer"><img src="{light_uri}" alt="light theme"></div>
        <svg class="split-line" viewBox="0 0 1768 730" preserveAspectRatio="none">
          <line x1="955" y1="0" x2="742" y2="730" stroke="#fcb334" stroke-width="3.5" opacity="0.9"/>
        </svg>
        <div class="badge-dark">{c["s3_dark"]}</div>
        <div class="badge-light">{c["s3_light"]}</div>
      </div>

      <div class="stats-float">
        <div class="stats-float-cap"><span>{c["s3_stats_cap"]}</span><span>{c["s3_stats_r"]}</span></div>
        <div class="stats-crop"><img src="{stats_uri}" alt="stats"></div>
      </div>

      <div class="swatch-bar">
        <div class="swatches">{sw_html}</div>
        <div class="sw-note">{c["s3_note"]}</div>
      </div>
    </div>
    </body></html>"""


def build_breakpoint_diff_html(c: dict, diff_uri: str, bp_uri: str) -> str:
    return f"""<!doctype html><html><head><meta charset="utf-8"><style>
    {BASE_CSS}
    .top {{ position: relative; z-index: 2; padding: 52px 76px 0; display: flex; justify-content: space-between; align-items: flex-end; }}
    .title {{ font-size: 38px; font-weight: 800; letter-spacing: -0.025em; margin-top: 12px; }}
    .sub {{ font-size: 16px; color: #9ca3af; margin-top: 6px; }}
    .tags {{ display: flex; gap: 10px; }}
    .main-win {{ position: absolute; left: 76px; top: 212px; width: 1420px; z-index: 2; }}
    .sub-win {{
      position: absolute; right: 60px; bottom: 52px; width: 690px; z-index: 4;
      border-radius: 16px; overflow: hidden;
      border: 1.5px solid rgba(167,139,250,0.65);
      box-shadow: 0 32px 84px rgba(0,0,0,0.75), 0 0 0 1px rgba(0,0,0,0.5);
    }}
    .sub-label {{
      position: absolute; right: 82px; bottom: 462px; z-index: 5;
      background: #a78bfa; color: #13111c; font-size: 12.5px; font-weight: 700;
      padding: 5px 13px; border-radius: 999px; box-shadow: 0 8px 20px rgba(0,0,0,0.45);
    }}
    .crop-box {{ width: 100%; height: 400px; overflow: hidden; background: #1c1c1c; }}
    .crop-box img {{ width: 1440px; transform: translate(-750px, -455px); display: block; }}
    .chip-1 {{ position: absolute; left: 76px; bottom: 54px; z-index: 5; }}
    .chip-2 {{ position: absolute; left: 420px; bottom: 54px; z-index: 5; }}
    </style></head><body>
    <div class="canvas">
      <div class="grid"></div>
      <div class="top">
        <div>
          <div class="pill"><span class="dot purple"></span>{c["s4_pill"]}</div>
          <div class="title">{c["s4_title"]}</div>
          <div class="sub">{c["s4_sub"]}</div>
        </div>
        <div class="tags">
          <div class="glass-chip"><span class="dot purple"></span>{c["s4_tag1"]}</div>
          <div class="glass-chip"><span class="dot green"></span>{c["s4_tag2"]}</div>
        </div>
      </div>
      <div class="main-win win"><img src="{diff_uri}" alt="Standalone Session Diff"></div>
      <div class="sub-label">{c["s4_sublabel"]}</div>
      <div class="sub-win"><div class="crop-box"><img src="{bp_uri}" alt="Breakpoint Snapshot Diff"></div></div>
      <div class="glass-chip chip-1"><span class="dot purple"></span>{c["s4_chip1"]}</div>
      <div class="glass-chip chip-2"><span class="dot"></span>{c["s4_chip2"]}</div>
    </div>
    </body></html>"""


def make_gif_from_clip(lang: str, clip_name: str, out_name: str, fps: int = 12, width: int = 800) -> None:
    clip_dir = CLIPS_ROOT / lang / clip_name
    frames = sorted(clip_dir.glob("f_*.png"))
    if not frames:
        print(f"[compose:{lang}] 跳过 {out_name}：未找到帧序列 {clip_dir}", flush=True)
        return

    ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    TMP_DIR.mkdir(parents=True, exist_ok=True)
    out_path = OUT_ROOT / lang / out_name
    palette = TMP_DIR / f"{lang}_{clip_name}_pal.png"
    pattern = str(clip_dir / "f_%04d.png")

    cmd_pal = [
        ffmpeg, "-y", "-framerate", str(fps), "-i", pattern,
        "-vf", f"scale={width}:-1:flags=lanczos,palettegen=max_colors=128:stats_mode=diff",
        str(palette),
    ]
    subprocess.run(cmd_pal, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    cmd_gif = [
        ffmpeg, "-y", "-framerate", str(fps), "-i", pattern, "-i", str(palette),
        "-lavfi", f"scale={width}:-1:flags=lanczos [x]; [x][1:v] paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle",
        "-loop", "0", str(out_path),
    ]
    subprocess.run(cmd_gif, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    kb = out_path.stat().st_size / 1024
    print(f"[compose] {out_path.relative_to(OUT_ROOT)} ({width}px, {fps}fps, {kb:.0f} KB, {len(frames)} frames)", flush=True)


def compose_lang(page, lang: str, icon_uri: str) -> None:
    raw_dir = RAW_ROOT / lang
    out_dir = OUT_ROOT / lang
    out_dir.mkdir(parents=True, exist_ok=True)
    c = COPY[lang]

    dark_uri = img_data_uri(raw_dir / "raw_main_dark.png")
    light_uri = img_data_uri(raw_dir / "raw_main_light.png")
    flutter_uri = img_data_uri(raw_dir / "raw_flutter_flow.png")
    bp_uri = img_data_uri(raw_dir / "raw_bp_diff_detail.png")
    diff_uri = img_data_uri(raw_dir / "raw_diff_window.png")
    stats_uri = img_data_uri(raw_dir / "raw_stats.png")
    qr_uri = img_data_uri(raw_dir / "raw_cert_qr.png")
    android_uri = img_data_uri(raw_dir / "raw_cert_android.png")
    mobile_real_uri = img_data_uri(raw_dir / "raw_mobile_app.png")

    render_html_to_png(page, build_hero_html(c, dark_uri, icon_uri, light=False), out_dir / "hero-dark.png", 1920, 1200)
    render_html_to_png(page, build_hero_html(c, light_uri, icon_uri, light=True), out_dir / "hero-light.png", 1920, 1200)
    render_html_to_png(page, build_capture_inspect_html(c, dark_uri, flutter_uri), out_dir / "capture-inspect.png", 1920, 1200)
    render_html_to_png(page, build_mobile_collab_html(c, qr_uri, android_uri, mobile_real_uri), out_dir / "mobile-collab-flutter.png", 1920, 1200)
    render_html_to_png(page, build_themes_html(c, dark_uri, light_uri, stats_uri), out_dir / "themes-appearance.png", 1920, 1200)
    render_html_to_png(page, build_breakpoint_diff_html(c, diff_uri, bp_uri), out_dir / "breakpoint-diff.png", 1920, 1200)

    make_gif_from_clip(lang, "clip_capture_inspect", "demo-capture-inspect.gif", fps=12, width=800)
    make_gif_from_clip(lang, "clip_mobile_cert", "demo-mobile-cert.gif", fps=12, width=800)
    make_gif_from_clip(lang, "clip_theme_stats", "demo-theme-stats.gif", fps=12, width=800)


def main() -> None:
    icon_uri = img_data_uri(ICON_PATH)
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True, args=["--disable-gpu-sandbox"])
        page = browser.new_page(device_scale_factor=1)
        for lang in ("en", "zh"):
            compose_lang(page, lang, icon_uri)
        browser.close()
    print("\n[compose] 中英双语精装静图与轻量动图全部合成完成！", flush=True)


if __name__ == "__main__":
    main()
