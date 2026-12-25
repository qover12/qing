// 主窗口右上角快捷操作栏自定义：排序、显隐、实时预览与持久化。
// 真源在后端 /api/listui (quickbar)，localStorage 仅作首屏同步缓存防闪烁。
(function(){
  'use strict';

  const QB_STORE_KEY = 'qing.quickbar';

  const AI_ICON_SVG = '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3.2 18.5L7.9 5.5L12.6 18.5M4.9 14.3H10.9M17.1 5.5H20.7M18.9 5.5V18.5M17.1 18.5H20.7" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  const QUICKBAR_ITEMS = [
    { id:'tbAI',         get label(){ return QI18N.t('qb.ai_lbl'); },       get desc(){ return QI18N.t('qb.ai_desc'); },       icon:'ic_tool_ai' },
    { id:'tbThrottle',   get label(){ return QI18N.t('qb.throttle_lbl'); }, get desc(){ return QI18N.t('qb.throttle_desc'); }, icon:'ic_capture_network_throttling' },
    { id:'tbQr',         get label(){ return QI18N.t('qb.qr_lbl'); },       get desc(){ return QI18N.t('qb.qr_desc'); },       icon:'ic_capture_device_qrcode' },
    { id:'tbGateway',    get label(){ return QI18N.t('rule.label.gateway'); },    get desc(){ return QI18N.t('qb.gateway_desc'); },  icon:'ic_capture_gateway' },
    { id:'tbRewrite',    get label(){ return QI18N.t('rule.label.rewrite'); },    get desc(){ return QI18N.t('qb.rewrite_desc'); },  icon:'ic_capture_rewrite' },
    { id:'tbBreakpoint', get label(){ return QI18N.t('rule.label.breakpoint'); }, get desc(){ return QI18N.t('qb.bp_desc'); },       icon:'ic_capture_breakpoint' },
    { id:'tbMirror',     get label(){ return QI18N.t('rule.label.mirror'); },     get desc(){ return QI18N.t('qb.mirror_desc'); },   icon:'ic_capture_mirror' },
    { id:'tbScript',     get label(){ return QI18N.t('rule.label.script'); },     get desc(){ return QI18N.t('qb.script_desc'); },   icon:'ic_capture_script' },
    { id:'tbMcp',        label:'MCP',                                             get desc(){ return QI18N.t('qb.mcp_desc'); },      icon:'ic_tool_mcp' },
    { id:'tbUpstream',   get label(){ return QI18N.t('menu.proxy.upstream'); },   get desc(){ return QI18N.t('qb.upstream_desc'); }, icon:'ic_upstream_plane_on' },
    { id:'tbSysproxy',   get label(){ return QI18N.t('menu.proxy.system'); },     get desc(){ return QI18N.t('qb.sysproxy_desc'); }, icon:'ic_state_network_on' },
    { id:'tbSsl',        get label(){ return QI18N.t('menu.debug.ssl'); },        get desc(){ return QI18N.t('qb.ssl_desc'); },      icon:'ic_capture_ssl_proxying' },
  ];

  const VALID_IDS = new Set(QUICKBAR_ITEMS.map(it => it.id));
  const DEFAULT_ORDER = QUICKBAR_ITEMS.map(it => it.id);
  const ITEM_BY_ID = Object.create(null);
  QUICKBAR_ITEMS.forEach(it => { ITEM_BY_ID[it.id] = it; });

  let qbState = { order: DEFAULT_ORDER.slice(), hidden: new Set() };
  let qbBound = false;

  function qbIsMain(){
    const bar = document.getElementById('quickBar');
    if(!bar) return false;
    if(typeof isMainWinPage === 'function') return isMainWinPage();
    const p = location.pathname.replace(/\/+$/, '');
    return p === '' || p === '/index.html';
  }

  function qbNormalize(obj){
    const rawOrder = (obj && Array.isArray(obj.order)) ? obj.order : [];
    const rawHidden = (obj && Array.isArray(obj.hidden)) ? obj.hidden : [];
    const seen = new Set();
    const order = [];
    for(const id of rawOrder){
      if(VALID_IDS.has(id) && !seen.has(id)){
        seen.add(id);
        order.push(id);
      }
    }
    for(const id of DEFAULT_ORDER){
      if(!seen.has(id)){
        seen.add(id);
        order.push(id);
      }
    }
    const hidden = new Set();
    for(const id of rawHidden){
      if(VALID_IDS.has(id)) hidden.add(id);
    }
    return { order, hidden };
  }

  function qbToDoc(){
    return { order: qbState.order.slice(), hidden: Array.from(qbState.hidden) };
  }

  function qbLoadLocal(){
    try{
      const raw = localStorage.getItem(QB_STORE_KEY);
      if(raw) qbState = qbNormalize(JSON.parse(raw));
    }catch(e){}
  }

  function qbSave(opts){
    const skipPush = !!(opts && opts.skipPush);
    const doc = qbToDoc();
    try{ localStorage.setItem(QB_STORE_KEY, JSON.stringify(doc)); }catch(e){}
    if(!skipPush && typeof listuiPush === 'function'){
      listuiPush({ quickbar: doc });
    }
  }

  function qbApplyDOM(){
    const bar = document.getElementById('quickBar');
    if(!bar) return;
    const bpPause = document.getElementById('bpPause');
    const frag = document.createDocumentFragment();
    for(const id of qbState.order){
      const el = document.getElementById(id);
      if(!el) continue;
      el.classList.toggle('qb-user-hidden', qbState.hidden.has(id));
      frag.appendChild(el);
      // 暂停角标始终紧跟断点图标，并随断点隐藏状态一并显隐
      if(id === 'tbBreakpoint' && bpPause){
        bpPause.classList.toggle('qb-user-hidden', qbState.hidden.has('tbBreakpoint'));
        frag.appendChild(bpPause);
      }
    }
    bar.appendChild(frag);
  }

  function qbApplyFromServer(doc){
    let hasLocal = false;
    try{ hasLocal = localStorage.getItem(QB_STORE_KEY) !== null; }catch(e){}
    if(doc && (Array.isArray(doc.order) || Array.isArray(doc.hidden))){
      if(!hasLocal){
        qbState = qbNormalize(doc);
        qbSave({ skipPush: true });
        qbApplyDOM();
        qbRenderList();
      }
    }else if(hasLocal && typeof listuiPush === 'function'){
      listuiPush({ quickbar: qbToDoc() });
    }
  }

  function qbCloseMenu(){
    const m = document.getElementById('quickBarMenu');
    if(m) m.classList.remove('show');
  }

  function qbOpenMenu(x, y){
    const m = document.getElementById('quickBarMenu');
    if(!m) return;
    if(window.LAYER && LAYER.closeAll){
      try{ LAYER.closeAll(); }catch(e){}
    }
    const lblCust = QI18N.t('qb.menu_customize');
    const html = (typeof menuRender === 'function')
      ? menuRender([{ label: lblCust, noTick:true, attr:{'data-qbact':'customize'}, always:true }], {}, { cls:'item' }).html
      : '<div class="item" data-qbact="customize"><span class="lbl">' + esc(lblCust) + '</span></div>';
    m.innerHTML = html;
    m.classList.add('show');
    if(typeof ctxPlace === 'function') ctxPlace(m, x, y, 8);
    else {
      m.style.left = Math.max(4, Math.min(x, window.innerWidth - 180)) + 'px';
      m.style.top = Math.max(4, Math.min(y, window.innerHeight - 60)) + 'px';
    }
    const btn = m.querySelector('[data-qbact="customize"]');
    if(btn){
      btn.onclick = (ev) => {
        ev.stopPropagation();
        qbCloseMenu();
        openQuickBarDlg();
      };
    }
  }

  function qbIconHTML(it){
    if(it.svg) return it.svg;
    if(typeof qSvg === 'function') return qSvg(it.icon, '');
    return '';
  }

  function qbRenderList(){
    const list = document.getElementById('qbDlgList');
    if(!list) return;
    const countEl = document.getElementById('qbDlgCount');
    const visCount = qbState.order.filter(id => !qbState.hidden.has(id)).length;
    if(countEl) countEl.textContent = QI18N.t('qb.shown_count', { vis: visCount, total: qbState.order.length });

    const total = qbState.order.length;
    const tipDrag = esc(QI18N.t('qb.drag_tip'));
    const tipUp = esc(QI18N.t('rl.move_up'));
    const tipDown = esc(QI18N.t('rl.move_down'));
    const tipHide = esc(QI18N.t('qb.hide_icon'));
    const tipShow = esc(QI18N.t('qb.show_icon'));
    list.innerHTML = qbState.order.map((id, idx) => {
      const it = ITEM_BY_ID[id];
      if(!it) return '';
      const on = !qbState.hidden.has(id);
      const disUp = idx === 0 ? ' disabled' : '';
      const disDown = idx === total - 1 ? ' disabled' : '';
      const scText = (window.QSC && typeof QSC.quickBarHint === 'function') ? QSC.quickBarHint(id) : '';
      const lbl = it.label;
      return '<div class="qb-row' + (on ? '' : ' is-hidden') + '" data-qbid="' + esc(id) + '">'
        + '<span class="qb-drag" data-tip="' + tipDrag + '" aria-hidden="true">'
        +   '<svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14"><use href="/web/icons/sprite.svg#ui_drag_handle"/></svg>'
        + '</span>'
        + '<span class="qb-ico">' + qbIconHTML(it) + '</span>'
        + '<div class="qb-info">'
        +   '<div class="qb-name">' + esc(lbl) + (scText ? ' <span class="qb-sc">' + esc(scText) + '</span>' : '') + '</div>'
        +   '<div class="qb-desc">' + esc(it.desc) + '</div>'
        + '</div>'
        + '<div class="qb-moves" data-qdrag-ignore>'
        +   '<button type="button" class="qb-mv-btn" data-qbmv="up" data-tip="' + tipUp + '"' + disUp + ' aria-label="' + tipUp + '">'
        +     '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" width="13" height="13"><use href="/web/icons/sprite.svg#ui_arrow_up"/></svg>'
        +   '</button>'
        +   '<button type="button" class="qb-mv-btn" data-qbmv="down" data-tip="' + tipDown + '"' + disDown + ' aria-label="' + tipDown + '">'
        +     '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" width="13" height="13"><use href="/web/icons/sprite.svg#ui_arrow_down"/></svg>'
        +   '</button>'
        + '</div>'
        + '<label class="sw qb-sw" data-qdrag-ignore data-tip="' + (on ? tipHide : tipShow) + '">'
        +   '<input type="checkbox" data-qbtgl="' + esc(id) + '"' + (on ? ' checked' : '') + ' aria-label="' + esc(QI18N.t('qb.show_aria', { name: lbl })) + '">'
        +   '<i></i>'
        + '</label>'
        + '</div>';
    }).join('');
  }

  function qbMove(id, delta){
    const i = qbState.order.indexOf(id);
    if(i < 0) return;
    const j = i + delta;
    if(j < 0 || j >= qbState.order.length) return;
    const arr = qbState.order.slice();
    arr.splice(i, 1);
    arr.splice(j, 0, id);
    qbState.order = arr;
    qbApplyDOM();
    qbSave();
    qbRenderList();
  }

  function qbBindDlg(){
    const dlg = document.getElementById('quickBarDlg');
    const ov = document.getElementById('quickBarDlgOverlay');
    const list = document.getElementById('qbDlgList');
    if(!dlg || dlg._qbBound) return;
    dlg._qbBound = true;

    const closeBtn = document.getElementById('qbDlgClose');
    const doneBtn = document.getElementById('qbDlgDone');
    const resetBtn = document.getElementById('qbDlgReset');
    if(closeBtn) closeBtn.onclick = closeQuickBarDlg;
    if(doneBtn) doneBtn.onclick = closeQuickBarDlg;
    if(ov) ov.onclick = closeQuickBarDlg;
    if(resetBtn){
      resetBtn.onclick = () => {
        qbState = { order: DEFAULT_ORDER.slice(), hidden: new Set() };
        qbApplyDOM();
        qbSave();
        qbRenderList();
        if(typeof toast === 'function') toast(QI18N.t('qb.reset_ok'));
      };
    }

    if(list){
      list.addEventListener('change', (e) => {
        const inp = e.target.closest('input[data-qbtgl]');
        if(!inp) return;
        const id = inp.getAttribute('data-qbtgl');
        if(!VALID_IDS.has(id)) return;
        if(inp.checked) qbState.hidden.delete(id);
        else qbState.hidden.add(id);
        qbApplyDOM();
        qbSave();
        const row = inp.closest('.qb-row');
        if(row) row.classList.toggle('is-hidden', !inp.checked);
        const sw = inp.closest('.qb-sw');
        if(sw) sw.setAttribute('data-tip', QI18N.t(inp.checked ? 'qb.hide_icon' : 'qb.show_icon'));
        const countEl = document.getElementById('qbDlgCount');
        if(countEl){
          const vis = qbState.order.filter(k => !qbState.hidden.has(k)).length;
          countEl.textContent = QI18N.t('qb.shown_count', { vis: vis, total: qbState.order.length });
        }
      });

      list.addEventListener('click', (e) => {
        const mv = e.target.closest('[data-qbmv]');
        if(!mv || mv.disabled) return;
        const row = mv.closest('.qb-row');
        if(!row) return;
        qbMove(row.getAttribute('data-qbid'), mv.getAttribute('data-qbmv') === 'up' ? -1 : 1);
      });

      if(window.QDRAGSORT && QDRAGSORT.bindLinear){
        QDRAGSORT.bindLinear({
          container: list,
          axis: 'y',
          itemSelector: '.qb-row',
          draggingClass: 'qb-dragging',
          scrollEl: () => dlg.querySelector('.rpd-body') || list,
          ignoreSelector: '[data-qdrag-ignore], button, input, .switch, .sw',
          onCommit: (ctx) => {
            if(!ctx.didMove) return;
            const body = dlg.querySelector('.rpd-body');
            const savedScroll = body ? body.scrollTop : 0;
            const nextOrder = Array.from(list.querySelectorAll('.qb-row'))
              .map(r => r.getAttribute('data-qbid') || '')
              .filter(id => VALID_IDS.has(id));
            if(nextOrder.length === qbState.order.length){
              qbState.order = nextOrder;
              qbApplyDOM();
              qbSave();
              qbRenderList();
              if(body) body.scrollTop = savedScroll;
            }
          },
        });
      }
    }

    if(window.LAYER && LAYER.regEsc){
      LAYER.regEsc({
        id: 'quickBarDlg',
        priority: 92,
        isOpen: () => {
          const d = document.getElementById('quickBarDlg');
          return !!(d && d.classList.contains('show'));
        },
        onEscape: () => closeQuickBarDlg()
      });
    }
  }

  function openQuickBarDlg(){
    if(!qbIsMain()){
      if(typeof toast === 'function') toast(QI18N.t('qb.main_only'));
      return;
    }
    qbBindDlg();
    const dlg = document.getElementById('quickBarDlg');
    const ov = document.getElementById('quickBarDlgOverlay');
    if(!dlg || !ov) return;
    qbRenderList();
    dlg.classList.add('show');
    ov.classList.add('show');
    if(window.LAYER && LAYER.sync){
      try{ LAYER.sync(); }catch(e){}
    }
  }

  function closeQuickBarDlg(){
    const dlg = document.getElementById('quickBarDlg');
    const ov = document.getElementById('quickBarDlgOverlay');
    if(dlg) dlg.classList.remove('show');
    if(ov) ov.classList.remove('show');
  }

  function qbInit(){
    if(!qbIsMain()) return;
    qbLoadLocal();
    qbApplyDOM();
    if(qbBound) return;
    qbBound = true;

    const topbar = document.querySelector('.topbar');
    if(topbar){
      topbar.addEventListener('contextmenu', (e) => {
        if(e.target && e.target.closest('button, .qicon, .btn, #capturePill, #captureAddr, #bpPause, a, input, select, textarea')){
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        qbOpenMenu(e.clientX, e.clientY);
      });
    }
    qbBindDlg();

    window.addEventListener('storage', (e) => {
      if(e.key !== QB_STORE_KEY) return;
      qbLoadLocal();
      qbApplyDOM();
      const dlg = document.getElementById('quickBarDlg');
      if(dlg && dlg.classList.contains('show')) qbRenderList();
    });
    if(window.QI18N && typeof window.QI18N.onChange === 'function'){
      window.QI18N.onChange(() => {
        const dlg = document.getElementById('quickBarDlg');
        if(dlg && dlg.classList.contains('show')) qbRenderList();
      });
    }
  }

  function qbSetVisible(id, visible){
    if(!VALID_IDS.has(id)) return false;
    if(visible) qbState.hidden.delete(id);
    else qbState.hidden.add(id);
    qbApplyDOM();
    qbSave();
    const dlg = document.getElementById('quickBarDlg');
    if(dlg && dlg.classList.contains('show')) qbRenderList();
    return true;
  }

  window.QUICKBAR_ITEMS = QUICKBAR_ITEMS;
  window.openQuickBarDlg = openQuickBarDlg;
  window.closeQuickBarDlg = closeQuickBarDlg;
  window.qbApplyDOM = qbApplyDOM;
  window.qbApplyFromServer = qbApplyFromServer;
  window.qbCloseMenu = qbCloseMenu;
  window.qbSetVisible = qbSetVisible;
  window.qbInit = qbInit;
})();
