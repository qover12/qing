(function(){
  'use strict';
  const _QD = window._QDetail;
  const {
    VIEW_LABEL, $id, clickCopy, detectSmartDecodes, closeDecodePopover, closePopovers,
    closeIpPopover, openIpPopover, renderOverviewNew, bindOverviewEvents,
    parseSetCookieMeta, renderStructuredTable, bindStructuredTable,
    mountJsonTree, base64ToBytes, toByteArray, mountHexViewer,
    cleanupPreviewResources, detectPreviewKind, mountXmlTree,
    mountPreviewViewer, mountImageViewer
  } = _QD;
  // ==================== 9. 统一防抖查找引擎（请求/响应 100% 同构） ====================
  const FIND_DEBOUNCE_MS = 120;
  const FIND_MAX_MARKS = 2000;
  const _findTimers = { req: 0, resp: 0 };

  function findStateOf(side){
    if(side === 'req'){
      return {
        get open(){ return !!state.reqFindOpen; }, set open(v){ state.reqFindOpen = !!v; },
        get q(){ return state.reqFindQ || ''; }, set q(v){ state.reqFindQ = v; },
        get cs(){ return !!state.reqFindCs; }, set cs(v){ state.reqFindCs = !!v; },
        get re(){ return !!state.reqFindRe; }, set re(v){ state.reqFindRe = !!v; },
        get hexMode(){ return !!state.reqFindHex; }, set hexMode(v){ state.reqFindHex = !!v; },
        get cur(){ return state.reqFindCur || 0; }, set cur(v){ state.reqFindCur = v; },
        get virt(){ return state._vfindReq || null; }, set virt(v){ state._vfindReq = v; },
        barId: 'reqFindBar', inputId: 'reqFindInput', countId: 'reqFindCount',
        aaId: 'reqFindAa', reId: 'reqFindRe', hexBtnId: 'reqFindHex', prevId: 'reqFindPrev', nextId: 'reqFindNext', closeId: 'reqFindClose',
        bodyId: 'reqBody', btnId: 'reqFind',
      };
    }
    return {
      get open(){ return !!state.respFindOpen; }, set open(v){ state.respFindOpen = !!v; },
      get q(){ return state.respFindQ || ''; }, set q(v){ state.respFindQ = v; },
      get cs(){ return !!state.respFindCs; }, set cs(v){ state.respFindCs = !!v; },
      get re(){ return !!state.respFindRe; }, set re(v){ state.respFindRe = !!v; },
      get hexMode(){ return !!state.respFindHex; }, set hexMode(v){ state.respFindHex = !!v; },
      get cur(){ return state.respFindCur || 0; }, set cur(v){ state.respFindCur = v; },
      get virt(){ return state._vfindResp || null; }, set virt(v){ state._vfindResp = v; },
      barId: 'respFindBar', inputId: 'respVSearch', countId: 'respFindCount',
      aaId: 'respFindAa', reId: 'respFindRe', hexBtnId: 'respFindHex', prevId: 'respFindPrev', nextId: 'respFindNext', closeId: 'respFindClose',
      bodyId: 'respBody', btnId: 'respFind',
    };
  }

  function hexCtrlOf(root){
    if(!root || !root.querySelector) return null;
    const w = root.querySelector('.qd-hex-wrap');
    return (w && w._qdHexFind) ? w._qdHexFind : null;
  }

  function syncFindModeBtns(fs, isHex){
    const hexBtn = $id(fs.hexBtnId);
    const aaBtn = $id(fs.aaId);
    const reBtn = $id(fs.reId);
    if(hexBtn){
      hexBtn.hidden = !isHex;
      hexBtn.classList.toggle('on', !!fs.hexMode);
    }
    const hideTextOpts = !!(isHex && fs.hexMode);
    if(aaBtn) aaBtn.hidden = hideTextOpts;
    if(reBtn) reBtn.hidden = hideTextOpts;
  }

  function clearMarksIn(root){
    if(!root) return;
    const marks = root.querySelectorAll('mark.search-mark');
    if(!marks.length) return;
    const parents = new Set();
    for(let i = 0; i < marks.length; i++){
      const m = marks[i];
      const p = m.parentNode;
      if(p){
        p.replaceChild(document.createTextNode(m.textContent), m);
        parents.add(p);
      }
    }
    parents.forEach(p => p.normalize());
  }

  function buildSearchRx(q, cs, isRe){
    if(!q) return null;
    try{
      const pat = isRe ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(pat, cs ? 'g' : 'gi');
    }catch(_e){
      return null;
    }
  }

  function markTextMatches(root, rx){
    clearMarksIn(root);
    if(!root || !rx) return [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n){
        const p = n.parentElement;
        if(!p) return NodeFilter.FILTER_REJECT;
        if(p.closest('.rawln,.jln,.jfold,.rh-no,.det-note,.qd-row-acts,.qd-jn-acts,.qd-tbl-bar,.qd-jtree-bar,.qd-hex-bar,.qd-hex-inspector,.qal-head-tools,.qsc-acts,.qal-copy-btn,.qclog-ico,.qclog-jt-toggle,.qclog-jt-copy,.qclog-jt-more')) return NodeFilter.FILTER_REJECT;
        return n.nodeValue && n.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    const nodes = [];
    let cur;
    while((cur = walker.nextNode())) nodes.push(cur);

    let totalMarks = 0;
    for(let ni = 0; ni < nodes.length && totalMarks < FIND_MAX_MARKS; ni++){
      const node = nodes[ni];
      const s = node.nodeValue;
      rx.lastIndex = 0;
      let m, last = 0;
      let frag = null;
      while((m = rx.exec(s)) && totalMarks < FIND_MAX_MARKS){
        if(!m[0].length){ rx.lastIndex++; continue; }
        if(!frag) frag = document.createDocumentFragment();
        if(m.index > last) frag.appendChild(document.createTextNode(s.slice(last, m.index)));
        const mk = document.createElement('mark');
        mk.className = 'search-mark';
        mk.textContent = m[0];
        frag.appendChild(mk);
        last = m.index + m[0].length;
        totalMarks++;
      }
      if(frag){
        if(last < s.length) frag.appendChild(document.createTextNode(s.slice(last)));
        if(node.parentNode) node.parentNode.replaceChild(frag, node);
      }
    }
    return Array.from(root.querySelectorAll('mark.search-mark'));
  }

  function setFindBarStatus(fs, text, bad, hasHits, boxBad){
    const bar = $id(fs.barId);
    if(window.QFINDBAR && typeof QFINDBAR.setStatus === 'function' && bar){
      QFINDBAR.setStatus(bar, { text, bad: !!bad, hasHits: !!hasHits, boxBad: !!boxBad });
      return;
    }
    const cntEl = $id(fs.countId);
    if(cntEl){
      cntEl.textContent = text || '';
      cntEl.classList.toggle('err', !!bad);
      cntEl.classList.toggle('bad', !!bad);
    }
  }

  function applySideFind(side){
    const fs = findStateOf(side);
    const root = $id(fs.bodyId);
    if(!root) return;

    const q = fs.open ? fs.q : '';
    const hexCtrl = hexCtrlOf(root);
    syncFindModeBtns(fs, !!hexCtrl);
    if(hexCtrl){
      fs.virt = null;
      if(!q){
        hexCtrl.clear();
        setFindBarStatus(fs, '', false, false, false);
        return;
      }
      const res = hexCtrl.search(q, { hexMode: fs.hexMode, cs: fs.cs, re: fs.re });
      if(res.err){
        const msg = res.err === 'hex' ? QI18N.t('detail.find_hex_invalid') : QI18N.t('ex.regex_invalid');
        setFindBarStatus(fs, msg, true, false, true);
        return;
      }
      if(!res.hits){
        fs.cur = 0;
        setFindBarStatus(fs, QI18N.t('common.no_results'), true, false, false);
        return;
      }
      fs.cur = res.cur;
      setFindBarStatus(fs, `${res.cur + 1}/${res.hits}${res.capped ? '+' : ''}`, false, true, false);
      return;
    }

    if(typeof kvSetFindExpand === 'function') kvSetFindExpand(!!q, side);
    fs.virt = null;

    if(!q){
      clearMarksIn(root);
      setFindBarStatus(fs, '', false, false, false);
      return;
    }

    const rx = buildSearchRx(q, fs.cs, fs.re);
    if(!rx){
      clearMarksIn(root);
      setFindBarStatus(fs, QI18N.t('ex.regex_invalid'), true, false, true);
      return;
    }

    // 若当前在大正文虚拟化视图内，优先全文行数组检索
    if(typeof findVirtualMatches === 'function'){
      const vst = findVirtualMatches(root, q, fs.cs, fs.re);
      if(vst && vst.idxs && vst.idxs.length){
        vst.q = q;
        vst.cur = Math.min(fs.cur, vst.idxs.length - 1);
        fs.virt = vst;
        setFindBarStatus(fs, `${vst.cur + 1}/${vst.idxs.length}`, false, true, false);
        if(typeof jumpVirtualMatch === 'function') jumpVirtualMatch(vst, root);
        setTimeout(() => {
          const hits = markTextMatches(root, buildSearchRx(q, fs.cs, fs.re));
          if(hits[0]) hits[0].classList.add('cur');
        }, 50);
        return;
      }
    }

    const hits = markTextMatches(root, rx);
    if(!hits.length){
      fs.cur = 0;
      setFindBarStatus(fs, QI18N.t('common.no_results'), true, false, false);
      return;
    }
    if(fs.cur >= hits.length) fs.cur = 0;
    hits.forEach((h, i) => h.classList.toggle('cur', i === fs.cur));
    setFindBarStatus(fs, `${fs.cur + 1}/${hits.length}${hits.length >= FIND_MAX_MARKS ? '+' : ''}`, false, true, false);
    const target = hits[fs.cur];
    if(target && typeof target.scrollIntoView === 'function'){
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }

  function stepSideFind(side, delta){
    const fs = findStateOf(side);
    const root = $id(fs.bodyId);
    if(!root || !fs.open || !fs.q) return;

    const hexCtrl = hexCtrlOf(root);
    if(hexCtrl){
      const res = hexCtrl.step(delta);
      if(!res.hits) return;
      fs.cur = res.cur;
      setFindBarStatus(fs, `${res.cur + 1}/${res.hits}`, false, true, false);
      return;
    }

    if(fs.virt && fs.virt.idxs && fs.virt.idxs.length){
      const n = fs.virt.idxs.length;
      fs.virt.cur = ((fs.virt.cur || 0) + delta + n) % n;
      fs.cur = fs.virt.cur;
      setFindBarStatus(fs, `${fs.virt.cur + 1}/${n}`, false, true, false);
      if(typeof jumpVirtualMatch === 'function') jumpVirtualMatch(fs.virt, root);
      setTimeout(() => {
        const hits = markTextMatches(root, buildSearchRx(fs.q, fs.cs, fs.re));
        if(hits[0]) hits[0].classList.add('cur');
      }, 50);
      return;
    }

    const hits = root.querySelectorAll('mark.search-mark');
    if(!hits.length) return;
    fs.cur = (fs.cur + delta + hits.length) % hits.length;
    hits.forEach((h, i) => h.classList.toggle('cur', i === fs.cur));
    setFindBarStatus(fs, `${fs.cur + 1}/${hits.length}`, false, true, false);
    hits[fs.cur].scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function toggleSideFind(side, forceOpen){
    const fs = findStateOf(side);
    const next = typeof forceOpen === 'boolean' ? forceOpen : !fs.open;
    fs.open = next;
    const bar = $id(fs.barId);
    const btn = $id(fs.btnId);
    if(bar) bar.classList.toggle('show', next);
    if(btn) btn.classList.toggle('on', next);
    if(next){
      bindSideFindBar(side);
      const inp = $id(fs.inputId);
      if(inp){
        inp.value = fs.q;
        if(window.QFINDBAR && typeof QFINDBAR.focusSelect === 'function') QFINDBAR.focusSelect(inp);
        else { inp.focus(); try{ inp.select(); }catch(_e){} }
      }
      applySideFind(side);
    } else {
      clearTimeout(_findTimers[side]);
      const root = $id(fs.bodyId);
      const hexCtrl = hexCtrlOf(root);
      if(hexCtrl) hexCtrl.clear();
      clearMarksIn(root);
      fs.virt = null;
      setFindBarStatus(fs, '', false, false, false);
      if(typeof kvSetFindExpand === 'function') kvSetFindExpand(false, side);
    }
  }

  function bindSideFindBar(side){
    const fs = findStateOf(side);
    const inp = $id(fs.inputId);
    if(inp && !inp.dataset.qdBound){
      inp.dataset.qdBound = '1';
      inp.addEventListener('input', () => {
        fs.q = inp.value;
        fs.cur = 0;
        clearTimeout(_findTimers[side]);
        _findTimers[side] = setTimeout(() => applySideFind(side), FIND_DEBOUNCE_MS);
      });
      inp.addEventListener('keydown', (e) => {
        if(e.key === 'Enter'){ e.preventDefault(); stepSideFind(side, e.shiftKey ? -1 : 1); }
        else if(e.key === 'Escape'){ e.preventDefault(); e.stopPropagation(); toggleSideFind(side, false); }
      });
    }
    const wire = (id, fn) => {
      const el = $id(id);
      if(el && !el.dataset.qdBound){ el.dataset.qdBound = '1'; el.onclick = fn; }
    };
    wire(fs.aaId, () => {
      fs.cs = !fs.cs;
      $id(fs.aaId)?.classList.toggle('on', fs.cs);
      fs.cur = 0;
      applySideFind(side);
    });
    wire(fs.reId, () => {
      fs.re = !fs.re;
      $id(fs.reId)?.classList.toggle('on', fs.re);
      fs.cur = 0;
      applySideFind(side);
    });
    wire(fs.hexBtnId, () => {
      fs.hexMode = !fs.hexMode;
      fs.cur = 0;
      syncFindModeBtns(fs, !!hexCtrlOf($id(fs.bodyId)));
      applySideFind(side);
    });
    wire(fs.prevId, () => stepSideFind(side, -1));
    wire(fs.nextId, () => stepSideFind(side, 1));
    wire(fs.closeId, () => toggleSideFind(side, false));
    $id(fs.aaId)?.classList.toggle('on', fs.cs);
    $id(fs.reId)?.classList.toggle('on', fs.re);
    $id(fs.hexBtnId)?.classList.toggle('on', fs.hexMode);
  }

  // ==================== 9.5 统一区域加载态与失败重试（80ms 防闪延迟） ====================
  function _cancelAreaTimer(el){
    if(!el) return;
    if(el._qdAreaTimer){ clearTimeout(el._qdAreaTimer); el._qdAreaTimer = 0; }
    el._qdAreaGen = (el._qdAreaGen || 0) + 1;
  }
  function _formatAreaSize(bytes){
    const n = Number(bytes) || 0;
    if(n <= 0) return '';
    if(typeof fmtSize === 'function') return fmtSize(n);
    if(n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(2) + ' MB';
    if(n >= 1024) return (n / 1024).toFixed(1) + ' KB';
    return n + ' B';
  }
  function _areaLoadingText(opts){
    if(opts.text) return opts.text;
    const sz = _formatAreaSize(opts.sizeBytes);
    if(opts.kind === 'parse'){
      return sz ? QI18N.t('dr.parsing_area_size', { size: sz }) : QI18N.t('dr.parsing_area');
    }
    if(opts.side === 'req'){
      return sz ? QI18N.t('dr.loading_req_body_size', { size: sz }) : QI18N.t('df.loading_req_body');
    }
    if(opts.side === 'resp'){
      return sz ? QI18N.t('dr.loading_resp_body_size', { size: sz }) : QI18N.t('dr.loading_resp_body');
    }
    return QI18N.t('dr.loading_area');
  }
  function mountAreaLoading(el, opts){
    if(!el) return { gen: 0, cancel(){} };
    opts = opts || {};
    _cancelAreaTimer(el);
    const myGen = el._qdAreaGen;
    const msg = _areaLoadingText(opts);
    const paint = () => {
      if(!el.isConnected || el._qdAreaGen !== myGen) return;
      el._qdAreaTimer = 0;
      el.innerHTML = `<div class="qd-area-state" aria-busy="true"><div class="qd-area-loading"><span class="qd-area-spinner" aria-hidden="true"></span><span>${esc(msg)}</span></div></div>`;
    };
    el.innerHTML = '';
    if(opts.immediate){
      paint();
    } else {
      el._qdAreaTimer = setTimeout(paint, 80);
    }
    return {
      gen: myGen,
      cancel(){
        if(el._qdAreaGen === myGen) _cancelAreaTimer(el);
      }
    };
  }
  function mountAreaError(el, msg, onRetry){
    if(!el) return;
    _cancelAreaTimer(el);
    const btnHtml = (typeof onRetry === 'function')
      ? `<div class="qd-area-acts"><button type="button" class="btn sm" data-qd-retry="1">${esc(QI18N.t('dr.retry_load'))}</button></div>`
      : '';
    el.innerHTML = `<div class="qd-area-state is-err"><div class="qd-area-err-msg">${esc(msg || QI18N.t('fa.unknown_error'))}</div>${btnHtml}</div>`;
    if(typeof onRetry === 'function'){
      const btn = el.querySelector('[data-qd-retry="1"]');
      if(btn) btn.onclick = () => onRetry();
    }
  }
  _QD.mountAreaLoading = mountAreaLoading;
  _QD.mountAreaError = mountAreaError;

  // ==================== 10. 统一双侧子视图规划与单侧独立渲染引擎 ====================
  function sideBodyPlan(side, f){
    if(side === 'req'){
      const reqLite = typeof isReqBodyLite === 'function' && isReqBodyLite(f);
      const reqSniff = String((f && f.reqBodySniff) || '').toLowerCase();
      const cacheKey = ((f.reqBody || '').length) + ':' + ((f._reqBytes && f._reqBytes.length) || 0) + ':' + ((f.reqBodyBase64 || '').length) + ':' + ((f.reqBodyRaw || '').length) + ':' + (reqLite ? 1 : 0) + ':' + reqSniff + ':' + (f._mpPartsReq ? 1 : 0);
      if(f._qdPlanReq && f._qdPlanReqKey === cacheKey) return f._qdPlanReq;
      const saveReq = (plan) => { f._qdPlanReqKey = cacheKey; f._qdPlanReq = plan; return plan; };
      const ct = f.reqContentType || (typeof headerVal === 'function' ? (headerVal(f.reqHeaders, 'content-type') || '') : '');
      const cs = typeof kvCharset === 'function' ? kvCharset(ct) : '';
      const body = f.reqBody || '';
      const pvKind = detectPreviewKind('req', f);
      if(pvKind === 'svg' || reqSniff === 'svg') return saveReq({ views: ['text', 'hex', 'preview'], spec: null });
      if(reqSniff === 'image' || (typeof hasReqImage === 'function' && hasReqImage(f))) return saveReq({ views: ['image', 'hex'], spec: null });
      if(/multipart\/form-data/i.test(ct)){
        if(reqLite) return saveReq({ views: ['multiparts', 'text', 'hex'], spec: null });
        const rawSz = Math.max(body.length, (f._reqBytes && f._reqBytes.byteLength) || 0, Number(f.reqBodySize) || 0);
        if(!f._mpPartsReq && rawSz > 64 * 1024){
          return saveReq({ views: ['multiparts', 'text', 'hex'], spec: null, asyncMultipart: true });
        }
        const parts = typeof multipartParts === 'function' ? multipartParts(f) : [];
        if(parts.length) return saveReq({ views: ['multiparts', 'text', 'hex'], spec: { kind: 'multipart', title: QI18N.t('df.form_fields'), rows: multipartRowsFrom(parts) } });
      }
      if(reqLite && (/x-www-form-urlencoded/i.test(ct) || reqSniff === 'form')){
        return saveReq({ views: ['urlencode', 'text', 'hex'], spec: null });
      }
      const pairs = (/x-www-form-urlencoded/i.test(ct) && typeof parseFormCharset === 'function') ? parseFormCharset(body, cs) : [];
      if(pairs.length) return saveReq({ views: ['urlencode', 'text', 'hex'], spec: { kind: 'form', title: QI18N.t('df.form_params'), rows: kvPairsRows(pairs) } });
      if((!ct || /^text\/plain/i.test(ct)) && typeof looksLikeForm === 'function' && looksLikeForm(body)){
        return saveReq({ views: ['urlencode', 'text', 'hex'], spec: { kind: 'form', title: QI18N.t('df.form_guessed'), guessed: true, rows: kvPairsRows(parseFormCharset(body, cs)) } });
      }
      const needReqBytes = typeof bodyCodecNeedsBytes === 'function' ? bodyCodecNeedsBytes(ct) : true;
      if(typeof bodyCodecOf === 'function' && bodyCodecOf(ct, body, (needReqBytes && typeof decBodyBytes === 'function') ? decBodyBytes(f._reqBytes || f.reqBodyRaw || f.reqBodyBase64, body) : null, f, 'req')){
        return saveReq({ views: ['decoded', 'text', 'hex'], spec: null });
      }
      if(reqSniff === 'json' || (typeof isJsonText === 'function' && isJsonText(ct, body))){
        return saveReq({ views: ['json', 'tree', 'text', 'hex'], spec: null });
      }
      if(pvKind === 'pdf' || pvKind === 'audio' || pvKind === 'video' || pvKind === 'font'){
        return saveReq({ views: ['hex', 'preview'], spec: null });
      }
      if(pvKind === 'html' || pvKind === 'markdown' || pvKind === 'xml' || reqSniff === 'html' || reqSniff === 'xml'){
        return saveReq({ views: ['text', 'hex', 'preview'], spec: null });
      }
      if(reqSniff === 'binary' || (typeof isBinaryReqBody === 'function' && isBinaryReqBody(f)) || (!body && (f.reqBodyBase64 || f.reqBodyRaw || f.reqBodyFile))) return saveReq({ views: ['hex', 'text'], spec: null });
      return saveReq({ views: ['text', 'hex'], spec: null });
    }

    // resp
    const respLite = typeof isRespBodyLite === 'function' && isRespBodyLite(f);
    const respSniff = String((f && f.respBodySniff) || '').toLowerCase();
    const cacheKey = ((f.respBody || '').length) + ':' + ((f._respBytes && f._respBytes.length) || 0) + ':' + ((f.respBodyBase64 || '').length) + ':' + (respLite ? 1 : 0) + ':' + respSniff + ':' + (f._mpPartsResp ? 1 : 0);
    if(f._qdPlanResp && f._qdPlanRespKey === cacheKey) return f._qdPlanResp;
    const saveResp = (plan) => { f._qdPlanRespKey = cacheKey; f._qdPlanResp = plan; return plan; };
    const ct = f.respContentType || (typeof headerVal === 'function' ? headerVal(f.respHeaders, 'content-type') : '') || '';
    const cs = typeof kvCharset === 'function' ? kvCharset(ct) : '';
    const body = f.respBody || '';
    const pvKind = detectPreviewKind('resp', f);
    // 先判图片（SVG 除外）—— 避免图片响应白跑 decBodyBytes 全量解码
    if(pvKind !== 'svg' && respSniff !== 'svg' && (respSniff === 'image' || (typeof hasRespImage === 'function' && hasRespImage(f)))){
      return saveResp({ views: ['image', 'hex'], spec: null });
    }
    const needRespBytes = typeof bodyCodecNeedsBytes === 'function' ? bodyCodecNeedsBytes(ct) : true;
    const hasCodec = typeof bodyCodecOf === 'function' && bodyCodecOf(ct, body, (needRespBytes && typeof decBodyBytes === 'function') ? decBodyBytes(f._respBytes || f.respBodyBase64, body) : null, f, 'resp');
    if(pvKind === 'svg' || respSniff === 'svg'){
      const vs = ['raw', 'hex', 'preview'];
      return saveResp({ views: hasCodec ? ['decoded'].concat(vs) : vs, spec: null });
    }
    if(/multipart\/form-data/i.test(ct)){
      if(respLite) return saveResp({ views: ['multiparts', 'raw', 'hex'], spec: null });
      const rawSz = Math.max(body.length, (f._respBytes && f._respBytes.byteLength) || 0, Number(f.respBodySize) || 0);
      if(!f._mpPartsResp && rawSz > 64 * 1024){
        return saveResp({ views: ['multiparts', 'raw', 'hex'], spec: null, asyncMultipart: true });
      }
      const parts = f._mpPartsResp || (typeof multipartPartsOf === 'function' ? multipartPartsOf(f.respHeaders, body, f._respBytes || f.respBodyBase64) : []);
      if(parts.length) return saveResp({ views: ['multiparts', 'raw', 'hex'], spec: { kind: 'multipart', title: QI18N.t('df.form_fields'), rows: multipartRowsFrom(parts) } });
    }
    if(respLite && (/x-www-form-urlencoded/i.test(ct) || respSniff === 'form')){
      return saveResp({ views: ['urlencode', 'raw', 'hex'], spec: null });
    }
    const pairs = (/x-www-form-urlencoded/i.test(ct) && typeof parseFormCharset === 'function') ? parseFormCharset(body, cs) : [];
    if(pairs.length) return saveResp({ views: ['urlencode', 'raw', 'hex'], spec: { kind: 'form', title: QI18N.t('df.form_params'), rows: kvPairsRows(pairs) } });
    if((!ct || /^text\/plain/i.test(ct)) && typeof looksLikeForm === 'function' && looksLikeForm(body)){
      return saveResp({ views: ['urlencode', 'raw', 'hex'], spec: { kind: 'form', title: QI18N.t('df.form_guessed'), guessed: true, rows: kvPairsRows(parseFormCharset(body, cs)) } });
    }
    const isJsonBody = respSniff === 'json' || /json/i.test(ct) || (typeof bodySniffHead === 'function' && /^[[{]/.test(bodySniffHead(body)));
    let views;
    if(isJsonBody) views = ['json', 'tree', 'raw', 'hex'];
    else if(pvKind === 'pdf' || pvKind === 'audio' || pvKind === 'video' || pvKind === 'font') views = ['hex', 'preview'];
    else if(pvKind === 'html' || pvKind === 'markdown' || pvKind === 'xml' || respSniff === 'html' || respSniff === 'xml') views = ['raw', 'hex', 'preview'];
    else if(respSniff === 'binary' || (!body && (f.respBodyBase64 || f._respBytes || f.respBodyFile || f.respBodyOmitted === 'binary_type'))) views = ['hex', 'raw'];
    else views = ['raw', 'hex'];
    if(hasCodec){
      views = ['decoded'].concat(views);
    }
    return saveResp({ views, spec: null });
  }

  function currentViewsOf(side, f){
    const tab = side === 'req' ? state.reqTab : state.respTab;
    if(tab === 'raw') return ['text', 'hex'];
    if(tab === 'body') return sideBodyPlan(side, f).views;
    return [];
  }

  // 按页签与内容类别独立记录子视图偏好，避免切到不同内容类型的会话时互相污染。
  const _lastSyncedView = { reqBody: null, reqRaw: null, respBody: null, respRaw: null };
  // 临时覆盖（如图片加载失败点 Hex 查看）：仅对当前会话生效，不写入 SubViewPrefs。
  const _tempView = { reqBody: null, reqRaw: null, respBody: null, respRaw: null };
  // 一次性标记「这次子视图重绘来自用户点击」：syncToolbar 消费后立刻清零，
  // 这样数据刷新/程序化切换只瞬时落位，不会跟着播滑动。
  let _subViewAnimSide = '';

  function flowViewKeyOf(f){
    return f ? flowRefKey(f.id, flowSource(f)) : '';
  }

  function setTempViewOnce(side, tab, f, view){
    const slot = side + (tab === 'raw' ? 'Raw' : 'Body');
    _tempView[slot] = (f && view) ? { flowKey: flowViewKeyOf(f), view } : null;
  }

  function viewCategoryOf(side, tab, views){
    if(tab === 'raw') return 'raw';
    if(!views || !views.length) return 'text';
    if(views.includes('decoded')) return 'decoded';
    if(views.includes('image')) return 'image';
    if(views.includes('multiparts')) return 'formMultipart';
    if(views.includes('urlencode')) return 'formUrlencode';
    if(views.includes('json') || views.includes('tree')) return 'json';
    if(views.includes('preview')){
      return (views.includes('raw') || views.includes('text')) ? 'previewText' : 'previewMedia';
    }
    if(views[0] === 'hex') return 'binary';
    return 'text';
  }

  function getSubViewPref(side, cat){
    const map = side === 'req' ? state.reqSubViewPrefs : state.respSubViewPrefs;
    return (map && map[cat]) || '';
  }

  function setSubViewPref(side, cat, view){
    if(side === 'req'){
      if(!state.reqSubViewPrefs) state.reqSubViewPrefs = {};
      state.reqSubViewPrefs[cat] = view;
    } else {
      if(!state.respSubViewPrefs) state.respSubViewPrefs = {};
      state.respSubViewPrefs[cat] = view;
    }
  }

  function currentViewKeyOf(side, f){
    const views = currentViewsOf(side, f);
    if(!views.length) return '';
    const tab = side === 'req' ? state.reqTab : state.respTab;
    const cat = viewCategoryOf(side, tab, views);
    const slot = side + (tab === 'raw' ? 'Raw' : 'Body');
    const stateProp = side === 'req'
      ? (tab === 'raw' ? 'reqRawView' : 'reqBodyView')
      : (tab === 'raw' ? 'respRawView' : 'respView');
    const rawVal = state[stateProp];

    // 兼容外部调用方直接改写 state.respView / state.reqBodyView 等字段切子视图
    if(rawVal && rawVal !== _lastSyncedView[slot] && views.includes(rawVal)){
      _tempView[slot] = null;
      setSubViewPref(side, cat, rawVal);
      _lastSyncedView[slot] = rawVal;
      return rawVal;
    }

    const tmp = _tempView[slot];
    if(tmp){
      if(tmp.flowKey === flowViewKeyOf(f) && views.includes(tmp.view)){
        state[stateProp] = tmp.view;
        _lastSyncedView[slot] = tmp.view;
        return tmp.view;
      }
      _tempView[slot] = null;
    }

    const pref = getSubViewPref(side, cat);
    const resolved = (pref && views.includes(pref)) ? pref : views[0];
    state[stateProp] = resolved;
    _lastSyncedView[slot] = resolved;
    return resolved;
  }

  function syncToolbar(side, f){
    const barId = side === 'req' ? 'reqToolbar' : 'respToolbar';
    const subId = side === 'req' ? 'reqSubTabs' : 'respSubTabs';
    const findBtnId = side === 'req' ? 'reqFind' : 'respFind';
    const wrapBtnId = side === 'req' ? 'reqWrapBtn' : 'respWrapBtn';
    const copyBtnId = side === 'req' ? 'reqCopy' : 'respCopy';
    const downBtnId = side === 'req' ? 'reqDown' : 'respDown';

    const toolbar = $id(barId);
    const subTabs = $id(subId);
    // 响应侧的子视图容器是 display:contents，滑块只能挂在带背景的那条工具行上。
    const host = side === 'req' ? subTabs : toolbar;
    const viewSel = side === 'req' ? '.det-tab.active' : '.viewtab.active';
    const indAttr = side === 'req' ? 'data-rv' : 'data-view';
    const tab = side === 'req' ? state.reqTab : state.respTab;
    const views = currentViewsOf(side, f);
    const curView = currentViewKeyOf(side, f);

    if(typeof syncLabelBadges === 'function') syncLabelBadges(side, f);

    const hasStatus = (tab === 'body') && typeof detHasBodyStatus === 'function' && detHasBodyStatus(side);
    const showBar = views.length > 0 || hasStatus;
    const wasShown = !toolbar || !toolbar.hidden;
    if(toolbar) toolbar.hidden = !showBar;
    if(typeof syncDetStatusChipVis === 'function') syncDetStatusChipVis(side);
    if(!showBar){
      if(tab === 'console'){
        bindSideFindBar(side);
      } else {
        toggleSideFind(side, false);
      }
      // 整行退场时子视图页签也是隐藏态：经 rAF 同步一次让滑块淡出，避免写后立刻读布局。
      const _syncInd0 = typeof scheduleTabIndicator === 'function' ? scheduleTabIndicator : syncTabIndicator;
      if(typeof _syncInd0 === 'function') _syncInd0(host, { variant: 'pill', activeSel: viewSel, keyAttr: indAttr, animate: false });
      return;
    }

    // 渲染子视图胶囊（视图列表与选中态未变化、工具栏原本可见且无滑动动画时跳过 innerHTML 重建与回流测量）
    if(subTabs){
      const cls = side === 'req' ? 'qd-subtab det-tab' : 'qd-subtab viewtab';
      const attr = side === 'req' ? 'data-rv' : 'data-view';
      const wantAnim = _subViewAnimSide === side;
      if(_subViewAnimSide) _subViewAnimSide = '';
      const viewsKey = views.join('|');
      const sameSubTabs = wasShown && !wantAnim && subTabs._qdViewsKey === viewsKey && subTabs._qdCurView === curView
        && subTabs.childElementCount === views.length;
      if(!sameSubTabs){
        // 重绘前仅在确实需要滑动时量旧激活项，避免非交互刷新触发强制同步布局。
        const prevEl = (wantAnim && host) ? host.querySelector(viewSel) : null;
        const prevKey = prevEl ? prevEl.getAttribute(indAttr) : null;
        const prevRect = prevEl ? { x: prevEl.offsetLeft, y: prevEl.offsetTop, w: prevEl.offsetWidth, h: prevEl.offsetHeight } : null;
        subTabs.innerHTML = views.map(v =>
          `<span class="${cls}${curView === v ? ' active' : ''}" ${attr}="${v}" role="tab" aria-selected="${curView === v ? 'true' : 'false'}" tabindex="${curView === v ? '0' : '-1'}">${esc(VIEW_LABEL[v] || v)}</span>`
        ).join('');
        subTabs._qdViewsKey = viewsKey;
        subTabs._qdCurView = curView;
        subTabs.querySelectorAll('.qd-subtab').forEach(el => {
          el.onclick = () => {
            const curF = state._detailCache;
            if(!curF) return;
            const curTab = side === 'req' ? state.reqTab : state.respTab;
            const curViews = currentViewsOf(side, curF);
            const nextV = el.getAttribute(attr);
            const cat = viewCategoryOf(side, curTab, curViews);
            const slot = side + (curTab === 'raw' ? 'Raw' : 'Body');
            _tempView[slot] = null;
            setSubViewPref(side, cat, nextV);
            if(side === 'req'){
              if(curTab === 'body') state.reqBodyView = nextV;
              else state.reqRawView = nextV;
            } else {
              if(curTab === 'raw') state.respRawView = nextV;
              else state.respView = nextV;
            }
            _lastSyncedView[slot] = nextV;
            state.lastDetailPane = side;
            _subViewAnimSide = side;
            scheduleRenderSide(side, curF, nextV === 'hex' || nextV === 'tree' || nextV === 'multiparts' || sideMayBeHeavy(side, curF));
          };
        });
        const _syncInd1 = (!wantAnim && typeof scheduleTabIndicator === 'function') ? scheduleTabIndicator : syncTabIndicator;
        if(typeof _syncInd1 === 'function') _syncInd1(host, { variant: 'pill', activeSel: viewSel, keyAttr: indAttr, prevKey: prevKey, prevRect: prevRect, animate: wantAnim });
      }
    }

    // 工具按钮按当前子视图智能显隐
    const isCode = curView === 'json' || curView === 'text' || curView === 'raw' || curView === 'decoded';
    const isHex = curView === 'hex';
    const canFind = isCode || isHex;
    const isImg = curView === 'image';
    const findBtn = $id(findBtnId);
    const wrapBtn = $id(wrapBtnId);
    const copyBtn = $id(copyBtnId);
    const downBtn = $id(downBtnId);
    const fs = findStateOf(side);

    if(findBtn){
      findBtn.style.display = canFind ? '' : 'none';
      findBtn.classList.toggle('on', fs.open && canFind);
      findBtn.onclick = () => toggleSideFind(side);
    }
    syncFindModeBtns(fs, isHex);
    if(!canFind && fs.open) toggleSideFind(side, false);

    const wrapKey = side === 'req' ? 'reqWrapDet' : 'respWrapDet';
    const isWrapped = typeof isSideWrapped === 'function' ? isSideWrapped(side) : !!state.wrapDet;
    if(wrapBtn){
      wrapBtn.style.display = isCode ? '' : 'none';
      wrapBtn.classList.toggle('on', isWrapped);
      wrapBtn.setAttribute('aria-pressed', isWrapped ? 'true' : 'false');
      wrapBtn.onclick = () => {
        const next = !isWrapped;
        state[wrapKey] = next;
        state.wrapDet = next;
        if(typeof saveDetailWrap === 'function') saveDetailWrap();
        renderSide(side, f);
      };
    }
    if(copyBtn){
      copyBtn.style.display = views.length ? '' : 'none';
      copyBtn.onclick = () => {
        if(isImg){
          if(side === 'req' && typeof copyReqImage === 'function'){ copyReqImage(f); copyBtn.blur(); return; }
          if(side === 'resp' && typeof copyRespImage === 'function'){ copyRespImage(f); copyBtn.blur(); return; }
        }
        if(typeof copyCurrentWithFullBody === 'function'){
          copyCurrentWithFullBody(f, side).then(t => clickCopy(copyBtn, t, QI18N.t('common.copied')));
        }
      };
    }
    if(downBtn){
      downBtn.style.display = (views.length && (tab === 'raw' || tab === 'body')) ? '' : 'none';
      downBtn.onclick = () => {
        if(isImg){
          if(side === 'req' && typeof reqImgSave === 'function'){ reqImgSave(f); return; }
          if(side === 'resp' && typeof imgSave === 'function'){ imgSave(f); return; }
        }
        if(typeof copyCurrentWithFullBody === 'function' && typeof downloadText === 'function'){
          copyCurrentWithFullBody(f, side).then(t => downloadText(t, f));
        }
      };
    }

    const imgActs = $id(side === 'req' ? 'reqImgActs' : 'respImgActs');
    if(imgActs){
      if(!isImg){ imgActs.innerHTML = ''; imgActs.style.display = 'none'; }
      else {
        if(!imgActs.innerHTML && typeof IMG_ACTS_HTML !== 'undefined') imgActs.innerHTML = IMG_ACTS_HTML;
        imgActs.style.display = 'inline-flex';
      }
    }

    bindSideFindBar(side);
  }

  // ==================== 11. 单侧渲染器（彻底告别双侧连坐重绘） ====================
  function getRawBytesForHex(side, f, isFullRaw){
    if(side === 'req'){
      if(isFullRaw && typeof buildReqRawText === 'function'){
        return toByteArray(buildReqRawText(f));
      }
      if(typeof reqBodyBytes === 'function'){
        const b = reqBodyBytes(f);
        if(b && b.length) return b;
      }
      return toByteArray(f.reqBody || '');
    }
    if(isFullRaw && typeof buildRespRawText === 'function'){
      return toByteArray(buildRespRawText(f));
    }
    if(f._respBytes instanceof Uint8Array){
      return f._respBytes;
    }
    if(f.respBodyBase64 && typeof bytesFromBase64 === 'function'){
      return bytesFromBase64(f.respBodyBase64);
    }
    return toByteArray(f.respBody || '');
  }

  function renderSide(side, f){
    if(!f) return;
    cleanupPreviewResources(side);
    let bodyEl = $id(side === 'req' ? 'reqBody' : 'respBody');
    if(!bodyEl) return;
    // 每次重入立即作废上一轮延迟加载计时器，防止内容画出后被过期「加载中」覆盖。
    _cancelAreaTimer(bodyEl);
    // 仅关闭锚点位于当前重绘侧（或已脱离文档）的浮窗，避免响应侧分帧渲染/异步补全误关请求侧已打开的 IP 预览等浮窗。
    closePopovers(bodyEl);
    if(window.QKVOverlay){
      const kvAnchor = typeof window.QKVOverlay.anchor === 'function' ? window.QKVOverlay.anchor() : null;
      if(!kvAnchor || !kvAnchor.isConnected || bodyEl.contains(kvAnchor)){
        window.QKVOverlay.close(true);
      }
    }
    const tab = side === 'req' ? state.reqTab : state.respTab;
    const wrapCls = (typeof isSideWrapped === 'function' ? isSideWrapped(side) : !!state.wrapDet) ? ' wrap' : '';

    if(side === 'resp'){
      if(typeof renderRespOverlay === 'function') renderRespOverlay(f);
      if(tab !== 'sse' && typeof stopSsePoll === 'function') stopSsePoll();
      if(tab !== 'tcp' && typeof stopTcpPoll === 'function') stopTcpPoll();
      if(typeof wsPanel !== 'undefined' && wsPanel){
        if(wsPanel.id !== f.id || wsPanel.source !== (typeof flowSource === 'function' ? flowSource(f) : '')){
          if(typeof wsStopPolling === 'function') wsStopPolling();
          if(typeof wsCloseHoldPop === 'function') wsCloseHoldPop();
          if(typeof wsCloseRowMenu === 'function') wsCloseRowMenu();
          wsPanel = null;
        } else if(tab !== 'ws'){
          if(typeof wsStopPolling === 'function') wsStopPolling();
          if(typeof wsCloseHoldPop === 'function') wsCloseHoldPop();
          if(typeof wsCloseRowMenu === 'function') wsCloseRowMenu();
        }
      }
    }

    syncToolbar(side, f);
    const curView = currentViewKeyOf(side, f);

    // ---------- 11.1 请求侧 ----------
    if(side === 'req'){
      if(tab === 'overview'){
        bodyEl.innerHTML = renderOverviewNew(f);
        bindOverviewEvents(bodyEl, f);
        return;
      }
      if(tab === 'headers'){
        const hs = (f.reqHeaders || []).map(h => [h[0], h[1]]);
        if(f._metaLoading && !hs.length){
          mountAreaLoading(bodyEl, { text: QI18N.t('dr.loading_meta') });
          return;
        }
        const cfg = { key: 'reqHeaders', title: QI18N.t('dr.req_hdr_list'), emptyText: QI18N.t('dr.no_req_hdr'), pairs: hs, allowTextMode: true, side: 'req' };
        const res = renderStructuredTable(cfg);
        bodyEl.innerHTML = res.html;
        bindStructuredTable(bodyEl, cfg, res.filtered, () => renderSide('req', f));
        return;
      }
      if(tab === 'query'){
        const url = typeof flowURL === 'function' ? flowURL(f) : (f.url || '');
        const qi = url.indexOf('?');
        const qs = qi >= 0 ? url.slice(qi + 1).split('#')[0] : '';
        const pairs = (qs && typeof parseForm === 'function') ? parseForm(qs) : [];
        const cfg = { key: 'reqQuery', title: QI18N.t('dbt.query_params'), emptyText: QI18N.t('dbt.no_query_params'), pairs, allowTextMode: false, side: 'req' };
        const res = renderStructuredTable(cfg);
        bodyEl.innerHTML = res.html;
        bindStructuredTable(bodyEl, cfg, res.filtered, () => renderSide('req', f));
        return;
      }
      if(tab === 'cookies'){
        const pairs = typeof parseCookies === 'function' ? parseCookies(f) : [];
        if(f._metaLoading && !pairs.length){
          mountAreaLoading(bodyEl, { text: QI18N.t('dr.loading_meta') });
          return;
        }
        const cfg = { key: 'reqCookies', title: QI18N.t('dr.req_cookies'), emptyText: QI18N.t('dr.no_cookie'), pairs, allowTextMode: false, side: 'req' };
        const res = renderStructuredTable(cfg);
        bodyEl.innerHTML = res.html;
        bindStructuredTable(bodyEl, cfg, res.filtered, () => renderSide('req', f));
        return;
      }
      if(tab === 'trailers'){
        const ts = (f.reqTrailers || []).map(h => [h[0], h[1]]);
        const cfg = { key: 'reqTrailers', title: QI18N.t('dr.req_trailers'), emptyText: QI18N.t('dr.no_req_trailers'), pairs: ts, allowTextMode: false, side: 'req' };
        const res = renderStructuredTable(cfg);
        bodyEl.innerHTML = res.html;
        bindStructuredTable(bodyEl, cfg, res.filtered, () => renderSide('req', f));
        return;
      }
      if(tab === 'console'){
        bodyEl.innerHTML = typeof renderConsoleTab === 'function' ? renderConsoleTab(f, 'req') : '<div class="qd-empty">' + esc(QI18N.t('dr.no_console_yet')) + '</div>';
        { const fs = findStateOf('req'); if(fs.open && fs.q) applySideFind('req'); }
        return;
      }
      if(tab === 'intercept'){
        bodyEl.innerHTML = typeof renderInterceptorPanel === 'function' ? renderInterceptorPanel(f, 'req') : '<div class="qd-empty">' + esc(QI18N.t('dr.no_itc_hit')) + '</div>';
        return;
      }
      if(tab === 'raw'){
        const reqLite = typeof isReqBodyLite === 'function' && isReqBodyLite(f);
        const reqSz = Number(f.reqBodySize || 0);
        const loadReqThenRender = (force) => {
          mountAreaLoading(bodyEl, { side: 'req', sizeBytes: reqSz, immediate: !!force });
          ensureReqBodyRaw(f, force ? { force: true } : undefined)
            .then(() => { const cur = typeof resolveCurrentDetailFlow === 'function' ? resolveCurrentDetailFlow(f, 'req') : (state._detailCache === f ? f : null); if(cur) renderSide('req', cur); })
            .catch(() => { const cur = typeof resolveCurrentDetailFlow === 'function' ? resolveCurrentDetailFlow(f, 'req') : (state._detailCache === f ? f : null); if(cur) renderSide('req', cur); });
        };
        if(curView === 'hex'){
          if(reqLite && typeof ensureReqBodyRaw === 'function'){
            if(f._reqBodyLoadErr){
              mountAreaError(bodyEl, QI18N.t('df.load_req_body_fail', { msg: f._reqBodyLoadErr }), () => loadReqThenRender(true));
              return;
            }
            loadReqThenRender(false);
            return;
          }
          mountHexViewer(bodyEl, getRawBytesForHex('req', f, true));
          { const fs = findStateOf('req'); if(fs.open && fs.q) applySideFind('req'); }
        } else {
          if(reqLite && typeof ensureReqBodyRaw === 'function' && !(typeof isBinaryReqBody === 'function' && isBinaryReqBody(f)) && !(typeof reqBodyOver === 'function' && reqBodyOver(f, LARGE_RAW_MAX))){
            if(!f._reqBodyLoadErr){
              loadReqThenRender(false);
              return;
            }
          }
          bodyEl.innerHTML = typeof renderReqRawText === 'function'
            ? renderReqRawText(f)
            : `<div class="qd-empty">${esc(QI18N.t('dr.no_raw_req'))}</div>`;
          postBindTextViews(bodyEl, 'req', f);
        }
        return;
      }
      // tab === 'body'
      const body = f.reqBody || '';
      const ct = f.reqContentType || (typeof headerVal === 'function' ? (headerVal(f.reqHeaders, 'content-type') || '') : '');
      if(curView === 'preview'){
        mountPreviewViewer(bodyEl, 'req', f);
        return;
      }
      if(curView === 'image'){
        bodyEl.innerHTML = typeof renderReqImageView === 'function' ? renderReqImageView(f) : '<div class="qd-empty">' + esc(QI18N.t('dr.no_image')) + '</div>';
        if(typeof bindReqImageView === 'function') bindReqImageView();
        return;
      }
      if(typeof isReqBodyLite === 'function' && isReqBodyLite(f) && typeof ensureReqBodyRaw === 'function'){
        const reqSz = Number(f.reqBodySize || 0);
        const loadReqBody = (force) => {
          mountAreaLoading(bodyEl, { side: 'req', sizeBytes: reqSz, immediate: !!force });
          ensureReqBodyRaw(f, force ? { force: true } : undefined)
            .then(() => { const cur = typeof resolveCurrentDetailFlow === 'function' ? resolveCurrentDetailFlow(f, 'req') : (state._detailCache === f ? f : null); if(cur) renderSide('req', cur); })
            .catch(() => { const cur = typeof resolveCurrentDetailFlow === 'function' ? resolveCurrentDetailFlow(f, 'req') : (state._detailCache === f ? f : null); if(cur) renderSide('req', cur); });
        };
        if(f._reqBodyLoadErr){
          mountAreaError(bodyEl, QI18N.t('df.load_req_body_fail', { msg: f._reqBodyLoadErr }), () => loadReqBody(true));
          return;
        }
        loadReqBody(false);
        return;
      }
      const reqPlanNow = sideBodyPlan('req', f);
      if(curView === 'multiparts' && reqPlanNow.asyncMultipart && typeof multipartParts === 'function'){
        const myGen = mountAreaLoading(bodyEl, { kind: 'parse', sizeBytes: Math.max(body.length, Number(f.reqBodySize) || 0) }).gen;
        requestAnimationFrame(() => setTimeout(() => {
          if(!bodyEl.isConnected || bodyEl._qdAreaGen !== myGen) return;
          multipartParts(f);
          const cur = typeof resolveCurrentDetailFlow === 'function' ? resolveCurrentDetailFlow(f, 'req') : (state._detailCache === f ? f : null);
          if(cur) renderSide('req', cur);
        }, 0));
        return;
      }
      if(curView === 'tree'){
        mountJsonTree(bodyEl, body);
        return;
      }
      if(curView === 'hex'){
        mountHexViewer(bodyEl, getRawBytesForHex('req', f, false));
        { const fs = findStateOf('req'); if(fs.open && fs.q) applySideFind('req'); }
        return;
      }
      // 其余（json / text / urlencode / multiparts / decoded）沿用稳健基础渲染器并补挂折叠与查找
      bodyEl.innerHTML = typeof _origRenderReqBody === 'function' ? _origRenderReqBody(f) : `<div class="det-scroll${wrapCls}">${esc(body)}</div>`;
      postBindTextViews(bodyEl, 'req', f);
      return;
    }

    // ---------- 11.2 响应侧 ----------
    const _bpHit = (() => {
      const hits = (f && Array.isArray(f.interceptorHits)) ? f.interceptorHits : [];
      for(let i = hits.length - 1; i >= 0; i--){
        const h = hits[i];
        if(h && h.kind === 'breakpoint' && h.respStatus) return h;
      }
      return null;
    })();
    const _bpSt = _bpHit ? String(_bpHit.respStatus || '') : '';
    const _bpModeKey = f && f.id ? ((typeof flowSource === 'function' ? flowSource(f) : '') + ':' + f.id) : '';
    if(!state._bpRespModes) state._bpRespModes = {};
    let _bpMode = state._bpRespModes[_bpModeKey] || 'actual';
    if(_bpMode === 'orig' && !f.respOrig) _bpMode = 'actual';
    if(_bpMode === 'draft' && !f.respDraft) _bpMode = 'actual';
    if(_bpMode === 'diff' && !(f.respOrig || f.respDraft)) _bpMode = 'actual';

    const _bpHasBar = tab !== 'intercept' && tab !== 'ws' && tab !== 'sse' && tab !== 'tcp'
      && (!!f.respOrig || !!f.respDraft || (_bpSt === 'pending' && !f.statusCode) || _bpSt === 'aborted');
    const _hostEl = bodyEl;
    const _bpMsgText = (() => {
      if(!_bpHasBar) return '';
      const hasOrig = !!f.respOrig;
      const hasDraft = !!f.respDraft;
      if(_bpSt === 'pending' && !f.statusCode) return '等待断点放行，主视图暂不显示未发出的上游响应';
      if(_bpSt === 'aborted') return '断点已中止，客户端未收到 HTTP 响应';
      if(f.directResponse && hasOrig && _bpMode === 'actual') return '主视图：客户端实际收到的直出响应';
      if(f.directResponse && hasOrig && _bpMode === 'orig') return '后台上游返回的原始响应（非客户端最终收到）';
      if(f.directResponse && hasOrig && _bpMode === 'diff') return '对比：后台上游 vs 直出响应';
      if(hasOrig && _bpMode === 'actual') return '主视图：客户端实际收到的最终响应';
      if(hasOrig && _bpMode === 'orig') return '原始响应：修改/中止前的上游响应（非客户端最终收到）';
      if(hasDraft && _bpMode === 'draft') return '未生效草稿：超时自动放行，此内容未发给客户端';
      if(hasDraft && _bpMode === 'actual') return '超时原样放行，主视图显示真实发给客户端的原始响应';
      if(_bpMode === 'diff') return hasOrig ? '对比：原始响应 vs 客户端实际收到' : '对比：实际收到 vs 未生效草稿';
      return '';
    })();
    const _bpBtnSpec = (() => {
      if(!_bpHasBar) return [];
      const hasOrig = !!f.respOrig;
      const hasDraft = !!f.respDraft;
      const list = [];
      if(hasOrig || hasDraft || _bpSt === 'aborted') list.push(['actual', '实际收到']);
      if(hasOrig) list.push(['orig', '原始响应']);
      if(hasDraft) list.push(['draft', '未生效草稿']);
      if((hasOrig && _bpSt !== 'aborted') || hasDraft) list.push(['diff', '对比']);
      return list;
    })();
    const _bpBarSig = _bpModeKey + '|' + _bpBtnSpec.map(x => x[0]).join(',');
    const _origRespFlow = f;
    const _bindBpEmptyActs = () => {
      bodyEl.querySelectorAll('[data-bp-act]').forEach(btn => {
        btn.onclick = (e) => {
          e.stopPropagation();
          const act = btn.getAttribute('data-bp-act');
          if(act === 'orig'){
            state._bpRespModes[_bpModeKey] = 'orig';
            state._bpRespSlide = _bpModeKey;
            renderSide('resp', _origRespFlow);
          } else if(act === 'intercept'){
            state._bpRespSlide = '';
            if(typeof wsStopPolling === 'function') wsStopPolling();
            state.respTab = 'intercept';
            state.respTabPref = 'intercept';
            if(typeof detMarkTabSeen === 'function') detMarkTabSeen('resp', 'intercept');
            if(typeof syncSubTabCounts === 'function') syncSubTabCounts(_origRespFlow, 'resp');
            renderSide('resp', _origRespFlow);
          }
        };
      });
    };
    const _mountBpRespBar = () => {
      if(_bpHasBar) _bindBpEmptyActs();
    };
    if(_bpHasBar){
      let bar = _hostEl.querySelector(':scope > .bp-resp-bar');
      let contentEl = _hostEl.querySelector(':scope > .bp-resp-content');
      const reuse = !!(bar && contentEl && bar.dataset.bpSig === _bpBarSig);
      if(!reuse){
        const btns = _bpBtnSpec.map(([k, lbl]) =>
          `<button type="button" class="qseg-btn${_bpMode === k ? ' on' : ''}" data-bp-mode="${k}" aria-pressed="${_bpMode === k ? 'true' : 'false'}">${lbl}</button>`
        ).join('');
        _hostEl.innerHTML = `<div class="bp-resp-bar" data-bp-sig="${esc(_bpBarSig)}"><span class="bp-resp-msg" data-tip="${esc(_bpMsgText)}">${esc(_bpMsgText)}</span><div class="qseg qseg-subtle bp-resp-seg" role="group" aria-label="响应视图切换">${btns}</div></div><div class="bp-resp-content"></div>`;
        bar = _hostEl.querySelector(':scope > .bp-resp-bar');
        contentEl = _hostEl.querySelector(':scope > .bp-resp-content');
      } else {
        const msgEl = bar.querySelector('.bp-resp-msg');
        if(msgEl){
          msgEl.textContent = _bpMsgText;
          msgEl.setAttribute('data-tip', _bpMsgText);
        }
        bar.querySelectorAll('.bp-resp-seg .qseg-btn[data-bp-mode]').forEach(btn => {
          const on = btn.getAttribute('data-bp-mode') === _bpMode;
          btn.classList.toggle('on', on);
          btn.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
      }
      const seg = bar.querySelector('.bp-resp-seg');
      const wantAnim = reuse && state._bpRespSlide === _bpModeKey;
      state._bpRespSlide = '';
      if(seg && typeof syncTabIndicator === 'function'){
        syncTabIndicator(seg, {
          variant: 'seg',
          activeSel: '.qseg-btn.on',
          keyAttr: 'data-bp-mode',
          animate: wantAnim,
        });
      }
      bar.querySelectorAll('.bp-resp-seg .qseg-btn[data-bp-mode]').forEach(btn => {
        btn.onclick = (e) => {
          e.stopPropagation();
          const next = btn.getAttribute('data-bp-mode') || 'actual';
          if(next === _bpMode) return;
          state._bpRespModes[_bpModeKey] = next;
          state._bpRespSlide = _bpModeKey;
          renderSide('resp', _origRespFlow);
        };
      });
      bodyEl = contentEl;
    }
    if(_bpHasBar){
      if(_bpMode === 'actual' && _bpSt === 'pending' && !f.statusCode){
        bodyEl.innerHTML = '<div class="det-scroll"><div class="bp-resp-empty"><div>响应已命中断点并挂起，请在断点执行器中处理后查看实际响应</div><div class="bp-resp-empty-acts"><button type="button" class="btn sm" data-bp-act="intercept">查看拦截明细</button></div></div></div>';
        _mountBpRespBar(_origRespFlow);
        return;
      }
      if(_bpMode === 'actual' && _bpSt === 'aborted' && !f.statusCode){
        const hasOrigBtn = f.respOrig ? '<button type="button" class="btn sm" data-bp-act="orig">查看原始响应</button>' : '';
        bodyEl.innerHTML = `<div class="det-scroll"><div class="bp-resp-empty"><div>断点已中止连接，客户端未收到响应。</div><div class="bp-resp-empty-acts">${hasOrigBtn}<button type="button" class="btn sm" data-bp-act="intercept">查看拦截明细</button></div></div></div>`;
        _mountBpRespBar(_origRespFlow);
        return;
      }
      if(_bpMode === 'diff'){
        const hasOrig = !!f.respOrig;
        const snapTarget = hasOrig ? f.respOrig : f.respDraft;
        const snapSide = hasOrig ? 'orig' : 'draft';
        const needResp = typeof isRespBodyLite === 'function' && isRespBodyLite(f);
        const needSnap = !!(snapTarget && snapTarget.bodyLite && !snapTarget._bodyLoaded);
        if(needResp || needSnap){
          const diffErr = (needResp && f._respBodyLoadErr) || (needSnap && snapTarget._bodyLoadErr) || '';
          const loadDiffBodies = (force) => {
            mountAreaLoading(bodyEl, { side: 'resp', sizeBytes: Number(f.respBodySize || 0) + Number((snapTarget && snapTarget.bodySize) || 0), immediate: !!force });
            const tasks = [];
            if(needResp && typeof ensureRespBodyLoaded === 'function') tasks.push(ensureRespBodyLoaded(f, { force: !!force, needBytes: false }));
            if(needSnap && typeof ensureSnapshotBodyLoaded === 'function') tasks.push(ensureSnapshotBodyLoaded(f, snapSide, { force: !!force }));
            Promise.allSettled(tasks).then(() => {
              const cur = typeof resolveCurrentDetailFlow === 'function' ? resolveCurrentDetailFlow(_origRespFlow, 'resp') : (state._detailCache === _origRespFlow ? _origRespFlow : null);
              if(cur) renderSide('resp', cur);
            });
          };
          if(diffErr){
            mountAreaError(bodyEl, QI18N.t('dr.load_resp_body_fail', { msg: diffErr }), () => loadDiffBodies(true));
          } else {
            loadDiffBodies(false);
          }
          _mountBpRespBar(_origRespFlow);
          return;
        }
        const leftLabel = hasOrig ? `原始响应 (${f.respOrig.statusCode || '-'})` : `实际响应 (${f.statusCode || '-'})`;
        const leftText = hasOrig ? (f.respOrig.body || '') : (f.respBody || '');
        const rightLabel = hasOrig ? `实际响应 (${f.statusCode || '-'})` : `未生效草稿 (${(f.respDraft && f.respDraft.statusCode) || '-'})`;
        const rightText = hasOrig ? (f.respBody || '') : ((f.respDraft && f.respDraft.body) || '');
        const a = String(leftText).split('\n');
        const b = String(rightText).split('\n');
        const maxLines = 400;
        const truncated = a.length > maxLines || b.length > maxLines;
        const la = a.slice(0, maxLines);
        const lb = b.slice(0, maxLines);
        const rows = [];
        let i = 0, j = 0;
        while(i < la.length && j < lb.length){
          if(la[i] === lb[j]){
            rows.push(`<div class="bp-diff-line eq"><span class="bp-diff-ln">${i + 1}</span><span class="bp-diff-sign"> </span><span class="bp-diff-txt">${esc(la[i])}</span></div>`);
          } else {
            rows.push(`<div class="bp-diff-line del"><span class="bp-diff-ln">${i + 1}</span><span class="bp-diff-sign">-</span><span class="bp-diff-txt">${esc(la[i])}</span></div>`);
            rows.push(`<div class="bp-diff-line add"><span class="bp-diff-ln">${j + 1}</span><span class="bp-diff-sign">+</span><span class="bp-diff-txt">${esc(lb[j])}</span></div>`);
          }
          i++; j++;
        }
        while(i < la.length){
          rows.push(`<div class="bp-diff-line del"><span class="bp-diff-ln">${i + 1}</span><span class="bp-diff-sign">-</span><span class="bp-diff-txt">${esc(la[i])}</span></div>`);
          i++;
        }
        while(j < lb.length){
          rows.push(`<div class="bp-diff-line add"><span class="bp-diff-ln">${j + 1}</span><span class="bp-diff-sign">+</span><span class="bp-diff-txt">${esc(lb[j])}</span></div>`);
          j++;
        }
        const head = `<div class="bp-diff-head"><span>- ${esc(leftLabel)}</span><span>+ ${esc(rightLabel)}</span>${truncated ? '<span class="bp-diff-trunc">（已截断前 400 行）</span>' : ''}</div>`;
        bodyEl.innerHTML = `<div class="det-scroll"><div class="bp-diff-view" data-sel-scope="bp-diff">${head}${rows.join('') || '<div class="qd-empty">无差异</div>'}</div></div>`;
        _mountBpRespBar(_origRespFlow);
        return;
      }
      if((_bpMode === 'orig' && f.respOrig) || (_bpMode === 'draft' && f.respDraft)){
        const snap = _bpMode === 'orig' ? f.respOrig : f.respDraft;
        const snapMode = _bpMode;
        if((tab === 'body' || tab === 'raw') && snap.bodyLite && !snap._bodyLoaded && typeof ensureSnapshotBodyLoaded === 'function'){
          const loadSnap = (force) => {
            mountAreaLoading(bodyEl, { side: 'resp', sizeBytes: Number(snap.bodyFileSize || snap.bodySize || 0), immediate: !!force });
            ensureSnapshotBodyLoaded(_origRespFlow, snapMode, { force: !!force })
              .then(() => { const cur = typeof resolveCurrentDetailFlow === 'function' ? resolveCurrentDetailFlow(_origRespFlow, 'resp') : (state._detailCache === _origRespFlow ? _origRespFlow : null); if(cur) renderSide('resp', cur); })
              .catch(() => { const cur = typeof resolveCurrentDetailFlow === 'function' ? resolveCurrentDetailFlow(_origRespFlow, 'resp') : (state._detailCache === _origRespFlow ? _origRespFlow : null); if(cur) renderSide('resp', cur); });
          };
          if(snap._bodyLoadErr){
            mountAreaError(bodyEl, QI18N.t('dr.load_resp_body_fail', { msg: snap._bodyLoadErr }), () => loadSnap(true));
          } else {
            loadSnap(false);
          }
          _mountBpRespBar(_origRespFlow);
          return;
        }
        const sf = Object.assign({}, f);
        sf.statusCode = snap.statusCode || 0;
        sf.statusText = snap.statusText || '';
        sf.respHeaders = Array.isArray(snap.headers) ? snap.headers : [];
        sf.respBody = snap.body || '';
        sf.respBodyBase64 = snap.bodyBase64 || '';
        if(snap._bytes instanceof Uint8Array) sf._respBytes = snap._bytes;
        sf.respBodySize = snap.bodySize || sf.respBody.length;
        sf.respBodyKept = snap.bodyKept || sf.respBodySize;
        sf.respBodyFile = snap.bodyFile || '';
        sf.respBodyFileSize = snap.bodyFileSize || 0;
        sf.respBodyFileCapped = !!snap.bodyFileCapped;
        sf.respContentType = snap.contentType || '';
        sf.respTruncated = !!snap.truncated;
        sf.respBodyLite = false;
        f = sf;
        if(!f.respBody && !f._respBytes && f.respBodyFile && (tab === 'body' || tab === 'raw')){
          const dlUrl = `/api/flow/${encodeURIComponent(f.id)}/body?side=${encodeURIComponent(_bpMode)}`;
          bodyEl.innerHTML = `<div class="det-scroll"><div class="qd-empty">快照正文已落盘（${esc(String(f.respBodyFileSize || f.respBodySize || 0))} 字节）：<a href="${esc(dlUrl)}" target="_blank">下载查看完整正文</a></div></div>`;
          _mountBpRespBar(_origRespFlow);
          return;
        }
      }
    }
    try {
    if(tab === 'headers'){
      const hs = (f.respHeaders || []).map(h => [h[0], h[1]]);
      if(f._metaLoading && !hs.length){
        mountAreaLoading(bodyEl, { text: QI18N.t('dr.loading_meta') });
        return;
      }
      const cfg = { key: 'respHeaders', title: QI18N.t('dr.resp_hdr_list'), emptyText: QI18N.t('dbt.no_resp_headers'), pairs: hs, allowTextMode: true, side: 'resp' };
      const res = renderStructuredTable(cfg);
      bodyEl.innerHTML = res.html;
      bindStructuredTable(bodyEl, cfg, res.filtered, () => renderSide('resp', f));
      return;
    }
    if(tab === 'setCookie'){
      const hs = (f.respHeaders || []).filter(h => String(h[0] || '').toLowerCase() === 'set-cookie');
      if(f._metaLoading && !(f.respHeaders && f.respHeaders.length)){
        mountAreaLoading(bodyEl, { text: QI18N.t('dr.loading_meta') });
        return;
      }
      const pairs = hs.map(h => {
        const m = parseSetCookieMeta(h[1]);
        return [m.name || 'Set-Cookie', m.value, m.attrs];
      });
      const cfg = { key: 'respSetCookie', title: QI18N.t('dr.set_cookie_list'), emptyText: QI18N.t('dbt.no_set_cookie'), pairs, allowTextMode: false, side: 'resp' };
      const res = renderStructuredTable(cfg);
      bodyEl.innerHTML = res.html;
      bindStructuredTable(bodyEl, cfg, res.filtered, () => renderSide('resp', f));
      return;
    }
    if(tab === 'earlyHint'){
      const hs = (f && Array.isArray(f.earlyHints)) ? f.earlyHints : [];
      if(!hs.length){
        bodyEl.innerHTML = '<div class="qd-empty">' + esc(QI18N.t('dbt.no_early_hints')) + '</div>';
        return;
      }
      const cfgs = hs.map((h, i) => {
        const status = String((h && h.status) || QI18N.t('dbt.status_code_n', { code: (h && h.code) || '?' }));
        const title = (hs.length > 1 ? QI18N.t('dbt.item_seq_prefix', { i: i + 1 }) : '') + status;
        const pairs = ((h && h.headers) || []).map(p => [p[0], p[1]]);
        return { key: 'respEarlyHint_' + i, title, emptyText: QI18N.t('dbt.early_hint_empty'), pairs, allowTextMode: false, side: 'resp' };
      });
      const rendered = cfgs.map(cfg => ({ cfg, res: renderStructuredTable(cfg) }));
      bodyEl.innerHTML = `<div class="det-scroll">${rendered.map(item => item.res.html).join('')}</div>`;
      rendered.forEach(item => bindStructuredTable(bodyEl, item.cfg, item.res.filtered, () => renderSide('resp', f)));
      return;
    }
    if(tab === 'trailers'){
      const ts = (f.respTrailers || []).map(h => [h[0], h[1]]);
      const cfg = { key: 'respTrailers', title: QI18N.t('dr.resp_trailers'), emptyText: QI18N.t('dr.no_resp_trailers'), pairs: ts, allowTextMode: false, side: 'resp' };
      const res = renderStructuredTable(cfg);
      bodyEl.innerHTML = res.html;
      bindStructuredTable(bodyEl, cfg, res.filtered, () => renderSide('resp', f));
      return;
    }
    if(tab === 'ws'){
      const sameWsView = !!(typeof wsPanel !== 'undefined' && wsPanel && wsPanel.id === f.id
        && wsPanel.source === (typeof flowSource === 'function' ? flowSource(f) : '')
        && bodyEl.querySelector('#wsView'));
      if(sameWsView){
        // 复用已挂载的 WS 视图，避免活跃流元数据刷新打断搜索焦点、发送草稿或滚动位置。
        wsPanel.open = !f.wsClosed;
        if(typeof wsFetch === 'function') wsFetch();
        if(!isBatchTab() && wsPanel.open && !wsPanel.timer && typeof wsFetch === 'function'){
          wsPanel.timer = setInterval(wsFetch, 1000);
        }
        if(typeof wsSyncActionButtons === 'function') wsSyncActionButtons();
        return;
      }
      bodyEl.innerHTML = typeof renderWSPanel === 'function' ? renderWSPanel(f) : '<div class="qd-empty">' + esc(QI18N.t('dr.not_ws')) + '</div>';
      if(typeof bindWSPanelEvents === 'function') bindWSPanelEvents();
      return;
    }
    if(tab === 'sse'){
      bodyEl.innerHTML = typeof renderSseTab === 'function' ? renderSseTab(f) : '<div class="qd-empty">' + esc(QI18N.t('dr.not_sse')) + '</div>';
      postBindTextViews(bodyEl, 'resp', f);
      return;
    }
    if(tab === 'tcp'){
      bodyEl.innerHTML = typeof renderTcpTab === 'function' ? renderTcpTab(f) : '<div class="qd-empty">' + esc(QI18N.t('dr.not_tcp')) + '</div>';
      postBindTextViews(bodyEl, 'resp', f);
      return;
    }
    if(tab === 'intercept'){
      bodyEl.innerHTML = typeof renderInterceptorPanel === 'function' ? renderInterceptorPanel(f, 'resp') : '<div class="qd-empty">' + esc(QI18N.t('dr.no_itc_hit')) + '</div>';
      return;
    }
    if(tab === 'console'){
      bodyEl.innerHTML = typeof renderConsoleTab === 'function' ? renderConsoleTab(f, 'resp') : '<div class="qd-empty">' + esc(QI18N.t('dr.no_console_yet')) + '</div>';
      { const fs = findStateOf('resp'); if(fs.open && fs.q) applySideFind('resp'); }
      return;
    }
    if(tab === 'raw'){
      const respLite = typeof isRespBodyLite === 'function' && isRespBodyLite(f);
      const respCtRaw = f.respContentType || (typeof headerVal === 'function' ? headerVal(f.respHeaders, 'content-type') : '') || '';
      const respSz = Number(f.respBodySize || f.respSize || 0);
      const loadRespThenRender = (needBytes, force) => {
        mountAreaLoading(bodyEl, { side: 'resp', sizeBytes: respSz, immediate: !!force });
        ensureRespBodyLoaded(f, { needBytes: !!needBytes, force: !!force })
          .then(() => { const cur = typeof resolveCurrentDetailFlow === 'function' ? resolveCurrentDetailFlow(f, 'resp') : (state._detailCache === f ? f : null); if(cur) renderSide('resp', cur); })
          .catch(() => { const cur = typeof resolveCurrentDetailFlow === 'function' ? resolveCurrentDetailFlow(f, 'resp') : (state._detailCache === f ? f : null); if(cur) renderSide('resp', cur); });
      };
      if(curView === 'hex'){
        if(respLite && typeof ensureRespBodyLoaded === 'function'){
          if(f._respBodyLoadErr){
            mountAreaError(bodyEl, QI18N.t('dr.load_resp_body_fail', { msg: f._respBodyLoadErr }), () => loadRespThenRender(true, true));
            return;
          }
          loadRespThenRender(true, false);
          return;
        }
        mountHexViewer(bodyEl, getRawBytesForHex('resp', f, true));
        { const fs = findStateOf('resp'); if(fs.open && fs.q) applySideFind('resp'); }
      } else {
        if(respLite && typeof ensureRespBodyLoaded === 'function' && !(typeof BINARY_CT_RE !== 'undefined' && BINARY_CT_RE.test(respCtRaw)) && !(typeof respBodyOver === 'function' && respBodyOver(f, LARGE_RAW_MAX))){
          if(!f._respBodyLoadErr){
            loadRespThenRender(false, false);
            return;
          }
        }
        bodyEl.innerHTML = typeof renderRespRawText === 'function'
          ? renderRespRawText(f)
          : '<div class="qd-empty">' + esc(QI18N.t('dr.no_raw_resp')) + '</div>';
        postBindTextViews(bodyEl, 'resp', f);
      }
      return;
    }

    // tab === 'body'
    const respBody = f.respBody || '';
    const respCt = f.respContentType || (typeof headerVal === 'function' ? headerVal(f.respHeaders, 'content-type') : '') || '';
    if(curView === 'preview'){
      mountPreviewViewer(bodyEl, 'resp', f);
      return;
    }
    if(curView === 'image'){
      bodyEl.innerHTML = typeof renderImageView === 'function' ? renderImageView(f) : '<div class="qd-empty">' + esc(QI18N.t('dr.no_image')) + '</div>';
      if(typeof bindImageView === 'function') bindImageView();
      return;
    }
    const _ctRespSide = f.respContentType || (typeof headerVal === 'function' ? headerVal(f.respHeaders, 'content-type') : '') || '';
    const _skipLiteServerDec = curView === 'decoded' && typeof isServerDecodedCT === 'function' && isServerDecodedCT(_ctRespSide, f, 'resp');
    if(typeof isRespBodyLite === 'function' && isRespBodyLite(f) && !_skipLiteServerDec && typeof ensureRespBodyLoaded === 'function'){
      const isTextLike = curView === 'json' || curView === 'tree' || curView === 'raw';
      if(!(isTextLike && !f._largeBodyLoaded && typeof respBodyOver === 'function' && respBodyOver(f, LARGE_BODY_MAX))){
        const respSz = Number(f.respBodySize || f.respSize || 0);
        const loadRespBody = (force) => {
          mountAreaLoading(bodyEl, { side: 'resp', sizeBytes: respSz, immediate: !!force });
          ensureRespBodyLoaded(f, { needBytes: curView === 'hex' || curView === 'multiparts' || curView === 'decoded', force: !!force })
            .then(() => { const cur = typeof resolveCurrentDetailFlow === 'function' ? resolveCurrentDetailFlow(f, 'resp') : (state._detailCache === f ? f : null); if(cur) renderSide('resp', cur); })
            .catch(() => { const cur = typeof resolveCurrentDetailFlow === 'function' ? resolveCurrentDetailFlow(f, 'resp') : (state._detailCache === f ? f : null); if(cur) renderSide('resp', cur); });
        };
        if(f._respBodyLoadErr){
          mountAreaError(bodyEl, QI18N.t('dr.load_resp_body_fail', { msg: f._respBodyLoadErr }), () => loadRespBody(true));
          return;
        }
        loadRespBody(false);
        return;
      }
    }
    const respPlanNow = sideBodyPlan('resp', f);
    if(curView === 'multiparts' && respPlanNow.asyncMultipart && typeof multipartPartsOf === 'function'){
      const myGen = mountAreaLoading(bodyEl, { kind: 'parse', sizeBytes: Math.max(respBody.length, Number(f.respBodySize) || 0) }).gen;
      requestAnimationFrame(() => setTimeout(() => {
        if(!bodyEl.isConnected || bodyEl._qdAreaGen !== myGen) return;
        f._mpPartsResp = multipartPartsOf(f.respHeaders, respBody, f._respBytes || f.respBodyBase64);
        f._qdPlanResp = null;
        const cur = typeof resolveCurrentDetailFlow === 'function' ? resolveCurrentDetailFlow(f, 'resp') : (state._detailCache === f ? f : null);
        if(cur) renderSide('resp', cur);
      }, 0));
      return;
    }
    if(curView === 'tree'){
      mountJsonTree(bodyEl, respBody);
      return;
    }
    if(curView === 'hex'){
      if(!respBody && !f._respBytes && !f.respBodyBase64 && f.respBodyFile){
        bodyEl.innerHTML = `<div class="det-scroll"><div class="hex-view-inner" data-bodyfile-hex="${esc(f.id)}"></div><div class="u-muted-pad6">${esc(QI18N.t('dr.raw_file_256k'))}</div></div>`;
        return;
      }
      mountHexViewer(bodyEl, getRawBytesForHex('resp', f, false));
      { const fs = findStateOf('resp'); if(fs.open && fs.q) applySideFind('resp'); }
      return;
    }
    bodyEl.innerHTML = typeof _origRenderResponseBody === 'function' ? _origRenderResponseBody(f) : `<div class="det-scroll${wrapCls}">${esc(respBody)}</div>`;
    postBindTextViews(bodyEl, 'resp', f);
    } finally {
      _mountBpRespBar(_origRespFlow);
    }
  }

  const _sideRenderRaf = { req: 0, resp: 0 };
  const _sideRenderGen = { req: 0, resp: 0 };
  function sideMayBeHeavy(side, f){
    if(!f) return false;
    const tab = side === 'req' ? state.reqTab : state.respTab;
    if(tab !== 'body' && tab !== 'raw') return false;
    const sz = side === 'req'
      ? Math.max((f.reqBody || '').length, (f._reqBytes && f._reqBytes.length) || 0, Number(f.reqBodySize) || 0)
      : Math.max((f.respBody || '').length, (f._respBytes && f._respBytes.length) || 0, Number(f.respBodySize) || 0);
    return sz >= 8 * 1024;
  }
  // 重负载切页签/子视图时让点击当帧先完成选中高亮与指示条启动，正文渲染放到紧随其后的下一帧避免 600ms 输入延迟。
  function scheduleRenderSide(side, f, defer){
    if(_sideRenderRaf[side]){ cancelAnimationFrame(_sideRenderRaf[side]); _sideRenderRaf[side] = 0; }
    const gen = ++_sideRenderGen[side];
    if(defer && typeof requestAnimationFrame === 'function'){
      _sideRenderRaf[side] = requestAnimationFrame(() => {
        _sideRenderRaf[side] = 0;
        const cur = typeof resolveCurrentDetailFlow === 'function' ? resolveCurrentDetailFlow(f, side) : (state._detailCache === f ? f : null);
        if(gen !== _sideRenderGen[side] || !cur) return;
        renderSide(side, cur);
      });
      return;
    }
    renderSide(side, f);
  }

  function postBindTextViews(bodyEl, side, f){
    if(typeof bindVirtualBodies === 'function') bindVirtualBodies(bodyEl);
    if(typeof bindPlainTextHL === 'function') bindPlainTextHL(bodyEl);
    if(typeof flushAsyncHLJobs === 'function') flushAsyncHLJobs(bodyEl);
    if(typeof qhlBindLongLineExpand === 'function') qhlBindLongLineExpand(bodyEl);
    if(typeof kvMountAll === 'function') kvMountAll();
    if(typeof foldJSONRow === 'function' && !bodyEl._qdFoldDelegated){
      bodyEl._qdFoldDelegated = true;
      bodyEl.addEventListener('click', (e) => {
        const fb = e.target && e.target.closest ? e.target.closest('.jfold:not(.leaf)') : null;
        if(fb && bodyEl.contains(fb) && !fb.closest('.vbody')) foldJSONRow(fb);
      });
    }
    const lgBody = bodyEl.querySelector('#respLargeBody');
    if(lgBody && typeof loadLargeRespText === 'function') lgBody.ondblclick = () => loadLargeRespText(f, 'body');
    const lgRaw = bodyEl.querySelector('#respRawLarge');
    if(lgRaw && typeof loadLargeRespText === 'function') lgRaw.ondblclick = () => loadLargeRespText(f, 'raw');
    const lgReqRaw = bodyEl.querySelector('#reqRawLarge');
    if(lgReqRaw && typeof loadLargeRespText === 'function') lgReqRaw.ondblclick = () => loadLargeRespText(f, 'raw', 'req');

    const fs = findStateOf(side);
    if(fs.open && fs.q) applySideFind(side);
  }

  // ==================== 12. 挂载与全局桥接 ====================
  const _origRenderReqBody = typeof window.renderReqBody === 'function' ? window.renderReqBody : null;
  const _origRenderResponseBody = typeof window.renderResponseBody === 'function' ? window.renderResponseBody : null;

  // 追踪用户当前关注的详情面板（用于 Ctrl+F 自动定位请求或响应）
  function bindPaneFocusTrack(){
    const reqP = $id('reqPane'), respP = $id('respPane');
    if(reqP && !reqP.dataset.qdFocus){
      reqP.dataset.qdFocus = '1';
      reqP.addEventListener('pointerdown', () => { state.lastDetailPane = 'req'; state.lastArea = 'detail'; state.lastScopeEl = null; }, true);
      reqP.addEventListener('focusin', () => { state.lastDetailPane = 'req'; state.lastArea = 'detail'; state.lastScopeEl = null; });
    }
    if(respP && !respP.dataset.qdFocus){
      respP.dataset.qdFocus = '1';
      respP.addEventListener('pointerdown', () => { state.lastDetailPane = 'resp'; state.lastArea = 'detail'; state.lastScopeEl = null; }, true);
      respP.addEventListener('focusin', () => { state.lastDetailPane = 'resp'; state.lastArea = 'detail'; state.lastScopeEl = null; });
    }
  }

  // 重新接管顶层页签点击：单侧切换绝不重绘另一侧
  function bindSubTabsNew(){
    if(typeof bindDetailTabList === 'function'){
      bindDetailTabList('reqTabs', 'rtab', 'reqWrap');
      bindDetailTabList('respTabs', 'stab', 'respWrap');
    }
    const rt = $id('reqTabs');
    if(rt){
      rt.querySelectorAll('.subtab').forEach(t => {
        t.onclick = () => {
          state.reqTab = t.dataset.rtab;
          state.reqTabPref = state.reqTab;
          state.lastArea = 'detail';
          state.lastDetailPane = 'req';
          if(typeof closeDetStatusPopover === 'function') closeDetStatusPopover();
          if(typeof detMarkTabSeen === 'function') detMarkTabSeen('req', t.dataset.rtab);
          if(state._detailCache){
            if(typeof syncSubTabCounts === 'function') syncSubTabCounts(state._detailCache, 'req');
            scheduleRenderSide('req', state._detailCache, sideMayBeHeavy('req', state._detailCache));
          } else if(typeof renderDetail === 'function'){
            renderDetail();
          }
        };
      });
    }
    const st = $id('respTabs');
    if(st){
      st.querySelectorAll('.subtab').forEach(t => {
        t.onclick = () => {
          if(t.dataset.stab !== 'ws' && typeof wsStopPolling === 'function') wsStopPolling();
          window._wsManualBodyFlowKey = (t.dataset.stab === 'body' && state._detailCache && state._detailCache.isWebSocket)
            ? flowRefKey(state._detailCache.id, flowSource(state._detailCache)) : '';
          state.respTab = t.dataset.stab;
          state.respTabPref = state.respTab;
          state.lastArea = 'detail';
          state.lastDetailPane = 'resp';
          if(typeof closeDetStatusPopover === 'function') closeDetStatusPopover();
          if(typeof detMarkTabSeen === 'function') detMarkTabSeen('resp', t.dataset.stab);
          if(state._detailCache){
            if(typeof syncSubTabCounts === 'function') syncSubTabCounts(state._detailCache, 'resp');
            scheduleRenderSide('resp', state._detailCache, sideMayBeHeavy('resp', state._detailCache));
          } else if(typeof renderDetail === 'function'){
            renderDetail();
          }
        };
      });
    }
    const bindItc = (el, side) => {
      if(!el || el._itcBound) return;
      el._itcBound = true;
      el.onclick = (e) => {
        if(!e.target.closest('[data-itc-badge]')) return;
        e.stopPropagation();
        if(side === 'resp'){
          if(typeof wsStopPolling === 'function') wsStopPolling();
          state.respTab = 'intercept';
          state.respTabPref = 'intercept';
          if(typeof detMarkTabSeen === 'function') detMarkTabSeen('resp', 'intercept');
        } else {
          state.reqTab = 'intercept';
          state.reqTabPref = 'intercept';
          if(typeof detMarkTabSeen === 'function') detMarkTabSeen('req', 'intercept');
        }
        state.lastArea = 'detail';
        state.lastDetailPane = side;
        if(state._detailCache){
          if(typeof syncSubTabCounts === 'function') syncSubTabCounts(state._detailCache);
          renderSide(side, state._detailCache);
        } else if(typeof renderDetail === 'function'){
          renderDetail();
        }
      };
    };
    bindItc($id('reqItcBadges'), 'req');
    bindItc($id('respItcBadges'), 'resp');
    bindPaneFocusTrack();
  }

  let _lastRenderedFlowKey = '';
  window.setDetailEmpty = function(msg){
    _lastRenderedFlowKey = '';
    if(typeof _QD.resetStructuredFilters === 'function') _QD.resetStructuredFilters();
    cleanupPreviewResources();
    closePopovers();
    if(typeof closeDetStatusPopover === 'function') closeDetStatusPopover();
    if(typeof renderDetailStatus === 'function') renderDetailStatus(null);
    if(window.QKVOverlay) window.QKVOverlay.close(true);
    if(typeof wsStopPolling === 'function') wsStopPolling();
    if(typeof wsCloseHoldPop === 'function') wsCloseHoldPop();
    if(typeof wsCloseRowMenu === 'function') wsCloseRowMenu();
    const rt = $id('reqTabs'), st = $id('respTabs');
    if(rt) rt.hidden = true;
    if(st) st.hidden = true;
    const rb1 = $id('reqToolbar'), rb2 = $id('respToolbar');
    if(rb1) rb1.hidden = true;
    if(rb2) rb2.hidden = true;
    const ov = $id('respOverlay');
    if(ov) ov.hidden = true;
    const html = `<div class="qd-empty empty">${esc(msg || QI18N.t('dr.select_flow_hint'))}</div>`;
    const b1 = $id('reqBody'), b2 = $id('respBody');
    if(b1) b1.innerHTML = html;
    if(b2) b2.innerHTML = html;
  };
  window.updateReqBarVis = () => { if(state._detailCache) syncToolbar('req', state._detailCache); };
  window.updateRespBarVis = () => { if(state._detailCache) syncToolbar('resp', state._detailCache); };

  // 覆盖全局桥接入口，使所有旧调用点透明升级到全新单侧增量引擎
  window.reqBodyPlan = (f) => sideBodyPlan('req', f);
  window.respBodyPlan = (f) => sideBodyPlan('resp', f);
  window.currentReqViews = (f) => currentViewsOf('req', f);
  window.currentRespViews = (f) => currentViewsOf('resp', f);
  window.currentReqViewKey = (f) => currentViewKeyOf('req', f);
  window.currentRespViewKey = (f) => currentViewKeyOf('resp', f);
  window.renderReqViewTabs = (f) => syncToolbar('req', f);
  window.renderRespViewTabs = (f) => syncToolbar('resp', f);
  window.syncReqChrome = (f) => syncToolbar('req', f);
  window.syncRespChrome = (f) => syncToolbar('resp', f);
  window.renderOverview = renderOverviewNew;
  let _detRespRaf = 0;
  let _detBodyGen = 0;
  window.renderDetailBody = function(f){
    bindPaneFocusTrack();
    if(_detRespRaf){ cancelAnimationFrame(_detRespRaf); _detRespRaf = 0; }
    const gen = ++_detBodyGen;
    const targetKey = f ? flowRefKey(f.id, flowSource(f)) : '';
    if(targetKey !== _lastRenderedFlowKey){
      _lastRenderedFlowKey = targetKey;
      if(typeof _QD.resetStructuredFilters === 'function') _QD.resetStructuredFilters();
    }
    renderSide('req', f);
    // 面板刚展开、原始页签或中大响应体分帧渲染：先完成请求侧绘制，再于下一帧渲染响应侧避免双侧重任务叠加掉帧。
    // 按 flowRefKey 校验而非对象引用相等，避免同指纹新快照替换 state._detailCache 后导致响应侧静默跳过。
    const respLen = f ? Math.max((f.respBody || '').length, (f._respBytes && f._respBytes.length) || 0, Number(f.respBodySize) || 0) : 0;
    const justOpened = !!(window._detJustOpenedAt && (performance.now() - window._detJustOpenedAt) < 160);
    const respView = state.respTab === 'body' ? currentViewKeyOf('resp', f) : '';
    const heavyResp = justOpened || respLen >= 8 * 1024 || state.respTab === 'raw' || !!(f && f.respBodyLite)
      || respView === 'tree' || respView === 'hex' || respView === 'multiparts' || respView === 'decoded';
    if(heavyResp && typeof requestAnimationFrame === 'function'){
      _detRespRaf = requestAnimationFrame(() => {
        _detRespRaf = 0;
        const cur = state._detailCache;
        if(gen !== _detBodyGen || !state.detailOpen || !cur || flowRefKey(cur.id, flowSource(cur)) !== targetKey) return;
        renderSide('resp', cur);
      });
      return;
    }
    renderSide('resp', f);
  };
  window.bindSubTabs = bindSubTabsNew;
  window.toggleFind = (side) => {
    const s = side === 'req' ? 'req' : 'resp';
    if(s === 'resp' && state._detailCache && state._detailCache.isWebSocket && state.respTab === 'ws'){
      if(typeof isWsInspectorVisible === 'function' && isWsInspectorVisible() && typeof wsToggleInspFind === 'function' && wsToggleInspFind()) return;
      if(typeof wsToggleListFind === 'function' && wsToggleListFind()) return;
      const wf = $id('wsFilter');
      if(wf){ wf.focus(); try{ wf.select(); }catch(_e){} }
      return;
    }
    toggleSideFind(s);
  };
  window.openFind = (side) => {
    const s = side === 'req' ? 'req' : 'resp';
    if(s === 'resp' && state._detailCache && state._detailCache.isWebSocket && state.respTab === 'ws'){
      if(typeof isWsInspectorVisible === 'function' && isWsInspectorVisible() && typeof wsToggleInspFind === 'function' && wsToggleInspFind(true)) return;
      if(typeof wsToggleListFind === 'function' && wsToggleListFind(true)) return;
      const wf = $id('wsFilter');
      if(wf){ wf.focus(); try{ wf.select(); }catch(_e){} }
      return;
    }
    toggleSideFind(s, true);
  };
  window.applyReqFind = () => applySideFind('req');
  window.applyRespFind = () => applySideFind('resp');
  window.highlightSearch = (q, which) => {
    const side = which === 'req' ? 'req' : 'resp';
    const fs = findStateOf(side);
    fs.q = q || '';
    fs.cur = 0;
    toggleSideFind(side, true);
  };
  window.clearSearchHighlight = () => {
    clearMarksIn($id('reqBody'));
    clearMarksIn($id('respBody'));
    state._vfindReq = null;
    state._vfindResp = null;
  };
  window.refreshReqHdr = () => { if(state._detailCache && state.reqTab === 'headers') renderSide('req', state._detailCache); };
  window.refreshRespHdr = () => { if(state._detailCache && state.respTab === 'headers') renderSide('resp', state._detailCache); };

  // 导出清晰命名空间，便于调试、扩展与定向断言
  window.QDetail = {
    version: '2.1.0',
    VIEW_LABEL,
    renderSide,
    sideBodyPlan,
    detectPreviewKind,
    detectSmartDecodes,
    mountJsonTree,
    mountHexViewer,
    mountPreviewViewer,
    mountImageViewer,
    cleanupPreviewResources,
    buildSearchRx,
    markTextMatches,
    clearMarksIn,
    toByteArray,
    base64ToBytes,
    openIpPopover,
    closeIpPopover,
    closeDecodePopover,
    closePopovers,
    toggleSideFind,
    applySideFind,
    stepSideFind,
    bindSubTabs: bindSubTabsNew,
    renderOverviewNew,
    bindOverviewEvents,
    renderStructuredTable,
    bindStructuredTable,
    parseSetCookieMeta,
    mountXmlTree,
  };

  // DOM 就绪后自动接管页签、焦点追踪（兼容主窗口与 /detail 独立窗口）
  _QD.currentViewKeyOf = currentViewKeyOf;
  _QD.setTempViewOnce = setTempViewOnce;
  function bootDetailModule(){
    bindSubTabsNew();
    bindPaneFocusTrack();
  }
  if(document.readyState === 'loading'){
    document.addEventListener('DOMContentLoaded', bootDetailModule);
  } else {
    bootDetailModule();
  }
})();
// # sourceURL=qing-detail.js
