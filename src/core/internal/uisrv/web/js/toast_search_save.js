// 统一轻提示；动作期间暂停消失，替换后的提示不受旧回调影响。
function hideToast(){
  var t = $('#toast'); if(!t) return;
  clearTimeout(t._t); t._t = null; t._toast = null;
  var action = t.querySelector('.t-act'); if(action) action.disabled = true;
  t.classList.remove('show');
}
function toast(msg, opts){
  var t = $('#toast'); if(!t) return;
  var act = opts && opts.act, label = act && act.label ? String(act.label) : '';
  var callback = act && act.onClick, text = String(msg == null ? '' : msg);
  var ms = (opts && opts.ms) || (label ? 3000 : 1800);
  function arm(){
    clearTimeout(t._t);
    t._t = setTimeout(function(){
      var b = t.querySelector('.t-act');
      if(b && (document.activeElement === b || b.matches(':hover'))){ arm(); return; }
      hideToast();
    }, ms);
  }
  if(t._toast && t.classList.contains('show') && t._toast.text === text && t._toast.label === label){
    t._toast.callback = callback;
    var active = t.querySelector('.t-act');
    if(!active || (document.activeElement !== active && !active.matches(':hover'))) arm();
    return;
  }
  clearTimeout(t._t);
  var token = { text:text, label:label, callback:callback, fired:false };
  t._toast = token;
  t.textContent = '';
  var sp = document.createElement('span'); sp.textContent = text; t.appendChild(sp);
  if(label){
    var b = document.createElement('button');
    b.type = 'button'; b.className = 't-act'; b.textContent = label;
    b.onclick = function(){
      if(token.fired || t._toast !== token) return;
      token.fired = true; b.disabled = true;
      hideToast();
      try{ if(typeof token.callback === 'function') token.callback(); }catch(e){}
    };
    b.onmouseenter = b.onfocus = function(){ if(t._toast === token) clearTimeout(t._t); };
    b.onmouseleave = b.onblur = function(){ if(t._toast === token && document.activeElement !== b && !b.matches(':hover')) arm(); };
    t.appendChild(b);
  }
  t.classList.add('show');
  arm();
}

// 统一逻辑禁用：需要向用户告知「为何不可点」的按钮，使用 aria-disabled="true" 保留点击事件，
// 配合捕获阶段拦截统一弹出简短专业 toast，彻底消除“灰按钮点了没任何反应”的问题。
function setBtnDisabled(btn, disabled, reason){
  if(!btn) return;
  if(disabled){
    if(reason){
      btn.disabled = false;
      btn.setAttribute('aria-disabled', 'true');
      btn.dataset.disReason = String(reason);
      btn.dataset.disTitlePrev = btn.getAttribute('title') || '';
      btn.title = String(reason);
    }else{
      btn.disabled = true;
      btn.removeAttribute('aria-disabled');
      delete btn.dataset.disReason;
    }
  }else{
    btn.disabled = false;
    btn.removeAttribute('aria-disabled');
    if(btn.dataset.disReason !== undefined){
      if(btn.title === btn.dataset.disReason){
        if(btn.dataset.disTitlePrev) btn.title = btn.dataset.disTitlePrev;
        else btn.removeAttribute('title');
      }
      delete btn.dataset.disReason;
      delete btn.dataset.disTitlePrev;
    }
  }
}
window.setBtnDisabled = setBtnDisabled;
if(typeof document !== 'undefined' && !window.__qingAriaDisGuard){
  window.__qingAriaDisGuard = true;
  document.addEventListener('click', function(e){
    var b = e.target && e.target.closest ? e.target.closest('button[aria-disabled="true"], [role="button"][aria-disabled="true"]') : null;
    if(!b) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    var why = (b.dataset && b.dataset.disReason) || b.getAttribute('title') || t('common.action_unavailable');
    if(typeof toast === 'function') toast(why, { ms: 2600 });
  }, true);
}

// 搜索输入共享行为：保留原输入及业务事件，统一清空与输入法提交。
var QSEARCH = (function(){
  var entries = new WeakMap();
  var valueDescriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  function refresh(input){
    var st = entries.get(input); if(!st) return;
    st.button.hidden = !input.value || input.disabled;
    st.button.disabled = input.disabled;
  }
  function mount(input){
    if(!input || entries.has(input) || !input.parentNode) return;
    var button = document.createElement('button');
    button.type = 'button'; button.className = 'qsearch-clear'; button.textContent = '×';
    button.setAttribute('aria-label', t('common.clear_search'));
    if(!input.hasAttribute('aria-label') && !input.hasAttribute('aria-labelledby') && !input.labels?.length)
      input.setAttribute('aria-label', input.getAttribute('placeholder') || input.title || t('common.search'));
    var st = { button:button, composing:false, last:input.value, timer:0 };
    entries.set(input, st);
    if(valueDescriptor && valueDescriptor.get && valueDescriptor.set){
      Object.defineProperty(input, 'value', {
        configurable:true, enumerable:valueDescriptor.enumerable, get:valueDescriptor.get,
        set:function(v){
          var result = valueDescriptor.set.call(this, v), input = this, st = entries.get(input);
          refresh(input); clearTimeout(st.programTimer);
          var value = input.value;
          st.programTimer = setTimeout(function(){ if(!st.composing && input.value === value) st.last = value; }, 0);
          return result;
        }
      });
    }
    input.insertAdjacentElement('afterend', button);
    button.addEventListener('mousedown', function(e){ e.preventDefault(); });
    button.addEventListener('click', function(){
      if(!input.value || input.disabled) return;
      st.composing = false; clearTimeout(st.timer);
      input.value = '';
      st.force = true;
      input.dispatchEvent(new Event('input', {bubbles:true}));
      if(input.isConnected) input.focus();
    });
    new MutationObserver(function(){ refresh(input); }).observe(input, {attributes:true, attributeFilter:['disabled']});
    refresh(input);
  }
  function shouldSkipMutation(record){
    var tgt = record && record.target;
    if(!tgt || tgt.nodeType !== 1) return false;
    var id = tgt.id;
    if(id === 'flowBody' || id === 'workList') return true;
    var cl = tgt.classList;
    if(cl && (cl.contains('vbody-win') || cl.contains('qd-hex-window') || cl.contains('rawcode') ||
      cl.contains('json-view') || cl.contains('raw-view') || cl.contains('hex-view') ||
      cl.contains('qd-jtree-scroll') || cl.contains('qd-tbl-scroll') ||
      cl.contains('qclog-list') || cl.contains('qclog-jt-children'))) return true;
    var tag = tgt.tagName;
    if(tag === 'PRE' || tag === 'CODE' || tag === 'TR' || tag === 'TD' || tag === 'SPAN' || tag === 'SVG') return true;
    return false;
  }
  function scan(root){
    if(!root || root.nodeType !== 1) return;
    if(root.id === 'flowBody' || root.id === 'workList') return;
    var tag = root.tagName;
    if(tag === 'PRE' || tag === 'CODE' || tag === 'SVG' || tag === 'PATH' || tag === 'USE' ||
       tag === 'SPAN' || tag === 'IMG' || tag === 'BR' || tag === 'HR' || tag === 'TD' || tag === 'TH') return;
    if(tag === 'TR' && root.parentElement && root.parentElement.id === 'flowBody') return;
    var cl = root.classList;
    if(cl && (cl.contains('json-view') || cl.contains('raw-view') || cl.contains('hex-view') ||
      cl.contains('vbody') || cl.contains('jrow') || cl.contains('rawrow') ||
      cl.contains('qd-jn-wrap') || cl.contains('qd-jtree-scroll') || cl.contains('qd-tbl-scroll') ||
      cl.contains('qclog-list') || cl.contains('qclog-jt-children') ||
      cl.contains('ov-table') || cl.contains('work-group') || cl.contains('work-item'))) return;
    if(root.matches('input[data-qsearch]')) mount(root);
    if(root.firstElementChild && root.querySelectorAll) root.querySelectorAll('input[data-qsearch]').forEach(mount);
  }
  function boot(){
    scan(document);
    document.addEventListener('keydown', function(e){
      var input = e.target; if(!input.matches || !input.matches('input[data-qsearch]')) return;
      var st = entries.get(input);
      if(((st && st.composing) || e.isComposing || e.keyCode === 229) &&
        (['Enter','Escape','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End','PageUp','PageDown'].indexOf(e.key) >= 0 || e.keyCode === 229)) e.stopImmediatePropagation();
    }, true);
    document.addEventListener('compositionstart', function(e){
      var input = e.target; if(!input.matches || !input.matches('input[data-qsearch]')) return;
      mount(input); var st = entries.get(input); clearTimeout(st.timer); st.composing = true;
    }, true);
    document.addEventListener('compositionend', function(e){
      var input = e.target; if(!input.matches || !input.matches('input[data-qsearch]')) return;
      var st = entries.get(input); if(!st) return;
      st.composing = false; refresh(input);
      clearTimeout(st.timer);
      st.timer = setTimeout(function(){
        if(input.isConnected && !st.composing && input.value !== st.last) input.dispatchEvent(new Event('input', {bubbles:true}));
      }, 0);
    }, true);
    document.addEventListener('input', function(e){
      var input = e.target; if(!input.matches || !input.matches('input[data-qsearch]')) return;
      mount(input); var st = entries.get(input); refresh(input);
      if(st.composing || e.isComposing){ e.stopImmediatePropagation(); return; }
      clearTimeout(st.timer);
      if(!st.force && st.last === input.value && !input.closest('.qfind-box')){ e.stopImmediatePropagation(); return; }
      st.force = false; st.last = input.value;
    }, true);
    new MutationObserver(function(changes){
      for(var i = 0; i < changes.length; i++){
        var change = changes[i];
        if(shouldSkipMutation(change)) continue;
        var added = change.addedNodes;
        for(var j = 0; j < added.length; j++){
          if(added[j].nodeType === 1) scan(added[j]);
        }
      }
    }).observe(document.documentElement, {childList:true, subtree:true});
  }
  boot();
  return { mount:mount, refresh:refresh };
})();

// 全站共用查找跳转条：统一停靠查找条、表头内嵌筛选框与编辑器浮层的组件结构、高亮与状态提示。
var QFINDBAR = (function(){
  var DEFAULT_MARK_CAP = 2000;
  var DEFAULT_SKIP_SEL = '.rawln,.jln,.jfold,.rh-no,.det-note,.qd-row-acts,.qd-jn-acts,.qd-tbl-bar,.qd-jtree-bar,.qd-hex-bar,.qd-hex-inspector,.qfind,.reqhdr-bar,.sse-bar,.ws-bar,.ws-acts,.ws-bubble-foot,.ws-fmt-bar,.ws-fmt-pill,.ws-trunc,.qd-dec-chip,.qd-sc-flags,.qclog-ico,.qclog-jt-toggle,.qclog-jt-copy,.qclog-jt-more,button,input,select,textarea';
  var ICONS = {
    search: qSvg('ui_search'),
    prev: qSvg('ui_arrow_up'),
    next: qSvg('ui_arrow_down'),
    close: qSvg('ic_close')
  };

  function escHtml(s){
    if(typeof qEsc === 'function') return qEsc(s);
    if(typeof esc === 'function') return esc(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, function(ch){
      return ch === '&' ? '&amp;' : (ch === '<' ? '&lt;' : (ch === '>' ? '&gt;' : (ch === '"' ? '&quot;' : '&#39;')));
    });
  }

  function buildRx(q, cs, isRe){
    var s = String(q == null ? '' : q);
    if(!s) return { rx: null, err: false };
    try{
      var pat = isRe ? s : s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return { rx: new RegExp(pat, cs ? 'g' : 'gi'), err: false };
    }catch(_e){
      return { rx: null, err: true };
    }
  }

  function matchText(text, rx){
    if(!rx) return true;
    rx.lastIndex = 0;
    return rx.test(String(text == null ? '' : text));
  }

  function highlightText(str, rx, cap){
    var raw = String(str == null ? '' : str);
    if(!rx || !raw) return escHtml(raw);
    var limit = cap > 0 ? cap : DEFAULT_MARK_CAP;
    rx.lastIndex = 0;
    var out = '';
    var last = 0;
    var count = 0;
    var m;
    while((m = rx.exec(raw)) && count < limit){
      if(!m[0].length){
        rx.lastIndex++;
        continue;
      }
      if(m.index > last) out += escHtml(raw.slice(last, m.index));
      out += '<mark class="search-mark">' + escHtml(m[0]) + '</mark>';
      last = m.index + m[0].length;
      count++;
    }
    if(last < raw.length) out += escHtml(raw.slice(last));
    return out;
  }

  function clearMarks(root){
    if(!root || !root.querySelectorAll) return;
    var marks = root.querySelectorAll('mark.search-mark');
    if(!marks.length) return;
    var parents = new Set();
    for(var i = 0; i < marks.length; i++){
      var mk = marks[i];
      var p = mk.parentNode;
      if(p){
        p.replaceChild(document.createTextNode(mk.textContent), mk);
        parents.add(p);
      }
    }
    parents.forEach(function(p){ p.normalize(); });
  }

  function highlightDom(root, rx, opts){
    clearMarks(root);
    if(!root || !rx) return [];
    var o = opts || {};
    var limit = o.cap > 0 ? o.cap : DEFAULT_MARK_CAP;
    var skipSel = o.skipSelector ? (DEFAULT_SKIP_SEL + ',' + o.skipSelector) : DEFAULT_SKIP_SEL;
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: function(n){
        var p = n.parentElement;
        if(!p) return NodeFilter.FILTER_REJECT;
        if(p.closest && p.closest(skipSel)) return NodeFilter.FILTER_REJECT;
        return n.nodeValue && n.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    var nodes = [];
    var cur;
    while((cur = walker.nextNode())) nodes.push(cur);
    var total = 0;
    for(var ni = 0; ni < nodes.length && total < limit; ni++){
      var node = nodes[ni];
      var s = node.nodeValue;
      rx.lastIndex = 0;
      var m, last = 0, frag = null;
      while((m = rx.exec(s)) && total < limit){
        if(!m[0].length){ rx.lastIndex++; continue; }
        if(!frag) frag = document.createDocumentFragment();
        if(m.index > last) frag.appendChild(document.createTextNode(s.slice(last, m.index)));
        var mk = document.createElement('mark');
        mk.className = 'search-mark';
        mk.textContent = m[0];
        frag.appendChild(mk);
        last = m.index + m[0].length;
        total++;
      }
      if(frag){
        if(last < s.length) frag.appendChild(document.createTextNode(s.slice(last)));
        if(node.parentNode) node.parentNode.replaceChild(frag, node);
      }
    }
    return Array.from(root.querySelectorAll('mark.search-mark'));
  }

  function setCurrentHit(hits, idx, scroll){
    if(!hits || !hits.length) return 0;
    var n = hits.length;
    var norm = ((Number(idx) || 0) % n + n) % n;
    for(var i = 0; i < n; i++) hits[i].classList.toggle('cur', i === norm);
    if(scroll && hits[norm] && typeof hits[norm].scrollIntoView === 'function'){
      hits[norm].scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    return norm;
  }

  function focusSelect(input){
    if(!input || !input.isConnected) return false;
    try{ input.focus(); }catch(_e){}
    var v = String(input.value || '');
    try{
      if(v.length) input.select();
      else input.setSelectionRange(0, 0);
    }catch(_e){}
    return true;
  }

  function inlineHTML(opts){
    var o = opts || {};
    var idAttr = o.id ? (' id="' + escHtml(o.id) + '"') : '';
    var extraAttr = o.attr ? (' ' + o.attr) : '';
    var clsAttr = o.inputClass ? (' class="' + escHtml(o.inputClass) + '"') : '';
    var valAttr = ' value="' + escHtml(o.value || '') + '"';
    var phAttr = ' placeholder="' + escHtml(o.placeholder || t('common.find_placeholder')) + '"';
    var wrapCls = 'qfind qfind-inline' + (o.wrapClass ? (' ' + escHtml(o.wrapClass)) : '');
    var csOn = o.cs ? ' on' : '';
    var reOn = o.re ? ' on' : '';
    var _fmtTip = function(s){ return (window.QPLAT && QPLAT.formatShortcutText) ? QPLAT.formatShortcutText(s) : s; };
    return '<div class="' + wrapCls + '" data-qfind-inline="1">'
      + '<div class="qfind-box">'
      + '<span class="qfind-ico" aria-hidden="true">' + ICONS.search + '</span>'
      + '<input type="text" data-qsearch data-qfind-input="1" spellcheck="false" autocomplete="off"' + idAttr + clsAttr + extraAttr + valAttr + phAttr + '>'
      + '<button type="button" class="qfind-opt' + csOn + '" data-qfind-cs="1" data-tip="' + escHtml(t('common.case_sensitive')) + '">Aa</button>'
      + '<button type="button" class="qfind-opt' + reOn + '" data-qfind-re="1" data-tip="' + escHtml(t('common.regex')) + '">.*</button>'
      + '</div>'
      + '<span class="qfind-count" data-qfind-count="1"></span>'
      + '<div class="qfind-nav" data-qfind-nav="1" hidden>'
      + '<button type="button" class="qicon sm qfind-btn" data-qfind-prev="1" data-tip="' + escHtml(_fmtTip(t('common.prev_match'))) + '">' + ICONS.prev + '</button>'
      + '<button type="button" class="qicon sm qfind-btn" data-qfind-next="1" data-tip="' + escHtml(_fmtTip(t('common.next_match'))) + '">' + ICONS.next + '</button>'
      + '</div>'
      + '</div>';
  }

  function bindInline(containerEl, cfg){
    if(!containerEl) return null;
    var root = containerEl.matches && containerEl.matches('[data-qfind-inline]') ? containerEl : containerEl.querySelector('[data-qfind-inline]');
    if(!root) return null;
    var o = cfg || {};
    var box = root.querySelector('.qfind-box');
    var inp = root.querySelector('[data-qfind-input]');
    var bCs = root.querySelector('[data-qfind-cs]');
    var bRe = root.querySelector('[data-qfind-re]');
    var cnt = root.querySelector('[data-qfind-count]');
    var nav = root.querySelector('[data-qfind-nav]');
    var bPrev = root.querySelector('[data-qfind-prev]');
    var bNext = root.querySelector('[data-qfind-next]');
    var delay = o.debounceMs != null ? o.debounceMs : 90;
    var timer = 0;

    function updateStatus(info){
      var s = info || {};
      var qStr = String(s.q == null ? (inp ? inp.value : '') : s.q);
      if(s.err){
        if(box) box.classList.add('bad');
        if(cnt){
          cnt.textContent = s.errText || t('ex.regex_invalid');
          cnt.classList.add('bad', 'err');
        }
        if(nav) nav.hidden = true;
        return;
      }
      if(box) box.classList.remove('bad');
      if(!qStr){
        if(cnt){
          cnt.textContent = '';
          cnt.classList.remove('bad', 'err');
        }
        if(nav) nav.hidden = true;
        return;
      }
      var hits = Number(s.hits) || 0;
      var hasRows = s.rowTotal > 0 && s.rowMatched != null;
      if(hits <= 0){
        if(cnt){
          if(hasRows && s.rowMatched > 0){
            cnt.textContent = s.rowMatched + '/' + s.rowTotal;
            cnt.classList.remove('bad', 'err');
          } else {
            cnt.textContent = t('common.no_results');
            cnt.classList.add('bad', 'err');
          }
        }
        if(nav) nav.hidden = true;
        return;
      }
      if(cnt){
        cnt.classList.remove('bad', 'err');
        var curNum = Math.min(hits, Math.max(1, (Number(s.cur) || 0) + 1));
        var hHtml = '<span class="qfind-cnt-hits">' + curNum + '/' + hits + (s.capped ? '+' : '') + '</span>';
        var rHtml = hasRows ? ('<span class="qfind-cnt-rows"> · ' + s.rowMatched + '/' + s.rowTotal + '</span>') : '';
        cnt.innerHTML = hHtml + rHtml;
      }
      if(nav){
        nav.hidden = false;
        if(bPrev) bPrev.disabled = false;
        if(bNext) bNext.disabled = false;
      }
    }

    function syncUI(st){
      var s = st || {};
      if(inp && s.q !== undefined && inp.value !== s.q) inp.value = s.q;
      if(bCs && s.cs !== undefined) bCs.classList.toggle('on', !!s.cs);
      if(bRe && s.re !== undefined) bRe.classList.toggle('on', !!s.re);
    }

    function emitChange(immediate){
      clearTimeout(timer);
      var run = function(){
        if(typeof o.onChange === 'function'){
          o.onChange({
            q: inp ? inp.value : '',
            cs: bCs ? bCs.classList.contains('on') : false,
            re: bRe ? bRe.classList.contains('on') : false
          });
        }
      };
      if(immediate || delay <= 0) run();
      else timer = setTimeout(run, delay);
    }

    var onInput = function(){ emitChange(false); };
    var onKey = function(e){
      if(e.key === 'Enter'){
        e.preventDefault();
        if(typeof o.onStep === 'function') o.onStep(e.shiftKey ? -1 : 1);
      } else if(e.key === 'Escape' && inp && inp.value){
        e.preventDefault();
        e.stopPropagation();
        inp.value = '';
        emitChange(true);
      }
    };
    var onCs = function(){
      bCs.classList.toggle('on');
      emitChange(true);
    };
    var onRe = function(){
      bRe.classList.toggle('on');
      emitChange(true);
    };
    var onPrev = function(){ if(typeof o.onStep === 'function') o.onStep(-1); };
    var onNext = function(){ if(typeof o.onStep === 'function') o.onStep(1); };

    if(inp){
      inp.addEventListener('input', onInput);
      inp.addEventListener('keydown', onKey);
    }
    if(bCs) bCs.addEventListener('click', onCs);
    if(bRe) bRe.addEventListener('click', onRe);
    if(bPrev) bPrev.addEventListener('click', onPrev);
    if(bNext) bNext.addEventListener('click', onNext);

    return {
      root: root,
      updateStatus: updateStatus,
      syncUI: syncUI,
      getInput: function(){ return inp; },
      destroy: function(){
        clearTimeout(timer);
        if(inp){
          inp.removeEventListener('input', onInput);
          inp.removeEventListener('keydown', onKey);
        }
        if(bCs) bCs.removeEventListener('click', onCs);
        if(bRe) bRe.removeEventListener('click', onRe);
        if(bPrev) bPrev.removeEventListener('click', onPrev);
        if(bNext) bNext.removeEventListener('click', onNext);
      }
    };
  }

  function createFindRow(opts){
    var o = opts || {};
    var row = document.createElement('div');
    row.className = 'qfind-row' + (o.rowClass ? ' ' + o.rowClass : '');
    if(o.leadingEl) row.appendChild(o.leadingEl);

    var box = document.createElement('div');
    box.className = 'qfind-box';

    var ico = document.createElement('span');
    ico.className = 'qfind-ico';
    ico.setAttribute('aria-hidden', 'true');
    ico.innerHTML = ICONS.search;

    var qin = document.createElement('input');
    qin.type = 'text';
    qin.spellcheck = false;
    qin.autocomplete = 'off';
    qin.setAttribute('data-qsearch', '');
    qin.placeholder = o.placeholder || t('common.find_placeholder');
    if(o.inputClass) qin.className = o.inputClass;

    var tCs = document.createElement('button');
    tCs.type = 'button';
    tCs.className = 'qfind-opt' + (o.optClass ? ' ' + o.optClass : '');
    tCs.textContent = 'Aa';
    tCs.setAttribute('data-tip', t('common.case_sensitive'));

    var tRe = document.createElement('button');
    tRe.type = 'button';
    tRe.className = 'qfind-opt' + (o.optClass ? ' ' + o.optClass : '');
    tRe.textContent = '.*';
    tRe.setAttribute('data-tip', t('common.regex'));

    box.appendChild(ico);
    box.appendChild(qin);
    box.appendChild(tCs);
    box.appendChild(tRe);

    var cnt = document.createElement('span');
    cnt.className = 'qfind-count' + (o.countClass ? ' ' + o.countClass : '');

    var nav = document.createElement('div');
    nav.className = 'qfind-nav';

    function makeNavBtn(html, title){
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'qicon sm qfind-btn' + (o.btnClass ? ' ' + o.btnClass : '');
      b.innerHTML = html;
      if(title) b.title = title;
      return b;
    }
    var _fmtTip = function(s){ return (window.QPLAT && QPLAT.formatShortcutText) ? QPLAT.formatShortcutText(s) : s; };
    var bPrev = makeNavBtn(ICONS.prev, _fmtTip(t('common.prev_match')));
    var bNext = makeNavBtn(ICONS.next, _fmtTip(t('common.next_match')));
    var bClose = makeNavBtn(ICONS.close, _fmtTip(t('common.close_esc')));
    nav.appendChild(bPrev);
    nav.appendChild(bNext);
    nav.appendChild(bClose);

    row.appendChild(box);
    row.appendChild(cnt);
    row.appendChild(nav);
    return { row: row, box: box, qin: qin, tCs: tCs, tRe: tRe, cnt: cnt, nav: nav, bPrev: bPrev, bNext: bNext, bClose: bClose };
  }

  function setStatus(barEl, info){
    if(!barEl) return;
    var o = info || {};
    var cnt = barEl.querySelector('.qfind-count');
    var box = barEl.querySelector('.qfind-box');
    var navBtns = barEl.querySelectorAll('.qfind-nav .qfind-btn');
    if(cnt){
      cnt.textContent = o.text || '';
      cnt.classList.toggle('bad', !!o.bad);
      cnt.classList.toggle('err', !!o.bad);
    }
    if(box) box.classList.toggle('bad', !!o.boxBad);
    // 前两个按钮是上一个/下一个，无结果或空查询时禁用以给出明确反馈；关闭按钮保持可用。
    if(navBtns.length >= 2){
      var dis = !o.hasHits;
      navBtns[0].disabled = dis;
      navBtns[1].disabled = dis;
    }
  }

  function mountInto(barEl, opts){
    var ui = createFindRow(opts);
    barEl.innerHTML = '';
    barEl.appendChild(ui.row);
    return ui;
  }

  return {
    ICONS: ICONS,
    buildRx: buildRx,
    matchText: matchText,
    highlightText: highlightText,
    clearMarks: clearMarks,
    highlightDom: highlightDom,
    setCurrentHit: setCurrentHit,
    inlineHTML: inlineHTML,
    bindInline: bindInline,
    focusSelect: focusSelect,
    createFindRow: createFindRow,
    setStatus: setStatus,
    mountInto: mountInto
  };
})();

// 全局捕获 Ctrl/Cmd+F：无论焦点在输入框、代码编辑器还是面板空白处，都路由到最近容器搜索框并全选内容。
(function bindGlobalCtrlF(){
  if(window.__qingGlobalCtrlFBound) return;
  window.__qingGlobalCtrlFBound = true;

  function isVisibleEl(el){
    if(!el || !el.isConnected) return false;
    var s = window.getComputedStyle(el);
    if(s.display === 'none' || s.visibility === 'hidden') return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function pickVisibleInput(selectors){
    for(var i = 0; i < selectors.length; i++){
      var el = document.querySelector(selectors[i]);
      if(isVisibleEl(el)) return el;
    }
    return null;
  }

  document.addEventListener('keydown', function(e){
    if(window.QSC && QSC.isRecording && QSC.isRecording()) return;
    var isMain = (typeof isMainWinPage === 'function') ? isMainWinPage() : (location.pathname.replace(/\/+$/, '') === '' || location.pathname === '/index.html');
    if(isMain && window.QSC && typeof QSC.matchesId === 'function'){
      if(!QSC.matchesId('edit.find', e)) return;
    }else{
      if(!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if(String(e.key || '').toLowerCase() !== 'f') return;
    }

    e.preventDefault();
    e.stopPropagation();

    var ae = document.activeElement;
    var tgt = (ae && ae !== document.body && ae !== document.documentElement) ? ae : e.target;

    // 1. 已在搜索/筛选框内：原地全选；若在编辑器替换框内则跳回同面板查找框全选
    if(tgt && tgt.matches){
      if(tgt.matches('.edx-r')){
        var ef = tgt.closest('.edx-find');
        var eq = ef && ef.querySelector('.edx-q');
        if(eq){ QFINDBAR.focusSelect(eq); return; }
      }
      if(tgt.matches('input[data-qsearch], .edx-q, .fr-input, [data-qfind-input], [data-qt-filter], [data-jt-filter], [data-kv-filter], [data-xt-filter]')){
        QFINDBAR.focusSelect(tgt);
        return;
      }
    }

    // 2. 在代码编辑器内：唤醒该编辑器的查找条并全选（同时兼容直接向编辑器节点派发按键）
    if(window.EDX && typeof EDX.openForElement === 'function' && (EDX.openForElement(e.target) || (ae && EDX.openForElement(ae)))){
      return;
    }

    // 3. 当前打开的命令面板 / 快捷搜索 / 模态弹窗内含搜索框
    var modalInp = pickVisibleInput([
      '#cmdPalette.show #cmdPaletteInput',
      '#qsModal.show #qsSearchInput',
      '.rpd.show input[data-qsearch]',
      '.bpdlgmask.show input[data-qsearch]'
    ]);
    if(modalInp){ QFINDBAR.focusSelect(modalInp); return; }

    // 4. 独立规则或统计面板内可见主搜索框
    var subWinInp = pickVisibleInput([
      'body.rewritewin #rwSearch',
      'body.bpwin #bpSearch',
      'body.gatewaywin #gwSearch',
      'body.interceptwin #itcSearch',
      'body.sslwin #sslSearch',
      'body.upstreamwin #upSearch',
      'body.aiwin #aiModelSearch',
      '#statsPane:not([hidden]) #statsKw'
    ]);
    if(subWinInp){ QFINDBAR.focusSelect(subWinInp); return; }

    // 5. REST 调试台可见时优先聚焦当前响应区可见筛选框或呼出 REST 响应查找条
    var restStage = document.getElementById('restStage');
    if(isVisibleEl(restStage)){
      var rwsInp = document.getElementById('rwsFilterIn');
      if(isVisibleEl(rwsInp)){ QFINDBAR.focusSelect(rwsInp); return; }
      var restRespPane = restStage.querySelector('.rest-resp-pane, #restRespPane');
      var restInline = restRespPane && restRespPane.querySelector('[data-qfind-input]');
      if(isVisibleEl(restInline)){ QFINDBAR.focusSelect(restInline); return; }
      var restFindIn = document.getElementById('restRespFindIn');
      if(isVisibleEl(restFindIn)){ QFINDBAR.focusSelect(restFindIn); return; }
      var restFindBtn = document.getElementById('restRespFindBtn');
      if(isVisibleEl(restFindBtn)){ restFindBtn.click(); return; }
      return;
    }

    // 6. 会话详情区（独立详情窗或主窗口按统一区域真源判定位于详情区）
    var reqPane = document.getElementById('reqPane');
    var respPane = document.getElementById('respPane');
    var inReq = !!(ae && reqPane && reqPane.contains(ae));
    var inResp = !!(ae && respPane && respPane.contains(ae));
    var resolvedArea = (typeof window.resolveMainInteractionArea === 'function') ? window.resolveMainInteractionArea() : null;
    var inDetail = (typeof DETAIL_WIN !== 'undefined' && DETAIL_WIN)
      || (resolvedArea ? resolvedArea.area === 'detail'
        : (typeof state !== 'undefined' && state.detailOpen && (inReq || inResp || state.lastArea === 'detail')));
    if(inDetail){
      var wsInsp = document.getElementById('wsInspector');
      if(ae && wsInsp && wsInsp.contains(ae) && typeof wsToggleInspFind === 'function'){
        var wsInspBtn = document.getElementById('wsInspFindBtn');
        if(isVisibleEl(wsInspBtn) && wsToggleInspFind(true)) return;
      }
      var side = (resolvedArea && resolvedArea.side)
        ? resolvedArea.side
        : (inReq ? 'req' : (inResp ? 'resp' : (state.lastDetailPane === 'req' ? 'req' : 'resp')));
      var wsViewEl = document.getElementById('wsView');
      var inWsResp = side === 'resp' && typeof state !== 'undefined' && state._detailCache && state._detailCache.isWebSocket && state.respTab === 'ws';
      if(inWsResp || (ae && wsViewEl && wsViewEl.contains(ae))){
        if(typeof isWsInspectorVisible === 'function' && isWsInspectorVisible() && typeof wsToggleInspFind === 'function'){
          var wsInspBtn = document.getElementById('wsInspFindBtn');
          if(isVisibleEl(wsInspBtn) && wsToggleInspFind(true)) return;
        }
        if(typeof wsToggleListFind === 'function' && wsToggleListFind(true)) return;
      }
      var paneEl = side === 'req' ? reqPane : respPane;
      var paneFilter = paneEl && paneEl.querySelector('[data-qfind-input], [data-qt-filter], [data-jt-filter], [data-kv-filter], [data-xt-filter], #wsFilter, #sseFilterInp, #tcpFilterInp');
      if(isVisibleEl(paneFilter)){ QFINDBAR.focusSelect(paneFilter); return; }
      var findBtn = document.getElementById(side === 'req' ? 'reqFind' : 'respFind');
      var curTab = typeof state !== 'undefined' ? (side === 'req' ? state.reqTab : state.respTab) : '';
      if((isVisibleEl(findBtn) || curTab === 'console') && typeof window.openFind === 'function'){
        window.openFind(side);
        return;
      }
    }

    // 7. 列表区或兜底：仅在抓包列表可见时呼出列表搜索行并全选输入框
    var flowTable = document.getElementById('flowTable');
    if(isVisibleEl(flowTable) && typeof openListFind === 'function') openListFind();
  }, true);
})();

// 保留原生 checkbox 的点击和键盘行为，按可见标签补充开关语义，并统一挂载左右跟手拖动交互。
(function(){
  const DRAG_DEADZONE = 4;
  let suppressClickTarget = null;
  let suppressClickTimer = 0;

  function clearClickSuppress(){
    suppressClickTarget = null;
    if(suppressClickTimer){ clearTimeout(suppressClickTimer); suppressClickTimer = 0; }
  }

  // 拖动结束后浏览器会在同一次手势内补发 click（落在开关本身或外层 <label>），必须精准拦掉防二次翻转。
  document.addEventListener('click', function(e){
    if(!suppressClickTarget) return;
    const t = e.target;
    const rec = suppressClickTarget;
    if(t === rec.input || rec.wrap.contains(t) || (rec.outerLabel && rec.outerLabel.contains(t))){
      e.preventDefault();
      e.stopImmediatePropagation();
      clearClickSuppress();
    }
  }, true);

  // 新一轮按下立即清除上次拖动遗留的抑制态，避免松手在开关外未触发 click 时误吞后续点击。
  document.addEventListener('pointerdown', function(){
    if(suppressClickTarget) clearClickSuppress();
  }, true);

  function armClickSuppress(wrap, input){
    const outerLabel = wrap.tagName === 'LABEL' ? wrap : wrap.closest('label');
    suppressClickTarget = { wrap, input, outerLabel };
    if(suppressClickTimer) clearTimeout(suppressClickTimer);
    suppressClickTimer = setTimeout(clearClickSuppress, 80);
  }

  function hideGlobalTip(){
    const tip = document.getElementById('rcTip');
    if(tip) tip.classList.remove('show');
  }

  // 文档级委托确保动态渲染的开关立即可拖，同时避免外层 <label> 文字区误触发拖动。
  document.addEventListener('pointerdown', function(e){
    if(e.pointerType === 'mouse' && e.button !== 0) return;
    const t = e.target;
    const wrap = t && t.closest ? t.closest('.switch, .sw') : null;
    if(!wrap) return;
    const input = wrap.querySelector('input[type="checkbox"]');
    if(!input || input.disabled) return;
    const rect = wrap.getBoundingClientRect();
    if(!rect || rect.width <= 0) return;

    const isSm = wrap.classList.contains('sm');
    const baseW = isSm ? 28 : 34;
    const travel = isSm ? 12 : 15;
    const half = travel / 2;
    const scale = rect.width / baseW;
    const startX = e.clientX;
    const startChecked = !!input.checked;
    const startPos = startChecked ? travel : 0;
    const pointerId = e.pointerId;
    let dragging = false;
    let curPos = startPos;
    let finished = false;

    function isNextOn(pos){
      // 双向过中线判定保持对称：开启拖向关闭满 50% 即切关，关闭拖向开启满 50% 即切开。
      return startChecked ? (pos > half) : (pos >= half);
    }

    function onMove(ev){
      if(finished || ev.pointerId !== pointerId) return;
      const dx = (ev.clientX - startX) / (scale || 1);
      if(!dragging){
        // 反向拖动（如已开启时向右滑）不锁定为拖动，保留松手后的原生点击切换。
        const towardTarget = startChecked ? -dx : dx;
        if(towardTarget < DRAG_DEADZONE) return;
        dragging = true;
        try{ if(wrap.setPointerCapture) wrap.setPointerCapture(pointerId); }catch(_){}
        wrap.classList.add('sw-dragging');
        if(document.body) document.body.classList.add('sw-dragging-active');
        hideGlobalTip();
      }
      if(ev.cancelable) ev.preventDefault();
      curPos = Math.max(0, Math.min(travel, startPos + dx));
      wrap.style.setProperty('--sw-x', curPos.toFixed(2) + 'px');
      const previewOn = isNextOn(curPos);
      wrap.classList.toggle('sw-preview-on', previewOn);
      wrap.classList.toggle('sw-preview-off', !previewOn);
    }

    function onKeyDown(ev){
      if(ev.key === 'Escape' && dragging){
        ev.preventDefault();
        ev.stopPropagation();
        finish(false);
      }
    }

    function onUp(ev){
      if(ev.pointerId !== pointerId) return;
      finish(true);
    }

    function onCancel(ev){
      if(ev.pointerId !== pointerId) return;
      finish(false);
    }

    function onBlur(){
      finish(false);
    }

    function finish(commit){
      if(finished) return;
      finished = true;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('keydown', onKeyDown, true);
      try{
        if(wrap.hasPointerCapture && wrap.hasPointerCapture(pointerId)){
          wrap.releasePointerCapture(pointerId);
        }
      }catch(_){}
      const wasDragging = dragging;
      wrap.classList.remove('sw-dragging', 'sw-preview-on', 'sw-preview-off');
      wrap.style.removeProperty('--sw-x');
      if(document.body) document.body.classList.remove('sw-dragging-active');
      if(!wasDragging) return;
      armClickSuppress(wrap, input);
      if(!commit) return;
      const nextChecked = isNextOn(curPos);
      if(nextChecked !== startChecked){
        input.checked = nextChecked;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onBlur);
    window.addEventListener('keydown', onKeyDown, true);
  });

  function shouldSkipSwitchMutation(record){
    var tgt = record && record.target;
    if(!tgt || tgt.nodeType !== 1) return false;
    var id = tgt.id;
    if(id === 'flowBody' || id === 'workList' || id === 'reqBody' || id === 'respBody' || id === 'findRows') return true;
    var cl = tgt.classList;
    if(cl && (cl.contains('vbody-win') || cl.contains('qd-hex-window') || cl.contains('rawcode') ||
      cl.contains('json-view') || cl.contains('raw-view') || cl.contains('hex-view') ||
      cl.contains('qd-jtree-scroll') || cl.contains('qd-tbl-scroll') ||
      cl.contains('qclog-list') || cl.contains('qclog-jt-children'))) return true;
    var tag = tgt.tagName;
    if(tag === 'PRE' || tag === 'CODE' || tag === 'TR' || tag === 'TD' || tag === 'SPAN' || tag === 'SVG') return true;
    return false;
  }
  function mount(root){
    if(!root || (root.nodeType !== 1 && root.nodeType !== 9)) return;
    if(root.nodeType === 1){
      var rid = root.id;
      if(rid === 'flowBody' || rid === 'workList' || rid === 'reqBody' || rid === 'respBody' || rid === 'findRows') return;
      var tag = root.tagName;
      var cl = root.classList;
      if(tag === 'SPAN' && !(cl && (cl.contains('switch') || cl.contains('sw')))) return;
      if(tag === 'PRE' || tag === 'CODE' || tag === 'SVG' || tag === 'PATH' || tag === 'USE' ||
         tag === 'IMG' || tag === 'BR' || tag === 'HR' || tag === 'TD' || tag === 'TH') return;
      if(tag === 'TR' && root.parentElement && root.parentElement.id === 'flowBody') return;
      if(cl && (cl.contains('json-view') || cl.contains('raw-view') || cl.contains('hex-view') ||
        cl.contains('vbody') || cl.contains('jrow') || cl.contains('rawrow') ||
        cl.contains('qd-jn-wrap') || cl.contains('qd-jtree-scroll') || cl.contains('qd-tbl-scroll') ||
        cl.contains('ov-table') || cl.contains('work-group') || cl.contains('work-item'))) return;
    }
    const inputs = [];
    if(root.matches && root.matches('.switch input[type=checkbox],.sw input[type=checkbox]')) inputs.push(root);
    if((root.nodeType === 9 || root.firstElementChild) && root.querySelectorAll) root.querySelectorAll('.switch input[type=checkbox],.sw input[type=checkbox]').forEach(x=>inputs.push(x));
    inputs.forEach(input=>{
      input.setAttribute('role','switch');
      if((input.labels && Array.from(input.labels).some(label => label.textContent.trim() || label.getAttribute('aria-label') || label.getAttribute('aria-labelledby'))) || input.hasAttribute('aria-label') || input.hasAttribute('aria-labelledby')) return;
      const wrap = input.parentElement, section = input.closest('.section');
      const sibling = wrap && wrap.nextElementSibling;
      const text = (sibling && sibling.textContent.trim()) || (wrap && wrap.getAttribute('title')) || (section && section.querySelector('h4')?.textContent.trim()) || t('common.switch_label');
      input.setAttribute('aria-label',text);
    });
  }
  mount(document);
  new MutationObserver(function(records){
    for(var i = 0; i < records.length; i++){
      var record = records[i];
      if(shouldSkipSwitchMutation(record)) continue;
      var added = record.addedNodes;
      for(var j = 0; j < added.length; j++){
        if(added[j].nodeType === 1) mount(added[j]);
      }
    }
  }).observe(document.documentElement,{childList:true,subtree:true});
})();

// ---- 表单保存分派----
// 全应用**唯一**的 Ctrl+S 入口：按「后注册 = 更上层」的顺序找第一个可见的弹窗，
// 只调用它自己的保存动作，其余按键一律不碰（浏览器默认行为保留）。
// 为什么不塞进可配置快捷键表（SC_DEFAULT）：那张表只覆盖「清空列表」，且这里要的是
// 「哪个弹窗在最上面」的作用域语义，不是全局命令。
const QSAVE = (function(){
  const regs = [];
  let seq = 0;
  let bound = false;
  function bind(){
    if(bound) return;
    bound = true;
    document.addEventListener('keydown', function(e){
      if(e.defaultPrevented) return;                 // 代码编辑器等已自行处理
      if(!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if(String(e.key || '').toLowerCase() !== 's') return;
      const ordered = regs.slice().sort(function(a, b){
        return (b.priority - a.priority) || (b.seq - a.seq);
      });
      for(let i = 0; i < ordered.length; i++){
        const r = ordered[i];
        let open = false;
        try{ open = !!(r.isOpen && r.isOpen()); }catch(err){ open = false; }
        if(!open) continue;
        e.preventDefault();
        if(r.stopPropagation && e.stopImmediatePropagation) e.stopImmediatePropagation();
        // 按住不放的自动重复或仅阻断型弹窗（save 为空）：拦下默认保存但不触发保存回调
        if(e.repeat || typeof r.save !== 'function') return;
        if(window.EDX && typeof EDX.flushAll === 'function') EDX.flushAll();
        try{ r.save(); }catch(err){ console.error('[QSAVE]', r.id, err); }
        return;
      }
    });
  }
  function register(id, isOpen, save, opts){
    const o = opts || {};
    const i = regs.findIndex(r => r.id === id);
    const item = {
      id,
      isOpen,
      save: typeof save === 'function' ? save : null,
      priority: typeof o.priority === 'number' ? o.priority : 0,
      stopPropagation: !!o.stopPropagation,
      seq: ++seq
    };
    if(i >= 0) regs[i] = item; else regs.push(item);
    bind();
  }
  function unregister(id){
    const i = regs.findIndex(r => r.id === id);
    if(i >= 0) regs.splice(i, 1);
  }
  return { register, unregister };
})();
window.QSAVE = QSAVE;
