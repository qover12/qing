// ============================================================
// 启动打点与启动遮罩（工单 #26 入口骨架）。
//
// 阶段计时口径与旧前端完全一致（core_icons_state.js + settings_rewrite_win.js）：
// - markBoot(k)：记录相对时间原点（模块解析时）的毫秒数（四舍五入到整数）；
// - 首帧（requestAnimationFrame）打 firstPaint 并把全部 marks 一次性 POST /api/boot-mark
//   （payload `{tag:'web', marks:{<阶段名>:<ms>}}`，keepalive，fire-and-forget）；
// - /qr 入口上报 scriptStart / initStart / firstPaint（themeLoaded 等是主窗阶段，不在此处）。
//
// 遮罩契约（壳契约「启动/退出遮罩」）：#bootMask 常驻挂载，显隐只切 .hide 类；
// hideBootMask 淡出后把元素移出渲染树（display:none），下一帧移除 body.booting。
// ============================================================
import { postJSON } from './api/http';

const BOOT_MARK_URL = '/api/boot-mark';

/** 时间原点：模块解析到这里的时刻（与旧前端 __T0 同语义） */
const T0 =
  typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();

const marks: Record<string, number> = {};

/** 记录一个启动阶段（相对时间原点的毫秒数） */
export function markBoot(k: string): void {
  try {
    const now = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
    marks[k] = Math.round(now - T0);
  } catch {
    /* 打点绝不影响启动流程 */
  }
}

/** 一次性上报全部阶段（fire-and-forget：失败静默，绝不阻塞、绝不抛错） */
function bootFlush(): void {
  postJSON(BOOT_MARK_URL, { tag: 'web', marks }, { keepalive: true }).catch(() => {});
}

/** 首帧已画（遮罩已在 DOM、下一帧即上屏）→ 打 firstPaint 并上报（同旧前端 core_icons_state.js） */
export function bootMarkFirstPaintAndFlush(): void {
  try {
    requestAnimationFrame(() => {
      try {
        markBoot('firstPaint');
        bootFlush();
      } catch {
        /* ignore */
      }
    });
  } catch {
    /* 无 rAF 的极端环境不上报 */
  }
}

let childWinReadyNotified = false;

function notifyChildWinReady(): void {
  if (childWinReadyNotified) return;
  childWinReadyNotified = true;
  try {
    const fn = (window as unknown as { childWinReady?: () => void }).childWinReady;
    if (typeof fn === 'function') fn();
  } catch {
    /* ignore */
  }
}

/**
 * 淡出启动遮罩并结束「启动中」状态（与旧前端 hideBootMask 同构）：
 * - 桌面壳独立子窗（存在 window.childWinReady）此刻处于隐藏态：直接撤掉遮罩、移除 body.booting
 *   并立即回调 childWinReady()，不走 rAF（隐藏 HWND 下 Chromium 会节流 rAF 导致触发 350ms 兜底）；
 * - 其余场景：① 加 .hide（透明度过渡淡出）；② 过渡结束后 display:none 移出渲染树；
 *   ③ 淡出已开始的下一帧移除 body.booting。
 */
export function hideBootMask(): void {
  const m = document.getElementById('bootMask');
  const hasChildWinReady =
    typeof (window as unknown as { childWinReady?: () => void }).childWinReady === 'function';
  if (hasChildWinReady) {
    if (m) {
      m.classList.add('hide');
      m.style.display = 'none';
    }
    try {
      document.body.classList.remove('booting');
    } catch {
      /* ignore */
    }
    notifyChildWinReady();
    return;
  }
  if (m) {
    m.classList.add('hide');
    window.setTimeout(() => {
      m.style.display = 'none';
    }, 240);
  }
  try {
    requestAnimationFrame(() => {
      document.body.classList.remove('booting');
    });
  } catch {
    try {
      document.body.classList.remove('booting');
    } catch {
      /* ignore */
    }
  }
}
