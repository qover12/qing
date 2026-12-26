/* ===== 脚本功能页（主窗口菜单 + /script + /scriptedit + /scripttpl）===== */
/* ============================================================
   脚本功能（/script 列表、/scriptedit 编辑器、/scripttpl 模板）
   + 主窗口顶栏「脚本」图标右键菜单
 Python 脚本规则管理与编辑界面
   ============================================================ */
(function(){
  'use strict';
  var P = location.pathname.replace(/\/+$/, '');
  var IS_LIST = P === '/script';
  var IS_EDIT = P === '/scriptedit';
  var IS_TPL  = P === '/scripttpl';

  var API = {
    inter:    CORE + '/api/interceptors',
    file:     CORE + '/api/script/file',
    fileCopy: CORE + '/api/script/file/copy',
    env:      CORE + '/api/script/env',
    tpl:      CORE + '/api/script/tpl',
    logs:     CORE + '/api/script/logs',
    logStream:CORE + '/api/script/logs/stream',
    recent:   CORE + '/api/script/recent',
    dryrun:   CORE + '/api/script/dryrun',
    check:    CORE + '/api/script/check',
    pickfile: CORE + '/api/pickfile',
    fltVal:   CORE + '/api/filter/validate'
  };
  var TPL_KEY = 'qing.script.tpl.insert';
  var EDIT_KEY = 'qing.script.edit';
  var BUMP_KEY = 'qing.script.bump';
  var CON_WIDTH_KEY = 'qing.script.console.w';

  function qesc(s){
    return String(s == null ? '' : s).replace(/[&<>"]/g, function(c){
      return { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;' }[c];
    });
  }
  function qid(){ return 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
  function qtoast(msg){ try{ if(typeof toast === 'function') return toast(msg); }catch(e){} }
  function bump(){ try{ localStorage.setItem(BUMP_KEY, String(Date.now())); }catch(e){} }
  function intelTr(key, fallback, params){
    try{
      if(window.QI18N && typeof window.QI18N.t === 'function'){
        var res = window.QI18N.t(key, params);
        if(res && res !== key) return res;
      }
    }catch(e){}
    var out = String(fallback == null ? key : fallback);
    if(params && typeof params === 'object'){
      out = out.replace(/\{(\w+)\}/g, function(_, k){
        return (Object.prototype.hasOwnProperty.call(params, k) && params[k] != null)
          ? String(params[k]) : ('{' + k + '}');
      });
    }
    return out;
  }
  function updateDiagBadge(el, stats){
    if(!el) return;
    var s = stats || { errors: 0, warnings: 0, total: 0 };
    var errors = s.errors || 0;
    var warnings = s.warnings || 0;
    el.classList.remove('ok', 'warn', 'err');
    if(errors > 0 && warnings > 0){
      el.classList.add('err');
      el.textContent = intelTr('sc.intel_badge_both', '{errors} error(s), {warnings} warning(s)', { errors: errors, warnings: warnings });
    } else if(errors > 0){
      el.classList.add('err');
      el.textContent = intelTr('sc.intel_badge_errors', '{n} error(s)', { n: errors });
    } else if(warnings > 0){
      el.classList.add('warn');
      el.textContent = intelTr('sc.intel_badge_warnings', '{n} warning(s)', { n: warnings });
    } else {
      el.classList.add('ok');
      el.textContent = intelTr('sc.intel_badge_ok', 'OK');
    }
    el.setAttribute('data-tip', intelTr('sc.intel_badge_tip', 'Click to jump to next diagnostic'));
    el.hidden = false;
  }

  function reqJSON(url, opt){
    var o = opt ? Object.assign({}, opt) : {};
    if(!o.method || String(o.method).toUpperCase() === 'GET'){
      if(!o.cache) o.cache = 'no-store';
    }
    return fetch(url, o).then(function(r){
      if(!r.ok){
        return r.text().then(function(t){
          var err = new Error(t || ('HTTP ' + r.status));
          err.status = r.status;
          err.body = t;
          throw err;
        });
      }
      return r.json();
    });
  }
  function getInter(){ return reqJSON(API.inter); }
  function putInter(patch){
    return reqJSON(API.inter, { method:'PUT', headers:{'Content-Type':'application/json'}, body: JSON.stringify(patch) });
  }
  function getFile(name){ return reqJSON(API.file + '?name=' + encodeURIComponent(name)); }
  function getFileByRule(ruleId){ return reqJSON(API.file + '?ruleId=' + encodeURIComponent(ruleId)); }
  function saveFile(name, content){
    return reqJSON(API.file, { method:'PUT', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ name: name, content: content }) });
  }
  function deleteFile(name){
    return reqJSON(API.file + '?name=' + encodeURIComponent(name), { method:'DELETE', headers:{'Content-Type':'application/json'} });
  }
  function copyFile(from, to){
    return reqJSON(API.fileCopy, { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ from: from, to: to }) });
  }
  function getEnv(){ return reqJSON(API.env); }
  function saveEnv(py, timeoutSec){
    return reqJSON(API.env, { method:'PUT', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ python: py, timeoutSec: timeoutSec }) });
  }
  function getTpl(){ return reqJSON(API.tpl); }
  function saveTpl(items){
    return reqJSON(API.tpl, { method:'PUT', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ items: items }) });
  }
  function getLogs(ruleId, limit){
    return reqJSON(API.logs + '?ruleId=' + encodeURIComponent(ruleId) + '&limit=' + (limit || 200));
  }
  function clearLogs(ruleId){
    return reqJSON(API.logs + '?ruleId=' + encodeURIComponent(ruleId), { method:'DELETE', headers:{'Content-Type':'application/json'} });
  }
  function getRecentFlows(){ return reqJSON(API.recent); }
  function postDryRun(payload){
    return reqJSON(API.dryrun, { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify(payload) });
  }
  function pickLocalFile(title, exts){
    return reqJSON(API.pickfile, { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ title: title, exts: exts || [] }) });
  }
  function validateFilterExpr(expr){
    var s = String(expr || '').trim();
    if(!s) return Promise.resolve({ ok: true, error: '' });
    return reqJSON(API.fltVal, { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ filter: s }) });
  }
  function isPickfileUnsupported(e){
    if(!e) return false;
    if(e.status === 501) return true;
    return String(e.body || e.message || '').indexOf('no-native-dialog') >= 0;
  }
  function phaseMeta(phase){
    var p = String(phase || 'both').toLowerCase();
    if(p === 'request') return { cls:'req', label: QI18N.t('sc.phase_req_short') };
    if(p === 'response') return { cls:'resp', label: QI18N.t('sc.phase_resp_short') };
    if(p === 'dryrun') return { cls:'both', label: QI18N.t('sc.phase_dryrun') };
    return { cls:'both', label: QI18N.t('sc.phase_both_short') };
  }
  function actionMeta(action){
    var a = String(action || 'noop').toLowerCase();
    if(a === 'modified') return { cls:'modified', label: QI18N.t('sc.act_modified') };
    if(a === 'mock') return { cls:'mock', label: QI18N.t('sc.act_mock') };
    if(a === 'killed') return { cls:'killed', label: QI18N.t('sc.act_killed') };
    if(a === 'error') return { cls:'error', label: QI18N.t('sc.act_error') };
    return { cls:'noop', label: QI18N.t('sc.act_noop') };
  }
  function fmtLogTime(ms){
    var d = ms ? new Date(ms) : new Date();
    var pad = function(n, w){ var s = String(n); while(s.length < (w || 2)) s = '0' + s; return s; };
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + '.' + pad(d.getMilliseconds(), 3);
  }
  function nowStamp(){
    try{ return new Date().toLocaleString(undefined, { hour12:false }); }catch(e){ return new Date().toISOString(); }
  }
  function hasMatchCond(r){
    return !!(r && String(r.url || r.filter || '').trim());
  }
  function cleanupDeletedManagedFiles(deletedRules, remainingRules){
    var inUse = new Set();
    (remainingRules || []).forEach(function(r){
      if(r && r.kind === 'script'){
        var m = managedName(r.script);
        if(m) inUse.add(m);
      }
    });
    var toDel = [];
    var seen = new Set();
    (deletedRules || []).forEach(function(r){
      if(r && r.kind === 'script'){
        var m = managedName(r.script);
        if(m && !inUse.has(m) && !seen.has(m)){ seen.add(m); toDel.push(m); }
      }
    });
    if(!toDel.length) return Promise.resolve();
    return Promise.all(toDel.map(function(nm){
      return deleteFile(nm).catch(function(){});
    }));
  }

  /* ---------- 主题 ---------- */
  // 独立脚本窗主动校准主题：优先尊重 SSR 标记，再以内核有效值为准。
  function syncTheme(){
    try{
      if(typeof applyThemeFromLocalOrSSR === 'function') applyThemeFromLocalOrSSR();
    }catch(e){}
    try{
      // 以内核的有效值为准（system 模式下前端 matchMedia 不等于 Windows 应用外观）
      if(typeof syncThemeFromKernel === 'function') syncThemeFromKernel();
      if(typeof initSurface === 'function') initSurface();
    }catch(e){}
  }

  // （#5）：顶栏「添加规则」的跨窗口意图。
  // 值带时间戳：>5s 视为陈旧（例如上次写完后窗口没打开），直接丢弃，避免下次开窗误建一条。
  function consumeAddIntent(){
    try{
      var v = localStorage.getItem('qing.script.add');
      if(!v) return false;
      localStorage.removeItem('qing.script.add');
      if(v === '1') return true;                 // 旧格式（无时间戳）
      var at = Number(v) || 0;
      if(!at || Date.now() - at > 5000) return false;
      return true;
    }catch(e){ return false; }
  }

  /* ============================================================
     列表页
     ============================================================ */
  var L = {
    cfg: { scriptEnabled:false, scriptFolders:[] },
    rules: [],
    sel: new Set(),
    selF: new Set(),
    focus: null,
    q: '',
    searchOpen: false,
    renaming: null,
    open: {},
    menuBg: false,
    loadSeq: 0
  };

  function scriptRules(){ return L.rules.filter(function(r){ return r.kind === 'script'; }); }
  function findRule(id){ for(var i=0;i<L.rules.length;i++) if(L.rules[i].id === id) return L.rules[i]; return null; }
  function folders(){
    var fs = L.cfg.scriptFolders || (L.cfg.scriptFolders = []);
    if(window.QRFOLDER) L.cfg.scriptFolders = QRFOLDER.ensureAncestors(fs);
    return L.cfg.scriptFolders;
  }
  function folderOf(r){
    var fs = folders();
    var fp = (r && r.folder && window.QRFOLDER) ? QRFOLDER.norm(r.folder) : ((r && r.folder) || '');
    return (fp && fs.indexOf(fp) >= 0) ? fp : '';
  }
  function openSetFromL(){
    var s = new Set();
    Object.keys(L.open || {}).forEach(function(k){ if(L.open[k]) s.add(k); });
    return s;
  }
  function rowsModel(){
    if(!window.QRFOLDER) return [];
    return QRFOLDER.flattenTree({
      folders: folders(),
      rules: scriptRules(),
      getFolder: folderOf,
      openSet: openSetFromL(),
      query: L.q.trim().toLowerCase(),
      matchRule: function(r, kw){
        return String(r.name || '').toLowerCase().indexOf(kw) >= 0 ||
               String(r.url || r.filter || '').toLowerCase().indexOf(kw) >= 0;
      }
    });
  }
  function visibleIds(){
    var out = [];
    rowsModel().forEach(function(it){ if(it.rule) out.push(it.rule.id); });
    return out;
  }
  function qsSelCtx(){
    var vis = new Set(visibleIds());
    var fs = new Set(folders());
    var selFolders = Array.from(L.selF).filter(function(f){ return fs.has(f); });
    var selIds = Array.from(L.sel).filter(function(id){ return vis.has(id); });
    if(selFolders.length && selIds.length) return { kind:'mixed', folders: selFolders, ids: selIds };
    if(selFolders.length) return { kind:'folder', folders: selFolders, ids: [] };
    if(selIds.length) return { kind:'rule', folders: [], ids: selIds };
    return { kind:'bg', folders: [], ids: [] };
  }
  function qsCtxTargets(ctx){
    var out = [], seen = new Set();
    function push(r){ if(r && r.id && r.kind === 'script' && !seen.has(r.id)){ seen.add(r.id); out.push(r); } }
    (ctx.ids || []).forEach(function(id){ push(findRule(id)); });
    var flist = ctx.folders || [];
    if(flist.length){
      scriptRules().forEach(function(r){
        var rf = folderOf(r);
        if(window.QRFOLDER ? flist.some(function(f){ return QRFOLDER.isSameOrDescendant(rf, f); }) : flist.indexOf(rf) >= 0){
          push(r);
        }
      });
    }
    return out;
  }
  function qsRuleMoveBounds(id){
    var list = scriptRules();
    var i = list.findIndex(function(r){ return r && r.id === id; });
    if(i < 0) return { canUp:false, canDown:false };
    var f = folderOf(list[i]);
    var canUp = false, canDown = false;
    for(var k = i - 1; k >= 0; k--){ if(folderOf(list[k]) === f){ canUp = true; break; } }
    for(var k2 = i + 1; k2 < list.length; k2++){ if(folderOf(list[k2]) === f){ canDown = true; break; } }
    return { canUp:canUp, canDown:canDown };
  }

  function mountList(){
    document.body.classList.add('scriptwin');
    document.title = QI18N.t('sc.win_list');
    syncTheme();
    var root = document.createElement('div');
    root.id = 'qsRoot';
    root.innerHTML =
      '<div class="qs-toolbar">' +
        '<label class="qs-master"><input type="checkbox" class="qs-chk" id="qsMaster">' + esc(QI18N.t('sc.enable_script')) + '</label>' +
        '<span class="qs-sp"></span>' +
        '<div class="qs-search" id="qsSearch">' +
          '<button class="qs-tool" id="qsSearchBtn" data-tip="' + esc(QI18N.t('common.search')) + '">' +
            qSvg('ui_search', 'qs-ico') +
          '</button>' +
          '<input data-qsearch id="qsSearchInput" placeholder="' + esc(QI18N.t('common.search')) + '" autocomplete="off">' +
        '</div>' +
      '</div>' +
      '<div class="qs-body" id="qsBody"></div>' +
      '<div class="qlist-foot qs-foot">' +
        '<button class="btn sm" id="qsNew">' + esc(QI18N.t('sc.new_btn')) + '</button>' +
        '<button class="btn sm" id="qsNewFolder">' + esc(QI18N.t('rl.new_folder')) + '</button>' +
        '<span class="qs-sp"></span>' +
        '<button class="btn sm" id="qsImport">' + esc(QI18N.t('rl.import')) + '</button>' +
        '<input type="file" id="qsImportFile" accept=".config,.json" hidden>' +
      '</div>';
    document.body.appendChild(root);
    document.body.appendChild(menuEl('qsRowMenu'));
    document.body.appendChild(maskEl());
    bindList();
    reloadList();
    var _mountedAt = Date.now();
    // 顶栏菜单「添加规则」：意图由主窗口**先写**再开窗（见 mountTopMenu），这里消费。
    if(consumeAddIntent()) setTimeout(function(){ createRule(''); }, 500);
    setInterval(function(){
      if(document.hidden || window.__qingWinHidden) return;
      reloadList();
    }, 5000);
    window.addEventListener('qing:win-vis', function(e){
      if(!e || !e.detail || e.detail.visible !== false) reloadList();
    });
    window.addEventListener('focus', function(){
      // 窗口已经开着时（openScriptList 只是 focus）由这里接管；刚挂载的前 1.5s 交给上面的 setTimeout。
      if(Date.now() - _mountedAt > 1500 && consumeAddIntent()) createRule('');
      reloadList();
    });
    if(typeof window.subscribeConfigChanges === 'function'){
      var lastScriptTipAt = 0;
      window.subscribeConfigChanges(['script'], function(){
        if(L.renaming){
          // 正在行内重命名时不重建表格，避免冲掉当前输入焦点
          L.pendingReload = true;
          var now = Date.now();
          if(now - lastScriptTipAt > 3000){
            lastScriptTipAt = now;
            qtoast(QI18N.t('sc.updated_elsewhere'));
          }
          return;
        }
        reloadList();
      });
    }
    try{ if(typeof hideBootMask === 'function') hideBootMask(); }catch(e){}
  }

  function menuEl(id){
    var d = document.createElement('div');
    d.className = 'qsmenu';
    d.id = id;
    return d;
  }
  function maskEl(){
    var d = document.createElement('div');
    d.id = 'qsMask';
    d.innerHTML = '<div class="box"><h3 id="qsMaskTitle"></h3><div class="bd">' +
      '<label id="qsMaskLabel" class="qs-mask-lbl"></label>' +
      '<input id="qsMaskInput" autocomplete="off"></div>' +
      '<div class="ft"><button class="btn" id="qsMaskCancel">' + esc(QI18N.t('common.cancel')) + '</button>' +
      '<button class="btn primary" id="qsMaskOk">' + esc(QI18N.t('da.done')) + '</button></div></div>';
    return d;
  }

  function ensureScriptTable(body){
    var table = body.querySelector('table[data-qlist="qsRows"]');
    if(!table){
      body.innerHTML = '<table class="qs-table qlist-table" data-qlist="qsRows">' +
        '<thead><tr><th>' + esc(QI18N.t('wp.name_label')) + '</th><th>' + esc(QI18N.t('sc.match_cond')) + '</th><th></th></tr></thead><tbody></tbody></table>' +
        '<div class="qlist-empty" role="status"></div><div class="qlist-empty qr-err" role="status"></div>';
      table = body.querySelector('table[data-qlist="qsRows"]');
      qlistAttach('qsRows');
    }
    return table;
  }
  function reloadList(){
    var seq = ++L.loadSeq;
    return getInter().then(function(j){
      if(seq !== L.loadSeq) return;
      L.cfg = j.config || {};
      if(!Array.isArray(L.cfg.scriptFolders)) L.cfg.scriptFolders = [];
      L.rules = j.rules || [];
      L.loaded = true;
      renderList();
    }).catch(function(e){
      if(seq !== L.loadSeq) return;
      var b = document.getElementById('qsBody');
      if(b){
        ensureScriptTable(b);
        var error = b.querySelector('.qlist-empty.qr-err');
        var message = QI18N.t('mr.load_fail', { msg: e.message });
        if(error.textContent !== message) error.textContent = message;
        error.classList.add('show');
      }
    });
  }

  function renderList(){
    var master = document.getElementById('qsMaster');
    if(master) master.checked = !!L.cfg.scriptEnabled;
    var body = document.getElementById('qsBody');
    if(!body) return;
    var rows = rowsModel();
    var table = ensureScriptTable(body), html = '';
    rows.forEach(function(it, i){
      var zebra = i % 2 ? 'even' : 'odd';
      if(it.kind === 'folder'){
        var allOn = it.checkState === 'all';
        var fSel = L.selF.has(it.path);
        var dCls = QRFOLDER.depthClass(it.depth);
        html += '<tr class="qs-row folder ' + zebra + (fSel ? ' sel' : '') + '" data-folder="' + qesc(it.path) + '" data-chk="' + it.checkState + '">' +
          '<td class="nm' + (dCls ? ' ' + dCls : '') + '"><input type="checkbox" class="qs-chk" data-fen="' + qesc(it.path) + '"' +
            (allOn ? ' checked' : '') + '>' +
            qSvg(it.open ? 'ic_action_folder_expand' : 'ic_action_folder_collapse', 'qs-ico') +
            '<span class="t">' + qesc(it.name) + '</span>' +
            '<span class="qs-cnt">' + it.enabledRuleCount + '/' + it.subtreeRuleCount + '</span>' +
          '</td><td></td><td></td></tr>';
        return;
      }
      var r = it.rule, on = r.enabled !== false, sel = L.sel.has(r.id);
      var cls = 'qs-row ' + zebra + (on ? '' : ' off') + (sel ? ' sel' : '');
      var urlVal = String(r.url || '').trim();
      var fltVal = String(r.filter || '').trim();
      var pm = phaseMeta(r.phase);
      var condHtml;
      if(urlVal){
        condHtml = '<div class="qs-cond-cell"><span class="qs-phase-badge ' + pm.cls + '">' + qesc(pm.label) + '</span>' +
          '<span class="c">' + qesc(urlVal) + '</span></div>';
      } else if(fltVal){
        condHtml = '<div class="qs-cond-cell"><span class="qs-phase-badge ' + pm.cls + '">' + qesc(pm.label) + '</span>' +
          '<span class="qs-filter-badge">' + qesc(QI18N.t('sc.filter_badge')) + '</span>' +
          '<span class="c">' + qesc(fltVal) + '</span></div>';
      } else {
        condHtml = '<div class="qs-cond-cell"><span class="qs-phase-badge ' + pm.cls + '">' + qesc(pm.label) + '</span>' +
          '<span class="u-fg3">' + esc(QI18N.t('sc.no_match_cfg')) + '</span></div>';
      }
      var rCls = QRFOLDER.depthClass(it.depth);
      html += '<tr class="' + cls + '" data-id="' + qesc(r.id) + '">' +
        '<td class="nm' + (rCls ? ' ' + rCls : '') + '">' +
          '<input type="checkbox" class="qs-chk" data-en="' + qesc(r.id) + '"' + (on ? ' checked' : '') + '>' +
          (L.renaming === r.id
            ? '<input class="qs-rename" data-rename="' + qesc(r.id) + '" value="' + qesc(r.name || '') + '">'
            : '<span class="t">' + qesc(r.name || QI18N.t('rl.unnamed')) + '</span>') +
        '</td><td>' + condHtml + '</td><td></td></tr>';
    });
    table.tBodies[0].innerHTML = html;
    table.tBodies[0].classList.toggle('rwoff', !L.cfg.scriptEnabled);
    var empty = body.querySelector('.qlist-empty:not(.qr-err)'), error = body.querySelector('.qlist-empty.qr-err');
    var emptyText = rows.length ? '' : (L.q ? QI18N.t('sc.no_match_found') : QI18N.t('sc.empty_scripts'));
    if(empty.textContent !== emptyText) empty.textContent = emptyText;
    empty.classList.toggle('show', !rows.length);
    error.classList.remove('show');
    body.querySelectorAll('tr.folder').forEach(function(tr){
      var cb = tr.querySelector('[data-fen]');
      if(cb) cb.indeterminate = (tr.getAttribute('data-chk') === 'some');
    });
    if(window.QRFOLDER){
      QRFOLDER.bindTableDrag(table.tBodies[0], body, {
        isFiltered: function(){ return !!(L.q || '').trim(); },
        getSelectedRuleIds: function(){ return Array.from(L.sel || []); },
        getRowInfo: function(tr){
          return tr.hasAttribute('data-folder')
            ? { kind: 'folder', folder: tr.getAttribute('data-folder') || '' }
            : { kind: 'rule', id: tr.getAttribute('data-id') || '', folder: folderOf(findRule(tr.getAttribute('data-id') || '')) };
        },
        onDropRules: function(ids, destFolder, ref){ moveTo(ids, destFolder, ref); },
        onDropFolder: function(srcFolder, destParent, ref){ moveFolderToParent(srcFolder, destParent, ref); }
      });
    }
    var rn = body.querySelector('input[data-rename]');
    if(rn){
      rn.focus(); rn.setSelectionRange(rn.value.length, rn.value.length);
      rn.onblur = function(){ commitRename(rn); };
      rn.onkeydown = function(e){
        if(e.key === 'Enter') commitRename(rn);
        if(e.key === 'Escape'){
          L.renaming = null;
          if(L.pendingReload){ L.pendingReload = false; reloadList(); }
          else renderList();
        }
      };
    }
  }

  function commitRename(input){
    var id = input.getAttribute('data-rename');
    var r = findRule(id);
    var v = input.value.trim() || QI18N.t('rl.unnamed');
    L.renaming = null;
    if(!r || r.name === v){
      if(L.pendingReload){ L.pendingReload = false; reloadList(); }
      else renderList();
      return;
    }
    r.name = v;
    L.pendingReload = false;
    persistRules(QI18N.t('sc.renamed'));
  }

  function putScriptRules(extraCfg){
    var payload = { rulesKind: 'script', rules: scriptRules() };
    if(extraCfg) payload.config = extraCfg;
    ++L.loadSeq;
    return putInter(payload);
  }

  function persistRules(msg){
    return putScriptRules().then(function(j){
      if(j && j.rules) L.rules = j.rules;
      renderList(); bump();
      if(msg) qtoast(msg);
    }).catch(function(e){
      qtoast(QI18N.t('common.save_failed', { msg: e.message }));
      reloadList();
    });
  }

  function setMaster(on){
    L.cfg.scriptEnabled = !!on;
    putInter({ config: { scriptEnabled: !!on } }).then(function(j){
      if(j && j.config) L.cfg = j.config;
      renderList(); bump();
      qtoast(on ? QI18N.t('sc.script_on') : QI18N.t('sc.script_off'));
    }).catch(function(e){ qtoast(QI18N.t('fa.switch_failed_msg', { msg: e.message })); });
  }

  function toggleEnabled(ids, forceOn){
    var seen = new Set();
    var list = [];
    (ids || []).forEach(function(id){
      if(!id || seen.has(id)) return;
      seen.add(id);
      var r = findRule(id);
      if(r && r.kind === 'script') list.push(r);
    });
    if(!list.length) return;
    var want = (typeof forceOn === 'boolean') ? forceOn : !list.every(function(r){ return r.enabled !== false; });
    if(want){
      var ready = list.filter(function(r){ return !!String(r.url || r.filter || '').trim(); });
      var skipped = list.length - ready.length;
      if(!ready.length){
        qtoast(list.length === 1 ? QI18N.t('sc.fill_url_one') : QI18N.t('sc.fill_url_multi'));
        renderList();
        return;
      }
      ready.forEach(function(r){ r.enabled = true; });
      var msg = QI18N.t('sc.enabled_skip', { n: ready.length, skip: skipped ? QI18N.t('sc.skip_no_url', { n: skipped }) : '' });
      persistRules(msg);
      return;
    }
    list.forEach(function(r){ r.enabled = false; });
    persistRules(QI18N.t('sc.disabled_n', { n: list.length }));
  }

  function createRule(folder){
    // 规则还没载入就建 = 会用「只有这一条」的数组覆盖别人的全部规则，必须先等首次载入。
    if(!L.loaded){
      reloadList().then(function(){ if(L.loaded) createRule(folder); });
      return;
    }
    var id = qid();
    var base = id;
    // （#5）：先落盘一条**停用草稿**（url/filter 为空）。
    // 后端只对「未启用 + 空匹配」放行；启用前必须在编辑器里填好 URL。
    // 这样既不预填假地址，也能让独立窗口里的编辑器从服务端读到这条规则。
    var r = {
      id: id, kind: 'script', enabled: false, name: QI18N.t('rl.unnamed'),
      method: 'ANY', url: '', filter: '', script: 'scripts/' + base + '.py',
      runtime: 'python', phase: 'both', folder: folder || ''
    };
    var code = defaultCode('python');
    var seq = 0;
    // 先落盘脚本文件，再拉取最新脚本规则并按 rulesKind=script 写入，最后打开编辑器 ——
    // 防止 saveFile 期间并发的 reloadList() 或镜像窗修改覆盖彼此的规则。
    saveFile(base + '.py', code)
      .then(function(){ return getInter(); })
      .then(function(cur){
        var freshScripts = (cur && Array.isArray(cur.rules))
          ? cur.rules.filter(function(x){ return x && x.kind === 'script' && x.id !== id; })
          : [];
        seq = ++L.loadSeq;
        return putInter({ rulesKind: 'script', rules: [r].concat(freshScripts) });
      })
      .then(function(j){
        L.sel = new Set([id]); L.selF.clear(); L.focus = id;
        if(seq === L.loadSeq && j && j.rules){
          L.rules = j.rules;
          renderList();
        } else {
          L.rules = [r].concat(L.rules.filter(function(x){ return x && x.id !== id; }));
          renderList();
        }
        bump(); openEditor(id);
      })
      .catch(function(e){
        reloadList();
        qtoast(QI18N.t('sc.new_fail', { msg: e.message }));
      });
  }

  function defaultCode(){
    return [
      'from mitmproxy import http, ctx',
      '',
      '',
      'def request(flow: http.HTTPFlow) -> None:',
      '    # Called before the request is sent upstream.',
      '    flow.request.headers["X-Qing-Script"] = "1"',
      '    ctx.log.info(f"request: {flow.request.method} {flow.request.pretty_url}")',
      '',
      '',
      'def response(flow: http.HTTPFlow) -> None:',
      '    # Called after the response is received from upstream.',
      '    if flow.response is not None:',
      '        flow.response.headers["X-Qing-Script"] = "1"',
      ''
    ].join('\n');
  }

  function deleteSel(ctx){
    var selFolders = (ctx.folders || []).slice();
    var selIds = (ctx.ids || []).slice();
    if(!selFolders.length && !selIds.length) return;
    if(selFolders.length === 1 && !selIds.length){
      var f0 = selFolders[0];
      var sum = window.QRFOLDER
        ? QRFOLDER.deleteFolderSummary(folders(), scriptRules(), f0, folderOf)
        : { subFolderCount: 0, ruleCount: scriptRules().filter(function(r){ return folderOf(r) === f0; }).length };
      var tip = QI18N.t('rl.del_folder', { name: f0 });
      if(sum.subFolderCount > 0 && sum.ruleCount > 0){
        tip = QI18N.t('rl.del_folder_tree', { name: f0, folders: sum.subFolderCount, rules: sum.ruleCount });
      } else if(sum.subFolderCount > 0){
        tip = QI18N.t('rl.del_folder_subfolders', { name: f0, folders: sum.subFolderCount });
      } else if(sum.ruleCount > 0){
        tip = QI18N.t('sc.del_folder_scripts', { name: f0, n: sum.ruleCount });
      }
      askConfirm(tip, function(){
        var prevScripts = scriptRules().slice();
        var nextFs = folders();
        if(window.QRFOLDER){
          var otherRules = L.rules.filter(function(r){ return r && r.kind !== 'script'; });
          var openS = openSetFromL();
          var res = QRFOLDER.deleteFolder(nextFs, scriptRules(), f0, {
            getFolder: folderOf, openSet: openS, selSet: L.selF
          });
          nextFs = res.folders;
          L.rules = otherRules.concat(res.rules);
          Object.keys(L.open).forEach(function(k){ if(QRFOLDER.isSameOrDescendant(k, f0)) delete L.open[k]; });
        }
        var keptIds = new Set(L.rules.map(function(r){ return r.id; }));
        var deletedScripts = prevScripts.filter(function(r){ return !keptIds.has(r.id); });
        L.cfg.scriptFolders = nextFs;
        putScriptRules({ scriptFolders: nextFs }).then(function(j){
          if(j && j.config) L.cfg = j.config;
          if(j && j.rules) L.rules = j.rules;
          cleanupDeletedManagedFiles(deletedScripts, L.rules);
          renderList(); bump(); qtoast(QI18N.t('rl.folder_deleted', { name: f0 }));
        }).catch(function(e){ qtoast(QI18N.t('sc.del_fail', { msg: e.message })); reloadList(); });
      });
      return;
    }
    if(selFolders.length){
      var parts = [];
      parts.push(QI18N.t('rl.n_folders', { n: selFolders.length }));
      if(selIds.length) parts.push(QI18N.t('sc.n_scripts', { n: selIds.length }));
      askConfirm(QI18N.t('rl.del_selected_confirm', { items: parts.join(QI18N.t('rl.and_join')) }), function(){
        var prevScripts = scriptRules().slice();
        var otherRules = L.rules.filter(function(r){ return r && r.kind !== 'script'; });
        var openS = openSetFromL();
        var res = window.QRFOLDER
          ? QRFOLDER.deleteSelection(folders(), scriptRules(), selFolders, selIds, { getFolder: folderOf, openSet: openS, selSet: L.selF })
          : { folders: folders(), rules: scriptRules() };
        L.cfg.scriptFolders = res.folders;
        L.rules = otherRules.concat(res.rules);
        var keptIds = new Set(L.rules.map(function(r){ return r.id; }));
        var deletedScripts = prevScripts.filter(function(r){ return !keptIds.has(r.id); });
        selFolders.forEach(function(f){ L.selF.delete(f); Object.keys(L.open).forEach(function(k){ if(window.QRFOLDER && QRFOLDER.isSameOrDescendant(k, f)) delete L.open[k]; }); });
        selIds.forEach(function(id){ L.sel.delete(id); });
        putScriptRules({ scriptFolders: res.folders }).then(function(j){
          if(j && j.config) L.cfg = j.config;
          if(j && j.rules) L.rules = j.rules;
          cleanupDeletedManagedFiles(deletedScripts, L.rules);
          renderList(); bump(); qtoast(QI18N.t('rl.deleted_items', { items: parts.join(QI18N.t('rl.and_join')) }));
        }).catch(function(e){ qtoast(QI18N.t('sc.del_fail', { msg: e.message })); reloadList(); });
      });
      return;
    }
    var msg = selIds.length === 1
      ? (QI18N.t('sc.del_one_script', { name: ((findRule(selIds[0]) || {}).name) || QI18N.t('rl.unnamed') }))
      : (QI18N.t('sc.del_n_scripts', { n: selIds.length }));
    askConfirm(msg, function(){
      var idSet = new Set(selIds);
      var deletedScripts = L.rules.filter(function(r){ return idSet.has(r.id) && r.kind === 'script'; });
      L.rules = L.rules.filter(function(r){ return !idSet.has(r.id); });
      selIds.forEach(function(id){ L.sel.delete(id); });
      persistRules(QI18N.t('rl.deleted_n_rules', { n: selIds.length })).then(function(){
        cleanupDeletedManagedFiles(deletedScripts, L.rules);
      });
    });
  }

  function duplicateRule(id){
    var r = findRule(id);
    if(!r) return;
    var c = JSON.parse(JSON.stringify(r));
    c.id = qid();
    c.runtime = 'python';
    c.phase = c.phase || 'both';
    c.name = (r.name || QI18N.t('rl.unnamed')) + QI18N.t('rl.copy_suffix');
    var srcManaged = managedName(r.script);
    var prep;
    if(srcManaged){
      var dstName = c.id + '.py';
      c.script = 'scripts/' + dstName;
      prep = copyFile(srcManaged, dstName);
    } else {
      c.script = r.script || ('scripts/' + c.id + '.py');
      prep = Promise.resolve();
    }
    prep.then(function(){
      var idx = L.rules.indexOf(r);
      L.rules.splice((idx >= 0 ? idx : 0) + 1, 0, c);
      return persistRules(QI18N.t('rl.duplicated'));
    }).catch(function(e){
      qtoast(QI18N.t('sc.create_fail', { msg: e.message }));
    });
  }

  function moveRuleOne(id, dir){
    var i = L.rules.findIndex(function(r){ return r && r.id === id && r.kind === 'script'; });
    if(i < 0) return;
    var f = folderOf(L.rules[i]);
    var j = i + dir;
    while(j >= 0 && j < L.rules.length && (L.rules[j].kind !== 'script' || folderOf(L.rules[j]) !== f)) j += dir;
    if(j < 0 || j >= L.rules.length) return;
    var t = L.rules[i]; L.rules[i] = L.rules[j]; L.rules[j] = t;
    persistRules('');
  }

  function moveFolderOne(f, dir){
    var fs = folders();
    if(window.QRFOLDER){
      var res = QRFOLDER.reorderSiblingFolder(fs, f, dir);
      if(!res.ok){ qtoast(QI18N.t(res.errKey)); return; }
      putInter({ config: { scriptFolders: res.folders } }).then(function(j2){
        if(j2 && j2.config) L.cfg = j2.config;
        renderList(); bump();
      }).catch(function(e){ qtoast(QI18N.t('common.save_failed', { msg: e.message })); });
      return;
    }
  }

  function moveFolderToParent(srcFolder, destParent, ref){
    if(!window.QRFOLDER) return;
    var openS = openSetFromL();
    var opts = Object.assign({}, ref || {}, { openSet: openS, selSet: L.selF });
    var res = QRFOLDER.moveFolder(folders(), scriptRules(), srcFolder, destParent, opts);
    if(!res.ok){ if(res.errKey) qtoast(QI18N.t(res.errKey)); return; }
    L.open = {};
    openS.forEach(function(k){ L.open[k] = true; });
    L.cfg.scriptFolders = res.folders;
    putScriptRules({ scriptFolders: res.folders }).then(function(j2){
      if(j2 && j2.config) L.cfg = j2.config;
      if(j2 && j2.rules) L.rules = j2.rules;
      renderList(); bump();
      if(res.newPath !== srcFolder){
        var destName = destParent ? ('「' + destParent + '」') : QI18N.t('rl.root_dir');
        qtoast(destParent ? QI18N.t('rl.moved_to', { dest: destName }) : QI18N.t('rl.moved_root'));
      }
    }).catch(function(e){ qtoast(QI18N.t('common.save_failed', { msg: e.message })); });
  }

  function renameFolder(oldName){
    var curBase = window.QRFOLDER ? QRFOLDER.base(oldName) : oldName;
    ask(QI18N.t('rl.rename_folder'), QI18N.t('sc.name_req'), curBase, function(name){
      if(!name) return;
      if(window.QRFOLDER){
        var openS = openSetFromL();
        var res = QRFOLDER.renameFolder(folders(), scriptRules(), oldName, name, { openSet: openS, selSet: L.selF });
        if(!res.ok) return qtoast(QI18N.t(res.errKey));
        if(res.newPath === oldName) return;
        L.open = {};
        openS.forEach(function(k){ L.open[k] = true; });
        putScriptRules({ scriptFolders: res.folders }).then(function(j){
          if(j && j.config) L.cfg = j.config;
          if(j && j.rules) L.rules = j.rules;
          renderList(); bump(); qtoast(QI18N.t('rl.renamed_to', { name: res.newPath }));
        }).catch(function(e){ qtoast(QI18N.t('common.save_failed', { msg: e.message })); });
      }
    });
  }

  function moveTo(ids, folder, ref){
    var seen = new Set();
    var targets = [];
    (ids || []).forEach(function(id){
      if(!id || seen.has(id)) return;
      seen.add(id);
      var r = findRule(id);
      if(r && r.kind === 'script') targets.push(r);
    });
    if(!targets.length) return;
    var dest = window.QRFOLDER ? QRFOLDER.norm(folder || '') : (folder || '');
    var destName = dest ? ('「' + dest + '」') : QI18N.t('rl.root_dir');
    var hasReorder = !!(ref && ref.refId);
    var toMove = targets.filter(function(r){ return folderOf(r) !== dest; });
    var skipped = targets.length - toMove.length;
    if(!toMove.length && !hasReorder){
      qtoast(targets.length > 1 ? QI18N.t('rl.already_in_dest_multi', { dest: destName }) : QI18N.t('rl.already_in_dest_one', { dest: destName }));
      return;
    }
    if(window.QRFOLDER && hasReorder){
      var otherRules = L.rules.filter(function(r){ return r && r.kind !== 'script'; });
      var rOpts = ref.pos === 'before' ? { insertBeforeId: ref.refId } : { insertAfterId: ref.refId };
      var mRes = QRFOLDER.moveRules(scriptRules(), targets.map(function(r){ return r.id; }), dest, rOpts);
      L.rules = otherRules.concat(mRes.rules);
    } else {
      toMove.forEach(function(r){ r.folder = dest; });
    }
    if(dest){
      if(window.QRFOLDER) QRFOLDER.ancestors(dest).forEach(function(a){ L.open[a] = true; });
      L.open[dest] = true;
    }
    var msg = !toMove.length ? '' : (targets.length === 1
      ? (dest ? QI18N.t('rl.moved_to', { dest: destName }) : QI18N.t('rl.moved_root'))
      : (QI18N.t('rl.moved_n', { n: toMove.length, dest: destName, skip: skipped ? QI18N.t('rl.moved_skip', { n: skipped }) : '' })));
    persistRules(msg);
  }

  function openEditor(id){
    try{
      localStorage.setItem(EDIT_KEY, id);
      localStorage.setItem(EDIT_KEY + '.ts', String(Date.now()));
    }catch(e){}
    if(window.openScriptEditWindow) { if(window.openScriptEditWindow()) return; }
    qtoast(QI18N.t('sc.desktop_only_ed'));
  }

  /* ---------- 菜单 ---------- */
  function closeMenus(){
    var m = document.getElementById('qsRowMenu'); if(m) m.classList.remove('on');
    qsMoveSubHide();
    if(window.QRFOLDER && QRFOLDER.cascade) QRFOLDER.cascade.close(0);
  }

  function placeMenu(m, x, y){
    if(window.QUI && QUI.placeMenu){ QUI.placeMenu(m, x, y, 8); return; }
    m.style.left = '0px'; m.style.top = '0px';
    var r = m.getBoundingClientRect();
    m.style.left = Math.max(8, Math.min(x, innerWidth - r.width - 8)) + 'px';
    m.style.top = Math.max(8, Math.min(y, innerHeight - r.height - 8)) + 'px';
  }

  function qsMenuSpec(){
    var c = (L.menuBg === true) ? { kind:'bg', folders:[], ids:[] } : qsSelCtx();
    var isBg = c.kind === 'bg', isRule = c.kind === 'rule', isFolder = c.kind === 'folder';
    var multi = (isRule && c.ids.length > 1) || (isFolder && c.folders.length > 1);
    var targets = qsCtxTargets(c);
    var hasTargets = targets.length > 0;
    var allOn = hasTargets && targets.every(function(r){ return r.enabled !== false; });
    var toggleWhy = isFolder ? QI18N.t('rl.sel_folder_no_rules') : QI18N.t('rl.sel_no_rules');
    function I(act, label, sc, opt){ return Object.assign({ label:label, sc:sc || '', attr:{'data-a':act}, always:true }, opt || {}); }
    var toggle = allOn
      ? I('disable', QI18N.t('rl.stop'), 'Space', { disabled: !hasTargets, why: toggleWhy })
      : I('enable', QI18N.t('rl.enable'), 'Space', { disabled: !hasTargets, why: toggleWhy });
    if(isBg){
      return [
        I('new', QI18N.t('sc.new_btn'), 'Ctrl+N'),
        I('newfolder', QI18N.t('rl.new_folder'), 'Ctrl+Shift+N'),
        { sep:true },
        I('import', QI18N.t('rl.import'), 'Ctrl+I'),
        I('export', QI18N.t('fx.export'), 'Ctrl+E')
      ];
    }
    if(isRule){
      var bounds = multi ? { canUp:false, canDown:false } : qsRuleMoveBounds(c.ids[0]);
      return [
        I('edit', QI18N.t('fx.edit'), 'Ctrl+Enter', { disabled: multi, why: QI18N.t('rl.no_multi_edit') }),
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
        I('export', QI18N.t('fx.export'), 'Ctrl+E')
      ];
    }
    if(isFolder){
      var f = c.folders[0] || '';
      var fs = folders();
      var par = window.QRFOLDER ? QRFOLDER.parent(f) : '';
      var sibs = fs.filter(function(x){ return (window.QRFOLDER ? QRFOLDER.parent(x) : '') === par; });
      var si = sibs.indexOf(f);
      return [
        I('newrule', QI18N.t('sc.new_btn'), 'Ctrl+N', { disabled: multi, why: QI18N.t('sc.no_multi_new') }),
        I('newsubfolder', QI18N.t('rl.new_subfolder'), '', { disabled: multi, why: QI18N.t('sc.no_multi_new') }),
        { sep:true },
        toggle,
        I('renfolder', QI18N.t('wp.rename'), 'Ctrl+R', { disabled: multi, why: QI18N.t('rl.no_multi_rename') }),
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
        I('export', QI18N.t('fx.export'), 'Ctrl+E')
      ];
    }
    return [
      I('newrule', QI18N.t('sc.new_btn'), 'Ctrl+N', { disabled: true, why: QI18N.t('sc.no_mixed_new') }),
      { sep:true },
      toggle,
      I('renfolder', QI18N.t('wp.rename'), 'Ctrl+R', { disabled: true, why: QI18N.t('rl.no_mixed_rename') }),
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
      I('export', QI18N.t('fx.export'), 'Ctrl+E')
    ];
  }

  function openRowMenu(x, y){
    var m = document.getElementById('qsRowMenu');
    if(!m) return;
    qsMoveSubHide();
    m.innerHTML = menuRender(qsMenuSpec(), {}, { cls:'mi', noTick:true, scClass:'sc', disClass:'dis' }).html;
    m.classList.add('on');
    placeMenu(m, x, y);
    if(window.LAYER && LAYER.sync) LAYER.sync();
    m.onclick = function(ev){
      var el = ev.target.closest('.mi[data-a]');
      if(!el) return;
      if(el.classList.contains('dis')){ if(el.dataset.why) qtoast(el.dataset.why); return; }
      var a = el.getAttribute('data-a');
      if(a === 'move'){ SUBHOVER.press(el); return; }
      closeMenus();
      runRowAction(a);
    };
  }

  function qsMoveSubHide(){
    var s = document.getElementById('qsRowMenuSub');
    if(s){ if(window.QMOTION) QMOTION.leaveAndRemove(s, 'menu'); else s.remove(); }
  }
  function qsMoveSubShow(anchor){
    qsMoveSubHide();
    if(window.QRFOLDER && QRFOLDER.cascade) QRFOLDER.cascade.close(0);
    var m = document.getElementById('qsRowMenu');
    var ctx = qsSelCtx();
    var anchorEl = anchor || (m && m.querySelector('.mi[data-a="move"]')) || m;
    var fs = folders();
    function whyDest(dest, isMulti){
      var destName = dest ? ('「' + dest + '」') : QI18N.t('rl.root_dir');
      return isMulti ? QI18N.t('rl.already_in_dest_multi', { dest: destName }) : QI18N.t('rl.already_in_dest_one', { dest: destName });
    }
    if(ctx.kind === 'folder' && ctx.folders.length === 1 && window.QRFOLDER){
      var srcFolder = ctx.folders[0];
      var fItems = QRFOLDER.buildMoveTargetMenu(fs, [srcFolder], {
        currentFolder: QRFOLDER.parent(srcFolder),
        whyInDest: function(dest){ return whyDest(dest, false); },
        rootLabel: QI18N.t('rl.root_dir'),
        emptyFoldersLabel: QI18N.t('rl.no_folders_yet'),
        emptyFoldersWhy: QI18N.t('rl.create_folder_first')
      });
      QRFOLDER.cascade.open(anchorEl, fItems, 0, {
        mode: 'move',
        menuClass: 'qsmenu',
        onAction: function(nd){ closeMenus(); moveFolderToParent(srcFolder, nd.path || ''); },
        onMoveToFolder: function(destPath){ closeMenus(); moveFolderToParent(srcFolder, destPath); }
      });
      return;
    }
    var ids = (ctx.kind === 'rule' && ctx.ids.length) ? ctx.ids : [];
    if(window.QRFOLDER){
      var rules = ids.map(findRule).filter(Boolean);
      var isMulti = rules.length > 1;
      var items = QRFOLDER.buildMoveTargetMenu(fs, [], {
        isInDest: function(dest){ return rules.length > 0 && rules.every(function(r){ return folderOf(r) === dest; }); },
        whyInDest: function(dest){ return whyDest(dest, isMulti); },
        rootLabel: QI18N.t('rl.root_dir'),
        emptyFoldersLabel: QI18N.t('rl.no_folders_yet'),
        emptyFoldersWhy: QI18N.t('rl.create_folder_first')
      });
      QRFOLDER.cascade.open(anchorEl, items, 0, {
        mode: 'move',
        menuClass: 'qsmenu',
        onAction: function(nd){ closeMenus(); moveTo(ids, nd.path || ''); },
        onMoveToFolder: function(destPath){ closeMenus(); moveTo(ids, destPath); }
      });
    }
  }
  try{
    if(window.SUBHOVER && SUBHOVER.reg){
      SUBHOVER.reg({
        root: 'qsRowMenu',
        sub: function(){ return document.querySelector('.qrf-sub') || document.getElementById('qsRowMenuSub'); },
        extraEls: function(){ return Array.prototype.slice.call(document.querySelectorAll('.qrf-sub')); },
        sel: '.mi[data-a="move"]',
        open: function(it){ qsMoveSubShow(it); },
        close: function(){ qsMoveSubHide(); if(window.QRFOLDER && QRFOLDER.cascade) QRFOLDER.cascade.close(0); }
      });
    }
  }catch(e){}

  function runRowAction(a){
    var ctx = qsSelCtx();
    var ids = ctx.ids.slice();
    if(a === 'new') return createRule('');
    if(a === 'newfolder') return askFolderName('');
    if(a === 'newsubfolder') return askFolderName((ctx.folders || [])[0] || '');
    if(a === 'newrule'){
      if(ctx.kind === 'mixed') return qtoast(QI18N.t('sc.no_mixed_new'));
      if(ctx.kind === 'folder' && ctx.folders.length > 1) return qtoast(QI18N.t('sc.no_multi_new'));
      return createRule((ctx.folders || [])[0] || '');
    }
    if(a === 'import') return importRules();
    if(a === 'export') return exportRules(L.menuBg ? 'all' : null);
    if(a === 'dup'){
      if(ctx.kind === 'rule' && ids.length > 1) return qtoast(QI18N.t('rl.no_multi_dup'));
      if(ctx.kind !== 'rule' || !ids.length) return qtoast(QI18N.t('sc.select_single'));
      return duplicateRule(ids[0]);
    }
    if(a === 'enable' || a === 'disable'){
      var targets = qsCtxTargets(ctx).map(function(r){ return r.id; });
      if(!targets.length) return qtoast(ctx.kind === 'folder' ? QI18N.t('rl.sel_folder_no_rules') : QI18N.t('rl.sel_no_rules'));
      return toggleEnabled(targets, a === 'enable');
    }
    if(a === 'edit'){
      if(ctx.kind === 'rule' && ids.length > 1) return qtoast(QI18N.t('rl.no_multi_edit'));
      if(ctx.kind !== 'rule' || !ids.length) return qtoast(QI18N.t('sc.select_single'));
      return openEditor(ids[0]);
    }
    if(a === 'rename'){
      if(ctx.kind === 'folder'){
        if(ctx.folders.length !== 1) return qtoast(QI18N.t('rl.no_multi_rename'));
        return renameFolder(ctx.folders[0]);
      }
      if(ctx.kind === 'mixed') return qtoast(QI18N.t('rl.no_mixed_rename'));
      if(ctx.kind === 'rule' && ids.length > 1) return qtoast(QI18N.t('rl.no_multi_rename'));
      if(ctx.kind === 'rule' && ids.length === 1){ L.renaming = ids[0]; return renderList(); }
      return;
    }
    if(a === 'renfolder'){
      if(ctx.kind === 'mixed') return qtoast(QI18N.t('rl.no_mixed_rename'));
      if(ctx.kind !== 'folder') return;
      if(ctx.folders.length !== 1) return qtoast(QI18N.t('rl.no_multi_rename'));
      return renameFolder(ctx.folders[0]);
    }
    if(a === 'move'){
      if(ctx.kind === 'mixed') return qtoast(QI18N.t('rl.no_mixed_move'));
      if(ctx.kind === 'folder' && ctx.folders.length !== 1) return qtoast(QI18N.t('rl.no_multi_move'));
      if(ctx.kind === 'rule' && !ids.length) return;
      var m = document.getElementById('qsRowMenu');
      if(m && !m.classList.contains('on')){
        var row = ctx.kind === 'folder'
          ? document.querySelector('#qsBody tr[data-folder="' + CSS.escape(ctx.folders[0]) + '"]')
          : document.querySelector('#qsBody tr[data-id="' + ids[0] + '"]');
        var r = row ? row.getBoundingClientRect() : null;
        openRowMenu(r ? Math.round(r.left + 20) : 300, r ? Math.round(r.top + 10) : 300);
      }
      var mi = m && m.querySelector('.mi[data-a="move"]');
      if(mi && window.SUBHOVER && SUBHOVER.press) SUBHOVER.press(mi);
      else qsMoveSubShow(mi);
      return;
    }
    if(a === 'fup' || a === 'fdown'){
      if(ctx.kind === 'mixed') return qtoast(a === 'fup' ? QI18N.t('rl.no_mixed_up') : QI18N.t('rl.no_mixed_down'));
      if(ctx.folders.length !== 1) return qtoast(a === 'fup' ? QI18N.t('rl.no_multi_up') : QI18N.t('rl.no_multi_down'));
      return moveFolderOne(ctx.folders[0], a === 'fup' ? -1 : 1);
    }
    if(a === 'up' || a === 'down'){
      var dir = a === 'up' ? -1 : 1;
      if(ctx.kind === 'mixed') return qtoast(dir < 0 ? QI18N.t('rl.no_mixed_up') : QI18N.t('rl.no_mixed_down'));
      if(ctx.kind === 'folder'){
        if(ctx.folders.length !== 1) return qtoast(dir < 0 ? QI18N.t('rl.no_multi_up') : QI18N.t('rl.no_multi_down'));
        return moveFolderOne(ctx.folders[0], dir);
      }
      if(ctx.kind === 'rule'){
        if(ids.length !== 1) return qtoast(dir < 0 ? QI18N.t('rl.no_multi_up') : QI18N.t('rl.no_multi_down'));
        return moveRuleOne(ids[0], dir);
      }
      return;
    }
    if(a === 'del') return deleteSel(ctx);
    if(a === 'selectall'){
      var tbAll = document.querySelector('#qsBody tbody');
      if(tbAll && typeof ruleListSelectAll === 'function'){
        ruleListSelectAll(tbAll, L.sel, L.selF);
        return;
      }
      L.sel = new Set(visibleIds());
      L.selF = new Set(folders());
      return renderList();
    }
    if(a === 'clearsel'){
      L.sel.clear(); L.selF.clear(); L.focus = null;
      var tb0 = document.querySelector('#qsBody tbody');
      if(tb0) ruleListPaint(tb0, L.sel, L.selF);
      else renderList();
    }
  }

  function askFolderName(parentPath){
    var rawPar = typeof parentPath === 'string' ? parentPath : '';
    var par = window.QRFOLDER ? QRFOLDER.norm(rawPar) : '';
    var title = par ? QI18N.t('rl.new_subfolder') : QI18N.t('rl.new_folder');
    ask(title, QI18N.t('sc.name_req'), '', function(name){
      if(!name) return;
      if(window.QRFOLDER){
        var res = QRFOLDER.addFolder(folders(), par, name);
        if(!res.ok) return qtoast(QI18N.t(res.errKey));
        L.cfg.scriptFolders = res.folders;
        if(par) L.open[par] = true;
        L.open[res.path] = true;
        putInter({ config: { scriptFolders: res.folders } }).then(function(j){
          if(j && j.config){ L.cfg = j.config; }
          renderList(); bump(); qtoast(QI18N.t('rl.folder_created', { name: res.path }));
        }).catch(function(e){ qtoast(QI18N.t('sc.create_fail', { msg: e.message })); });
        return;
      }
    });
  }

  function exportRules(scope){
    var all = scriptRules();
    var ctx = (scope === 'all') ? { kind:'bg', folders:[], ids:[] } : qsSelCtx();
    var scoped = ctx.kind !== 'bg';
    var res = window.QRFOLDER
      ? QRFOLDER.collectExport(folders(), all, ctx.folders, ctx.ids, { scoped: scoped, getFolder: folderOf })
      : { folders: folders(), rules: all };
    if(!res.rules.length && !(ctx.folders && ctx.folders.length)) return qtoast(QI18N.t('sc.no_export_scripts'));
    var filesMap = {};
    var names = [];
    var seen = new Set();
    res.rules.forEach(function(r){
      var mn = managedName(r.script);
      if(mn && !seen.has(mn)){ seen.add(mn); names.push(mn); }
    });
    return Promise.all(names.map(function(mn){
      return getFile(mn).then(function(f){
        if(f && f.exists) filesMap['scripts/' + mn] = f.content || '';
      }).catch(function(){});
    })).then(function(){
      var data = { version: 3, folders: res.folders, scripts: res.rules, files: filesMap };
      var nm = (ctx.kind === 'folder' && ctx.folders.length === 1)
        ? (String(ctx.folders[0]).replace(/[\\/:*?"<>|]/g, '_') + '.config')
        : 'qing-scripts.config';
      return qingDownload(nm, new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    }).catch(function(e){
      qtoast(QI18N.t('sc.export_fail', { msg: e.message }));
    });
  }
  function importRules(){
    var inp = document.getElementById('qsImportFile');
    if(!inp) return;
    inp.value = '';
    inp.onchange = function(){
      var f = inp.files && inp.files[0];
      if(!f) return;
      var fr = new FileReader();
      fr.onload = function(){
        try{
          var j = JSON.parse(String(fr.result));
          var arr = j.scripts || j.rules || j;
          if(!Array.isArray(arr)) throw new Error(QI18N.t('sc.no_arr_in_file'));
          var filesMap = (j && j.files && typeof j.files === 'object') ? j.files : null;
          var srcFolders = Array.isArray(j.folders) ? j.folders.filter(function(x){ return typeof x === 'string'; }) : [];
          var fs = folders().slice();
          var plan = window.QRFOLDER
            ? QRFOLDER.planImportFolders(fs, srcFolders, typeof qingUniqName === 'function' ? qingUniqName : null)
            : null;
          if(plan){
            plan.addedFolders.forEach(function(nm){
              if(fs.indexOf(nm) < 0) fs.push(nm);
              L.open[nm] = true;
            });
          }
          var usedScripts = new Set();
          L.rules.forEach(function(ex){
            if(ex && ex.kind === 'script'){
              var mn = managedName(ex.script);
              if(mn) usedScripts.add(mn);
            }
          });
          var uploads = [];
          var added = [];
          arr.forEach(function(r){
            var c = JSON.parse(JSON.stringify(r));
            var origScript = String(c.script || '');
            var origManaged = managedName(origScript);
            var collided = !c.id || !!findRule(c.id);
            c.kind = 'script';
            c.runtime = 'python';
            if(!c.phase) c.phase = 'both';
            if(collided) c.id = qid();
            var content = null;
            if(filesMap){
              if(Object.prototype.hasOwnProperty.call(filesMap, origScript)) content = filesMap[origScript];
              else if(origManaged && Object.prototype.hasOwnProperty.call(filesMap, 'scripts/' + origManaged)) content = filesMap['scripts/' + origManaged];
              else if(origManaged && Object.prototype.hasOwnProperty.call(filesMap, origManaged)) content = filesMap[origManaged];
            }
            if(!c.script){
              c.script = 'scripts/' + c.id + '.py';
            } else if(origManaged && (collided || usedScripts.has(origManaged))){
              c.script = 'scripts/' + c.id + '.py';
            }
            var dstManaged = managedName(c.script);
            if(dstManaged) usedScripts.add(dstManaged);
            if(content !== null && dstManaged){
              uploads.push(saveFile(dstManaged, String(content)));
            }
            var fo = String(c.folder || '');
            c.folder = plan ? plan.mapFolder(fo) : fo;
            if(c.folder){
              if(window.QRFOLDER) fs = QRFOLDER.ensureAncestors(fs.concat([c.folder]));
              else if(fs.indexOf(c.folder) < 0) fs.push(c.folder);
              L.open[c.folder] = true;
            }
            added.push(c);
          });
          if(window.QRFOLDER) fs = QRFOLDER.ensureAncestors(fs);
          Promise.all(uploads).then(function(){
            L.rules = L.rules.concat(added);
            return putScriptRules({ scriptFolders: fs });
          }).then(function(res){
            if(res && res.config) L.cfg = res.config;
            if(res && res.rules) L.rules = res.rules;
            renderList(); bump(); qtoast(QI18N.t('mr.imported_n', { n: added.length }));
          }).catch(function(e){ qtoast(QI18N.t('mr.import_fail', { msg: e.message })); });
        }catch(e){ qtoast(QI18N.t('mr.import_fail', { msg: e.message })); }
      };
      fr.readAsText(f);
    };
    inp.click();
  }

  /* ---------- 弹层 ---------- */
  var askCb = null;
  function ensureMask(){
    var mask = document.getElementById('qsMask');
    if(mask) return mask;
    mask = maskEl();
    document.body.appendChild(mask);
    mask.querySelector('#qsMaskCancel').onclick = closeAsk;
    mask.querySelector('#qsMaskOk').onclick = function(){
      var v = document.getElementById('qsMaskInput').value.trim();
      var cb = askCb; closeAsk();
      if(cb) cb(v);
    };
    mask.querySelector('#qsMaskInput').onkeydown = function(e){
      if(e.key === 'Enter') document.getElementById('qsMaskOk').click();
      if(e.key === 'Escape') closeAsk();
    };
    mask.onclick = function(e){ if(e.target === mask) closeAsk(); };
    return mask;
  }
  function ask(title, label, val, cb, opts){
    var mask = ensureMask();
    document.getElementById('qsMaskTitle').textContent = title;
    document.getElementById('qsMaskLabel').textContent = label;
    var inp = document.getElementById('qsMaskInput');
    inp.value = val || '';
    inp.style.display = (opts && opts.textOnly) ? 'none' : '';
    askCb = cb;
    mask.classList.add('on');
    if(!(opts && opts.textOnly)) setTimeout(function(){ inp.focus(); inp.select(); }, 20);
  }
  function closeAsk(){
    var mask = document.getElementById('qsMask');
    if(mask) mask.classList.remove('on');
    var inp = document.getElementById('qsMaskInput');
    if(inp) inp.style.display = '';
    askCb = null;
  }
  // 确认框：复用同一个遮罩，只是把输入框藏起来（不是另起一套 DOM）。
  function askConfirm(text, cb){
    ask(QI18N.t('common.confirm'), text, '', function(){ cb(); }, { textOnly: true });
  }

  /* ---------- 绑定 ---------- */
  function bindList(){
    document.getElementById('qsMaster').onchange = function(e){ setMaster(e.target.checked); };
    var sw = document.getElementById('qsSearch');
    document.getElementById('qsSearchBtn').onclick = function(){
      L.searchOpen = !L.searchOpen;
      sw.classList.toggle('on', L.searchOpen);
      if(L.searchOpen) document.getElementById('qsSearchInput').focus();
      else { L.q = ''; document.getElementById('qsSearchInput').value = ''; renderList(); }
    };
    document.getElementById('qsSearchInput').oninput = function(e){
      L.q = e.target.value; renderList();
    };
    document.getElementById('qsNew').onclick = function(){ createRule(''); };
    document.getElementById('qsNewFolder').onclick = askFolderName;
    document.getElementById('qsImport').onclick = importRules;

    document.getElementById('qsBody').addEventListener('click', function(e){
      var t = e.target;
      if(t.classList && t.classList.contains('qs-chk')){
        e.stopPropagation();
        if(t.hasAttribute('data-en')){
          var id = t.getAttribute('data-en');
          toggleEnabled([id], !!t.checked);
          return;
        }
        if(t.hasAttribute('data-fen')){
          var f = t.getAttribute('data-fen');
          var kids = window.QRFOLDER
            ? scriptRules().filter(function(r){ return QRFOLDER.isSameOrDescendant(folderOf(r), f); })
            : scriptRules().filter(function(r){ return folderOf(r) === f; });
          if(!kids.length){ t.checked = false; qtoast(QI18N.t('rl.folder_no_rules')); return; }
          toggleEnabled(kids.map(function(r){ return r.id; }), !!t.checked);
          return;
        }
        return;
      }
      if(t.tagName === 'INPUT') return;
      var tb = document.querySelector('#qsBody tbody');
      if(!tb) return;
      var tr = t.closest('tr');
      if(!tr || !tb.contains(tr)){
        if(L.sel.size || L.selF.size){
          L.sel.clear(); L.selF.clear(); L.focus = null;
          ruleListPaint(tb, L.sel, L.selF);
        }
        return;
      }
      if(ruleListClick(tb, e, L.sel, L.selF)){
        L.focus = tr.getAttribute('data-id') || null;
      }
    });
    document.getElementById('qsBody').addEventListener('dblclick', function(e){
      if(e.target && e.target.closest && e.target.closest('input')) return;
      var tr = e.target.closest && e.target.closest('tr');
      if(!tr) return;
      if(tr.hasAttribute('data-folder')){
        var fo = tr.getAttribute('data-folder');
        L.open[fo] = !L.open[fo];
        renderList();
        return;
      }
      if(tr.hasAttribute('data-id')) openEditor(tr.getAttribute('data-id'));
    });
    document.getElementById('qsBody').addEventListener('contextmenu', function(e){
      e.preventDefault();
      var tb = document.querySelector('#qsBody tbody');
      var tr = e.target.closest && e.target.closest('tr[data-id],tr[data-folder]');
      L.menuBg = false;
      if(tr && e.currentTarget.contains(tr)){
        if(tr.hasAttribute('data-folder')){
          var f = tr.getAttribute('data-folder') || '';
          if(!L.selF.has(f)){ L.sel.clear(); L.selF.clear(); L.selF.add(f); if(tb) ruleListPaint(tb, L.sel, L.selF); }
          openRowMenu(e.clientX, e.clientY);
          return;
        }
        var id = tr.getAttribute('data-id');
        if(id){
          if(!L.sel.has(id)){ L.sel.clear(); L.selF.clear(); L.sel.add(id); if(tb) ruleListPaint(tb, L.sel, L.selF); }
          L.focus = id;
          openRowMenu(e.clientX, e.clientY);
          return;
        }
      }
      L.menuBg = true;
      openRowMenu(e.clientX, e.clientY);
    });
    document.getElementById('qsMaskCancel').onclick = closeAsk;
    document.getElementById('qsMaskOk').onclick = function(){
      var v = document.getElementById('qsMaskInput').value.trim();
      var cb = askCb; closeAsk();
      if(cb) cb(v);
    };
    document.getElementById('qsMaskInput').onkeydown = function(e){
      if(e.key === 'Enter') document.getElementById('qsMaskOk').click();
      if(e.key === 'Escape') closeAsk();
    };
    document.addEventListener('keydown', function(e){
      if(e.defaultPrevented) return;
      var mask = document.getElementById('qsMask');
      var cfm = document.getElementById('cfmDlg');
      if((mask && mask.classList.contains('on')) || (cfm && cfm.classList.contains('show'))) return;
      if(isTypingEl(e.target) || isTypingEl(document.activeElement)) return;
      var ctrl = (e.ctrlKey || e.metaKey) && !e.altKey;
      var kl = String(e.key || '').toLowerCase();
      if(ctrl && !e.shiftKey && kl === 'n'){ e.preventDefault(); return runRowAction('new'); }
      if(ctrl && e.shiftKey && kl === 'n'){ e.preventDefault(); return runRowAction('newfolder'); }
      if(ctrl && !e.shiftKey && kl === 'a'){ e.preventDefault(); return runRowAction('selectall'); }
      if(ctrl && !e.shiftKey && kl === 'd'){ e.preventDefault(); return runRowAction('dup'); }
      if(ctrl && !e.shiftKey && e.key === 'Enter'){ e.preventDefault(); return runRowAction('edit'); }
      if(ctrl && !e.shiftKey && kl === 'r'){ e.preventDefault(); return runRowAction('rename'); }
      if(ctrl && !e.shiftKey && kl === 'm'){ e.preventDefault(); return runRowAction('move'); }
      if(ctrl && !e.shiftKey && kl === 'i'){ e.preventDefault(); return runRowAction('import'); }
      if(ctrl && !e.shiftKey && kl === 'e'){ e.preventDefault(); return runRowAction('export'); }
      if(ctrl && (e.key === 'ArrowUp' || e.key === 'ArrowDown')){ e.preventDefault(); return runRowAction(e.key === 'ArrowUp' ? 'up' : 'down'); }
      if(e.key === 'Delete'){
        var cDel = qsSelCtx();
        if(cDel.kind !== 'bg'){ e.preventDefault(); return runRowAction('del'); }
        return;
      }
      if(e.key === ' '){
        var aeTag = (document.activeElement && document.activeElement.tagName || '').toUpperCase();
        if(aeTag === 'INPUT' || aeTag === 'BUTTON' || aeTag === 'A') return;
        var cSp = qsSelCtx();
        if(cSp.kind === 'bg') return;
        e.preventDefault();
        var tgs = qsCtxTargets(cSp);
        if(!tgs.length) return qtoast(cSp.kind === 'folder' ? QI18N.t('rl.sel_folder_no_rules') : QI18N.t('rl.sel_no_rules'));
        var anyOff = tgs.some(function(r){ return r.enabled === false; });
        return runRowAction(anyOff ? 'enable' : 'disable');
      }
    });
    if(window.LAYER && LAYER.regEsc){
      LAYER.regEsc({
        id: 'qsMask',
        priority: 55,
        isOpen: function(){
          var m = document.getElementById('qsMask');
          return !!((m && m.classList.contains('on')) || L.sel.size || L.selF.size);
        },
        onEscape: function(){
          var m = document.getElementById('qsMask');
          if(m && m.classList.contains('on')){ closeMenus(); closeAsk(); return; }
          if(L.sel.size || L.selF.size) runRowAction('clearsel');
        }
      });
    }
  }

  /* ============================================================
     Editor page (/scriptedit)
     ============================================================ */
  var E = {
    rule: null,
    cfg: null,
    file: '',
    external: false,
    extPath: '',
    code: '',
    dirty: false,
    codeDirty: false,
    ruleDirty: false,
    loadSeq: 0,
    editTs: '',
    lastLoadedId: '',
    timer: 0,
    console: true,
    lang: 'python',
    matchMode: 'url',
    urlDraft: '',
    filterDraft: '',
    filterValid: true,
    filterErr: '',
    filterTimer: 0,
    pickUnsupported: false,
    logs: [],
    logIds: new Set(),
    logFilter: 'all',
    sse: null,
    sseState: 'idle',
    dryRunOpen: false,
    dryRunSrc: 'sample',
    dryRunPhase: 'both',
    dryRunRunning: false,
    dryRunResult: null,
    recentFlows: [],
    recentFlowId: '',
    sample: {
      method: 'GET',
      url: 'https://httpbin.org/get',
      statusCode: '200',
      reqBody: '',
      respBody: '{"ok": true}'
    }
  };

  function closeLogStream(){
    if(E.sse){
      try{ E.sse.close(); }catch(e){}
      E.sse = null;
    }
    E.sseState = 'off';
    paintSseDot();
  }

  function paintSseDot(){
    var dot = document.getElementById('qsSseDot');
    if(!dot) return;
    dot.classList.remove('on', 'off');
    if(E.sseState === 'on'){
      dot.classList.add('on');
      dot.setAttribute('data-tip', QI18N.t('sc.con_connected'));
    } else if(E.sseState === 'off'){
      dot.classList.add('off');
      dot.setAttribute('data-tip', QI18N.t('sc.con_disconnected'));
    }
  }

  function addLogEntries(items, prepend){
    if(!Array.isArray(items) || !items.length) return;
    var added = false;
    items.forEach(function(it){
      if(!it) return;
      var key = (it.id != null && it.id !== '') ? String(it.id) : (String(it.timeMs || '') + '|' + String(it.flowId || '') + '|' + String(it.phase || '') + '|' + String(it.action || ''));
      if(E.logIds.has(key)) return;
      E.logIds.add(key);
      if(prepend) E.logs.unshift(it);
      else E.logs.push(it);
      added = true;
    });
    if(E.logs.length > 300){
      E.logs = E.logs.slice(0, 300);
    }
    if(added) paintConsoleLogs();
  }

  function loadAndStreamLogs(ruleId){
    closeLogStream();
    E.logs = [];
    E.logIds = new Set();
    if(!ruleId) return;
    getLogs(ruleId, 200).then(function(res){
      var items = (res && Array.isArray(res.items)) ? res.items.slice() : [];
      items.sort(function(a, b){ return (Number(b.timeMs) || 0) - (Number(a.timeMs) || 0); });
      addLogEntries(items, false);
      paintConsoleLogs();
    }).catch(function(){
      paintConsoleLogs();
    });
    if(typeof EventSource === 'function'){
      try{
        var es = new EventSource(API.logStream + '?ruleId=' + encodeURIComponent(ruleId));
        E.sse = es;
        es.onopen = function(){ E.sseState = 'on'; paintSseDot(); };
        es.onerror = function(){ E.sseState = 'off'; paintSseDot(); };
        es.onmessage = function(ev){
          if(!ev || !ev.data) return;
          try{
            var entry = JSON.parse(ev.data);
            addLogEntries([entry], true);
          }catch(e){}
        };
      }catch(e){
        E.sseState = 'off';
        paintSseDot();
      }
    }
  }

  function filteredLogs(){
    if(E.logFilter === 'errors'){
      return E.logs.filter(function(it){ return it && (it.action === 'error' || !!it.error); });
    }
    if(E.logFilter === 'dryrun'){
      return E.logs.filter(function(it){ return it && (it.dryRun || it.phase === 'dryrun'); });
    }
    return E.logs;
  }

  function fmtLogsText(logsVal){
    if(Array.isArray(logsVal)) return logsVal.map(function(x){ return String(x); }).join('\n');
    return logsVal ? String(logsVal) : '';
  }

  function paintConsoleLogs(){
    var box = document.getElementById('qsLogList');
    if(!box) return;
    var list = filteredLogs();
    if(!list.length){
      var msg = E.logs.length ? QI18N.t('sc.con_no_match') : QI18N.t('sc.console_empty');
      box.innerHTML = '<div class="empty">' + qesc(msg) + '</div>';
      return;
    }
    var html = '';
    list.forEach(function(it){
      var am = actionMeta(it.action);
      var pm = phaseMeta(it.dryRun ? 'dryrun' : it.phase);
      var dur = (it.durationMs != null && !isNaN(Number(it.durationMs))) ? (Number(it.durationMs) + 'ms') : '';
      var logsTxt = fmtLogsText(it.logs);
      var errTxt = it.error ? String(it.error) : '';
      var target = [it.method || '', it.url || ''].filter(Boolean).join(' ');
      html += '<div class="qs-log-entry">' +
        '<div class="qs-log-meta">' +
          '<span>' + qesc(fmtLogTime(it.timeMs)) + '</span>' +
          '<span class="qs-act-badge ' + am.cls + '">' + qesc(am.label) + '</span>' +
          '<span class="qs-phase-badge ' + pm.cls + '">' + qesc(pm.label) + '</span>' +
          (dur ? '<span>' + qesc(dur) + '</span>' : '') +
        '</div>' +
        (target ? '<div class="qs-log-url">' + qesc(target) + '</div>' : '') +
        (logsTxt ? '<pre class="qs-log-pre">' + qesc(logsTxt) + '</pre>' : '') +
        (errTxt ? '<pre class="qs-log-err">' + qesc(errTxt) + '</pre>' : '') +
      '</div>';
    });
    box.innerHTML = html;
  }

  function pickEditedRule(){
    var q = '';
    try{ q = new URLSearchParams(location.search).get('id') || ''; }catch(e){}
    if(q) return q;
    var id = '';
    try{ id = localStorage.getItem(EDIT_KEY) || ''; }catch(e){}
    return id;
  }

  function readEditTs(){
    try{ return localStorage.getItem(EDIT_KEY + '.ts') || ''; }catch(e){ return ''; }
  }

  function clearEditorTimers(){
    clearTimeout(E.timer); E.timer = 0;
    clearTimeout(ruleTimer); ruleTimer = 0;
    clearTimeout(E.filterTimer); E.filterTimer = 0;
  }

  function flushPendingBeforeSwitch(){
    var oldRule = E.rule;
    var oldFile = E.file;
    var oldExt = E.external;
    var oldCodeDirty = E.codeDirty;
    var oldRuleDirty = E.ruleDirty;
    var oldCode = E.code;
    var oldMatchMode = E.matchMode;
    var oldUrlDraft = E.urlDraft;
    var oldFilterDraft = E.filterDraft;
    var ta = document.getElementById('qsCode');
    if(!oldExt && ta && window.EDX){
      try{ if(typeof EDX.flush === 'function') EDX.flush(ta); }catch(e){}
      try{ if(typeof EDX.getValue === 'function') oldCode = String(EDX.getValue(ta) || ''); }catch(e){}
    }
    clearEditorTimers();
    if(!oldExt && oldFile && oldCodeDirty && oldRule){
      saveFile(oldFile, oldCode).catch(function(){});
    }
    if(oldRule && oldRuleDirty){
      var oldMatch = oldMatchMode === 'filter' ? String(oldFilterDraft || '').trim() : String(oldUrlDraft || '').trim();
      if(!(oldRule.enabled !== false && !oldMatch)){
        var oldPatch = {
          name: oldRule.name,
          method: oldRule.method,
          url: oldMatchMode === 'url' ? oldUrlDraft : '',
          filter: oldMatchMode === 'filter' ? oldFilterDraft : '',
          phase: oldRule.phase || 'both',
          runtime: 'python',
          enabled: oldRule.enabled,
          folder: oldRule.folder,
          script: oldRule.script
        };
        persistRulePatchById(oldRule.id, oldPatch).catch(function(){});
      }
    }
  }

  function ruleMetaDiffers(a, b){
    if(!a || !b) return true;
    return (a.name || '') !== (b.name || '')
      || (a.enabled !== false) !== (b.enabled !== false)
      || String(a.url || '') !== String(b.url || '')
      || String(a.filter || '') !== String(b.filter || '')
      || String(a.method || 'ANY').toUpperCase() !== String(b.method || 'ANY').toUpperCase()
      || String(a.phase || 'both') !== String(b.phase || 'both')
      || String(a.script || '') !== String(b.script || '')
      || String(a.folder || '') !== String(b.folder || '');
  }

  function syncEditorTarget(forceVerify){
    var targetId = pickEditedRule();
    var ts = readEditTs();
    var curId = E.rule ? E.rule.id : E.lastLoadedId;
    if(targetId !== curId || (!E.rule && targetId)){
      flushPendingBeforeSwitch();
      loadEditor();
      return;
    }
    if(forceVerify || (ts && ts !== E.editTs)){
      E.editTs = ts;
      if(!E.rule){
        loadEditor();
        return;
      }
      if(!E.sse) loadAndStreamLogs(E.rule.id);
      var checkSeq = E.loadSeq;
      var checkId = E.rule.id;
      getInter().then(function(j){
        if(checkSeq !== E.loadSeq) return;
        var srvRule = (j && Array.isArray(j.rules) ? j.rules : []).filter(function(r){
          return r && r.kind === 'script' && r.id === checkId;
        })[0] || null;
        if(!srvRule){
          loadEditor();
          return;
        }
        if(!E.dirty && ruleMetaDiffers(E.rule, srvRule)){
          loadEditor();
        }
      }).catch(function(){});
    }
  }

  function mountEditor(){
    document.body.classList.add('scripteditwin');
    document.title = QI18N.t('sc.win_editor');
    syncTheme();
    var root = document.createElement('div');
    root.id = 'qsRoot';
    root.innerHTML = '<div class="qs-ed" id="qsEd"></div>';
    document.body.appendChild(root);
    loadEditor();
    window.addEventListener('beforeunload', closeLogStream);
    window.addEventListener('storage', function(ev){
      if(ev && (ev.key === EDIT_KEY || ev.key === EDIT_KEY + '.ts')){
        syncEditorTarget(true);
      }
    });
    window.addEventListener('qing:win-vis', function(ev){
      if(ev && ev.detail && ev.detail.visible === false){
        if(E.codeDirty || E.ruleDirty) flushPendingBeforeSwitch();
        closeLogStream();
      } else {
        syncEditorTarget(true);
      }
    });
    window.addEventListener('focus', function(){
      var ins = '';
      try{ ins = localStorage.getItem(TPL_KEY) || ''; }catch(e){}
      if(ins){
        try{ localStorage.removeItem(TPL_KEY); }catch(e){}
        if(E.external){
          qtoast(QI18N.t('sc.external_ro', { path: E.extPath || E.rule.script }));
          return;
        }
        var ta = document.getElementById('qsCode');
        if(ta){
          if(window.EDX && typeof EDX.setValue === 'function') EDX.setValue(ta, ins);
          else ta.value = ins;
          E.code = ins;
          E.codeDirty = true;
          setSavedState();
          paintCode();
          updatePos(ta);
          clearTimeout(E.timer);
          E.timer = setTimeout(flushCode, 400);
          qtoast(QI18N.t('sc.tpl_inserted'));
        }
        return;
      }
      syncEditorTarget(false);
    });
    try{ if(typeof hideBootMask === 'function') hideBootMask(); }catch(e){}
  }

  function loadEditor(){
    clearEditorTimers();
    var seq = ++E.loadSeq;
    var id = pickEditedRule();
    E.editTs = readEditTs();
    E.lastLoadedId = id;
    return getInter().then(function(j){
      if(seq !== E.loadSeq) return;
      E.cfg = j.config || {};
      E.rule = (j.rules || []).filter(function(r){ return r.id === id && r.kind === 'script'; })[0] || null;
      if(!E.rule){
        E.codeDirty = false;
        E.ruleDirty = false;
        E.dirty = false;
        closeLogStream();
        document.getElementById('qsEd').innerHTML =
          '<div class="qs-msg">' + qesc(QI18N.t('sc.no_edit_target')) + '</div>';
        return;
      }
      E.rule.runtime = 'python';
      if(!E.rule.phase) E.rule.phase = 'both';
      E.lang = 'python';
      E.urlDraft = String(E.rule.url || '');
      E.filterDraft = String(E.rule.filter || '');
      E.matchMode = (!E.urlDraft.trim() && E.filterDraft.trim()) ? 'filter' : 'url';
      E.dryRunPhase = E.rule.phase || 'both';
      E.file = managedName(E.rule.script);
      E.external = !E.file;
      E.extPath = E.external ? String(E.rule.script || '') : '';
      E.codeDirty = false;
      E.ruleDirty = false;
      E.dirty = false;
      E.filterValid = true;
      E.filterErr = '';
      if(E.external){
        return getFileByRule(E.rule.id).then(function(f){
          if(seq !== E.loadSeq) return;
          E.code = (f && f.content) || '';
          E.extPath = (f && f.path) || E.rule.script || '';
          var banner = (f && f.exists === false)
            ? QI18N.t('sc.ext_missing', { path: E.extPath })
            : QI18N.t('sc.external_ro', { path: E.extPath });
          renderEditor(banner, !(f && f.exists !== false));
          loadAndStreamLogs(E.rule.id);
        }).catch(function(e){
          if(seq !== E.loadSeq) return;
          E.code = '';
          renderEditor(QI18N.t('sc.read_file_fail', { msg: e.message }), true);
          loadAndStreamLogs(E.rule.id);
        });
      }
      return getFile(E.file).then(function(f){
        if(seq !== E.loadSeq) return;
        E.code = (f && f.content) || '';
        if((!f || !f.exists) && !E.code){
          E.code = defaultCode();
          saveFile(E.file, E.code).catch(function(){});
        }
        renderEditor('');
        loadAndStreamLogs(E.rule.id);
      }).catch(function(e){
        if(seq !== E.loadSeq) return;
        E.code = '';
        renderEditor(QI18N.t('sc.read_file_fail', { msg: e.message }), true);
        loadAndStreamLogs(E.rule.id);
      });
    }).catch(function(e){
      if(seq !== E.loadSeq) return;
      closeLogStream();
      document.getElementById('qsEd').innerHTML =
        '<div class="qs-msg">' + qesc(QI18N.t('sc.read_cfg_fail', { msg: e.message })) + '</div>';
    });
  }

  function managedName(p){
    var s = String(p || '').replace(/\\/g, '/');
    var m = /^scripts\/([^\/]+)$/.exec(s);
    if(m) return m[1];
    if(s && s.indexOf('/') < 0 && s.indexOf(':') < 0) return s;
    return '';
  }

  function savedConsoleWidth(){
    try{
      var w = parseInt(localStorage.getItem(CON_WIDTH_KEY) || '', 10);
      if(w >= 220 && w <= 900) return w;
    }catch(e){}
    return 360;
  }

  function renderConsoleHTML(){
    var pills = [
      { k:'all', label: QI18N.t('sc.con_all') },
      { k:'errors', label: QI18N.t('sc.con_errors') },
      { k:'dryrun', label: QI18N.t('sc.con_dryrun') }
    ].map(function(p){
      return '<button type="button" class="qs-con-pill' + (E.logFilter === p.k ? ' on' : '') + '" data-cflt="' + p.k + '">' + qesc(p.label) + '</button>';
    }).join('');
    var drPhaseOpts = ['both','request','response'].map(function(ph){
      var lbl = ph === 'request' ? QI18N.t('sc.phase_req') : (ph === 'response' ? QI18N.t('sc.phase_resp') : QI18N.t('sc.phase_both'));
      return '<option value="' + ph + '"' + (E.dryRunPhase === ph ? ' selected' : '') + '>' + qesc(lbl) + '</option>';
    }).join('');
    var mOpts = ['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'].map(function(m){
      return '<option' + (E.sample.method === m ? ' selected' : '') + '>' + m + '</option>';
    }).join('');
    return '<div class="qs-resizer" id="qsResizer"></div>' +
      '<div class="qs-console" id="qsConsolePanel" style="width:' + savedConsoleWidth() + 'px">' +
        '<div class="qs-con-hd">' +
          '<span class="qs-sse-dot" id="qsSseDot"></span>' +
          '<h4>' + qesc(QI18N.t('sc.console_title')) + '</h4>' +
          '<div class="qs-con-pills">' + pills + '</div>' +
          '<button type="button" class="qs-con-btn" id="qsConClearBtn" data-tip="' + qesc(QI18N.t('sc.con_clear')) + '">' +
            qSvg('ic_action_clean', 'qs-ico') +
          '</button>' +
        '</div>' +
        '<div class="qs-dryrun" id="qsDryRunBar"' + (E.dryRunOpen ? '' : ' hidden') + '>' +
          '<div class="qs-dr-row">' +
            '<div class="qs-match-seg" id="qsDrSrcSeg">' +
              '<button type="button" data-drsrc="sample" class="' + (E.dryRunSrc === 'sample' ? 'on' : '') + '">' + qesc(QI18N.t('sc.dr_src_sample')) + '</button>' +
              '<button type="button" data-drsrc="recent" class="' + (E.dryRunSrc === 'recent' ? 'on' : '') + '">' + qesc(QI18N.t('sc.dr_src_recent')) + '</button>' +
            '</div>' +
            '<select class="qs-in" id="qsDrPhase" style="margin-left:auto">' + drPhaseOpts + '</select>' +
            '<button type="button" class="btn primary sm qs-dr-runbtn" id="qsDryRunExec">' +
              qSvg('ui_play', 'qs-ico') + '<span>' + qesc(QI18N.t('sc.dr_run')) + '</span>' +
            '</button>' +
          '</div>' +
          '<div id="qsDrSampleBox"' + (E.dryRunSrc === 'sample' ? '' : ' hidden') + '>' +
            '<div class="qs-dr-row">' +
              '<select class="qs-in" id="qsDrMethod">' + mOpts + '</select>' +
              '<input class="qs-in grow" id="qsDrUrl" value="' + qesc(E.sample.url) + '" placeholder="https://example.com/api">' +
              '<input class="qs-in" id="qsDrStatus" type="number" min="100" max="599" value="' + qesc(E.sample.statusCode) + '" style="width:58px" data-tip="' + qesc(QI18N.t('sc.dr_status')) + '">' +
            '</div>' +
            '<div style="margin-top:4px">' +
              '<label class="qs-dr-lbl">' + qesc(QI18N.t('sc.dr_req_body')) + '</label>' +
              '<textarea class="qs-dr-ta" id="qsDrReqBody" spellcheck="false">' + qesc(E.sample.reqBody) + '</textarea>' +
            '</div>' +
            '<div style="margin-top:4px" id="qsDrRespBodyWrap">' +
              '<label class="qs-dr-lbl">' + qesc(QI18N.t('sc.dr_resp_body')) + '</label>' +
              '<textarea class="qs-dr-ta" id="qsDrRespBody" spellcheck="false">' + qesc(E.sample.respBody) + '</textarea>' +
            '</div>' +
          '</div>' +
          '<div id="qsDrRecentBox"' + (E.dryRunSrc === 'recent' ? '' : ' hidden') + '>' +
            '<div class="qs-dr-row">' +
              '<select class="qs-in grow" id="qsDrRecentSel"></select>' +
              '<button type="button" class="qs-con-btn" id="qsDrRecentRefresh" data-tip="' + qesc(QI18N.t('dp.refresh')) + '">' +
                qSvg('ui_refresh', 'qs-ico') +
              '</button>' +
            '</div>' +
          '</div>' +
          '<div id="qsDrResBox"></div>' +
        '</div>' +
        '<div class="qs-log-list" id="qsLogList"></div>' +
      '</div>';
  }

  function normalizeHeaderPairs(raw){
    var map = {};
    var order = [];
    function push(k, v){
      var key = String(k == null ? '' : k);
      if(!key) return;
      var lk = key.toLowerCase();
      if(!Object.prototype.hasOwnProperty.call(map, lk)){
        map[lk] = { name: key, vals: [] };
        order.push(lk);
      }
      map[lk].vals.push(String(v == null ? '' : v));
    }
    if(Array.isArray(raw)){
      raw.forEach(function(pair){
        if(Array.isArray(pair) && pair.length >= 2){
          push(pair[0], pair[1]);
        }
      });
    } else if(raw && typeof raw === 'object'){
      Object.keys(raw).forEach(function(k){
        var v = raw[k];
        if(Array.isArray(v)) v.forEach(function(x){ push(k, x); });
        else push(k, v);
      });
    }
    return { map: map, order: order };
  }

  function diffHeaders(beforeH, afterH){
    var b = normalizeHeaderPairs(beforeH);
    var a = normalizeHeaderPairs(afterH);
    var seen = {};
    var keys = [];
    b.order.concat(a.order).forEach(function(lk){
      if(!seen[lk]){ seen[lk] = true; keys.push(lk); }
    });
    keys.sort();
    var lines = [];
    keys.forEach(function(lk){
      var eb = Object.prototype.hasOwnProperty.call(b.map, lk) ? b.map[lk] : null;
      var ea = Object.prototype.hasOwnProperty.call(a.map, lk) ? a.map[lk] : null;
      var name = (ea && ea.name) || (eb && eb.name) || lk;
      if(!eb && ea){
        ea.vals.forEach(function(v){ lines.push({ cls:'qs-dr-add', txt:'+ ' + name + ': ' + v }); });
      } else if(eb && !ea){
        eb.vals.forEach(function(v){ lines.push({ cls:'qs-dr-rem', txt:'- ' + name + ': ' + v }); });
      } else if(eb && ea){
        var vb = eb.vals.join(', ');
        var va = ea.vals.join(', ');
        if(vb !== va) lines.push({ cls:'qs-dr-mod', txt:'~ ' + name + ': ' + vb + ' -> ' + va });
      }
    });
    return lines;
  }

  function truncBody(txt){
    var s = String(txt == null ? '' : txt);
    if(s.length <= 600) return s;
    return s.slice(0, 600) + '\n' + QI18N.t('sc.dr_truncated', { n: s.length });
  }

  function renderSnapshotDiff(title, before, after){
    if(!before && !after) return '';
    var b = before || {};
    var a = after || {};
    var lines = [];
    if((b.method || '') !== (a.method || '') || (b.url || '') !== (a.url || '')){
      if(b.method || b.url) lines.push({ cls:'qs-dr-rem', txt:'- ' + [b.method || '', b.url || ''].join(' ').trim() });
      if(a.method || a.url) lines.push({ cls:'qs-dr-add', txt:'+ ' + [a.method || '', a.url || ''].join(' ').trim() });
    }
    if(b.statusCode !== a.statusCode || (b.reason || '') !== (a.reason || '')){
      if(b.statusCode != null || b.reason) lines.push({ cls:'qs-dr-rem', txt:'- ' + [b.statusCode || '', b.reason || ''].join(' ').trim() });
      if(a.statusCode != null || a.reason) lines.push({ cls:'qs-dr-add', txt:'+ ' + [a.statusCode || '', a.reason || ''].join(' ').trim() });
    }
    var hDiff = diffHeaders(b.headers, a.headers);
    var bodyChanged = String(b.body || '') !== String(a.body || '');
    if(!lines.length && !hDiff.length && !bodyChanged) return '';
    var html = '<div><div class="qs-dr-sec">' + qesc(title) + '</div>';
    lines.forEach(function(ln){ html += '<div class="qs-dr-diff-line ' + ln.cls + '">' + qesc(ln.txt) + '</div>'; });
    if(hDiff.length){
      html += '<div class="qs-dr-sec">' + qesc(QI18N.t('sc.dr_headers_label')) + '</div>';
      hDiff.forEach(function(ln){ html += '<div class="qs-dr-diff-line ' + ln.cls + '">' + qesc(ln.txt) + '</div>'; });
    }
    if(bodyChanged){
      html += '<div class="qs-dr-sec">' + qesc(QI18N.t('sc.dr_body_label')) + '</div>';
      if(b.body){
        html += '<div class="qs-dr-diff-line qs-dr-rem">- ' + qesc(QI18N.t('sc.dr_before')) + ': ' + qesc(truncBody(b.body)) + '</div>';
      }
      if(a.body){
        html += '<div class="qs-dr-diff-line qs-dr-add">+ ' + qesc(QI18N.t('sc.dr_after')) + ': ' + qesc(truncBody(a.body)) + '</div>';
      }
    }
    html += '</div>';
    return html;
  }

  function paintDryRunResult(){
    var box = document.getElementById('qsDrResBox');
    if(!box) return;
    var res = E.dryRunResult;
    if(!res){ box.innerHTML = ''; return; }
    var am = actionMeta(res.action);
    var dur = (res.durationMs != null && !isNaN(Number(res.durationMs))) ? (Number(res.durationMs) + 'ms') : '';
    var logsTxt = fmtLogsText(res.logs);
    var errTxt = res.error ? String(res.error) : '';
    var reqDiff = renderSnapshotDiff(QI18N.t('sc.dr_diff_req'), res.reqBefore, res.reqAfter);
    var respDiff = renderSnapshotDiff(QI18N.t('sc.dr_diff_resp'), res.respBefore, res.respAfter);
    var metaHtml = '';
    if(res.metadata && typeof res.metadata === 'object' && Object.keys(res.metadata).length){
      metaHtml = '<div><div class="qs-dr-sec">' + qesc(QI18N.t('sc.dr_diff_meta')) + '</div>' +
        '<pre class="qs-dr-pre">' + qesc(JSON.stringify(res.metadata, null, 2)) + '</pre></div>';
    }
    box.innerHTML = '<div class="qs-dr-res">' +
      '<div class="qs-dr-hd">' +
        '<span class="qs-act-badge ' + am.cls + '">' + qesc(am.label) + '</span>' +
        (dur ? '<span class="u-fg3">' + qesc(dur) + '</span>' : '') +
        '<span class="qs-sp"></span>' +
        '<button type="button" class="qs-con-btn" id="qsDrResClose" data-tip="' + qesc(QI18N.t('common.close')) + '">' + qSvg('ic_close', 'qs-ico') + '</button>' +
      '</div>' +
      (logsTxt ? '<div><div class="qs-dr-sec">' + qesc(QI18N.t('sc.dr_logs')) + '</div><pre class="qs-dr-pre">' + qesc(logsTxt) + '</pre></div>' : '') +
      (errTxt ? '<div><div class="qs-dr-sec">' + qesc(QI18N.t('sc.dr_error')) + '</div><pre class="qs-dr-err">' + qesc(errTxt) + '</pre></div>' : '') +
      reqDiff + respDiff + metaHtml +
      (!reqDiff && !respDiff && !errTxt ? '<div class="u-fg3" style="font-size:11px">' + qesc(QI18N.t('sc.dr_no_changes')) + '</div>' : '') +
    '</div>';
    var cls = document.getElementById('qsDrResClose');
    if(cls) cls.onclick = function(){ E.dryRunResult = null; paintDryRunResult(); };
  }

  function loadRecentFlowOptions(){
    var sel = document.getElementById('qsDrRecentSel');
    if(!sel) return;
    getRecentFlows().then(function(res){
      E.recentFlows = (res && Array.isArray(res.items)) ? res.items : [];
      if(!E.recentFlows.length){
        sel.innerHTML = '<option value="">' + qesc(QI18N.t('sc.dr_recent_empty')) + '</option>';
        return;
      }
      var html = '<option value="">' + qesc(QI18N.t('sc.dr_recent_pick')) + '</option>';
      E.recentFlows.forEach(function(it){
        var txt = [it.statusCode || '', it.method || '', it.url || ''].filter(Boolean).join(' ');
        if(txt.length > 72) txt = txt.slice(0, 72) + '…';
        html += '<option value="' + qesc(it.id) + '"' + (E.recentFlowId === it.id ? ' selected' : '') + '>' + qesc(txt) + '</option>';
      });
      sel.innerHTML = html;
      if(!E.recentFlowId && E.recentFlows[0]){
        E.recentFlowId = E.recentFlows[0].id;
        sel.value = E.recentFlowId;
      }
    }).catch(function(){
      sel.innerHTML = '<option value="">' + qesc(QI18N.t('sc.dr_recent_empty')) + '</option>';
    });
  }

  function syncDryRunUI(){
    var sBox = document.getElementById('qsDrSampleBox');
    var rBox = document.getElementById('qsDrRecentBox');
    var rw = document.getElementById('qsDrRespBodyWrap');
    if(sBox) sBox.hidden = E.dryRunSrc !== 'sample';
    if(rBox) rBox.hidden = E.dryRunSrc !== 'recent';
    if(rw) rw.hidden = E.dryRunPhase === 'request';
    document.querySelectorAll('#qsDrSrcSeg button').forEach(function(b){
      b.classList.toggle('on', b.getAttribute('data-drsrc') === E.dryRunSrc);
    });
  }

  function executeDryRun(){
    if(!E.rule || E.dryRunRunning) return;
    if(E.dryRunSrc === 'recent' && !E.recentFlowId){
      qtoast(QI18N.t('sc.dr_pick_flow'));
      return;
    }
    var ta = document.getElementById('qsCode');
    var liveCode = (!E.external && ta)
      ? ((window.EDX && typeof EDX.getValue === 'function') ? String(EDX.getValue(ta) || '') : ta.value)
      : E.code;
    var payload = {
      ruleId: E.rule.id,
      phase: E.dryRunPhase || 'both'
    };
    if(E.external) payload.scriptPath = E.extPath || E.rule.script || '';
    else payload.code = liveCode;
    if(E.dryRunSrc === 'recent'){
      payload.flowId = E.recentFlowId;
    } else {
      payload.sample = {
        method: E.sample.method || 'GET',
        url: E.sample.url || 'https://httpbin.org/get',
        headers: [['Content-Type', 'application/json']],
        body: E.sample.reqBody || '',
        statusCode: parseInt(E.sample.statusCode || '200', 10) || 200,
        respHeaders: [['Content-Type', 'application/json']],
        respBody: E.sample.respBody || ''
      };
    }
    E.dryRunRunning = true;
    var runBtn = document.getElementById('qsDryRunExec');
    if(runBtn){ runBtn.disabled = true; var sp = runBtn.querySelector('span'); if(sp) sp.textContent = QI18N.t('sc.dr_running'); }
    postDryRun(payload).then(function(res){
      E.dryRunResult = res || {};
      paintDryRunResult();
    }).catch(function(e){
      qtoast(QI18N.t('sc.dr_fail', { msg: e.message }));
    }).then(function(){
      E.dryRunRunning = false;
      var rb = document.getElementById('qsDryRunExec');
      if(rb){ rb.disabled = false; var sp2 = rb.querySelector('span'); if(sp2) sp2.textContent = QI18N.t('sc.dr_run'); }
    });
  }

  function bindConsoleEvents(){
    var resizer = document.getElementById('qsResizer');
    var panel = document.getElementById('qsConsolePanel');
    if(resizer && panel){
      resizer.onmousedown = function(ev){
        ev.preventDefault();
        var startX = ev.clientX;
        var startW = panel.getBoundingClientRect().width;
        resizer.classList.add('drag');
        var onMove = function(e2){
          var nw = Math.max(220, Math.min(Math.round(window.innerWidth * 0.62), startW + (startX - e2.clientX)));
          panel.style.width = nw + 'px';
        };
        var onUp = function(){
          resizer.classList.remove('drag');
          document.removeEventListener('mousemove', onMove);
          document.removeEventListener('mouseup', onUp);
          try{ localStorage.setItem(CON_WIDTH_KEY, String(Math.round(panel.getBoundingClientRect().width))); }catch(e){}
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
      };
    }
    document.querySelectorAll('.qs-con-pill[data-cflt]').forEach(function(b){
      b.onclick = function(){
        E.logFilter = b.getAttribute('data-cflt');
        document.querySelectorAll('.qs-con-pill[data-cflt]').forEach(function(x){
          x.classList.toggle('on', x.getAttribute('data-cflt') === E.logFilter);
        });
        paintConsoleLogs();
      };
    });
    var clr = document.getElementById('qsConClearBtn');
    if(clr){
      clr.onclick = function(){
        if(!E.rule) return;
        clearLogs(E.rule.id).then(function(){
          E.logs = [];
          E.logIds = new Set();
          paintConsoleLogs();
          qtoast(QI18N.t('sc.con_cleared'));
        }).catch(function(e){ qtoast(QI18N.t('sc.del_fail', { msg: e.message })); });
      };
    }
    document.querySelectorAll('#qsDrSrcSeg button').forEach(function(b){
      b.onclick = function(){
        E.dryRunSrc = b.getAttribute('data-drsrc');
        syncDryRunUI();
        if(E.dryRunSrc === 'recent') loadRecentFlowOptions();
      };
    });
    var drPh = document.getElementById('qsDrPhase');
    if(drPh) drPh.onchange = function(e){ E.dryRunPhase = e.target.value; syncDryRunUI(); };
    var drM = document.getElementById('qsDrMethod');
    if(drM) drM.onchange = function(e){ E.sample.method = e.target.value; };
    var drU = document.getElementById('qsDrUrl');
    if(drU) drU.oninput = function(e){ E.sample.url = e.target.value; };
    var drSt = document.getElementById('qsDrStatus');
    if(drSt) drSt.oninput = function(e){ E.sample.statusCode = e.target.value; };
    var drReq = document.getElementById('qsDrReqBody');
    if(drReq) drReq.oninput = function(e){ E.sample.reqBody = e.target.value; };
    var drResp = document.getElementById('qsDrRespBody');
    if(drResp) drResp.oninput = function(e){ E.sample.respBody = e.target.value; };
    var drSel = document.getElementById('qsDrRecentSel');
    if(drSel) drSel.onchange = function(e){ E.recentFlowId = e.target.value; };
    var drRef = document.getElementById('qsDrRecentRefresh');
    if(drRef) drRef.onclick = loadRecentFlowOptions;
    var drExec = document.getElementById('qsDryRunExec');
    if(drExec) drExec.onclick = executeDryRun;
    syncDryRunUI();
    paintSseDot();
    paintDryRunResult();
    paintConsoleLogs();
  }

  function renderEditor(banner, bannerIsErr){
    var r = E.rule;
    var ed = document.getElementById('qsEd');
    var methods = ['ANY','GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'];
    var opts = methods.map(function(m){
      return '<option' + ((r.method || 'ANY').toUpperCase() === m ? ' selected' : '') + '>' + m + '</option>';
    }).join('');
    var phaseOpts = [
      { v:'both', l: QI18N.t('sc.phase_both') },
      { v:'request', l: QI18N.t('sc.phase_req') },
      { v:'response', l: QI18N.t('sc.phase_resp') }
    ].map(function(p){
      return '<option value="' + p.v + '"' + ((r.phase || 'both') === p.v ? ' selected' : '') + '>' + qesc(p.l) + '</option>';
    }).join('');
    var isFlt = E.matchMode === 'filter';
    ed.innerHTML =
      '<div class="qs-edtop">' +
        '<div class="qs-field">' +
          '<input class="qs-in grow" id="qsName" value="' + qesc(r.name || '') + '" placeholder="' + qesc(QI18N.t('rl.unnamed')) + '">' +
          '<label class="qs-en-lbl"><input type="checkbox" class="qs-chk" id="qsEnabled"' + (r.enabled !== false ? ' checked' : '') + '>' + qesc(QI18N.t('sc.enable_rule')) + '</label>' +
          '<select data-qsel class="qs-in qs-phase-sel" id="qsPhase" data-tip="' + qesc(QI18N.t('sc.phase_label')) + '">' + phaseOpts + '</select>' +
        '</div>' +
        '<div class="qs-field">' +
          '<div class="qs-match-seg" id="qsMatchSeg">' +
            '<button type="button" data-mm="url" class="' + (isFlt ? '' : 'on') + '">' + qesc(QI18N.t('sc.match_mode_url')) + '</button>' +
            '<button type="button" data-mm="filter" class="' + (isFlt ? 'on' : '') + '">' + qesc(QI18N.t('sc.match_mode_filter')) + '</button>' +
          '</div>' +
          '<span class="qs-field" id="qsUrlWrap" style="flex:1;margin:0' + (isFlt ? ';display:none' : '') + '">' +
            '<select data-qsel data-qsel-method class="qs-in qs-method" id="qsMethod">' + opts + '</select>' +
            '<input class="qs-in grow" id="qsUrl" value="' + qesc(E.urlDraft) + '" placeholder="https://example.com/*">' +
          '</span>' +
          '<input class="qs-in grow" id="qsFilter" value="' + qesc(E.filterDraft) + '" placeholder="' + qesc(QI18N.t('sc.filter_ph')) + '"' + (isFlt ? '' : ' style="display:none"') + '>' +
          '<span class="qs-wild" id="qsUrlHint">' + qesc(QI18N.t('sc.wildcard_on')) + '</span>' +
        '</div>' +
        '<div class="qs-filter-err" id="qsFilterErr" hidden></div>' +
      '</div>' +
      '<div class="qs-status">' +
        '<span><span class="qs-dot' + (E.dirty ? ' dirty' : '') + '" id="qsDot"></span><span id="qsSaved">' + (E.dirty ? QI18N.t('fa.unsaved_label') : QI18N.t('fx.saved')) + '</span></span>' +
        '<span class="qs-src-path" id="qsScriptPath" data-tip="' + qesc(E.extPath || E.rule.script || '') + '">' + qesc(E.extPath || E.rule.script || '') + '</span>' +
        (E.external ? '<span class="qs-ext-badge">' + qesc(QI18N.t('sc.external_badge')) + '</span>' : '') +
        (E.external
          ? '<button type="button" class="qs-src-btn" id="qsReloadExtBtn">' + qesc(QI18N.t('sc.reload_ext')) + '</button>' +
            '<button type="button" class="qs-src-btn" id="qsToManagedBtn">' + qesc(QI18N.t('sc.convert_managed')) + '</button>'
          : '') +
        (!E.pickUnsupported
          ? '<button type="button" class="qs-src-btn" id="qsBindBtn">' + qesc(QI18N.t('sc.bind_local')) + '</button>'
          : '') +
        '<span class="qs-tools"><span class="edx-acts" id="qsActs"></span>' +
          '<button type="button" class="qs-tool-txt' + (E.dryRunOpen ? ' on' : '') + '" id="qsDryRunBtn" data-tip="' + qesc(QI18N.t('sc.dryrun_btn')) + '">' +
            qSvg('ui_play', 'qs-ico') + '<span>' + qesc(QI18N.t('sc.dryrun_btn')) + '</span></button>' +
          '<button type="button" class="qs-tool-txt" id="qsSaveTplBtn" data-tip="' + qesc(QI18N.t('sc.save_as_tpl')) + '">' +
            qSvg('ic_action_template', 'qs-ico') + '<span>' + qesc(QI18N.t('sc.save_as_tpl')) + '</span></button>' +
          '<button type="button" class="qs-tool" id="qsCopyBtn" data-tip="' + qesc(QI18N.t('sc.copy_code')) + '">' +
            qSvg('ic_action_copy', 'qs-ico') + '</button>' +
          '<button type="button" class="qs-tool" id="qsSaveAsBtn" data-tip="' + qesc(QI18N.t('sc.save_as_script')) + '">' +
            qSvg('ic_action_download', 'qs-ico') + '</button>' +
          '<button type="button" class="qs-tool" id="qsTplBtn" data-tip="' + qesc(QI18N.t('sc.tpl_btn_tip')) + '">' +
            qSvg('ic_action_folder_bookmark', 'qs-ico') + '</button>' +
          '<button type="button" class="qs-tool" id="qsSaveBtn" data-tip="' + qesc(window.QPLAT && QPLAT.formatShortcutText ? QPLAT.formatShortcutText(QI18N.t('sc.save_ctrl_s')) : QI18N.t('sc.save_ctrl_s')) + '">' +
            qSvg('ic_action_save', 'qs-ico') + '</button>' +
        '</span>' +
      '</div>' +
      (banner ? '<div class="qs-banner' + (bannerIsErr ? ' err' : '') + '">' + qesc(banner) + '</div>' : '') +
      '<div class="qs-code">' +
        '<div class="qs-gutter" id="qsGutter"></div>' +
        '<div class="qs-codewrap">' +
          '<pre id="qsHl" aria-hidden="true"></pre>' +
          '<textarea id="qsCode" spellcheck="false"></textarea>' +
        '</div>' +
        (E.console ? renderConsoleHTML() : '') +
      '</div>' +
      '<div class="qs-edfoot"><span class="qs-sp"></span>' +
        '<button type="button" class="qs-diag-badge" id="qsDiagBadge" hidden></button>' +
        '<span id="qsPos">' + qesc(QI18N.t('ex.cursor_pos', { line: 1, col: 1 })) + '</span>' +
        '<button type="button" class="qs-tool" id="qsConsoleBtn" data-tip="' + (E.console ? QI18N.t('sc.hide_console') : QI18N.t('sc.show_console')) + '">' +
          qSvg('ic_bar_console', 'qs-ico') +
        '</button></div>';
    qsEnhance(ed);
    var ta = document.getElementById('qsCode');
    ta.value = E.code;
    ta.readOnly = !!E.external;
    var diagBadge = document.getElementById('qsDiagBadge');
    if(diagBadge){
      diagBadge.onclick = function(){
        if(window.EDX && typeof EDX.nextDiagnostic === 'function') EDX.nextDiagnostic(ta);
      };
    }
    if(typeof EDX === 'object' && EDX && typeof EDX.autoQs === 'function'){
      EDX.autoQs({
        getPhase: function(){ return (E.rule && E.rule.phase) || 'both'; },
        checkUrl: API.check,
        onDiagnostics: function(stats){ updateDiagBadge(document.getElementById('qsDiagBadge'), stats); }
      });
      if(typeof EDX.setReadOnly === 'function') EDX.setReadOnly(ta, !!E.external);
    }
    paintCode();
    ta.addEventListener('input', function(){ if(!E.external) onCodeInput(ta); });
    ta.addEventListener('keyup', function(){ updatePos(ta); });
    ta.addEventListener('click', function(){ updatePos(ta); });
    ta.addEventListener('scroll', function(){
      var hl = document.getElementById('qsHl');
      hl.scrollTop = ta.scrollTop; hl.scrollLeft = ta.scrollLeft;
      document.getElementById('qsGutter').scrollTop = ta.scrollTop;
    });
    ta.addEventListener('keydown', function(e){
      if(E.external) return;
      if(e.key === 'Tab'){
        e.preventDefault();
        var p = ta.selectionStart;
        ta.value = ta.value.slice(0, p) + '  ' + ta.value.slice(ta.selectionEnd);
        ta.selectionStart = ta.selectionEnd = p + 2;
        onCodeInput(ta);
      }
    });
    if(window.QSAVE && typeof QSAVE.register === 'function'){
      QSAVE.register('qsEditor', function(){
        var root = document.getElementById('qsRoot');
        var mask = document.getElementById('qsMask');
        if(mask && mask.classList.contains('on')) return false;
        return !!(root && document.body.classList.contains('scripteditwin'));
      }, function(){ saveEditorAll(); });
    }
    syncUrlGuard();
    if(E.console) bindConsoleEvents();
    if(E.matchMode === 'filter' && E.filterDraft.trim()) runFilterValidation(E.filterDraft);

    document.getElementById('qsName').oninput = function(e){ E.rule.name = e.target.value; scheduleRuleSave(); };
    document.getElementById('qsEnabled').onchange = function(e){
      var wantOn = !!e.target.checked;
      if(wantOn && !activeMatchText()){
        e.target.checked = false;
        E.rule.enabled = false;
        qtoast(QI18N.t('sc.fill_match_enable'));
        syncUrlGuard();
        return;
      }
      E.rule.enabled = wantOn;
      syncUrlGuard();
      scheduleRuleSave();
    };
    document.getElementById('qsPhase').onchange = function(e){
      E.rule.phase = e.target.value;
      E.dryRunPhase = E.rule.phase;
      var drPh = document.getElementById('qsDrPhase');
      if(drPh){ drPh.value = E.dryRunPhase; syncDryRunUI(); }
      scheduleRuleSave();
      if(window.EDX && typeof EDX.triggerLint === 'function') EDX.triggerLint(document.getElementById('qsCode'));
    };
    document.querySelectorAll('#qsMatchSeg button[data-mm]').forEach(function(b){
      b.onclick = function(){
        var mode = b.getAttribute('data-mm');
        if(mode === E.matchMode) return;
        E.matchMode = mode;
        var isF = mode === 'filter';
        document.querySelectorAll('#qsMatchSeg button[data-mm]').forEach(function(x){
          x.classList.toggle('on', x.getAttribute('data-mm') === mode);
        });
        var uw = document.getElementById('qsUrlWrap');
        var fi = document.getElementById('qsFilter');
        if(uw) uw.style.display = isF ? 'none' : '';
        if(fi) fi.style.display = isF ? '' : 'none';
        if(isF){
          runFilterValidation(E.filterDraft);
        } else {
          showFilterErr('');
          E.filterValid = true;
        }
        syncUrlGuard();
        scheduleRuleSave();
      };
    });
    document.getElementById('qsUrl').oninput = function(e){
      E.urlDraft = e.target.value;
      E.rule.url = e.target.value;
      syncUrlGuard();
      scheduleRuleSave();
    };
    document.getElementById('qsFilter').oninput = function(e){
      E.filterDraft = e.target.value;
      E.rule.filter = e.target.value;
      syncUrlGuard();
      clearTimeout(E.filterTimer);
      E.filterTimer = setTimeout(function(){
        runFilterValidation(E.filterDraft).then(function(){ syncUrlGuard(); });
      }, 260);
      scheduleRuleSave();
    };
    document.getElementById('qsFilter').onblur = function(){
      runFilterValidation(E.filterDraft).then(function(){ syncUrlGuard(); });
    };
    document.getElementById('qsMethod').onchange = function(e){ E.rule.method = e.target.value; scheduleRuleSave(); };
    document.getElementById('qsSaveBtn').onclick = function(){ saveEditorAll(); };
    document.getElementById('qsCopyBtn').onclick = function(){
      qCopyText(E.code, { okMsg: QI18N.t('sc.copied_code'), errMsg: QI18N.t('common.copy_failed'), toastFn: qtoast });
    };
    document.getElementById('qsSaveAsBtn').onclick = function(){
      var name = E.file || (E.rule.name || 'script') + '.py';
      var blob = new Blob([E.code], { type: 'text/plain;charset=utf-8' });
      qingDownload(name, blob);
    };
    document.getElementById('qsTplBtn').onclick = function(){ openTplWindow(); };
    document.getElementById('qsSaveTplBtn').onclick = function(){
      ask(QI18N.t('sc.save_as_tpl'), QI18N.t('sc.name_req'), E.rule.name || QI18N.t('rl.unnamed'), function(name){
        if(!name) return;
        var curCode = E.code;
        var taNow = document.getElementById('qsCode');
        if(!E.external && taNow && window.EDX && typeof EDX.getValue === 'function'){
          curCode = String(EDX.getValue(taNow) || '');
        }
        getTpl().then(function(j){
          var items = Array.isArray(j && j.items) ? j.items.slice() : [];
          items.unshift({
            id: 't' + Date.now().toString(36),
            name: name,
            code: curCode,
            updated: nowStamp()
          });
          return saveTpl(items);
        }).then(function(){
          qtoast(QI18N.t('sc.saved_as_tpl', { name: name }));
        }).catch(function(e){ qtoast(QI18N.t('common.save_failed', { msg: e.message })); });
      });
    };
    document.getElementById('qsDryRunBtn').onclick = function(){
      E.dryRunOpen = !E.dryRunOpen;
      if(E.dryRunOpen && !E.console){
        toggleConsolePane(true);
      }
      var bar = document.getElementById('qsDryRunBar');
      if(bar) bar.hidden = !E.dryRunOpen;
      var btn = document.getElementById('qsDryRunBtn');
      if(btn) btn.classList.toggle('on', E.dryRunOpen);
      if(E.dryRunOpen && E.dryRunSrc === 'recent') loadRecentFlowOptions();
    };
    var bindBtn = document.getElementById('qsBindBtn');
    if(bindBtn){
      bindBtn.onclick = function(){
        pickLocalFile(QI18N.t('sc.bind_dialog_title'), ['py']).then(function(res){
          if(!res || res.canceled || !res.path) return;
          E.rule.script = res.path;
          E.rule.runtime = 'python';
          return persistCurrentRulePatch({ script: res.path, runtime: 'python' }).then(function(){
            qtoast(QI18N.t('sc.bound_local', { path: res.path }));
            return loadEditor();
          });
        }).catch(function(e){
          if(isPickfileUnsupported(e)){
            E.pickUnsupported = true;
            bindBtn.remove();
            qtoast(QI18N.t('sc.pickfile_unsupported'));
            return;
          }
          qtoast(QI18N.t('common.save_failed', { msg: e.message }));
        });
      };
    }
    var relExtBtn = document.getElementById('qsReloadExtBtn');
    if(relExtBtn){
      relExtBtn.onclick = function(){
        loadEditor().then(function(){ qtoast(QI18N.t('sc.ext_reloaded')); });
      };
    }
    var convBtn = document.getElementById('qsToManagedBtn');
    if(convBtn){
      convBtn.onclick = function(){
        var dstName = E.rule.id + '.py';
        var dstPath = 'scripts/' + dstName;
        saveFile(dstName, E.code || defaultCode()).then(function(){
          return persistCurrentRulePatch({ script: dstPath, runtime: 'python' });
        }).then(function(){
          E.rule.script = dstPath;
          qtoast(QI18N.t('sc.converted_managed'));
          return loadEditor();
        }).catch(function(e){ qtoast(QI18N.t('sc.convert_fail', { msg: e.message })); });
      };
    }
    document.getElementById('qsConsoleBtn').onclick = function(){ toggleConsolePane(!E.console); };
  }

  function toggleConsolePane(show){
    E.console = !!show;
    var existing = document.getElementById('qsConsolePanel');
    var resizer = document.getElementById('qsResizer');
    if(!E.console){
      if(existing) existing.remove();
      if(resizer) resizer.remove();
    } else if(!existing){
      var codeWrap = document.querySelector('.qs-code');
      if(codeWrap){
        var tmp = document.createElement('div');
        tmp.innerHTML = renderConsoleHTML();
        while(tmp.firstChild) codeWrap.appendChild(tmp.firstChild);
        bindConsoleEvents();
      }
    }
    var cbtn = document.getElementById('qsConsoleBtn');
    if(cbtn){
      cbtn.removeAttribute('title');
      cbtn.setAttribute('data-tip', E.console ? QI18N.t('sc.hide_console') : QI18N.t('sc.show_console'));
    }
  }

  function showFilterErr(msg){
    var el = document.getElementById('qsFilterErr');
    if(!el) return;
    if(msg){
      el.innerHTML = qSvg('ic_warning') + '<span>' + qesc(msg) + '</span>';
      el.hidden = false;
    } else {
      el.innerHTML = '';
      el.hidden = true;
    }
  }

  function runFilterValidation(expr){
    var s = String(expr || '').trim();
    if(!s){
      E.filterValid = true;
      E.filterErr = '';
      showFilterErr('');
      return Promise.resolve(true);
    }
    return validateFilterExpr(s).then(function(res){
      if(res && res.ok){
        E.filterValid = true;
        E.filterErr = '';
        showFilterErr('');
        return true;
      }
      E.filterValid = false;
      E.filterErr = (res && res.error) || QI18N.t('sc.filter_invalid');
      showFilterErr(E.filterErr);
      return false;
    }).catch(function(){
      E.filterValid = true;
      E.filterErr = '';
      showFilterErr('');
      return true;
    });
  }

  function activeMatchText(){
    return E.matchMode === 'filter' ? String(E.filterDraft || '').trim() : String(E.urlDraft || '').trim();
  }

  function paintCode(){
    var q0 = document.getElementById('qsCode');
    if(q0 && q0.dataset && q0.dataset.cm === '1') return;
    var hl = document.getElementById('qsHl');
    var g = document.getElementById('qsGutter');
    if(!hl || !g) return;
    var code = document.getElementById('qsCode').value;
    hl.innerHTML = highlight(code, 'python');
    var lines = Math.max(code.split('\n').length, 18);
    var out = [];
    for(var i = 1; i <= lines; i++) out.push(i);
    g.textContent = out.join('\n');
  }

  function highlight(code, lang){
    return qhl(code, lang === 'node' ? 'js' : 'python');
  }

  function onCodeInput(ta){
    E.code = ta.value;
    E.codeDirty = true;
    setSavedState();
    paintCode();
    updatePos(ta);
    clearTimeout(E.timer);
    E.timer = setTimeout(flushCode, 800);
  }

  function updatePos(ta){
    var upto = ta.value.slice(0, ta.selectionStart);
    var lines = upto.split('\n');
    var pos = document.getElementById('qsPos');
    if(pos) pos.textContent = QI18N.t('ex.cursor_pos', { line: lines.length, col: lines[lines.length - 1].length + 1 });
  }

  function setSavedState(){
    E.dirty = !!(E.codeDirty || E.ruleDirty);
    var dot = document.getElementById('qsDot');
    var txt = document.getElementById('qsSaved');
    if(dot) dot.classList.toggle('dirty', E.dirty);
    if(txt) txt.textContent = E.dirty ? QI18N.t('fa.unsaved_label') : QI18N.t('fx.saved');
  }

  function flushCode(){
    if(E.external || !E.file || !E.rule) return Promise.resolve();
    var seq = E.loadSeq;
    var file = E.file;
    if(typeof EDX === 'object' && EDX && typeof EDX.flush === 'function') EDX.flush(document.getElementById('qsCode'));
    var ta = document.getElementById('qsCode');
    if(ta && window.EDX && typeof EDX.getValue === 'function') E.code = String(EDX.getValue(ta) || '');
    clearTimeout(E.timer);
    return saveFile(file, E.code).then(function(){
      if(seq !== E.loadSeq) return;
      E.codeDirty = false;
      setSavedState();
      bump();
    }).catch(function(e){
      if(seq !== E.loadSeq) return;
      qtoast(QI18N.t('common.save_failed', { msg: e.message }));
      E.codeDirty = true;
      setSavedState();
    });
  }

  function saveEditorAll(){
    return flushRule().then(function(ok){
      if(ok) return flushCode();
    });
  }

  function syncUrlGuard(){
    if(!E.rule) return false;
    var enabled = E.rule.enabled !== false;
    var matchStr = activeMatchText();
    var ok = !enabled || (!!matchStr && (E.matchMode !== 'filter' || E.filterValid));
    var btn = document.getElementById('qsSaveBtn');
    if(btn){
      var why = '';
      if(!ok){
        why = (E.matchMode === 'filter' && matchStr && !E.filterValid) ? (E.filterErr || QI18N.t('sc.filter_invalid')) : QI18N.t('sc.fill_match_save');
      }
      if(typeof setBtnDisabled === 'function') setBtnDisabled(btn, !ok, why);
      else btn.disabled = !ok;
      if(ok) QI18N.setTip(btn, 'sc.save_ctrl_s');
    }
    var hint = document.getElementById('qsUrlHint');
    if(hint){
      if(E.matchMode === 'filter'){
        hint.textContent = (!matchStr && enabled) ? QI18N.t('sc.filter_required_hint') : '';
        hint.style.color = (!matchStr && enabled) ? 'var(--accent)' : '';
      } else {
        hint.textContent = (matchStr || !enabled) ? QI18N.t('sc.wildcard_on') : QI18N.t('sc.url_required_hint');
        hint.style.color = (!matchStr && enabled) ? 'var(--accent)' : '';
      }
    }
    return ok;
  }

  var ruleTimer = 0;
  function scheduleRuleSave(){
    clearTimeout(ruleTimer);
    if(!E.rule){ setSavedState(); return; }
    E.ruleDirty = true;
    setSavedState();
    var enabled = E.rule.enabled !== false;
    if(enabled && !activeMatchText()) return;
    if(E.matchMode === 'filter' && E.filterDraft.trim() && !E.filterValid) return;
    ruleTimer = setTimeout(flushRule, 600);
  }

  function persistRulePatchById(targetId, patch){
    return getInter().then(function(j){
      var all = (j && Array.isArray(j.rules)) ? j.rules : [];
      var hit = false;
      var scriptList = all.filter(function(r){ return r && r.kind === 'script'; }).map(function(r){
        if(r.id !== targetId) return r;
        hit = true;
        return Object.assign({}, r, patch);
      });
      if(!hit) throw new Error(QI18N.t('sc.rule_deleted'));
      return putInter({ rulesKind: 'script', rules: scriptList });
    }).then(function(){ bump(); });
  }

  function persistCurrentRulePatch(patch){
    var targetId = E.rule ? E.rule.id : '';
    return persistRulePatchById(targetId, patch);
  }

  function flushRule(){
    if(!E.rule) return Promise.resolve(false);
    var seq = E.loadSeq;
    clearTimeout(ruleTimer);
    var enabled = E.rule.enabled !== false;
    var matchStr = activeMatchText();
    if(enabled && !matchStr){
      qtoast(QI18N.t('sc.fill_match_save'));
      E.ruleDirty = true; setSavedState(); syncUrlGuard();
      return Promise.resolve(false);
    }
    var saveWithFilterCheck = E.matchMode === 'filter' && matchStr
      ? runFilterValidation(E.filterDraft)
      : Promise.resolve(true);
    return saveWithFilterCheck.then(function(valid){
      if(seq !== E.loadSeq) return false;
      if(!valid){
        E.ruleDirty = true; setSavedState(); syncUrlGuard();
        return false;
      }
      var patch = {
        name: E.rule.name,
        method: E.rule.method,
        url: E.matchMode === 'url' ? E.urlDraft : '',
        filter: E.matchMode === 'filter' ? E.filterDraft : '',
        phase: E.rule.phase || 'both',
        runtime: 'python',
        enabled: E.rule.enabled,
        folder: E.rule.folder,
        script: E.rule.script
      };
      return persistCurrentRulePatch(patch).then(function(){
        if(seq !== E.loadSeq) return false;
        E.ruleDirty = false;
        setSavedState();
        syncUrlGuard();
        return true;
      });
    }).catch(function(e){
      if(seq === E.loadSeq){
        E.ruleDirty = true;
        setSavedState();
        qtoast(QI18N.t('common.save_failed', { msg: e.message }));
      }
      return false;
    });
  }

  function openTplWindow(){
    if(window.openScriptTplWindow){ if(window.openScriptTplWindow()) return; }
    qtoast(QI18N.t('sc.desktop_only_tpl'));
  }

  /* ============================================================
     Templates page (/scripttpl)
     ============================================================ */
  var T = { tab:'mine', items:[], sel:null, builtinSel:'b1', dirty:false, draft:'' };
  var BUILTIN = [
    {
      id: 'b1',
      nameKey: 'sc.tpl_b1_name',
      author: '@qing',
      lang: 'python',
      code: [
        'import time',
        'from mitmproxy import http, ctx',
        '',
        '',
        'def request(flow: http.HTTPFlow) -> None:',
        '    flow.request.headers["X-Qing-Client"] = "desktop"',
        '    flow.request.headers["X-Request-Time"] = str(int(time.time() * 1000))',
        '    ctx.log.info(f"injected headers for {flow.request.method} {flow.request.pretty_url}")',
        ''
      ].join('\n')
    },
    {
      id: 'b2',
      nameKey: 'sc.tpl_b2_name',
      author: '@qing',
      lang: 'python',
      code: [
        'import json',
        'from mitmproxy import http, ctx',
        '',
        '',
        'def response(flow: http.HTTPFlow) -> None:',
        '    if flow.response is None:',
        '        return',
        '    ctype = (flow.response.headers.get("content-type") or "").lower()',
        '    if "json" not in ctype:',
        '        return',
        '    try:',
        '        data = json.loads(flow.response.text or "{}")',
        '    except Exception as exc:',
        '        ctx.log.info(f"skip invalid JSON: {exc}")',
        '        return',
        '    if isinstance(data, dict):',
        '        data["_debug"] = {"patched": True, "url": flow.request.pretty_url}',
        '        flow.response.text = json.dumps(data, ensure_ascii=False, indent=2)',
        '        flow.response.headers["Content-Type"] = "application/json; charset=utf-8"',
        '        flow.response.headers.pop("content-length", None)',
        '        ctx.log.info(f"patched JSON response for {flow.request.pretty_url}")',
        ''
      ].join('\n')
    },
    {
      id: 'b3',
      nameKey: 'sc.tpl_b3_name',
      author: '@qing',
      lang: 'python',
      code: [
        'import json',
        'from mitmproxy import http, ctx',
        '',
        '',
        'def request(flow: http.HTTPFlow) -> None:',
        '    if "/mock/ping" in flow.request.path:',
        '        payload = json.dumps({"ok": True, "source": "qing-mock"}).encode("utf-8")',
        '        flow.response = http.Response.make(',
        '            200,',
        '            payload,',
        '            {"Content-Type": "application/json; charset=utf-8"},',
        '        )',
        '        ctx.log.info(f"mocked {flow.request.pretty_url}")',
        '    elif "/block/" in flow.request.path:',
        '        flow.kill()',
        '        ctx.log.info(f"killed {flow.request.pretty_url}")',
        ''
      ].join('\n')
    },
    {
      id: 'b4',
      nameKey: 'sc.tpl_b4_name',
      author: '@qing',
      lang: 'python',
      code: [
        'import hashlib',
        'import time',
        'from mitmproxy import http, ctx',
        '',
        'SECRET = "change-me"',
        '',
        '',
        'def request(flow: http.HTTPFlow) -> None:',
        '    ts = str(int(time.time()))',
        '    flow.request.query["ts"] = ts',
        '    pairs = sorted(',
        '        (k, v) for k, v in flow.request.query.items() if k != "sign"',
        '    )',
        '    canonical = "&".join(f"{k}={v}" for k, v in pairs) + f"&secret={SECRET}"',
        '    sign = hashlib.md5(canonical.encode("utf-8")).hexdigest()',
        '    flow.request.query["sign"] = sign',
        '    ctx.log.info(f"signed query: sign={sign}")',
        ''
      ].join('\n')
    },
    {
      id: 'b5',
      nameKey: 'sc.tpl_b5_name',
      author: '@qing',
      lang: 'python',
      code: [
        'import base64',
        'import hashlib',
        'import hmac',
        'import time',
        'import uuid',
        'from mitmproxy import http, ctx',
        '',
        'SECRET_KEY = b"change-me-secret"',
        '',
        '',
        'def request(flow: http.HTTPFlow) -> None:',
        '    nonce = uuid.uuid4().hex[:16]',
        '    start_ms = int(time.time() * 1000)',
        '    body = flow.request.text or ""',
        '    msg = f"{flow.request.method}\\n{flow.request.path}\\n{nonce}\\n{body}".encode("utf-8")',
        '    digest = hmac.new(SECRET_KEY, msg, hashlib.sha256).digest()',
        '    sig = base64.b64encode(digest).decode("ascii")',
        '    flow.request.headers["X-Qing-Nonce"] = nonce',
        '    flow.request.headers["X-Qing-Signature"] = sig',
        '    flow.metadata["qing_nonce"] = nonce',
        '    flow.metadata["qing_start_ms"] = start_ms',
        '    ctx.log.info(f"hmac signed nonce={nonce}")',
        '',
        '',
        'def response(flow: http.HTTPFlow) -> None:',
        '    if flow.response is None:',
        '        return',
        '    start_ms = flow.metadata.get("qing_start_ms")',
        '    nonce = flow.metadata.get("qing_nonce")',
        '    if nonce:',
        '        flow.response.headers["X-Qing-Req-Nonce"] = str(nonce)',
        '    if start_ms is not None:',
        '        elapsed = int(time.time() * 1000) - int(start_ms)',
        '        flow.response.headers["X-Qing-Elapsed-Ms"] = str(elapsed)',
        ''
      ].join('\n')
    },
    {
      id: 'b6',
      nameKey: 'sc.tpl_b6_name',
      author: '@qing',
      lang: 'python',
      code: [
        'import time',
        'from mitmproxy import http, ctx',
        '',
        '',
        'class RequestCounter:',
        '    def __init__(self, delay_sec: float = 0.2) -> None:',
        '        self.count = 0',
        '        self.delay_sec = delay_sec',
        '',
        '    def request(self, flow: http.HTTPFlow) -> None:',
        '        self.count += 1',
        '        flow.metadata["seq"] = self.count',
        '        flow.request.headers["X-Qing-Seq"] = str(self.count)',
        '        ctx.log.info(f"#{self.count} {flow.request.method} {flow.request.pretty_url}")',
        '',
        '    def response(self, flow: http.HTTPFlow) -> None:',
        '        if self.delay_sec > 0:',
        '            time.sleep(self.delay_sec)',
        '        if flow.response is not None:',
        '            seq = flow.metadata.get("seq", self.count)',
        '            flow.response.headers["X-Qing-Seq"] = str(seq)',
        '',
        '',
        'addons = [RequestCounter(delay_sec=0.2)]',
        ''
      ].join('\n')
    }
  ];

  function builtinName(t){
    return (t && t.nameKey) ? QI18N.t(t.nameKey) : ((t && t.name) || '');
  }

  function mountTpl(){
    document.body.classList.add('scripttplwin');
    document.title = QI18N.t('sc.win_tpl');
    syncTheme();
    var root = document.createElement('div');
    root.id = 'qsRoot';
    root.innerHTML =
      '<div class="qs-tpl">' +
        '<div class="qs-tplleft">' +
          '<div class="qs-tabs">' +
            '<div class="qs-tab on" data-tab="mine">' + qesc(QI18N.t('sc.my_tpl')) + '</div>' +
            '<div class="qs-tab" data-tab="repo">' + qesc(QI18N.t('sc.builtin_tpl')) + '</div>' +
          '</div>' +
          '<div class="qs-tpllist" id="qsTplList"></div>' +
          '<div class="qlist-foot qs-foot qs-tpl-foot"><button class="btn sm" id="qsTplNew">' + qesc(QI18N.t('sc.new_plus')) + '</button>' +
            '<span class="qs-sp"></span><button class="btn sm" id="qsTplRefresh">' + qesc(QI18N.t('dp.refresh')) + '</button></div>' +
        '</div>' +
        '<div class="qs-tplright">' +
          '<div class="qs-status qs-tpl-status">' +
            '<span id="qsTplHint">' + qesc(QI18N.t('sc.local_tpl')) + '</span>' +
            '<span class="qs-tools">' +
              '<button type="button" class="qs-tool-txt" id="qsTplSave" hidden>' + qSvg('ic_action_save', 'qs-ico') + '<span>' + qesc(QI18N.t('sc.tpl_save')) + '</span></button>' +
              '<button type="button" class="qs-tool" id="qsTplRename" data-tip="' + qesc(QI18N.t('sc.tpl_rename')) + '" hidden>' + qSvg('ui_edit', 'qs-ico') + '</button>' +
              '<button type="button" class="qs-tool" id="qsTplDelete" data-tip="' + qesc(QI18N.t('sc.tpl_delete')) + '" hidden>' + qSvg('ic_action_delete', 'qs-ico') + '</button>' +
              '<button type="button" class="qs-tool" id="qsTplCopy" data-tip="' + qesc(QI18N.t('sc.copy_to_mine')) + '">' + qSvg('ic_action_copy', 'qs-ico') + '</button>' +
              '<button type="button" class="qs-tool" id="qsTplInsert" data-tip="' + qesc(QI18N.t('sc.insert_to_ed')) + '">' + qSvg('ic_action_import', 'qs-ico') + '</button>' +
            '</span>' +
          '</div>' +
          '<div class="qs-code qs-tpl-code">' +
            '<div class="qs-gutter" id="qsTplGutter"></div>' +
            '<div class="qs-codewrap">' +
              '<pre id="qsTplCode"></pre>' +
              '<textarea id="qsTplEdit" class="qs-tpl-editor" spellcheck="false" hidden></textarea>' +
            '</div>' +
          '</div>' +
          '<div class="qs-edfoot"><span class="qs-sp"></span><button type="button" class="qs-diag-badge" id="qsTplDiagBadge" hidden></button></div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(root);
    bindTpl();
    loadTpl();
    try{ if(typeof hideBootMask === 'function') hideBootMask(); }catch(e){}
  }

  function loadTpl(){
    return getTpl().then(function(j){
      T.items = j.items || [];
      if(T.items.length && !T.items.some(function(t){ return t.id === T.sel; })){
        T.sel = T.items[0].id;
      }
      T.dirty = false;
      paintTpl();
    }).catch(function(e){
      document.getElementById('qsTplList').innerHTML =
        '<div class="qs-msg-sm">' + qesc(QI18N.t('sc.read_tpl_fail', { msg: e.message })) + '</div>';
    });
  }

  function tplCurrent(){
    if(T.tab === 'mine'){
      return T.items.filter(function(t){ return t.id === T.sel; })[0] || T.items[0] || null;
    }
    return BUILTIN.filter(function(t){ return t.id === T.builtinSel; })[0] || BUILTIN[0];
  }

  function paintTplGutter(code){
    var g = [];
    for(var i = 1; i <= Math.max(String(code || '').split('\n').length, 10); i++) g.push(i);
    var el = document.getElementById('qsTplGutter');
    if(el) el.textContent = g.join('\n');
  }

  function paintTpl(animate){
    var list = document.getElementById('qsTplList');
    if(!list) return;
    var html = '';
    if(T.tab === 'mine'){
      if(!T.items.length){
        html = '<div class="qs-tpl-empty">' + qesc(QI18N.t('sc.tpl_empty')) + '</div>';
      } else {
        T.items.forEach(function(t){
          html += '<div class="qs-tplitem' + (t.id === T.sel ? ' on' : '') + '" data-t="' + qesc(t.id) + '">' +
            '<b>' + qesc(t.name) + '</b><small>' + qesc(t.updated || '') + '</small></div>';
        });
      }
    } else {
      BUILTIN.forEach(function(t){
        html += '<div class="qs-tplitem' + (t.id === T.builtinSel ? ' on' : '') + '" data-b="' + qesc(t.id) + '">' +
          '<b>' + qesc(builtinName(t)) + '</b><small>' + qesc(t.author) + '</small></div>';
      });
    }
    list.innerHTML = html;
    var cur = tplCurrent();
    var isMineEditable = T.tab === 'mine' && !!cur;
    var code = cur ? (cur.code || '') : '';
    var pre = document.getElementById('qsTplCode');
    var tplDiagBadge = document.getElementById('qsTplDiagBadge');
    if(tplDiagBadge){
      tplDiagBadge.onclick = function(){
        if(window.EDX && typeof EDX.nextDiagnostic === 'function') EDX.nextDiagnostic(document.getElementById('qsTplEdit'));
      };
    }
    var ed = document.getElementById('qsTplEdit');
    var gutter = document.getElementById('qsTplGutter');
    var cmWrap = ed && ed._edx && ed._edx.h ? ed._edx.h.wrap : null;
    if(isMineEditable){
      T.draft = code;
      if(pre) pre.style.display = 'none';
      if(ed){
        if(window.EDX && typeof EDX.attach === 'function'){
          if(!ed.dataset.edx){
            ed.hidden = false;
            ed.value = code;
            EDX.attach(ed, {
              gutter: true,
              wrap: false,
              type: function(){ return 'python'; },
              getPhase: function(){ return ''; },
              checkUrl: API.check,
              onDiagnostics: function(stats){ updateDiagBadge(document.getElementById('qsTplDiagBadge'), stats); }
            });
            cmWrap = ed._edx && ed._edx.h ? ed._edx.h.wrap : null;
            if(cmWrap){
              cmWrap.style.position = 'absolute';
              cmWrap.style.inset = '0';
              cmWrap.style.height = '100%';
            }
          }
          if(cmWrap) cmWrap.style.display = '';
          if(gutter) gutter.style.display = 'none';
          ed.hidden = true;
          T.syncing = true;
          try{ EDX.setValue(ed, code); } finally { T.syncing = false; }
        } else {
          if(gutter) gutter.style.display = '';
          ed.hidden = false;
          ed.value = code;
        }
      }
    } else {
      if(cmWrap) cmWrap.style.display = 'none';
      if(gutter) gutter.style.display = '';
      if(ed) ed.hidden = true;
      var tplBadge = document.getElementById('qsTplDiagBadge');
      if(tplBadge) tplBadge.hidden = true;
      if(pre){ pre.style.display = ''; pre.innerHTML = highlight(code, 'python'); }
    }
    if(!(isMineEditable && cmWrap && cmWrap.style.display !== 'none')) paintTplGutter(code);
    var hint = document.getElementById('qsTplHint');
    if(hint){
      if(isMineEditable && T.dirty){
        hint.innerHTML = '<span class="qs-tpl-dirty"></span>' + qesc(QI18N.t('sc.tpl_unsaved'));
      } else {
        hint.textContent = T.tab === 'mine' ? QI18N.t('sc.local_tpl') : QI18N.t('sc.builtin_tpl_ro');
      }
    }
    var saveBtn = document.getElementById('qsTplSave');
    var renBtn = document.getElementById('qsTplRename');
    var delBtn = document.getElementById('qsTplDelete');
    if(saveBtn) saveBtn.hidden = !isMineEditable;
    if(renBtn) renBtn.hidden = !isMineEditable;
    if(delBtn) delBtn.hidden = !isMineEditable;
    Array.prototype.forEach.call(document.querySelectorAll('.qs-tab'), function(el){
      el.classList.toggle('on', el.getAttribute('data-tab') === T.tab);
    });
    if(typeof syncTabIndicator === 'function'){
      syncTabIndicator(document.querySelector('#qsRoot .qs-tabs'), { variant: 'bar', activeSel: '.qs-tab.on', keyAttr: 'data-tab', barH: 2, animate: !!animate });
    }
  }

  function saveCurrentTpl(){
    if(T.tab !== 'mine') return Promise.resolve();
    var cur = tplCurrent();
    if(!cur) return Promise.resolve();
    var tplDiagBadge = document.getElementById('qsTplDiagBadge');
    if(tplDiagBadge){
      tplDiagBadge.onclick = function(){
        if(window.EDX && typeof EDX.nextDiagnostic === 'function') EDX.nextDiagnostic(document.getElementById('qsTplEdit'));
      };
    }
    var ed = document.getElementById('qsTplEdit');
    if(ed && window.EDX && typeof EDX.flush === 'function') EDX.flush(ed);
    cur.code = ed ? ((window.EDX && typeof EDX.getValue === 'function') ? String(EDX.getValue(ed) || '') : ed.value) : T.draft;
    cur.updated = nowStamp();
    return saveTpl(T.items).then(function(){
      T.dirty = false;
      paintTpl();
      qtoast(QI18N.t('sc.tpl_saved'));
    }).catch(function(e){ qtoast(QI18N.t('common.save_failed', { msg: e.message })); });
  }

  function bindTpl(){
    document.querySelectorAll('.qs-tab').forEach(function(el){
      el.onclick = function(){ T.tab = el.getAttribute('data-tab'); T.dirty = false; paintTpl(true); };
    });
    document.getElementById('qsTplList').onclick = function(e){
      var it = e.target.closest('[data-t]');
      if(it){ T.sel = it.getAttribute('data-t'); T.dirty = false; paintTpl(); return; }
      var bi = e.target.closest('[data-b]');
      if(bi){ T.builtinSel = bi.getAttribute('data-b'); T.dirty = false; paintTpl(); }
    };
    var tplDiagBadge = document.getElementById('qsTplDiagBadge');
    if(tplDiagBadge){
      tplDiagBadge.onclick = function(){
        if(window.EDX && typeof EDX.nextDiagnostic === 'function') EDX.nextDiagnostic(document.getElementById('qsTplEdit'));
      };
    }
    var ed = document.getElementById('qsTplEdit');
    if(ed){
      ed.addEventListener('input', function(){
        if(T.syncing) return;
        T.draft = ed.value;
        T.dirty = true;
        if(!(ed._edx && ed._edx.h)) paintTplGutter(ed.value);
        var hint = document.getElementById('qsTplHint');
        if(hint) hint.innerHTML = '<span class="qs-tpl-dirty"></span>' + qesc(QI18N.t('sc.tpl_unsaved'));
      });
      ed.addEventListener('scroll', function(){
        var g = document.getElementById('qsTplGutter');
        if(g) g.scrollTop = ed.scrollTop;
      });
      ed.addEventListener('keydown', function(e){
        if((e.ctrlKey || e.metaKey) && String(e.key || '').toLowerCase() === 's'){
          e.preventDefault();
          saveCurrentTpl();
          return;
        }
        if(e.key === 'Tab'){
          e.preventDefault();
          var p = ed.selectionStart;
          ed.value = ed.value.slice(0, p) + '    ' + ed.value.slice(ed.selectionEnd);
          ed.selectionStart = ed.selectionEnd = p + 4;
          T.draft = ed.value;
          T.dirty = true;
          paintTplGutter(ed.value);
        }
      });
    }
    document.getElementById('qsTplSave').onclick = saveCurrentTpl;
    document.getElementById('qsTplRename').onclick = function(){
      var cur = tplCurrent();
      if(!cur || T.tab !== 'mine') return;
      ask(QI18N.t('sc.tpl_rename'), QI18N.t('sc.name_req'), cur.name, function(name){
        if(!name) return;
        cur.name = name;
        cur.updated = nowStamp();
        saveTpl(T.items).then(function(){ paintTpl(); qtoast(QI18N.t('sc.tpl_renamed')); })
          .catch(function(e){ qtoast(QI18N.t('common.save_failed', { msg: e.message })); });
      });
    };
    document.getElementById('qsTplDelete').onclick = function(){
      var cur = tplCurrent();
      if(!cur || T.tab !== 'mine') return;
      askConfirm(QI18N.t('sc.tpl_del_confirm', { name: cur.name }), function(){
        T.items = T.items.filter(function(t){ return t.id !== cur.id; });
        T.sel = T.items[0] ? T.items[0].id : null;
        T.dirty = false;
        saveTpl(T.items).then(function(){ paintTpl(); qtoast(QI18N.t('sc.tpl_deleted')); })
          .catch(function(e){ qtoast(QI18N.t('sc.del_fail', { msg: e.message })); });
      });
    };
    document.getElementById('qsTplRefresh').onclick = function(){ loadTpl(); };
    document.getElementById('qsTplNew').onclick = function(){
      ask(QI18N.t('sc.new_tpl'), QI18N.t('sc.name_req'), QI18N.t('rl.unnamed'), function(name){
        if(!name) return;
        var cur = tplCurrent();
        T.items.unshift({
          id: 't' + Date.now().toString(36),
          name: name,
          code: cur ? (cur.code || '') : defaultCode(),
          updated: nowStamp()
        });
        T.tab = 'mine';
        T.sel = T.items[0].id;
        T.dirty = false;
        saveTpl(T.items).then(function(){ paintTpl(); qtoast(QI18N.t('sc.tpl_created')); })
          .catch(function(e){ qtoast(QI18N.t('common.save_failed', { msg: e.message })); });
      });
    };
    document.getElementById('qsTplCopy').onclick = function(){
      var cur = tplCurrent();
      if(!cur) return;
      var srcName = (T.tab === 'repo') ? builtinName(cur) : cur.name;
      T.items.unshift({
        id: 't' + Date.now().toString(36),
        name: srcName + QI18N.t('sc.copy_suffix_dash'),
        code: (T.tab === 'mine' && T.dirty) ? T.draft : (cur.code || ''),
        updated: nowStamp()
      });
      T.tab = 'mine';
      T.sel = T.items[0].id;
      T.dirty = false;
      saveTpl(T.items).then(function(){ paintTpl(); qtoast(QI18N.t('sc.copied_to_mine')); })
        .catch(function(e){ qtoast(QI18N.t('common.save_failed', { msg: e.message })); });
    };
    document.getElementById('qsTplInsert').onclick = function(){
      var cur = tplCurrent();
      if(!cur) return;
      var codeToInsert = (T.tab === 'mine' && T.dirty) ? T.draft : (cur.code || '');
      try{ localStorage.setItem(TPL_KEY, codeToInsert); }catch(e){}
      if(window.opener){ try{ window.opener.focus(); }catch(e){} }
      qtoast(QI18N.t('sc.inserted_to_ed'));
    };
  }

  /* ============================================================
     主窗口顶栏「脚本」图标右键菜单
     ============================================================ */
  function mountTopMenu(){
    var tb = document.getElementById('tbScript');
    if(!tb || IS_LIST || IS_EDIT || IS_TPL) return;
    var m = document.createElement('div');
    m.className = 'qsmenu rwctx';
    m.id = 'qsTopMenu';
    document.body.appendChild(m);
    tb.oncontextmenu = function(e){
      e.preventDefault();
      if(window.QRFOLDER && QRFOLDER.cascade) QRFOLDER.cascade.close(0);
      var cfgData = {};
      var allRules = [];
      function getFolderOf(r){
        var fs = window.QRFOLDER ? QRFOLDER.ensureAncestors(cfgData.scriptFolders || []) : (cfgData.scriptFolders || []);
        var fp = (r && r.folder && window.QRFOLDER) ? QRFOLDER.norm(r.folder) : ((r && r.folder) || '');
        return (fp && fs.indexOf(fp) >= 0) ? fp : '';
      }

      var curTree = [];
      function paint(reposition){
        var enabled = !!cfgData.scriptEnabled;
        var locked = !enabled;
        var lockedWhy = locked ? ' data-why="' + esc(QI18N.t('rule.master_disabled', { label: QI18N.t('rule.label.script') })) + '"' : '';
        var sc = function(k, fb){ return (window.QSC && typeof QSC.getText === 'function') ? QSC.getText('rule.script.' + k) : fb; };
        var h = thMenuHTML([{ act:'toggle', label: enabled ? QI18N.t('rl.disable') : QI18N.t('rl.enable'), sc: sc('toggle', 'Shift+Ctrl+Alt+P') }]);
        h += '<div class="sep"></div>';
        var sRules = allRules.filter(function(r){ return r && r.kind === 'script'; });
        var fs = window.QRFOLDER ? QRFOLDER.ensureAncestors(cfgData.scriptFolders || []) : (cfgData.scriptFolders || []);
        if(window.QRFOLDER && (fs.length || sRules.length)){
          curTree = QRFOLDER.buildRuleTreeMenu(fs, sRules, {
            getFolder: getFolderOf,
            getId: function(r){ return r.id; },
            getName: function(r, idx){ return r.name || QI18N.t('rl.rule_word') + (idx + 1); },
            isEnabled: function(r){ return r && r.enabled !== false; }
          });
          var n = 0;
          curTree.forEach(function(nd){
            n++;
            if(nd.kind === 'folder'){
              h += '<div class="mi' + (locked ? ' dis' : '') + '" data-qsfolder="' + qesc(nd.path) + '"' + lockedWhy + '><span>' + esc(QI18N.t('rl.rule_word')) + n + ': ' + qesc(nd.name) + '</span><span class="chev">' + (locked ? '' : '›') + '</span></div>';
            } else {
              h += '<div class="mi' + (locked ? ' dis' : '') + '" data-qsrule="' + qesc(nd.id) + '"' + lockedWhy + '><span class="ctxchk">' + (nd.enabled ? '✓' : '') + '</span><span>' + esc(QI18N.t('rl.rule_word')) + n + ': ' + qesc(nd.name) + '</span></div>';
            }
          });
        } else {
          h += '<div class="mi dis"><span>' + esc(QI18N.t('rl.no_rules_paren')) + '</span></div>';
        }
        h += '<div class="sep"></div>' + thMenuHTML([
          { act:'env', label:QI18N.t('sc.script_env') },
          { sep:1 },
          { act:'add', label:QI18N.t('rl.add_rule'), sc: sc('add', 'Alt+Shift+P') },
          { act:'manage', label:QI18N.t('rl.manage_rules'), sc: sc('manage', 'Alt+P') },
          { sep:1 },
          { act:'unpin', label:QI18N.t('sc.unpin_bar') }
        ]);
        m.innerHTML = h;
        m.classList.add('on');
        if(reposition) placeMenu(m, e.clientX, e.clientY);
        try{ LAYER.sync(); }catch(err){}
      }

      function toggleSingle(id, rowEl){
        var ck = rowEl ? rowEl.querySelector('.ctxchk') : null;
        var prevText = ck ? ck.textContent : '';
        return getInter().then(function(j){
          var freshScripts = (j && Array.isArray(j.rules) ? j.rules : []).filter(function(x){
            return x && x.kind === 'script';
          });
          var r = freshScripts.find(function(x){ return x.id === id; });
          if(!r) throw new Error(QI18N.t('sc.rule_deleted'));
          r.enabled = !(r.enabled !== false);
          if(ck) ck.textContent = r.enabled ? '✓' : '';
          return putInter({ rulesKind: 'script', rules: freshScripts }).then(function(res){
            if(res && Array.isArray(res.rules)) allRules = res.rules;
            else allRules = freshScripts;
            if(typeof signalCrossWindowSync === 'function') signalCrossWindowSync();
            qtoast(QI18N.t(r.enabled ? 'rl.rule_enabled_name' : 'rl.rule_disabled_name', { name: r.name || QI18N.t('rl.unnamed') }));
            return r.enabled;
          });
        }).catch(function(err){
          if(ck) ck.textContent = prevText;
          qtoast(QI18N.t('common.save_failed', { msg: err.message }));
          return null;
        });
      }

      function openFolderCascade(el, fp){
        if(!m.classList.contains('on')) return;
        var nd = curTree.find(function(x){ return x.kind === 'folder' && x.path === fp; });
        QRFOLDER.cascade.open(el, nd ? nd.children : [], 0, {
          menuClass: 'qsmenu',
          locked: !cfgData.scriptEnabled,
          lockedWhy: QI18N.t('rule.master_disabled', { label: QI18N.t('rule.label.script') }),
          onToggleRule: function(ruleNd){
            return toggleSingle(ruleNd.id, null);
          }
        });
      }
      window.__qsFolderSubOpen = openFolderCascade;

      getInter().then(function(j){
        cfgData = (j && j.config) || {};
        allRules = (j && Array.isArray(j.rules)) ? j.rules : [];
        paint(true);
      }).catch(function(){ paint(true); });

      m.onclick = function(ev){
        var el = ev.target && ev.target.closest ? ev.target.closest('.mi') : null;
        if(!el) return;
        if(el.classList.contains('dis')){
          if(el.dataset.why) toast(el.dataset.why);
          return;
        }
        var a = el.getAttribute('data-a');
        if(a === 'unpin'){
          if(window.QRFOLDER && QRFOLDER.cascade) QRFOLDER.cascade.close(0);
          m.classList.remove('on');
          if(typeof window.qbSetVisible === 'function' && window.qbSetVisible('tbScript', false)){
            qtoast(QI18N.t('qb.hide_icon'));
          } else {
            qtoast(QI18N.t('sc.no_unpin_yet'));
          }
          return;
        }
        if(a === 'toggle'){
          toggleMasterFromTop().then(function(on){
            if(typeof on === 'boolean'){
              cfgData.scriptEnabled = on;
              if(!on && window.QRFOLDER && QRFOLDER.cascade) QRFOLDER.cascade.close(0);
              if(m.classList.contains('on')) paint(false);
            }
          });
          return;
        }
        if(a === 'manage'){ if(window.QRFOLDER && QRFOLDER.cascade) QRFOLDER.cascade.close(0); m.classList.remove('on'); openScriptList(); return; }
        if(a === 'add'){
          if(window.QRFOLDER && QRFOLDER.cascade) QRFOLDER.cascade.close(0);
          m.classList.remove('on');
          try{ localStorage.setItem('qing.script.add', String(Date.now())); }catch(err){}
          openScriptList();
          return;
        }
        if(a === 'env'){ if(window.QRFOLDER && QRFOLDER.cascade) QRFOLDER.cascade.close(0); m.classList.remove('on'); openScriptEnvDialog(); return; }
        var fp = el.getAttribute('data-qsfolder');
        if(fp){
          if(window.SUBHOVER && SUBHOVER.press) SUBHOVER.press(el);
          else openFolderCascade(el, fp);
          return;
        }
        var rid = el.getAttribute('data-qsrule');
        if(rid) toggleSingle(rid, el);
      };
    };
  }

  function toggleMasterFromTop(){
    return getInter().then(function(j){
      var on = !(j.config && j.config.scriptEnabled);
      return putInter({ config: { scriptEnabled: on } }).then(function(){
        // 顶栏图标的「已启用/已禁用」由 bindMirrorScriptEntries 绘制，
        // 从右键菜单改状态必须自己补一笔，否则图标颜色与真实状态不一致。
        var tb = document.getElementById('tbScript');
        if(tb){
          tb.classList.toggle('on', on);
          tb.dataset.tip = QI18N.t('fl.itc_script') + ' ' + (on ? QI18N.t('mr.enabled') : QI18N.t('mr.disabled_state'));
        }
        qtoast(on ? QI18N.t('sc.script_on') : QI18N.t('sc.script_off'));
        if(typeof refreshQuickIcons === 'function') refreshQuickIcons();
        return on;
      });
    }).catch(function(e){ qtoast(QI18N.t('fa.switch_failed_msg', { msg: e.message })); });
  }

  function openScriptList(){
    try{
      if(window.openScriptWindow && window.openScriptWindow()) return;
    }catch(e){}
    qtoast(QI18N.t('sc.desktop_only_list'));
  }

  function openScriptEnvDialog(){
    getEnv().then(function(info){
      var timeoutVal = (info && Number(info.timeoutSec) > 0) ? Math.round(Number(info.timeoutSec)) : 8;
      var pyVer = String(info.pythonVersion || '').trim();
      var pyLabel = /^python\b/i.test(pyVer) ? pyVer : ('Python' + (pyVer ? ' ' + pyVer : ''));
      var mask = document.createElement('div');
      mask.id = 'qsMask';
      mask.className = 'on qs-env-mask';
      mask.innerHTML = '<div class="box qs-env-box">' +
        '<h3>' + qesc(QI18N.t('sc.env_title')) + '</h3>' +
        '<div class="bd">' +
          '<div class="u-fg">' +
            (info.pythonError
              ? '<span class="u-red">✗ Python: ' + qesc(info.pythonError) + '</span>'
              : '<span class="u-green">✓ ' + qesc(pyLabel) + '</span>') +
          '</div>' +
          (info.pythonPath
            ? '<div class="qs-env-path">' + qesc(QI18N.t('sc.env_resolved_path', { path: info.pythonPath })) + '</div>'
            : '') +
          '<div class="qs-env-note">' + qesc(QI18N.t('sc.env_note_py')) + '</div>' +
          '<label class="qs-env-lbl">' + qesc(QI18N.t('sc.env_py')) + '</label>' +
          '<div class="qs-env-row">' +
            '<input id="qsEnvPy" value="' + qesc(info.python || '') + '" placeholder="' + qesc(QI18N.t('sc.env_ph')) + '">' +
            '<button class="btn sm" id="qsEnvPickPy" type="button">' + qesc(QI18N.t('sc.env_browse')) + '</button>' +
          '</div>' +
          '<label class="qs-env-lbl">' + qesc(QI18N.t('sc.env_timeout')) + '</label>' +
          '<div class="qs-env-row">' +
            '<input id="qsEnvTimeout" class="qs-env-timeout" type="number" min="1" max="60" step="1" value="' + qesc(String(timeoutVal)) + '">' +
            '<span class="qs-env-hint">' + qesc(QI18N.t('sc.env_timeout_hint')) + '</span>' +
          '</div>' +
        '</div>' +
        '<div class="ft">' +
          '<button class="btn" id="qsEnvCancel" type="button">' + qesc(QI18N.t('common.cancel')) + '</button>' +
          '<button class="btn primary" id="qsEnvOk" type="button">' + qesc(QI18N.t('da.done')) + '</button>' +
        '</div></div>';
      document.body.appendChild(mask);
      var closeMask = function(){ if(window.QMOTION) QMOTION.leaveAndRemove(mask, 'dlg'); else mask.remove(); };
      mask.querySelector('#qsEnvCancel').onclick = closeMask;
      mask.onclick = function(e){ if(e.target === mask) closeMask(); };
      var pickBtn = mask.querySelector('#qsEnvPickPy');
      if(pickBtn){
        pickBtn.onclick = function(){
          pickLocalFile(QI18N.t('sc.env_pick_py_title'), []).then(function(res){
            if(res && !res.canceled && res.path){
              mask.querySelector('#qsEnvPy').value = res.path;
            }
          }).catch(function(e){
            if(isPickfileUnsupported(e)){
              pickBtn.remove();
              qtoast(QI18N.t('sc.pickfile_unsupported'));
              return;
            }
            qtoast(QI18N.t('common.save_failed', { msg: e.message }));
          });
        };
      }
      mask.querySelector('#qsEnvOk').onclick = function(){
        var rawTo = String(mask.querySelector('#qsEnvTimeout').value || '').trim();
        var toNum = rawTo === '' ? 8 : Number(rawTo);
        if(!isFinite(toNum) || Math.floor(toNum) !== toNum || toNum < 1 || toNum > 60){
          qtoast(QI18N.t('sc.env_timeout_bad'));
          return;
        }
        saveEnv(mask.querySelector('#qsEnvPy').value.trim(), toNum)
          .then(function(){ closeMask(); qtoast(QI18N.t('sc.env_saved')); })
          .catch(function(e){ qtoast(QI18N.t('common.save_failed', { msg: e.message })); });
      };
    }).catch(function(e){ qtoast(QI18N.t('sc.env_read_fail', { msg: e.message })); });
  }

  /* ============================================================
     启动
     ============================================================ */
  var mountedList = false, mountedEdit = false, mountedTpl = false;
  // 自验/排障入口：断言脚本要用「重新载入」「读状态」这两个动作，
  // 窗口内部函数不暴露的话断言只能靠猜 DOM 时序（历史上已经踩过这类假红）。
  window.qingScript = {
    list: { reload: function(){ return reloadList(); }, state: function(){ return L; } },
    editor: { reload: function(){ return loadEditor(); }, state: function(){ return E; } },
    theme: syncTheme,
    refreshLocale: function(){
      if(IS_LIST && mountedList){
        document.title = QI18N.t('sc.win_list');
        var qIn = document.getElementById('qsSearchInput');
        if(qIn) qIn.placeholder = QI18N.t('common.search');
        renderList();
      }else if(IS_EDIT && mountedEdit){
        document.title = QI18N.t('sc.win_editor');
        var nm = document.getElementById('qsName');
        if(nm) nm.placeholder = QI18N.t('rl.unnamed');
        var cp = document.getElementById('qsCopyBtn'); if(cp) QI18N.setTip(cp, 'sc.copy_code');
        var sa = document.getElementById('qsSaveAsBtn'); if(sa) QI18N.setTip(sa, 'sc.save_as_script');
        var tp = document.getElementById('qsTplBtn'); if(tp) QI18N.setTip(tp, 'sc.tpl_btn_tip');
        var drb = document.getElementById('qsDryRunBtn');
        if(drb){ QI18N.setTip(drb, 'sc.dryrun_btn'); var drsp = drb.querySelector('span'); if(drsp) drsp.textContent = QI18N.t('sc.dryrun_btn'); }
        var stb = document.getElementById('qsSaveTplBtn');
        if(stb){ QI18N.setTip(stb, 'sc.save_as_tpl'); var stsp = stb.querySelector('span'); if(stsp) stsp.textContent = QI18N.t('sc.save_as_tpl'); }
        var cb = document.getElementById('qsConsoleBtn');
        if(cb) cb.setAttribute('data-tip', E.console ? QI18N.t('sc.hide_console') : QI18N.t('sc.show_console'));
        var ch = document.querySelector('.qs-console h4'); if(ch) ch.textContent = QI18N.t('sc.console_title');
        paintSseDot();
        paintDryRunResult();
        paintConsoleLogs();
        setSavedState();
        syncUrlGuard();
        var ta = document.getElementById('qsCode'); if(ta) updatePos(ta);
      }else if(IS_TPL && mountedTpl){
        document.title = QI18N.t('sc.win_tpl');
        paintTpl();
      }
    }
  };
  window.openScriptEnvDialog = openScriptEnvDialog;
  window.initScriptWindow = function(){ if(mountedList) return; mountedList = true; try{ mountList(); }catch(e){ console.error(e); } };
  window.initScriptEditWindow = function(){ if(mountedEdit) return; mountedEdit = true; try{ mountEditor(); }catch(e){ console.error(e); } };
  window.initScriptTplWindow = function(){ if(mountedTpl) return; mountedTpl = true; try{ mountTpl(); }catch(e){ console.error(e); } };

  if(IS_LIST) window.initScriptWindow();
  else if(IS_EDIT) window.initScriptEditWindow();
  else if(IS_TPL) window.initScriptTplWindow();
  else {
    // 主窗口：顶栏菜单（快捷键已统一收编至 QSC，避免 Ctrl+Shift+P 与命令面板冲突）
    if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountTopMenu);
    else mountTopMenu();
  }
})();
