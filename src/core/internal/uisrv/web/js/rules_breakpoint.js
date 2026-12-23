/* ==================== 断点====================
   两个独立窗口：
     /breakpoint —— 断点列表（管理规则：名称 / 匹配条件 / 请求 / 响应）
     /bpexec     —— 断点执行器（处置被拦下的请求/响应）
   配置落在内核 config 目录的 breakpoints.json，接口见 internal/uisrv/breakpoint.go。 */

const BREAKPOINT_WIN = location.pathname.replace(/\/+$/, '') === '/breakpoint';
// 断点详情窗：一条断点一个窗，?id= 交接（同 /rewriteedit）。
const BPEDIT_WIN     = location.pathname.replace(/\/+$/, '') === '/bpedit';
const BPEDIT_ID      = (()=>{ try{ return new URLSearchParams(location.search).get('id') || ''; }catch(e){ return ''; } })();
const BP_PRESET_FOLDER_KEY = 'qing.bp.presetFolder';
const BPEXEC_WIN     = location.pathname.replace(/\/+$/, '') === '/bpexec';
// 独立「断点执行器·响应窗」：只管 phase=response 的待办。
// 为什么拆：请求断点改「方法/URL/头/体」，响应断点改「状态码/头/体」，
// 可编辑字段完全不同，混在一条 tab 里既易误操作、标题又反复跳变。
const BPRES_WIN     = location.pathname.replace(/\/+$/, '') === '/bpresp';
// 见 SPEC/ref §12
const GATEWAY_WIN    = location.pathname.replace(/\/+$/, '') === '/gateway';
// 镜像与脚本各自独立窗口，各自有路由与 body class。
const MIRROR_WIN     = location.pathname.replace(/\/+$/, '') === '/mirror';
const SCRIPT_WIN     = location.pathname.replace(/\/+$/, '') === '/script';
// ：脚本列表 / 脚本编辑器 / 脚本模板各自独立窗口。
const SCRIPT_EDIT_WIN = location.pathname.replace(/\/+$/, '') === '/scriptedit';
const SCRIPT_TPL_WIN  = location.pathname.replace(/\/+$/, '') === '/scripttpl';

// SSL 代理窗口 / SSL 自动绕行窗口：独立窗口，见 cmd/desktop/sslwindow_windows.go
const SSL_WIN        = location.pathname.replace(/\/+$/, '') === '/ssl';
const SSL_AB_WIN     = location.pathname.replace(/\/+$/, '') === '/ssl-autobypass';
const UPSTREAM_WIN   = location.pathname.replace(/\/+$/, '') === '/upstream';

// 见 SPEC/ref §10
const QR_WIN         = location.pathname.replace(/\/+$/, '') === '/qr';
const QR_URL_KEY     = 'qing.qr.url';

// 断点配置（字段与 Go 侧 proxy.BreakpointStore / Breakpoint 一一对应）
state.bp = { enabled:false, folders:[], items:[] };
// 「整套断点是否已从内核成功载入过」：写回前的闸门。
// 没有它的话，任何**从没载入过**的窗口一旦触发保存，就会把默认空配置整包覆盖上去，
// 把用户的断点规则清空 —— 重写侧吃过这个亏（见 rwSaveConfig 的注释）。
state.bpLoaded = false;
state.bpSel = new Set();     // 多选：选中的断点 id
state.bpSelF = new Set();    // （问题3）：多选：选中的文件夹名
state.bpDlgFolder = '';      // （批二）：「在此文件夹新建断点」预置的归属夹
state.bpAnchor = null;       // Shift 连选的锚点（语义同列表页：上次点的那行）
state.bpSearch = '';         // 搜索关键字
state.bpOpen = new Set();    // 已展开的文件夹名
state.bpMenuId = '';         // 右键菜单当前指向的断点 id

// 顶栏右键「添加断点」→ 列表窗口直接弹新建对话框的跨窗口传令键
// （沿用工程里的 localStorage + storage 事件 handoff，见拦截器「打开」）。
const BP_NEW_KEY = 'qing.bp.new';

const BP_METHODS = ['ANY','GET','POST','PUT','DELETE','PATCH','HEAD','OPTIONS'];

// ---------- 小工具 ----------

function bpEsc(s){ return qEsc(s); }

function bpFind(id){ return state.bp.items.find(b => b.id === id) || null; }
function bpIdx(id){ return state.bp.items.findIndex(b => b.id === id); }
function bpNewId(){ return 'bp' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

// 文件夹归属：引用了不存在的文件夹时退回根目录（防止导入的文件结构残缺导致条目消失）
function bpFolderOf(b){
  const fp = (b && b.folder && window.QRFOLDER) ? QRFOLDER.norm(b.folder) : ((b && b.folder) || '');
  const list = (state.bp && Array.isArray(state.bp.folders)) ? state.bp.folders : [];
  return (fp && list.indexOf(fp) >= 0) ? fp : '';
}

// ---------- 数据层 ----------

async function bpLoad(opts){
  const skipIcons = !!(opts && opts.skipIcons);
  try{
    const r = await fetch(CORE + '/api/breakpoints');
    if(!r.ok) return false;
    const d = await r.json();
    state.bp.enabled = !!d.enabled;
    state.bp.folders = Array.isArray(d.folders) ? d.folders.slice() : [];
    state.bp.items   = Array.isArray(d.items)   ? d.items.slice()   : [];
    state.bpLoaded = true;
    const ctxMenu = document.getElementById('bpCtx');
    if(ctxMenu) ctxMenu._bpTree = null;
    // 载入即刷新顶栏图标 —— 主界面正是靠这一步把「断点已禁用」改成真实状态
    if(!skipIcons && typeof refreshQuickIcons === 'function') refreshQuickIcons();
    return true;
  }catch(e){ return false; }
}

async function bpSave(silent){
  // 载入前不许写回（否则空配置会把用户的断点清光，见 state.bpLoaded 的说明）
  if(!state.bpLoaded){
    // silent 只影响成功路径；失败一律提示，绝不被 silent 吞掉
    toast(QI18N.t('bp.save_not_loaded'));
    return false;
  }
  try{
    const r = await coreFetch(CORE + '/api/breakpoints', {
      method: 'PUT',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify(state.bp),
    });
    if(!r.ok){ toast(QI18N.t('bp.save_fail_http', { status: r.status })); return false; }
    // 写成功后广播，让主界面顶栏图标与其它窗口跟着刷新
    if(typeof signalCrossWindowSync === 'function') signalCrossWindowSync();
    return true;
  }catch(e){ toast(QI18N.t('bp.save_fail_msg', { msg: coreErrText(e) })); return false; }
}

// ---------- 总开关（主界面顶栏左键）与快捷菜单（右键）----------
// 与重写的 rwToggleEnabled / rwCtxOpen 同一套语义：左键切总开关、右键出菜单、
// 「管理列表」在菜单里（重写是「管理规则」，打开列表另走入口）。
// 断点独有的「命中弹窗/执行器」不在这里，保持原样。

let _bpQuickSaving = false;
let _bpQuickDirty = false;
let _bpQuickSeq = 0;
let _bpQuickConfirmed = null;

function bpCaptureQuickSnap(){
  const items = new Map();
  (state.bp && state.bp.items || []).forEach(b => { if(b && b.id) items.set(b.id, b.enabled !== false); });
  return { enabled: !!(state.bp && state.bp.enabled === true), items };
}

function bpRestoreQuickSnap(snap){
  if(!snap || !state.bp) return;
  state.bp.enabled = !!snap.enabled;
  (state.bp.items || []).forEach(b => {
    if(b && b.id && snap.items.has(b.id)) b.enabled = snap.items.get(b.id);
  });
}

// 原地同步顶栏断点快捷菜单的开关态与置灰态，避免重设 innerHTML 销毁节点吞掉快速连点。
function bpCtxSyncDOM(){
  const m = document.getElementById('bpCtx');
  if(!m || !m.isConnected) return;
  const on = !!(state.bp && state.bp.enabled === true);
  const locked = !on;
  const lockedWhy = QI18N.t('bp.master_off');
  const itemById = new Map();
  const bpItems = (state.bp && Array.isArray(state.bp.items)) ? state.bp.items : [];
  for(let i = 0; i < bpItems.length; i++){
    const it = bpItems[i];
    if(it && it.id) itemById.set(it.id, it);
  }
  const tgl = m.querySelector('.mi[data-c="toggle"] > span:first-child');
  if(tgl) tgl.textContent = on ? QI18N.t('rl.disable') : QI18N.t('rl.enable');
  if(locked){
    const oldSub = document.getElementById('bpCtxSub');
    if(oldSub){ if(window.QMOTION) QMOTION.leaveAndRemove(oldSub, 'menu'); else oldSub.remove(); }
    if(window.QRFOLDER && QRFOLDER.cascade) QRFOLDER.cascade.close(0);
  }
  m.querySelectorAll('.mi[data-bpgsub]').forEach(el => {
    el.classList.toggle('dis', locked);
    el.setAttribute('aria-disabled', locked ? 'true' : 'false');
    if(locked) el.setAttribute('data-why', lockedWhy);
    else el.removeAttribute('data-why');
    const chev = el.querySelector('.chev');
    if(chev) chev.textContent = locked ? '' : '›';
  });
  m.querySelectorAll('.mi[data-bptoggle]').forEach(el => {
    el.classList.toggle('dis', locked);
    el.setAttribute('aria-disabled', locked ? 'true' : 'false');
    if(locked) el.setAttribute('data-why', lockedWhy);
    else el.removeAttribute('data-why');
    const b = itemById.get(el.getAttribute('data-bptoggle'));
    const chkEl = el.querySelector('.ctxchk');
    if(chkEl && b) chkEl.textContent = (b.enabled !== false) ? '✓' : '';
  });
  const sub = document.getElementById('bpCtxSub');
  if(sub && sub.isConnected){
    sub.querySelectorAll('.mi[data-bptoggle]').forEach(el => {
      el.classList.toggle('dis', locked);
      el.setAttribute('aria-disabled', locked ? 'true' : 'false');
      const b = itemById.get(el.getAttribute('data-bptoggle'));
      const chkEl = el.querySelector('.ctxchk');
      if(chkEl && b) chkEl.textContent = (b.enabled !== false) ? '✓' : '';
    });
  }
  if(window.QRFOLDER && QRFOLDER.cascade){
    QRFOLDER.cascade.syncRules({
      locked,
      lockedWhy,
      isEnabledById: (id) => {
        const b = itemById.get(id);
        return b ? (b.enabled !== false) : null;
      },
    });
  }
}

function bpSyncQuickUI(){
  const isBpListVisible = (typeof BREAKPOINT_WIN !== 'undefined' && BREAKPOINT_WIN) ||
    (document.body && document.body.classList.contains('bpwin'));
  if(isBpListVisible && typeof bpRender === 'function' && document.getElementById('bpRows')) bpRender();
  if(typeof refreshQuickIcons === 'function') refreshQuickIcons();
  bpCtxSyncDOM();
}

// 串行合并写回断点开关与单条启停，避免高频连点并发 PUT 乱序覆盖。
async function bpFlushQuickSave(){
  if(_bpQuickSaving){ _bpQuickDirty = true; return; }
  _bpQuickSaving = true;
  try{
    while(_bpQuickDirty){
      _bpQuickDirty = false;
      const sentSeq = _bpQuickSeq;
      const sentSnap = bpCaptureQuickSnap();
      const ok = await bpSave(true);
      if(ok){
        _bpQuickConfirmed = sentSnap;
      }else if(!_bpQuickDirty && _bpQuickSeq === sentSeq){
        bpRestoreQuickSnap(_bpQuickConfirmed);
        bpSyncQuickUI();
        toast(QI18N.t('bp.unsaved_reverted'));
      }
    }
  }finally{
    _bpQuickSaving = false;
  }
}

async function bpToggleEnabled(){
  if(!state.bpLoaded) await bpLoad();
  if(!state.bpLoaded){ toast(QI18N.t('bp.not_loaded_toggle')); return; }
  if(!_bpQuickSaving) _bpQuickConfirmed = bpCaptureQuickSnap();
  const want = !(state.bp.enabled === true);
  state.bp.enabled = want;
  _bpQuickSeq++;
  _bpQuickDirty = true;
  bpSyncQuickUI();
  toast(want ? QI18N.t('bp.master_on') : QI18N.t('bp.master_off_toast'));
  return bpFlushQuickSave();
}

function bpToggleRuleQuick(id){
  const b = bpFind(id);
  if(!b) return Promise.resolve();
  if(!_bpQuickSaving) _bpQuickConfirmed = bpCaptureQuickSnap();
  const want = !(b.enabled !== false);
  b.enabled = want;
  _bpQuickSeq++;
  _bpQuickDirty = true;
  bpSyncQuickUI();
  toast(want ? QI18N.t('rl.rule_enabled_name', { name: b.name || QI18N.t('rl.unnamed') }) : QI18N.t('rl.rule_disabled_name', { name: b.name || QI18N.t('rl.unnamed') }));
  return bpFlushQuickSave();
}

// 断点快捷菜单（顶栏右键）——**照 rwCtxHTML / rwCtxOpen 镜像**（用户给的图就是这个结构：
// 启用 / 规则1..N（带 ✓，可点开关）/ 文件夹 › 子菜单 / 添加断点 / 管理断点）。
// 与重写共用 .bpmenu.rwctx 的样式（勾选槽 padding 已在 CSS 里固定，加 ✓ 不会挪动文字）。
function bpCtxHTML(){
  const item = (act, label, sc, dis) => {
    const scText = sc ? (window.QPLAT ? QPLAT.formatShortcut(sc) : sc) : '';
    return '<div class="mi ' + (dis ? 'dis' : '') + '" data-c="' + act + '"><span>' + label + '</span><span class="sc">' + scText + '</span></div>';
  };
  const chk = (on) => '<span class="ctxchk">' + (on ? '✓' : '') + '</span>';
  const locked = !(state.bp && state.bp.enabled === true);
  const lockedWhy = locked ? ' data-why="' + esc(QI18N.t('bp.master_off')) + '"' : '';

  // 与重写一致：Ctrl+Shift+B = 切总开关，「添加 / 管理」在禁用态也保持可点。
  const bpSc = (k, fb) => (window.QSC && typeof QSC.getText === 'function') ? QSC.getText('rule.breakpoint.' + k) : fb;
  let h = item('toggle', locked ? QI18N.t('rl.enable') : QI18N.t('rl.disable'), bpSc('toggle', 'Ctrl+Shift+B'));
  h += '<div class="sep"></div>';

  let n = 0;
  const rawFolders = (state.bp && Array.isArray(state.bp.folders)) ? state.bp.folders : [];
  const allFolders = window.QRFOLDER ? QRFOLDER.ensureAncestors(rawFolders) : rawFolders;
  const folderSet = new Set(rawFolders);
  const rootFolders = window.QRFOLDER ? allFolders.filter(f => !QRFOLDER.parent(f)) : allFolders;
  const ruleWord = esc(QI18N.t('rl.rule_word'));
  const unnamedText = QI18N.t('rl.unnamed');
  rootFolders.forEach(f => {
    n++;
    h += '<div class="mi' + (locked ? ' dis' : '') + '" data-bpgsub="' + bpEsc(f) + '"' + lockedWhy + '><span>' + ruleWord + n + ': ' + bpEsc(f) +
         '</span><span class="chev">' + (locked ? '' : '›') + '</span></div>';
  });
  (state.bp.items || []).forEach(b => {
    const fp = (b && b.folder && window.QRFOLDER) ? QRFOLDER.norm(b.folder) : ((b && b.folder) || '');
    if(fp && folderSet.has(fp)) return;
    n++;
    h += '<div class="mi' + (locked ? ' dis' : '') + '" data-bptoggle="' + bpEsc(b.id) + '"' + lockedWhy + '>' + chk(b.enabled !== false) +
         '<span>' + ruleWord + n + ': ' + bpEsc(b.name || unnamedText) + '</span><span class="sc"></span></div>';
  });
  if(!n) h += '<div class="mi dis"><span>' + esc(QI18N.t('bp.no_bps_paren')) + '</span><span class="sc"></span></div>';

  h += '<div class="sep"></div>';
  h += item('new', QI18N.t('bp.add_bp'), bpSc('add', 'Shift+Alt+B'));
  h += item('manage', QI18N.t('bp.manage_bp'), bpSc('manage', 'Alt+B'));
  return h;
}

function bpCtxClose(){
  const m = document.getElementById('bpCtx');
  if(m){ if(window.QMOTION) QMOTION.leaveAndRemove(m, 'menu'); else m.remove(); }
  const sub = document.getElementById('bpCtxSub');
  if(sub){ if(window.QMOTION) QMOTION.leaveAndRemove(sub, 'menu'); else sub.remove(); }
  if(window.QRFOLDER && QRFOLDER.cascade) QRFOLDER.cascade.close(0);
}

// 打开顶栏「断点」的快捷菜单（右键触发）。子菜单展开见 bpCtxBindHover。
function bpCtxOpen(x, y){
  bpCtxClose();
  const m = document.createElement('div');
  m.id = 'bpCtx';
  m.className = 'bpmenu rwctx';
  m.innerHTML = bpCtxHTML();
  m.classList.add('show');        // ⚠ 必须！.bpmenu 默认 display:none，只有 .show 才可见
  document.body.appendChild(m);
  // ：定位统一走 ctxPlace（真实尺寸 + 下方放不下向上翻）
  ctxPlace(m, x, y, 8);
  bpCtxBindHover(m);
}

// 主菜单上的点击 / 悬停（文件夹展开子菜单），与重写的 rwCtx 行为一致。
function bpCtxBindHover(m){
  m.onclick = async (e) => {
    const mi = e.target.closest('.mi'); if(!mi) return;
    if(mi.classList.contains('dis')){
      if(mi.dataset.why) toast(mi.dataset.why);
      return;
    }
    const id = mi.getAttribute('data-bptoggle');
    if(id){                                   // 单条规则：原地开/关，不关闭菜单
      bpToggleRuleQuick(id);
      return;
    }
    const g = e.target.closest ? e.target.closest('.mi[data-bpgsub]') : null;
    if(g){ if(window.SUBHOVER && SUBHOVER.press) SUBHOVER.press(g); return; }
    const act = mi.getAttribute('data-c');
    if(act === 'toggle'){
      bpToggleEnabled();
    }
    else if(act === 'manage'){ bpCtxClose(); openBreakpointWin(); }
    else if(act === 'new'){ bpCtxClose(); bpCtxOpenNew(); }
  };
}

// 「添加断点」：打开列表窗口并让它直接把新建对话框弹出来（跨窗口用 localStorage 传令，
// 与「拦截器 → 打开该规则」同一套 handoff 机制 —— 别新造 IPC）。
// K7：断点窗口消费预填信号（在「添加断点」信号之后调用）。
function bpPrefillFromSignal(){
  const v = flowPrefillApply('breakpoint');
  if(!v) return;
  try{
    const mEl = document.getElementById('bpDlgMethod');
    const uEl = document.getElementById('bpDlgUrl');
    if(mEl) mEl.value = '';
    if(uEl) uEl.value = v;
    toast(QI18N.t('bp.prefilled_url'));
  }catch(e){}
}
// bpCtxFolderSub 展开 / 收起顶栏「断点」菜单里的文件夹子菜单。
function bpSyncTreeEnabled(nodes){
  for(let i = 0; i < nodes.length; i++){
    const nd = nodes[i];
    if(!nd) continue;
    if(nd.kind === 'rule' && nd.rule) nd.enabled = nd.rule.enabled !== false;
    else if(nd.kind === 'folder' && Array.isArray(nd.children)) bpSyncTreeEnabled(nd.children);
  }
}
function bpCtxFolderSub(mi){
  const f = mi.getAttribute('data-bpgsub') || '';
  const parentMenu = document.getElementById('bpCtx');
  if(parentMenu) parentMenu.querySelectorAll('.mi.sub-open').forEach(el => el.classList.remove('sub-open'));
  if(!window.QRFOLDER) return;
  let tree = parentMenu && parentMenu._bpTree;
  if(!tree){
    const rawFolders = (state.bp && Array.isArray(state.bp.folders)) ? state.bp.folders : [];
    const folderSet = new Set(rawFolders);
    const unnamedText = QI18N.t('rl.unnamed');
    tree = QRFOLDER.buildRuleTreeMenu(rawFolders, state.bp.items, {
      getFolder: b => {
        const fp = (b && b.folder) ? QRFOLDER.norm(b.folder) : '';
        return (fp && folderSet.has(fp)) ? fp : '';
      },
      getId: b => b.id,
      getName: b => b.name || unnamedText,
      isEnabled: b => b && b.enabled !== false,
    });
    if(parentMenu) parentMenu._bpTree = tree;
  } else {
    bpSyncTreeEnabled(tree);
  }
  const node = tree.find(nd => nd.kind === 'folder' && nd.path === f);
  const children = node ? node.children : [];
  const locked = !(state.bp && state.bp.enabled === true);
  QRFOLDER.cascade.open(mi, children, 0, {
    menuClass: 'bpmenu',
    locked,
    lockedWhy: QI18N.t('bp.master_off'),
    emptyLabel: QI18N.t('bp.folder_empty'),
    onToggleRule: (nd) => {
      bpToggleRuleQuick(nd.id);
      const b = bpFind(nd.id);
      return b ? (b.enabled !== false) : !nd.enabled;
    },
  });
}

function bpCtxOpenNew(){
  // ：桌面壳支持时直接开断点详情窗（新建），不绕列表窗；
  // URL 预填信号（PRE_KEY）5 秒 TTL）留给新窗自己消费，避免被列表窗先吃掉。
  try{
    if(typeof window.openBreakpointEditWindow === 'function' && window.openBreakpointEditWindow('', '')) return;
  }catch(e){}
  try{ localStorage.setItem(BP_NEW_KEY, String(Date.now())); }catch(e){}
  openBreakpointWin();
}

// ---------- 渲染 ----------

function bpFiltered(){
  const q = state.bpSearch.trim().toLowerCase();
  if(!q) return state.bp.items;
  return state.bp.items.filter(b =>
    (b.name || '').toLowerCase().indexOf(q) >= 0 ||
    (b.urlPattern || '').toLowerCase().indexOf(q) >= 0 ||
    (b.filter || '').toLowerCase().indexOf(q) >= 0);
}

function bpRowHTML(b, depth){
  const on = b.enabled !== false;
  const sel = state.bpSel.has(b.id);
  const pat = b.filter
    ? '<span class="u-purple">' + qSvg('ic_tool_regex') + '</span> ' + bpEsc(b.filter)
    : (b.urlPattern ? bpEsc(b.urlPattern) : '<span class="u-fg3">' + esc(QI18N.t('rw.any_url')) + '</span>');
  const mt = (!b.filter && b.method && b.method !== 'ANY') ? bpEsc(b.method) : QI18N.t('bp.any');
  const dCls = window.QRFOLDER ? QRFOLDER.depthClass(depth) : '';
  return `<tr class="frow ${on ? '' : 'off'} ${sel ? 'sel' : ''}" data-id="${bpEsc(b.id)}">
    <td class="c-chk"><input type="checkbox" class="rwchk" data-act="en" ${on ? 'checked' : ''}></td>
    <td><div class="nm${dCls ? ' ' + dCls : ''}"><span class="rw-foldind"></span>
      <span class="u-ellip">${bpEsc(b.name || QI18N.t('rl.unnamed'))}</span></div></td>
    <td class="pat">${bpEsc(mt)} ${pat}</td>
    <td class="c-mt"><input type="checkbox" class="rwchk" data-act="req" ${b.onRequest ? 'checked' : ''}></td>
    <td class="c-mt"><input type="checkbox" class="rwchk" data-act="resp" ${b.onResponse ? 'checked' : ''}></td>
  </tr>`;
}

function bpRender(){
  const tb = document.getElementById('bpRows');
  if(!tb) return;
  qlistAttach('bpRows');
  if(window.QRFOLDER) state.bp.folders = QRFOLDER.ensureAncestors(state.bp.folders);
  const q = (state.bpSearch || '').trim().toLowerCase();
  const treeRows = window.QRFOLDER ? QRFOLDER.flattenTree({
    folders: state.bp.folders,
    rules: state.bp.items,
    getFolder: bpFolderOf,
    openSet: state.bpOpen,
    query: q,
    matchRule: (b, kw) =>
      String(b.name || '').toLowerCase().indexOf(kw) >= 0 ||
      String(b.urlPattern || '').toLowerCase().indexOf(kw) >= 0 ||
      String(b.filter || '').toLowerCase().indexOf(kw) >= 0,
  }) : [];

  let html = '';
  const folderRows = treeRows.filter(x => x.kind === 'folder' || x.folder);
  const rootRuleRows = treeRows.filter(x => x.kind === 'rule' && !x.folder);
  rootRuleRows.forEach(item => { html += bpRowHTML(item.rule, item.depth); });
  folderRows.forEach(item => {
    if(item.kind === 'folder'){
      const dCls = QRFOLDER.depthClass(item.depth);
      const allOn = item.checkState === 'all';
      html += `<tr class="folder${state.bpSelF.has(item.path) ? ' sel' : ''}" data-folder="${bpEsc(item.path)}" data-chk="${item.checkState}">
        <td class="c-chk"><input type="checkbox" class="rwchk" data-grp="1" ${allOn ? 'checked' : ''}></td>
        <td><div class="nm${dCls ? ' ' + dCls : ''}">
          <span class="rw-foldind"></span>
          <span class="rwico">${RW_FOLDER_ICO_FOR(item.open)}</span>
          <span class="rwname">${bpEsc(item.name)}</span>
          <span class="u-fg3-ml6">${item.subtreeRuleCount}</span>
        </div></td><td></td><td></td><td></td></tr>`;
    } else {
      html += bpRowHTML(item.rule, item.depth);
    }
  });

  tb.innerHTML = html;
  tb.classList.toggle('rwoff', !state.bp.enabled);

  tb.querySelectorAll('tr.folder').forEach(tr => {
    const cb = tr.querySelector('input[data-grp]');
    if(cb) cb.indeterminate = (tr.getAttribute('data-chk') === 'some');
  });

  const emp = document.getElementById('bpEmpty');
  if(emp) emp.hidden = state.bp.items.length > 0;
  const en = document.getElementById('bpEnabled');
  if(en) en.checked = !!state.bp.enabled;

  if(window.QRFOLDER){
    QRFOLDER.bindTableDrag(tb, tb.closest('.qlist-wrap'), {
      isFiltered: () => !!(state.bpSearch || '').trim(),
      getSelectedRuleIds: () => Array.from(state.bpSel || []),
      getRowInfo: (tr) => tr.classList.contains('folder')
        ? { kind: 'folder', folder: tr.getAttribute('data-folder') || '' }
        : { kind: 'rule', id: tr.getAttribute('data-id') || '', folder: bpFolderOf(bpFind(tr.getAttribute('data-id') || '')) },
      onDropRules: async (ids, destFolder, ref) => { await bpMoveToFolder(ids, destFolder, ref); },
      onDropFolder: async (srcFolder, destParent, ref) => { await bpMoveFolderToParent(srcFolder, destParent, ref); },
    });
  }
}

// ---------- 选中 ----------

function bpSelectOnly(id){
  state.bpSel.clear();
  if(id) state.bpSel.add(id);
  state.bpAnchor = id || null;
  bpRender();
}

function bpToggleSel(id){
  if(state.bpSel.has(id)) state.bpSel.delete(id); else state.bpSel.add(id);
  state.bpAnchor = id;
  bpRender();
}

function bpOrderedIds(){
  // 按**列表真实顺序**取（与列表页 selectRange 的做法一致：先分组再按可见顺序）
  const out = [];
  const groups = new Map();
  groups.set('', []);
  state.bp.folders.forEach(f => groups.set(f, []));
  bpFiltered().forEach(b => {
    const k = bpFolderOf(b);
    if(!groups.has(k)) groups.set(k, []);
    groups.get(k).push(b);
  });
  (groups.get('') || []).forEach(b => out.push(b.id));
  state.bp.folders.forEach(f => {
    if(state.bpOpen.has(f)){ (groups.get(f) || []).forEach(b => out.push(b.id)); }
  });
  return out;
}

function bpSelectRange(id){
  const ids = bpOrderedIds();
  const ai = ids.indexOf(state.bpAnchor);
  const bi = ids.indexOf(id);
  if(ai < 0 || bi < 0){ bpSelectOnly(id); return; }
  const [a, b] = ai <= bi ? [ai, bi] : [bi, ai];
  state.bpSel.clear();
  for(let i = a; i <= b; i++) state.bpSel.add(ids[i]);
  bpRender();
}

// ---------- 条目操作 ----------

// 一组断点的「启用/停用」：写盘失败就回滚 UI（对齐 rwToggleRule，绝不留「看着关了其实还开着」）。
async function bpApplyEnabled(ids, on){
  const prev = [];
  ids.forEach(id => { const b = bpFind(id); if(b){ prev.push([b, b.enabled !== false]); b.enabled = !!on; } });
  if(!prev.length) return;
  bpRender();
  const ok = await bpSave(true);
  if(!ok){ prev.forEach(p => { p[0].enabled = p[1]; }); bpRender(); toast(QI18N.t('bp.unsaved_reverted')); return; }
  toast(on ? QI18N.t('bp.enabled_n', { n: prev.length }) : QI18N.t('bp.disabled_n', { n: prev.length }));
}
async function bpSetEnabled(id, v){
  await bpApplyEnabled([id], !!v);
}

// 上移/下移：顺序决定「多条同时命中时谁生效」（取第一条），所以顺序是有意义的
async function bpMove(id, dir){
  const i = bpIdx(id);
  if(i < 0) return;
  const f = bpFolderOf(state.bp.items[i]);
  // 只在同一个文件夹内挪动，避免跨文件夹跳来跳去让人困惑
  let j = i + dir;
  while(j >= 0 && j < state.bp.items.length && bpFolderOf(state.bp.items[j]) !== f){ j += dir; }
  if(j < 0 || j >= state.bp.items.length) return;
  const t = state.bp.items[i];
  state.bp.items[i] = state.bp.items[j];
  state.bp.items[j] = t;
  bpRender(); await bpSave(true);
}

async function bpDelete(ids){
  const list = Array.isArray(ids) ? ids : [ids];
  if(!list.length) return;
  const names = list.map(id => (bpFind(id) || {}).name || QI18N.t('rl.unnamed'));
  const tip = list.length === 1 ? QI18N.t('bp.del_one', { name: names[0] }) : QI18N.t('bp.del_n', { n: list.length });
  const _okDel = await openConfirm({ text: tip, okText: QI18N.t('common.delete') });
  if(!_okDel) return;
  state.bp.items = state.bp.items.filter(b => list.indexOf(b.id) < 0);
  list.forEach(id => state.bpSel.delete(id));
  bpRender(); await bpSave();
  toast(list.length === 1 ? QI18N.t('bp.deleted_one') : QI18N.t('bp.deleted_n', { n: list.length }));
}

async function bpDuplicate(id){
  const b = bpFind(id); if(!b) return;
  const cp = JSON.parse(JSON.stringify(b));
  cp.id = bpNewId();
  cp.name = (b.name || QI18N.t('rl.unnamed')) + QI18N.t('rl.copy_suffix');
  state.bp.items.splice(bpIdx(id) + 1, 0, cp);
  bpRender(); await bpSave();
}

// ---------- 新建 / 编辑对话框 ----------
//
// （用户需求）：一条断点只对应一个接口 —— 去掉「＋ 添加多个 URL」以及
// 保存时把多余 URL 追加成同级规则的逻辑。原先那排 URL 的「×」根本没绑点击处理器
// （data-u="rm" 全文件无消费者），所以用户看到的是「点删除没反应」。

state.bpDlgId = '';        // 正在编辑的断点 id（'' = 新建）
state.bpDlgFilter = '';    // 条件表达式输入框被注释后，用它暂存老断点的表达式（需求6）

// ：断点编辑统一走独立详情窗（/bpedit）；桌面壳不支持时回退窗内对话框。
function openBreakpointEditor(id){
  const b = id ? bpFind(id) : null;
  if(openBreakpointEditWindowHost(id, b ? (b.name || '') : '')) return true;
  // 回退窗内对话框：归属夹走本窗 state，不能把交接键留给下一个新窗
  try{ localStorage.removeItem(BP_PRESET_FOLDER_KEY); }catch(e){}
  bpDlgOpen(id || '');
  return false;
}
function bpDlgOpen(id){
  state.bpDlgId = id || '';
  const b = id ? bpFind(id) : null;
  document.getElementById('bpDlgTitle').textContent = b ? QI18N.t('bp.edit_bp') : QI18N.t('bp.new_bp');
  { const ob = document.getElementById('bpDlgOk'); if(ob) ob.textContent = b ? QI18N.t('common.save') : QI18N.t('fx.add'); }
  document.getElementById('bpDlgName').value = b ? (b.name || '') : QI18N.t('rl.unnamed');
  const bpFilterEl = document.getElementById('bpDlgFilter');
  if(bpFilterEl) bpFilterEl.value = b ? (b.filter || '') : '';
  // 需求6：输入框已注释；编辑老断点时先把它原来的表达式暂存，保存时原样带回
  state.bpDlgFilter = b ? (b.filter || '') : '';
  filterShowErr('bpDlgFilterErr', '');
  const mEl = document.getElementById('bpDlgMethod');
  const uEl = document.getElementById('bpDlgUrl');
  // 旧数据可能存字面量 'ANY'（早期界面写法）；新下拉的空值就是 ANY，回填时归一。
  const mv = b ? String(b.method || '') : '';
  if(mEl) mEl.value = (mv && mv.toUpperCase() !== 'ANY') ? mv : '';
  if(uEl) uEl.value = b ? (b.urlPattern || '') : '';
  document.getElementById('bpDlgReq').checked  = b ? !!b.onRequest  : true;
  document.getElementById('bpDlgResp').checked = b ? !!b.onResponse : false;
  bpEditBaseline = JSON.stringify(bpEditSnapshot());   // 打开即基线（脏 = 快照对比）
  document.getElementById('bpDlg').classList.add('show');
  // 独立详情窗打开时不自动全选名称（用户是来看/改的，不是一进来就覆盖）
  setTimeout(() => { const n = document.getElementById('bpDlgName'); if(n && !BPEDIT_WIN) n.select(); }, 30);
}
// 列表页（非独立详情窗）的关闭入口：有改动先确认
async function requestCloseBpDlg(){
  const d = document.getElementById('bpDlg');
  if(!d || !d.classList.contains('show')) return;
  if(!bpFormDirty()){ bpDlgClose(); return; }
  const ok = await openConfirm({ text: QI18N.t('common.unsaved_confirm'), okText: QI18N.t('common.discard_and_close') });
  if(ok) bpDlgClose();
}

function bpDlgClose(){
  document.getElementById('bpDlg').classList.remove('show');
  state.bpDlgId = '';
  // （批二）：预置归属夹是一次性的，取消对话框也要清（同重写）
  state.bpDlgFolder = '';
}

function bpDlgCollect(){
  const name = (document.getElementById('bpDlgName').value || '').trim() || QI18N.t('rl.unnamed');
  // 只在**真实 DOM** 上取当前输入值（用户可能改了还没触发 input 事件）
  const mEl = document.getElementById('bpDlgMethod');
  const uEl = document.getElementById('bpDlgUrl');
  const method = (mEl ? String(mEl.value || '') : '').trim();
  const pattern = (uEl ? String(uEl.value || '') : '').trim();
  const dlgF = document.getElementById('bpDlgFilter');
  // 需求6：输入框被注释掉时回退到打开时暂存的原值，避免保存把老断点的表达式清空
  const filter = (dlgF ? String(dlgF.value || '') : String(state.bpDlgFilter || '')).trim();
  const onReq  = document.getElementById('bpDlgReq').checked;
  const onResp = document.getElementById('bpDlgResp').checked;
  return { name, method, pattern, onReq, onResp, filter };
}

async function bpDlgSubmit(closeWin){
  const wasEdit = !!state.bpDlgId;
  const prevDlgId = state.bpDlgId;
  const prevFolder = state.bpDlgFolder;
  const { name, method, pattern, onReq, onResp, filter } = bpDlgCollect();
  if(!pattern && !filter){ toast(QI18N.t('bp.fill_url')); return; }
  if(!onReq && !onResp){ toast(QI18N.t('bp.pick_req_or_resp')); return; }
  if(filter && !(await filterValidate(filter, 'bpDlgFilterErr'))) return;

  // 多窗口编辑同一份全量断点配置时，提交前先拉最新快照再合并本条变更，避免旧窗口覆盖别窗保存。
  try{
    const rr = await fetch(CORE + '/api/breakpoints', { cache: 'no-store' });
    if(rr.ok){
      const rd = await rr.json();
      state.bp.enabled = !!rd.enabled;
      state.bp.folders = Array.isArray(rd.folders) ? rd.folders.slice() : [];
      state.bp.items   = Array.isArray(rd.items)   ? rd.items.slice()   : [];
      state.bpLoaded = true;
    }
  }catch(e){}
  const itemsBackup = JSON.parse(JSON.stringify((state.bp && state.bp.items) || []));

  let savedId = state.bpDlgId || '';
  if(wasEdit){
    const b = bpFind(state.bpDlgId);
    if(b){
      b.name = name;
      b.method = method;
      b.urlPattern = pattern;
      b.filter = filter;
      b.onRequest = onReq;
      b.onResponse = onResp;
    }
  }else{
    savedId = bpNewId();
    state.bp.items.push({
      id: savedId, name, enabled: true,
      method, urlPattern: pattern, filter,
      onRequest: onReq, onResponse: onResp, folder: state.bpDlgFolder || '',
    });
    state.bpDlgFolder = '';     // 一次性：下一条新断点不再落进该夹
  }

  // 独立详情窗：Ctrl+S 保存不关、「保存」按钮保存并关。
  const keep = (closeWin === false);
  if(BPEDIT_WIN){
    const ok = await bpSave();
    if(!ok){
      state.bp.items = itemsBackup;
      state.bpDlgId = prevDlgId;
      state.bpDlgFolder = prevFolder;
      bpRender();
      return;
    }
    bpEditCurrentId = savedId;
    state.bpDlgId = savedId;   // 保存后再改不会重复新增一条
    markBpBaseline();
    syncBpEditTitle(name);
    { const ob = document.getElementById('bpDlgOk'); if(ob) ob.textContent = QI18N.t('common.save'); }
    { const tt = document.getElementById('bpDlgTitle'); if(tt) tt.textContent = QI18N.t('bp.edit_bp'); }
    toast(wasEdit ? QI18N.t('bp.saved') : QI18N.t('bp.added'));
    if(!keep) doCloseBpEdit();
    return;
  }

  // 列表页对话框：先落盘，成功再关（失败保持打开，不丢已填内容）
  bpRender();
  const ok = await bpSave();
  if(!ok){
    state.bp.items = itemsBackup;
    state.bpDlgId = prevDlgId;
    state.bpDlgFolder = prevFolder;
    bpRender();
    return;
  }
  state.bpDlgId = savedId;
  bpEditBaseline = JSON.stringify(bpEditSnapshot());
  { const ob = document.getElementById('bpDlgOk'); if(ob) ob.textContent = QI18N.t('common.save'); }
  { const tt = document.getElementById('bpDlgTitle'); if(tt) tt.textContent = QI18N.t('bp.edit_bp'); }
  toast(wasEdit ? QI18N.t('bp.saved') : QI18N.t('bp.added'));
  if(!keep) bpDlgClose();
}

// ---------- 通用输入框（新建文件夹 / 重命名） ----------

function bpPrompt(title, defVal, onOk){
  const mask = document.getElementById('bpPrompt');
  document.getElementById('bpPromptTitle').textContent = title;
  const inp = document.getElementById('bpPromptVal');
  inp.value = defVal || '';
  mask.classList.add('show');
  setTimeout(() => inp.select(), 30);
  const close = () => { mask.classList.remove('show'); };
  const ok = () => {
    const v = (inp.value || '').trim();
    if(!v){ toast(QI18N.t('bp.cannot_empty')); return; }
    close();
    onOk(v);
  };
  document.getElementById('bpPromptOk').onclick = ok;
  document.getElementById('bpPromptCancel').onclick = close;
  document.getElementById('bpPromptX').onclick = close;
  inp.onkeydown = (e) => { if(e.key === 'Enter') ok(); else if(e.key === 'Escape') close(); };
}

// ---------- 右键菜单 ----------

function bpMenuClose(){
  const m = document.getElementById('bpMenu');
  if(m) m.classList.remove('show');
  const sub = document.getElementById('bpMenuSub');
  if(sub){ if(window.QMOTION) QMOTION.leaveAndRemove(sub, 'menu'); else sub.remove(); }
  if(window.QRFOLDER && QRFOLDER.cascade) QRFOLDER.cascade.close(0);
}

// 仅统计当前可见的已选项，避免搜索筛选隐藏掉的条目被批量误操作。
function bpSelCtx(){
  const vis = new Set(bpOrderedIds());
  const folderSet = new Set((state.bp && state.bp.folders) || []);
  const folders = state.bpSelF ? Array.from(state.bpSelF).filter(f => folderSet.has(f)) : [];
  const ids = state.bpSel ? Array.from(state.bpSel).filter(id => vis.has(id)) : [];
  if(folders.length && ids.length) return { kind:'mixed', folders, ids };
  if(folders.length) return { kind:'folder', folders, ids: [] };
  if(ids.length) return { kind:'rule', folders: [], ids };
  return { kind:'bg', folders: [], ids: [] };
}
function bpCtxRuleTargets(ctx){
  const out = [];
  const seen = new Set();
  const push = (b) => { if(b && b.id && !seen.has(b.id)){ seen.add(b.id); out.push(b); } };
  (ctx.ids || []).forEach(id => push(bpFind(id)));
  const flist = ctx.folders || [];
  if(flist.length){
    ((state.bp && state.bp.items) || []).forEach(b => {
      const bf = bpFolderOf(b);
      if(window.QRFOLDER ? flist.some(f => QRFOLDER.isSameOrDescendant(bf, f)) : flist.indexOf(bf) >= 0){
        push(b);
      }
    });
  }
  return out;
}
function bpRuleMoveBounds(id){
  const list = (state.bp && state.bp.items) || [];
  const i = list.findIndex(b => b && b.id === id);
  if(i < 0) return { canUp: false, canDown: false };
  const f = bpFolderOf(list[i]);
  let canUp = false, canDown = false;
  for(let k = i - 1; k >= 0; k--){ if(bpFolderOf(list[k]) === f){ canUp = true; break; } }
  for(let k = i + 1; k < list.length; k++){ if(bpFolderOf(list[k]) === f){ canDown = true; break; } }
  return { canUp, canDown };
}
async function bpSetFolderEnabled(folder, on){
  const targets = window.QRFOLDER
    ? ((state.bp && state.bp.items) || []).filter(b => b && QRFOLDER.isSameOrDescendant(bpFolderOf(b), folder))
    : ((state.bp && state.bp.items) || []).filter(b => b && bpFolderOf(b) === folder);
  if(!targets.length){ toast(QI18N.t('rl.folder_no_rules')); bpRender(); return; }
  const prev = targets.map(b => [b, b.enabled !== false]);
  targets.forEach(b => { b.enabled = on; });
  bpRender();
  const ok = await bpSave(true);
  if(!ok){ prev.forEach(p => { p[0].enabled = p[1]; }); bpRender(); return; }
  toast(QI18N.t(on ? 'rl.enabled_folder_n' : 'rl.disabled_folder_n', { name: folder, n: targets.length }));
}
async function bpMoveFolderToParent(srcFolder, destParent, ref){
  if(!window.QRFOLDER) return;
  const res = QRFOLDER.moveFolder(state.bp.folders, state.bp.items, srcFolder, destParent, {
    ...(ref || {}),
    openSet: state.bpOpen,
    selSet: state.bpSelF,
  });
  if(!res.ok){ if(res.errKey) toast(QI18N.t(res.errKey)); return; }
  state.bp.folders = res.folders;
  bpRender(); await bpSave();
  if(res.newPath !== srcFolder){
    const destName = destParent ? ('「' + destParent + '」') : QI18N.t('rl.root_dir');
    toast(destParent ? QI18N.t('rl.moved_to', { dest: destName }) : QI18N.t('rl.moved_root'));
  }
}
async function bpMoveToFolder(idsOrId, folder, ref){
  const raw = Array.isArray(idsOrId) ? idsOrId : (idsOrId ? [idsOrId] : []);
  const seen = new Set();
  const targets = [];
  raw.forEach(id => {
    if(!id || seen.has(id)) return;
    seen.add(id);
    const b = bpFind(id);
    if(b) targets.push(b);
  });
  if(!targets.length) return;
  const dest = window.QRFOLDER ? QRFOLDER.norm(folder || '') : (folder || '');
  const destName = dest ? ('「' + dest + '」') : QI18N.t('rl.root_dir');
  const hasReorder = !!(ref && ref.refId);
  const toMove = targets.filter(b => bpFolderOf(b) !== dest);
  const skipped = targets.length - toMove.length;
  if(!toMove.length && !hasReorder){
    toast(targets.length > 1 ? QI18N.t('bp.already_in_dest_multi', { dest: destName }) : QI18N.t('rl.already_in_dest_one', { dest: destName }));
    return;
  }
  if(window.QRFOLDER && hasReorder){
    const rOpts = ref.pos === 'before' ? { insertBeforeId: ref.refId } : { insertAfterId: ref.refId };
    const mRes = QRFOLDER.moveRules(state.bp.items, targets.map(b => b.id), dest, rOpts);
    state.bp.items = mRes.rules;
  } else {
    toMove.forEach(b => { b.folder = dest; });
  }
  if(dest){
    if(window.QRFOLDER) QRFOLDER.ancestors(dest).forEach(a => state.bpOpen.add(a));
    state.bpOpen.add(dest);
  }
  bpRender();
  await bpSave();
  if(toMove.length){
    if(targets.length === 1){
      toast(dest ? QI18N.t('rl.moved_to', { dest: destName }) : QI18N.t('rl.moved_root'));
    } else {
      toast(QI18N.t('rl.moved_n', { n: toMove.length, dest: destName, skip: skipped ? QI18N.t('rl.moved_skip', { n: skipped }) : '' }));
    }
  }
}
function bpMenuSpec(){
  const c = (state.bpMenuBg === true) ? { kind:'bg', folders: [], ids: [] } : bpSelCtx();
  const isBg = c.kind === 'bg', isRule = c.kind === 'rule', isFolder = c.kind === 'folder';
  const multi = (isRule && c.ids.length > 1) || (isFolder && c.folders.length > 1);
  const targets = bpCtxRuleTargets(c);
  const hasTargets = targets.length > 0;
  const allOn = hasTargets && targets.every(x => x.enabled !== false);
  const toggleWhy = isFolder ? QI18N.t('rl.sel_folder_no_rules') : QI18N.t('rl.sel_no_rules');
  const I = (act, label, sc, opt) => Object.assign({ label:label, sc:sc || '', attr:{'data-m':act}, always:true }, opt || {});
  const toggle = allOn
    ? I('disable', QI18N.t('rl.stop'), 'Space', { disabled: !hasTargets, why: toggleWhy })
    : I('enable', QI18N.t('rl.enable'), 'Space', { disabled: !hasTargets, why: toggleWhy });
  if(isBg){
    return [
      I('new', QI18N.t('bp.new_bp'), 'Ctrl+N'),
      I('newfolder', QI18N.t('rl.new_folder'), 'Ctrl+Shift+N'),
      { sep:true },
      I('import', QI18N.t('rl.import'), 'Ctrl+I'),
      I('export', QI18N.t('fx.export'), 'Ctrl+Shift+E'),
    ];
  }
  if(isRule){
    const bounds = multi ? { canUp: false, canDown: false } : bpRuleMoveBounds(c.ids[0]);
    return [
      I('edit', QI18N.t('fx.edit'), 'Ctrl+E', { disabled: multi, why: QI18N.t('rl.no_multi_edit') }),
      I('rename', QI18N.t('wp.rename'), 'Ctrl+R', { disabled: multi, why: QI18N.t('rl.no_multi_rename') }),
      I('dup', QI18N.t('rl.dup_rule'), 'Ctrl+D', { disabled: multi, why: QI18N.t('rl.no_multi_dup') }),
      { sep:true },
      toggle,
      { sep:true },
      I('move', QI18N.t('rl.move_to'), 'Ctrl+M', { sub:true }),
      I('newfolder', QI18N.t('rl.new_folder'), 'Ctrl+Shift+N'),
      I('up', QI18N.t('rl.move_up'), 'Ctrl+↑', { disabled: multi || !bounds.canUp, why: multi ? QI18N.t('rl.no_multi_up') : QI18N.t('rl.already_first') }),
      I('down', QI18N.t('rl.move_down'), 'Ctrl+↓', { disabled: multi || !bounds.canDown, why: multi ? QI18N.t('rl.no_multi_down') : QI18N.t('rl.already_last') }),
      { sep:true },
      I('selectall', QI18N.t('rl.select_all_menu'), 'Ctrl+A'),
      I('clearsel', QI18N.t('rl.clear_sel'), 'Esc'),
      { sep:true },
      I('del', QI18N.t('common.delete'), 'Delete'),
      I('import', QI18N.t('rl.import'), 'Ctrl+I'),
      I('export', QI18N.t('fx.export'), 'Ctrl+Shift+E'),
    ];
  }
  if(isFolder){
    const f = c.folders[0] || '';
    const par = window.QRFOLDER ? QRFOLDER.parent(f) : '';
    const sibs = ((state.bp && state.bp.folders) || []).filter(x => (window.QRFOLDER ? QRFOLDER.parent(x) : '') === par);
    const si = sibs.indexOf(f);
    return [
      I('newrule', QI18N.t('bp.new_bp'), 'Ctrl+N', { disabled: multi, why: QI18N.t('bp.no_multi_new') }),
      I('newsubfolder', QI18N.t('rl.new_subfolder'), '', { disabled: multi, why: QI18N.t('bp.no_multi_new') }),
      { sep:true },
      toggle,
      I('renamefolder', QI18N.t('wp.rename'), 'Ctrl+R', { disabled: multi, why: QI18N.t('rl.no_multi_rename') }),
      I('move', QI18N.t('rl.move_to'), 'Ctrl+M', { sub:true, disabled: multi, why: QI18N.t('rl.no_multi_move') }),
      { sep:true },
      I('fup', QI18N.t('rl.move_up'), 'Ctrl+↑', { disabled: multi || si <= 0, why: multi ? QI18N.t('rl.no_multi_up') : QI18N.t('rl.already_first_folder') }),
      I('fdown', QI18N.t('rl.move_down'), 'Ctrl+↓', { disabled: multi || si < 0 || si >= sibs.length - 1, why: multi ? QI18N.t('rl.no_multi_down') : QI18N.t('rl.already_last_folder') }),
      { sep:true },
      I('selectall', QI18N.t('rl.select_all_menu'), 'Ctrl+A'),
      I('clearsel', QI18N.t('rl.clear_sel'), 'Esc'),
      { sep:true },
      I('del', QI18N.t('common.delete'), 'Delete'),
      I('import', QI18N.t('rl.import'), 'Ctrl+I'),
      I('export', QI18N.t('fx.export'), 'Ctrl+Shift+E'),
    ];
  }
  return [
    I('newrule', QI18N.t('bp.new_bp'), 'Ctrl+N', { disabled: true, why: QI18N.t('bp.no_mixed_new') }),
    { sep:true },
    toggle,
    I('renamefolder', QI18N.t('wp.rename'), 'Ctrl+R', { disabled: true, why: QI18N.t('rl.no_mixed_rename') }),
    { sep:true },
    I('move', QI18N.t('rl.move_to'), 'Ctrl+M', { sub:true, disabled: true, why: QI18N.t('rl.no_mixed_move') }),
    I('fup', QI18N.t('rl.move_up'), 'Ctrl+↑', { disabled: true, why: QI18N.t('rl.no_mixed_up') }),
    I('fdown', QI18N.t('rl.move_down'), 'Ctrl+↓', { disabled: true, why: QI18N.t('rl.no_mixed_down') }),
    { sep:true },
    I('selectall', QI18N.t('rl.select_all_menu'), 'Ctrl+A'),
    I('clearsel', QI18N.t('rl.clear_sel'), 'Esc'),
    { sep:true },
    I('del', QI18N.t('common.delete'), 'Delete'),
    I('import', QI18N.t('rl.import'), 'Ctrl+I'),
    I('export', QI18N.t('fx.export'), 'Ctrl+Shift+E'),
  ];
}
function bpMenuHTML(){
  return menuRender(bpMenuSpec(), {}, { cls:'mi', noTick:true, scClass:'sc', disClass:'dis' }).html;
}

function bpMenuOpen(x, y){
  const m = document.getElementById('bpMenu');
  if(!m) return;
  m.innerHTML = bpMenuHTML();
  m.classList.add('show');
  ctxPlace(m, x, y, 6);
}

async function bpMenuAction(act){
  const ctx = bpSelCtx();
  const ids = ctx.ids.slice();
  const one = (ctx.kind === 'rule' && ids.length === 1) ? ids[0] : (ctx.kind === 'bg' ? (state.bpMenuId || '') : '');
  switch(act){
    case 'edit':
      if(ctx.kind === 'rule' && ids.length > 1){ toast(QI18N.t('rl.no_multi_edit')); break; }
      if(ctx.kind === 'folder' || ctx.kind === 'mixed'){ toast(QI18N.t('bp.select_single_bp')); break; }
      if(one) openBreakpointEditor(one);
      break;
    case 'dup':
      if(ctx.kind === 'rule' && ids.length > 1){ toast(QI18N.t('rl.no_multi_dup')); break; }
      if(ctx.kind === 'folder' || ctx.kind === 'mixed'){ toast(QI18N.t('bp.select_single_bp')); break; }
      if(one) bpDuplicate(one);
      break;
    case 'rename':
      if(ctx.kind === 'folder'){
        if(ctx.folders.length !== 1){ toast(QI18N.t('rl.no_multi_rename')); break; }
        bpRenameFolder(ctx.folders[0]);
        break;
      }
      if(ctx.kind === 'mixed'){ toast(QI18N.t('rl.no_mixed_rename')); break; }
      if(ctx.kind === 'rule' && ids.length > 1){ toast(QI18N.t('rl.no_multi_rename')); break; }
      if(one) bpPrompt(QI18N.t('wp.rename'), (bpFind(one) || {}).name || '', async (v) => {
        const b = bpFind(one); if(b){ b.name = v; bpRender(); await bpSave(); }
      });
      break;
    case 'enable':
    case 'disable': {
      const targets = bpCtxRuleTargets(ctx).map(b => b.id);
      if(!targets.length){
        toast(ctx.kind === 'folder' ? QI18N.t('rl.sel_folder_no_rules') : QI18N.t('rl.sel_no_rules'));
        break;
      }
      await bpApplyEnabled(targets, act === 'enable');
      break;
    }
    case 'newfolder': bpAddFolder(''); break;
    case 'move': {
      if(ctx.kind === 'mixed'){ toast(QI18N.t('rl.no_mixed_move')); break; }
      if(ctx.kind === 'folder' && ctx.folders.length !== 1){ toast(QI18N.t('rl.no_multi_move')); break; }
      if(ctx.kind === 'rule' && !ids.length) break;
      const m = document.getElementById('bpMenu');
      if(m && !m.classList.contains('show')){
        const row = ctx.kind === 'folder'
          ? document.querySelector('#bpRows tr.folder[data-folder="' + CSS.escape(ctx.folders[0]) + '"]')
          : document.querySelector('#bpRows tr[data-id="' + ids[0] + '"]');
        const r = row ? row.getBoundingClientRect() : null;
        bpMenuOpen(r ? Math.round(r.left + 20) : 300, r ? Math.round(r.top + 10) : 300);
      }
      const mi = m && m.querySelector('.mi[data-m="move"]');
      if(mi && window.SUBHOVER && SUBHOVER.press) SUBHOVER.press(mi);
      else bpMoveMenu(mi);
      break;
    }
    case 'newrule': {
      if(ctx.kind === 'mixed'){ toast(QI18N.t('bp.no_mixed_new')); break; }
      if(ctx.kind === 'folder' && ctx.folders.length > 1){ toast(QI18N.t('bp.no_multi_new')); break; }
      const nf = (ctx.folders || [])[0] || '';
      state.bpDlgFolder = nf;
      try{ localStorage.setItem(BP_PRESET_FOLDER_KEY, JSON.stringify({ folder: nf, ts: Date.now() })); }catch(e){}
      openBreakpointEditor('');
      break;
    }
    case 'renamefolder':
      if(ctx.kind === 'mixed'){ toast(QI18N.t('rl.no_mixed_rename')); break; }
      if(ctx.folders.length !== 1){ toast(QI18N.t('rl.no_multi_rename')); break; }
      bpRenameFolder(ctx.folders[0]);
      break;
    case 'newsubfolder':
      await bpAddFolder((ctx.folders || [])[0] || '');
      break;
    case 'fup':
    case 'fdown':
      if(ctx.kind === 'mixed'){ toast(act === 'fup' ? QI18N.t('rl.no_mixed_up') : QI18N.t('rl.no_mixed_down')); break; }
      if(ctx.folders.length !== 1){ toast(act === 'fup' ? QI18N.t('rl.no_multi_up') : QI18N.t('rl.no_multi_down')); break; }
      await bpMoveFolder(ctx.folders[0], act === 'fup' ? -1 : 1);
      break;
    case 'up':
    case 'down': {
      const dir = act === 'up' ? -1 : 1;
      if(ctx.kind === 'mixed'){ toast(dir < 0 ? QI18N.t('rl.no_mixed_up') : QI18N.t('rl.no_mixed_down')); break; }
      if(ctx.kind === 'folder'){
        if(ctx.folders.length !== 1){ toast(dir < 0 ? QI18N.t('rl.no_multi_up') : QI18N.t('rl.no_multi_down')); break; }
        await bpMoveFolder(ctx.folders[0], dir);
        break;
      }
      if(ctx.kind === 'rule'){
        if(ids.length !== 1){ toast(dir < 0 ? QI18N.t('rl.no_multi_up') : QI18N.t('rl.no_multi_down')); break; }
        await bpMove(ids[0], dir);
      }
      break;
    }
    case 'del':
      if(ctx.kind === 'folder' && ctx.folders.length === 1){ await bpDeleteFolder(ctx.folders[0]); break; }
      if(ctx.kind === 'folder' || ctx.kind === 'mixed'){ await bpDeleteSel(ctx); break; }
      bpDelete(ids);
      break;
    case 'import':    bpImport(); break;
    case 'export':    bpExport(); break;
    case 'selectall': ruleListSelectAll(document.getElementById('bpRows'), state.bpSel, state.bpSelF); break;
    case 'clearsel':  state.bpSel.clear(); state.bpSelF.clear(); bpRender(); break;
    case 'new':       openBreakpointEditor(''); break;
  }
}

function bpMoveMenu(anchorEl){
  const m = document.getElementById('bpMenu');
  if(!m) return;
  const old = document.getElementById('bpMenuSub');
  if(old) old.remove();
  if(window.QRFOLDER && QRFOLDER.cascade) QRFOLDER.cascade.close(0);
  const ctx = bpSelCtx();
  const anchor = anchorEl || m.querySelector('.mi[data-m="move"]') || m;
  const whyDest = (dest, isMulti) => {
    const destName = dest ? ('「' + dest + '」') : QI18N.t('rl.root_dir');
    return isMulti ? QI18N.t('rl.already_in_dest_multi', { dest: destName }) : QI18N.t('rl.already_in_dest_one', { dest: destName });
  };
  if(ctx.kind === 'folder' && ctx.folders.length === 1 && window.QRFOLDER){
    const srcFolder = ctx.folders[0];
    const items = QRFOLDER.buildMoveTargetMenu(state.bp.folders, [srcFolder], {
      currentFolder: QRFOLDER.parent(srcFolder),
      whyInDest: (dest) => whyDest(dest, false),
      rootLabel: QI18N.t('rl.root_dir'),
      emptyFoldersLabel: QI18N.t('rl.no_folders_yet'),
      emptyFoldersWhy: QI18N.t('rl.create_folder_first'),
    });
    QRFOLDER.cascade.open(anchor, items, 0, {
      mode: 'move',
      menuClass: 'bpmenu',
      onAction: async (nd) => {
        bpMenuClose();
        await bpMoveFolderToParent(srcFolder, nd.path || '');
      },
      onMoveToFolder: async (destPath) => {
        bpMenuClose();
        await bpMoveFolderToParent(srcFolder, destPath);
      },
    });
    return;
  }
  const ids = (ctx.kind === 'rule' && ctx.ids.length) ? ctx.ids : (state.bpMenuId ? [state.bpMenuId] : []);
  if(window.QRFOLDER){
    const rules = ids.map(id => bpFind(id)).filter(Boolean);
    const isMulti = rules.length > 1;
    const items = QRFOLDER.buildMoveTargetMenu(state.bp.folders, [], {
      isInDest: (dest) => rules.length > 0 && rules.every(b => bpFolderOf(b) === dest),
      whyInDest: (dest) => whyDest(dest, isMulti),
      rootLabel: QI18N.t('rl.root_dir'),
      emptyFoldersLabel: QI18N.t('rl.no_folders_yet'),
      emptyFoldersWhy: QI18N.t('rl.create_folder_first'),
    });
    QRFOLDER.cascade.open(anchor, items, 0, {
      mode: 'move',
      menuClass: 'bpmenu',
      onAction: async (nd) => {
        bpMenuClose();
        await bpMoveToFolder(ids, nd.path || '');
      },
      onMoveToFolder: async (destPath) => {
        bpMenuClose();
        await bpMoveToFolder(ids, destPath);
      },
    });
    return;
  }
}

function bpRenameFolder(old){
  const curBase = window.QRFOLDER ? QRFOLDER.base(old) : old;
  bpPrompt(QI18N.t('rl.rename_folder'), curBase, async (name) => {
    if(window.QRFOLDER){
      const res = QRFOLDER.renameFolder(state.bp.folders, state.bp.items, old, name, {
        openSet: state.bpOpen,
        selSet: state.bpSelF,
      });
      if(!res.ok){ toast(QI18N.t(res.errKey)); return; }
      if(res.newPath === old) return;
      state.bp.folders = res.folders;
      bpRender(); await bpSave();
      toast(QI18N.t('rl.renamed_to', { name: res.newPath }));
      return;
    }
    if(name === old) return;
    if(state.bp.folders.indexOf(name) >= 0){ toast(QI18N.t('rl.folder_exists')); return; }
    const i = state.bp.folders.indexOf(old);
    if(i < 0) return;
    state.bp.folders[i] = name;
    state.bp.items.forEach(b => { if(b && b.folder === old) b.folder = name; });
    if(state.bpOpen.has(old)){ state.bpOpen.delete(old); state.bpOpen.add(name); }
    bpRender(); await bpSave();
    toast(QI18N.t('rl.renamed_to', { name: name }));
  });
}
async function bpMoveFolder(f, dir){
  if(window.QRFOLDER){
    const res = QRFOLDER.reorderSiblingFolder(state.bp.folders, f, dir);
    if(!res.ok){ toast(QI18N.t(res.errKey)); return; }
    state.bp.folders = res.folders;
    bpRender(); await bpSave();
    return;
  }
  const arr = state.bp.folders || [];
  const i = arr.indexOf(f), j = i + dir;
  if(i < 0 || j < 0 || j >= arr.length) return;
  const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
  bpRender(); await bpSave();
}
async function bpDeleteFolder(f){
  const sum = window.QRFOLDER
    ? QRFOLDER.deleteFolderSummary(state.bp.folders, state.bp.items, f, bpFolderOf)
    : { subFolderCount: 0, ruleCount: ((state.bp && state.bp.items) || []).filter(b => bpFolderOf(b) === f).length };
  let text = QI18N.t('rl.del_folder', { name: f });
  if(sum.subFolderCount > 0 && sum.ruleCount > 0){
    text = QI18N.t('rl.del_folder_tree', { name: f, folders: sum.subFolderCount, rules: sum.ruleCount });
  } else if(sum.subFolderCount > 0){
    text = QI18N.t('rl.del_folder_subfolders', { name: f, folders: sum.subFolderCount });
  } else if(sum.ruleCount > 0){
    text = QI18N.t('rl.del_folder_rules', { name: f, n: sum.ruleCount });
  }
  const ok = await openConfirm({ text, okText: QI18N.t('common.delete') });
  if(!ok) return;
  if(window.QRFOLDER){
    const res = QRFOLDER.deleteFolder(state.bp.folders, state.bp.items, f, {
      getFolder: bpFolderOf, openSet: state.bpOpen, selSet: state.bpSelF,
    });
    state.bp.folders = res.folders;
    state.bp.items = res.rules;
  } else {
    state.bp.items = (state.bp.items || []).filter(b => bpFolderOf(b) !== f);
    state.bp.folders = (state.bp.folders || []).filter(x => x !== f);
    state.bpOpen.delete(f);
    if(state.bpSelF) state.bpSelF.delete(f);
  }
  bpRender(); await bpSave();
  toast(QI18N.t('rl.folder_deleted', { name: f }));
}
async function bpDeleteSel(ctx){
  const folders = (ctx.folders || []).slice();
  const ids = (ctx.ids || []).slice();
  if(!folders.length && !ids.length) return;
  const parts = [];
  if(folders.length) parts.push(QI18N.t('rl.n_folders', { n: folders.length }));
  if(ids.length) parts.push(QI18N.t('rl.n_rules', { n: ids.length }));
  const ok = await openConfirm({ text: QI18N.t('rl.del_selected_confirm', { items: parts.join(QI18N.t('rl.and_join')) }), okText: QI18N.t('common.delete') });
  if(!ok) return;
  if(window.QRFOLDER){
    const res = QRFOLDER.deleteSelection(state.bp.folders, state.bp.items, folders, ids, {
      getFolder: bpFolderOf, openSet: state.bpOpen, selSet: state.bpSelF,
    });
    state.bp.folders = res.folders;
    state.bp.items = res.rules;
    ids.forEach(i => state.bpSel.delete(i));
  } else {
    if(folders.length){
      const fset = new Set(folders);
      state.bp.items = (state.bp.items || []).filter(b => !fset.has(bpFolderOf(b)));
      state.bp.folders = (state.bp.folders || []).filter(x => !fset.has(x));
      folders.forEach(f => state.bpOpen.delete(f));
    }
    if(ids.length){
      const idSet = new Set(ids);
      state.bp.items = (state.bp.items || []).filter(b => !idSet.has(b.id));
    }
    folders.forEach(f => state.bpSelF.delete(f));
    ids.forEach(i => state.bpSel.delete(i));
  }
  bpRender(); await bpSave();
  toast(QI18N.t('rl.deleted_items', { items: parts.join(QI18N.t('rl.and_join')) }));
}
async function bpAddFolder(parentPath){
  const rawPar = typeof parentPath === 'string' ? parentPath : '';
  const par = window.QRFOLDER ? QRFOLDER.norm(rawPar) : '';
  const title = par ? QI18N.t('rl.new_subfolder') : QI18N.t('rl.new_folder');
  bpPrompt(title, '', async (name) => {
    if(window.QRFOLDER){
      const res = QRFOLDER.addFolder(state.bp.folders, par, name);
      if(!res.ok){ toast(QI18N.t(res.errKey)); return; }
      state.bp.folders = res.folders;
      if(par) state.bpOpen.add(par);
      state.bpOpen.add(res.path);
      bpRender(); await bpSave();
      toast(QI18N.t('rl.folder_created', { name: res.path }));
      return;
    }
    if(state.bp.folders.indexOf(name) >= 0){ toast(QI18N.t('rl.folder_exists')); return; }
    state.bp.folders.push(name);
    state.bpOpen.add(name);
    bpRender(); await bpSave();
    toast(QI18N.t('rl.folder_created', { name: name }));
  });
}
