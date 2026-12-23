// 多级规则文件夹共享引擎：路径规范化、树形扁平化、子树级联启停/删改、列表拖拽与任意深度级联菜单。
window.QRFOLDER = (() => {
  'use strict';

  function norm(raw){
    if(typeof raw !== 'string') return '';
    return raw
      .split('/')
      .map(s => s.trim())
      .filter(Boolean)
      .join('/');
  }

  function validateSegment(raw){
    const s = String(raw || '').trim();
    if(!s) return { ok: false, name: '', errKey: 'common.empty' };
    if(s.indexOf('/') >= 0) return { ok: false, name: '', errKey: 'rl.folder_no_slash' };
    return { ok: true, name: s, errKey: '' };
  }

  function parent(p){
    const n = norm(p);
    const idx = n.lastIndexOf('/');
    return idx >= 0 ? n.slice(0, idx) : '';
  }

  function base(p){
    const n = norm(p);
    const idx = n.lastIndexOf('/');
    return idx >= 0 ? n.slice(idx + 1) : n;
  }

  function depth(p){
    const n = norm(p);
    return n ? n.split('/').length - 1 : 0;
  }

  function join(parentPath, name){
    const p = norm(parentPath);
    const s = norm(name);
    if(!s) return p;
    return p ? (p + '/' + s) : s;
  }

  function ancestors(p){
    const n = norm(p);
    if(!n) return [];
    const parts = n.split('/');
    const out = [];
    for(let i = 1; i < parts.length; i++){
      out.push(parts.slice(0, i).join('/'));
    }
    return out;
  }

  function isSameOrDescendant(path, anc){
    const p = norm(path);
    const a = norm(anc);
    if(!p || !a) return false;
    return p === a || p.indexOf(a + '/') === 0;
  }

  function indentPx(d){
    return Math.min(Math.max(0, Number(d) || 0), 6) * 16;
  }

  function depthClass(d){
    const c = Math.min(Math.max(0, Number(d) || 0), 6);
    return c > 0 ? ('qrf-d' + c) : '';
  }

  function ensureAncestors(folders){
    const seen = new Set();
    const out = [];
    (Array.isArray(folders) ? folders : []).forEach(raw => {
      const n = norm(raw);
      if(!n) return;
      const parts = n.split('/');
      for(let i = 1; i <= parts.length; i++){
        const anc = parts.slice(0, i).join('/');
        if(!seen.has(anc)){
          seen.add(anc);
          out.push(anc);
        }
      }
    });
    return out;
  }

  function renamePrefix(path, oldPrefix, newPrefix){
    const p = norm(path);
    const o = norm(oldPrefix);
    const n = norm(newPrefix);
    if(!p || !o) return p;
    if(p === o) return n;
    if(p.indexOf(o + '/') === 0){
      const suffix = p.slice(o.length + 1);
      return n ? (n + '/' + suffix) : suffix;
    }
    return p;
  }

  function subtreeCheckState(rules, targetPath, opts){
    const o = opts || {};
    const getFolder = o.getFolder || (r => norm(r && r.folder));
    const isEnabled = o.isEnabled || (r => r && r.enabled !== false);
    const tp = norm(targetPath);
    let total = 0;
    let enabled = 0;
    (Array.isArray(rules) ? rules : []).forEach(r => {
      if(!r) return;
      const rf = norm(getFolder(r));
      if(tp ? isSameOrDescendant(rf, tp) : !rf){
        total++;
        if(isEnabled(r)) enabled++;
      }
    });
    const checkState = total === 0 ? 'none' : (enabled === total ? 'all' : (enabled === 0 ? 'none' : 'some'));
    return { total, enabled, checkState };
  }

  function buildTreeNodes(folders, rules, opts){
    const o = opts || {};
    const normFolders = ensureAncestors(folders);
    const getFolder = o.getFolder || (r => norm(r && r.folder));
    const folderSet = new Set(normFolders);
    const nodeMap = new Map();
    const roots = [];

    normFolders.forEach(fp => {
      const nd = {
        path: fp,
        name: base(fp),
        depth: depth(fp),
        children: [],
        rules: [],
      };
      nodeMap.set(fp, nd);
      const p = parent(fp);
      if(p && nodeMap.has(p)){
        nodeMap.get(p).children.push(nd);
      } else {
        roots.push(nd);
      }
    });

    const rootRules = [];
    (Array.isArray(rules) ? rules : []).forEach(r => {
      if(!r) return;
      const fp = norm(getFolder(r));
      if(fp && folderSet.has(fp) && nodeMap.has(fp)){
        nodeMap.get(fp).rules.push(r);
      } else {
        rootRules.push(r);
      }
    });

    return { normFolders, nodeMap, roots, rootRules };
  }

  function flattenTree(cfg){
    const c = cfg || {};
    const folders = ensureAncestors(c.folders);
    const allRules = Array.isArray(c.rules) ? c.rules : [];
    const getFolder = c.getFolder || (r => norm(r && r.folder));
    const isEnabled = c.isEnabled || (r => r && r.enabled !== false);
    const openSet = c.openSet instanceof Set ? c.openSet : new Set();
    const q = String(c.query || '').trim().toLowerCase();
    const matchRule = c.matchRule || (() => true);

    const { nodeMap, roots, rootRules } = buildTreeNodes(folders, allRules, { getFolder });

    // 预计算每个文件夹的整个子树统计
    const statsMap = new Map();
    function computeStats(nd){
      let total = 0;
      let enabled = 0;
      nd.children.forEach(ch => {
        const st = computeStats(ch);
        total += st.total;
        enabled += st.enabled;
      });
      nd.rules.forEach(r => {
        total++;
        if(isEnabled(r)) enabled++;
      });
      const checkState = total === 0 ? 'none' : (enabled === total ? 'all' : (enabled === 0 ? 'none' : 'some'));
      const st = { total, enabled, checkState };
      statsMap.set(nd.path, st);
      return st;
    }
    roots.forEach(computeStats);

    // 搜索命中：标记需要展示的节点并自动展开祖先
    const visibleFolders = new Set();
    const forceOpenFolders = new Set();
    const matchedRules = new Set();
    if(q){
      allRules.forEach(r => {
        if(!r || !matchRule(r, q)) return;
        matchedRules.add(r);
        const fp = norm(getFolder(r));
        if(fp && nodeMap.has(fp)){
          visibleFolders.add(fp);
          forceOpenFolders.add(fp);
          ancestors(fp).forEach(a => {
            visibleFolders.add(a);
            forceOpenFolders.add(a);
          });
        }
      });
      nodeMap.forEach((nd, fp) => {
        if(nd.name.toLowerCase().indexOf(q) >= 0){
          visibleFolders.add(fp);
          ancestors(fp).forEach(a => {
            visibleFolders.add(a);
            forceOpenFolders.add(a);
          });
        }
      });
    }

    const rows = [];
    function emitNode(nd){
      if(q && !visibleFolders.has(nd.path)) return;
      const st = statsMap.get(nd.path) || { total: 0, enabled: 0, checkState: 'none' };
      const hasChildren = nd.children.length > 0 || nd.rules.length > 0;
      const isOpen = q ? (forceOpenFolders.has(nd.path) || openSet.has(nd.path)) : openSet.has(nd.path);
      rows.push({
        kind: 'folder',
        path: nd.path,
        name: nd.name,
        depth: nd.depth,
        indentPx: indentPx(nd.depth),
        hasChildren,
        open: isOpen,
        subtreeRuleCount: st.total,
        enabledRuleCount: st.enabled,
        checkState: st.checkState,
      });
      if(!isOpen) return;
      nd.children.forEach(emitNode);
      nd.rules.forEach(r => {
        if(q && !matchedRules.has(r) && nd.name.toLowerCase().indexOf(q) < 0) return;
        rows.push({
          kind: 'rule',
          rule: r,
          folder: nd.path,
          depth: nd.depth + 1,
          indentPx: indentPx(nd.depth + 1),
        });
      });
    }

    roots.forEach(emitNode);
    rootRules.forEach(r => {
      if(q && !matchedRules.has(r)) return;
      rows.push({
        kind: 'rule',
        rule: r,
        folder: '',
        depth: 0,
        indentPx: 0,
      });
    });
    return rows;
  }

  function addFolder(folders, parentPath, rawName){
    const val = validateSegment(rawName);
    if(!val.ok) return { ok: false, folders: ensureAncestors(folders), path: '', errKey: val.errKey };
    const p = norm(parentPath);
    const nextPath = join(p, val.name);
    const list = ensureAncestors(folders);
    if(list.indexOf(nextPath) >= 0){
      return { ok: false, folders: list, path: '', errKey: 'rl.folder_exists' };
    }
    // 插入位置：若有父文件夹，插在父子树末尾以维持深度遍历局部性
    if(!p){
      list.push(nextPath);
    } else {
      let insertAt = list.length;
      const pIdx = list.indexOf(p);
      if(pIdx >= 0){
        insertAt = pIdx + 1;
        while(insertAt < list.length && isSameOrDescendant(list[insertAt], p)) insertAt++;
      }
      list.splice(insertAt, 0, nextPath);
    }
    return { ok: true, folders: ensureAncestors(list), path: nextPath, errKey: '' };
  }

  function _replaceSetPrefix(setObj, oldPath, newPath){
    if(!(setObj instanceof Set)) return;
    const toUpdate = [];
    setObj.forEach(v => {
      if(isSameOrDescendant(v, oldPath)) toUpdate.push(v);
    });
    toUpdate.forEach(v => {
      setObj.delete(v);
      const nv = renamePrefix(v, oldPath, newPath);
      if(nv) setObj.add(nv);
    });
  }

  function renameFolder(folders, rules, oldPath, rawNewName, opts){
    const o = opts || {};
    const oldP = norm(oldPath);
    const list = ensureAncestors(folders);
    if(!oldP || list.indexOf(oldP) < 0){
      return { ok: false, folders: list, newPath: '', errKey: 'common.not_found' };
    }
    const val = validateSegment(rawNewName);
    if(!val.ok) return { ok: false, folders: list, newPath: '', errKey: val.errKey };
    const newP = join(parent(oldP), val.name);
    if(newP === oldP) return { ok: true, folders: list, newPath: oldP, errKey: '' };
    if(list.indexOf(newP) >= 0){
      return { ok: false, folders: list, newPath: '', errKey: 'rl.folder_exists' };
    }
    const nextFolders = list.map(f => renamePrefix(f, oldP, newP));
    const getFolder = o.getFolder || (r => norm(r && r.folder));
    const setFolder = o.setFolder || ((r, v) => { if(r) r.folder = v; });
    (Array.isArray(rules) ? rules : []).forEach(r => {
      if(!r) return;
      const rf = norm(getFolder(r));
      if(isSameOrDescendant(rf, oldP)) setFolder(r, renamePrefix(rf, oldP, newP));
    });
    _replaceSetPrefix(o.openSet, oldP, newP);
    _replaceSetPrefix(o.selSet, oldP, newP);
    if(o.collapsedMap && typeof o.collapsedMap === 'object'){
      Object.keys(o.collapsedMap).forEach(k => {
        if(isSameOrDescendant(k, oldP)){
          const v = o.collapsedMap[k];
          delete o.collapsedMap[k];
          o.collapsedMap[renamePrefix(k, oldP, newP)] = v;
        }
      });
    }
    return { ok: true, folders: ensureAncestors(nextFolders), newPath: newP, errKey: '' };
  }

  function deleteFolderSummary(folders, rules, targetPath, getFolder){
    const tp = norm(targetPath);
    const list = ensureAncestors(folders);
    const gf = getFolder || (r => norm(r && r.folder));
    let subFolderCount = 0;
    list.forEach(f => {
      if(f !== tp && isSameOrDescendant(f, tp)) subFolderCount++;
    });
    let ruleCount = 0;
    (Array.isArray(rules) ? rules : []).forEach(r => {
      if(r && isSameOrDescendant(gf(r), tp)) ruleCount++;
    });
    return { subFolderCount, ruleCount };
  }

  function _cleanSetPrefix(setObj, targetPath){
    if(!(setObj instanceof Set)) return;
    Array.from(setObj).forEach(v => {
      if(isSameOrDescendant(v, targetPath)) setObj.delete(v);
    });
  }

  function deleteFolder(folders, rules, targetPath, opts){
    const o = opts || {};
    const tp = norm(targetPath);
    const getFolder = o.getFolder || (r => norm(r && r.folder));
    const nextFolders = ensureAncestors(folders).filter(f => !isSameOrDescendant(f, tp));
    const nextRules = (Array.isArray(rules) ? rules : []).filter(r => !r || !isSameOrDescendant(getFolder(r), tp));
    _cleanSetPrefix(o.openSet, tp);
    _cleanSetPrefix(o.selSet, tp);
    if(o.collapsedMap && typeof o.collapsedMap === 'object'){
      Object.keys(o.collapsedMap).forEach(k => {
        if(isSameOrDescendant(k, tp)) delete o.collapsedMap[k];
      });
    }
    return { folders: nextFolders, rules: nextRules };
  }

  function deleteSelection(folders, rules, selFolders, selRuleIds, opts){
    const o = opts || {};
    const getFolder = o.getFolder || (r => norm(r && r.folder));
    const getId = o.getId || (r => r && r.id);
    const folderRoots = ensureAncestors(selFolders).filter((f, _, arr) => {
      return !arr.some(other => other !== f && isSameOrDescendant(f, other));
    });
    const ruleIdSet = new Set(selRuleIds || []);
    const list = ensureAncestors(folders);
    const deletedFolders = list.filter(f => folderRoots.some(root => isSameOrDescendant(f, root))).length;
    const nextFolders = list.filter(f => !folderRoots.some(root => isSameOrDescendant(f, root)));
    let deletedRules = 0;
    const nextRules = (Array.isArray(rules) ? rules : []).filter(r => {
      if(!r) return false;
      const rf = norm(getFolder(r));
      const inDelFolder = folderRoots.some(root => isSameOrDescendant(rf, root));
      const inDelRule = ruleIdSet.has(getId(r));
      if(inDelFolder || inDelRule){
        deletedRules++;
        return false;
      }
      return true;
    });
    folderRoots.forEach(fp => {
      _cleanSetPrefix(o.openSet, fp);
      _cleanSetPrefix(o.selSet, fp);
    });
    return { folders: nextFolders, rules: nextRules, deletedFolders, deletedRules };
  }

  function _extractSubtreeBlock(list, rootPath){
    const block = [];
    const rest = [];
    list.forEach(f => {
      if(isSameOrDescendant(f, rootPath)) block.push(f);
      else rest.push(f);
    });
    return { block, rest };
  }

  function moveFolder(folders, rules, srcPath, destParentPath, opts){
    const o = opts || {};
    const src = norm(srcPath);
    const destParent = norm(destParentPath);
    const list = ensureAncestors(folders);
    if(!src || list.indexOf(src) < 0){
      return { ok: false, folders: list, newPath: '', errKey: 'common.not_found' };
    }
    if(destParent && isSameOrDescendant(destParent, src)){
      return { ok: false, folders: list, newPath: '', errKey: 'rl.move_self_descendant' };
    }
    const newPath = join(destParent, base(src));
    if(newPath !== src && list.indexOf(newPath) >= 0){
      return { ok: false, folders: list, newPath: '', errKey: 'rl.folder_exists' };
    }

    const { block, rest } = _extractSubtreeBlock(list, src);
    const renamedBlock = block.map(f => renamePrefix(f, src, newPath));

    let insertAt = rest.length;
    if(o.insertBefore && rest.indexOf(norm(o.insertBefore)) >= 0){
      insertAt = rest.indexOf(norm(o.insertBefore));
    } else if(o.insertAfter && rest.indexOf(norm(o.insertAfter)) >= 0){
      const target = norm(o.insertAfter);
      insertAt = rest.indexOf(target) + 1;
      while(insertAt < rest.length && isSameOrDescendant(rest[insertAt], target)) insertAt++;
    } else if(destParent){
      const pIdx = rest.indexOf(destParent);
      if(pIdx >= 0){
        insertAt = pIdx + 1;
        while(insertAt < rest.length && isSameOrDescendant(rest[insertAt], destParent)) insertAt++;
      }
    }
    rest.splice(insertAt, 0, ...renamedBlock);

    if(newPath !== src){
      const getFolder = o.getFolder || (r => norm(r && r.folder));
      const setFolder = o.setFolder || ((r, v) => { if(r) r.folder = v; });
      (Array.isArray(rules) ? rules : []).forEach(r => {
        if(!r) return;
        const rf = norm(getFolder(r));
        if(isSameOrDescendant(rf, src)) setFolder(r, renamePrefix(rf, src, newPath));
      });
      _replaceSetPrefix(o.openSet, src, newPath);
      _replaceSetPrefix(o.selSet, src, newPath);
    }
    if(destParent && o.openSet instanceof Set) o.openSet.add(destParent);
    return { ok: true, folders: ensureAncestors(rest), newPath, errKey: '' };
  }

  function reorderSiblingFolder(folders, path, dir){
    const p = norm(path);
    const list = ensureAncestors(folders);
    const par = parent(p);
    // 找出同一父级下的直接兄弟根路径
    const siblings = list.filter(f => parent(f) === par);
    const si = siblings.indexOf(p);
    const sj = si + (dir < 0 ? -1 : 1);
    if(si < 0 || sj < 0 || sj >= siblings.length){
      return { ok: false, folders: list, errKey: dir < 0 ? 'rl.already_first_folder' : 'rl.already_last_folder' };
    }
    const targetSib = siblings[sj];
    const { block, rest } = _extractSubtreeBlock(list, p);
    let insertAt = rest.indexOf(targetSib);
    if(dir > 0){
      insertAt++;
      while(insertAt < rest.length && isSameOrDescendant(rest[insertAt], targetSib)) insertAt++;
    }
    rest.splice(insertAt, 0, ...block);
    return { ok: true, folders: rest, errKey: '' };
  }

  function moveRules(rules, ids, destFolder, opts){
    const o = opts || {};
    const getId = o.getId || (r => r && r.id);
    const getFolder = o.getFolder || (r => norm(r && r.folder));
    const setFolder = o.setFolder || ((r, v) => { if(r) r.folder = v; });
    const dest = norm(destFolder);
    const idSet = new Set(Array.isArray(ids) ? ids : (ids ? [ids] : []));
    if(!idSet.size) return { changed: false, rules };

    let changed = false;
    const moving = [];
    const remain = [];
    (Array.isArray(rules) ? rules : []).forEach(r => {
      if(r && idSet.has(getId(r))){
        if(norm(getFolder(r)) !== dest){
          setFolder(r, dest);
          changed = true;
        }
        moving.push(r);
      } else {
        remain.push(r);
      }
    });

    if(!moving.length) return { changed: false, rules };

    if(o.insertBeforeId || o.insertAfterId){
      const refId = o.insertBeforeId || o.insertAfterId;
      const idx = remain.findIndex(r => r && getId(r) === refId);
      if(idx >= 0){
        const at = o.insertBeforeId ? idx : idx + 1;
        remain.splice(at, 0, ...moving);
        return { changed: true, rules: remain };
      }
    }
    return { changed, rules: Array.isArray(rules) ? rules : remain };
  }

  function toggleFolderRules(rules, targetPath, wantEnabled, opts){
    const o = opts || {};
    const getFolder = o.getFolder || (r => norm(r && r.folder));
    const setEnabled = o.setEnabled || ((r, on) => { if(r) r.enabled = on; });
    const tp = norm(targetPath);
    let count = 0;
    let changed = false;
    (Array.isArray(rules) ? rules : []).forEach(r => {
      if(!r) return;
      if(isSameOrDescendant(getFolder(r), tp)){
        count++;
        if((r.enabled !== false) !== !!wantEnabled){
          setEnabled(r, !!wantEnabled);
          changed = true;
        }
      }
    });
    return { changed, count };
  }

  function formatFolderOptions(folders, rootLabel){
    const list = ensureAncestors(folders);
    const out = [{ value: '', label: rootLabel || '/', depth: 0 }];
    list.forEach(fp => {
      const d = depth(fp);
      const pad = d > 0 ? ('\u3000'.repeat(Math.min(d, 6)) + '└ ') : '';
      out.push({ value: fp, label: pad + base(fp), depth: d });
    });
    return out;
  }

  // ---------- 列表内行拖拽（规则 & 文件夹，Pointer Events 实时换位 + 文件夹中部放入） ----------
  function bindTableDrag(tbody, wrapEl, cfg){
    if(!tbody) return;
    tbody.__qrfDragCfg = cfg || {};
    tbody.__qrfDragWrap = wrapEl || null;
    if(tbody.__qrfDragBound) return;
    tbody.__qrfDragBound = true;

    let activeSettle = null;

    function getDepthClasses(tr){
      const nm = tr && tr.querySelector('.nm');
      if(!nm) return [];
      const out = [];
      for(let i = 1; i <= 6; i++){
        if(nm.classList.contains('qrf-d' + i)) out.push('qrf-d' + i);
      }
      return out;
    }

    function setDepthLevel(tr, level){
      const nm = tr && tr.querySelector('.nm');
      if(!nm) return;
      for(let i = 1; i <= 6; i++) nm.classList.remove('qrf-d' + i);
      const cls = depthClass(level);
      if(cls) nm.classList.add(cls);
    }

    function restoreDepthClasses(tr, classes){
      const nm = tr && tr.querySelector('.nm');
      if(!nm) return;
      for(let i = 1; i <= 6; i++) nm.classList.remove('qrf-d' + i);
      (classes || []).forEach(c => nm.classList.add(c));
    }

    function isHiddenRow(tr){
      return !tr || tr.classList.contains('qrf-drag-hidden') || tr.style.display === 'none';
    }

    function prevVisibleRow(el){
      let p = el ? el.previousElementSibling : null;
      while(p && isHiddenRow(p)) p = p.previousElementSibling;
      return p;
    }

    function nextVisibleRow(el){
      let n = el ? el.nextElementSibling : null;
      while(n && isHiddenRow(n)) n = n.nextElementSibling;
      return n;
    }

    tbody.addEventListener('pointerdown', (e) => {
      if(e.button !== 0) return;
      const curCfg = tbody.__qrfDragCfg || {};
      const curWrap = tbody.__qrfDragWrap || tbody.closest('.qlist-wrap');
      if(typeof curCfg.isFiltered === 'function' && curCfg.isFiltered()) return;

      const rawTarget = e.target;
      if(!rawTarget || !rawTarget.closest) return;
      if(rawTarget.closest('input, button, select, textarea, a, .qlist-chk, [data-qdrag-ignore]')) return;
      const dragTr = rawTarget.closest('tr');
      if(!dragTr || dragTr.parentElement !== tbody) return;
      const startInfo = curCfg.getRowInfo ? curCfg.getRowInfo(dragTr) : null;
      if(!startInfo) return;

      let dragInfo = null;
      if(startInfo.kind === 'folder' && startInfo.folder){
        dragInfo = { kind: 'folder', folder: norm(startInfo.folder) };
      } else if(startInfo.kind === 'rule' && startInfo.id){
        const sel = curCfg.getSelectedRuleIds ? curCfg.getSelectedRuleIds() : [];
        const ids = (sel.indexOf(startInfo.id) >= 0 && sel.length > 1) ? sel.slice() : [startInfo.id];
        dragInfo = { kind: 'rule', id: startInfo.id, folder: norm(startInfo.folder || ''), ids };
      } else {
        return;
      }

      if(typeof activeSettle === 'function') activeSettle();

      const QDS = window.QDRAGSORT;
      if(!QDS) return;
      const scrollEl = QDS.resolveScrollEl(curWrap || tbody, 'y', curWrap);
      const startY = e.clientY;
      let lastX = e.clientX;
      let lastY = startY;
      let dragging = false;
      let didMove = false;
      let grabOffsetY = 0;
      let curDelta = 0;
      let dragHeight = 0;
      let initialSnapshot = null;
      let initialVisIdx = -1;
      let origDepthClasses = [];
      let hiddenRows = [];
      let badgeEl = null;
      let intoFolder = null;
      let dropToRoot = false;
      let currentTargetFolder = dragInfo.kind === 'folder' ? parent(dragInfo.folder) : dragInfo.folder;

      const clearIntoMarks = () => {
        tbody.querySelectorAll('tr.qrf-drop-into').forEach(el => el.classList.remove('qrf-drop-into'));
        intoFolder = null;
      };

      const clearRootMark = () => {
        if(curWrap) curWrap.classList.remove('qrf-drop-root');
        dropToRoot = false;
      };

      const getVisibleRows = () => {
        return Array.from(tbody.children).filter(tr => tr.tagName === 'TR' && !isHiddenRow(tr));
      };

      const computeContextFromNeighbors = () => {
        if(dropToRoot){
          return { targetFolder: '', previewDepth: 0 };
        }
        const aboveTr = prevVisibleRow(dragTr);
        const belowTr = nextVisibleRow(dragTr);
        const above = aboveTr && curCfg.getRowInfo ? curCfg.getRowInfo(aboveTr) : null;
        const below = belowTr && curCfg.getRowInfo ? curCfg.getRowInfo(belowTr) : null;

        if(!above){
          return { targetFolder: '', previewDepth: 0 };
        }
        if(above.kind === 'folder'){
          const af = norm(above.folder);
          const belowInsideAbove = !!(below && (
            (below.kind === 'folder' && norm(below.folder) !== af && isSameOrDescendant(below.folder, af)) ||
            (below.kind === 'rule' && isSameOrDescendant(below.folder, af))
          ));
          if(belowInsideAbove){
            return { targetFolder: af, previewDepth: depth(af) + 1 };
          }
          const par = parent(af);
          return { targetFolder: par, previewDepth: depth(af) };
        }
        const rf = norm(above.folder || '');
        return { targetFolder: rf, previewDepth: rf ? (depth(rf) + 1) : 0 };
      };

      const scroller = QDS.createAutoScroller({
        axis: 'y',
        scrollEl,
        getPointer: () => ({ x: lastX, y: lastY }),
        isActive: () => dragging,
        onScrolled: () => applyDragPos(),
      });

      const applyDragPos = () => {
        if(!dragging) return;
        const visRows = getVisibleRows();
        if(!visRows.length) return;

        const sr = scrollEl.getBoundingClientRect();
        const pointerContentY = (lastY - sr.top) + scrollEl.scrollTop;
        const desiredTop = pointerContentY - grabOffsetY;

        const firstRow = visRows[0];
        const lastRow = visRows[visRows.length - 1];
        const minTop = QDS.layoutPosInScroll(firstRow, scrollEl, 'y', firstRow === dragTr ? curDelta : 0);
        const lastStart = QDS.layoutPosInScroll(lastRow, scrollEl, 'y', lastRow === dragTr ? curDelta : 0);
        const lastEnd = lastStart + QDS.itemSize(lastRow, 'y');
        const maxTop = Math.max(minTop, lastEnd - dragHeight);
        const clampedTop = Math.min(maxTop, Math.max(minTop, desiredTop));
        const clampedBottom = clampedTop + dragHeight;

        // 1) 优先判定是否悬停在某个文件夹行的中部（25%~75%）：暂停实时换位并高亮「松手放入」。
        let hitIntoTr = null;
        let hitIntoPath = null;
        for(let i = 0; i < visRows.length; i++){
          const cand = visRows[i];
          if(cand === dragTr) continue;
          const cInfo = curCfg.getRowInfo ? curCfg.getRowInfo(cand) : null;
          if(!cInfo || cInfo.kind !== 'folder' || !cInfo.folder) continue;
          const cf = norm(cInfo.folder);
          if(dragInfo.kind === 'folder' && isSameOrDescendant(cf, dragInfo.folder)) continue;
          const r = cand.getBoundingClientRect();
          if(r.height <= 0) continue;
          if(lastY >= r.top && lastY <= r.bottom){
            const ratio = (lastY - r.top) / r.height;
            if(ratio >= 0.25 && ratio <= 0.75){
              hitIntoTr = cand;
              hitIntoPath = cf;
            }
            break;
          }
        }

        if(hitIntoTr && hitIntoPath){
          clearRootMark();
          if(intoFolder !== hitIntoPath){
            clearIntoMarks();
            hitIntoTr.classList.add('qrf-drop-into');
            intoFolder = hitIntoPath;
            setDepthLevel(dragTr, depth(hitIntoPath) + 1);
          }
          const itemLayout = QDS.layoutPosInScroll(dragTr, scrollEl, 'y', curDelta);
          curDelta = clampedTop - itemLayout;
          dragTr.dataset.qdsDelta = String(curDelta);
          dragTr.style.transform = `translate3d(0,${curDelta}px,0)`;
          return;
        }

        clearIntoMarks();

        // 2) 边缘实时换位（越过前/后可见行中点即交换并触发 FLIP 平滑让位）。
        let prev = prevVisibleRow(dragTr);
        while(prev){
          const prevStart = QDS.layoutPosInScroll(prev, scrollEl, 'y', 0);
          const prevMid = prevStart + QDS.itemSize(prev, 'y') * 0.5;
          if(clampedTop < prevMid){
            const prevOldTop = prev.getBoundingClientRect().top;
            tbody.insertBefore(dragTr, prev);
            didMove = true;
            QDS.animateFlip(prev, 'y', prevOldTop);
            prev = prevVisibleRow(dragTr);
          } else {
            break;
          }
        }

        let next = nextVisibleRow(dragTr);
        while(next){
          const nextStart = QDS.layoutPosInScroll(next, scrollEl, 'y', 0);
          const nextMid = nextStart + QDS.itemSize(next, 'y') * 0.5;
          if(clampedBottom > nextMid){
            const nextOldTop = next.getBoundingClientRect().top;
            tbody.insertBefore(next, dragTr);
            didMove = true;
            QDS.animateFlip(next, 'y', nextOldTop);
            next = nextVisibleRow(dragTr);
          } else {
            break;
          }
        }

        // 3) 拖至容器底部空白区：移至末尾并实时落位根目录。
        const nowVis = getVisibleRows();
        const tailRow = nowVis.length ? nowVis[nowVis.length - 1] : null;
        const tailLayoutEnd = tailRow
          ? (QDS.layoutPosInScroll(tailRow, scrollEl, 'y', tailRow === dragTr ? curDelta : 0) + QDS.itemSize(tailRow, 'y'))
          : 0;
        const inBottomBlank = !!(curWrap && pointerContentY > tailLayoutEnd + 8);
        if(inBottomBlank){
          if(tailRow && tailRow !== dragTr){
            const oldTop = tailRow.getBoundingClientRect().top;
            tbody.appendChild(dragTr);
            didMove = true;
            QDS.animateFlip(tailRow, 'y', oldTop);
          }
          dropToRoot = true;
          if(curWrap) curWrap.classList.add('qrf-drop-root');
        } else {
          clearRootMark();
        }

        // 4) 跨层级缩进实时预览。
        const ctx = computeContextFromNeighbors();
        currentTargetFolder = ctx.targetFolder;
        setDepthLevel(dragTr, ctx.previewDepth);

        const itemLayout = QDS.layoutPosInScroll(dragTr, scrollEl, 'y', curDelta);
        curDelta = clampedTop - itemLayout;
        dragTr.dataset.qdsDelta = String(curDelta);
        dragTr.style.transform = `translate3d(0,${curDelta}px,0)`;
      };

      const onScroll = () => {
        if(!dragging) return;
        applyDragPos();
      };

      const onWheel = (ev) => {
        if(!dragging) return;
        if(scrollEl.scrollHeight > scrollEl.clientHeight + 1 && ev.deltaY !== 0){
          ev.preventDefault();
          scrollEl.scrollTop += ev.deltaY;
          applyDragPos();
        }
      };

      const onKeyDown = (ev) => {
        if(ev.key === 'Escape' && dragging){
          ev.preventDefault();
          ev.stopPropagation();
          ev.stopImmediatePropagation();
          finishDrag(true);
        }
      };

      const onMove = (ev) => {
        lastX = ev.clientX;
        lastY = ev.clientY;
        if(!dragging){
          if(Math.abs(ev.clientY - startY) < QDS.DEFAULT_THRESHOLD) return;
          dragging = true;
          QDS.hideTip();
          initialSnapshot = Array.from(tbody.children);
          origDepthClasses = getDepthClasses(dragTr);
          dragHeight = QDS.itemSize(dragTr, 'y');

          // 多选拖动暂隐其余已选规则行并挂载数量角标；展开文件夹拖动中临时折叠其子项。
          hiddenRows = [];
          if(dragInfo.kind === 'rule' && dragInfo.ids.length > 1){
            const idSet = new Set(dragInfo.ids);
            Array.from(tbody.children).forEach(tr => {
              if(tr === dragTr) return;
              const ri = curCfg.getRowInfo ? curCfg.getRowInfo(tr) : null;
              if(ri && ri.kind === 'rule' && idSet.has(ri.id)){
                tr.classList.add('qrf-drag-hidden');
                hiddenRows.push(tr);
              }
            });
            const nm = dragTr.querySelector('.nm');
            if(nm){
              badgeEl = document.createElement('span');
              badgeEl.className = 'qrf-drag-badge';
              badgeEl.textContent = (window.QI18N && typeof QI18N.t === 'function')
                ? QI18N.t('ms.n_items', { n: dragInfo.ids.length })
                : (dragInfo.ids.length + ' 项');
              nm.appendChild(badgeEl);
            }
          } else if(dragInfo.kind === 'folder'){
            Array.from(tbody.children).forEach(tr => {
              if(tr === dragTr) return;
              const ri = curCfg.getRowInfo ? curCfg.getRowInfo(tr) : null;
              if(!ri) return;
              const inSubtree = ri.kind === 'folder'
                ? isSameOrDescendant(ri.folder, dragInfo.folder)
                : (ri.folder && isSameOrDescendant(ri.folder, dragInfo.folder));
              if(inSubtree){
                tr.classList.add('qrf-drag-hidden');
                hiddenRows.push(tr);
              }
            });
          }

          initialVisIdx = getVisibleRows().indexOf(dragTr);
          const sr = scrollEl.getBoundingClientRect();
          const startPointerContentY = (startY - sr.top) + scrollEl.scrollTop;
          const startLayoutTop = QDS.layoutPosInScroll(dragTr, scrollEl, 'y', 0);
          grabOffsetY = Math.min(dragHeight, Math.max(0, startPointerContentY - startLayoutTop));

          tbody.classList.add('qrf-reordering');
          dragTr.classList.add('qrf-dragging');
          dragTr.style.transition = 'none';
          document.body.classList.add('qds-body-dragging');
          scrollEl.addEventListener('scroll', onScroll, { passive: true });
          window.addEventListener('wheel', onWheel, { passive: false, capture: true });
          window.addEventListener('keydown', onKeyDown, true);
        }
        ev.preventDefault();
        applyDragPos();
        scroller.nudge();
      };

      const cleanupVisuals = () => {
        clearIntoMarks();
        clearRootMark();
        if(badgeEl){ badgeEl.remove(); badgeEl = null; }
        hiddenRows.forEach(tr => tr.classList.remove('qrf-drag-hidden'));
        hiddenRows = [];
        dragTr.classList.remove('qrf-dragging');
        tbody.classList.remove('qrf-reordering');
      };

      const restoreSnapshot = () => {
        if(initialSnapshot){
          initialSnapshot.forEach(tr => {
            QDS.clearFlip(tr);
            if(tr.parentElement === tbody) tbody.appendChild(tr);
          });
        }
        restoreDepthClasses(dragTr, origDepthClasses);
      };

      const commitDrop = () => {
        const finalInto = intoFolder;
        const finalRoot = dropToRoot;
        const finalVisIdx = getVisibleRows().indexOf(dragTr);
        const aboveTr = prevVisibleRow(dragTr);
        const belowTr = nextVisibleRow(dragTr);
        const above = aboveTr && curCfg.getRowInfo ? curCfg.getRowInfo(aboveTr) : null;
        const below = belowTr && curCfg.getRowInfo ? curCfg.getRowInfo(belowTr) : null;
        const destCtx = computeContextFromNeighbors();
        const destFolder = finalInto !== null ? finalInto : (finalRoot ? '' : destCtx.targetFolder);

        cleanupVisuals();

        if(dragInfo.kind === 'rule'){
          if(finalInto !== null){
            if(curCfg.onDropRules) curCfg.onDropRules(dragInfo.ids, finalInto, null);
            return;
          }
          const folderChanged = destFolder !== dragInfo.folder || dragInfo.ids.length > 1;
          const posChanged = finalVisIdx !== initialVisIdx;
          if(!posChanged && !folderChanged) return;

          let ref = null;
          if(below && below.kind === 'rule' && norm(below.folder || '') === destFolder){
            ref = { pos: 'before', refId: below.id };
          } else if(above && above.kind === 'rule' && norm(above.folder || '') === destFolder){
            ref = { pos: 'after', refId: above.id };
          }
          if(!posChanged && !ref && destFolder === dragInfo.folder) return;
          if(curCfg.onDropRules) curCfg.onDropRules(dragInfo.ids, destFolder, ref);
          return;
        }

        if(dragInfo.kind === 'folder'){
          const origParent = parent(dragInfo.folder);
          if(finalInto !== null){
            if(finalInto === origParent || isSameOrDescendant(finalInto, dragInfo.folder)){
              restoreSnapshot();
              return;
            }
            if(curCfg.onDropFolder) curCfg.onDropFolder(dragInfo.folder, finalInto, null);
            return;
          }
          const destParent = finalRoot ? '' : destCtx.targetFolder;
          if(destParent && isSameOrDescendant(destParent, dragInfo.folder)){
            restoreSnapshot();
            return;
          }
          const parentChanged = destParent !== origParent;
          const posChanged = finalVisIdx !== initialVisIdx;
          if(!posChanged && !parentChanged){
            restoreSnapshot();
            return;
          }
          let ref = null;
          if(below && below.kind === 'folder' && parent(below.folder) === destParent){
            ref = { insertBefore: below.folder };
          } else if(above && above.kind === 'folder' && parent(above.folder) === destParent){
            ref = { insertAfter: above.folder };
          }
          if(curCfg.onDropFolder) curCfg.onDropFolder(dragInfo.folder, destParent, ref);
        }
      };

      const finishDrag = (cancelled) => {
        document.removeEventListener('pointermove', onMove, true);
        document.removeEventListener('pointerup', onUp, true);
        document.removeEventListener('pointercancel', onCancelEv, true);
        window.removeEventListener('blur', onCancelEv);
        scrollEl.removeEventListener('scroll', onScroll);
        window.removeEventListener('wheel', onWheel, true);
        window.removeEventListener('keydown', onKeyDown, true);
        scroller.stop();

        if(!dragging) return;
        dragging = false;
        document.body.classList.remove('qds-body-dragging');
        QDS.suppressNextClick(90);

        if(cancelled){
          cleanupVisuals();
          restoreSnapshot();
          dragTr.style.transition = '';
          dragTr.style.transform = '';
          delete dragTr.dataset.qdsDelta;
          return;
        }

        // 悬停文件夹中部放入时直接提交（避免先滑回原槽再跳进文件夹的错觉），其余落位走 140ms 平滑归位。
        if(intoFolder !== null){
          dragTr.style.transition = '';
          dragTr.style.transform = '';
          delete dragTr.dataset.qdsDelta;
          commitDrop();
          return;
        }

        const deltaAtDrop = curDelta;
        activeSettle = QDS.settleTransform(dragTr, deltaAtDrop, () => {
          activeSettle = null;
          commitDrop();
        });
      };

      const onUp = () => finishDrag(false);
      const onCancelEv = () => finishDrag(true);

      document.addEventListener('pointermove', onMove, true);
      document.addEventListener('pointerup', onUp, true);
      document.addEventListener('pointercancel', onCancelEv, true);
      window.addEventListener('blur', onCancelEv);
    });
  }

  // ---------- 多级导入 / 导出共享算法 ----------
  function collectExport(folders, rules, selFolders, selRuleIds, opts){
    const o = opts || {};
    const getFolder = o.getFolder || (r => norm(r && r.folder));
    const getId = o.getId || (r => r && r.id);
    const scoped = !!o.scoped;
    const allFolders = ensureAncestors(folders);
    const allRules = Array.isArray(rules) ? rules : [];
    if(!scoped){
      return { folders: allFolders, rules: allRules };
    }
    const selF = (Array.isArray(selFolders) ? selFolders : []).map(norm).filter(Boolean);
    const idSet = new Set(selRuleIds || []);
    const pickedRules = allRules.filter(r => {
      if(!r) return false;
      if(idSet.has(getId(r))) return true;
      const rf = norm(getFolder(r));
      return !!rf && selF.some(f => isSameOrDescendant(rf, f));
    });
    const usedSet = new Set();
    const markWithAncestors = (fp) => {
      const n = norm(fp);
      if(!n) return;
      ancestors(n).forEach(a => usedSet.add(a));
      usedSet.add(n);
    };
    selF.forEach(markWithAncestors);
    allFolders.forEach(fp => {
      if(selF.some(f => isSameOrDescendant(fp, f))) markWithAncestors(fp);
    });
    pickedRules.forEach(r => {
      const rf = norm(getFolder(r));
      if(rf) markWithAncestors(rf);
    });
    const outFolders = allFolders.filter(fp => usedSet.has(fp));
    return { folders: outFolders, rules: pickedRules };
  }

  // 顶层重命名并整体保持子树归属：本机已有 A 时，导入的 A 及 A/B 整体映射为 A（1）与 A（1）/B。
  function planImportFolders(existingFolders, incomingFolders, uniqNameFn){
    const uniq = typeof uniqNameFn === 'function'
      ? uniqNameFn
      : ((baseName, exists) => {
          if(!exists(baseName)) return baseName;
          let i = 1;
          while(exists(baseName + '（' + i + '）')) i++;
          return baseName + '（' + i + '）';
        });
    const existingSet = new Set(ensureAncestors(existingFolders));
    const incoming = ensureAncestors(incomingFolders);
    const rootMap = new Map();
    const pathMap = new Map();
    const added = [];

    const allocRoot = (top) => {
      if(rootMap.has(top)) return rootMap.get(top);
      const mapped = uniq(top, x => existingSet.has(x));
      rootMap.set(top, mapped);
      existingSet.add(mapped);
      return mapped;
    };

    const registerPath = (rawPath) => {
      const n = norm(rawPath);
      if(!n) return '';
      if(pathMap.has(n)) return pathMap.get(n);
      const top = n.split('/')[0];
      const mappedTop = allocRoot(top);
      const mapped = renamePrefix(n, top, mappedTop);
      const parts = mapped.split('/');
      for(let i = 1; i <= parts.length; i++){
        const seg = parts.slice(0, i).join('/');
        if(!existingSet.has(seg)){
          existingSet.add(seg);
        }
        if(added.indexOf(seg) < 0) added.push(seg);
      }
      pathMap.set(n, mapped);
      return mapped;
    };

    incoming.forEach(registerPath);
    return {
      addedFolders: added,
      mapFolder: (raw) => registerPath(raw),
    };
  }

  // ---------- 任意深度级联子菜单引擎 ----------
  let _cascadePanels = [];
  let _cascadeOpts = null;
  let _cascadeSwitchTimer = 0;
  let _cascadeBound = false;

  function _clearSwitchTimer(){
    if(_cascadeSwitchTimer){ clearTimeout(_cascadeSwitchTimer); _cascadeSwitchTimer = 0; }
  }

  function closeCascade(fromLevel){
    _clearSwitchTimer();
    const minLvl = Number(fromLevel) || 0;
    for(let i = _cascadePanels.length - 1; i >= minLvl; i--){
      const p = _cascadePanels[i];
      if(p && p.el){
        if(p.anchor && p.anchor.classList) p.anchor.classList.remove('sub-open', 'on');
        p.el.remove();
      }
      _cascadePanels.splice(i, 1);
    }
    if(!_cascadePanels.length) _cascadeOpts = null;
  }

  // 点外关闭统一交由 LAYER 模态锁负责，此处仅登记 Esc 收口以先收级联子菜单。
  function _bindCascadeGlobal(){
    if(_cascadeBound) return;
    _cascadeBound = true;
    if(window.LAYER && typeof LAYER.regEsc === 'function'){
      LAYER.regEsc({
        id: 'qrfCascadeSub',
        priority: 85,
        isOpen: () => _cascadePanels.length > 0,
        onEscape: () => closeCascade(0),
      });
    }
  }

  function _placeSubPanel(subEl, anchorEl){
    const ar = anchorEl.getBoundingClientRect();
    const sr = subEl.getBoundingClientRect();
    let left = ar.right - 2;
    if(left + sr.width > window.innerWidth - 6){
      left = Math.max(6, ar.left - sr.width + 2);
    }
    let top = ar.top - 4;
    if(top + sr.height > window.innerHeight - 6){
      top = Math.max(6, window.innerHeight - sr.height - 6);
    }
    subEl.style.left = Math.round(left) + 'px';
    subEl.style.top = Math.round(top) + 'px';
  }

  function _esc(s){
    return typeof window.esc === 'function' ? window.esc(s) : String(s == null ? '' : s);
  }

  function _panelMeta(subCls){
    if(subCls === 'md-sub'){
      return {
        cls: 'md-sub qrf-sub',
        itemCls: 'md-item',
        sepCls: 'md-sep',
        disCls: 'dis',
        tickCls: 'md-tick',
        isMd: true,
        isCol: false,
      };
    }
    if(subCls === 'colmenu'){
      return {
        cls: 'colmenu sub rwsubmenu show qrf-sub',
        itemCls: 'item',
        sepCls: 'sep',
        disCls: 'disabled',
        tickCls: 'tick',
        isMd: false,
        isCol: true,
      };
    }
    if(subCls === 'qsmenu'){
      return {
        cls: 'qsmenu rwsubmenu on qrf-sub',
        itemCls: 'mi',
        sepCls: 'sep',
        disCls: 'dis',
        tickCls: 'rwsub-chk',
        isMd: false,
        isCol: false,
      };
    }
    return {
      cls: 'bpmenu rwsubmenu show qrf-sub',
      itemCls: 'mi',
      sepCls: 'sep',
      disCls: 'dis',
      tickCls: 'rwsub-chk',
      isMd: false,
      isCol: false,
    };
  }

  function openCascadeLevel(anchorEl, nodes, level, opts){
    _bindCascadeGlobal();
    _clearSwitchTimer();
    closeCascade(level);
    _cascadeOpts = opts || _cascadeOpts || {};
    const o = _cascadeOpts;
    const locked = !!o.locked;
    const lockedWhy = o.lockedWhy || '';
    const isMove = o.mode === 'move';
    const subCls = o.menuClass || 'bpmenu';
    const meta = _panelMeta(subCls);

    const sub = document.createElement('div');
    sub.id = 'qrfSub_' + level;
    sub.className = meta.cls;
    sub.dataset.qrfLevel = String(level);
    if(meta.isMd){
      sub.style.zIndex = `calc(var(--z-popover) + ${102 + level})`;
    } else if(meta.isCol){
      sub.style.position = 'fixed';
      sub.style.zIndex = `calc(var(--z-dialog2) + ${12 + level})`;
    } else if(level > 0){
      sub.style.zIndex = `calc(var(--z-modal-top) + ${level})`;
    }

    if(!nodes || !nodes.length){
      const emptyLabel = o.emptyLabel || ((window.QI18N && QI18N.t) ? QI18N.t('rule.empty_folder') : '(Empty)');
      sub.innerHTML = meta.isMd
        ? `<div class="${meta.itemCls} ${meta.disCls}"><span class="md-lead"><span class="md-tick"></span><span>${_esc(emptyLabel)}</span></span></div>`
        : `<div class="${meta.itemCls} ${meta.disCls}"><span>${_esc(emptyLabel)}</span></div>`;
    } else {
      sub.innerHTML = nodes.map((nd, idx) => {
        if(nd.sep) return `<div class="${meta.sepCls}"></div>`;
        const isDis = locked || !!nd.disabled;
        const disCls = isDis ? (' ' + meta.disCls) : '';
        const whyText = (locked && lockedWhy) ? lockedWhy : (nd.why || '');
        const whyAttr = whyText ? ` data-why="${_esc(whyText)}"` : '';

        if(meta.isMd){
          if(nd.kind === 'folder'){
            return `<button type="button" class="${meta.itemCls} has-sub qrf-mi-folder${disCls}" data-qrf-idx="${idx}" data-qrf-folder="${_esc(nd.path)}"${whyAttr}>` +
              `<span class="md-lead"><span class="md-tick"></span><span>${_esc(nd.name)}</span></span>` +
              `<span class="md-tail"><span class="chev">›</span></span>` +
            `</button>`;
          }
          return `<button type="button" class="${meta.itemCls}${disCls}" data-qrf-idx="${idx}" data-qrf-rule="${_esc(nd.id)}"${whyAttr}>` +
            `<span class="md-lead"><span class="md-tick">${nd.enabled ? '✓' : ''}</span><span>${_esc(nd.name)}</span></span>` +
          `</button>`;
        }

        if(isMove){
          if(nd.kind === 'folder'){
            return `<div class="${meta.itemCls} qrf-mi-folder${disCls}" data-qrf-idx="${idx}" data-qrf-folder="${_esc(nd.path)}"${whyAttr}>` +
              `<span class="rwsub-name">${_esc(nd.name)}</span>` +
              `<span class="chev">›</span>` +
            `</div>`;
          }
          return `<div class="${meta.itemCls}${disCls}" data-qrf-idx="${idx}"${whyAttr}>` +
            `<span class="rwsub-name">${_esc(nd.label || nd.name)}</span>` +
          `</div>`;
        }

        if(nd.kind === 'folder'){
          return `<div class="${meta.itemCls} qrf-mi-folder${disCls}" data-qrf-idx="${idx}" data-qrf-folder="${_esc(nd.path)}"${whyAttr}>` +
            `<span class="${meta.tickCls}"></span>` +
            `<span class="rwsub-name">${_esc(nd.name)}</span>` +
            `<span class="chev">›</span>` +
          `</div>`;
        }
        if(nd.kind === 'action'){
          return `<div class="${meta.itemCls}${disCls}" data-qrf-idx="${idx}"${whyAttr}>` +
            `<span class="${meta.tickCls}">${nd.checked ? '✓' : ''}</span>` +
            `<span class="rwsub-name">${_esc(nd.label || nd.name)}</span>` +
          `</div>`;
        }
        return `<div class="${meta.itemCls}${disCls}" data-qrf-idx="${idx}" data-qrf-rule="${_esc(nd.id)}"${whyAttr}>` +
          `<span class="${meta.tickCls}">${nd.enabled ? '✓' : ''}</span>` +
          `<span class="rwsub-name">${_esc(nd.name)}</span>` +
        `</div>`;
      }).join('');
    }

    document.body.appendChild(sub);
    if(anchorEl && anchorEl.classList){
      anchorEl.classList.add(meta.isMd ? 'on' : 'sub-open');
    }
    _placeSubPanel(sub, anchorEl);
    _cascadePanels[level] = { el: sub, anchor: anchorEl, nodes, meta };
    if(window.LAYER && typeof LAYER.sync === 'function'){
      try{ LAYER.sync(); }catch(_e){}
    }

    sub.addEventListener('mouseenter', () => _clearSwitchTimer());

    sub.querySelectorAll('[data-qrf-idx]').forEach(mi => {
      const idx = Number(mi.getAttribute('data-qrf-idx'));
      const nd = nodes[idx];
      if(!nd) return;
      mi.addEventListener('mouseenter', () => {
        _clearSwitchTimer();
        if(nd.kind === 'folder' && !locked && !nd.disabled){
          const curChild = _cascadePanels[level + 1];
          if(curChild && curChild.anchor === mi) return;
          openCascadeLevel(mi, nd.children || [], level + 1, o);
        } else if(_cascadePanels.length > level + 1){
          // 短延时关闭下级面板，避免鼠标斜向移入已展开子菜单时划过兄弟行导致误关。
          _cascadeSwitchTimer = setTimeout(() => {
            if(!mi.matches(':hover')) return;
            closeCascade(level + 1);
          }, 140);
        }
      });
      mi.addEventListener('click', async (e) => {
        e.stopPropagation();
        if(mi.classList.contains(meta.disCls)){
          if(mi.dataset.why && typeof window.toast === 'function') window.toast(mi.dataset.why);
          return;
        }
        if(nd.kind === 'folder'){
          if(isMove){
            if(nd.alreadyHere){
              if(nd.why && typeof window.toast === 'function') window.toast(nd.why);
              return;
            }
            if(typeof o.onMoveToFolder === 'function') await o.onMoveToFolder(nd.path);
            else if(typeof o.onToggleFolder === 'function') await o.onToggleFolder(nd.path, true);
            return;
          }
          // 规则树菜单中点击文件夹仅保持/展开子菜单，避免误触开关整组规则。
          if(!locked && !nd.disabled){
            openCascadeLevel(mi, nd.children || [], level + 1, o);
          }
          return;
        }
        if(nd.kind === 'action'){
          if(typeof o.onAction === 'function') await o.onAction(nd);
          if(nd.closeOnClick !== false) closeCascade(0);
          return;
        }
        if(nd.kind === 'rule'){
          if(typeof o.onToggleRule === 'function'){
            const res = await o.onToggleRule(nd, mi);
            if(typeof res === 'boolean'){
              nd.enabled = res;
            } else if(nd.rule && typeof nd.rule.enabled === 'boolean'){
              nd.enabled = nd.rule.enabled;
            } else {
              nd.enabled = !nd.enabled;
            }
            const tk = mi.querySelector('.' + meta.tickCls);
            if(tk) tk.textContent = nd.enabled ? '✓' : '';
          }
        }
      });
    });
  }

  function syncCascadeRules(opts){
    if(!_cascadePanels.length) return;
    const o = opts || {};
    if(o.locked){
      closeCascade(0);
      return;
    }
    const isEnabledById = typeof o.isEnabledById === 'function' ? o.isEnabledById : null;
    _cascadePanels.forEach(p => {
      if(!p || !p.el || !p.el.isConnected) return;
      const meta = p.meta;
      p.el.querySelectorAll('[data-qrf-rule]').forEach(mi => {
        const rid = mi.getAttribute('data-qrf-rule') || '';
        const idx = Number(mi.getAttribute('data-qrf-idx'));
        const nd = p.nodes && p.nodes[idx];
        mi.classList.remove(meta.disCls);
        mi.removeAttribute('data-why');
        if(isEnabledById){
          const on = isEnabledById(rid);
          if(typeof on === 'boolean'){
            if(nd) nd.enabled = on;
            const tk = mi.querySelector('.' + meta.tickCls);
            if(tk) tk.textContent = on ? '✓' : '';
          }
        }
      });
    });
  }

  function buildRuleTreeMenu(folders, rules, opts){
    const o = opts || {};
    const getFolder = o.getFolder || (r => norm(r && r.folder));
    const getId = o.getId || (r => r && r.id);
    const getName = o.getName || ((r, i) => (r && (r.name || r.urlPattern)) || ('#' + (i + 1)));
    const isEnabled = o.isEnabled || (r => r && r.enabled !== false);
    const { roots, rootRules } = buildTreeNodes(folders, rules, { getFolder });

    function convertFolder(nd){
      const children = [];
      let total = 0;
      let enabled = 0;
      nd.children.forEach(ch => {
        const subNd = convertFolder(ch);
        children.push(subNd);
        total += subNd._total;
        enabled += subNd._enabled;
      });
      nd.rules.forEach((r, idx) => {
        const on = !!isEnabled(r);
        total++;
        if(on) enabled++;
        children.push({
          kind: 'rule',
          id: getId(r),
          rule: r,
          name: getName(r, idx),
          enabled: on,
        });
      });
      const checkState = total === 0 ? 'none' : (enabled === total ? 'all' : (enabled === 0 ? 'none' : 'some'));
      return {
        kind: 'folder',
        path: nd.path,
        name: nd.name,
        checkState,
        _total: total,
        _enabled: enabled,
        children,
      };
    }

    const out = roots.map(convertFolder);
    rootRules.forEach((r, idx) => {
      out.push({
        kind: 'rule',
        id: getId(r),
        rule: r,
        name: getName(r, idx),
        enabled: !!isEnabled(r),
      });
    });
    return out;
  }

  function buildMoveTargetMenu(folders, excludePaths, opts){
    const o = opts || {};
    const list = ensureAncestors(folders);
    const excludes = Array.isArray(excludePaths) ? excludePaths.map(norm).filter(Boolean) : [];
    const curFolder = o.currentFolder !== undefined && o.currentFolder !== null ? norm(o.currentFolder) : null;
    const isInDest = typeof o.isInDest === 'function'
      ? o.isInDest
      : (dest => curFolder !== null && curFolder === norm(dest));
    const whyInDest = typeof o.whyInDest === 'function' ? o.whyInDest : (() => '');
    const rootLabel = o.rootLabel || ((window.QI18N && QI18N.t) ? QI18N.t('rl.move_to_root') : 'Root');

    const validFolders = list.filter(fp => !excludes.some(ex => isSameOrDescendant(fp, ex)));
    const { roots } = buildTreeNodes(validFolders, [], {});

    function toMoveNode(nd){
      const children = nd.children.map(toMoveNode);
      const inCur = !!isInDest(nd.path);
      const why = inCur ? whyInDest(nd.path) : '';
      // 无子目录的叶子文件夹不显示 › 箭头，点击直接移入；若已在目标中则整行置灰并提示原因。
      if(!children.length){
        return {
          kind: 'action',
          path: nd.path,
          label: nd.name,
          name: nd.name,
          disabled: inCur,
          why,
        };
      }
      // 有子目录的文件夹保持可悬停展开下级，仅在点击本体且已在其中时弹提示。
      return {
        kind: 'folder',
        path: nd.path,
        name: nd.name,
        alreadyHere: inCur,
        why,
        children,
      };
    }

    const rootInCur = !!isInDest('');
    const items = [{
      kind: 'action',
      label: rootLabel,
      path: '',
      disabled: rootInCur,
      why: rootInCur ? whyInDest('') : '',
    }];
    if(roots.length){
      items.push({ sep: true });
      roots.forEach(r => items.push(toMoveNode(r)));
    } else if(o.emptyFoldersLabel){
      items.push({
        kind: 'action',
        label: o.emptyFoldersLabel,
        disabled: true,
        why: o.emptyFoldersWhy || '',
      });
    }
    return items;
  }

  return {
    norm,
    validateSegment,
    parent,
    base,
    depth,
    join,
    ancestors,
    isSameOrDescendant,
    indentPx,
    depthClass,
    ensureAncestors,
    renamePrefix,
    subtreeCheckState,
    buildTreeNodes,
    flattenTree,
    addFolder,
    renameFolder,
    deleteFolderSummary,
    deleteFolder,
    deleteSelection,
    moveFolder,
    reorderSiblingFolder,
    moveRules,
    toggleFolderRules,
    formatFolderOptions,
    collectExport,
    planImportFolders,
    bindTableDrag,
    buildRuleTreeMenu,
    buildMoveTargetMenu,
    cascade: {
      open: openCascadeLevel,
      close: closeCascade,
      syncRules: syncCascadeRules,
      isOpen: () => _cascadePanels.length > 0,
    },
  };
})();
