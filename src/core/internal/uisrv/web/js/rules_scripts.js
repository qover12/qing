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
    inter: CORE + '/api/interceptors',
    file:  CORE + '/api/script/file',
    env:   CORE + '/api/script/env',
    tpl:   CORE + '/api/script/tpl'
  };
  var TPL_KEY = 'qing.script.tpl.insert';
  var EDIT_KEY = 'qing.script.edit';
  var BUMP_KEY = 'qing.script.bump';

  function qesc(s){
    return String(s == null ? '' : s).replace(/[&<>"]/g, function(c){
      return { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;' }[c];
    });
  }
  function qid(){ return 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
  function qtoast(msg){ try{ if(typeof toast === 'function') return toast(msg); }catch(e){} }
  function bump(){ try{ localStorage.setItem(BUMP_KEY, String(Date.now())); }catch(e){} }

  function reqJSON(url, opt){
    return fetch(url, opt).then(function(r){
      if(!r.ok){ return r.text().then(function(t){ throw new Error(t || ('HTTP ' + r.status)); }); }
      return r.json();
    });
  }
  function getInter(){ return reqJSON(API.inter); }
  function putInter(patch){
    return reqJSON(API.inter, { method:'PUT', headers:{'Content-Type':'application/json'}, body: JSON.stringify(patch) });
  }
  function getFile(name){ return reqJSON(API.file + '?name=' + encodeURIComponent(name)); }
  function saveFile(name, content){
    return reqJSON(API.file, { method:'PUT', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ name: name, content: content }) });
  }
  function getEnv(){ return reqJSON(API.env); }
  function saveEnv(py, nd){
    return reqJSON(API.env, { method:'PUT', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ python: py, node: nd }) });
  }
  function getTpl(){ return reqJSON(API.tpl); }
  function saveTpl(items){
    return reqJSON(API.tpl, { method:'PUT', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ items: items }) });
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
    menuBg: false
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
    return getInter().then(function(j){
      L.cfg = j.config || {};
      if(!Array.isArray(L.cfg.scriptFolders)) L.cfg.scriptFolders = [];
      L.rules = j.rules || [];
      L.loaded = true;
      renderList();
    }).catch(function(e){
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
      var cond = r.url || r.filter || '';
      var condHtml = cond ? qesc(cond) : '<span class="u-fg3">' + esc(QI18N.t('sc.no_match_cfg')) + '</span>';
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

  function persistRules(msg){
    return putInter({ rules: L.rules }).then(function(j){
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
    L.rules.unshift(r);
    L.sel = new Set([id]); L.selF.clear(); L.focus = id;
    var code = defaultCode('python');
    // 先落盘脚本文件，再存规则，最后打开编辑器 —— 顺序反了的话编辑器会读到空文件。
    saveFile(base + '.py', code)
      .then(function(){ return putInter({ rules: L.rules }); })
      .then(function(j){
        if(j && j.rules) L.rules = j.rules;
        renderList(); bump(); openEditor(id);
      })
      .catch(function(e){
        // 失败就把本地草稿撤掉，避免列表里留一条「假装存在」的规则
        L.rules = L.rules.filter(function(x){ return x.id !== id; });
        renderList(); reloadList();
        qtoast(QI18N.t('sc.new_fail', { msg: e.message }));
      });
  }

  function defaultCode(lang){
    if(lang === 'node'){
      return [
        '// Node 脚本：从 stdin 读一行 JSON，向 stdout 打一行 JSON 表示要改什么', // i18n-ignore: sample script code
        "const readline = require('readline');",
        'const rl = readline.createInterface({ input: process.stdin });',
        "rl.on('line', (line) => {",
        '  const job = JSON.parse(line);',
        '  const req = job.request || {};',
        "  req.headers = Object.assign({}, req.headers, { 'x-qing-script': '1' });",
        '  process.stdout.write(JSON.stringify({ request: req }));',
        '});',
        ''
      ].join('\n');
    }
    return [
      '# 从 stdin 读一行 JSON，向 stdout 打一行 JSON 表示要改什么（不打印 = 不改）', // i18n-ignore: sample script code
      'import json, sys',
      '',
      'def main():',
      '    job = json.loads(sys.stdin.readline())',
      '    req = job.get("request") or {}',
      '    # 例：加一个请求头', // i18n-ignore: sample script code
      '    req.setdefault("headers", {})["x-qing-script"] = "1"',
      '    json.dump({"request": req}, sys.stdout)',
      '',
      'main()',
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
        L.cfg.scriptFolders = nextFs;
        putInter({ config: { scriptFolders: nextFs }, rules: L.rules }).then(function(j){
          if(j && j.config) L.cfg = j.config;
          if(j && j.rules) L.rules = j.rules;
          renderList(); bump(); qtoast(QI18N.t('rl.folder_deleted', { name: f0 }));
        }).catch(function(e){ qtoast(QI18N.t('sc.del_fail', { msg: e.message })); });
      });
      return;
    }
    if(selFolders.length){
      var parts = [];
      parts.push(QI18N.t('rl.n_folders', { n: selFolders.length }));
      if(selIds.length) parts.push(QI18N.t('sc.n_scripts', { n: selIds.length }));
      askConfirm(QI18N.t('rl.del_selected_confirm', { items: parts.join(QI18N.t('rl.and_join')) }), function(){
        var otherRules = L.rules.filter(function(r){ return r && r.kind !== 'script'; });
        var openS = openSetFromL();
        var res = window.QRFOLDER
          ? QRFOLDER.deleteSelection(folders(), scriptRules(), selFolders, selIds, { getFolder: folderOf, openSet: openS, selSet: L.selF })
          : { folders: folders(), rules: scriptRules() };
        L.cfg.scriptFolders = res.folders;
        L.rules = otherRules.concat(res.rules);
        selFolders.forEach(function(f){ L.selF.delete(f); Object.keys(L.open).forEach(function(k){ if(window.QRFOLDER && QRFOLDER.isSameOrDescendant(k, f)) delete L.open[k]; }); });
        selIds.forEach(function(id){ L.sel.delete(id); });
        putInter({ config: { scriptFolders: res.folders }, rules: L.rules }).then(function(j){
          if(j && j.config) L.cfg = j.config;
          if(j && j.rules) L.rules = j.rules;
          renderList(); bump(); qtoast(QI18N.t('rl.deleted_items', { items: parts.join(QI18N.t('rl.and_join')) }));
        }).catch(function(e){ qtoast(QI18N.t('sc.del_fail', { msg: e.message })); });
      });
      return;
    }
    var msg = selIds.length === 1
      ? (QI18N.t('sc.del_one_script', { name: ((findRule(selIds[0]) || {}).name) || QI18N.t('rl.unnamed') }))
      : (QI18N.t('sc.del_n_scripts', { n: selIds.length }));
    askConfirm(msg, function(){
      var idSet = new Set(selIds);
      L.rules = L.rules.filter(function(r){ return !idSet.has(r.id); });
      selIds.forEach(function(id){ L.sel.delete(id); });
      persistRules(QI18N.t('rl.deleted_n_rules', { n: selIds.length }));
    });
  }

  function duplicateRule(id){
    var r = findRule(id);
    if(!r) return;
    var c = JSON.parse(JSON.stringify(r));
    c.id = qid();
    c.name = (r.name || QI18N.t('rl.unnamed')) + QI18N.t('rl.copy_suffix');
    c.script = 'scripts/' + c.id + (r.runtime === 'node' ? '.js' : '.py');
    var idx = L.rules.indexOf(r);
    L.rules.splice(idx + 1, 0, c);
    persistRules(QI18N.t('rl.duplicated'));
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
    putInter({ config: { scriptFolders: res.folders }, rules: L.rules }).then(function(j2){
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
        putInter({ config: { scriptFolders: res.folders }, rules: L.rules }).then(function(j){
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
    try{ localStorage.setItem(EDIT_KEY, id); }catch(e){}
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
    var data = { version: 2, folders: res.folders, scripts: res.rules };
    var nm = (ctx.kind === 'folder' && ctx.folders.length === 1)
      ? (String(ctx.folders[0]).replace(/[\\/:*?"<>|]/g, '_') + '.config')
      : 'qing-scripts.config';
    return qingDownload(nm, new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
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
          arr.forEach(function(r){
            var c = JSON.parse(JSON.stringify(r));
            c.kind = 'script';
            if(!c.id || findRule(c.id)) c.id = qid();
            if(!c.script) c.script = 'scripts/' + c.id + '.py';
            var fo = String(c.folder || '');
            c.folder = plan ? plan.mapFolder(fo) : fo;
            if(c.folder){
              if(window.QRFOLDER) fs = QRFOLDER.ensureAncestors(fs.concat([c.folder]));
              else if(fs.indexOf(c.folder) < 0) fs.push(c.folder);
              L.open[c.folder] = true;
            }
            L.rules.push(c);
          });
          if(window.QRFOLDER) fs = QRFOLDER.ensureAncestors(fs);
          putInter({ config: { scriptFolders: fs }, rules: L.rules }).then(function(res){
            if(res && res.config) L.cfg = res.config;
            if(res && res.rules) L.rules = res.rules;
            renderList(); bump(); qtoast(QI18N.t('mr.imported_n', { n: arr.length }));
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
     编辑器页
     ============================================================ */
  var E = { rule:null, cfg:null, file:'', code:'', dirty:false, timer:0, console:true, lang:'python' };

  function pickEditedRule(){
    // ?id= 优先：web 回退（window.open）与自验都靠它深链；原生子窗口用 localStorage 传。
    var q = '';
    try{ q = new URLSearchParams(location.search).get('id') || ''; }catch(e){}
    if(q) return q;
    var id = '';
    try{ id = localStorage.getItem(EDIT_KEY) || ''; }catch(e){}
    return id;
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
    window.addEventListener('focus', function(){
      // 模板窗「插入到编辑器」走 localStorage 中转
      var ins = '';
      try{ ins = localStorage.getItem(TPL_KEY) || ''; }catch(e){}
      if(ins){
        try{ localStorage.removeItem(TPL_KEY); }catch(e){}
        var ta = document.querySelector('#qsEd textarea');
        if(ta){ ta.value = ins; onCodeInput(ta); qtoast(QI18N.t('sc.tpl_inserted')); }
      }
    });
    try{ if(typeof hideBootMask === 'function') hideBootMask(); }catch(e){}
  }

  function loadEditor(){
    var id = pickEditedRule();
    getInter().then(function(j){
      E.cfg = j.config || {};
      E.rule = (j.rules || []).filter(function(r){ return r.id === id && r.kind === 'script'; })[0] || null;
      if(!E.rule){
        document.getElementById('qsEd').innerHTML =
          '<div class="qs-msg">' + qesc(QI18N.t('sc.no_edit_target')) + '</div>';
        return;
      }
      E.file = managedName(E.rule.script);
      E.lang = (E.rule.runtime === 'node') ? 'node' : 'python';
      if(!E.file){
        E.code = '';
        renderEditor(QI18N.t('sc.external_ro', { path: E.rule.script }));
        return;
      }
      getFile(E.file).then(function(f){
        E.code = f.content || '';
        if(!f.exists && !E.code){
          E.code = defaultCode(E.lang);
          // 规则指向的脚本还没落盘（例如手工写进 interceptors.json 的规则）：
          // 打开编辑器时补一份模板，否则命中时会报「找不到脚本文件」。
          saveFile(E.file, E.code).catch(function(){});
        }
        renderEditor('');
      }).catch(function(e){
        E.code = '';
        renderEditor(QI18N.t('sc.read_file_fail', { msg: e.message }));
      });
    }).catch(function(e){
      document.getElementById('qsEd').innerHTML =
        '<div class="qs-msg">' + qesc(QI18N.t('sc.read_cfg_fail', { msg: e.message })) + '</div>';
    });
  }

  // 规则里的 script 形如 scripts/xxx.py（相对配置目录）；只有受管文件才可编辑。
  function managedName(p){
    var s = String(p || '').replace(/\\/g, '/');
    var m = /^scripts\/([^\/]+)$/.exec(s);
    if(m) return m[1];
    if(s.indexOf('/') < 0) return s;
    return '';
  }

  function renderEditor(banner){
    var r = E.rule;
    var ed = document.getElementById('qsEd');
    var methods = ['ANY','GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'];
    var opts = methods.map(function(m){
      return '<option' + ((r.method || 'ANY').toUpperCase() === m ? ' selected' : '') + '>' + m + '</option>';
    }).join('');
    ed.innerHTML =
      '<div class="qs-edtop">' +
        '<div class="qs-field"><input class="qs-in grow" id="qsName" value="' + qesc(r.name || '') + '" placeholder="' + qesc(QI18N.t('rl.unnamed')) + '"></div>' +
        '<div class="qs-field"><label>URL *</label>' +
          '<select data-qsel data-qsel-method class="qs-in qs-method" id="qsMethod">' + opts + '</select>' +
          '<input class="qs-in grow" id="qsUrl" value="' + qesc(r.url || '') + '" placeholder="http://example.com/*">' +
          '<span class="qs-wild" id="qsUrlHint">' + qesc(QI18N.t('sc.wildcard_on')) + '</span>' +
        '</div>' +
      '</div>' +
      '<div class="qs-status">' +
        '<span><span class="qs-dot' + (E.dirty ? ' dirty' : '') + '" id="qsDot"></span><span id="qsSaved">' + (E.dirty ? QI18N.t('fa.unsaved_label') : QI18N.t('fx.saved')) + '</span></span>' +
        '<span class="u-fg3" id="qsScriptPath">' + qesc(E.rule.script || '') + '</span>' +
        '<span class="qs-tools"><span class="edx-acts" id="qsActs"></span>' +
          '<button class="qs-tool" id="qsCopyBtn" data-tip="' + qesc(QI18N.t('sc.copy_code')) + '">' +
            qSvg('ic_action_copy', 'qs-ico') + '</button>' +
          '<button class="qs-tool" id="qsSaveAsBtn" data-tip="' + qesc(QI18N.t('sc.save_as_script')) + '">' +
            qSvg('ic_action_download', 'qs-ico') + '</button>' +
          '<button class="qs-tool" id="qsTplBtn" data-tip="' + qesc(QI18N.t('sc.tpl_btn_tip')) + '">' +
            qSvg('ic_action_template', 'qs-ico') + '</button>' +
          '<button class="qs-tool" id="qsSaveBtn" data-tip="' + qesc(window.QPLAT && QPLAT.formatShortcutText ? QPLAT.formatShortcutText(QI18N.t('sc.save_ctrl_s')) : QI18N.t('sc.save_ctrl_s')) + '">' +
            qSvg('ic_action_save', 'qs-ico') + '</button>' +
        '</span>' +
      '</div>' +
      (banner ? '<div class="qs-banner">' + qesc(banner) + '</div>' : '') +
      '<div class="qs-code">' +
        '<div class="qs-gutter" id="qsGutter"></div>' +
        '<div class="qs-codewrap">' +
          '<pre id="qsHl" aria-hidden="true"></pre>' +
          '<textarea id="qsCode" spellcheck="false"></textarea>' +
        '</div>' +
        (E.console ? '<div class="qs-console"><h4>' + qesc(QI18N.t('sc.console_title')) + '</h4><div class="empty">' + qesc(QI18N.t('sc.console_empty')) + '</div></div>' : '') +
      '</div>' +
      '<div class="qs-edfoot"><span class="qs-sp"></span><span id="qsPos">' + qesc(QI18N.t('ex.cursor_pos', { line: 1, col: 1 })) + '</span>' +
        '<button class="qs-tool" id="qsConsoleBtn" data-tip="' + (E.console ? QI18N.t('sc.hide_console') : QI18N.t('sc.show_console')) + '">' +
          qSvg('ic_bar_console', 'qs-ico') +
        '</button></div>';
    qsEnhance(ed);            // 统一下拉：脚本编辑器的方法下拉
    var ta = document.getElementById('qsCode');
    ta.value = E.code;
    // 先由 CM6 接管，避免首帧白跑旧版全量 highlight + 行号渲染后立刻被隐藏。
    if(typeof EDX === 'object') EDX.autoQs();
    paintCode();
    ta.addEventListener('input', function(){ onCodeInput(ta); });
    ta.addEventListener('keyup', function(){ updatePos(ta); });
    ta.addEventListener('click', function(){ updatePos(ta); });
    ta.addEventListener('scroll', function(){
      var hl = document.getElementById('qsHl');
      hl.scrollTop = ta.scrollTop; hl.scrollLeft = ta.scrollLeft;
      document.getElementById('qsGutter').scrollTop = ta.scrollTop;
    });
    ta.addEventListener('keydown', function(e){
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
      }, function(){ flushCode(); flushRule(); });
    }
    if(E.file) ta.disabled = false; else ta.disabled = true;
    syncUrlGuard();

    document.getElementById('qsName').oninput = function(e){ E.rule.name = e.target.value; scheduleRuleSave(); };
    document.getElementById('qsUrl').oninput = function(e){ E.rule.url = e.target.value; syncUrlGuard(); scheduleRuleSave(); };
    document.getElementById('qsMethod').onchange = function(e){ E.rule.method = e.target.value; scheduleRuleSave(); };
    document.getElementById('qsSaveBtn').onclick = function(){ flushCode(); flushRule(); };
    document.getElementById('qsCopyBtn').onclick = function(){
      qCopyText(E.code, { okMsg: QI18N.t('sc.copied_code'), errMsg: QI18N.t('common.copy_failed'), toastFn: qtoast });
    };
    document.getElementById('qsSaveAsBtn').onclick = function(){
      var name = E.file || (E.rule.name || 'script') + (E.lang === 'node' ? '.js' : '.py');
      var blob = new Blob([E.code], { type: 'text/plain;charset=utf-8' });
      // ：统一走系统「另存为」，不再用 <a download>
      qingDownload(name, blob);
    };
    document.getElementById('qsTplBtn').onclick = function(){ openTplWindow(); };
    document.getElementById('qsConsoleBtn').onclick = function(){
      E.console = !E.console;
      var w = document.querySelector('.qs-console');
      if(w) w.parentNode.removeChild(w);
      else {
        var code = document.querySelector('.qs-code');
        var d = document.createElement('div');
        d.className = 'qs-console';
        d.innerHTML = '<h4>' + qesc(QI18N.t('sc.console_title')) + '</h4><div class="empty">' + qesc(QI18N.t('sc.console_empty')) + '</div>';
        code.appendChild(d);
      }
      var cbtn = document.getElementById('qsConsoleBtn');
      if(cbtn){
        cbtn.removeAttribute('title');
        cbtn.setAttribute('data-tip', E.console ? QI18N.t('sc.hide_console') : QI18N.t('sc.show_console'));
      }
    };
  }

  function paintCode(){
    var q0 = document.getElementById('qsCode');
    if(q0 && q0.dataset && q0.dataset.cm === '1') return;   // ：CM6 接管着色
    var hl = document.getElementById('qsHl');
    var g = document.getElementById('qsGutter');
    if(!hl || !g) return;
    var code = document.getElementById('qsCode').value;
    hl.innerHTML = highlight(code, E.lang);
    var lines = Math.max(code.split('\n').length, 18);
    var out = [];
    for(var i = 1; i <= lines; i++) out.push(i);
    g.textContent = out.join('\n');
  }

  // ：脚本编辑器改用统一着色层（跟随 15 套主题，不再硬编码 Atom One）
  function highlight(code, lang){
    return qhl(code, lang === 'node' ? 'js' : 'python');
  }

  function onCodeInput(ta){
    E.code = ta.value;
    E.dirty = true;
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
    var dot = document.getElementById('qsDot');
    var txt = document.getElementById('qsSaved');
    if(dot) dot.classList.toggle('dirty', E.dirty);
    if(txt) txt.textContent = E.dirty ? QI18N.t('fa.unsaved_label') : QI18N.t('fx.saved');
  }

  function flushCode(){
    if(!E.file || !E.rule) return Promise.resolve();
    if(typeof EDX === 'object' && EDX && typeof EDX.flush === 'function') EDX.flush(document.getElementById('qsCode'));
    clearTimeout(E.timer);
    return saveFile(E.file, E.code).then(function(){
      E.dirty = false;
      setSavedState();
      bump();
    }).catch(function(e){ qtoast(QI18N.t('common.save_failed', { msg: e.message })); E.dirty = true; setSavedState(); });
  }

  // （#5）：URL 为空时不允许保存（后端也只放行「停用 + 空匹配」的草稿）。
  // 保存按钮置灰 + 输入框旁给原因；避免用户填一半自动保存后得到一条永远不生效的规则。
  function syncUrlGuard(){
    var ok = !!(E.rule && String(E.rule.url || '').trim());
    var btn = document.getElementById('qsSaveBtn');
    if(btn){
      if(typeof setBtnDisabled === 'function') setBtnDisabled(btn, !ok, !ok ? QI18N.t('sc.fill_url_save') : '');
      else btn.disabled = !ok;
      if(ok) QI18N.setTip(btn, 'sc.save_ctrl_s');
    }
    var hint = document.getElementById('qsUrlHint');
    if(hint){ hint.textContent = ok ? QI18N.t('sc.wildcard_on') : QI18N.t('sc.url_required_hint'); hint.style.color = ok ? '' : 'var(--accent)'; }
    return ok;
  }
  var ruleTimer = 0;
  function scheduleRuleSave(){
    clearTimeout(ruleTimer);
    // 空匹配的草稿不写盘（自动保存只在 URL 有效后启动）
    if(!E.rule || !String(E.rule.url || '').trim()){ setSavedState(); return; }
    ruleTimer = setTimeout(flushRule, 600);
  }
  function flushRule(){
    if(!E.rule) return Promise.resolve();
    clearTimeout(ruleTimer);
    if(!String(E.rule.url || '').trim()){
      qtoast(QI18N.t('sc.fill_url_save'));
      E.dirty = true; setSavedState(); syncUrlGuard();
      return Promise.resolve();
    }
    // 先取最新全量再改自己那条：interceptors 的 rules 是整包替换，
    // 直接用旧快照回写会把别的窗口刚改的规则覆盖掉。
    return getInter().then(function(j){
      var rules = j.rules || [];
      var hit = false;
      rules = rules.map(function(r){
        if(r.id !== E.rule.id) return r;
        hit = true;
        return Object.assign({}, r, {
          name: E.rule.name, url: E.rule.url, method: E.rule.method,
          enabled: E.rule.enabled, folder: E.rule.folder
        });
      });
      if(!hit) throw new Error(QI18N.t('sc.rule_deleted'));
      return putInter({ rules: rules });
    }).then(function(){ bump(); E.dirty = false; setSavedState(); syncUrlGuard(); })
      .catch(function(e){ qtoast(QI18N.t('common.save_failed', { msg: e.message })); });
  }

  function openTplWindow(){
    if(window.openScriptTplWindow){ if(window.openScriptTplWindow()) return; }
    qtoast(QI18N.t('sc.desktop_only_tpl'));
  }

  /* ============================================================
     模板页
     ============================================================ */
  var T = { tab:'mine', items:[], sel:null, builtinSel:'b1' };
  var BUILTIN = [
    { id:'b1', name:'AES 加密', author:'@qing', lang:'python', code: "# AES 加密示例（Python）\n" }, // i18n-ignore: sample script code
    { id:'b2', name:'参数 MD5 签名', author:'@qing', lang:'python', code: "# 请求参数 MD5 签名\n" }, // i18n-ignore: sample script code
    { id:'b3', name:'请求头注入', author:'@qing', lang:'python', code: "# 统一注入请求头\n" }, // i18n-ignore: sample script code
    { id:'b4', name:'响应延时', author:'@qing', lang:'python', code: "# 响应延时 500ms\n" }, // i18n-ignore: sample script code
    { id:'b5', name:'Node 示例', author:'@qing', lang:'node', code: defaultCode('node') } // i18n-ignore: sample script code
  ];

  function detectTplLang(item, code){
    if(item && (item.lang === 'node' || item.lang === 'js' || item.lang === 'javascript')) return 'node';
    if(item && item.lang === 'python') return 'python';
    var src = String(code || '');
    if(/^\s*\/\//m.test(src) || /\b(?:const|let|var|function|require\s*\(|process\.stdin|console\.log|module\.exports)\b/.test(src)) return 'node';
    return 'python';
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
          '<div class="qs-status qs-tpl-status"><span id="qsTplHint">' + qesc(QI18N.t('sc.local_tpl')) + '</span>' +
            '<span class="qs-tools"><button class="qs-tool" id="qsTplCopy" data-tip="' + qesc(QI18N.t('sc.copy_to_mine')) + '">' +
              qSvg('ic_action_copy', 'qs-ico') + '</button>' +
            '<button class="qs-tool" id="qsTplInsert" data-tip="' + qesc(QI18N.t('sc.insert_to_ed')) + '">' +
              qSvg('ic_action_import', 'qs-ico') + '</button>' +
            '</span></div>' +
          '<div class="qs-code qs-tpl-code"><div class="qs-gutter" id="qsTplGutter"></div>' +
            '<div class="qs-codewrap"><pre id="qsTplCode"></pre></div></div>' +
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
          '<b>' + qesc(t.name) + '</b><small>' + qesc(t.author) + '</small></div>';
      });
    }
    list.innerHTML = html;
    var cur = tplCurrent();
    var code = cur ? (cur.code || '') : '';
    document.getElementById('qsTplCode').innerHTML = highlight(code, detectTplLang(cur, code));
    var g = [];
    for(var i = 1; i <= Math.max(code.split('\n').length, 10); i++) g.push(i);
    document.getElementById('qsTplGutter').textContent = g.join('\n');
    document.getElementById('qsTplHint').textContent = T.tab === 'mine' ? QI18N.t('sc.local_tpl') : QI18N.t('sc.builtin_tpl_ro');
    Array.prototype.forEach.call(document.querySelectorAll('.qs-tab'), function(el){
      el.classList.toggle('on', el.getAttribute('data-tab') === T.tab);
    });
    if(typeof syncTabIndicator === 'function'){
      syncTabIndicator(document.querySelector('#qsRoot .qs-tabs'), { variant: 'bar', activeSel: '.qs-tab.on', keyAttr: 'data-tab', barH: 2, animate: !!animate });
    }
  }

  function bindTpl(){
    document.querySelectorAll('.qs-tab').forEach(function(el){
      el.onclick = function(){ T.tab = el.getAttribute('data-tab'); paintTpl(true); };
    });
    document.getElementById('qsTplList').onclick = function(e){
      var it = e.target.closest('[data-t]');
      if(it){ T.sel = it.getAttribute('data-t'); paintTpl(); return; }
      var bi = e.target.closest('[data-b]');
      if(bi){ T.builtinSel = bi.getAttribute('data-b'); paintTpl(); }
    };
    document.getElementById('qsTplRefresh').onclick = function(){ loadTpl(); };
    document.getElementById('qsTplNew').onclick = function(){
      ask(QI18N.t('sc.new_tpl'), QI18N.t('sc.name_req'), QI18N.t('rl.unnamed'), function(name){
        if(!name) return;
        var cur = tplCurrent();
        T.items.unshift({
          id: 't' + Date.now().toString(36), name: name,
          code: cur ? cur.code : '',
          updated: new Date().toLocaleString('zh-CN', { hour12:false })
        });
        T.sel = T.items[0].id;
        saveTpl(T.items).then(function(){ paintTpl(); qtoast(QI18N.t('sc.tpl_created')); })
          .catch(function(e){ qtoast(QI18N.t('common.save_failed', { msg: e.message })); });
      });
    };
    document.getElementById('qsTplCopy').onclick = function(){
      var cur = tplCurrent();
      if(!cur) return;
      T.items.unshift({
        id: 't' + Date.now().toString(36), name: cur.name + QI18N.t('sc.copy_suffix_dash'), code: cur.code || '',
        updated: new Date().toLocaleString('zh-CN', { hour12:false })
      });
      T.sel = T.items[0].id;
      saveTpl(T.items).then(function(){ paintTpl(); qtoast(QI18N.t('sc.copied_to_mine')); })
        .catch(function(e){ qtoast(QI18N.t('common.save_failed', { msg: e.message })); });
    };
    document.getElementById('qsTplInsert').onclick = function(){
      var cur = tplCurrent();
      if(!cur) return;
      try{ localStorage.setItem(TPL_KEY, cur.code || ''); }catch(e){}
      if(window.opener) { try{ window.opener.focus(); }catch(e){} }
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
        var r = allRules.find(function(x){ return x && x.kind === 'script' && x.id === id; });
        if(!r) return Promise.resolve(null);
        r.enabled = !(r.enabled !== false);
        if(rowEl){
          var ck = rowEl.querySelector('.ctxchk');
          if(ck) ck.textContent = r.enabled ? '✓' : '';
        }
        return putInter({ config: cfgData, rules: allRules }).then(function(){
          if(typeof signalCrossWindowSync === 'function') signalCrossWindowSync();
          qtoast(QI18N.t(r.enabled ? 'rl.rule_enabled_name' : 'rl.rule_disabled_name', { name: r.name || QI18N.t('rl.unnamed') }));
          return r.enabled;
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
      var mask = document.createElement('div');
      mask.id = 'qsMask';
      mask.className = 'on qs-env-mask';
      mask.innerHTML = '<div class="box qs-env-box">' +
        '<h3>' + qesc(QI18N.t('sc.env_title')) + '</h3>' +
        '<div class="bd">' +
          '<div class="u-fg">' +
            (info.pythonError ? '<span class="u-red">✗ Python：' + qesc(info.pythonError) + '</span>'
                              : '<span class="u-green">✓ Python ' + qesc(info.pythonVersion || '') + '</span>') +
          '</div>' +
          '<div class="u-fg u-mt4">' +
            (info.nodeError ? '<span class="u-red">✗ Node：' + qesc(info.nodeError) + '</span>'
                            : '<span class="u-green">✓ Node ' + qesc(info.nodeVersion || '') + '</span>') +
          '</div>' +
          '<div class="qs-env-note">' + qesc(QI18N.t('sc.env_note')) + '</div>' +
          '<label class="qs-env-lbl">' + qesc(QI18N.t('sc.env_py')) + '</label>' +
          '<input id="qsEnvPy" value="' + qesc(info.python || '') + '" placeholder="' + qesc(QI18N.t('sc.env_ph')) + '" class="u-mt4">' +
          '<label class="qs-env-lbl">' + qesc(QI18N.t('sc.env_node')) + '</label>' +
          '<input id="qsEnvNode" value="' + qesc(info.node || '') + '" placeholder="' + qesc(QI18N.t('sc.env_ph')) + '" class="u-mt4">' +
        '</div>' +
        '<div class="ft">' +
          '<button class="btn" id="qsEnvCancel" type="button">' + qesc(QI18N.t('common.cancel')) + '</button>' +
          '<button class="btn primary" id="qsEnvOk" type="button">' + qesc(QI18N.t('da.done')) + '</button>' +
        '</div></div>';
      document.body.appendChild(mask);
      var closeMask = function(){ if(window.QMOTION) QMOTION.leaveAndRemove(mask, 'dlg'); else mask.remove(); };
      mask.querySelector('#qsEnvCancel').onclick = closeMask;
      mask.onclick = function(e){ if(e.target === mask) closeMask(); };
      mask.querySelector('#qsEnvOk').onclick = function(){
        saveEnv(mask.querySelector('#qsEnvPy').value.trim(), mask.querySelector('#qsEnvNode').value.trim())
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
        var qIn = document.getElementById('qsSearch');
        if(qIn) qIn.placeholder = QI18N.t('common.search');
        renderList();
      }else if(IS_EDIT && mountedEdit){
        document.title = QI18N.t('sc.win_editor');
        var nm = document.getElementById('qsName');
        if(nm) nm.placeholder = QI18N.t('rl.unnamed');
        var cp = document.getElementById('qsCopyBtn'); if(cp) QI18N.setTip(cp, 'sc.copy_code');
        var sa = document.getElementById('qsSaveAsBtn'); if(sa) QI18N.setTip(sa, 'sc.save_as_script');
        var tp = document.getElementById('qsTplBtn'); if(tp) QI18N.setTip(tp, 'sc.tpl_btn_tip');
        var cb = document.getElementById('qsConsoleBtn');
        if(cb) cb.setAttribute('data-tip', E.console ? QI18N.t('sc.hide_console') : QI18N.t('sc.show_console'));
        var ch = document.querySelector('.qs-console h4'); if(ch) ch.textContent = QI18N.t('sc.console_title');
        var ce = document.querySelector('.qs-console .empty'); if(ce) ce.textContent = QI18N.t('sc.console_empty');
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
