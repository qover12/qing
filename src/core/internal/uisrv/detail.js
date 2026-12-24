/* ==========================================================================
 * qing 会话详情模块化引擎（detail.js）
 * 职责：请求/响应完全对称组件 · 单侧独立增量重绘 · 真交互 JSON 树 · 虚拟 Hex ·
 *       增强总览(瀑布图) · 表格过滤与智能解码 · 沙箱预览 · 统一防抖查找 · 统一语言
 * ========================================================================== */
(function(){
  'use strict';

  // ==================== 1. 统一语言词典与 1.7px SVG 图标 ====================
  const VIEW_LABEL = {
    json: 'JSON',
    get tree(){ return QI18N.t('rr.v_tree'); },
    get text(){ return QI18N.t('rr.v_text'); },
    get raw(){ return QI18N.t('rr.tab_raw'); },
    hex: 'Hex',
    get image(){ return QI18N.t('rr.v_image'); },
    get preview(){ return QI18N.t('rr.v_preview'); },
    get urlencode(){ return QI18N.t('rr.v_form'); },
    get multiparts(){ return QI18N.t('rr.v_multipart'); },
    get decoded(){ return QI18N.t('rr.v_decoded'); },
  };

  const ICONS = {
    search: qSvg('ui_search'),
    wrap: qSvg('ic_action_word_wrap'),
    copy: qSvg('ic_action_copy'),
    download: qSvg('ic_action_download'),
    close: qSvg('ic_close'),
    sortNone: qSvg('ic_action_sort'),
    sortAsc: qSvg('ic_action_sort_up'),
    sortDesc: qSvg('ic_action_sort_down'),
    json: qSvg('ic_code_json'),
    text: qSvg('ic_editor_text'),
    table: qSvg('ic_action_table'),
    expand: qSvg('ic_action_folder_expand_all'),
    collapse: qSvg('ic_action_folder_collapse_all'),
    path: qSvg('ic_action_locate'),
    chevronDown: qSvg('ui_chevron_down'),
  };

  // ==================== 2. 轻量工具函数 ====================
  const $id = (id) => document.getElementById(id);

  function clickCopy(btn, text, okMsg){
    copyText(text, okMsg);
    if(btn && typeof btn.blur === 'function'){
      try{ btn.blur(); }catch(_e){}
    }
  }

  function copyText(text, okMsg){ return qCopyText(text, okMsg || QI18N.t('common.copied')); }

  function fmtBytesCompact(n){
    const v = Number(n || 0);
    if(!isFinite(v) || v <= 0) return '0 B';
    if(v < 1024) return v + ' B';
    if(v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
    return (v / (1024 * 1024)).toFixed(2) + ' MB';
  }

  // ==================== 2.1 URL 细粒度代码配色着色 ====================
  const _URL_FULL_RE = /^(https?|wss?)(:\/\/)([^/?#]+)(.*)$/i;
  const _URL_HOSTPORT_RE = /^(\[[^\]]+\]|[a-zA-Z0-9.-]+)(:)(\d+)$/;
  const _URL_QNUM_RE = /^(?:-?\d+(?:\.\d+)?|true|false|null)$/i;
  const _URL_HL_CACHE_MAX = 256;
  const _URL_HL_CACHE_LEN = 4096;
  const _urlHlCache = new Map();

  function isDisplayUrl(s){
    if(typeof s !== 'string') return false;
    const t = s.trim();
    if(!t || t.length > 16384 || /\s/.test(t)) return false;
    return /^(?:https?|wss?):\/\/[^/\s]+/i.test(t);
  }

  function renderHighlightUrlHtml(raw){
    const s = String(raw == null ? '' : raw);
    if(!s) return '';
    if(s.length > 16384) return esc(s);
    const cacheable = s.length <= _URL_HL_CACHE_LEN;
    if(cacheable && _urlHlCache.has(s)){
      const hit = _urlHlCache.get(s);
      _urlHlCache.delete(s);
      _urlHlCache.set(s, hit);
      return hit;
    }
    const m = _URL_FULL_RE.exec(s);
    let out = '';
    if(!m){
      const hm = _URL_HOSTPORT_RE.exec(s);
      out = hm
        ? `<span class="qurl-host">${esc(hm[1])}</span><span class="qurl-sep">:</span><span class="qurl-port">${esc(hm[3])}</span>`
        : esc(s);
    } else {
      const scheme = m[1], sep = m[2], auth = m[3], rest = m[4] || '';
      out = `<span class="qurl-scheme">${esc(scheme)}</span><span class="qurl-sep">${esc(sep)}</span>`;

      let hostPart = auth;
      const atIdx = auth.lastIndexOf('@');
      if(atIdx >= 0){
        out += `<span class="qurl-qkey">${esc(auth.slice(0, atIdx))}</span><span class="qurl-sep">@</span>`;
        hostPart = auth.slice(atIdx + 1);
      }
      const hp = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(hostPart);
      if(hp){
        out += `<span class="qurl-host">${esc(hp[1])}</span>`;
        if(hp[2] !== undefined){
          out += `<span class="qurl-sep">:</span><span class="qurl-port">${esc(hp[2])}</span>`;
        }
      } else if(hostPart){
        out += `<span class="qurl-host">${esc(hostPart)}</span>`;
      }

      if(rest){
        const hashIdx = rest.indexOf('#');
        const beforeHash = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
        const hashStr = hashIdx >= 0 ? rest.slice(hashIdx + 1) : null;
        const qIdx = beforeHash.indexOf('?');
        const pathStr = qIdx >= 0 ? beforeHash.slice(0, qIdx) : beforeHash;
        const queryStr = qIdx >= 0 ? beforeHash.slice(qIdx + 1) : null;

        if(pathStr){
          out += `<span class="qurl-path">${esc(pathStr)}</span>`;
        }
        if(queryStr !== null){
          out += `<span class="qurl-sep">?</span>`;
          if(queryStr){
            const pairs = queryStr.split('&');
            for(let i = 0; i < pairs.length; i++){
              if(i > 0) out += `<span class="qurl-sep">&amp;</span>`;
              const pair = pairs[i];
              if(!pair) continue;
              const eq = pair.indexOf('=');
              if(eq >= 0){
                const k = pair.slice(0, eq);
                const v = pair.slice(eq + 1);
                if(k) out += `<span class="qurl-qkey">${esc(k)}</span>`;
                out += `<span class="qurl-sep">=</span>`;
                if(v){
                  const cls = _URL_QNUM_RE.test(v) ? 'qurl-qnum' : 'qurl-qval';
                  out += `<span class="${cls}">${esc(v)}</span>`;
                }
              } else {
                out += `<span class="qurl-qkey">${esc(pair)}</span>`;
              }
            }
          }
        }
        if(hashStr !== null){
          out += `<span class="qurl-sep">#</span>`;
          if(hashStr) out += `<span class="qurl-hash">${esc(hashStr)}</span>`;
        }
      }
    }
    if(cacheable){
      _urlHlCache.set(s, out);
      if(_urlHlCache.size > _URL_HL_CACHE_MAX){
        const oldest = _urlHlCache.keys().next().value;
        if(oldest !== undefined) _urlHlCache.delete(oldest);
      }
    }
    return out;
  }

  window.isDisplayUrl = isDisplayUrl;
  window.renderHighlightUrlHtml = renderHighlightUrlHtml;

  function fmtDuration(ms, zeroAsSubMs){
    if(window.QCore && typeof window.QCore.fmtDuration === 'function'){
      return window.QCore.fmtDuration(ms, { zeroAsSubMs: !!zeroAsSubMs, empty: '—' });
    }
    if(ms === undefined || ms === null || ms === '') return '—';
    const v = Number(ms);
    if(!isFinite(v) || v < 0) return '—';
    if(v === 0) return zeroAsSubMs ? '<1ms' : '0ms';
    if(v < 1) return '<1ms';
    const msRounded = Math.round(v);
    if(msRounded < 1000) return msRounded + 'ms';
    const secTenths = Math.round(v / 100);
    if(secTenths < 600) return (secTenths / 10).toFixed(1) + 's';
    const totalSec = Math.round(v / 1000);
    if(totalSec < 3600){
      const m = Math.floor(totalSec / 60);
      const s = totalSec % 60;
      return s > 0 ? (m + 'm ' + s + 's') : (m + 'm');
    }
    const totalMin = Math.round(v / 60000);
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return m > 0 ? (h + 'h ' + m + 'm') : (h + 'h');
  }

  function fmtLocalDate(ms){
    const d = new Date(ms);
    if(isNaN(d.getTime())) return '';
    const p = (n, w) => String(n).padStart(w || 2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
  }

  function b64UrlToUtf8(seg){
    let s = String(seg || '').replace(/-/g, '+').replace(/_/g, '/');
    while(s.length % 4) s += '=';
    const bin = atob(s);
    const bytes = new Uint8Array(bin.length);
    for(let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }

  function looksReadableText(str){
    if(!str || str.length < 2) return false;
    let bad = 0;
    for(let i = 0; i < str.length; i++){
      const c = str.charCodeAt(i);
      if(c === 0xfffd || (c < 0x20 && c !== 9 && c !== 10 && c !== 13)) bad++;
    }
    return bad / str.length < 0.05;
  }

  function isHtmlOrSvg(ct, body){
    const c = String(ct || '').toLowerCase();
    if(/text\/html|application\/xhtml\+xml|image\/svg\+xml/.test(c)) return true;
    const head = String(body || '').trimStart().slice(0, 200).toLowerCase();
    if(head.startsWith('<!doctype html') || head.startsWith('<html') || head.startsWith('<svg')) return true;
    return false;
  }

  // ==================== 3. 智能内联解码器（JWT / 时间戳 / Base64 / URL） ====================
  // 有界 LRU 缓存：同一会话的头/Cookie/JSON 树常含重复 Token 与编码值，复用解码结果免去逐行重复 atob/JSON.parse。
  const _SMART_DEC_CACHE_MAX = 256;
  const _SMART_DEC_CACHE_LEN = 8192;
  const _smartDecCache = new Map();
  if(window.QI18N && typeof window.QI18N.onChange === 'function'){
    window.QI18N.onChange(() => { _smartDecCache.clear(); });
  }

  function detectSmartDecodes(rawValue){
    const val = String(rawValue == null ? '' : rawValue).trim();
    if(!val || val.length > 32768) return [];
    const cacheable = val.length <= _SMART_DEC_CACHE_LEN;
    const langTag = (document.documentElement && document.documentElement.lang) || '';
    const cacheKey = cacheable ? (langTag + '\u0000' + val) : '';
    if(cacheable && _smartDecCache.has(cacheKey)){
      const entry = _smartDecCache.get(cacheKey);
      // JWT 过期状态随当前时钟变化：仅在尚未跨越 exp 时刻时直接命中缓存。
      if(!entry.expMs || entry.expired || Date.now() <= entry.expMs){
        _smartDecCache.delete(cacheKey);
        _smartDecCache.set(cacheKey, entry);
        return entry.res;
      }
      _smartDecCache.delete(cacheKey);
    }
    const results = [];
    let jwtExpMs = 0;
    let jwtExpired = false;

    const saveCache = (res) => {
      if(cacheable){
        _smartDecCache.set(cacheKey, { res, expMs: jwtExpMs, expired: jwtExpired });
        if(_smartDecCache.size > _SMART_DEC_CACHE_MAX){
          const oldest = _smartDecCache.keys().next().value;
          if(oldest !== undefined) _smartDecCache.delete(oldest);
        }
      }
      return res;
    };

    // 3.1 JWT（支持 Bearer 前缀或裸三段式）
    const jwtRaw = val.replace(/^Bearer\s+/i, '');
    if(/^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*$/.test(jwtRaw)){
      try{
        const parts = jwtRaw.split('.');
        const hdr = JSON.parse(b64UrlToUtf8(parts[0]));
        const pay = JSON.parse(b64UrlToUtf8(parts[1]));
        let expBadge = null;
        if(pay && typeof pay.exp === 'number'){
          const expMs = pay.exp * 1000;
          const expired = Date.now() > expMs;
          jwtExpMs = expMs;
          jwtExpired = expired;
          const expTime = fmtLocalDate(expMs).slice(0, 19);
          expBadge = {
            expired,
            text: expired ? QI18N.t('det.jwt_expired', { time: expTime }) : QI18N.t('det.jwt_valid_until', { time: expTime }),
          };
        }
        const text = '// Header\n' + JSON.stringify(hdr, null, 2) + '\n\n// Payload\n' + JSON.stringify(pay, null, 2);
        results.push({ kind: 'jwt', label: 'JWT', title: QI18N.t('det.jwt_decode_title'), text, badge: expBadge });
        return saveCache(results);
      }catch(_e){}
    }

    // 3.2 Unix 时间戳（10 位秒 / 13 位毫秒）
    if(/^\d{10}$/.test(val)){
      const sec = Number(val);
      if(sec >= 1000000000 && sec <= 4102444800){
        const ms = sec * 1000;
        results.push({
          kind: 'ts',
          label: QI18N.t('di.col_time'),
          title: QI18N.t('det.ts_sec_title'),
          text: QI18N.t('det.ts_detail', { local: fmtLocalDate(ms).slice(0, 19), utc: new Date(ms).toISOString() }),
        });
      }
    } else if(/^\d{13}$/.test(val)){
      const ms = Number(val);
      if(ms >= 1000000000000 && ms <= 4102444800000){
        results.push({
          kind: 'ts',
          label: QI18N.t('di.col_time'),
          title: QI18N.t('det.ts_ms_title'),
          text: QI18N.t('det.ts_detail', { local: fmtLocalDate(ms), utc: new Date(ms).toISOString() }),
        });
      }
    }

    // 3.3 URL 编码
    if(/%[0-9A-Fa-f]{2}/.test(val)){
      try{
        const dec = decodeURIComponent(val.replace(/\+/g, ' '));
        if(dec && dec !== val){
          let out = dec;
          try{
            const parsed = JSON.parse(dec);
            if(parsed && typeof parsed === 'object') out = JSON.stringify(parsed, null, 2);
          }catch(_e){}
          results.push({ kind: 'url', label: 'URL', title: QI18N.t('det.url_decode_title'), text: out });
        }
      }catch(_e){}
    }

    // 3.4 Base64（长度 >= 12，解码后为可读文本或 JSON）
    if(val.length >= 12 && val.length % 4 <= 2 && /^[A-Za-z0-9+/_-]+={0,2}$/.test(val) && !/^\d+$/.test(val)){
      try{
        const dec = b64UrlToUtf8(val);
        if(dec && dec !== val && looksReadableText(dec)){
          let out = dec;
          try{
            const parsed = JSON.parse(dec);
            if(parsed && typeof parsed === 'object') out = JSON.stringify(parsed, null, 2);
          }catch(_e){}
          results.push({ kind: 'b64', label: 'Base64', title: QI18N.t('det.b64_decode_title'), text: out });
        }
      }catch(_e){}
    }

    return saveCache(results);
  }

  function renderSmartChipsHTML(decodes){
    if(!decodes || !decodes.length) return '';
    return decodes.map((d, idx) =>
      `<button type="button" class="qd-dec-chip" data-qd-dec="${idx}" data-tip="${esc(QI18N.t('det.click_expand_decode', { title: d.title }))}">${esc(d.label)}</button>`
    ).join('');
  }

  let _decAnchorBtn = null;
  let _decActiveIdx = -1;
  let _popDismissBound = false;

  function closeDecodePopover(){
    const el = $id('qdDecodePopover');
    if(el) el.classList.remove('show');
    if(_decAnchorBtn){
      try{ _decAnchorBtn.classList.remove('active'); }catch(_e){}
      _decAnchorBtn = null;
    }
    _decActiveIdx = -1;
  }

  function closePopovers(scopeEl){
    if(scopeEl){
      if(!_decAnchorBtn || !_decAnchorBtn.isConnected || scopeEl.contains(_decAnchorBtn)){
        closeDecodePopover();
      }
      if(!_ipAnchorBtn || !_ipAnchorBtn.isConnected || scopeEl.contains(_ipAnchorBtn)){
        closeIpPopover();
      }
      return;
    }
    closeDecodePopover();
    closeIpPopover();
  }

  function hasOpenDetailPopover(){
    const dec = $id('qdDecodePopover');
    const ip = $id('qdIpPopover');
    return !!((dec && dec.classList.contains('show')) || (ip && ip.classList.contains('show')));
  }

  function inDetailPopover(target, path){
    const dec = $id('qdDecodePopover');
    if(dec && dec.classList.contains('show')){
      if((path && path.indexOf(dec) >= 0) || (target && dec.contains(target))) return true;
    }
    const ip = $id('qdIpPopover');
    if(ip && ip.classList.contains('show')){
      if((path && path.indexOf(ip) >= 0) || (target && ip.contains(target))) return true;
    }
    return false;
  }

  function bindDetailPopoverDismiss(){
    if(_popDismissBound) return;
    _popDismissBound = true;
    if(window.LAYER && typeof LAYER.reg === 'function'){
      LAYER.reg({
        id: 'qdDecodePopover',
        els: [() => $id('qdDecodePopover')],
        anchors: [() => _decAnchorBtn],
        close: () => closeDecodePopover()
      });
      LAYER.reg({
        id: 'qdIpPopover',
        els: [() => $id('qdIpPopover')],
        anchors: [() => _ipAnchorBtn],
        close: () => closeIpPopover()
      });
    }
  }

  function ensureDecodePopover(){
    let el = $id('qdDecodePopover');
    if(!el){
      el = document.createElement('div');
      el.id = 'qdDecodePopover';
      el.className = 'qd-dec-pop';
      el.setAttribute('role', 'dialog');
      el.setAttribute('aria-label', QI18N.t('det.smart_decode_aria'));
      document.body.appendChild(el);
    }
    bindDetailPopoverDismiss();
    return el;
  }

  function positionDecodePopover(el, anchor){
    if(!el || !anchor || !anchor.getBoundingClientRect) return;
    const r = anchor.getBoundingClientRect();
    const pw = Math.min(440, window.innerWidth - 16);
    el.style.width = pw + 'px';
    const ph = el.offsetHeight || 180;
    let left = Math.max(8, Math.min(r.left, window.innerWidth - pw - 8));
    let top = r.bottom + 6;
    if(top + ph > window.innerHeight - 8){
      const above = r.top - ph - 6;
      top = above >= 8 ? above : Math.max(8, window.innerHeight - ph - 8);
    }
    el.style.left = Math.round(left) + 'px';
    el.style.top = Math.round(top) + 'px';
  }

  function toggleSmartDecodeBox(btn, decodes){
    const idx = Number(btn.getAttribute('data-qd-dec') || 0);
    const item = decodes && decodes[idx];
    if(!item) return;
    const el = ensureDecodePopover();
    if(el.classList.contains('show') && _decAnchorBtn === btn && _decActiveIdx === idx){
      closeDecodePopover();
      return;
    }
    closeIpPopover();
    if(window.QKVOverlay) window.QKVOverlay.close(true);
    if(_decAnchorBtn && _decAnchorBtn !== btn){
      try{ _decAnchorBtn.classList.remove('active'); }catch(_e){}
    }
    _decAnchorBtn = btn;
    _decActiveIdx = idx;
    btn.classList.add('active');
    const badgeHtml = item.badge
      ? `<span class="qd-dec-tag ${item.badge.expired ? 'exp' : 'ok'}">${esc(item.badge.text)}</span>`
      : '';
    el.innerHTML =
      `<div class="qd-dec-head"><span class="qd-dec-title">${esc(item.title)} ${badgeHtml}</span>` +
      `<span class="qd-dec-acts">` +
        `<button type="button" class="qd-mini-btn" data-dec-copy="1" data-tip="${esc(QI18N.t('det.copy_decode_tip'))}">${ICONS.copy}</button>` +
        `<button type="button" class="qd-mini-btn" data-dec-close="1" data-tip="${esc(QI18N.t('common.close'))}" aria-label="${esc(QI18N.t('common.close'))}">${ICONS.close}</button>` +
      `</span></div>` +
      `<div class="qd-dec-body">${esc(item.text)}</div>`;
    el.querySelector('[data-dec-copy]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      clickCopy(e.currentTarget, item.text, QI18N.t('det.copied_decode'));
    });
    el.querySelector('[data-dec-close]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      closeDecodePopover();
    });
    el.classList.add('show');
    positionDecodePopover(el, btn);
    if(window.LAYER && typeof LAYER.sync === 'function') LAYER.sync();
  }

  // ==================== 4. 扁平总览（全量字段对齐 + 三段耗时瀑布图 + IP 查询浮窗） ====================
  function resolveFlowDurationMs(f){
    if(!f || f.pending) return null;
    if(typeof f.durationMs === 'number' && isFinite(f.durationMs) && f.durationMs >= 0){
      if(f.durationMs > 0) return f.durationMs;
      if(f.respEndMs > 0 && f.reqStartMs > 0 && f.respEndMs >= f.reqStartMs) return 0;
    }
    if(typeof f.duration === 'number' && isFinite(f.duration) && f.duration > 0) return f.duration;
    if(f.respEndMs > 0 && f.reqStartMs > 0 && f.respEndMs >= f.reqStartMs) return f.respEndMs - f.reqStartMs;
    return null;
  }

  function buildTimingWaterfall(f){
    if(!f || f.pending) return '';
    const reqStart = Number(f.reqStartMs || 0);
    const reqEnd = Number(f.reqEndMs || 0);
    const respStart = Number(f.respStartMs || 0);
    const respEnd = Number(f.respEndMs || 0);
    const totalVal = resolveFlowDurationMs(f);
    const total = totalVal != null ? Number(totalVal) : 0;
    if(!total || total <= 0) return '';

    const hasRespSplit = reqStart > 0 && respStart >= reqStart && respEnd >= respStart && (respEnd - reqStart) > 0;
    const hasSendSplit = hasRespSplit && reqEnd >= reqStart && reqEnd <= respStart;
    const denom = hasRespSplit ? Math.max(1, respEnd - reqStart) : total;

    const rows = [];
    if(hasRespSplit){
      let cursor = 0;
      if(hasSendSplit && (reqEnd - reqStart) > 0){
        const sendMs = reqEnd - reqStart;
        const sendPct = Math.min(100, (sendMs / denom) * 100);
        rows.push(
          `<div class="qd-wf-row"><span class="qd-wf-label">${esc(QI18N.t('det.wf_send'))}</span>` +
          `<div class="qd-wf-track"><div class="qd-wf-bar send" style="left:0%;width:${sendPct.toFixed(2)}%"></div></div>` + // ssot-allow: 动态瀑布条宽度
          `<span class="qd-wf-val">${fmtDuration(sendMs, true)}</span></div>`
        );
        cursor = sendPct;
      }
      const ttfbBase = hasSendSplit ? reqEnd : reqStart;
      const ttfb = Math.max(0, respStart - ttfbBase);
      const ttfbPct = Math.min(100 - cursor, (ttfb / denom) * 100);
      rows.push(
        `<div class="qd-wf-row"><span class="qd-wf-label">${esc(QI18N.t('det.wf_ttfb'))}</span>` +
        `<div class="qd-wf-track"><div class="qd-wf-bar ttfb" style="left:${cursor.toFixed(2)}%;width:${ttfbPct.toFixed(2)}%"></div></div>` + // ssot-allow: 动态瀑布条位置与宽度
        `<span class="qd-wf-val">${fmtDuration(ttfb, true)}</span></div>`
      );
      cursor += ttfbPct;

      const dl = Math.max(0, respEnd - respStart);
      const dlPct = Math.min(100 - cursor, (dl / denom) * 100);
      rows.push(
        `<div class="qd-wf-row"><span class="qd-wf-label">${esc(QI18N.t('det.wf_download'))}</span>` +
        `<div class="qd-wf-track"><div class="qd-wf-bar dl" style="left:${cursor.toFixed(2)}%;width:${dlPct.toFixed(2)}%"></div></div>` + // ssot-allow: 动态瀑布条位置与宽度
        `<span class="qd-wf-val">${fmtDuration(dl, true)}</span></div>`
      );
    }
    rows.push(
      `<div class="qd-wf-row"><span class="qd-wf-label">${esc(QI18N.t('det.wf_total'))}</span>` +
      `<div class="qd-wf-track"><div class="qd-wf-bar total"></div></div>` +
      `<span class="qd-wf-val">${fmtDuration(total, true)}</span></div>`
    );

    return `<div class="conn-head" id="timingHead"><span>${esc(QI18N.t('det.wf_head', { dur: fmtDuration(total, true) }))}</span><span class="cv">▾</span></div>` +
      `<div id="timingBody"><div class="qd-timing">${rows.join('')}</div></div>`;
  }

  function formatOverviewSize(hdrSize, bodySize, totalFallback, textFallback){
    const h = typeof hdrSize === 'number' && hdrSize >= 0 ? hdrSize : null;
    const b = typeof bodySize === 'number' && bodySize >= 0 ? bodySize : null;
    if(h != null && b != null && (h > 0 || b > 0)){
      return QI18N.t('det.size_split', { total: fmtBytesCompact(h + b), hdr: fmtBytesCompact(h), body: fmtBytesCompact(b) });
    }
    if(typeof totalFallback === 'number' && totalFallback >= 0){
      return fmtBytesCompact(totalFallback);
    }
    if(textFallback){
      return fmtBytesCompact(new TextEncoder().encode(textFallback).length);
    }
    return '0 B';
  }

  function resolveKeepAliveText(f){
    if(typeof f.keepAlive === 'boolean') return f.keepAlive ? 'true' : 'false';
    const hv = typeof headerVal === 'function'
      ? (headerVal(f.respHeaders, 'connection') || headerVal(f.reqHeaders, 'connection') || '')
      : '';
    const low = String(hv).toLowerCase();
    if(low.includes('close')) return 'false';
    if(low.includes('keep-alive')) return 'true';
    const proto = String(f.protocol || '').toUpperCase();
    if(proto.includes('HTTP/2') || proto.includes('H2') || proto.includes('HTTP/3')) return 'true';
    if(proto.includes('HTTP/1.1') && !f.pending && f.statusCode > 0) return 'true';
    if(proto.includes('HTTP/1.0')) return 'false';
    return '-';
  }

  function renderKVRowsForCard(pairs){
    return `<table class="ov-table"><tbody>` +
      pairs.map(([k, v, opt], i) => {
        const o = opt || {};
        const raw = String(v == null || v === '' ? '-' : v);
        const displayHtml = o.html != null ? o.html : esc(raw);
        const copyVal = o.copyText != null ? String(o.copyText) : raw;
        const valCls = o.cls ? (' ' + o.cls) : '';
        return `<tr data-ov-row="${i}">` +
          `<td class="ovk" data-ov-cell="k" data-ov-raw="${esc(k)}">${esc(k)}</td>` +
          `<td class="ovv${valCls}" data-ov-cell="v" data-ov-raw="${esc(copyVal)}">` +
            `<span class="qd-v-txt">${displayHtml}</span>` +
            (copyVal && copyVal !== '-' ? `<span class="qd-row-acts"><button type="button" class="qd-mini-btn" data-ov-copy="${esc(copyVal)}" data-tip="${esc(QI18N.t('bc.copy_value'))}">${ICONS.copy}</button><button type="button" class="qd-mini-btn" data-ov-copy-line="${esc(k + ': ' + copyVal)}" data-tip="${esc(QI18N.t('df.copy_line'))}">${ICONS.text}</button></span>` : '') +
          `</td></tr>`;
      }).join('') + `</tbody></table>`;
  }

  // ---------- 服务器 IP 查询轻浮窗卡片（非阻塞点外部自动收起） ----------
  const _ipCache = new Map();
  let _ipAnchorBtn = null;
  let _ipReqSeq = 0;

  function closeIpPopover(){
    _ipReqSeq++;
    const el = $id('qdIpPopover');
    if(el) el.classList.remove('show');
    _ipAnchorBtn = null;
  }

  function ensureIpPopover(){
    let el = $id('qdIpPopover');
    if(!el){
      el = document.createElement('div');
      el.id = 'qdIpPopover';
      el.setAttribute('role', 'dialog');
      el.setAttribute('aria-label', QI18N.t('det.ip_aria'));
      document.body.appendChild(el);
    }
    bindDetailPopoverDismiss();
    return el;
  }

  function positionIpPopover(el, anchor){
    if(!el || !anchor || !anchor.getBoundingClientRect) return;
    const r = anchor.getBoundingClientRect();
    const pw = Math.min(340, window.innerWidth - 16);
    el.style.width = pw + 'px';
    const ph = el.offsetHeight || 220;
    let left = Math.max(8, Math.min(r.left, window.innerWidth - pw - 8));
    let top = r.bottom + 6;
    if(top + ph > window.innerHeight - 8){
      const above = r.top - ph - 6;
      top = above >= 8 ? above : Math.max(8, window.innerHeight - ph - 8);
    }
    el.style.left = Math.round(left) + 'px';
    el.style.top = Math.round(top) + 'px';
  }

  function renderIpPopoverBody(el, ip, port, data, errMsg, anchor){
    const info = (data && data.info) || {};
    const titleText = port ? `${ip}:${port}` : ip;
    const scopeText = info.scope || '';
    const isPriv = !!info.isPrivate;

    let bodyHtml = '';
    if(!data && !errMsg){
      bodyHtml = `<div class="qd-ip-loading">${esc(QI18N.t('det.ip_loading'))}</div>`;
    } else if(errMsg){
      bodyHtml = `<div class="qd-ip-note"><span>${esc(QI18N.t('det.ip_fail_msg', { msg: errMsg }))}</span><button type="button" class="btn sm" data-ip-retry="1">${esc(QI18N.t('fv.retry'))}</button></div>`;
    } else {
      const rows = [];
      if(info.version || info.scope){
        rows.push([QI18N.t('re2.col_type'), [info.version, info.scope].filter(Boolean).join(' · ')]);
      }
      if(info.location){
        rows.push([QI18N.t('det.ip_loc'), info.location]);
      }
      if(info.isp){
        rows.push([QI18N.t('det.ip_isp'), info.isp]);
      }
      if(info.org && info.org !== info.isp){
        rows.push([QI18N.t('det.ip_org'), info.org]);
      }
      if(info.asn){
        rows.push(['ASN', info.asn]);
      }
      if(info.ptr && info.ptr.length){
        rows.push([QI18N.t('det.ip_ptr'), info.ptr.join(', ')]);
      }
      if(port){
        rows.push([QI18N.t('det.ip_port'), String(port)]);
      }
      bodyHtml = rows.map(([k, v]) =>
        `<div class="qd-ip-row"><span class="qd-ip-k">${esc(k)}</span><span class="qd-ip-v">${esc(v)}</span></div>`
      ).join('');
      if(data.note){
        const retryBtn = (info.geoSource === 'local' && !isPriv)
          ? `<button type="button" class="btn sm" data-ip-retry="1">${esc(QI18N.t('fv.retry'))}</button>` : '';
        bodyHtml += `<div class="qd-ip-note"><span>${esc(data.note)}</span>${retryBtn}</div>`;
      }
    }

    const summaryLines = [`IP: ${titleText}`];
    if(info.version || info.scope) summaryLines.push(`${QI18N.t('re2.col_type')}: ${[info.version, info.scope].filter(Boolean).join(' · ')}`);
    if(info.location) summaryLines.push(`${QI18N.t('det.ip_loc')}: ${info.location}`);
    if(info.isp) summaryLines.push(`${QI18N.t('det.ip_isp')}: ${info.isp}`);
    if(info.org && info.org !== info.isp) summaryLines.push(`${QI18N.t('det.ip_org')}: ${info.org}`);
    if(info.asn) summaryLines.push(`ASN: ${info.asn}`);
    if(info.ptr && info.ptr.length) summaryLines.push(`PTR: ${info.ptr.join(', ')}`);

    el.innerHTML =
      `<div class="qd-ip-head">` +
        `<span class="qd-ip-title">${esc(titleText)}</span>` +
        (scopeText ? `<span class="qd-ip-scope${isPriv ? ' priv' : ''}">${esc(scopeText)}</span>` : '') +
        `<button type="button" class="qd-ip-close" data-ip-close="1" data-tip="${esc(QI18N.t('common.close'))}" aria-label="${esc(QI18N.t('common.close'))}">${ICONS.close}</button>` +
      `</div>` +
      `<div class="qd-ip-body">${bodyHtml}</div>` +
      `<div class="qd-ip-foot">` +
        `<button type="button" class="btn sm" data-ip-cp="ip">${esc(QI18N.t('det.ip_copy'))}</button>` +
        `<button type="button" class="btn sm" data-ip-cp="all">${esc(QI18N.t('det.ip_copy_all'))}</button>` +
        `<button type="button" class="btn sm qd-ip-win" data-ip-win="1">${esc(QI18N.t('det.ip_open_win'))}</button>` +
      `</div>`;

    el.querySelector('[data-ip-close]')?.addEventListener('click', () => {
      closeIpPopover();
    });
    el.querySelector('[data-ip-cp="ip"]')?.addEventListener('click', (e) => {
      clickCopy(e.currentTarget, ip, QI18N.t('det.ip_copied'));
    });
    el.querySelector('[data-ip-cp="all"]')?.addEventListener('click', (e) => {
      clickCopy(e.currentTarget, summaryLines.join('\n'), QI18N.t('det.ip_info_copied'));
    });
    el.querySelector('[data-ip-win]')?.addEventListener('click', () => {
      closeIpPopover();
      if(typeof openToolWindow === 'function') openToolWindow('ipquery', ip);
    });
    el.querySelector('[data-ip-retry]')?.addEventListener('click', () => {
      _ipCache.delete(ip);
      openIpPopover(anchor, ip, port, true);
    });
    if(anchor && anchor.isConnected) positionIpPopover(el, anchor);
  }

  async function openIpPopover(anchor, ip, port, forceRefresh){
    if(!ip) return;
    const el = ensureIpPopover();
    if(!forceRefresh && el.classList.contains('show') && _ipAnchorBtn === anchor){
      closeIpPopover();
      return;
    }
    closeDecodePopover();
    if(window.QKVOverlay) window.QKVOverlay.close(true);
    _ipAnchorBtn = anchor || null;
    const seq = ++_ipReqSeq;
    const cached = !forceRefresh ? _ipCache.get(ip) : null;
    if(cached){
      _ipCache.delete(ip);
      _ipCache.set(ip, cached);
      renderIpPopoverBody(el, ip, port, cached, '', anchor);
      el.classList.add('show');
      positionIpPopover(el, anchor);
      if(window.LAYER && typeof LAYER.sync === 'function') LAYER.sync();
      return;
    }

    renderIpPopoverBody(el, ip, port, null, '', anchor);
    el.classList.add('show');
    positionIpPopover(el, anchor);
    if(window.LAYER && typeof LAYER.sync === 'function') LAYER.sync();

    try{
      const base = (typeof CORE === 'string' ? CORE : '');
      const url = `${base}/api/ipquery?q=${encodeURIComponent(ip)}&brief=1${forceRefresh ? '&nocache=1' : ''}`;
      const r = await coreFetch(url, { cache: 'no-store' });
      if(!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      if(seq !== _ipReqSeq || !el.classList.contains('show')) return;
      if(!j || !j.ok){
        renderIpPopoverBody(el, ip, port, null, (j && j.error) || QI18N.t('det.ip_fail'), anchor);
      } else {
        _ipCache.delete(ip);
        _ipCache.set(ip, j);
        while(_ipCache.size > 500){
          const oldestIp = _ipCache.keys().next().value;
          if(oldestIp === undefined) break;
          _ipCache.delete(oldestIp);
        }
        renderIpPopoverBody(el, ip, port, j, '', anchor);
      }
    }catch(err){
      if(seq !== _ipReqSeq || !el.classList.contains('show')) return;
      renderIpPopoverBody(el, ip, port, null, coreErrText(err), anchor);
    }
  }

  function normalizeAutoBypassHost(raw){
    let s = String(raw || '').trim().toLowerCase();
    if(!s || s === '-') return '';
    if(s.charAt(0) === '['){
      const end = s.indexOf(']');
      if(end > 0) return s.slice(1, end);
    }
    const colon = s.lastIndexOf(':');
    if(colon > 0 && s.indexOf(':') === colon) s = s.slice(0, colon);
    return s;
  }

  function resolveAutoBypassBannerInfo(f){
    if(!f || f.tunnel !== true) return null;
    const statusText = String(f.statusText || '');
    const errText = String(f.error || '');
    const lowStatus = statusText.toLowerCase();
    const lowErr = errText.toLowerCase();
    const isAutoBypass = statusText.indexOf('自动绕行') >= 0 || lowStatus.indexOf('auto-bypass') >= 0 || lowStatus.indexOf('auto bypass') >= 0; // i18n-ignore: status match
    const isCertOrFail = errText.indexOf('临时绕行') >= 0 // i18n-ignore: status match
      || errText.indexOf('证书被客户端拒认') >= 0 // i18n-ignore: status match
      || errText.indexOf('TLS 握手') >= 0 // i18n-ignore: status match
      || statusText.indexOf('临时绕行') >= 0 // i18n-ignore: status match
      || lowErr.indexOf('temporary bypass') >= 0
      || lowErr.indexOf('certificate rejected') >= 0
      || lowErr.indexOf('tls handshake') >= 0
      || lowStatus.indexOf('temporary bypass') >= 0;
    if(!isAutoBypass && !isCertOrFail) return null;
    let rawHost = (f.tls && f.tls.serverName) || f.host || '';
    if(!rawHost){
      const u = typeof flowURL === 'function' ? flowURL(f) : (f.url || '');
      if(u){
        try{ rawHost = new URL(u).hostname || ''; }catch(_e){}
      }
    }
    const host = normalizeAutoBypassHost(rawHost);
    if(!host) return null;
    return {
      host: host,
      isAutoBypass: isAutoBypass,
      summary: isAutoBypass
        ? QI18N.t('det.ab_summary_bypassed', { host: host })
        : QI18N.t('det.ab_summary_failed', { host: host })
    };
  }

  function findAutoBypassMatch(items, host){
    if(!Array.isArray(items) || !host) return null;
    const h = String(host).toLowerCase();
    for(let i = 0; i < items.length; i++){
      const it = items[i];
      const ih = String((it && it.host) || '').toLowerCase();
      if(ih === h) return it;
    }
    for(let i = 0; i < items.length; i++){
      const it = items[i];
      const ih = String((it && it.host) || '').toLowerCase();
      if(ih.indexOf('*.') === 0 && h.endsWith(ih.slice(1))) return it;
    }
    return null;
  }

  function abIconHtml(name, cls){
    const c = cls ? ' ' + cls : '';
    return `<svg class="qi${c}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><use href="/web/icons/sprite.svg#${name}"/></svg>`;
  }

  let _abChipInfo = null;
  let _abPopLayerBound = false;

  function ensureAutoBypassChip(){
    let chip = document.getElementById('reqAutoBypassChip');
    if(chip) return chip;
    const host = document.querySelector('#reqTabs .det-badges');
    if(!host) return null;
    chip = document.createElement('button');
    chip.type = 'button';
    chip.id = 'reqAutoBypassChip';
    chip.className = 'qd-status-chip';
    chip.hidden = true;
    chip.setAttribute('aria-haspopup', 'dialog');
    chip.setAttribute('aria-expanded', 'false');
    chip.onclick = (e) => {
      e.stopPropagation();
      openAutoBypassPopover(chip);
    };
    host.insertBefore(chip, host.firstChild);
    return chip;
  }

  function closeAutoBypassPopover(){
    const pop = document.getElementById('qdAutoBypassPopover');
    if(pop) pop.classList.remove('show');
    const chip = document.getElementById('reqAutoBypassChip');
    if(chip){
      chip.classList.remove('active');
      chip.setAttribute('aria-expanded', 'false');
    }
  }

  function ensureAutoBypassPopover(){
    let pop = document.getElementById('qdAutoBypassPopover');
    if(!pop){
      pop = document.createElement('div');
      pop.id = 'qdAutoBypassPopover';
      pop.className = 'qd-st-pop';
      pop.setAttribute('role', 'dialog');
      pop.setAttribute('data-sel-scope', 'det-ab-pop');
      pop.addEventListener('click', onAutoBypassPopClick);
      document.body.appendChild(pop);
    }
    if(!_abPopLayerBound && window.LAYER && typeof LAYER.reg === 'function'){
      _abPopLayerBound = true;
      LAYER.reg({
        id: 'qdAutoBypassPopover',
        els: [() => document.getElementById('qdAutoBypassPopover')],
        anchors: [() => document.getElementById('reqAutoBypassChip')],
        close: closeAutoBypassPopover
      });
    }
    return pop;
  }

  async function onAutoBypassPopClick(e){
    const btn = e.target && e.target.closest ? e.target.closest('[data-det-ab]') : null;
    if(!btn) return;
    if(btn.disabled || btn.getAttribute('aria-disabled') === 'true') return;
    const pop = document.getElementById('qdAutoBypassPopover');
    if(!pop) return;
    const act = btn.getAttribute('data-det-ab');
    if(act === 'close'){
      closeAutoBypassPopover();
      return;
    }
    if(act === 'settings'){
      closeAutoBypassPopover();
      try{ localStorage.setItem('qing_open_ssl_tab', 'autobypass:' + Date.now()); }catch(_e){}
      if(typeof openSSLWindowIfSupported === 'function'){
        openSSLWindowIfSupported();
      }else if(typeof window.openSSLWindow === 'function'){
        try{ window.openSSLWindow(); }catch(_e){}
      }else if(typeof toast === 'function'){
        toast(QI18N.t('det.ab_no_ssl_win'));
      }
      return;
    }
    if(pop.dataset.busy === '1') return;
    const host = pop.getAttribute('data-ab-host') || '';
    const matchedHost = pop.dataset.matchedHost || '';
    if(!host || typeof CORE === 'undefined') return;
    pop.dataset.busy = '1';
    try{
      const cip = pop.getAttribute('data-ab-cip') || '';
      const devId = pop.dataset.matchedDev || '';
      if(act === 'promote'){
        const targetHost = matchedHost || host;
        const body = { action: 'promote', host: targetHost };
        if(devId) body.deviceId = devId;
        await coreRequestJson('/api/sslproxying/autobypass', {
          method: 'POST',
          body: JSON.stringify(body)
        });
        if(typeof toast === 'function') toast(QI18N.t('det.ab_promoted', { host: targetHost }));
        await refreshAutoBypassPopover(pop);
      }else if(act === 'remove'){
        // 带 deviceId（或本次会话 clientIp）只移出这台设备的条目；否则按域名移除全部设备。
        // 必须走统一请求层：无 body 的 DELETE 漏 Content-Type 会被内核 csrfGuard 判 415。
        const devQuery = devId
          ? '&deviceId=' + encodeURIComponent(devId)
          : (cip ? '&clientIp=' + encodeURIComponent(cip) : '');
        await coreRequestJson(CORE + '/api/sslproxying/autobypass?host=' + encodeURIComponent(host) + '&match=1' + devQuery, {
          method: 'DELETE'
        });
        if(typeof toast === 'function') toast(QI18N.t('det.ab_removed'));
        await refreshAutoBypassPopover(pop);
      }
    }catch(err){
      if(typeof toast === 'function') toast(QI18N.t('det.op_fail', { msg: coreErrText(err) }));
    }finally{
      delete pop.dataset.busy;
    }
  }

  function renderAutoBypassPopoverContent(pop, info){
    const lvl = info.isAutoBypass ? 'info' : 'warn';
    const iconName = info.isAutoBypass ? 'ic_capture_ssl_proxying' : 'ic_warning';
    const title = QI18N.t(info.isAutoBypass ? 'det.ab_badge_auto' : 'det.ab_badge_cert');
    pop.setAttribute('aria-label', title);
    pop.setAttribute('data-ab-host', info.host);
    pop.setAttribute('data-ab-mode', info.isAutoBypass ? 'bypassed' : 'failed');
    pop.setAttribute('data-ab-cip', info.clientIP || '');
    delete pop.dataset.matchedHost;
    delete pop.dataset.matchedDev;
    pop.innerHTML =
      `<div class="qd-st-head">` +
        `<span class="qd-st-title ${lvl}">${abIconHtml(iconName, 'qd-st-ico')}<span>${esc(title)}</span></span>` +
        `<span class="qd-st-head-acts">` +
          `<button type="button" class="qd-ip-close" data-det-ab="close" data-tip="${esc(QI18N.t('common.close'))}" data-tip-always="1">${abIconHtml('ic_close')}</button>` +
        `</span>` +
      `</div>` +
      `<div class="qd-st-body">` +
        `<div class="qd-st-item ${lvl}">` +
          `<span class="qd-st-dot"></span>` +
          `<div class="qd-st-item-body" data-ab-text>${esc(info.summary)}</div>` +
        `</div>` +
      `</div>` +
      `<div class="qd-st-foot">` +
        `<button type="button" class="btn sm ghost" data-det-ab="settings">${esc(QI18N.t('det.ab_btn_settings'))}</button>` +
        `<button type="button" class="btn sm" data-det-ab="remove">${esc(QI18N.t('det.ab_btn_remove'))}</button>` +
        `<button type="button" class="btn sm primary" data-det-ab="promote">${esc(QI18N.t('det.ab_btn_promote'))}</button>` +
      `</div>`;
  }

  function openAutoBypassPopover(anchor){
    if(!_abChipInfo || !anchor){ closeAutoBypassPopover(); return; }
    const existing = document.getElementById('qdAutoBypassPopover');
    if(existing && existing.classList.contains('show')){
      closeAutoBypassPopover();
      return;
    }
    const pop = ensureAutoBypassPopover();
    renderAutoBypassPopoverContent(pop, _abChipInfo);
    pop.classList.add('show');
    anchor.classList.add('active');
    anchor.setAttribute('aria-expanded', 'true');

    const rect = anchor.getBoundingClientRect();
    const pw = pop.offsetWidth || 368;
    const x = Math.max(8, rect.right - pw);
    const y = rect.bottom + 6;
    if(window.QUI && typeof QUI.placeMenu === 'function'){
      QUI.placeMenu(pop, x, y, 8);
    } else {
      pop.style.left = Math.min(x, Math.max(8, window.innerWidth - pw - 8)) + 'px';
      pop.style.top = Math.min(y, Math.max(8, window.innerHeight - (pop.offsetHeight || 160) - 8)) + 'px';
    }
    if(window.LAYER && typeof LAYER.sync === 'function') LAYER.sync();
    refreshAutoBypassPopover(pop);
  }

  async function refreshAutoBypassPopover(pop){
    if(!pop || !pop.isConnected || typeof CORE === 'undefined') return;
    const host = pop.getAttribute('data-ab-host') || '';
    const mode = pop.getAttribute('data-ab-mode') || 'bypassed';
    if(!host) return;
    // 条目按「设备 + 域名」记录：优先用已定位到的 deviceId，其次用本次会话的 clientIp。
    const cip = pop.getAttribute('data-ab-cip') || '';
    const knownDev = pop.dataset.matchedDev || '';
    let qs = '?host=' + encodeURIComponent(host);
    if(knownDev) qs += '&deviceId=' + encodeURIComponent(knownDev);
    else if(cip) qs += '&clientIp=' + encodeURIComponent(cip);
    try{
      const d = await coreRequestJson('/api/sslproxying/autobypass' + qs, { cache: 'no-store' });
      if(!pop.isConnected || pop.getAttribute('data-ab-host') !== host) return;
      const hasMatchedField = !!(d && typeof d === 'object' && Object.prototype.hasOwnProperty.call(d, 'matched'));
      const matched = (hasMatchedField || knownDev || cip)
        ? ((d && d.matched && typeof d.matched === 'object') ? d.matched : null)
        : findAutoBypassMatch(d && d.items, host);
      const matchedHost = matched ? String(matched.host || '') : '';
      pop.dataset.matchedHost = matchedHost;
      pop.dataset.matchedDev = matched && matched.deviceId ? String(matched.deviceId) : '';
      const textEl = pop.querySelector('[data-ab-text]');
      const removeBtn = pop.querySelector('[data-det-ab="remove"]');
      let msg = '';
      if(matched){
        if(matchedHost && matchedHost !== host){
          msg = mode === 'bypassed'
            ? QI18N.t('det.ab_summary_bypassed_rule', { rule: matchedHost })
            : QI18N.t('det.ab_summary_failed_rule', { rule: matchedHost });
        }else{
          const hDisp = matchedHost || host;
          msg = mode === 'bypassed'
            ? QI18N.t('det.ab_summary_bypassed', { host: hDisp })
            : QI18N.t('det.ab_summary_failed', { host: hDisp });
        }
      }else{
        msg = QI18N.t('det.ab_not_in_table', { host: host });
      }
      if(textEl) textEl.textContent = msg;
      if(removeBtn && typeof setBtnDisabled === 'function'){
        setBtnDisabled(removeBtn, !matched, matched ? '' : QI18N.t('det.ab_not_in_table_tip'));
      }
      const chip = document.getElementById('reqAutoBypassChip');
      if(chip && _abChipInfo && _abChipInfo.host === host){
        chip.setAttribute('data-tip', msg);
      }
    }catch(_e){}
  }

  function syncAutoBypassChip(f){
    const raw = resolveAutoBypassBannerInfo(f);
    _abChipInfo = raw ? Object.assign({ clientIP: (f && f.clientIP) || '' }, raw) : null;
    const chip = ensureAutoBypassChip();
    if(!chip) return;
    if(!_abChipInfo){
      chip.hidden = true;
      chip.className = 'qd-status-chip';
      chip.innerHTML = '';
      chip.removeAttribute('data-tip');
      chip.removeAttribute('data-tip-always');
      chip.setAttribute('aria-expanded', 'false');
      closeAutoBypassPopover();
      return;
    }
    const isAuto = _abChipInfo.isAutoBypass;
    const label = QI18N.t(isAuto ? 'det.ab_badge_auto' : 'det.ab_badge_cert');
    const iconName = isAuto ? 'ic_capture_ssl_proxying' : 'ic_warning';
    const pop = document.getElementById('qdAutoBypassPopover');
    const popOpen = !!(pop && pop.classList.contains('show'));
    chip.hidden = false;
    chip.className = 'qd-status-chip' + (isAuto ? ' info' : '') + (popOpen ? ' active' : '');
    chip.innerHTML = abIconHtml(iconName, 'qd-sc-ico') + '<span class="qd-sc-txt">' + esc(label) + '</span>';
    chip.setAttribute('data-tip', _abChipInfo.summary);
    chip.setAttribute('data-tip-always', '1');
    if(popOpen){
      renderAutoBypassPopoverContent(pop, _abChipInfo);
      refreshAutoBypassPopover(pop);
    }
  }

  function renderOverviewNew(f){
    const rawUrl = typeof flowURL === 'function' ? flowURL(f) : (f.url || '');
    const url = f.isWebSocket ? String(rawUrl).replace(/^http/i, 'ws') : rawUrl;
    const code = f.statusCode;
    let statusHtml = '-';
    let statusCopy = '-';
    if(f.pending){
      statusHtml = esc(QI18N.t('flow.status_pending'));
      statusCopy = QI18N.t('flow.status_pending');
    } else if(code > 0){
      const reason = typeof statusReasonText === 'function' ? statusReasonText(code, f.statusText) : String(f.statusText || '').replace(/^\d+\s+/, '');
      statusCopy = `${code}${reason ? ' ' + reason : ''}`;
      const cls = typeof statusClassFor === 'function' ? statusClassFor(f) : '';
      statusHtml = `<span class="${esc(cls)}">${esc(statusCopy)}</span>`;
    } else if(f.error){
      statusHtml = `<span class="s5">Failed</span>`;
      statusCopy = 'Failed';
    }

    const method = f.method || '-';
    const proto = f.protocol || '-';
    let host = f.host || '';
    if(!host && rawUrl){
      try{ host = new URL(rawUrl).host; }catch(_e){}
    }
    host = host || '-';

    let serverHtml = '-';
    let serverCopy = '-';
    if(f.serverIP){
      const portStr = f.serverPort ? (':' + f.serverPort) : '';
      serverCopy = f.serverIP + portStr;
      serverHtml = `<button type="button" class="qd-ip-link" data-ip-query="${esc(f.serverIP)}" data-ip-port="${esc(f.serverPort || '')}" data-tip="${esc(QI18N.t('det.ip_query_tip'))}">${esc(f.serverIP)}</button>` +
        (portStr ? `<span class="qd-ip-port">${esc(portStr)}</span>` : '');
    } else if(f.serverPort){
      serverCopy = '-:' + f.serverPort;
      serverHtml = esc(serverCopy);
    }

    let appHtml = '-';
    let appCopy = '-';
    if(typeof flowApp === 'function'){
      const a = flowApp(f);
      if(a && a.value){
        appCopy = a.pkg && a.label !== a.value ? `${a.label} (${a.value})` : a.label;
        const icoHtml = (typeof appIconSlotHTML === 'function')
          ? appIconSlotHTML(a.value, a.pkg, 'qd-app-islot', 'qd-app-ico')
          : '';
        appHtml = `<span class="qd-app-cell">${icoHtml}<span>${esc(appCopy)}</span></span>`;
      }
    } else if(f.appName || f.appPackage){
      appCopy = f.appName || f.appPackage;
      appHtml = esc(appCopy);
    }

    const durMs = resolveFlowDurationMs(f);
    const durText = f.pending ? QI18N.t('flow.status_pending') : fmtDuration(durMs, f.respEndMs >= f.reqStartMs && f.reqStartMs > 0);

    const respCt = f.respContentType || (typeof headerVal === 'function' ? headerVal(f.respHeaders, 'content-type') : '') || '';
    const reqCt = f.reqContentType || (typeof headerVal === 'function' ? headerVal(f.reqHeaders, 'content-type') : '') || '';
    const ctText = respCt || (reqCt ? QI18N.t('det.ct_req_suffix', { ct: reqCt }) : '-');

    const reqSizeText = formatOverviewSize(f.reqHeadersSize, f.reqBodySize, f.reqSize, f.reqBody);
    const respSizeText = f.pending ? '-' : formatOverviewSize(f.respHeadersSize, f.respBodySize, f.respSize, f.respBody);
    const devDisp = (typeof flowDevice === 'function') ? flowDevice(f) : (f.deviceName || '-');
    const originDisp = (typeof flowOriginLabel === 'function') ? flowOriginLabel(f) : (f.origin === 'ai-local' ? QI18N.t('fc.origin_ai_local') : (f.origin === 'ai-driven' ? QI18N.t('fc.origin_ai_driven') : QI18N.t('fc.origin_user')));
    const wsUp = QI18N.t('ds.ws_upgraded');

    const basicRows = [
      [QI18N.t('col.status'), statusCopy, { html: statusHtml, copyText: statusCopy }],
      ...(f.error ? [[QI18N.t('det.ov_err_reason'), f.error, { cls: 's5' }]] : []),
      [QI18N.t('fl.find_method'), method, { html: method !== '-' ? `<span class="method-${esc(method)}">${esc(method)}</span>` : '-', copyText: method }],
      [QI18N.t('col.proto'), proto],
      [QI18N.t('col.host'), host],
      [QI18N.t('det.ov_server_ip'), serverCopy, { html: serverHtml, copyText: serverCopy }],
      [QI18N.t('det.ov_src_app'), appCopy, { html: appHtml, copyText: appCopy }],
      [QI18N.t('det.ov_src_dev'), devDisp || '-'],
      ...(f.clientModel ? [[QI18N.t('fc.device_model'), f.clientModel]] : []),
      [QI18N.t('rr.rd_dur'), durText],
      [QI18N.t('ms.content_type'), ctText],
      [QI18N.t('fa.tab_req_size'), reqSizeText],
      [QI18N.t('fa.tab_resp_size'), respSizeText],
      ['Keep-Alive', resolveKeepAliveText(f)],
      ...(f.isWebSocket ? [['WebSocket', wsUp, { html: `<span class="ws-ok">${esc(wsUp)}</span>`, copyText: wsUp }]] : []),
      ...(f.gatewayAction ? [[QI18N.t('rule.label.gateway'), typeof gwActionText === 'function' ? gwActionText(f) : f.gatewayAction]] : []),
      ...(f.tunnel ? [[QI18N.t('det.ov_tunnel'), QI18N.t('det.ov_tunnel_val')]] : []),
      ...(f.replay ? [[QI18N.t('fc.replay'), QI18N.t('det.ov_replay_val')]] : []),
      ...(f.remark ? [[QI18N.t('fl.find_note'), f.remark]] : []),
      [QI18N.t('ds.ov_initiator'), originDisp],
      [QI18N.t('ds.ov_proxy_proto'), f.proxyProto || f.scheme || '-'],
    ];

    const fmtT = (ms) => (ms > 0 && typeof fmtTimeMs === 'function') ? fmtTimeMs(ms) : '-';
    const startTs = f.reqStartMs || (f.time && Date.parse(f.time)) || 0;
    const clientDisp = f.clientAddr || (f.clientIP ? (f.clientIP + (f.clientPort ? ':' + f.clientPort : '')) : '-');
    const connRows = [
      ['ID', f.id || '-'],
      [QI18N.t('di.col_time'), fmtT(startTs)],
      ...(f.streamId > 0 ? [[QI18N.t('ds.ov_stream'), String(f.streamId)]] : []),
      ...(f.connId > 0 ? [[QI18N.t('det.ov_conn_id'), String(f.connId)]] : []),
      [QI18N.t('ds.ov_client'), clientDisp],
      [QI18N.t('fc.req_start'), fmtT(f.reqStartMs)],
      ...(f.reqEndMs > 0 ? [[QI18N.t('fc.req_end'), fmtT(f.reqEndMs)]] : []),
      ...(!f.pending && f.respStartMs > 0 ? [[QI18N.t('fc.resp_start'), fmtT(f.respStartMs)]] : []),
      ...(!f.pending && f.respEndMs > 0 ? [[QI18N.t('fc.resp_end'), fmtT(f.respEndMs)]] : []),
    ];

    let tlsHtml = '';
    if(f && f.tls){
      const t = f.tls;
      const tRows = [];
      const add = (k, v) => { if(v !== undefined && v !== null && String(v) !== '') tRows.push([k, String(v)]); };
      add(QI18N.t('ds.tls_version'), t.version);
      add(QI18N.t('ds.tls_cipher'), t.cipherSuite);
      add('ALPN', t.alpn);
      add('SNI', t.serverName);
      if(t.chainLen) add(QI18N.t('ds.tls_chain'), QI18N.t('ds.tls_chain_len', { n: t.chainLen }));
      if(t.serverCert){
        const sc = t.serverCert;
        add(QI18N.t('ds.tls_cn'), sc.commonName);
        add(QI18N.t('ds.tls_issuer'), sc.issuerCommonName || sc.issuer);
        add(QI18N.t('ds.tls_subject'), sc.subject);
        add(QI18N.t('ds.tls_serial'), sc.serialNumber);
        add(QI18N.t('ds.tls_not_before'), sc.notBefore);
        add(QI18N.t('ds.tls_not_after'), sc.notAfter);
        add(QI18N.t('ds.tls_sha1'), sc.fingerprintSha1);
        add(QI18N.t('ds.tls_sha256'), sc.fingerprintSha256);
        if(sc.dnsNames && sc.dnsNames.length) add('SAN', sc.dnsNames.join(', '));
      }
      if(t.clientCert){
        add(QI18N.t('ds.tls_client_cn'), t.clientCert.commonName);
        add(QI18N.t('ds.tls_client_issuer'), t.clientCert.issuerCommonName || t.clientCert.issuer);
        add(QI18N.t('ds.tls_client_exp'), t.clientCert.notAfter);
      }
      if(t.certWarning) add(QI18N.t('det.tls_cert_warn'), t.certWarning);
      const sniNote = (Array.isArray(f.notes) ? f.notes : []).find(n => String(n || '').indexOf('IP 目标且客户端未发送 SNI') === 0); // i18n-ignore: backend note prefix
      if(sniNote) add(QI18N.t('det.tls_verify_note'), sniNote);
      if(t.handshakeError) add(QI18N.t('ds.tls_handshake_err'), t.handshakeError);
      if(tRows.length){
        tlsHtml = `<div class="conn-head" id="tlsHead"><span>TLS</span><span class="cv">▾</span></div>` +
          `<div id="tlsBody">${renderKVRowsForCard(tRows)}</div>`;
      }
    }

    return `<div class="det-scroll">` +
      `<div class="ov-url">` +
        `<div class="ov-url-box">` +
          `<span class="ov-url-text">${renderHighlightUrlHtml(url)}</span>` +
          `<button type="button" class="ov-copy" id="ovCopyUrl" data-tip="${esc(QI18N.t('rs.copy_url'))}">${ICONS.copy}</button>` +
        `</div>` +
      `</div>` +
      renderKVRowsForCard(basicRows) +
      buildTimingWaterfall(f) +
      `<div class="conn-head" id="connHead"><span>${esc(QI18N.t('ds.ov_conn'))}</span><span class="cv">▾</span></div>` +
      `<div id="connBody">${renderKVRowsForCard(connRows)}</div>` +
      tlsHtml +
    `</div>`;
  }

  function bindOverviewEvents(root, f){
    const cu = root.querySelector('#ovCopyUrl');
    if(cu) cu.onclick = (e) => {
      e.stopPropagation();
      const rawUrl = typeof flowURL === 'function' ? flowURL(f) : (f.url || '');
      const url = f.isWebSocket ? String(rawUrl).replace(/^http/i, 'ws') : rawUrl;
      clickCopy(cu, url, QI18N.t('rs.copied_url'));
    };

    const urlBox = root.querySelector('.ov-url-box');
    if(urlBox && window.QKVOverlay){
      urlBox.addEventListener('click', (e) => {
        if(e.target.closest('#ovCopyUrl, .ov-copy')) return;
        if(window.QKVOverlay.isOpen && window.QKVOverlay.isOpen() && window.QKVOverlay.anchor && window.QKVOverlay.anchor() === urlBox) return;
        const rawUrl = typeof flowURL === 'function' ? flowURL(f) : (f.url || '');
        const url = f.isWebSocket ? String(rawUrl).replace(/^http/i, 'ws') : rawUrl;
        window.QKVOverlay.openReadonly(urlBox, url, { title: 'URL', html: renderHighlightUrlHtml(url) });
      });
    }

    const bindFold = (headId, bodyId) => {
      const h = root.querySelector('#' + headId);
      if(h) h.onclick = () => {
        const b = root.querySelector('#' + bodyId);
        const col = h.classList.toggle('collapsed');
        if(b){
          if(window.QMOTION) QMOTION.animateHeight(b, !col);
          else b.style.display = col ? 'none' : '';
        }
      };
    };
    bindFold('timingHead', 'timingBody');
    bindFold('connHead', 'connBody');
    bindFold('tlsHead', 'tlsBody');

    root.querySelectorAll('[data-ov-copy]').forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        clickCopy(btn, btn.getAttribute('data-ov-copy') || '', QI18N.t('df.copied_value'));
      };
    });

    root.querySelectorAll('[data-ov-copy-line]').forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        clickCopy(btn, btn.getAttribute('data-ov-copy-line') || '', QI18N.t('df.copied_line'));
      };
    });

    root.querySelectorAll('[data-ip-query]').forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const ip = btn.getAttribute('data-ip-query') || '';
        const port = btn.getAttribute('data-ip-port') || '';
        openIpPopover(btn, ip, port, false);
      };
    });

    if(window.QKVOverlay){
      root.querySelectorAll('table.ov-table').forEach(tbl => {
        tbl.addEventListener('click', (e) => {
          if(e.target.closest('.qd-mini-btn, .qd-ip-link')) return;
          const td = e.target.closest('td[data-ov-cell]');
          if(!td) return;
          if(window.QKVOverlay.isOpen && window.QKVOverlay.isOpen() && window.QKVOverlay.anchor && window.QKVOverlay.anchor() === td) return;
          const raw = td.getAttribute('data-ov-raw');
          const isKey = td.getAttribute('data-ov-cell') === 'k';
          const tr = td.closest('tr');
          const keyTd = tr ? tr.querySelector('td.ovk') : null;
          const keyLabel = keyTd ? (keyTd.getAttribute('data-ov-raw') || keyTd.textContent.trim()) : '';
          window.QKVOverlay.openReadonly(td, raw != null ? raw : td.textContent.trim(), { title: keyLabel, isKey });
        });
      });
    }

  }

  window._QDetail = Object.assign(window._QDetail || {}, {
    VIEW_LABEL, ICONS, $id, clickCopy, copyText, fmtBytesCompact,
    isDisplayUrl, renderHighlightUrlHtml,
    detectSmartDecodes, renderSmartChipsHTML, toggleSmartDecodeBox,
    closeDecodePopover, closePopovers, closeIpPopover, openIpPopover,
    renderOverviewNew, bindOverviewEvents,
    syncAutoBypassChip, closeAutoBypassPopover
  });
})();
