// ============================================================
//  编辑器增强 EDX（2026-11-04 创建；2026-11-11 内核换装 CodeMirror 6）
//  需求：所有编辑器页面 Ctrl+F 查找 / Ctrl+H 替换（同一浮层）+ 压缩 / 美化。
//
//  设计要点（2026-11-11 重写）
//  --------------------------
//  · **内核 = CodeMirror 6**（vendored `editor.bundle.js` → `window.QCM`）：
//    文本存放/撤销栈/视口渲染/命中计算/替换事务全部交给 CM6；
//    「第 N/M 项」计数与面板皮肤仍由本模块自绘（CM6 官方面板没有计数，且会占编辑器布局）。
//  · **textarea 退化为「值镜像」**：隐藏的原 textarea 保留在 DOM（`.value` 读写兼容既有
//    业务代码），CM6 每次 doc 变化回写 `ta.value` 并派发 input 事件；外部写 `ta.value`
//    后派发 input 也会同步进 CM6（双向桥）。
//  · **命中高亮 = CM6 Decoration**（只装饰可视区，天然增量），不再用 fixed 叠层重绘。
//  · **替换 = CM6 单事务**：单次替换 / 全部替换都进 CM6 undo 栈（全部替换 = 一步撤销）。
//  · **Esc 分层**：面板开着时 Esc 只关面板并 stopPropagation。
//  · Ctrl+F 不收起已展开的替换行；Ctrl+H 直接进替换模式（定板 2026-11-11）。
//  · 快捷键：Ctrl+F / Ctrl+H / Enter（下一个）/ Shift+Enter（上一个）/ F3 / Shift+F3 /
//    Esc（关面板）/ Ctrl+Alt+Enter（全部替换）。
// ============================================================
var EDX = (function(){
  var ALL = [];                              // 存活状态
  var LAST = { cs: false, re: false };       // 跨编辑器只记「开关」；查找词随编辑器走
  var wired = false;
  var Q = null;                              // window.QCM（惰性取：editor.bundle.js 先于本脚本加载）
  var HIT_EFFECT = null;                     // CM6 StateEffect：设置命中集合

  function el(tag, cls, text){
    var e = document.createElement(tag);
    if(cls) e.className = cls;
    if(text != null) e.textContent = text;
    return e;
  }
  function q1(sel){ return sel ? document.querySelector(sel) : null; }
  function core(){
    if(!Q){ Q = window.QCM || null; }
    if(Q && !HIT_EFFECT){ HIT_EFFECT = Q.StateEffect.define(); }
    return Q;
  }

  var MIRROR_SYNC_MAX = 16 * 1024;
  var MIRROR_DEBOUNCE_MS = 120;
  var FIND_DEBOUNCE_DOC_MIN = 32 * 1024;
  var FIND_DEBOUNCE_MS = 80;
  var _cmHighlightExt = null;
  var _cmPythonLang = null;

  var PY_KEYWORDS = {
    and: 1, as: 1, assert: 1, async: 1, await: 1, break: 1, case: 1, class: 1,
    continue: 1, def: 1, del: 1, elif: 1, else: 1, except: 1, finally: 1, for: 1,
    from: 1, global: 1, if: 1, import: 1, in: 1, is: 1, lambda: 1, match: 1,
    nonlocal: 1, not: 1, or: 1, pass: 1, raise: 1, return: 1, try: 1, while: 1,
    with: 1, yield: 1
  };
  var PY_BUILTINS = {
    abs: 1, all: 1, any: 1, bool: 1, bytearray: 1, bytes: 1, callable: 1, chr: 1,
    classmethod: 1, dict: 1, dir: 1, enumerate: 1, eval: 1, exec: 1, filter: 1,
    float: 1, format: 1, frozenset: 1, getattr: 1, hasattr: 1, hash: 1, hex: 1,
    id: 1, input: 1, int: 1, isinstance: 1, issubclass: 1, iter: 1, len: 1,
    list: 1, map: 1, max: 1, min: 1, next: 1, object: 1, open: 1, ord: 1, pow: 1,
    print: 1, property: 1, range: 1, repr: 1, reversed: 1, round: 1, set: 1,
    setattr: 1, slice: 1, sorted: 1, staticmethod: 1, str: 1, sum: 1, super: 1,
    tuple: 1, type: 1, vars: 1, zip: 1, Exception: 1, ValueError: 1, TypeError: 1,
    KeyError: 1, RuntimeError: 1, IndexError: 1, AttributeError: 1
  };

  function pyConsumeString(stream, state){
    var q = state.strQuote;
    var triple = q.length === 3;
    var ch = q[0];
    while(!stream.eol()){
      var next = stream.next();
      if(next === '\\'){
        if(!stream.eol()) stream.next();
        continue;
      }
      if(triple){
        if(next === ch && stream.match(ch + ch, true)){
          state.strQuote = null;
          return 'string';
        }
      } else if(next === ch){
        state.strQuote = null;
        return 'string';
      }
    }
    if(!triple) state.strQuote = null;
    return 'string';
  }

  function getPythonLang(Qc){
    if(_cmPythonLang) return _cmPythonLang;
    if(!Qc || !Qc.StreamLanguage || !Qc.tags) return [];
    _cmPythonLang = Qc.StreamLanguage.define({
      name: 'python',
      languageData: { commentTokens: { line: '#' } },
      tokenTable: {
        comment: Qc.tags.lineComment,
        keyword: Qc.tags.keyword,
        self: Qc.tags.self,
        atom: Qc.tags.atom,
        bool: Qc.tags.bool,
        null: Qc.tags.null,
        string: Qc.tags.string,
        number: Qc.tags.number,
        meta: Qc.tags.meta,
        operator: Qc.tags.operator,
        punctuation: Qc.tags.punctuation,
        bracket: Qc.tags.bracket,
        property: Qc.tags.propertyName,
        typeName: Qc.tags.typeName,
        className: Qc.tags.className,
        defName: Qc.tags.definition(Qc.tags.variableName),
        func: Qc.tags.function(Qc.tags.variableName),
        builtin: Qc.tags.standard(Qc.tags.variableName),
        variable: Qc.tags.variableName
      },
      startState: function(){
        return { strQuote: null, afterDef: null, afterDot: false };
      },
      copyState: function(st){
        return { strQuote: st.strQuote, afterDef: st.afterDef, afterDot: st.afterDot };
      },
      token: function(stream, state){
        if(state.strQuote) return pyConsumeString(stream, state);
        if(stream.eatSpace()) return null;
        var ch = stream.peek();
        if(ch === '#'){
          state.afterDef = null;
          state.afterDot = false;
          stream.skipToEnd();
          return 'comment';
        }
        if(ch === '@' && stream.match(/^@[A-Za-z_][A-Za-z0-9_.]*/)){
          state.afterDef = null;
          state.afterDot = false;
          return 'meta';
        }
        if(stream.match(/^(?:[rRuUbBfF]|[fF][rR]|[rR][fF]|[bB][rR]|[rR][bB])?(?:"""|'''|"|')/)){
          var m = stream.current();
          state.afterDef = null;
          state.afterDot = false;
          state.strQuote = m.slice(-3) === '"""' ? '"""' : (m.slice(-3) === "'''" ? "'''" : m.slice(-1));
          return pyConsumeString(stream, state);
        }
        if(stream.match(/^0[xX][0-9a-fA-F_]+/) || stream.match(/^0[bB][01_]+/) || stream.match(/^0[oO][0-7_]+/) ||
           stream.match(/^(?:\d[\d_]*\.[\d_]*|\.\d[\d_]*|\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?[jJ]?/)){
          state.afterDef = null;
          state.afterDot = false;
          return 'number';
        }
        if(stream.match(/^[A-Za-z_][A-Za-z0-9_]*/)){
          var word = stream.current();
          if(state.afterDef === 'def'){
            state.afterDef = null;
            state.afterDot = false;
            return 'defName';
          }
          if(state.afterDef === 'class'){
            state.afterDef = null;
            state.afterDot = false;
            return 'className';
          }
          if(state.afterDot){
            state.afterDot = false;
            return stream.peek() === '(' ? 'func' : 'property';
          }
          if(PY_KEYWORDS[word]){
            state.afterDef = (word === 'def' || word === 'class') ? word : null;
            return 'keyword';
          }
          if(word === 'True' || word === 'False') return 'bool';
          if(word === 'None') return 'null';
          if(word === 'self' || word === 'cls') return 'self';
          if(PY_BUILTINS[word]) return 'builtin';
          if(stream.peek() === '(') return 'func';
          return 'variable';
        }
        if(ch === '.'){
          stream.next();
          state.afterDot = true;
          state.afterDef = null;
          return 'punctuation';
        }
        state.afterDot = false;
        state.afterDef = null;
        if(ch === '(' || ch === ')' || ch === '[' || ch === ']' || ch === '{' || ch === '}'){
          stream.next();
          return 'bracket';
        }
        if(ch === ',' || ch === ';' || ch === ':'){
          stream.next();
          return 'punctuation';
        }
        if(stream.match(/^(?:->|:=|\*\*|\/\/|==|!=|<=|>=|<<|>>)/) || stream.match(/^[+\-*/%&|^~<>=!]/)){
          return 'operator';
        }
        stream.next();
        return null;
      }
    });
    return _cmPythonLang;
  }

  function getHighlightExt(Qc){
    if(_cmHighlightExt) return _cmHighlightExt;
    _cmHighlightExt = Qc.syntaxHighlighting(Qc.HighlightStyle.define([
      // token → CSS 变量按 hljs 同名 scope 映射，保证编辑区与详情区同色。
      { tag: Qc.tags.propertyName, color: 'var(--hl-attr, inherit)' },
      { tag: Qc.tags.attributeName, color: 'var(--hl-attr, inherit)' },
      { tag: [Qc.tags.string, Qc.tags.attributeValue, Qc.tags.docString, Qc.tags.special(Qc.tags.string)], color: 'var(--hl-string, inherit)' },
      { tag: [Qc.tags.number, Qc.tags.integer, Qc.tags.float], color: 'var(--hl-number, inherit)' },
      { tag: [Qc.tags.bool, Qc.tags.null, Qc.tags.atom, Qc.tags.literal], color: 'var(--hl-literal, inherit)' },
      { tag: [Qc.tags.punctuation, Qc.tags.separator, Qc.tags.bracket, Qc.tags.squareBracket, Qc.tags.paren, Qc.tags.brace], color: 'var(--hl-punctuation, inherit)' },
      { tag: Qc.tags.tagName, color: 'var(--hl-name, inherit)' },
      { tag: Qc.tags.angleBracket, color: 'var(--hl-tag, inherit)' },
      { tag: [Qc.tags.meta, Qc.tags.documentMeta, Qc.tags.processingInstruction, Qc.tags.annotation], color: 'var(--hl-meta, inherit)' },
      { tag: [Qc.tags.comment, Qc.tags.lineComment, Qc.tags.blockComment, Qc.tags.docComment], color: 'var(--hl-comment, inherit)', fontStyle: 'var(--hl-comment-fs, normal)' },
      { tag: [Qc.tags.keyword, Qc.tags.controlKeyword, Qc.tags.definitionKeyword, Qc.tags.moduleKeyword, Qc.tags.operatorKeyword, Qc.tags.self], color: 'var(--hl-keyword, inherit)' },
      { tag: Qc.tags.operator, color: 'var(--hl-operator, inherit)' },
      { tag: Qc.tags.variableName, color: 'var(--hl-variable, inherit)' },
      { tag: Qc.tags.typeName, color: 'var(--hl-type, inherit)' },
      { tag: Qc.tags.className, color: 'var(--hl-title-class, var(--hl-class, var(--hl-type, inherit)))' },
      { tag: [Qc.tags.function(Qc.tags.variableName), Qc.tags.function(Qc.tags.propertyName), Qc.tags.definition(Qc.tags.variableName), Qc.tags.definition(Qc.tags.propertyName)], color: 'var(--hl-title-function, var(--hl-title, var(--hl-attr, inherit)))' },
      { tag: Qc.tags.standard(Qc.tags.variableName), color: 'var(--hl-built-in, var(--hl-type, inherit))' },
      { tag: Qc.tags.regexp, color: 'var(--hl-regexp, var(--hl-string, inherit))' },
      { tag: Qc.tags.escape, color: 'var(--hl-char-escape, var(--hl-regexp, var(--hl-literal, inherit)))' },
      { tag: [Qc.tags.link, Qc.tags.url], color: 'var(--hl-link, var(--hl-string, inherit))' },
      { tag: Qc.tags.heading, color: 'var(--hl-section, inherit)' },
      { tag: Qc.tags.strong, color: 'var(--hl-strong, inherit)' },
      { tag: Qc.tags.emphasis, color: 'var(--hl-emphasis, inherit)' },
      { tag: Qc.tags.invalid, color: 'var(--hl-deletion, var(--hl-name, inherit))' }
    ]));
    return _cmHighlightExt;
  }

  function flushMirror(st){
    if(!st) return;
    if(st.mirrorTimer){ clearTimeout(st.mirrorTimer); st.mirrorTimer = 0; }
    if(!st.mirrorDirty) return;
    st.mirrorDirty = false;
    if(!st.el || !st.el.isConnected || !st.h || typeof st.h._mirrorNow !== 'function') return;
    st.h._mirrorNow();
  }
  function flush(el){ if(el && el._edx) flushMirror(el._edx); }
  function flushAll(){
    for(var i = 0; i < ALL.length; i++){
      if(ALL[i] && ALL[i].mirrorDirty) flushMirror(ALL[i]);
    }
  }

  // ---------- 生命周期 ----------
  function alive(){
    for(var i = ALL.length - 1; i >= 0; i--){
      var st = ALL[i];
      var ok = st.el && st.el.isConnected;
      if(ok) continue;
      if(st.mirrorTimer){ clearTimeout(st.mirrorTimer); st.mirrorTimer = 0; }
      if(st.qTimer){ clearTimeout(st.qTimer); st.qTimer = 0; }
      if(st.ro){ try{ st.ro.disconnect(); }catch(e){} st.ro = null; }
      if(st.roRaf){ cancelAnimationFrame(st.roRaf); st.roRaf = 0; }
      try{ if(st.h) st.h.destroy(); }catch(e){}
      if(st.w && st.w.parentNode) st.w.parentNode.removeChild(st.w);
      if(st.timer){ clearInterval(st.timer); st.timer = 0; }
      ALL.splice(i, 1);
    }
    for(var j = _cmThemeEntries.length - 1; j >= 0; j--){
      var ent = _cmThemeEntries[j];
      if(!ent || !ent.el || !ent.el.isConnected) _cmThemeEntries.splice(j, 1);
    }
  }

  function wire(){
    if(wired) return;
    wired = true;
    var _geomRaf = 0;
    function syncAllOpen(){
      if(_geomRaf) return;
      _geomRaf = requestAnimationFrame(function(){
        _geomRaf = 0;
        for(var i = 0; i < ALL.length; i++) if(ALL[i].open) syncGeom(ALL[i]);
      });
    }
    document.addEventListener('scroll', syncAllOpen, true);
    window.addEventListener('resize', syncAllOpen);
    document.addEventListener('pointerdown', function(e){
      var tgt = e && e.target;
      for(var i = 0; i < ALL.length; i++){
        var st = ALL[i];
        if(!st || !st.mirrorDirty) continue;
        var wrap = st.h && st.h.wrap;
        if(tgt && ((wrap && wrap.contains(tgt)) || (st.w && st.w.contains(tgt)))) continue;
        flushMirror(st);
      }
    }, true);
    window.addEventListener('beforeunload', flushAll);
    window.addEventListener('pagehide', flushAll);
    document.addEventListener('change', function(){
      setTimeout(function(){
        alive();
        for(var i = 0; i < ALL.length; i++) if(ALL[i].bMin) updActs(ALL[i]);
      }, 0);
    }, true);
  }

  // ---------- 查询构造（对齐 EDX 旧口径） ----------
  // 非正则模式：`\n \t \r \\` 反转义成真实字符；其余按字面（CM6 literal 查询不做正则元字符解释）
  function unescapeQ(q){
    return q.replace(/\\(n|t|r|\\)/g, function(_, c){
      return c === 'n' ? '\n' : c === 't' ? '\t' : c === 'r' ? '\r' : '\\';
    });
  }

  // ---------- 命中计算（CM6 SearchQuery，文档顺序） ----------
  function compute(st, keepCur, skipPaint){
    var oldHit = null, oldText = '';
    if(keepCur && st.hits.length && st.cur >= 0){
      oldHit = st.hits[st.cur];
      try{ oldText = st.h.view.state.sliceDoc(oldHit[0], oldHit[1]); }catch(e){ oldText = ''; }
    }
    st.err = ''; st.capped = false; st.hits = [];
    if(!st.q){ st.cur = -1; if(!skipPaint) paintHits(st); return; }
    var view = st.h.view, doc = view.state.doc;
    var qq = null;
    try{
      if(st.re){
        qq = new Q.SearchQuery({ search: st.q, caseSensitive: st.cs, regexp: true });
      } else {
        qq = new Q.SearchQuery({ search: unescapeQ(st.q), caseSensitive: st.cs, literal: true });
      }
      var cur = qq.getCursor(view.state, 0, doc.length), m, guard = 0;
      while(!(m = cur.next()).done){
        st.hits.push([m.value.from, m.value.to]);
        if(++guard > 20000){ st.capped = true; break; }   // 防病态正则拖死界面
      }
    }catch(e){
      st.err = QI18N.t('ex.regex_invalid'); st.hits = []; st.cur = -1; if(!skipPaint) paintHits(st); return;
    }
    if(!st.hits.length){ st.cur = -1; if(!skipPaint) paintHits(st); return; }
    if(oldHit){
      // 尽量「跟随同一处文本」：先找同偏移同文本；再找 >= 原偏移的同文本；否则按原偏移
      var idx = -1;
      for(var i = 0; i < st.hits.length; i++){
        if(st.hits[i][0] === oldHit[0] && doc.sliceString(st.hits[i][0], st.hits[i][1]) === oldText){ idx = i; break; }
      }
      if(idx < 0){
        for(var j = 0; j < st.hits.length; j++){
          if(st.hits[j][0] >= oldHit[0] && doc.sliceString(st.hits[j][0], st.hits[j][1]) === oldText){ idx = j; break; }
        }
      }
      if(idx < 0){
        idx = st.hits.length - 1;
        for(var k = 0; k < st.hits.length; k++){ if(st.hits[k][0] >= oldHit[0]){ idx = k; break; } }
      }
      st.cur = idx;
    } else if(st.cur < 0 || st.cur >= st.hits.length){
      // 首次搜索：从光标之后的第一处开始（VS Code 口径）；N 始终等于它在文档里的序号
      var pos = view.state.selection.main.head || 0, k2 = 0;
      for(k2 = 0; k2 < st.hits.length; k2++){ if(st.hits[k2][0] >= pos) break; }
      st.cur = k2 >= st.hits.length ? 0 : k2;
    }
    if(!skipPaint) paintHits(st);
  }

  // ---------- 命中高亮（CM6 Decoration，只画可视区） ----------
  function paintHits(st){
    if(!st.h || !st.h.view) return;
    st.h.view.dispatch({ effects: HIT_EFFECT.of({ hits: st.hits, cur: st.cur, open: st.open }) });
  }

  function hitExtensions(){
    var field = Q.StateField.define({
      create: function(){ return { hits: [], cur: -1, open: false }; },
      update: function(val, tr){
        for(var i = 0; i < tr.effects.length; i++){
          if(tr.effects[i].is(HIT_EFFECT)) return tr.effects[i].value;
        }
        return val;
      }
    });
    function HitsPlugin(view){ this.deco = buildDeco(view); }
    HitsPlugin.prototype.update = function(u){
      var changed = u.docChanged || u.viewportChanged;
      for(var i = 0; !changed && i < u.transactions.length; i++){
        if(u.transactions[i].effects.some(function(e){ return e.is(HIT_EFFECT); })) changed = true;
      }
      if(changed) this.deco = buildDeco(u.view);
    };
    var plugin = Q.ViewPlugin.fromClass(HitsPlugin, {
      decorations: function(v){ return v.deco; }
    });
    function buildDeco(view){
      var s = view.state.field(field), marks = [];
      if(!s.open || !s.hits.length) return Q.Decoration.none;
      var vis = view.visibleRanges || [];
      for(var i = 0; i < s.hits.length; i++){
        var h = s.hits[i];
        if(h[1] <= h[0]) continue;                       // 零宽命中不装饰（无法 mark 空区间）
        var seen = false;
        for(var v = 0; v < vis.length; v++){ if(h[1] >= vis[v].from && h[0] <= vis[v].to){ seen = true; break; } }
        if(!seen) continue;
        marks.push(Q.Decoration.mark({ class: 'edx-hit' + (i === s.cur ? ' cur' : '') }).range(h[0], h[1]));
      }
      return marks.length ? Q.Decoration.set(marks, true) : Q.Decoration.none;
    }
    return [field, plugin];
  }

  // ---------- 面板定位 ----------
  function rectOf(st){
    if(st.h && st.h.view) return st.h.view.dom.getBoundingClientRect();
    var t = st.el; if(!t || !t.isConnected) return null;
    return t.getBoundingClientRect();
  }

  function syncGeom(st){
    var r = rectOf(st);
    if(!r || r.width <= 0 || r.height <= 0){ close(st); return; }
    if(st.w && !st.w.hidden) placeWidget(st, r);
  }

  function placeWidget(st, r){
    var w = st.w, ww = w.offsetWidth || 340;
    var left = r.right - ww - 8;
    if(left < 6) left = 6;
    w.style.left = left + 'px';
    w.style.top = (r.top + 6) + 'px';
  }

  function updCount(st){
    if(!st.w) return;
    if(st.err){
      QFINDBAR.setStatus(st.w, { text: st.err, bad: true, hasHits: false, boxBad: true });
      st.qin.classList.add('edx-bad');
      return;
    }
    st.qin.classList.remove('edx-bad');
    if(!st.q){
      QFINDBAR.setStatus(st.w, { text: '', bad: false, hasHits: false, boxBad: false });
      return;
    }
    if(!st.hits.length){
      QFINDBAR.setStatus(st.w, { text: QI18N.t('common.no_results'), bad: true, hasHits: false, boxBad: false });
      return;
    }
    QFINDBAR.setStatus(st.w, {
      text: QI18N.t('ex.hit_pos', { cur: st.cur + 1, total: st.hits.length, cap: st.capped ? '+' : '' }),
      bad: false,
      hasHits: true,
      boxBad: false
    });
  }

  // ---------- 定位当前命中（单次事务同步选区、滚动与命中装饰，不抢焦点） ----------
  function reveal(st){
    if(st.cur < 0 || !st.hits.length){ paintHits(st); syncGeom(st); updCount(st); return; }
    var h = st.hits[st.cur], view = st.h.view;
    view.dispatch({
      selection: { anchor: h[0], head: h[1] },
      effects: [
        Q.EditorView.scrollIntoView(h[0], { y: 'nearest' }),
        HIT_EFFECT.of({ hits: st.hits, cur: st.cur, open: st.open })
      ]
    });
    syncGeom(st);
    updCount(st);
  }

  function step(st, d){
    if(st.qTimer){ clearTimeout(st.qTimer); st.qTimer = 0; compute(st, true, true); }
    if(!st.hits.length){ reveal(st); return; }
    st.cur = (st.cur + d + st.hits.length) % st.hits.length;
    reveal(st);
  }

  // ---------- 写回 ----------
  function isReadOnly(st){
    return !!(st.readOnly || st.h.readOnly);
  }
  function applyText(st, start, end, text){
    if(isReadOnly(st)) return false;
    st.h.view.dispatch({ changes: { from: start, to: end, insert: text } });
    return true;
  }

  // 正则模式：按该处匹配展开 $& / $1..$99 / $$ / $` / $'（与旧实现一致）
  function expandRep(st, rep, start, end, docText){
    if(!st.re) return rep;
    var re;
    try{ re = new RegExp(st.q, st.cs ? 'g' : 'gi'); }catch(e){ return rep; }
    re.lastIndex = start;
    var m = re.exec(docText);
    if(!m || m.index !== start) return rep;
    return rep.replace(/\$(\$|&|`|'|\d{1,2})/g, function(_, t){
      if(t === '$') return '$';
      if(t === '&') return m[0];
      if(t === '`') return docText.slice(0, start);
      if(t === "'") return docText.slice(end);
      var i = parseInt(t, 10);
      if(!i) return '$' + t;
      return (i < m.length && m[i] != null) ? m[i] : '';
    });
  }

  function replaceOne(st){
    if(st.qTimer){ clearTimeout(st.qTimer); st.qTimer = 0; compute(st, true, true); }
    if(!st.hits.length){ if(st.q){ compute(st, false, true); } reveal(st); return; }
    if(st.cur < 0) st.cur = 0;
    var h = st.hits[st.cur], view = st.h.view;
    var rep = expandRep(st, st.rin.value, h[0], h[1], view.state.doc.toString());
    if(!applyText(st, h[0], h[1], rep)) return;
    compute(st, false, true);
    var at = h[0] + rep.length, k = 0;
    for(k = 0; k < st.hits.length; k++){ if(st.hits[k][0] >= at) break; }
    st.cur = k >= st.hits.length ? (st.hits.length ? 0 : -1) : k;
    reveal(st);
  }

  function replaceAll(st){
    if(st.qTimer){ clearTimeout(st.qTimer); st.qTimer = 0; compute(st, true, true); }
    if(!st.hits.length) return;
    var view = st.h.view, docText = view.state.doc.toString(), rep = st.rin.value;
    var changes = [], i;
    if(st.re){
      for(i = 0; i < st.hits.length; i++){
        var h = st.hits[i];
        changes.push({ from: h[0], to: h[1], insert: expandRep(st, rep, h[0], h[1], docText) });
      }
    } else {
      for(i = 0; i < st.hits.length; i++){
        changes.push({ from: st.hits[i][0], to: st.hits[i][1], insert: rep });
      }
    }
    var n = st.hits.length;
    if(isReadOnly(st)) return;
    view.dispatch({ changes: changes });           // 单事务 ⇒ 一步撤销
    compute(st);
    paintHits(st);
    updCount(st);
    toast(QI18N.t('ex.replaced_n', { n: n, cap: st.capped ? '+' : '' }));
  }

  // ---------- 压缩 / 美化 ----------
  // 类型判定：
  // · 声明 json / xml / html ⇒ 按声明走；
  // · 声明 text（或空）⇒ **嗅探内容**。以前只要有声明就照用，于是「类型=文本」的 JSON
  // 点美化只会弹「非 JSON，不处理」（用户截图那个 bug）。
  // · 嗅探口径与详情视图同一个入口 bodySniffHead（去 BOM / )]}' / for(;;); / while(1);）。
  function sniff(v){
    var s = bodySniffHead(String(v || '').slice(0, 256));
    if(!s) return 'text';
    if(s[0] === '{' || s[0] === '[') return 'json';
    if(s[0] === '<') return 'xml';
    return 'text';
  }
  function detectType(st){
    var declared = '';
    try{ if(typeof st.opts.type === 'function') declared = String(st.opts.type() || '').toLowerCase(); }catch(e){}
    if(declared === 'python' || declared === 'py') return 'python';
    if(declared === 'json' || declared === 'xml' || declared === 'html') return declared;
    // 只取前 256 字符做嗅探：CM6 的 doc.toString 是整篇复制（2.5MB 正文 × 每次 attach 太多）
    var head = '';
    try{
      var view = st.h && st.h.view;
      head = view ? view.state.doc.sliceString(0, 256) : String(st.h.get() || '').slice(0, 256);
    }catch(e){ head = ''; }
    return sniff(head);                            // 'json' / 'xml' / 'text'
  }

  // 剥 BOM / 反 XSSI 前缀。offset = 被剥掉的字符数，用来把 JSON.parse 的 position
  // 换算回**编辑器原文**偏移（不换算的话报错光标会差几个字）。
  function stripJsonPrefix(s){
    var raw = String(s || ''), i = 0;
    if(raw.charCodeAt(0) === 0xFEFF) i = 1;
    var rest = raw.slice(i);
    var m = rest.match(/^\s*(?:\)\]\}'\s*|for\s*\(\s*;\s*;\s*\)\s*;|while\s*\(\s*1\s*\)\s*;)/);
    if(m) i += m[0].length;
    return { text: raw.slice(i), offset: i };
  }

  // JSON.parse 报错 ⇒ 行列。不同 WebView2 / V8 给的字段不一样（position 或 line+column），
  // 统一自己数一遍，保证「第 X 行第 Y 列」在任何版本上都指同一个字符。
  function jsonErrPos(text, e){
    var msg = String((e && e.message) || QI18N.t('ex.json_syntax_err'));
    var pos = -1, m = /position\s+(\d+)/i.exec(msg);
    if(m) pos = Number(m[1]);
    else {
      var ml = /line\s+(\d+)\s+column\s+(\d+)/i.exec(msg);
      if(ml){
        var ln = Math.max(1, Number(ml[1])), col = Math.max(1, Number(ml[2])), p = 0, cur = 1;
        while(cur < ln && p < text.length){ if(text[p] === '\n') cur++; p++; }
        pos = p + col - 1;
      }
    }
    if(!(pos >= 0)) pos = 0;
    if(pos > text.length) pos = text.length;
    var line = 1, lineStart = 0;
    for(var i = 0; i < pos; i++){ if(text[i] === '\n'){ line++; lineStart = i + 1; } }
    return { pos: pos, line: line, column: pos - lineStart + 1,
             msg: msg.replace(/\s*\(line\s+\d+\s+column\s+\d+\)\s*$/i, '').trim() };
  }

  // 扫描字符串外的**数字 token**：>=16 位整数或 >=3 位指数 ⇒ 重排会丢精度。
  function jsonNumberRisk(text){
    var s = String(text || ''), i = 0, n = s.length, inStr = false;
    while(i < n){
      var c = s[i];
      if(inStr){
        if(c === '\\'){ i += 2; continue; }
        if(c === '"') inStr = false;
        i++; continue;
      }
      if(c === '"'){ inStr = true; i++; continue; }
      if(c === '-' || (c >= '0' && c <= '9')){
        var j = i;
        while(j < n && /[-+0-9.eE]/.test(s[j])) j++;
        var tok = s.slice(i, j);
        if(/^-?\d{16,}$/.test(tok) || /^[-+]?\d*\.?\d+[eE][-+]?\d{3,}$/.test(tok)) return tok.slice(0, 24);
        i = j; continue;
      }
      i++;
    }
    return '';
  }

  // 把光标/选区挪到出错字符（并滚动到可见），让「定位」真的落到编辑器里。
  function selectRange(st, from, to){
    try{
      var view = st.h && st.h.view;
      if(!view) return;
      view.dispatch({ selection: { anchor: from, head: to },
                      effects: Q.EditorView.scrollIntoView(from, { y: 'center' }) });
      view.focus();
    }catch(e){}
  }

  function transform(st, kind){
    var type = detectType(st);
    var v = st.h.get();
    if(type === 'text'){
      toast(QI18N.t('ex.not_json_xml'));          // 定板：非可处理内容只提示、内容不动
      return;
    }
    if(type === 'xml' || type === 'html'){
      if(kind === 'min'){ toast(QI18N.t('ex.xml_no_minify')); return; }
      var px = xmlPretty(v);
      if(px === v){ toast(QI18N.t('ex.already_pretty')); return; }
      if(!applyText(st, 0, v.length, px)) return;
      if(st.open){ compute(st, true); paintHits(st); syncGeom(st); }
      updCount(st);
      return;
    }
    // JSON（剥掉 BOM / 反 XSSI 前缀再解析，避免合法内容被挡）
    var pre = stripJsonPrefix(v), obj;
    // ：美化/压缩是 parse→stringify（重排 token，不是只重排空白），会**静默改值**：
    // {"id":1234567890123456789} → …800、1e400 → null。这是要重发出去的请求体 ⇒ 先拦。
    var risky = jsonNumberRisk(pre.text);
    if(risky){ toast(QI18N.t('ex.risky_number', { val: risky })); return; }
    try{ obj = JSON.parse(pre.text); }
    catch(e){
      var p = jsonErrPos(pre.text, e);
      var at = Math.min(v.length, p.pos + pre.offset);
      selectRange(st, at, Math.min(v.length, at + 1));
      toast(QI18N.t('ex.json_fmt_err', { line: p.line, col: p.column, msg: p.msg }));
      return;
    }
    var out = (kind === 'min') ? JSON.stringify(obj) : JSON.stringify(obj, null, 2);
    if(out == null) return;
    if(out === v){ toast(kind === 'min' ? QI18N.t('ex.already_minified') : QI18N.t('ex.already_pretty')); return; }
    if(!applyText(st, 0, v.length, out)) return;
    if(st.open){ compute(st, true); paintHits(st); syncGeom(st); }
    updCount(st);
  }

  function updActs(st){
    if(!st.bMin) return;
    var type = detectType(st);
    var on = (type === 'json' || type === 'xml' || type === 'html');
    st.bMin.disabled = false;                       // 定板：不禁用，点了给 toast 反馈
    st.bMax.disabled = false;
    if (on) QI18N.setTip(st.bMin, 'ex.minify_tip'); else QI18N.setTip(st.bMin, 'ex.not_json_xml_tip');
    if (on) QI18N.setTip(st.bMax, 'ex.pretty_tip'); else QI18N.setTip(st.bMax, 'ex.not_json_xml_tip');
  }

  // ---------- 面板 ----------
  function buildWidget(st){
    var w = el('div', 'edx-find qfind qfind-float');
    w.hidden = true;
    w._edxSt = st;

    var chev = el('button', 'qicon sm qfind-btn edx-ico edx-chev', '\u203a'); chev.type = 'button'; QI18N.setTip(chev, 'ex.toggle_replace');
    var ui = QFINDBAR.createFindRow({
      leadingEl: chev,
      rowClass: 'edx-frow',
      inputClass: 'edx-q',
      optClass: 'edx-tog',
      countClass: 'edx-cnt',
      btnClass: 'edx-ico',
      placeholder: QI18N.t('common.find_placeholder')
    });
    var frow = ui.row, qin = ui.qin, tCs = ui.tCs, tRe = ui.tRe, cnt = ui.cnt,
        bPrev = ui.bPrev, bNext = ui.bNext, bClose = ui.bClose;

    var rrow = el('div', 'edx-rrow');
    rrow.hidden = true;
    var rin = el('input', 'edx-r'); rin.type = 'text'; rin.spellcheck = false; rin.placeholder = QI18N.t('ex.replace');
    var bOne = el('button', 'edx-rep', QI18N.t('ex.replace')); bOne.type = 'button'; QI18N.setTip(bOne, 'ex.replace_cur');
    var bAll = el('button', 'edx-rep', QI18N.t('ex.replace_all')); bAll.type = 'button'; QI18N.setTip(bAll, 'ex.replace_all_tip');
    [rin, bOne, bAll].forEach(function(n){ rrow.appendChild(n); });

    w.appendChild(frow);
    w.appendChild(rrow);
    document.body.appendChild(w);
    st.w = w; st.qin = qin; st.rin = rin; st.cnt = cnt; st.rrow = rrow;
    st.tCs = tCs; st.tRe = tRe; st.chev = chev;

    function runQueryNow(){
      if(st.qTimer){ clearTimeout(st.qTimer); st.qTimer = 0; }
      st.q = qin.value;
      if(st.composing) return;
      compute(st, true, true);
      reveal(st);
    }
    function onQuery(){
      st.q = qin.value;
      if(st.composing) return;
      if(st.qTimer){ clearTimeout(st.qTimer); st.qTimer = 0; }
      var docLen = (st.h && st.h.view && st.h.view.state && st.h.view.state.doc) ? st.h.view.state.doc.length : 0;
      if(st.q && docLen > FIND_DEBOUNCE_DOC_MIN){
        st.qTimer = setTimeout(runQueryNow, FIND_DEBOUNCE_MS);
        return;
      }
      runQueryNow();
    }
    qin.addEventListener('input', onQuery);
    qin.addEventListener('compositionstart', function(){ st.composing = true; });
    qin.addEventListener('compositionend', function(){ st.composing = false; runQueryNow(); });
    rin.addEventListener('input', function(){ st.rep = rin.value; });
    tCs.addEventListener('click', function(){ st.cs = !st.cs; LAST.cs = st.cs; tCs.classList.toggle('on', st.cs); runQueryNow(); });
    tRe.addEventListener('click', function(){ st.re = !st.re; LAST.re = st.re; tRe.classList.toggle('on', st.re); runQueryNow(); });
    chev.addEventListener('click', function(){ setReplace(st, rrow.hidden, true); });
    bPrev.addEventListener('click', function(){ step(st, -1); });
    bNext.addEventListener('click', function(){ step(st, 1); });
    bClose.addEventListener('click', function(){ close(st); });
    bOne.addEventListener('click', function(){ replaceOne(st); });
    bAll.addEventListener('click', function(){ replaceAll(st); });
    w.addEventListener('keydown', function(e){
      if(e.isComposing || e.keyCode === 229) return;
      if(e.key === 'Escape'){ e.preventDefault(); e.stopPropagation(); close(st); return; }
      if(e.key === 'Enter' && (e.ctrlKey || e.metaKey) && e.altKey){ e.preventDefault(); replaceAll(st); return; }
      if(e.key === 'Enter'){
        e.preventDefault();
        if(e.target === rin){ replaceOne(st); return; }
        step(st, e.shiftKey ? -1 : 1);
        return;
      }
      if((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'f' || e.key === 'F')){ e.preventDefault(); open(st, false); return; }
      if((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'h' || e.key === 'H')){ e.preventDefault(); open(st, true); return; }
      if(e.key === 'F3'){ e.preventDefault(); step(st, e.shiftKey ? -1 : 1); return; }
    });
  }

  function setReplace(st, on, focusIt){
    st.rrow.hidden = !on;
    st.chev.classList.toggle('on', on);
    if(on && focusIt){ try{ st.rin.focus(); st.rin.select(); }catch(e){} }
  }

  function selRange(st){
    try{
      var r = st.h.view.state.selection.main;
      return [r.from, r.to];
    }catch(e){ return [0, 0]; }
  }

  function open(st, withReplace){
    if(!st.h) return;
    if(!st.w) buildWidget(st);
    alive();
    st.open = true;
    if(!st.q){
      var sel = selRange(st), s = Math.min(sel[0], sel[1]), e2 = Math.max(sel[0], sel[1]);
      if(e2 > s){
        var selText = st.h.view.state.sliceDoc(s, e2);
        if(selText.indexOf('\n') < 0) st.q = selText;
      }
    }
    st.qin.value = st.q;
    st.tCs.classList.toggle('on', st.cs);
    st.tRe.classList.toggle('on', st.re);
    setReplace(st, !!withReplace || !st.rrow.hidden, false);
    st.w.hidden = false;
    compute(st, true, true);
    reveal(st);
    try{ st.qin.focus(); st.qin.select(); }catch(e){}
    if(st.timer){ clearInterval(st.timer); st.timer = 0; }
    if(st.ro){ try{ st.ro.disconnect(); }catch(e){} st.ro = null; }
    if(typeof ResizeObserver === 'function' && st.h && st.h.view && st.h.view.dom){
      st.ro = new ResizeObserver(function(){
        if(!st.open) return;
        if(st.roRaf) return;
        st.roRaf = requestAnimationFrame(function(){
          st.roRaf = 0;
          if(!st.open) return;
          if(!st.el || !st.el.isConnected){ close(st); return; }
          syncGeom(st);
        });
      });
      st.ro.observe(st.h.view.dom);
    }
  }

  function close(st){
    st.open = false;
    st.hits = [];
    st.cur = -1;
    if(st.qTimer){ clearTimeout(st.qTimer); st.qTimer = 0; }
    if(st.ro){ try{ st.ro.disconnect(); }catch(e){} st.ro = null; }
    if(st.roRaf){ cancelAnimationFrame(st.roRaf); st.roRaf = 0; }
    if(st.w) st.w.hidden = true;
    paintHits(st);
    if(st.timer){ clearInterval(st.timer); st.timer = 0; }
    if(st.qin) st.qin.classList.remove('edx-bad');
    if(st.h){ try{ st.h.view.focus(); }catch(e){} }
  }

  // ---------- CM6 handle（textarea ↔ CM6 双向桥） ----------
  // 语言扩展：JSON → lezer-json；XML / HTML → lezer-xml。
  // HTML 复用 xml 词法**是故意的**：详情视图（QHL_LANG.html → 'xml'）走同一套 hljs xml 词法，
  // 两处颜色才对得上；也免去为 HTML 引入 lang-html（会拖进 autocomplete / css / js 三包）。
  function pickLangExt(opts, head){
    var t = '';
    try{ t = (typeof opts.type === 'function') ? String(opts.type() || '') : ''; }catch(e){}
    t = String(t || '').toLowerCase();
    if(t === 'python' || t === 'py'){
      try{
        if(Q && typeof Q.python === 'function') return Q.python();
        return getPythonLang(Q);
      }catch(e){ return []; }
    }
    // ：未声明 / 声明 text 时按内容嗅探（与 detectType 同口径）。
    // 以前只认声明 ⇒「类型=文本」的重写正文、断点执行器正文、WS 消息、重发正文全无色，
    // 而同一份 JSON 在详情视图有色 —— 旧的上色兜底（codeHL / paintReBodyHL）已被 CM6 短路。
    if(t !== 'json' && t !== 'xml' && t !== 'html'){
      var sn = sniff(String(head == null ? '' : head));
      if(sn === 'json') t = 'json';
      else if(sn === 'xml') t = 'xml';
    }
    try{
      if(t === 'json') return Q.json();
      if((t === 'xml' || t === 'html') && typeof Q.xml === 'function') return Q.xml();
    }catch(e){}
    return [];
  }

  function isDarkNow(){
    return !document.documentElement.classList.contains('light');
  }
  var _cmThemeEntries = [];
  var _cmThemeObsBound = false;
  var _cmLastDark = null;
  function ensureCmThemeObserver(){
    if(_cmThemeObsBound || typeof MutationObserver !== 'function') return;
    _cmThemeObsBound = true;
    _cmLastDark = isDarkNow();
    var obs = new MutationObserver(function(){
      var dark = isDarkNow();
      if(dark === _cmLastDark) return;
      _cmLastDark = dark;
      for(var i = _cmThemeEntries.length - 1; i >= 0; i--){
        var ent = _cmThemeEntries[i];
        if(!ent || !ent.view || !ent.el || !ent.el.isConnected){
          _cmThemeEntries.splice(i, 1);
          continue;
        }
        try{
          ent.view.dispatch({ effects: ent.comp.reconfigure(mkTheme(ent.el, dark)) });
        }catch(e){}
      }
    });
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  }

  function mkTheme(t, dark){
    var cs = getComputedStyle(t);
    var pad = cs.padding || '10px 12px';
    var useDark = (typeof dark === 'boolean') ? dark : isDarkNow();
    return Q.EditorView.theme({
      '&': { height: '100%', backgroundColor: 'transparent', color: 'inherit' },
      '&.cm-focused': { outline: 'none' },
      '.cm-scroller': { overflow: 'auto', fontFamily: cs.fontFamily, fontSize: cs.fontSize, lineHeight: cs.lineHeight },
      '.cm-content': { padding: pad, caretColor: 'var(--k-codefg, var(--fg))', minHeight: '100%' },
      '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--k-codefg, var(--fg))', borderLeftWidth: '1.5px' },
      '.cm-gutters': { backgroundColor: 'transparent', border: 'none', color: 'var(--k-ln)', fontFamily: cs.fontFamily, fontSize: cs.fontSize, lineHeight: cs.lineHeight },
      '.cm-lineNumbers .cm-gutterElement': { padding: '0 10px 0 8px' },
      '.cm-activeLine': { backgroundColor: 'transparent' },
      '.cm-activeLineGutter': { backgroundColor: 'transparent' },
      '.cm-selectionBackground': { backgroundColor: 'var(--accent-a15) !important' },
      '&.cm-focused .cm-selectionBackground': { backgroundColor: 'var(--accent-a15) !important' },
      '.edx-hit': { backgroundColor: 'var(--accent-a15)', borderRadius: '2px' },
      '.edx-hit.cur': { boxShadow: 'inset 0 0 0 1px var(--accent)' }
    }, { dark: useDark });
  }

  function mkHandle(st){
    var t = st.el;
    var Qc = core();
    if(!Qc || !Qc.EditorView) return null;
    var cs = getComputedStyle(t);
    var wrap = el('div', 'edx-cm');
    var parent = t.parentNode;
    if(parent && parent.classList && parent.classList.contains('code-hlwrap')){
      wrap.style.position = 'absolute';
      wrap.style.inset = '0';
    } else {
      wrap.style.flex = '1 1 auto';
      wrap.style.minWidth = '0';
      wrap.style.minHeight = '0';
    }
    var h0 = t.offsetHeight || 0;
    if(h0 > 0) wrap.style.height = h0 + 'px';
    if(/\bresize:\s*vertical/i.test(t.getAttribute('style') || '') || cs.resize === 'vertical'){ wrap.classList.add('rs'); }
    wrap._edxSt = st;
    parent.insertBefore(wrap, t.nextSibling);
    t.style.display = 'none';
    t.dataset.cm = '1';
    // 旧的高亮/行号层在迁移后不再使用，直接藏掉（功能由 CM6 接管）
    try{
      var sib = parent.querySelector(':scope > pre');
      if(sib) sib.style.display = 'none';
      var ed = t.closest('.code-editor');
      if(ed){ var g = ed.querySelector('.code-gutter'); if(g) g.style.display = 'none'; }
      var qg = t.parentNode && t.parentNode.parentNode && t.parentNode.parentNode.querySelector('.qs-gutter');
      if(qg) qg.style.display = 'none';
    }catch(e){}

    var langC = new Qc.Compartment(), roC = new Qc.Compartment(), wrC = new Qc.Compartment(), themeC = new Qc.Compartment(), intelC = new Qc.Compartment();
    var roExt = function(on){ return on ? [Qc.EditorState.readOnly.of(true), Qc.EditorView.editable.of(false)] : []; };
    var isPy = false;
    try{
      var _declared = (typeof st.opts.type === 'function') ? String(st.opts.type() || '').toLowerCase() : '';
      isPy = (_declared === 'python' || _declared === 'py');
    }catch(e){}
    var intelCtx = null;
    var buildIntelExt = function(){
      if(!isPy || !window.QPY_INTEL || typeof window.QPY_INTEL.extensions !== 'function') return [];
      return window.QPY_INTEL.extensions({
        readOnly: !!st.readOnly,
        getPhase: st.opts.getPhase,
        onDiagnostics: st.opts.onDiagnostics,
        checkUrl: st.opts.checkUrl,
        _onCtx: function(c){ intelCtx = c; }
      });
    };
    var pyHighKeymap = [];
    var pyExtraExt = [];
    if(isPy){
      if(Qc.indentUnit && typeof Qc.indentUnit.of === 'function') pyExtraExt.push(Qc.indentUnit.of('    '));
      if(typeof Qc.closeBrackets === 'function') pyExtraExt.push(Qc.closeBrackets());
      var pyAcKeys = [];
      if(typeof Qc.completionStatus === 'function' && typeof Qc.acceptCompletion === 'function'){
        pyAcKeys.push({ key: 'Enter', run: function(v){ return Qc.completionStatus(v.state) === 'active' ? Qc.acceptCompletion(v) : false; } });
        pyAcKeys.push({ key: 'Tab', run: function(v){ return Qc.completionStatus(v.state) === 'active' ? Qc.acceptCompletion(v) : false; } });
      }
      if(typeof Qc.completionStatus === 'function' && typeof Qc.closeCompletion === 'function'){
        pyAcKeys.push({ key: 'Escape', run: function(v){ return Qc.completionStatus(v.state) ? Qc.closeCompletion(v) : false; } });
      }
      if(typeof Qc.startCompletion === 'function'){
        pyAcKeys.push({ key: 'Ctrl-Space', run: Qc.startCompletion });
      }
      if(pyAcKeys.length){
        pyHighKeymap = (Qc.Prec && typeof Qc.Prec.highest === 'function')
          ? Qc.Prec.highest(Qc.keymap.of(pyAcKeys))
          : Qc.keymap.of(pyAcKeys);
      }
    }

    var view = new Qc.EditorView({
      state: Qc.EditorState.create({
        doc: t.value,
        extensions: [
          Qc.history(),
          pyHighKeymap,
          Qc.keymap.of([].concat(
            (isPy && Array.isArray(Qc.closeBracketsKeymap)) ? Qc.closeBracketsKeymap : [],
            (isPy && Array.isArray(Qc.completionKeymap)) ? Qc.completionKeymap : [],
            Qc.defaultKeymap,
            Qc.historyKeymap,
            [
              Qc.indentWithTab,
              { key: 'Mod-f', run: function(v){ var s = v._edxSt; if(s){ open(s, false); return true; } return false; } },
              { key: 'Mod-h', run: function(v){ var s = v._edxSt; if(s){ open(s, true); return true; } return false; } },
              { key: 'F3', run: function(v){ var s = v._edxSt; if(s && s.open){ step(s, 1); return true; } return false; } },
              { key: 'Shift-F3', run: function(v){ var s = v._edxSt; if(s && s.open){ step(s, -1); return true; } return false; } },
              { key: 'Escape', run: function(v){ var s = v._edxSt; if(s && s.open){ close(s); return true; } return false; } },
              { key: 'Ctrl-Alt-Enter', run: function(v){ var s = v._edxSt; if(s && s.open){ replaceAll(s); return true; } return false; } },
              { key: 'Mod-Alt-Enter', run: function(v){ var s = v._edxSt; if(s && s.open){ replaceAll(s); return true; } return false; } }
            ]
          )),
          pyExtraExt,
          st.gutter ? Qc.lineNumbers() : [],
          Qc.drawSelection(),
          Qc.highlightSelectionMatches(),
          Qc.bracketMatching(),
          wrC.of(st.wrap === false ? [] : Qc.EditorView.lineWrapping),
          roC.of(roExt(st.readOnly)),
          langC.of(pickLangExt(st.opts, t.value)),
          intelC.of(buildIntelExt()),
          Qc.EditorView.updateListener.of(function(u){
            if(u.docChanged){
              mirrorOut();
              // 只在「判定结果变了」时才重配语言，避免每敲一个键都重排词法
              try{
                var _k = langKeyOf();
                if(_k !== curLang){
                  curLang = _k;
                  view.dispatch({ effects: langC.reconfigure(pickLangExt(st.opts, view.state.doc.sliceString(0, 256))) });
                }
              }catch(e){}
            }
            if((u.docChanged || u.selectionSet) && typeof st.opts.onSel === 'function'){
              try{ var r = u.view.state.selection.main; st.opts.onSel(r.from, r.to, u.view); }catch(e){}
            }
          }),
          hitExtensions(),
          getHighlightExt(Qc),
          themeC.of(mkTheme(t, isDarkNow()))
        ]
      }),
      parent: wrap
    });
    if(intelCtx && window.QPY_INTEL && typeof window.QPY_INTEL.bindView === 'function'){
      window.QPY_INTEL.bindView(view, intelCtx);
    }
    _cmThemeEntries.push({ view: view, el: t, comp: themeC });
    ensureCmThemeObserver();

    // 语言随正文动态嗅探，避免空规则粘贴 JSON 后无法着色。
    var curLang = '';
    function langKeyOf(){
      var t = '';
      try{ t = (typeof st.opts.type === 'function') ? String(st.opts.type() || '') : ''; }catch(e){}
      t = String(t || '').toLowerCase();
      if(t === 'python' || t === 'py') return 'python';
      if(t === 'json' || t === 'xml' || t === 'html') return (t === 'html') ? 'xml' : t;
      try{
        var sn = sniff(view.state.doc.sliceString(0, 256));
        return (sn === 'json' || sn === 'xml') ? sn : 'text';
      }catch(e){ return 'text'; }
    }
    try{ curLang = langKeyOf(); }catch(e){ curLang = 'text'; }

    var mirroring = false;
    function mirrorNow(){
      if(mirroring || !t.isConnected) return;
      mirroring = true;
      try{
        var txt = view.state.doc.toString();
        if(t.value !== txt){
          t.value = txt;
          t.dispatchEvent(new Event('input', { bubbles: true }));
        }
      } finally { mirroring = false; }
    }
    function mirrorOut(){
      if(mirroring || !t.isConnected) return;
      if(view.state.doc.length <= MIRROR_SYNC_MAX){
        if(st.mirrorTimer){ clearTimeout(st.mirrorTimer); st.mirrorTimer = 0; }
        st.mirrorDirty = false;
        mirrorNow();
        return;
      }
      st.mirrorDirty = true;
      if(st.mirrorTimer) clearTimeout(st.mirrorTimer);
      st.mirrorTimer = setTimeout(function(){
        st.mirrorTimer = 0;
        if(!st.mirrorDirty) return;
        st.mirrorDirty = false;
        mirrorNow();
      }, MIRROR_DEBOUNCE_MS);
    }
    function taInput(){
      if(mirroring) return;
      if(st.mirrorTimer){ clearTimeout(st.mirrorTimer); st.mirrorTimer = 0; }
      st.mirrorDirty = false;
      var v = view.state.doc.toString();
      if(t.value !== v){ view.dispatch({ changes: { from: 0, to: v.length, insert: t.value } }); }
    }
    function onEditorBlur(){ flushMirror(st); }
    t.addEventListener('input', taInput);
    t.addEventListener('change', taInput);
    if(view.contentDOM) view.contentDOM.addEventListener('blur', onEditorBlur);

    st.h = {
      view: view,
      wrap: wrap,
      _mirrorNow: mirrorNow,
      get: function(){
        if(st.mirrorDirty) flushMirror(st);
        return view.state.doc.toString();
      },
      set: function(v){
        if(st.mirrorTimer){ clearTimeout(st.mirrorTimer); st.mirrorTimer = 0; }
        st.mirrorDirty = false;
        if(view.state.doc.toString() === v) return;
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: v } });
      },
      sel: function(){ var r = view.state.selection.main; return [r.from, r.to]; },
      insert: function(txt){
        var r = view.state.selection.main;
        var s = String(txt == null ? '' : txt);
        view.dispatch({
          changes: { from: r.from, to: r.to, insert: s },
          selection: { anchor: r.from + s.length }
        });
      },
      focus: function(){ try{ view.focus(); }catch(e){} },
      setWrap: function(on){ view.dispatch({ effects: wrC.reconfigure(on ? Qc.EditorView.lineWrapping : []) }); },
      setReadOnly: function(on){
        st.readOnly = !!on;
        view.dispatch({ effects: roC.reconfigure(roExt(on)) });
        if(isPy && window.QPY_INTEL && typeof window.QPY_INTEL.setReadOnly === 'function'){
          window.QPY_INTEL.setReadOnly(view, st.readOnly);
        }
      },
      setLang: function(){
        try{ curLang = langKeyOf(); }catch(e){}
        var head = '';
        try{ head = view.state.doc.sliceString(0, 256); }catch(e){ head = ''; }
        view.dispatch({ effects: langC.reconfigure(pickLangExt(st.opts, head)) });
      },
      destroy: function(){
        if(st.mirrorTimer){ clearTimeout(st.mirrorTimer); st.mirrorTimer = 0; }
        st.mirrorDirty = false;
        if(st.qTimer){ clearTimeout(st.qTimer); st.qTimer = 0; }
        if(st.ro){ try{ st.ro.disconnect(); }catch(e){} st.ro = null; }
        if(st.roRaf){ cancelAnimationFrame(st.roRaf); st.roRaf = 0; }
        try{
          t.removeEventListener('input', taInput);
          t.removeEventListener('change', taInput);
          if(view.contentDOM) view.contentDOM.removeEventListener('blur', onEditorBlur);
          view.destroy();
        }catch(e){}
        if(wrap.parentNode) wrap.parentNode.removeChild(wrap);
      }
    };
    view._edxSt = st;
    return st.h;
  }

  // ---------- 接线 ----------
  // 外部直接写`.value`（不派发 input）后手动同步进 CM6（重发窗口重开这类路径用）
  function sync(el){
    if(el && el._edx && el._edx.h && el._edx.h.set){ try{ el._edx.h.set(el.value); }catch(e){} }
  }
  function attach(t, opts){
    if(!t) return null;
    if(t.dataset.edx){
      // 兼容先写 value 再调 autoX 的既有代码，先同步值再刷按钮。
      if(t._edx && t._edx.h){ try{ t._edx.h.set(t.value); }catch(e){} }
      if(t._edx) updActs(t._edx);
      return null;
    }
    if(!core() || !core().EditorView){ return null; }   // editor.bundle.js 未加载：保持原状
    alive();
    t.dataset.edx = '1';
    opts = opts || {};
    wire();
    var st = { el: t, opts: opts, q: '', cs: !!LAST.cs, re: !!LAST.re,
               hits: [], cur: -1, open: false, timer: 0, qTimer: 0,
               mirrorTimer: 0, mirrorDirty: false, ro: null, roRaf: 0, rep: '',
               gutter: !!opts.gutter, wrap: opts.wrap, readOnly: !!opts.readOnly };
    ALL.push(st);
    if(!mkHandle(st)) return null;

    var bar = q1(opts.acts);
    if(bar){
      var bMin = el('button', 'edx-act re-link', QI18N.t('ex.minify')); bMin.type = 'button';
      var bMax = el('button', 'edx-act re-link', QI18N.t('ex.pretty')); bMax.type = 'button';
      bMin.addEventListener('click', function(){ transform(st, 'min'); });
      bMax.addEventListener('click', function(){ transform(st, 'max'); });
      bar.appendChild(bMin); bar.appendChild(bMax);
      st.bMin = bMin; st.bMax = bMax;
    }
    updActs(st);
    t._edx = st;
    return st;
  }

  function refresh(el){ if(el && el._edx) updActs(el._edx); }
  function setWrap(el, on){ if(el && el._edx && el._edx.h) el._edx.h.setWrap(!!on); }
  function setReadOnly(el, on){ if(el && el._edx && el._edx.h) el._edx.h.setReadOnly(!!on); }
  function setLang(el){ if(el && el._edx && el._edx.h && el._edx.h.setLang) el._edx.h.setLang(); }
  function getValue(el){ return (el && el._edx && el._edx.h) ? el._edx.h.get() : (el ? el.value : ''); }
  function setValue(el, v){ if(el && el._edx && el._edx.h) el._edx.h.set(v); else if(el) el.value = v; }
  function getSelection(el){
    if(el && el._edx && el._edx.h && el._edx.h.sel) return el._edx.h.sel();
    if(el && typeof el.selectionStart === 'number') return [el.selectionStart, el.selectionEnd || el.selectionStart];
    return [0, 0];
  }
  function insertAtCursor(el, text){
    var s = String(text == null ? '' : text);
    if(el && el._edx && el._edx.h && el._edx.h.insert){
      el._edx.h.insert(s);
      return;
    }
    if(!el) return;
    var start = (typeof el.selectionStart === 'number') ? el.selectionStart : el.value.length;
    var end = (typeof el.selectionEnd === 'number') ? el.selectionEnd : start;
    el.value = el.value.slice(0, start) + s + el.value.slice(end);
    try{ el.selectionStart = el.selectionEnd = start + s.length; }catch(e){}
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  function focus(el){ if(el && el._edx && el._edx.h) el._edx.h.focus(); }
  function nextDiagnostic(el){
    if(el && el._edx && el._edx.h && el._edx.h.view && window.QPY_INTEL && typeof window.QPY_INTEL.nextDiagnostic === 'function'){
      return window.QPY_INTEL.nextDiagnostic(el._edx.h.view);
    }
    return false;
  }
  function triggerLint(el){
    if(el && el._edx && el._edx.h && el._edx.h.view && window.QPY_INTEL && typeof window.QPY_INTEL.triggerLint === 'function'){
      window.QPY_INTEL.triggerLint(el._edx.h.view);
    }
  }

  // ---- 各编辑区接线（渲染后调用；同一元素重复调用无副作用）----
  function autoRpd(){
    alive();
    var h = document.getElementById('rpdHeaders');
    var b = document.getElementById('rpdBody');
    if(b) attach(b, { acts: '#rpdBodyActs' });
    if(h) attach(h, { acts: '#rpdHdrActs', type: function(){ return 'text'; } });
  }
  function autoRe(){
    alive();
    var b = document.getElementById('reBodyVal');
    var p = document.getElementById('reReqPath');
    if(b) attach(b, { acts: '#reBodyActs', gutter: true, wrap: state.reBodyWrap !== false,
      type: function(){ return normReBodyType(reDraft.bodyType); } });
    if(p) attach(p, { acts: '#reReqActs', gutter: true, wrap: false, type: function(){ return 'text'; } });
  }
  function autoBp(){
    alive();
    var b = document.getElementById('bpBodyEdit');
    if(!b) return;
    attach(b, { acts: '#bpBodyActs', gutter: true, wrap: state.bpBodyWrap !== false, type: function(){
      var s = document.getElementById('bpBodyType');
      var v = s ? String(s.value || '').toLowerCase() : '';
      if(v === 'json' || v === 'xml') return v;
      if(v) return 'text';
      return '';
    } });
  }
  function autoWs(){
    alive();
    var t = document.getElementById('wsEText');
    if(t) attach(t, { acts: '#wsEdActs', wrap: false });
  }
  function autoQs(extra){
    alive();
    var t = document.getElementById('qsCode');
    if(!t) return;
    var o = extra || {};
    attach(t, {
      gutter: true,
      wrap: false,
      type: function(){ return 'python'; },
      getPhase: o.getPhase,
      onDiagnostics: o.onDiagnostics,
      checkUrl: o.checkUrl,
      onSel: function(from, _to, view){
        try{
          var p = document.getElementById('qsPos');
          if(!p) return;
          if(view && view.state && view.state.doc){
            var pos = Math.max(0, Math.min(from, view.state.doc.length));
            var ln = view.state.doc.lineAt(pos);
            p.textContent = QI18N.t('ex.cursor_pos', { line: ln.number, col: pos - ln.from + 1 });
            return;
          }
          if(typeof E === 'object' && E && typeof E.code === 'string'){
            var before = E.code.slice(0, from);
            var lines = before.split('\n');
            p.textContent = QI18N.t('ex.cursor_pos', { line: lines.length, col: lines[lines.length - 1].length + 1 });
          }
        }catch(e){}
      } });
  }

  function openForElement(el){
    if(!el || !el.closest) return false;
    var box = el.closest('.edx-cm, .edx-find');
    var st = box && box._edxSt;
    if(!st){
      var ed = el.closest('.cm-editor');
      if(ed && ed.parentElement && ed.parentElement._edxSt) st = ed.parentElement._edxSt;
    }
    if(!st && el.tagName === 'TEXTAREA'){
      for(var i = 0; i < ALL.length; i++){
        if(ALL[i].el === el){ st = ALL[i]; break; }
      }
    }
    if(!st) return false;
    open(st, false);
    return true;
  }

  return { attach: attach, refresh: refresh, sync: sync, flush: flush, flushAll: flushAll, openForElement: openForElement,
           setWrap: setWrap, setReadOnly: setReadOnly, setLang: setLang,
           nextDiagnostic: nextDiagnostic, triggerLint: triggerLint,
           getValue: getValue, setValue: setValue, getSelection: getSelection, insertAtCursor: insertAtCursor, focus: focus,
           autoRpd: autoRpd, autoRe: autoRe, autoBp: autoBp, autoWs: autoWs, autoQs: autoQs };
})();

const MAIN_MODAL_SHOW_SEL = [
  '.bpdlgmask', '.thdlgmask', '.rpd', '.overlay',
  '.modal', '.dlg-mask', '#cfmDlg', '.qd-mask',
  '#settingsDrawer', '#cmdPalette', '.redlg', '.cgdlg', '.namedlg'
].join(', ');
const MAIN_MODAL_BLOCK_SEL = [
  '.bpdlgmask.show', '.thdlgmask.show', '.rpd.show', '.overlay.show',
  '.modal.show', '.dlg-mask.show', '#cfmDlg.show', '.qd-mask.show',
  '#settingsDrawer.show', '#drawer.open', '#cmdPalette.show',
  '#cmdPalette:not([hidden])', '.redlg.show', '.cgdlg.show', '.namedlg.show'
].join(', ');

const MAIN_TRANSIENT_MENU_SEL = '.menu, .colmenu, .qmenu, .ctxmenu, #flowMenu, #bodyMenu, #detMenu';

// 主窗口内独立可选数据面板（会话详情由 detail 分支专用处理，不走此通用作用域）
const MAIN_DATA_SCOPE_SEL = [
  '#restRespBodyHost',
  '#restRawHost',
  '#restRespBody',
  '.rest-resp',
  '#statsList',
  '#logList',
  '.ai-msgs',
  '.ai-hist-list',
  '[data-sel-scope]'
].join(', ');

function isMainElVisible(el){
  if(!el || !el.isConnected || el.hidden) return false;
  if(el.closest && el.closest('[hidden]')) return false;
  return !!(el.getClientRects && el.getClientRects().length > 0);
}

// 用 getElementsByClassName('show') + ID 直查替代全树 15 项复杂 querySelector，
// 在详情含数千高亮 <span> 节点时将 pointerdown 遮罩检查从全树遍历降为 O(带 show 类节点数)。
function hasMainBlockingOverlay(){
  const drawer = document.getElementById('drawer');
  if(drawer && drawer.classList && drawer.classList.contains('open')) return true;
  const cp = document.getElementById('cmdPalette');
  if(cp && !cp.hidden) return true;
  const shown = document.getElementsByClassName('show');
  for(let i = 0; i < shown.length; i++){
    const el = shown[i];
    if(el && el.matches && el.matches(MAIN_MODAL_SHOW_SEL)) return true;
  }
  return false;
}

function isFlowListVisible(){
  const rs = $('#restStage');
  if(rs && !rs.hidden && isMainElVisible(rs)) return false;
  const hv = $('#histView');
  if(hv && !hv.hidden && isMainElVisible(hv)) return false;
  const ft = $('#flowTable');
  if(!ft || !ft.isConnected || ft.hidden) return false;
  if(ft.closest && ft.closest('[hidden]')) return false;
  return true;
}

function findMainDataScope(node){
  if(!node) return null;
  const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  if(!el || !el.closest) return null;
  const dp = $('#detailPane');
  if(dp && dp.contains(el)) return null;
  const ft = $('#flowTable');
  if(ft && ft.contains(el)) return null;
  const sc = el.closest(MAIN_DATA_SCOPE_SEL);
  if(!sc || (dp && dp.contains(sc)) || !isMainElVisible(sc)) return null;
  return sc;
}

function clearSelectionOutside(keepRoot){
  try{
    const sel = window.getSelection();
    if(!sel || sel.rangeCount === 0) return;
    if(keepRoot && sel.anchorNode && keepRoot.contains(sel.anchorNode) &&
       (!sel.focusNode || keepRoot.contains(sel.focusNode))){
      return;
    }
    sel.removeAllRanges();
  }catch(_e){}
}

// 回到列表或关闭详情时主动清理详情区残留焦点与选区：
// #flowTable 不可聚焦且 user-select:none，Chromium 点击列表行不会自动清除详情区焦点或折叠光标。
function clearDetailAreaFocus(){
  const dp = $('#detailPane');
  if(!dp) return;
  const ae = document.activeElement;
  if(ae && ae !== document.body && dp.contains(ae)){
    try{ ae.blur(); }catch(_e){}
  }
  try{
    const sel = window.getSelection();
    if(sel && sel.rangeCount > 0 &&
       ((sel.anchorNode && dp.contains(sel.anchorNode)) || (sel.focusNode && dp.contains(sel.focusNode)))){
      sel.removeAllRanges();
    }
  }catch(_e){}
}

function setMainInteractionArea(area, opts){
  const o = opts || {};
  state.lastArea = area;
  if(area === 'detail'){
    if(o.side === 'req' || o.side === 'resp') state.lastDetailPane = o.side;
    state.lastScopeEl = null;
    clearSelectionOutside(o.side === 'resp' ? $('#respPane') : $('#reqPane'));
    return;
  }
  if(area === 'scope'){
    state.lastScopeEl = o.scopeEl || null;
    clearDetailAreaFocus();
    clearSelectionOutside(o.scopeEl || null);
    return;
  }
  state.lastScopeEl = null;
  if(area === 'list'){
    if(o.clearDetail !== false) clearDetailAreaFocus();
    clearSelectionOutside(null);
    return;
  }
  clearDetailAreaFocus();
  clearSelectionOutside(null);
}

function classifyMainNode(node){
  if(!node) return { area: 'other', side: '', scopeEl: null };
  const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  if(!el) return { area: 'other', side: '', scopeEl: null };

  const dp = $('#detailPane');
  if(state.detailOpen && dp && dp.contains(el)){
    const respP = $('#respPane');
    const side = (respP && respP.contains(el)) ? 'resp' : 'req';
    return { area: 'detail', side, scopeEl: null };
  }

  const sc = findMainDataScope(el);
  if(sc) return { area: 'scope', side: '', scopeEl: sc };

  const rs = $('#restStage');
  if(rs && rs.contains(el)) return { area: 'other', side: '', scopeEl: null };
  const hv = $('#histView');
  if(hv && hv.contains(el)) return { area: 'other', side: '', scopeEl: null };

  const lp = $('#listPane');
  if(lp && lp.contains(el) && isFlowListVisible()){
    return { area: 'list', side: '', scopeEl: null };
  }

  return { area: 'other', side: '', scopeEl: null };
}

// 主窗口快捷键（Ctrl+A / Ctrl+C / Ctrl+F）共用的交互区域真源。
// 优先级：非 body 活动元素 → 非折叠文本选区 → 最近交互区域（state.lastArea）。
function resolveMainInteractionArea(){
  const detOpen = !!state.detailOpen;
  const dp = $('#detailPane');
  const respP = $('#respPane');
  const ae = document.activeElement;

  if(ae && ae !== document.body && ae !== document.documentElement){
    const hit = classifyMainNode(ae);
    if(hit.area !== 'other' || !(ae.closest && ae.closest(MAIN_TRANSIENT_MENU_SEL))){
      return hit;
    }
  }

  // 仅非折叠选区才代表用户正在操作文本，避免残留折叠光标劫持列表快捷键。
  try{
    const sel = window.getSelection();
    if(sel && !sel.isCollapsed && sel.rangeCount > 0 && String(sel).length > 0 && sel.anchorNode){
      const hit = classifyMainNode(sel.anchorNode);
      if(hit.area === 'detail' || hit.area === 'scope') return hit;
    }
  }catch(_e){}

  if(state.lastArea === 'detail'){
    if(detOpen && dp){
      const side = (state.lastDetailPane === 'resp' && respP) ? 'resp' : 'req';
      return { area: 'detail', side, scopeEl: null };
    }
    return isFlowListVisible()
      ? { area: 'list', side: '', scopeEl: null }
      : { area: 'other', side: '', scopeEl: null };
  }

  if(state.lastArea === 'scope'){
    if(state.lastScopeEl && isMainElVisible(state.lastScopeEl)){
      return { area: 'scope', side: '', scopeEl: state.lastScopeEl };
    }
    return { area: 'other', side: '', scopeEl: null };
  }

  if(state.lastArea === 'list'){
    return isFlowListVisible()
      ? { area: 'list', side: '', scopeEl: null }
      : { area: 'other', side: '', scopeEl: null };
  }

  return { area: 'other', side: '', scopeEl: null };
}

function selectDetailBodyAll(root, side){
  if(!root) return false;
  const vb = root.querySelector('.vbody');
  if(vb && typeof selectVirtualBodyAll === 'function' && selectVirtualBodyAll(vb)) return true;
  // 总览含 URL、基本信息表、连接表与 TLS 表多段数据，全选整个 .det-scroll（壳层标题与按钮因 user-select:none 自动排除）。
  if(side === 'req' && state.reqTab === 'overview'){
    selectTextWithin(root.querySelector('.det-scroll') || root);
    return true;
  }
  // 其余视图优先定位正文容器，避免把同级提示条（如「非 JSON 内容，已按原文展示」）圈进选区。
  const scope = root.querySelector('.json-view, .raw-view, .raw-view-inner, .hex-view, .hex-view-inner, .hdr-table, .kv-table, .ov-table, .multipart-table') ||
                root.querySelector('.det-scroll') ||
                root;
  selectTextWithin(scope);
  return true;
}

function selectScopedPanelAll(scopeEl){
  if(!scopeEl) return false;
  const root = (scopeEl.classList && scopeEl.classList.contains('rest-resp'))
    ? (scopeEl.querySelector('#restRespBodyHost, #restRawHost, #restRespBody') || scopeEl)
    : scopeEl;
  const vb = root.querySelector('.vbody');
  if(vb && typeof selectVirtualBodyAll === 'function' && selectVirtualBodyAll(vb)) return true;
  const inner = root.querySelector('.json-view, .raw-view, .raw-view-inner, .hex-view, .hex-view-inner, .hdr-table, .kv-table, .ov-table, .multipart-table, .plain-pre, .det-scroll') ||
                root;
  selectTextWithin(inner);
  return true;
}

function bindListKeyboard(){
  // 全窗口统一追踪最后交互区域，避免点击顶栏/侧栏/REST/AI 等区域时残留 list 或 detail 状态。
  // pointerdown 后浏览器会立即补发同目标 mousedown，去重避免每次点击把追踪与遮罩扫描跑两遍。
  let _lastTrackPtrAt = 0;
  let _lastTrackPtrTarget = null;
  const trackPointerArea = (e) => {
    const t = e && e.target;
    if(!t) return;
    if(e.type === 'pointerdown'){
      _lastTrackPtrAt = performance.now();
      _lastTrackPtrTarget = t;
    } else if(e.type === 'mousedown' && _lastTrackPtrTarget === t && (performance.now() - _lastTrackPtrAt) < 80){
      return;
    }
    const el = t.nodeType === Node.ELEMENT_NODE ? t : t.parentElement;
    if(!el) return;
    if(el.closest && el.closest(MAIN_TRANSIENT_MENU_SEL)) return;
    if(hasMainBlockingOverlay()) return;
    const hit = classifyMainNode(el);
    if(hit.area === 'detail'){
      setMainInteractionArea('detail', { side: hit.side });
    } else if(hit.area === 'scope'){
      setMainInteractionArea('scope', { scopeEl: hit.scopeEl });
    } else if(hit.area === 'list'){
      setMainInteractionArea('list');
    } else {
      setMainInteractionArea('other');
    }
  };
  document.addEventListener('pointerdown', trackPointerArea, true);
  document.addEventListener('mousedown', trackPointerArea, true);

  document.addEventListener('keydown', (e)=>{
    if(e.defaultPrevented) return;
    // 输入框/编辑器内不拦截（保留原生 Ctrl+A 等）
    if(isTypingEl(document.activeElement)) return;
    // 只读字段（.ro-field）自行处理 Ctrl+A 全选，不参与列表/详情区全选
    if(document.activeElement && document.activeElement.classList && document.activeElement.classList.contains('ro-field')) return;
    // 录制快捷键态由快捷键窗口负责，这里跳过
    if(window.QSC && QSC.isRecording && QSC.isRecording()) return;

    const key = e.key;

    // 其余全局命令已统一收编至 QSC（shortcuts_registry.js）；这里仅保留上下文感知的基础操作。
    // Ctrl+C = 复制 URL，上下文感知：只在「列表区且没有文本选区」时接手，其余一律放行。
    if((e.ctrlKey || e.metaKey) && !e.shiftKey && (key === 'c' || key === 'C')){
      if(hasTextSelection()) return;
      if(hasMainBlockingOverlay()) return;
      const resolved = resolveMainInteractionArea();
      if(resolved.area !== 'list') return;
      e.preventDefault();
      const _fs2 = (typeof selectedVisibleFlows === 'function') ? selectedVisibleFlows() : [];
      if(_fs2.length > 1 && typeof copyFlowPart === 'function'){ copyFlowPart(_fs2, 'url'); return; }
      const fc2 = _fs2[0] || curFlow(); if(fc2) copyText(flowURL(fc2), QI18N.t('fg.copied_label', { label: 'URL' }));
      return;
    }
    // Enter = 打开详情。只在焦点确实落在列表（或 body）上时触发，避免在弹窗/按钮上误触；
    // 输入框内的 Enter 已由上面的守卫放行（搜索框、命名框要用它）。
    if(key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey){
      if(hasMainBlockingOverlay()) return;
      const ae = document.activeElement;
      const resolved = resolveMainInteractionArea();
      if(resolved.area === 'list' && (ae === document.body || ($('#listPane') && $('#listPane').contains(ae)))){
        e.preventDefault();
        openDetail(); renderDetail();
      }
      return;
    }
    const ek = window.QPLAT ? QPLAT.eventKey(e) : String(key || '').toLowerCase();
    // 区域感知 Ctrl/Cmd+A
    if((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (key === 'a' || key === 'A')){
      // 主窗口有模态弹窗/抽屉/命令面板打开时，不抢占浮层内列表或兜底逻辑
      if(hasMainBlockingOverlay()) return;
      const resolved = resolveMainInteractionArea();
      if(resolved.area === 'list'){
        e.preventDefault();
        selectAllFlows();
        return;
      }
      if(resolved.area === 'detail'){
        e.preventDefault();
        const side = resolved.side === 'resp' ? 'resp' : 'req';
        const root = side === 'resp' ? $('#respBody') : $('#reqBody');
        selectDetailBodyAll(root, side);
        return;
      }
      if(resolved.area === 'scope' && resolved.scopeEl){
        e.preventDefault();
        selectScopedPanelAll(resolved.scopeEl);
        return;
      }
      // 其余壳层区域主动吞掉 Ctrl+A，绝不落到浏览器默认整页全选
      e.preventDefault();
      return;
    }

    // Shift+A：从锚点到“当前最后一条选中”的区间全选
    if(e.shiftKey && !e.ctrlKey && !e.metaKey && (key === 'A' || key === 'a')){
      if(hasMainBlockingOverlay() || !isFlowListVisible()) return;
      if(state.selAnchor && state.selectedId){
        e.preventDefault();
        selectRange(state.selAnchor, state.selectedId);
        return;
      }
    }

    // 删除选中会话（Del / Backspace）
    if(key === 'Delete' || key === 'Backspace'){
      if(hasMainBlockingOverlay() || !isFlowListVisible()) return;
      if(state.selectedIds.size){
        e.preventDefault();
        deleteSelectedFlows();
        return;
      }
    }

    // 上下方向键：在当前排序的可见列表中移动选中（含 Shift 连选、Alt 跳转首尾）。
    // 切换会话即视为回到调试列表操作，同步归位区域并清理详情区残留焦点与选区。
    if(key === 'ArrowDown' || key === 'ArrowUp'){
      if(hasMainBlockingOverlay() || !isFlowListVisible()) return;
      const order = (typeof currentVisibleRows === 'function' ? currentVisibleRows() : sortedFlows().filter(passFilter)).map(f => f.id);
      if(!order.length) return;
      e.preventDefault();
      setMainInteractionArea('list');
      const mod = (e.ctrlKey || e.metaKey);
      if(e.altKey && !e.shiftKey && !mod){
        const endId = (key === 'ArrowDown') ? order[order.length - 1] : order[0];
        selectOne(endId);
        if(virtEnsureVisible(endId)) paintSelection();
        return;
      }
      let idx = order.indexOf(state.selectedId);
      if(idx < 0) idx = key === 'ArrowDown' ? -1 : order.length;
      idx = key === 'ArrowDown' ? Math.min(idx + 1, order.length - 1) : Math.max(idx - 1, 0);
      const target = order[idx];
      if(e.shiftKey && !mod){
        // 连续选择：锚点不动，把区间扩到新目标（selectRange 会同步 selectedIds / selectedId 并重绘）
        const anchor = state.selAnchor || state.selectedId || target;
        state.selAnchor = anchor;
        selectRange(anchor, target);
        if(virtEnsureVisible(target)) paintSelection();
        return;
      }
      selectOne(target);                                  // 同步：state + 旧 DOM 蓝条
      // 虚拟化后目标行可能不在 DOM 里。virtEnsureVisible 内部会重建 #flowBody.innerHTML，
      // 新建的 tr 是干净的、**没有 .sel class**——所以重建后必须再 paintSelection 一次。
      // selectOne 里那次 paint 只对旧 DOM 有效，对重建后的 tr 没作用。
      if(virtEnsureVisible(target)) paintSelection();
      return;
    }

    // Esc：详情浮窗打开时先关浮窗（保留选中，与官方"退出 Esc"一致）；
    // 再次 Esc 才清空选中
    if(key === 'Escape'){
      if(state.detailOpen){
        closeDetail();
        return;
      }
      if(state.selectedIds.size){
        state.selectedIds = new Set();
        state.selectedId = null;
        state.selAnchor = null;
        state.selDimmed = false;
        paintSelection(); renderDetail();
      }
      return;
    }
  });
}

// 仅选中某个容器内的文本（模拟“区域内 Ctrl+A”）
function selectTextWithin(container){
  try{
    const range = document.createRange();
    range.selectNodeContents(container);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }catch(e){}
}

