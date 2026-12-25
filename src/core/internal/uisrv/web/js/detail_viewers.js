(function(){
  'use strict';
  const _QD = window._QDetail;
  const { ICONS, $id, clickCopy, copyText, fmtBytesCompact, isDisplayUrl, renderHighlightUrlHtml, detectSmartDecodes, renderSmartChipsHTML, toggleSmartDecodeBox } = _QD;
  const fmtUrlOrEsc = (v) => (typeof isDisplayUrl === 'function' && isDisplayUrl(String(v || '')) && typeof renderHighlightUrlHtml === 'function')
    ? renderHighlightUrlHtml(v) : esc(v);
  // ==================== 5. 统一结构化表格（头 / 参数 / Cookie / Set-Cookie） ====================
  const _tblState = {
    reqHeaders: { q: '', cs: false, re: false, cur: 0, sortDir: 'none', mode: 'table', wrap: false },
    respHeaders: { q: '', cs: false, re: false, cur: 0, sortDir: 'none', mode: 'table', wrap: false },
    reqQuery: { q: '', cs: false, re: false, cur: 0, sortDir: 'none' },
    reqCookies: { q: '', cs: false, re: false, cur: 0, sortDir: 'none' },
    respSetCookie: { q: '', cs: false, re: false, cur: 0, sortDir: 'none' },
  };

  function resetStructuredFilters(){
    Object.keys(_tblState).forEach(k => {
      if(_tblState[k]){
        _tblState[k].q = '';
        _tblState[k].cur = 0;
      }
    });
  }

  function sortIconOf(dir){
    if(dir === 'asc') return ICONS.sortAsc;
    if(dir === 'desc') return ICONS.sortDesc;
    return ICONS.sortNone;
  }

  function sortTipOf(dir){
    if(dir === 'asc') return QI18N.t('df.sort_asc');
    if(dir === 'desc') return QI18N.t('df.sort_desc');
    return QI18N.t('df.sort_default');
  }

  function nextSortDir(dir){
    if(dir === 'none') return 'asc';
    if(dir === 'asc') return 'desc';
    return 'none';
  }

  function parseSetCookieMeta(raw){
    const parts = String(raw || '').split(';').map(s => s.trim()).filter(Boolean);
    if(!parts.length) return { name: '', value: '', attrs: [] };
    const first = parts[0];
    const eq = first.indexOf('=');
    const name = eq >= 0 ? first.slice(0, eq).trim() : first;
    const value = eq >= 0 ? first.slice(eq + 1).trim() : '';
    const attrs = parts.slice(1).map(p => {
      const idx = p.indexOf('=');
      const k = idx >= 0 ? p.slice(0, idx).trim() : p;
      const v = idx >= 0 ? p.slice(idx + 1).trim() : '';
      const low = k.toLowerCase();
      const sec = low === 'httponly' || low === 'secure' || low === 'samesite';
      return { text: v ? `${k}=${v}` : k, sec };
    });
    return { name, value, attrs };
  }

  function computeStructuredRows(cfg, st){
    const rows = (cfg.pairs || []).map((p, idx) => ({
      k: String(p[0] == null ? '' : p[0]),
      v: String(p[1] == null ? '' : p[1]),
      attrs: p[2] || null,
      idx,
    }));
    if(st.sortDir === 'asc'){
      rows.sort((a, b) => a.k.toLowerCase().localeCompare(b.k.toLowerCase()) || (a.idx - b.idx));
    } else if(st.sortDir === 'desc'){
      rows.sort((a, b) => b.k.toLowerCase().localeCompare(a.k.toLowerCase()) || (a.idx - b.idx));
    }
    const total = rows.length;
    const built = QFINDBAR.buildRx(st.q || '', !!st.cs, !!st.re);
    const filtered = (built.err || !built.rx)
      ? rows
      : rows.filter(r => {
          if(QFINDBAR.matchText(r.k, built.rx) || QFINDBAR.matchText(r.v, built.rx)) return true;
          if(r.attrs && r.attrs.length){
            return r.attrs.some(a => QFINDBAR.matchText(a.text, built.rx));
          }
          return false;
        });
    return { rows, filtered, total, rx: built.rx, rxErr: built.err };
  }

  function renderStructuredTools(cfg, st){
    const isText = !!cfg.allowTextMode && st.mode === 'text';
    const tools = [];
    if(isText){
      tools.push(`<button type="button" class="tb${st.wrap ? ' on' : ''}" data-qt="wrap" data-tip="${esc(QI18N.t('dv.wrap'))}">${ICONS.wrap}</button>`);
      tools.push(`<button type="button" class="tb" data-qt="copy" data-tip="${esc(QI18N.t('bc.copy_all'))}">${ICONS.copy}</button>`);
      tools.push(`<button type="button" class="tb" data-qt="table" data-tip="${esc(QI18N.t('dv.table_mode'))}">${ICONS.table}</button>`);
    } else {
      tools.push(`<button type="button" class="tb" data-qt="json" data-tip="${esc(QI18N.t('df.copy_as_json'))}">${ICONS.json}</button>`);
      tools.push(`<button type="button" class="tb${st.sortDir !== 'none' ? ' on' : ' is-muted'}" data-qt="sort" data-tip="${sortTipOf(st.sortDir)}">${sortIconOf(st.sortDir)}</button>`);
      tools.push(`<button type="button" class="tb" data-qt="copy" data-tip="${esc(QI18N.t('bc.copy_all'))}">${ICONS.copy}</button>`);
      if(cfg.allowTextMode){
        tools.push(`<button type="button" class="tb" data-qt="text" data-tip="${esc(QI18N.t('dv.text_mode'))}">${ICONS.text}</button>`);
      }
    }
    return tools.join('');
  }

  function renderStructuredBody(cfg, st, filtered, total, rx){
    const isText = !!cfg.allowTextMode && st.mode === 'text';
    if(!total){
      return `<div class="qd-empty empty-hdr">${esc(cfg.emptyText || QI18N.t('dv.no_data'))}</div>`;
    }
    if(!filtered.length){
      return `<div class="qd-empty">${esc(QI18N.t('df.no_match_total', { total: total }))}</div>`;
    }
    if(isText){
      return `<div class="reqhdr-text${st.wrap ? ' wrap' : ''}">` +
        filtered.map((r, i) =>
          `<div class="rh-ln"><span class="rh-no">${i + 1}</span><span><span class="rh-k">${esc(r.k)}</span><span class="rh-c">: </span><span class="rh-v">${fmtUrlOrEsc(r.v)}</span></span></div>`
        ).join('') + `</div>`;
    }
    return `<table class="qd-table reqhdr-table hdr-table kv-table" data-qd-tbl="${cfg.key}"><tbody>` +
      filtered.map((r, i) => {
        const decs = detectSmartDecodes(r.v);
        const chips = renderSmartChipsHTML(decs);
        const attrsHtml = (r.attrs && r.attrs.length)
          ? `<span class="qd-sc-flags">${r.attrs.map(a => `<span class="qd-sc-badge${a.sec ? ' sec' : ''}">${rx ? QFINDBAR.highlightText(a.text, rx) : esc(a.text)}</span>`).join('')}</span>`
          : '';
        return `<tr data-qd-ridx="${i}">` +
          `<td class="qd-k rhk hk rh-cell" data-qd-col="k"><span class="qd-k-txt">${rx ? QFINDBAR.highlightText(r.k, rx) : esc(r.k)}</span></td>` +
          `<td class="qd-v rhv hv rh-cell" data-qd-col="v">` +
            `<div class="qd-v-line"><span class="qd-v-txt">${rx ? QFINDBAR.highlightText(r.v, rx) : esc(r.v)}</span>${chips}${attrsHtml}</div>` +
            `<span class="qd-row-acts">` +
              `<button type="button" class="qd-mini-btn" data-qd-cpv="${i}" data-tip="${esc(QI18N.t('bc.copy_value'))}">${ICONS.copy}</button>` +
              `<button type="button" class="qd-mini-btn" data-qd-cpl="${i}" data-tip="${esc(QI18N.t('df.copy_line'))}">${ICONS.text}</button>` +
            `</span>` +
          `</td></tr>`;
      }).join('') + `</tbody></table>`;
  }

  function renderStructuredTable(cfg){
    // cfg: { key, title, emptyText, pairs: [[k, v, extra?]], allowTextMode, side }
    const st = _tblState[cfg.key] || (_tblState[cfg.key] = { q: '', cs: false, re: false, cur: 0, sortDir: 'none', mode: 'table', wrap: false });
    if(!st.sortDir) st.sortDir = 'none';
    const { filtered, total, rx } = computeStructuredRows(cfg, st);
    const toolsHtml = renderStructuredTools(cfg, st);
    const filterHtml = total > 0
      ? QFINDBAR.inlineHTML({
          attr: 'data-qt-filter="1"',
          placeholder: QI18N.t('df.filter_kv_ph'),
          value: st.q || '',
          cs: !!st.cs,
          re: !!st.re
        })
      : '';
    const bodyHtml = renderStructuredBody(cfg, st, filtered, total, rx);
    return {
      html: `<div class="reqhdr qd-tbl-wrap" data-qd-tkey="${cfg.key}">` +
        `<div class="reqhdr-bar"><span class="reqhdr-title qd-tbl-title">${esc(cfg.title)}</span>` +
        `<div class="qd-bar-right">${filterHtml}<div class="reqhdr-tools qd-tbl-tools">${toolsHtml}</div></div></div>` +
        `<div class="qd-tbl-scroll">${bodyHtml}</div></div>`,
      filtered,
    };
  }

  function bindStructuredTable(container, cfg, filtered, rerenderSide){
    const wrap = container.querySelector('.qd-tbl-wrap[data-qd-tkey="' + cfg.key + '"]');
    if(!wrap) return;
    const st = _tblState[cfg.key];
    const decCache = new WeakMap();
    const scrollEl = wrap.querySelector('.qd-tbl-scroll');
    const toolsEl = wrap.querySelector('.qd-tbl-tools');
    let curFiltered = filtered;
    let curTotal = (cfg.pairs || []).length;
    let curRx = null;
    let curRxErr = false;
    let findCtrl = null;

    const syncTableHits = (scrollCur) => {
      if(!scrollEl) return;
      const isText = !!cfg.allowTextMode && st.mode === 'text';
      const hits = curRx
        ? (isText ? QFINDBAR.highlightDom(scrollEl, curRx) : Array.from(scrollEl.querySelectorAll('mark.search-mark')))
        : [];
      if(hits.length){
        st.cur = QFINDBAR.setCurrentHit(hits, st.cur || 0, scrollCur);
      } else {
        st.cur = 0;
      }
      if(findCtrl){
        findCtrl.updateStatus({
          q: st.q || '',
          cur: st.cur,
          hits: hits.length,
          rowMatched: curFiltered.length,
          rowTotal: curTotal,
          err: curRxErr
        });
      }
    };

    const patchTable = (updateTools, scrollCur) => {
      if(!scrollEl || !scrollEl.isConnected){
        if(typeof rerenderSide === 'function') rerenderSide();
        return;
      }
      if(window.QKVOverlay){
        const kvAnchor = typeof window.QKVOverlay.anchor === 'function' ? window.QKVOverlay.anchor() : null;
        if(kvAnchor && scrollEl.contains(kvAnchor)) window.QKVOverlay.close(true);
      }
      const next = computeStructuredRows(cfg, st);
      curFiltered = next.filtered;
      curTotal = next.total;
      curRx = next.rx;
      curRxErr = next.rxErr;
      scrollEl.innerHTML = renderStructuredBody(cfg, st, next.filtered, next.total, next.rx);
      if(updateTools && toolsEl){
        toolsEl.innerHTML = renderStructuredTools(cfg, st);
        bindTools();
      }
      syncTableHits(!!scrollCur);
    };

    findCtrl = QFINDBAR.bindInline(wrap, {
      debounceMs: 90,
      onChange(nextSt){
        st.q = nextSt.q;
        st.cs = nextSt.cs;
        st.re = nextSt.re;
        st.cur = 0;
        patchTable(false, true);
      },
      onStep(delta){
        if(!scrollEl || !curRx) return;
        const hits = scrollEl.querySelectorAll('mark.search-mark');
        if(!hits.length) return;
        st.cur = QFINDBAR.setCurrentHit(hits, (st.cur || 0) + delta, true);
        if(findCtrl){
          findCtrl.updateStatus({
            q: st.q || '', cur: st.cur, hits: hits.length,
            rowMatched: curFiltered.length, rowTotal: curTotal, err: false
          });
        }
      }
    });
    const initBuilt = computeStructuredRows(cfg, st);
    curFiltered = initBuilt.filtered;
    curTotal = initBuilt.total;
    curRx = initBuilt.rx;
    curRxErr = initBuilt.rxErr;
    syncTableHits(false);

    const bindTools = () => {
      if(!toolsEl) return;
      toolsEl.querySelectorAll('[data-qt]').forEach(btn => {
        btn.onclick = () => {
          const act = btn.getAttribute('data-qt');
          if(act === 'sort'){
            st.sortDir = nextSortDir(st.sortDir || 'none');
            if(cfg.key === 'reqHeaders') state.reqHdrSorted = st.sortDir !== 'none';
            if(cfg.key === 'respHeaders') state.respHdrSorted = st.sortDir !== 'none';
            patchTable(true);
          } else if(act === 'text'){
            st.mode = 'text';
            if(cfg.key === 'reqHeaders') state.reqHdrView = 'text';
            if(cfg.key === 'respHeaders') state.respHdrView = 'text';
            patchTable(true);
          } else if(act === 'table'){
            st.mode = 'table';
            if(cfg.key === 'reqHeaders') state.reqHdrView = 'table';
            if(cfg.key === 'respHeaders') state.respHdrView = 'table';
            patchTable(true);
          } else if(act === 'wrap'){
            st.wrap = !st.wrap;
            if(cfg.key === 'reqHeaders') state.reqHdrWrap = st.wrap;
            if(cfg.key === 'respHeaders') state.respHdrWrap = st.wrap;
            patchTable(true);
          } else if(act === 'copy'){
            const text = curFiltered.map(r => `${r.k}: ${r.v}`).join('\n');
            clickCopy(btn, text, QI18N.t('dv.copied_n_items', { n: curFiltered.length }));
          } else if(act === 'json'){
            const obj = {};
            curFiltered.forEach(r => {
              if(Object.prototype.hasOwnProperty.call(obj, r.k)){
                obj[r.k] = Array.isArray(obj[r.k]) ? obj[r.k].concat(r.v) : [obj[r.k], r.v];
              } else {
                obj[r.k] = r.v;
              }
            });
            clickCopy(btn, JSON.stringify(obj, null, 2), QI18N.t('df.copied_json'));
          }
        };
      });
    };
    bindTools();

    if(scrollEl){
      scrollEl.addEventListener('click', (e) => {
        const cpv = e.target.closest('[data-qd-cpv]');
        if(cpv){
          e.stopPropagation();
          const r = curFiltered[Number(cpv.getAttribute('data-qd-cpv'))];
          if(r) clickCopy(cpv, r.v, QI18N.t('df.copied_value'));
          return;
        }
        const cpl = e.target.closest('[data-qd-cpl]');
        if(cpl){
          e.stopPropagation();
          const r = curFiltered[Number(cpl.getAttribute('data-qd-cpl'))];
          if(r) clickCopy(cpl, `${r.k}: ${r.v}`, QI18N.t('df.copied_line'));
          return;
        }
        const decBtn = e.target.closest('.qd-dec-chip');
        if(decBtn){
          e.stopPropagation();
          const tr = decBtn.closest('tr');
          const r = tr ? curFiltered[Number(tr.getAttribute('data-qd-ridx'))] : null;
          if(!r) return;
          let decs = decCache.get(tr);
          if(!decs){ decs = detectSmartDecodes(r.v); decCache.set(tr, decs); }
          toggleSmartDecodeBox(decBtn, decs);
          return;
        }
        if(e.target.closest('.qd-mini-btn, .qd-dec-box')) return;
        const tbl = e.target.closest('table.qd-table');
        if(!tbl || !window.QKVOverlay) return;
        const td = e.target.closest('td.rh-cell');
        if(!td) return;
        if(window.QKVOverlay.isOpen && window.QKVOverlay.isOpen() && window.QKVOverlay.anchor && window.QKVOverlay.anchor() === td) return;
        const tr = td.closest('tr');
        const r = tr ? curFiltered[Number(tr.getAttribute('data-qd-ridx'))] : null;
        if(!r) return;
        const isKey = td.getAttribute('data-qd-col') === 'k';
        const flagsHtml = (!isKey && r.attrs && r.attrs.length)
          ? r.attrs.map(a => `<span class="qd-sc-badge${a.sec ? ' sec' : ''}">${esc(a.text)}</span>`).join('')
          : '';
        window.QKVOverlay.openReadonly(td, isKey ? r.k : r.v, { title: r.k, isKey, flagsHtml });
      });
    }
  }

  // ==================== 6. 真正的交互式 JSON 树形查看器 ====================
  const JTREE_PAGE_SIZE = 100;
  let _jtreeCtxNode = null;
  let _jtreeMenuInit = false;

  function ensureJsonTreeMenu(){
    if(_jtreeMenuInit) return;
    _jtreeMenuInit = true;
    let m = $id('qdJsonMenu');
    if(!m){
      m = document.createElement('div');
      m.id = 'qdJsonMenu';
      m.className = 'colmenu';
      document.body.appendChild(m);
    }
    if(window.LAYER && typeof LAYER.reg === 'function'){
      LAYER.reg({
        id: 'qdJsonMenu',
        els: [() => $id('qdJsonMenu')],
        anchors: [],
        close: () => { const cur = $id('qdJsonMenu'); if(cur) cur.classList.remove('show'); _jtreeCtxNode = null; },
      });
    }
  }

  function openJsonTreeMenu(x, y, info){
    ensureJsonTreeMenu();
    const m = $id('qdJsonMenu');
    if(!m) return;
    _jtreeCtxNode = info;
    const decs = typeof info.value === 'string' ? detectSmartDecodes(info.value) : [];
    const items = [
      { id: 'path', label: QI18N.t('dv.copy_jsonpath') },
      info.key != null ? { id: 'key', label: QI18N.t('dv.copy_key') } : null,
      { id: 'val', label: QI18N.t('bc.copy_value') },
      { id: 'json', label: QI18N.t('dv.copy_fmt_json') },
      decs.length ? { sep: true } : null,
      decs.length ? { id: 'decode', label: QI18N.t('dv.copy_decode_res', { title: decs[0].title }) } : null,
      info.isContainer ? { sep: true } : null,
      info.isContainer ? { id: 'expandSub', label: QI18N.t('dv.expand_sub') } : null,
      info.isContainer ? { id: 'collapseSub', label: QI18N.t('dv.collapse_sub') } : null,
    ].filter(Boolean);

    m.innerHTML = items.map(it =>
      it.sep ? '<div class="sep"></div>' : `<div class="item mi" data-jt-act="${it.id}">${esc(it.label)}</div>`
    ).join('');

    m.querySelectorAll('.mi[data-jt-act]').forEach(el => {
      el.onclick = (e) => {
        e.stopPropagation();
        const act = el.getAttribute('data-jt-act');
        const cur = _jtreeCtxNode;
        m.classList.remove('show');
        if(window.LAYER && typeof LAYER.sync === 'function') LAYER.sync();
        if(!cur) return;
        if(act === 'path') copyText(cur.path, QI18N.t('dv.copied_jsonpath'));
        else if(act === 'key') copyText(String(cur.key), QI18N.t('dv.copied_key'));
        else if(act === 'val'){
          const s = (cur.value !== null && typeof cur.value === 'object') ? JSON.stringify(cur.value) : String(cur.value);
          copyText(s, QI18N.t('df.copied_value'));
        } else if(act === 'json'){
          copyText(JSON.stringify(cur.value, null, 2), QI18N.t('dv.copied_fmt_json'));
        } else if(act === 'decode' && decs.length){
          copyText(decs[0].text, QI18N.t('dv.copied_decode_res', { title: decs[0].title }));
        } else if(act === 'expandSub' && cur.onSub){
          cur.onSub(true);
        } else if(act === 'collapseSub' && cur.onSub){
          cur.onSub(false);
        }
      };
    });

    m.classList.add('show');
    const vw = window.innerWidth, vh = window.innerHeight;
    const rect = m.getBoundingClientRect();
    const lx = Math.max(8, Math.min(x, vw - rect.width - 8));
    const ly = Math.max(8, Math.min(y, vh - rect.height - 8));
    m.style.left = lx + 'px';
    m.style.top = ly + 'px';
    if(window.LAYER && typeof LAYER.sync === 'function') LAYER.sync();
  }

  function formatJsonPath(parentPath, key, isArrayItem){
    if(parentPath === '$'){
      if(isArrayItem) return `$[${key}]`;
      return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `$.${key}` : `$[${JSON.stringify(key)}]`;
    }
    if(isArrayItem) return `${parentPath}[${key}]`;
    return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${parentPath}.${key}` : `${parentPath}[${JSON.stringify(key)}]`;
  }

  function countJsonNodes(val, limit){
    let n = 1;
    if(val && typeof val === 'object'){
      const arr = Array.isArray(val) ? val : Object.values(val);
      for(let i = 0; i < arr.length; i++){
        n += countJsonNodes(arr[i], limit - n);
        if(n >= limit) return limit;
      }
    }
    return n;
  }

  function nodeMatchesFilter(key, val, rx){
    if(!rx) return { self: false, any: true };
    const kHit = key != null && QFINDBAR.matchText(String(key), rx);
    if(val === null || typeof val !== 'object'){
      const vHit = QFINDBAR.matchText(typeof val === 'string' ? JSON.stringify(val) : String(val), rx);
      return { self: kHit || vHit, any: kHit || vHit };
    }
    if(kHit) return { self: true, any: true };
    const isArr = Array.isArray(val);
    const keys = isArr ? null : Object.keys(val);
    const len = isArr ? val.length : keys.length;
    for(let i = 0; i < len; i++){
      const ck = isArr ? i : keys[i];
      const cv = isArr ? val[i] : val[ck];
      if(nodeMatchesFilter(ck, cv, rx).any) return { self: false, any: true };
    }
    return { self: false, any: false };
  }

  function mountJsonTree(host, rawText){
    const rawStr = String(rawText || '');
    const JTREE_DEFER_BYTES = 2 * 1024 * 1024;
    const JTREE_COMPACT_BYTES = 1024 * 1024;
    const JTREE_EXPAND_ALL_MAX = 2500;

    function buildAndRender(){
      let parsed = null;
      try{
        parsed = JSON.parse(rawStr);
      }catch(e){
        host.innerHTML = `<div class="qd-empty">${esc(QI18N.t('dv.invalid_json_tree'))}</div>`;
        return;
      }

      const totalEst = countJsonNodes(parsed, 10000);
      const countText = totalEst >= 10000 ? QI18N.t('dv.nodes_10k_plus') : QI18N.t('dv.n_nodes', { n: totalEst });
      let filterQ = '';
      let filterCs = false;
      let filterRe = false;
      let filterCur = 0;
      let curRx = null;
      let curRxErr = false;
      let matchedNodes = 0;
      let maxAutoDepth = rawStr.length > JTREE_COMPACT_BYTES ? 1 : 2;
      let renderBudget = Infinity;
      let budgetHit = false;

      host.innerHTML =
        `<div class="qd-jtree-wrap">` +
          `<div class="qd-jtree-bar">` +
            QFINDBAR.inlineHTML({ attr: 'data-jt-filter="1"', placeholder: QI18N.t('dv.filter_key_val_ph') }) +
            `<button type="button" class="btn sm" data-jt-act="expand2">${esc(QI18N.t('dv.expand_2'))}</button>` +
            `<button type="button" class="btn sm" data-jt-act="expandAll">${esc(QI18N.t('dp.expand_all'))}</button>` +
            `<button type="button" class="btn sm" data-jt-act="collapseAll">${esc(QI18N.t('dp.collapse_all'))}</button>` +
            `<span class="qd-jtree-meta">${countText}</span>` +
          `</div>` +
          `<div class="qd-jtree-scroll"></div>` +
        `</div>`;

      const scrollEl = host.querySelector('.qd-jtree-scroll');
      let findCtrl = null;
      const rowMeta = new WeakMap();
      let selectedRowEl = null;

      function selectTreeRow(rowEl){
        if(selectedRowEl === rowEl) return;
        if(selectedRowEl && selectedRowEl.isConnected) selectedRowEl.classList.remove('sel');
        selectedRowEl = rowEl || null;
        if(selectedRowEl) selectedRowEl.classList.add('sel');
      }

      scrollEl.addEventListener('click', (e) => {
        const actBtn = e.target.closest('.qd-mini-btn[data-act]');
        if(actBtn){
          e.stopPropagation();
          const r = actBtn.closest('.qd-jn-row');
          const meta = r ? rowMeta.get(r) : null;
          if(!meta) return;
          const act = actBtn.getAttribute('data-act');
          if(act === 'path') clickCopy(actBtn, meta.path, QI18N.t('dv.copied_jsonpath'));
          else if(act === 'val') clickCopy(actBtn, meta.isObj ? JSON.stringify(meta.val, null, 2) : String(meta.val), QI18N.t('df.copied_value'));
          return;
        }
        const decBtn = e.target.closest('.qd-dec-chip');
        if(decBtn){
          e.stopPropagation();
          const r = decBtn.closest('.qd-jn-row');
          const meta = r ? rowMeta.get(r) : null;
          if(meta && meta.decs && meta.decs.length) toggleSmartDecodeBox(decBtn, meta.decs);
          return;
        }
        const tog = e.target.closest('.qd-jn-toggle');
        if(tog){
          e.stopPropagation();
          const r = tog.closest('.qd-jn-row');
          const meta = r ? rowMeta.get(r) : null;
          if(meta && meta.toggle) meta.toggle();
          return;
        }
        if(e.target.closest('button')) return;
        const r = e.target.closest('.qd-jn-row');
        if(r) selectTreeRow(r);
      });

      scrollEl.addEventListener('dblclick', (e) => {
        if(e.target.closest('button')) return;
        const r = e.target.closest('.qd-jn-row');
        const meta = r ? rowMeta.get(r) : null;
        if(meta && meta.isContainer && meta.toggle) meta.toggle();
      });

      scrollEl.addEventListener('contextmenu', (e) => {
        const r = e.target.closest('.qd-jn-row');
        if(!r) return;
        const meta = rowMeta.get(r);
        if(!meta) return;
        e.preventDefault();
        e.stopPropagation();
        selectTreeRow(r);
        openJsonTreeMenu(e.clientX, e.clientY, {
          key: meta.key,
          value: meta.val,
          path: meta.path,
          isContainer: meta.isContainer,
          onSub: meta.onSub,
        });
      });

      function createNodeEl(key, val, path, depth, isArrItem, forceExpand){
        const match = curRx ? nodeMatchesFilter(key, val, curRx) : { self: false, any: true };
        if(!match.any) return null;
        if(curRx && match.self) matchedNodes++;

        const isObj = val !== null && typeof val === 'object';
        const isArr = Array.isArray(val);
        const entriesLen = isObj ? (isArr ? val.length : Object.keys(val).length) : 0;
        let expandedInit = isObj && (forceExpand !== undefined ? forceExpand : (curRx ? true : depth < maxAutoDepth));
        if(renderBudget !== Infinity){
          if(renderBudget <= 0){
            budgetHit = true;
            expandedInit = false;
          } else {
            renderBudget--;
          }
        }

        const nodeWrap = document.createElement('div');
        nodeWrap.className = 'qd-jn-wrap';

        const row = document.createElement('div');
        row.className = 'qd-jn-row' + (match.self ? ' hit' : '');
        row.dataset.path = path;

        const toggle = document.createElement('span');
        toggle.className = 'qd-jn-toggle' + (!isObj || !entriesLen ? ' leaf' : (expandedInit ? '' : ' collapsed'));
        toggle.innerHTML = ICONS.chevronDown;
        row.appendChild(toggle);

        if(key !== null){
          const kEl = document.createElement('span');
          kEl.className = 'qd-jn-key';
          const kText = isArrItem ? `[${key}]` : `"${key}"`;
          if(curRx && match.self) kEl.innerHTML = QFINDBAR.highlightText(kText, curRx);
          else kEl.textContent = kText;
          row.appendChild(kEl);
          const col = document.createElement('span');
          col.className = 'qd-jn-colon';
          col.textContent = ':';
          row.appendChild(col);
        }

        let decs = null;
        if(isObj){
          const openB = document.createElement('span');
          openB.className = 'qd-jn-brace';
          openB.textContent = isArr ? '[' : '{';
          row.appendChild(openB);
          const badge = document.createElement('span');
          badge.className = 'qd-jn-badge';
          badge.textContent = isArr ? QI18N.t('ms.n_items', { n: entriesLen }) : QI18N.t('dv.n_keys', { n: entriesLen });
          row.appendChild(badge);
          if(!entriesLen){
            const closeB = document.createElement('span');
            closeB.className = 'qd-jn-brace';
            closeB.textContent = isArr ? ']' : '}';
            row.appendChild(closeB);
          }
        } else {
          const vEl = document.createElement('span');
          vEl.className = 'qd-jn-val ' + (
            val === null ? 't-null' :
            typeof val === 'string' ? 't-str' :
            typeof val === 'number' ? 't-num' : 't-bool'
          );
          const vText = typeof val === 'string' ? JSON.stringify(val) : String(val);
          if(curRx && match.self) vEl.innerHTML = QFINDBAR.highlightText(vText, curRx);
          else vEl.textContent = vText;
          row.appendChild(vEl);
          if(typeof val === 'string'){
            decs = detectSmartDecodes(val);
            if(decs.length){
              const span = document.createElement('span');
              span.innerHTML = renderSmartChipsHTML(decs);
              row.appendChild(span);
            }
          }
        }

        // 悬停快捷复制动作（由 scrollEl 事件委托统一分发，消除每节点 5 个闭包监听）
        const acts = document.createElement('span');
        acts.className = 'qd-jn-acts';
        acts.innerHTML =
          `<button type="button" class="qd-mini-btn" data-act="path" data-tip="${esc(QI18N.t('dv.copy_jsonpath'))} (${esc(path)})">${ICONS.path}</button>` +
          `<button type="button" class="qd-mini-btn" data-act="val" data-tip="${esc(QI18N.t('bc.copy_value'))}">${ICONS.copy}</button>`;
        row.appendChild(acts);

        let childrenBox = null;
        let childrenRendered = false;
        let expanded = expandedInit;

        function populateChildren(subForce){
          if(!childrenBox){
            childrenBox = document.createElement('div');
            childrenBox.className = 'qd-jn-children';
            nodeWrap.appendChild(childrenBox);
          }
          childrenBox.innerHTML = '';
          childrenRendered = true;
          const keys = isArr ? null : Object.keys(val);
          const total = isArr ? val.length : keys.length;
          let cursor = 0;

          function appendChunk(limit){
            const frag = document.createDocumentFragment();
            const end = Math.min(total, cursor + limit);
            for(let i = cursor; i < end; i++){
              const ck = isArr ? i : keys[i];
              const cv = isArr ? val[i] : val[ck];
              const cPath = formatJsonPath(path, ck, isArr);
              const childEl = createNodeEl(ck, cv, cPath, depth + 1, isArr, subForce);
              if(childEl) frag.appendChild(childEl);
            }
            cursor = end;
            const oldMore = childrenBox.querySelector(':scope > .qd-jn-more');
            if(oldMore) oldMore.remove();
            childrenBox.appendChild(frag);
            if(cursor < total){
              const more = document.createElement('button');
              more.type = 'button';
              more.className = 'qd-jn-more';
              more.textContent = QI18N.t('dv.show_more_left', { n: total - cursor });
              more.onclick = () => appendChunk(JTREE_PAGE_SIZE);
              childrenBox.appendChild(more);
            }
          }
          appendChunk(JTREE_PAGE_SIZE);
        }

        function setExpanded(want, subForce){
          if(!isObj || !entriesLen) return;
          expanded = want;
          toggle.classList.toggle('collapsed', !expanded);
          const anim = (subForce === undefined) && !!window.QMOTION;
          if(expanded){
            if(!childrenRendered || subForce !== undefined) populateChildren(subForce);
            if(childrenBox){
              if(anim) QMOTION.animateHeight(childrenBox, true, { itemCount: entriesLen, maxItems: 40 });
              else childrenBox.style.display = '';
            }
          } else if(childrenBox){
            if(anim) QMOTION.animateHeight(childrenBox, false, { itemCount: entriesLen, maxItems: 40 });
            else childrenBox.style.display = 'none';
          }
        }

        rowMeta.set(row, {
          key,
          val,
          path,
          isObj,
          isContainer: isObj && entriesLen > 0,
          decs,
          toggle: () => setExpanded(!expanded),
          onSub: (exp) => {
            renderBudget = exp ? JTREE_EXPAND_ALL_MAX : Infinity;
            budgetHit = false;
            setExpanded(exp, exp);
            renderBudget = Infinity;
            if(budgetHit && typeof toast === 'function'){
              toast(QI18N.t('dv.expand_capped', { max: JTREE_EXPAND_ALL_MAX }));
            }
          },
        });

        nodeWrap.appendChild(row);
        if(isObj && entriesLen && expanded){
          populateChildren(forceExpand);
        }
        return nodeWrap;
      }

      function syncTreeHits(scrollCur){
        const hits = curRx ? Array.from(scrollEl.querySelectorAll('mark.search-mark')) : [];
        if(hits.length){
          filterCur = QFINDBAR.setCurrentHit(hits, filterCur, scrollCur);
        } else {
          filterCur = 0;
        }
        if(findCtrl){
          findCtrl.updateStatus({
            q: filterQ,
            cur: filterCur,
            hits: hits.length,
            rowMatched: matchedNodes,
            rowTotal: totalEst,
            err: curRxErr
          });
        }
      }

      function renderTree(forceExpand, scrollCur){
        selectedRowEl = null;
        scrollEl.innerHTML = '';
        const built = QFINDBAR.buildRx(filterQ, filterCs, filterRe);
        curRx = built.rx;
        curRxErr = built.err;
        matchedNodes = 0;
        renderBudget = forceExpand === true ? JTREE_EXPAND_ALL_MAX : Infinity;
        budgetHit = false;
        const rootNode = createNodeEl(null, parsed, '$', 0, false, forceExpand);
        renderBudget = Infinity;
        if(!rootNode){
          scrollEl.innerHTML = `<div class="qd-empty">${esc(QI18N.t('dp.no_match_node'))}</div>`;
        } else {
          scrollEl.appendChild(rootNode);
          if(budgetHit && typeof toast === 'function'){
            toast(QI18N.t('dv.expand_capped', { max: JTREE_EXPAND_ALL_MAX }));
          }
        }
        syncTreeHits(!!scrollCur);
      }

      findCtrl = QFINDBAR.bindInline(host, {
        debounceMs: 120,
        onChange(st){
          filterQ = st.q;
          filterCs = st.cs;
          filterRe = st.re;
          filterCur = 0;
          renderTree(undefined, true);
        },
        onStep(delta){
          if(!curRx) return;
          const hits = scrollEl.querySelectorAll('mark.search-mark');
          if(!hits.length) return;
          filterCur = QFINDBAR.setCurrentHit(hits, filterCur + delta, true);
          if(findCtrl){
            findCtrl.updateStatus({
              q: filterQ, cur: filterCur, hits: hits.length,
              rowMatched: matchedNodes, rowTotal: totalEst, err: false
            });
          }
        }
      });

      host.querySelector('[data-jt-act="expand2"]').onclick = () => { maxAutoDepth = 2; renderTree(undefined, false); };
      host.querySelector('[data-jt-act="expandAll"]').onclick = () => { maxAutoDepth = 32; renderTree(true, false); };
      host.querySelector('[data-jt-act="collapseAll"]').onclick = () => { maxAutoDepth = 0; renderTree(false, false); };

      renderTree(undefined, false);
    }

    const JTREE_ASYNC_BYTES = 64 * 1024;
    if(rawStr.length > JTREE_DEFER_BYTES){
      const mb = (rawStr.length / (1024 * 1024)).toFixed(2);
      host.innerHTML =
        `<div class="qd-empty">` +
          `<div>${esc(QI18N.t('dv.big_json_tree', { mb: mb }))}</div>` +
          `<button type="button" class="btn sm primary" data-jt-build="1">${esc(QI18N.t('dv.build_json_tree'))}</button>` +
        `</div>`;
      const btn = host.querySelector('[data-jt-build="1"]');
      if(btn) btn.onclick = () => {
        const myGen = (host._jtGen || 0) + 1;
        host._jtGen = myGen;
        if(typeof _QD.mountAreaLoading === 'function'){
          _QD.mountAreaLoading(host, { kind: 'parse', sizeBytes: rawStr.length, immediate: true });
        }
        requestAnimationFrame(() => setTimeout(() => {
          if(host._jtGen !== myGen || !host.isConnected) return;
          buildAndRender();
        }, 0));
      };
      return;
    }

    if(rawStr.length > JTREE_ASYNC_BYTES && typeof requestAnimationFrame === 'function'){
      const myGen = (host._jtGen || 0) + 1;
      host._jtGen = myGen;
      if(typeof _QD.mountAreaLoading === 'function'){
        _QD.mountAreaLoading(host, { kind: 'parse', sizeBytes: rawStr.length });
      }
      requestAnimationFrame(() => setTimeout(() => {
        if(host._jtGen !== myGen || !host.isConnected) return;
        buildAndRender();
      }, 0));
      return;
    }

    buildAndRender();
  }

  // ==================== 7. 虚拟滚动交互式 Hex 查看器 ====================
  const HEX_ROW_H = 22;
  const HEX_BUFFER = 20;
  // 预建 256 字节大写十六进制与已转义 ASCII 查找表，避免虚拟滚动逐帧重复 toString/padStart/esc。
  const _HEX_BYTE_UP = Array.from({ length: 256 }, (_, b) => b.toString(16).toUpperCase().padStart(2, '0'));
  const _HEX_ASCII_ESC = Array.from({ length: 256 }, (_, b) => {
    if(b < 0x20 || b > 0x7e) return '.';
    if(b === 0x26) return '&amp;';
    if(b === 0x3c) return '&lt;';
    if(b === 0x3e) return '&gt;';
    if(b === 0x22) return '&quot;';
    return String.fromCharCode(b);
  });

  function base64ToBytes(b64){
    if(!b64) return new Uint8Array(0);
    if(typeof bytesFromBase64 === 'function') return bytesFromBase64(b64);
    try{
      const bin = atob(String(b64));
      const arr = new Uint8Array(bin.length);
      for(let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      return arr;
    }catch(_e){
      return new Uint8Array(0);
    }
  }

  function toByteArray(input){
    if(input instanceof Uint8Array) return input;
    const text = String(input || '');
    try{ return new TextEncoder().encode(text); }
    catch(_e){ return Uint8Array.from(Array.from(text).map(c => c.charCodeAt(0) & 0xff)); }
  }

  function mountHexViewer(host, input){
    const bytes = toByteArray(input);
    const total = bytes.length;
    if(!total){
      host.innerHTML = `<div class="qd-empty empty-hdr">${esc(QI18N.t('dv.no_bytes'))}</div>`;
      return;
    }

    const totalRows = Math.ceil(total / 16);
    let selStart = 0;
    let selEnd = 0;
    let hovIdx = -1;

    host.innerHTML =
      `<div class="qd-hex-wrap">` +
        `<div class="qd-hex-bar">` +
          `<span>${QI18N.t('dv.hex_summary_html', { bytes: total.toLocaleString(), compact: esc(fmtBytesCompact(total)), rows: totalRows.toLocaleString() })}</span>` +
          `<div class="qd-hex-goto"><span>${esc(QI18N.t('dv.goto_offset'))}</span>` +
            `<input type="text" data-hx-goto="1" placeholder="${esc(QI18N.t('dv.offset_ph'))}" spellcheck="false">` +
          `</div>` +
          `<button type="button" class="btn sm u-mla" data-hx-copy="sel">${esc(QI18N.t('dv.copy_sel_hex'))}</button>` +
          `<button type="button" class="btn sm" data-hx-copy="all">${esc(QI18N.t('dv.copy_all_hex'))}</button>` +
        `</div>` +
        `<div class="qd-hex-colhead"><span>${esc(QI18N.t('dv.offset'))}</span><span>00 01 02 03 04 05 06 07  08 09 0A 0B 0C 0D 0E 0F</span><span>ASCII</span></div>` +
        `<div class="qd-hex-scroll"><div class="qd-hex-spacer" style="height:${totalRows * HEX_ROW_H}px"><div class="qd-hex-window hex-view-inner"></div></div></div>` + // ssot-allow: 虚拟滚动动态占位高
        `<div class="qd-hex-inspector"></div>` +
      `</div>`;

    const scrollEl = host.querySelector('.qd-hex-scroll');
    const winEl = host.querySelector('.qd-hex-window');
    const insEl = host.querySelector('.qd-hex-inspector');
    const gotoInp = host.querySelector('[data-hx-goto]');

    function selRange(){
      return selStart <= selEnd ? [selStart, selEnd] : [selEnd, selStart];
    }

    function updateInspector(){
      const [a, b] = selRange();
      const len = b - a + 1;
      const b0 = bytes[a];
      const int8 = b0 > 127 ? b0 - 256 : b0;
      const bin = b0.toString(2).padStart(8, '0');
      const u16 = a + 1 < total ? ((bytes[a] << 8) | bytes[a + 1]) : null;
      const slice = bytes.subarray(a, Math.min(b + 1, a + 64));
      let utf8 = '';
      try{ utf8 = new TextDecoder('utf-8', { fatal: true }).decode(slice).replace(/[\r\n\t\x00-\x1f]/g, ' ').trim(); }catch(_e){}
      insEl.innerHTML =
        `<span class="qd-hex-ins-item">${QI18N.t('dv.offset_lbl_html', { hex: '0x' + a.toString(16).toUpperCase().padStart(8, '0'), dec: a })}</span>` +
        `<span class="qd-hex-ins-item">${QI18N.t('dv.sel_lbl_html', { len: len })}</span>` +
        `<span class="qd-hex-ins-item">Hex <b>0x${b0.toString(16).toUpperCase().padStart(2, '0')}</b></span>` +
        `<span class="qd-hex-ins-item">UInt8 <b>${b0}</b></span>` +
        `<span class="qd-hex-ins-item">Int8 <b>${int8}</b></span>` +
        `<span class="qd-hex-ins-item">Bin <b>${bin}</b></span>` +
        (u16 !== null ? `<span class="qd-hex-ins-item">UInt16(BE) <b>${u16}</b></span>` : '') +
        (utf8 ? `<span class="qd-hex-ins-item">UTF-8 <b>${esc(utf8.slice(0, 32))}</b></span>` : '');
    }

    function applyHoverDelta(prevIdx, nextIdx){
      if(prevIdx >= 0){
        winEl.querySelectorAll(`[data-bi="${prevIdx}"]`).forEach(el => el.classList.remove('hov'));
      }
      if(nextIdx >= 0){
        winEl.querySelectorAll(`[data-bi="${nextIdx}"]`).forEach(el => el.classList.add('hov'));
      }
    }

    function applyHighlightClasses(){
      const [a, b] = selRange();
      winEl.querySelectorAll('[data-bi]').forEach(el => {
        const idx = Number(el.getAttribute('data-bi'));
        el.classList.toggle('sel', idx >= a && idx <= b);
        el.classList.toggle('hov', idx === hovIdx);
      });
    }

    let lastStart = -1, lastEnd = -1;
    let findMatches = [];
    let findCur = -1;
    const HEX_FIND_CAP = 5000;

    function parseHexBytesQuery(q){
      const cleaned = String(q || '').replace(/0x|\\x/gi, '').replace(/[\s,:\-]/g, '');
      if(!cleaned || cleaned.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(cleaned)) return null;
      const out = new Uint8Array(cleaned.length / 2);
      for(let i = 0; i < out.length; i++) out[i] = parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
      return out;
    }

    function findPatternBytes(pat){
      const res = [];
      const plen = pat.length;
      if(!plen || plen > total) return { matches: res, capped: false };
      const first = pat[0];
      for(let i = 0; i <= total - plen; i++){
        if(bytes[i] !== first) continue;
        let ok = true;
        for(let j = 1; j < plen; j++){
          if(bytes[i + j] !== pat[j]){ ok = false; break; }
        }
        if(ok){
          res.push({ start: i, len: plen });
          i += plen - 1;
          if(res.length >= HEX_FIND_CAP) return { matches: res, capped: true };
        }
      }
      return { matches: res, capped: false };
    }

    function findTextBytes(q, cs, isRe){
      const built = QFINDBAR.buildRx(q, cs, isRe);
      if(built.err) return { matches: [], capped: false, err: 'regex' };
      if(!built.rx) return { matches: [], capped: false, err: '' };
      if(!isRe && cs){
        return Object.assign(findPatternBytes(toByteArray(q)), { err: '' });
      }
      if(total <= 2 * 1024 * 1024){
        const dec = new TextDecoder('utf-8', { fatal: false });
        const txt = dec.decode(bytes);
        const enc = new TextEncoder();
        const charToByte = new Int32Array(txt.length + 1);
        let bOff = 0;
        for(let ci = 0; ci < txt.length; ){
          const cp = txt.codePointAt(ci);
          const step = cp > 0xffff ? 2 : 1;
          const ch = txt.slice(ci, ci + step);
          const bLen = enc.encode(ch).length;
          charToByte[ci] = bOff;
          if(step === 2) charToByte[ci + 1] = bOff;
          bOff += bLen;
          ci += step;
        }
        charToByte[txt.length] = bOff;
        const rx = built.rx;
        rx.lastIndex = 0;
        const res = [];
        let m, capped = false;
        while((m = rx.exec(txt))){
          if(!m[0].length){ rx.lastIndex++; continue; }
          const bs = charToByte[m.index];
          const be = charToByte[m.index + m[0].length];
          if(be > bs && bs < total){
            res.push({ start: bs, len: Math.min(be, total) - bs });
            if(res.length >= HEX_FIND_CAP){ capped = true; break; }
          }
        }
        return { matches: res, capped, err: '' };
      }
      // 超大缓冲区（>2MB）按 Latin-1 1:1 映射避免构建巨型字符偏移表
      let latin = '';
      for(let i = 0; i < total; i += 32768){
        latin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(total, i + 32768)));
      }
      const rx = built.rx;
      rx.lastIndex = 0;
      const res = [];
      let m, capped = false;
      while((m = rx.exec(latin))){
        if(!m[0].length){ rx.lastIndex++; continue; }
        res.push({ start: m.index, len: m[0].length });
        if(res.length >= HEX_FIND_CAP){ capped = true; break; }
      }
      return { matches: res, capped, err: '' };
    }

    function hitStateAt(idx){
      if(!findMatches.length) return 0;
      let lo = 0, hi = findMatches.length - 1;
      while(lo <= hi){
        const mid = (lo + hi) >> 1;
        const mt = findMatches[mid];
        if(idx < mt.start) hi = mid - 1;
        else if(idx >= mt.start + mt.len) lo = mid + 1;
        else return mid === findCur ? 2 : 1;
      }
      return 0;
    }

    function scrollToMatch(mt){
      if(!mt) return;
      const row = Math.floor(mt.start / 16);
      const vh = scrollEl.clientHeight || 360;
      const top = row * HEX_ROW_H;
      if(top < scrollEl.scrollTop || top + HEX_ROW_H > scrollEl.scrollTop + vh){
        scrollEl.scrollTop = Math.max(0, top - Math.floor(vh / 3));
      }
      selStart = mt.start;
      selEnd = Math.min(total - 1, mt.start + mt.len - 1);
      renderWindow(true);
      updateInspector();
    }

    function renderWindow(force, initH){
      const st = initH != null ? 0 : scrollEl.scrollTop;
      const vh = initH != null ? initH : (scrollEl.clientHeight || 360);
      const startRow = Math.max(0, Math.floor(st / HEX_ROW_H) - HEX_BUFFER);
      const endRow = Math.min(totalRows, Math.ceil((st + vh) / HEX_ROW_H) + HEX_BUFFER);
      if(!force && startRow === lastStart && endRow === lastEnd) return;
      lastStart = startRow;
      lastEnd = endRow;

      const [a, b] = selRange();
      const rowParts = [];
      for(let r = startRow; r < endRow; r++){
        const off = r * 16;
        const end = Math.min(total, off + 16);
        let hexHtml = '';
        let ascHtml = '';
        for(let i = 0; i < 16; i++){
          const idx = off + i;
          if(idx < end){
            const v = bytes[idx];
            const inSel = idx >= a && idx <= b;
            const isHov = idx === hovIdx;
            const hs = hitStateAt(idx);
            const hCls = hs === 2 ? ' hit hit-cur' : (hs === 1 ? ' hit' : '');
            const cls = (i === 7 ? ' gap' : '') + (v === 0 ? ' zero' : '') + hCls + (inSel ? ' sel' : '') + (isHov ? ' hov' : '');
            hexHtml += `<span class="qd-hxb${cls}" data-bi="${idx}">${_HEX_BYTE_UP[v]}</span>`;
            const printable = v >= 0x20 && v <= 0x7e;
            const aCls = (printable ? '' : ' np') + hCls + (inSel ? ' sel' : '') + (isHov ? ' hov' : '');
            ascHtml += `<span class="qd-hxa${aCls}" data-bi="${idx}">${_HEX_ASCII_ESC[v]}</span>`;
          } else {
            hexHtml += `<span class="qd-hxb${i === 7 ? ' gap' : ''} u-vhide">00</span>`;
          }
        }
        rowParts.push(`<div class="qd-hxrow hxrow"><span class="qd-hxoff hxoff">${off.toString(16).toUpperCase().padStart(8, '0')}</span>` +
          `<span class="qd-hxbytes hxbytes">${hexHtml}</span><span class="qd-hxascii hxascii">${ascHtml}</span></div>`);
      }
      winEl.style.transform = `translateY(${startRow * HEX_ROW_H}px)`;
      winEl.innerHTML = rowParts.join('');
    }

    const wrapEl = host.querySelector('.qd-hex-wrap');
    if(wrapEl){
      wrapEl._qdHexFind = {
        search(q, opts){
          const o = opts || {};
          const rawQ = String(q == null ? '' : q);
          if(!rawQ){
            findMatches = []; findCur = -1; renderWindow(true);
            return { hits: 0, cur: 0, capped: false, err: '' };
          }
          let res;
          if(o.hexMode){
            const pat = parseHexBytesQuery(rawQ);
            if(!pat){
              findMatches = []; findCur = -1; renderWindow(true);
              return { hits: 0, cur: 0, capped: false, err: 'hex' };
            }
            res = Object.assign(findPatternBytes(pat), { err: '' });
          } else {
            res = findTextBytes(rawQ, !!o.cs, !!o.re);
          }
          if(res.err){
            findMatches = []; findCur = -1; renderWindow(true);
            return { hits: 0, cur: 0, capped: false, err: res.err };
          }
          findMatches = res.matches;
          findCur = findMatches.length ? 0 : -1;
          if(findCur >= 0) scrollToMatch(findMatches[findCur]);
          else renderWindow(true);
          return { hits: findMatches.length, cur: findCur >= 0 ? findCur : 0, capped: !!res.capped, err: '' };
        },
        step(delta){
          if(!findMatches.length) return { hits: 0, cur: 0 };
          findCur = (findCur + delta + findMatches.length) % findMatches.length;
          scrollToMatch(findMatches[findCur]);
          return { hits: findMatches.length, cur: findCur };
        },
        clear(){
          if(!findMatches.length && findCur === -1) return;
          findMatches = []; findCur = -1; renderWindow(true);
        }
      };
    }

    let raf = 0;
    scrollEl.addEventListener('scroll', () => {
      if(raf) return;
      raf = requestAnimationFrame(() => { raf = 0; renderWindow(false); });
    });
    if(typeof ResizeObserver === 'function'){
      let lastH = 460;
      const hexRO = new ResizeObserver(() => {
        if(!scrollEl.isConnected){ hexRO.disconnect(); return; }
        const nh = scrollEl.clientHeight;
        if(nh > 0 && nh !== lastH){ lastH = nh; renderWindow(false); }
      });
      hexRO.observe(scrollEl);
    }

    winEl.addEventListener('mouseover', (e) => {
      const cell = e.target.closest('[data-bi]');
      const idx = cell ? Number(cell.getAttribute('data-bi')) : -1;
      if(idx !== hovIdx){
        const prev = hovIdx;
        hovIdx = idx;
        applyHoverDelta(prev, hovIdx);
      }
    });
    winEl.addEventListener('mouseleave', () => {
      if(hovIdx !== -1){
        const prev = hovIdx;
        hovIdx = -1;
        applyHoverDelta(prev, -1);
      }
    });
    winEl.addEventListener('click', (e) => {
      const cell = e.target.closest('[data-bi]');
      if(!cell) return;
      const idx = Number(cell.getAttribute('data-bi'));
      if(e.shiftKey){ selEnd = idx; }
      else { selStart = idx; selEnd = idx; }
      applyHighlightClasses();
      updateInspector();
    });

    gotoInp.addEventListener('keydown', (e) => {
      if(e.key !== 'Enter') return;
      const raw = gotoInp.value.trim();
      const target = /^0x/i.test(raw) ? parseInt(raw, 16) : parseInt(raw, 10);
      if(!isFinite(target) || target < 0 || target >= total){
        if(typeof toast === 'function') toast(QI18N.t('dv.offset_oor', { max: '0x' + (total - 1).toString(16).toUpperCase() }));
        return;
      }
      selStart = target; selEnd = target;
      const row = Math.floor(target / 16);
      scrollEl.scrollTop = Math.max(0, row * HEX_ROW_H - 60);
      renderWindow(true);
      updateInspector();
    });

    host.querySelector('[data-hx-copy="sel"]').onclick = (e) => {
      const [a, b] = selRange();
      const out = [];
      for(let i = a; i <= b; i++) out.push(bytes[i].toString(16).toUpperCase().padStart(2, '0'));
      clickCopy(e.currentTarget, out.join(' '), QI18N.t('dv.copied_hex_bytes', { n: out.length }));
    };
    host.querySelector('[data-hx-copy="all"]').onclick = (e) => {
      const cap = Math.min(total, 256 * 1024);
      const out = [];
      for(let i = 0; i < cap; i++) out.push(bytes[i].toString(16).toUpperCase().padStart(2, '0'));
      clickCopy(e.currentTarget, out.join(' '), cap < total ? QI18N.t('dv.copied_hex_first', { size: fmtBytesCompact(cap) }) : QI18N.t('dv.copied_hex_all', { n: total }));
    };

    // 首次挂载按默认可视高渲染首屏，避免紧跟 host.innerHTML 后同步读 scrollEl.clientHeight 触发强制布局。
    renderWindow(true, 460);
    updateInspector();
  }

  Object.assign(_QD, {
    parseSetCookieMeta, renderStructuredTable, bindStructuredTable, resetStructuredFilters,
    mountJsonTree, base64ToBytes, toByteArray, mountHexViewer
  });
})();
