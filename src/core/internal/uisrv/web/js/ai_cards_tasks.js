/* ==================== /ai 历史回看面板====================
   后端：GET /api/ai/history?date=YYYY-MM-DD → {dates:[…], date, records:[{ts,conversationId,
   flowIds,question,answer,tools}], enabled}；DELETE /api/ai/history?date=… （date=all/不带 = 全清）。
   ⚠ DELETE 也过 csrfGuard ⇒ 必须带 Content-Type: application/json。
   enabled=false（设置 → AI 的「对话历史」没开）时不落盘，但**已有记录照旧可看**，只多一行灰字提示。 */
const aiHistS = { open: false, date: '', dates: [], records: [], enabled: true, expanded: '' };

/* ---------- ：模型条目 / 记忆 / 浮层 / 空态 / 摘要 ---------- */
const AI_LAST_MODEL_KEY = 'qing.ai.lastModel';
const AI_EFFORT_KEY = 'qing.ai.effort';
function aiLSGet(k, def){ try{ const s = localStorage.getItem(k); return s == null ? def : JSON.parse(s); }catch(e){ return def; } }
function aiLSSet(k, v){ try{ localStorage.setItem(k, JSON.stringify(v)); }catch(e){} }
function aiModelKey(pid, m){ return String(pid || '') + '\u0000' + String(m || ''); }
function aiEntryCurrent(){
  const list = aiS.entries || [];
  for(let i = 0; i < list.length; i++){ if(list[i].profileId === aiS.profileId && list[i].model === aiS.model) return list[i]; }
  return null;
}
function aiApplyEntry(e, remember){
  if(!e) return;
  aiS.profileId = e.profileId; aiS.model = e.model;
  aiSyncModelBtn();
  if(remember !== false) aiLSSet(AI_LAST_MODEL_KEY, {profileId: e.profileId, model: e.model});
}
function aiSyncModelBtn(){
  const nm = document.getElementById('aiModelName');
  if(nm) nm.textContent = aiS.model || QI18N.t('aic.no_model_cfg');
  const cur = aiEntryCurrent();
  const btn = document.getElementById('aiModelBtn');
  if(btn){
    btn.removeAttribute('title');
    btn.setAttribute('data-tip', cur ? (cur.model + ' · ' + cur.profileName) : QI18N.t('aic.pick_model'));
  }
  // 原生标题栏副标题（壳读的是 #aiModel，这里直接同步更即时）
  const sub = document.querySelector('#childTitleBar .ctb-sub');
  if(sub) sub.textContent = aiS.model || '';
}
function aiEffortAll(){ return aiLSGet(AI_EFFORT_KEY, {}) || {}; }
function aiEffortGet(pid, model){ const m = aiEffortAll(); return String(m[aiModelKey(pid, model)] || ''); }
function aiEffortSet(pid, model, v){
  const m = aiEffortAll(); const k = aiModelKey(pid, model);
  if(v) m[k] = v; else delete m[k];
  aiLSSet(AI_EFFORT_KEY, m);
}
// 上游模型：按接入点缓存 + inflight 防重；返回结构化结果由调用方决定汇总提示。
const _aiModelInflight = {};
const _aiModelBtnState = {};
const _aiModelAllState = { status: 'idle', timer: 0 };

function aiModelProfileById(pid){
  return (aiS.cfgProfiles || []).filter(function(x){ return x && x.id === pid; })[0] || null;
}
function aiModelCountAddable(pid, models){
  const p = aiModelProfileById(pid);
  const configured = (p && p.models && p.models.length) ? p.models : (p && p.model ? [p.model] : []);
  const set = new Set(configured);
  let addable = 0;
  (models || []).forEach(function(mi){
    if(mi && mi.id && !set.has(mi.id)) addable++;
  });
  return addable;
}
function aiSetModelBtnState(pid, status){
  const st = _aiModelBtnState[pid] || (_aiModelBtnState[pid] = { status: 'idle', timer: 0 });
  if(st.timer){ clearTimeout(st.timer); st.timer = 0; }
  st.status = status;
  if(status === 'ok' || status === 'err'){
    st.timer = setTimeout(function(){
      st.timer = 0;
      if(st.status === status){
        st.status = 'idle';
        const pop = document.getElementById('aiModelPop');
        if(pop && !pop.hidden) aiModelPopRender();
      }
    }, status === 'ok' ? 1500 : 1800);
  }
}
function aiSyncRefreshAllBtn(){
  const btn = document.getElementById('aiModelRefresh');
  if(!btn) return;
  const st = _aiModelAllState.status;
  btn.disabled = (st === 'loading');
  btn.classList.toggle('is-loading', st === 'loading');
  btn.classList.toggle('is-ok', st === 'ok');
  btn.classList.toggle('is-err', st === 'err');
  const tip = (st === 'loading') ? QI18N.t('aic.refreshing_upstream') : QI18N.t('htmlui.ai_refresh_models_tip');
  btn.removeAttribute('title');
  btn.dataset.tip = tip;
  btn.setAttribute('aria-label', tip);
  if(st === 'ok'){
    btn.innerHTML = (typeof qSvg === 'function') ? qSvg('ui_check', 'amp-ref-ico', 'aria-hidden="true"') : '✓';
  }else if(st === 'err'){
    btn.textContent = '✕';
  }else{
    btn.innerHTML = (typeof qSvg === 'function') ? qSvg('ic_action_refresh', 'amp-ref-ico', 'aria-hidden="true"') : '⟳';
  }
}
function aiSetRefreshAllState(status){
  if(_aiModelAllState.timer){ clearTimeout(_aiModelAllState.timer); _aiModelAllState.timer = 0; }
  _aiModelAllState.status = status;
  aiSyncRefreshAllBtn();
  if(status === 'ok' || status === 'err'){
    _aiModelAllState.timer = setTimeout(function(){
      _aiModelAllState.timer = 0;
      if(_aiModelAllState.status === status){
        _aiModelAllState.status = 'idle';
        aiSyncRefreshAllBtn();
      }
    }, status === 'ok' ? 1500 : 1800);
  }
}
async function aiModelFetchUpstream(pid, force){
  if(!pid) return { ok: false, pid: '', name: '', total: 0, added: 0, error: '' };
  const p = aiModelProfileById(pid);
  const name = (p && (p.name || p.id)) || pid;
  if(!force && Array.isArray(aiS.modelsMeta[pid])){
    const cached = aiS.modelsMeta[pid];
    return { ok: true, pid: pid, name: name, total: cached.length, added: aiModelCountAddable(pid, cached), error: '', cached: true };
  }
  if(_aiModelInflight[pid]) return _aiModelInflight[pid];
  const req = (async function(){
    try{
      const r = await fetch(CORE + '/api/ai/models', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({profileId: pid})
      });
      if(!r.ok) throw new Error((await r.text()) || ('HTTP ' + r.status));
      const j = await r.json();
      const models = (j && j.models) || [];
      aiS.modelsMeta[pid] = models;
      return { ok: true, pid: pid, name: name, total: models.length, added: aiModelCountAddable(pid, models), error: '' };
    }catch(e){
      aiS.modelsMeta[pid] = aiS.modelsMeta[pid] || [];
      const msg = String((e && e.message) || e || '').trim();
      return { ok: false, pid: pid, name: name, total: 0, added: 0, error: msg };
    }finally{
      delete _aiModelInflight[pid];
    }
  })();
  _aiModelInflight[pid] = req;
  return req;
}
async function aiModelRefreshSingle(pid){
  if(!pid) return;
  const cur = _aiModelBtnState[pid];
  if(cur && cur.status === 'loading') return;
  aiSetModelBtnState(pid, 'loading');
  aiModelPopRender();
  const res = await aiModelFetchUpstream(pid, true);
  aiSetModelBtnState(pid, res.ok ? 'ok' : 'err');
  aiModelPopRender();
  aiFillEfforts();
  try{
    if(res.ok){
      toast(res.added > 0
        ? QI18N.t('aic.upstream_refreshed_new', { total: res.total, added: res.added })
        : QI18N.t('aic.upstream_refreshed_latest', { total: res.total }));
    }else{
      toast(QI18N.t('aic.upstream_refresh_ep_fail', { name: res.name || pid, msg: res.error || '' }));
    }
  }catch(_e){}
}
function aiModelCtxLabel(n){
  const v = Number(n) || 0;
  if(v >= 1000000) return (Math.round(v / 100000) / 10) + 'M';
  if(v >= 1000) return Math.round(v / 1000) + 'K';
  return String(v || '');
}
function aiFillAddProfileSel(cfg){
  const sel = document.getElementById('aiModelAddPf'); if(!sel) return;
  const profs = ((cfg && cfg.profiles) || aiS.cfgProfiles || []);
  sel.innerHTML = '';
  profs.forEach(function(p){
    const o = document.createElement('option'); o.value = p.id; o.textContent = p.name || p.id;
    sel.appendChild(o);
  });
  if(aiS.profileId && profs.some(function(p){ return p.id === aiS.profileId; })) sel.value = aiS.profileId;
}
var _aiModelHi = -1;
function aiModelClosed(){
  const pop = document.getElementById('aiModelPop'), btn = document.getElementById('aiModelBtn');
  const search = document.getElementById('aiModelSearch');
  if(pop) pop.hidden = true;
  if(btn) btn.setAttribute('aria-expanded', 'false');
  if(search) search.removeAttribute('aria-activedescendant');
  _aiModelHi = -1;
}
function aiModelPopOpen(force, restore){
  const pop = document.getElementById('aiModelPop'); if(!pop) return;
  const want = (typeof force === 'boolean') ? force : pop.hidden;
  const btn = document.getElementById('aiModelBtn'), search = document.getElementById('aiModelSearch');
  if(!want){
    if(window.LAYER) LAYER.closeById('qselPop');
    if(!window.LAYER || !LAYER.closeById('aiModelPop')) aiModelClosed();
    if(restore && btn) btn.focus();
    return;
  }
  if(search) search.value = '';
  aiModelPopRender();
  pop.hidden = false;
  if(btn) btn.setAttribute('aria-expanded', 'true');
  if(window.LAYER) LAYER.sync();
  if(search) search.focus();
}
function aiModelSearchKey(e){
  if(e.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey || e.altKey) return;
  const body = document.getElementById('aiModelBody');
  const rows = body ? Array.from(body.querySelectorAll('.amp-item')) : [];
  if(e.key === 'ArrowDown' || e.key === 'ArrowUp'){
    e.preventDefault(); e.stopPropagation();
    const indices = rows.map(function(_, i){ return i; });
    _aiModelHi = qpickMove(indices, _aiModelHi, e.key);
    aiModelHighlight(rows);
  }else if(e.key === 'Enter' && _aiModelHi >= 0 && rows[_aiModelHi]){
    e.preventDefault(); e.stopPropagation(); rows[_aiModelHi].click();
  }
}
function aiModelHighlight(rows){
  const search = document.getElementById('aiModelSearch');
  rows.forEach(function(row, i){ row.classList.toggle('hi', i === _aiModelHi); });
  if(search){
    search.removeAttribute('aria-activedescendant');
  }
  if(_aiModelHi >= 0 && rows[_aiModelHi]){ rows[_aiModelHi].scrollIntoView({block:'nearest'}); rows[_aiModelHi].focus(); }
}
function aiModelPopRender(){
  const body = document.getElementById('aiModelBody'); if(!body) return;
  const q = String((document.getElementById('aiModelSearch') || {}).value || '').trim().toLowerCase();
  _aiModelHi = -1;
  const search = document.getElementById('aiModelSearch'); if(search) search.removeAttribute('aria-activedescendant');
  body.innerHTML = '';
  const profs = (aiS.cfgProfiles || []).slice();
  if(!profs.length){
    body.appendChild(aiEl('div', 'amp-empty', QI18N.t('ais.ep_empty')));
    return;
  }
  let shown = 0;
  profs.forEach(function(p){
    const ms = (p.models && p.models.length) ? p.models : (p.model ? [p.model] : []);
    const rows = ms.filter(function(m){
      return !q || String(m).toLowerCase().indexOf(q) >= 0 || String(p.name || p.id).toLowerCase().indexOf(q) >= 0;
    });
    const meta = aiS.modelsMeta[p.id] || [];
    const up = meta.filter(function(mi){
      if(!mi || ms.indexOf(mi.id) >= 0) return false;
      return !q || String(mi.id).toLowerCase().indexOf(q) >= 0;
    });
    if(!rows.length && !up.length && q) return;
    shown++;
    const g = aiEl('div', 'amp-group');
    const hd = aiEl('div', 'amp-ghead');
    hd.appendChild(aiEl('span', 'nm', p.name || p.id));
    hd.appendChild(aiEl('span', '', String(p.baseUrl || '').replace(/^https?:\/\//, '')));
    hd.appendChild(aiEl('span', 'sp'));
    const bst = (_aiModelBtnState[p.id] && _aiModelBtnState[p.id].status) || 'idle';
    const baseTxt = QI18N.t(Array.isArray(aiS.modelsMeta[p.id]) ? 'aic.refresh_upstream' : 'aic.pull_upstream');
    const bUp = aiEl('button', 'amp-gact');
    bUp.type = 'button';
    bUp.disabled = (bst === 'loading');
    bUp.classList.toggle('is-loading', bst === 'loading');
    bUp.classList.toggle('is-ok', bst === 'ok');
    bUp.classList.toggle('is-err', bst === 'err');
    if(bst === 'loading'){
      bUp.innerHTML = ((typeof qSvg === 'function') ? qSvg('ic_action_refresh', 'amp-gact-ico', 'aria-hidden="true"') : '') +
        '<span>' + qEsc(QI18N.t('aic.refreshing_upstream')) + '</span>';
    }else if(bst === 'ok'){
      bUp.innerHTML = ((typeof qSvg === 'function') ? qSvg('ui_check', 'amp-gact-ico', 'aria-hidden="true"') : '✓ ') +
        '<span>' + qEsc(baseTxt) + '</span>';
    }else if(bst === 'err'){
      bUp.textContent = '✕ ' + baseTxt;
    }else{
      bUp.textContent = baseTxt;
    }
    bUp.onclick = function(ev){
      ev.stopPropagation();
      aiModelRefreshSingle(p.id);
    };
    hd.appendChild(bUp);
    g.appendChild(hd);
    rows.forEach(function(m){
      const it = aiEl('button', 'amp-item'); it.type = 'button';
      it.id = 'ai-model-option-' + body.querySelectorAll('.amp-item').length + '-' + g.querySelectorAll('.amp-item').length;
      it.addEventListener('keydown', aiModelSearchKey);
      const cur = (aiS.profileId === p.id && aiS.model === m);
      it.appendChild(aiEl('span', 'ck', cur ? '✓' : ''));
      it.appendChild(aiEl('span', 'nm', m));
      const info = meta.filter(function(x){ return x && x.id === m; })[0];
      const visCap = aiResolveModelSupportsImages(p.id, m, info);
      if(info){
        if(info.contextLength) it.appendChild(aiEl('span', 'tag', aiModelCtxLabel(info.contextLength)));
        if(info.supportsReasoning) it.appendChild(aiEl('span', 'tag', QI18N.t('aic.tag_reasoning')));
      }
      if(visCap === true) it.appendChild(aiEl('span', 'tag', QI18N.t('aic.tag_image')));
      it.onclick = function(){
        aiApplyEntry({key: aiModelKey(p.id, m), profileId: p.id, profileName: p.name || p.id, baseUrl: p.baseUrl || '', model: m});
        aiFillEfforts();
        aiModelPopOpen(false, true);
      };
      g.appendChild(it);
    });
    if(up.length){
      const sub = aiEl('div', 'amp-sub');
      up.forEach(function(mi){
        const b = aiEl('button', 'amp-additem', '+ ' + (mi.name && mi.name !== mi.id ? mi.name : mi.id));
        b.type = 'button';
        b.onclick = function(ev){ ev.stopPropagation(); aiModelAddToProfile(p.id, [mi.id]).then(function(){ aiModelPopRender(); }); };
        sub.appendChild(b);
      });
      if(up.length > 1){
        const all = aiEl('button', 'amp-additem', QI18N.t('aic.add_all'));
        all.type = 'button';
        all.onclick = function(ev){ ev.stopPropagation(); aiModelAddAll(p.id, up.map(function(x){ return x.id; })); };
        sub.appendChild(all);
      }
      g.appendChild(sub);
    }
    body.appendChild(g);
  });
  if(!shown) body.appendChild(aiEl('div', 'amp-empty', QI18N.t('aic.no_matching_model')));
}
async function aiModelAddToProfile(pid, models){
  const arr = (Array.isArray(models) ? models : [models]).map(function(s){ return String(s || '').trim(); }).filter(Boolean);
  if(!pid || !arr.length) return false;
  try{
    const r = await fetch(CORE + '/api/ai/profile/models', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({profileId: pid, add: arr})
    });
    if(!r.ok) throw new Error((await r.text()) || ('HTTP ' + r.status));
    const j = await r.json();
    const cfg = (j && j.config) || {};
    aiS.cfgProfiles = (cfg.profiles || []).slice();
    aiFillModels(cfg, {keep: true});
    return true;
  }catch(e){
    try{ toast(QI18N.t('aic.add_model_fail', { msg: (e && e.message) || e })); }catch(_){}
    return false;
  }
}
async function aiModelAddAll(pid, ids){
  const p = (aiS.cfgProfiles || []).filter(function(x){ return x.id === pid; })[0] || {};
  const ok = await openConfirm({text: QI18N.t('aic.add_n_models_cfm', { n: ids.length, name: p.name || pid }), okText: QI18N.t('aic.add_btn')});
  if(!ok) return;
  if(await aiModelAddToProfile(pid, ids)) aiModelPopRender();
}
async function aiModelAddManual(){
  const sel = document.getElementById('aiModelAddPf');
  const inp = document.getElementById('aiModelAddInput');
  const pid = sel ? sel.value : aiS.profileId;
  const m = inp ? String(inp.value || '').trim() : '';
  if(!m) return;
  if(!pid){ try{ toast(QI18N.t('aic.add_ep_first')); }catch(e){} return; }
  if(await aiModelAddToProfile(pid, [m])){
    if(inp) inp.value = '';
    aiModelPopRender();
  }
}
async function aiModelRefreshAll(){
  if(_aiModelAllState.status === 'loading') return;
  const profs = (aiS.cfgProfiles || []).slice();
  if(!profs.length){
    try{ toast(QI18N.t('aic.upstream_refresh_empty')); }catch(_e){}
    return;
  }
  aiSetRefreshAllState('loading');
  profs.forEach(function(p){ aiSetModelBtnState(p.id, 'loading'); });
  aiModelPopRender();
  const results = await Promise.all(profs.map(function(p){ return aiModelFetchUpstream(p.id, true); }));
  let okCount = 0, totalModels = 0, totalAdded = 0;
  const failedNames = [];
  results.forEach(function(res){
    aiSetModelBtnState(res.pid, res.ok ? 'ok' : 'err');
    if(res.ok){
      okCount++;
      totalModels += res.total;
      totalAdded += res.added;
    }else{
      failedNames.push(res.name || res.pid);
    }
  });
  aiSetRefreshAllState(failedNames.length ? 'err' : 'ok');
  aiModelPopRender();
  aiFillEfforts();
  try{
    if(!failedNames.length){
      toast(totalAdded > 0
        ? QI18N.t('aic.upstream_refreshed_new', { total: totalModels, added: totalAdded })
        : QI18N.t('aic.upstream_refreshed_latest', { total: totalModels }));
    }else if(okCount > 0){
      toast(QI18N.t('aic.upstream_refresh_partial', { ok: okCount, total: results.length, failed: failedNames.join('、') }));
    }else{
      toast(QI18N.t('aic.upstream_refresh_all_fail', { failed: failedNames.join('、') }));
    }
  }catch(_e){}
}
function aiTemplateApply(t){
  const inp = document.getElementById('aiInput');
  if(inp){ inp.value = t.prompt || ''; try{ inp.focus(); }catch(e){} aiAutoGrow(); }
  if(typeof aiSyncSendControls === 'function') aiSyncSendControls();
  if(!window.LAYER || !LAYER.closeById('aiPlusMenu')){
    const menu = document.getElementById('aiPlusMenu'); if(menu) menu.hidden = true;
    const btn = document.getElementById('aiPlusBtn'); if(btn) btn.setAttribute('aria-expanded', 'false');
    if(window.LAYER && LAYER.sync) LAYER.sync();
  }
  aiModelPopOpen(false);
}
function aiMaybeEmpty(){
  const chat = document.getElementById('aiChat'), empty = document.getElementById('aiEmpty');
  if(!chat || !empty) return;
  const has = !!chat.querySelector('.ai-msg, .ai-turn, .ai-tl, .ai-plan, .ai-appr');
  empty.hidden = has;
  if(has) return;
  const n = aiS.flowIds.length;
  const noModel = !(aiS.entries || []).length;
  const t = document.getElementById('aiEmptyText');
  if(t) t.textContent = noModel ? QI18N.t('aic.no_usable_model') : (n ? QI18N.t('aic.selected_n_flows', { n }) : QI18N.t('aic.ask_hint'));
  const box = document.getElementById('aiEmptyTpls');
  if(!box) return;
  box.innerHTML = '';
  if(noModel){
    const b = aiEl('button', 'ai-tpl', QI18N.t('aic.go_settings')); b.type = 'button';
    b.onclick = function(){ aiSettingsOpen('models'); };
    box.appendChild(b);
    return;
  }
  (aiS.templates || []).slice(0, 3).forEach(function(tp){
    const b = aiEl('button', 'ai-tpl', tp.label || tp.id || QI18N.t('aic.tpl_fallback'));
    b.type = 'button';
    if(tp.prompt) b.setAttribute('data-tip', tp.prompt);
    b.onclick = function(){ aiTemplateApply(tp); };
    box.appendChild(b);
  });
}
function aiCtxToggle(force){
  const l = document.getElementById('aiCtxList'); if(!l) return;
  const want = (typeof force === 'boolean') ? force : l.hidden;
  l.hidden = !want;
  const btn = document.getElementById('aiCtxBtn');
  if(btn) btn.setAttribute('aria-expanded', want ? 'true' : 'false');
  if(window.LAYER && LAYER.sync) LAYER.sync();
}
async function aiNewChat(projectId){
  if(typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.createNew){
    return await AISIDEBAR.createNew(projectId);
  }
  if(aiS.queue && aiS.queue.length){
    const ok = await openConfirm({
      text: QI18N.t('aic.new_chat_queue_cfm', { n: aiS.queue.length }),
      okText: QI18N.t('aic.new_chat_btn')
    });
    if(!ok) return;
    aiS.queue = [];
    aiS.pendingInterrupt = null;
    if(typeof aiRenderQueue === 'function') aiRenderQueue();
  }
  const chat = document.getElementById('aiChat');
  if(chat){
    Array.prototype.slice.call(chat.children).forEach(function(c){
      if(c.id !== 'aiEmpty') chat.removeChild(c);
    });
  }
  aiS.conversationId = 'conv-' + Date.now();
  aiS.ctxDirty = true;
  aiS.images = []; aiImageClear();
  const usage = document.getElementById('aiUsage'); if(usage) usage.textContent = '';
  aiSetStatus(QI18N.t('aic.ready'));
  _aiFollow = true;
  aiMaybeEmpty();
  aiScroll(true);
  const inp = document.getElementById('aiInput'); if(inp){ inp.value = ''; aiAutoGrow(); try{ inp.focus(); }catch(e){} }
  if(typeof aiSyncSendControls === 'function') aiSyncSendControls();
}
const AI_SET_PANE_MAP = {
  models: '#setAiPaneModels',
  chat:   '#setAiPaneChat',
  skills: '#setAiPaneSkills',
  guard:  '#setAiPaneGuard',
  search: '#setAiPaneSearch',
  tasks:  '#setAiPaneTasks',
  mcp:    '#setAiPaneMcp'
};
async function aiSettingsGuardDirty(reasonText, okText){
  if(typeof setAiEditorDirty === 'function' && setAiEditorDirty()){
    const ok = await openConfirm({ text: reasonText, okText: okText });
    if(!ok) return false;
    if(typeof setAiCloseEditor === 'function') setAiCloseEditor();
  }
  if(typeof setAiTaskEditorDirty === 'function' && setAiTaskEditorDirty()){
    const ok = await openConfirm({ text: reasonText, okText: okText });
    if(!ok) return false;
    if(typeof setAiTaskCloseEditor === 'function') setAiTaskCloseEditor();
  }
  return true;
}
function aiSettingsSyncQselIn(scope){
  if(!scope) return;
  try{ if(typeof qsEnhance === 'function') qsEnhance(scope); }catch(e){}
  if(typeof qsSyncEl === 'function'){
    scope.querySelectorAll('select[data-qsel]').forEach(function(sel){
      try{ qsSyncEl(sel); }catch(e){}
    });
  }
}
async function aiSettingsOpen(section){
  const key = (typeof section === 'string' && AI_SET_PANE_MAP[section]) ? section : 'models';
  const paneSel = AI_SET_PANE_MAP[key];
  if(typeof SETTINGS_WIN !== 'undefined' && SETTINGS_WIN){
    if(typeof setNavSwitch === 'function') await setNavSwitch('ai-' + key, { expandParent: true });
    return true;
  }
  try{
    if(typeof pushSettingsGoto === 'function') pushSettingsGoto(paneSel);
  }catch(e){}
  if(typeof openSettingsWindowIfSupported === 'function'){
    return await openSettingsWindowIfSupported();
  }
  if(typeof toast === 'function') toast(QI18N.t('aic.settings_desktop_only'));
  return false;
}
function aiAutoGrow(){
  const inp = document.getElementById('aiInput'); if(!inp) return;
  inp.style.height = 'auto';
  inp.style.height = Math.min(inp.scrollHeight, 200) + 'px';
}
async function aiHistDeleteOne(r){
  const id = String((r && (r.id || r.ts)) || '');
  if(!id) return;
  const ok = await openConfirm({text: QI18N.t('aic.del_hist_cfm'), okText: QI18N.t('common.delete')});
  if(!ok) return;
  const day = aiHistS.date || aiHistTodayISO();
  aiHistNote(QI18N.t('ais.deleting'), false);
  try{
    const res = await fetch(CORE + '/api/ai/history?date=' + encodeURIComponent(day) + '&id=' + encodeURIComponent(id), {
      method: 'DELETE', headers: {'Content-Type': 'application/json'}
    });
    if(!res.ok) throw new Error((await res.text()) || ('HTTP ' + res.status));
    await aiHistLoad(day);
    aiHistNote(QI18N.t('ais.deleted'), false);
  }catch(e){
    aiHistNote(QI18N.t('ais.del_fail', { msg: (e && e.message) || e }), true);
  }
}

function aiHistTodayISO(){
  const d = new Date();
  const p = function(n){ return (n < 10 ? '0' : '') + n; };
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
function aiHistNote(text, isErr){
  const e = document.getElementById('aiHistNote'); if(!e) return;
  e.textContent = text || '';
  e.style.color = isErr ? 'var(--red)' : 'var(--fg3)';
  e.hidden = !text;
}
function aiHistTime(ts){
  const s = String(ts || '');
  const i = s.indexOf('T');
  const t = i >= 0 ? s.slice(i + 1) : s;
  return t.replace(/Z$/, '').slice(0, 8) || s.slice(0, 19);
}
function aiHistBrief(s){
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > 84 ? (t.slice(0, 84) + '…') : (t || QI18N.t('aic.empty_paren'));
}
function aiHistKey(r, i){ return String((r && r.ts) || '') + '#' + i; }
function aiHistRenderDates(){
  const sel = document.getElementById('aiHistDates'); if(!sel) return;
  const dates = (aiHistS.dates || []).slice();
  const cur = aiHistS.date || dates[0] || aiHistTodayISO();
  if(dates.indexOf(cur) < 0) dates.unshift(cur);
  sel.innerHTML = '';
  dates.forEach(function(d){ const o = aiEl('option', '', d); o.value = d; sel.appendChild(o); });
  sel.value = cur;
  sel.onchange = function(){ aiHistLoad(sel.value); };
}
function aiHistRender(){
  const box = document.getElementById('aiHistList'); if(!box) return;
  box.innerHTML = '';
  const recs = aiHistS.records || [];
  if(!recs.length){
    box.appendChild(aiEl('div', 'ai-hist-empty', QI18N.t('aic.hist_day_empty')));
    return;
  }
  recs.forEach(function(r, i){
    const item = aiEl('div', 'ai-hist-item');
    const hd = aiEl('div', 'ai-hist-hd');
    hd.appendChild(aiEl('span', '', aiHistTime(r && r.ts)));
    hd.appendChild(aiEl('span', '', (r && r.tools) ? QI18N.t('aic.tools_n', { n: r.tools }) : ''));
    if(r && r.flowIds && r.flowIds.length) hd.appendChild(aiEl('span', '', QI18N.t('aic.flows_n', { n: r.flowIds.length })));
    const del = aiEl('button', 'ai-hist-del', QI18N.t('common.delete')); del.type = 'button'; del.dataset.tip = QI18N.t('aic.del_this_rec');
    del.onclick = function(ev){ if(ev){ ev.stopPropagation(); } aiHistDeleteOne(r); };
    hd.appendChild(del);
    item.appendChild(hd);
    item.appendChild(aiEl('div', 'ai-hist-q', aiHistBrief(r && r.question)));
    const key = aiHistKey(r, i);
    if(aiHistS.expanded === key){
      const body = aiEl('div', 'ai-hist-body');
      body.appendChild(aiEl('div', '', QI18N.t('aic.q_prefix', { q: (r && r.question) || '' })));
      body.appendChild(aiEl('div', '', QI18N.t('aic.a_prefix', { a: (r && r.answer) || '' })));
      const _imgs = (r && r.images) || [];
      if(_imgs.length){
        const iw = aiEl('div', 'ai-hist-imgs');
        _imgs.forEach(function(nm){
          const url = CORE + '/api/ai/history/image?date=' + encodeURIComponent(aiHistS.date || aiHistTodayISO()) +
                      '&name=' + encodeURIComponent(nm);
          const im = document.createElement('img');
          im.src = url; im.className = 'ai-hist-thumb'; im.alt = nm; im.dataset.tip = QI18N.t('aic.click_zoom');
          im.onerror = function(){ im.dataset.tip = QI18N.t('aic.img_missing'); };
          im.onclick = function(e){ e.stopPropagation(); aiImageLightbox(url); };
          iw.appendChild(im);
        });
        body.appendChild(iw);
      }
      item.appendChild(body);
    }
    item.onclick = function(ev){
      const t = ev && ev.target;
      if(t && t.closest && (t.closest('.ai-hist-body') || t.closest('.ai-hist-del'))) return;
      aiHistS.expanded = (aiHistS.expanded === key) ? '' : key;
      aiHistRender();
    };
    box.appendChild(item);
  });
}
async function aiHistLoad(date){
  const day = date || aiHistS.date || aiHistTodayISO();
  aiHistNote(QI18N.t('ais.loading'), false);
  try{
    const res = await fetch(CORE + '/api/ai/history?date=' + encodeURIComponent(day), {cache: 'no-store'});
    if(!res.ok) throw new Error('HTTP ' + res.status);
    const j = await res.json();
    aiHistS.enabled = (j && j.enabled !== false);
    aiHistS.dates = (j && j.dates) || [];
    aiHistS.date = (j && j.date) || day;
    aiHistS.records = (j && j.records) || [];
    aiHistS.expanded = '';
    aiHistRenderDates();
    aiHistRender();
    aiHistNote(aiHistS.enabled ? '' : QI18N.t('aic.hist_disabled_hint'), false);
  }catch(e){
    aiHistNote(QI18N.t('aic.hist_load_fail', { msg: (e && e.message) || e }), true);
  }
}
function aiHistToggle(force){
  if(typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.toggle){
    AISIDEBAR.toggle(force);
    return;
  }
  const p = document.getElementById('aiHistoryPanel'); if(!p) return;
  const want = (typeof force === 'boolean') ? force : p.hidden;
  p.hidden = !want;
  // 停靠栏模式：开时给 #aiPage 让出左内边距（窄窗口由 CSS 媒体查询回落成覆盖+遮罩）
  const pg = document.getElementById('aiPage');
  if(pg) pg.classList.toggle('histopen', want);
  const back = document.getElementById('aiHistBack'); if(back) back.hidden = !want;
  aiHistS.open = want;
  if(want) aiHistLoad(aiHistS.date || aiHistTodayISO());
}
async function aiHistClear(all){
  const day = all ? 'all' : (aiHistS.date || aiHistTodayISO());
  const msg = all ? QI18N.t('aic.clear_all_hist_cfm') : QI18N.t('aic.clear_day_hist_cfm', { day });
  const _okDel = await openConfirm({ text: msg, okText: QI18N.t('common.delete') });
  if(!_okDel) return;
  aiHistNote(QI18N.t('aic.clearing'), false);
  try{
    const res = await fetch(CORE + '/api/ai/history?date=' + encodeURIComponent(day), {
      method: 'DELETE',
      headers: {'Content-Type': 'application/json'}
    });
    if(!res.ok) throw new Error((await res.text()) || ('HTTP ' + res.status));
    await aiHistLoad(all ? (aiHistS.date || aiHistTodayISO()) : day);
    aiHistNote(all ? QI18N.t('aic.cleared_all_hist') : QI18N.t('aic.cleared_day_hist', { day }), false);
  }catch(e){
    aiHistNote(QI18N.t('aic.clear_fail', { msg: (e && e.message) || e }), true);
  }
}
/* ==================== 执行计划卡====================
   SSE `plan`：{"type":"plan","steps":[…],"planStatus":["pending|doing|done",…]}，一一对应。
   同一条对话可能多次收到（update_plan 每推进一段发一次）⇒ 只更新 `live.planEl` 那张卡：
   卡不存在就新建并 append；已存在则**只重绘卡内标题/进度/步骤**，位置不动。
   `planStatus` 缺省按 `pending` 处理。 */
/* ==================== 思考块====================
   后端已把 reasoning 与正文**分流**：思考走 `reasoning` 事件、正文走 `delta`。
   流式思考时自动展开紧凑多行框（纵向自动吸底，用户手动上滚时暂停吸底），
   一旦思考完毕（正文开始 / 工具调用 / 整轮结束 / 手动停止）若用户未手动干预则平滑折叠为单行「已思考 · 持续 X 秒」，
   点击标题行可随时展开/收起完整思考过程。 */
const AI_RSN_BRAIN = qSvg('ui_brain', '');
const AI_RSN_CHEVRON = qSvg('ui_chevron_down', '');

// 开关关掉 ⇒ 连那一行都不渲染（事件照收，只是不显示）。
function aiReasoningEnabled(){ return aiS.showReasoning !== false; }

// 判断当前是否处于减弱动效 / 节能动效档位
function aiReasoningMotionMode(){
  const b = document.body;
  if(!b) return 'full';
  if(b.classList.contains('motion-reduced')) return 'reduced';
  if(b.dataset && b.dataset.motion === 'system' && typeof window.matchMedia === 'function'){
    try{ if(window.matchMedia('(prefers-reduced-motion: reduce)').matches) return 'reduced'; }catch(_e){}
  }
  if(b.classList.contains('motion-eco')) return 'eco';
  return 'full';
}

// 思考耗时格式化：不足 1 秒按 0.X 秒（0.95s 及以上进位为 1 秒），1~59 秒按整数秒，≥60 秒按「X 分 Y 秒」
function aiReasoningFormatDuration(ms){
  const clamped = Math.max(0, Number(ms) || 0);
  if(clamped < 950){
    const d = Math.max(0.1, Math.round(clamped / 100) / 10);
    return QI18N.t('aic.dur_s_dec', { n: d.toFixed(1) });
  }
  const totalSec = Math.round(clamped / 1000);
  if(totalSec >= 60){
    return QI18N.t('aic.dur_m_s', { m: Math.floor(totalSec / 60), s: totalSec % 60 });
  }
  return QI18N.t('aic.dur_s_dec', { n: totalSec });
}

function aiReasoningStopTimer(st){
  if(!st || !st.timer) return;
  clearInterval(st.timer);
  st.timer = 0;
}

// rAF 节流同步思考正文并纵向吸底（用户手动上滚离底后暂停吸底，避免与阅读抢滚动条）
function aiReasoningTick(st){
  st.rafId = 0;
  if(!st || st.done) return;
  if(st.bodyDirty && st.wrap.classList.contains('open')){
    st.bodyDirty = false;
    st.bodyC.textContent = st.text;
    if(st.follow){
      st._progScroll = true;
      st.body.scrollTop = st.body.scrollHeight;
      st._progScroll = false;
    }
    st.body.classList.toggle('has-top-fade', st.body.scrollTop > 2);
  }
}

function aiReasoningSchedule(st){
  if(!st || st.done || st.rafId) return;
  if(typeof requestAnimationFrame === 'function'){
    st.rafId = requestAnimationFrame(function(){ aiReasoningTick(st); });
  } else {
    st.rafId = setTimeout(function(){ aiReasoningTick(st); }, 16);
  }
}

function aiReasoningCancelRaf(st){
  if(!st || !st.rafId) return;
  if(typeof cancelAnimationFrame === 'function' && typeof st.rafId === 'number') cancelAnimationFrame(st.rafId);
  else clearTimeout(st.rafId);
  st.rafId = 0;
}

const AI_PHASE_LABELS = {
  get reading_flows(){ return QI18N.t('aic.ph_reading_flows'); },
  get waiting_prev(){ return QI18N.t('aic.ph_waiting_prev'); },
  get assembling_context(){ return QI18N.t('aic.ph_assembling'); },
  get calling_model(){ return QI18N.t('aic.ph_calling'); },
  get compacting_retry(){ return QI18N.t('aic.ph_compacting'); },
  get connecting(){ return QI18N.t('aic.ph_calling'); },
  get thinking_hidden(){ return QI18N.t('aic.ph_thinking'); },
};

function aiPendingFormatDuration(ms){
  const clamped = Math.max(0, Number(ms) || 0);
  if(clamped < 60000){
    return (clamped / 1000).toFixed(1) + 's';
  }
  const totalSec = Math.floor(clamped / 1000);
  const m = Math.floor(totalSec / 60);
  const s = String(totalSec % 60).padStart(2, '0');
  return QI18N.t('aic.dur_ms_short', { m, s });
}

function aiPendingStopTimer(p){
  if(!p) return;
  if(p.timer){ clearInterval(p.timer); p.timer = 0; }
}

function aiPendingDestroyNow(p){
  if(!p) return;
  aiPendingStopTimer(p);
  if(p.fadeTimer){ clearTimeout(p.fadeTimer); p.fadeTimer = 0; }
  if(p.el && p.el.parentNode) p.el.parentNode.removeChild(p.el);
}

function aiPendingShow(live, phase){
  if(!live) return null;
  if(live.pend && live.pend.el && live.pend.el.parentNode && !live.pend.leaving){
    aiPendingSetPhase(live, phase);
    return live.pend;
  }
  if(live.pend) aiPendingDestroyNow(live.pend);
  const turn = aiTurnEnsure(live);
  if(!turn) return null;
  const key = AI_PHASE_LABELS[phase] ? phase : 'calling_model';
  const text = AI_PHASE_LABELS[key];
  const el = aiEl('div', 'ai-pend');
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  const head = aiEl('div', 'ai-pend-head');
  const ico = aiEl('span', 'ai-rsn-ico'); ico.innerHTML = AI_RSN_BRAIN;
  const label = aiEl('span', 'ai-rsn-shine', text);
  const dot = aiEl('span', 'ai-pend-dot', '·');
  const timeEl = aiEl('span', 'ai-pend-time', '0.0s');
  head.appendChild(ico); head.appendChild(label); head.appendChild(dot); head.appendChild(timeEl);
  el.appendChild(head);
  aiTurnAppend(turn, el);
  const p = { el: el, label: label, timeEl: timeEl, phase: key, t0: Date.now(), timer: 0, fadeTimer: 0, leaving: false };
  p.timer = setInterval(function(){
    if(!p.el || !p.el.parentNode || p.leaving){ aiPendingStopTimer(p); return; }
    p.timeEl.textContent = aiPendingFormatDuration(Date.now() - p.t0);
  }, 100);
  live.pend = p;
  if(typeof aiSetStatus === 'function') aiSetStatus(text + '…');
  aiScroll();
  return p;
}

function aiPendingSetPhase(live, phase){
  if(!live) return;
  const key = AI_PHASE_LABELS[phase] ? phase : 'calling_model';
  if(!live.pend || !live.pend.el || !live.pend.el.parentNode || live.pend.leaving){
    aiPendingShow(live, key);
    return;
  }
  const p = live.pend;
  p.phase = key;
  const text = AI_PHASE_LABELS[key];
  p.label.textContent = text;
  if(typeof aiSetStatus === 'function') aiSetStatus(text + '…');
}

function aiPendingClear(live, immediate){
  if(!live || !live.pend) return;
  const p = live.pend;
  live.pend = null;
  aiPendingStopTimer(p);
  if(immediate || aiReasoningMotionMode() === 'reduced' || !p.el || !p.el.parentNode){
    aiPendingDestroyNow(p);
    return;
  }
  p.leaving = true;
  p.el.classList.add('ai-pend-leaving');
  p.fadeTimer = setTimeout(function(){ aiPendingDestroyNow(p); }, 190);
}

function aiReasoningUpgradeFromPending(turn, live){
  const p = live ? live.pend : null;
  if(p && p.el && p.el.parentNode === turn && !p.leaving){
    live.pend = null;
    aiPendingStopTimer(p);
    const st = aiReasoningCreateIn(turn);
    if(st){
      turn.insertBefore(st.wrap, p.el);
      if(!Array.isArray(live.rsnAll)) live.rsnAll = [];
      live.rsnAll.push(st);
    }
    aiPendingDestroyNow(p);
    return st;
  }
  aiPendingClear(live, true);
  return aiTurnReasoning(live);
}

// container 缺省 = #aiChat（旧行为）；分段流传当轮容器 ⇒ 思考段与正文段交替出现在同一轮内。
function aiReasoningCreateIn(container){
  const chat = container || document.getElementById('aiChat'); if(!chat) return null;
  const wrap = aiEl('div', 'ai-rsn ai-rsn-streaming open');
  const head = aiEl('div', 'ai-rsn-head');
  head.setAttribute('role', 'button');
  head.setAttribute('tabindex', '0');
  head.setAttribute('aria-expanded', 'true');
  const ico = aiEl('span', 'ai-rsn-ico'); ico.innerHTML = AI_RSN_BRAIN;
  const label = aiEl('span', 'ai-rsn-shine', QI18N.t('aic.thinking_now'));
  const dot = aiEl('span', 'ai-rsn-dot', '·');
  const timeEl = aiEl('span', 'ai-rsn-time', '0.0s');
  const caret = aiEl('span', 'ai-rsn-caret'); caret.innerHTML = AI_RSN_CHEVRON;
  head.appendChild(ico); head.appendChild(label); head.appendChild(dot); head.appendChild(timeEl); head.appendChild(caret);
  const body = aiEl('div', 'ai-rsn-body');
  const bodyC = aiEl('div', 'ai-rsn-body-c', '');
  body.appendChild(aiEl('div', 'ai-rsn-body-t', QI18N.t('aic.thought_proc')));
  body.appendChild(bodyC);
  body.hidden = false;
  wrap.appendChild(head); wrap.appendChild(body);
  aiTurnAppend(chat, wrap);
  const st = { wrap:wrap, head:head, label:label, dot:dot, timeEl:timeEl, caret:caret,
               body:body, bodyC:bodyC, text:'', t0:Date.now(), manual:false, done:false,
               follow:true, _progScroll:false, timer:0, rafId:0, bodyDirty:false };
  st.timer = setInterval(function(){
    if(st.done || !st.wrap || !st.wrap.parentNode){ aiReasoningStopTimer(st); return; }
    st.timeEl.textContent = aiPendingFormatDuration(Date.now() - st.t0);
  }, 100);
  body.addEventListener('scroll', function(){
    if(st._progScroll) return;
    st.follow = (body.scrollTop + body.clientHeight) >= (body.scrollHeight - 10);
    body.classList.toggle('has-top-fade', body.scrollTop > 2);
  }, { passive: true });
  const toggleOpen = function(){
    st.manual = true;
    const want = !wrap.classList.contains('open');
    if(want && st.bodyDirty){
      st.bodyDirty = false;
      st.bodyC.textContent = st.text;
    }
    wrap.classList.toggle('open', want);
    head.setAttribute('aria-expanded', want ? 'true' : 'false');
    if(window.QMOTION) QMOTION.animateHeight(body, want, { useHidden: true });
    else body.hidden = !want;
    if(want && !st.done && st.follow){
      st._progScroll = true;
      body.scrollTop = body.scrollHeight;
      st._progScroll = false;
    }
    if(want) body.classList.toggle('has-top-fade', body.scrollTop > 2);
  };
  head.onclick = toggleOpen;
  head.onkeydown = function(e){
    if(e.key === 'Enter' || e.key === ' '){ e.preventDefault(); toggleOpen(); }
  };
  return st;
}
// 收尾**本轮全部**思考段。多段流下一轮可能有多个 `.ai-rsn`，
// 只结束最后一个会让前面的段卡在「正在思考」（且不显耗时）—— 实测缺陷。
function aiReasoningFinalize(live){
  const all = (live && Array.isArray(live.rsnAll)) ? live.rsnAll : [];
  const list = all.length ? all : [live && live.rsn];
  list.forEach(function(s){ aiReasoningFinalizeOne(s); });
}

function aiReasoningEvent(ev, live){
  if(!aiReasoningEnabled()){
    // 关闭思考显示时不展示预览与展开体，仅把等待行切为「思考中 · X.Xs」，收到正文后淡出。
    aiPendingSetPhase(live, 'thinking_hidden');
    aiScroll(false, live && live.convId);
    return;
  }
  if(!live.rsn || live.rsnAfterText || live.rsn.done){
    const turn = aiTurnEnsure(live);
    live.rsn = turn ? aiReasoningUpgradeFromPending(turn, live) : aiTurnReasoning(live);
    live.rsnAfterText = false;
    // 新思考段 ⇒ 之后的正文要**另起一段**（否则会追加到上一段正文气泡后面）
    live.segText = null;
    if(typeof aiSetStatus === 'function') aiSetStatus(QI18N.t('aic.thinking_dots'), live && live.convId);
  }
  if(!live.rsn) return;
  const st = live.rsn;
  st.text += (ev.content || '');
  st.bodyDirty = true;
  aiReasoningSchedule(st);
  aiScroll(false, live && live.convId);
}

// 收尾**单个**思考段（正文开始 / 工具调用 / 整轮结束 / 停止时立即调用）。
function aiReasoningFinalizeOne(st){
  if(!st || st.done) return;
  st.done = true;
  aiReasoningStopTimer(st);
  aiReasoningCancelRaf(st);
  if(st.bodyDirty){
    st.bodyDirty = false;
    st.bodyC.textContent = st.text;
  }
  const dur = aiReasoningFormatDuration(Date.now() - st.t0);
  st.label.classList.remove('ai-rsn-shine');
  st.label.classList.add('ai-rsn-done-lbl');
  st.label.textContent = QI18N.t('aic.thought_dur', { dur });
  st.wrap.classList.remove('ai-rsn-streaming');
  st.wrap.classList.add('ai-rsn-done');
  if(st.dot) st.dot.style.display = 'none';
  if(st.timeEl) st.timeEl.style.display = 'none';

  // 若用户未手动干预展开/收起状态，思考结束后自动平滑折叠为单行耗时，并保持聊天滚动位置稳定
  if(!st.manual && st.wrap.classList.contains('open')){
    const c = document.getElementById('aiChat');
    const hBefore = c ? c.scrollHeight : 0;
    st.wrap.classList.remove('open');
    st.head.setAttribute('aria-expanded', 'false');
    if(window.QMOTION) QMOTION.animateHeight(st.body, false, { useHidden: true });
    else st.body.hidden = true;
    if(c){
      if(_aiFollow){
        aiScroll();
      } else {
        const shrink = hBefore - c.scrollHeight;
        if(shrink > 0 && st.wrap.getBoundingClientRect().top < c.getBoundingClientRect().top)
          c.scrollTop = Math.max(0, c.scrollTop - shrink);
      }
    }
  }
}
/* Markdown 重渲节流：流式下 delta 极密集，逐帧重渲会明显卡顿。
   用 requestAnimationFrame 合并同一帧内的多次变更；停止后再补一次 flush 保证落盘。 */
function aiScheduleMarkdown(live, seg){
  if(live.mdRaf) return;
  live.mdTarget = seg;
  const run = function(){
    live.mdRaf = 0;
    // 目标段 = 这份 md 源所属的那一段（mdTarget），不是「当前正在写的段」
    const target = live.mdTarget;
    if(!live.mdDirty || !target) return;
    live.mdDirty = false;
    aiSyncMarkdownBlocks(target, live.mdText || '');
    // 重渲改变高度 ⇒ 必须在写完之后再决定是否贴底，避免底边抖动
    aiScroll(false, live && live.convId);
  };
  if(typeof requestAnimationFrame === 'function'){ live.mdRaf = requestAnimationFrame(run); }
  else { live.mdRaf = setTimeout(run, 16); }
}
function aiFlushMarkdown(live){
  if(live.mdRaf){
    if(typeof cancelAnimationFrame === 'function' && typeof live.mdRaf === 'number') cancelAnimationFrame(live.mdRaf);
    else clearTimeout(live.mdRaf);
    live.mdRaf = 0;
  }
  if(live.mdDirty && live.mdTarget){
    live.mdDirty = false;
    aiSyncMarkdownBlocks(live.mdTarget, live.mdText || '');
  }
  aiScroll(false, live && live.convId);     // 收尾最后落一次盘 ⇒ 跟随态下同帧补到底
}

/* 见 SPEC/ref §1 */
const AI_TL_ICONS = {
  read_file: qSvg('ic_editor_raw', ''),
  list_dir: qSvg('ic_action_folder_collapse', ''),
  search_files: qSvg('ui_search', ''),
  write_file: qSvg('ic_action_save', ''),
  edit_file: qSvg('ic_capture_rewrite', ''),
  shell: qSvg('ic_bar_console', ''),
  web_fetch: qSvg('ic_editor_web', ''),
  web_search: qSvg('ic_editor_web', ''),
  replay: qSvg('ic_action_resend', ''),
  rewrite_rules_crud: qSvg('ic_capture_rewrite', ''),
  breakpoint_rules_crud: qSvg('ic_capture_breakpoint', ''),
  gateway_rules_crud: qSvg('ic_capture_gateway', ''),
  export_har: qSvg('ic_action_export', ''),
  capture_control: qSvg('ic_tab_capture', ''),
  update_plan: qSvg('ic_action_clipboard', ''),
  spawn_agent: qSvg('ic_group', ''),
  list_flows: qSvg('ic_state_list_table', ''),
  get_flow: qSvg('ic_editor_raw', ''),
  read_other_flows: qSvg('ic_tab_collection', ''),
  get_stats: qSvg('ui_stats', ''),
  get_raw: qSvg('ic_action_raw', ''),
  get_flow_stream: qSvg('ic_action_raw', ''),
  decode_data: qSvg('ic_tab_toolbox', ''),
  decode_protobuf: qSvg('ic_tab_toolbox', ''),
  throttle_rules_crud: qSvg('ic_capture_network_throttling', ''),
  mirror_rules_crud: qSvg('ic_capture_mirror', ''),
  script_rules_crud: qSvg('ic_capture_script', ''),
  list_devices: qSvg('ic_device_iphone', ''),
  begin_debug_session: qSvg('ic_state_engine_started', ''),
  end_debug_session: qSvg('ic_state_engine_stopped', ''),
  '__default': qSvg('ic_tab_toolbox', '')
};

function aiIconSpan(cls, svg){
  const s = aiEl('span', cls);
  s.innerHTML = svg || AI_TL_ICONS['__default'];
  return s;
}
function aiToolIcon(name){ return AI_TL_ICONS[name] || AI_TL_ICONS['__default']; }

function aiToolArg(name, argsRaw){
  let a = {};
  try{ a = JSON.parse(argsRaw || '{}') || {}; }catch(e){ a = {}; }
  const cut = function(v, n){
    const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n) + '…' : s;
  };
  switch(name){
    case 'shell': return cut((a.shell === 'powershell' || a.shell === 'pwsh' ? '[ps] ' : '') + (a.command || ''), 90);
    case 'decode_data': return cut((a.steps && a.steps.length ? a.steps.join('->') : (a.mode || 'auto')) + ' ' + (a.input || ''), 70);
    case 'get_flow_stream': return cut((a.flowId || '') + (a.seq !== undefined && a.seq !== null ? ' #' + a.seq : ''), 50);
    case 'read_file': case 'write_file': case 'edit_file': case 'list_dir': case 'export_har': return cut(a.path, 80);
    case 'search_files': case 'web_search': return cut(a.query, 60);
    case 'web_fetch': return cut(a.url, 80);
    case 'replay': return cut(a.flowId, 40);
    case 'rewrite_rules_crud': case 'breakpoint_rules_crud': case 'gateway_rules_crud': return cut(a.action, 24);
    case 'capture_control': return cut(a.action, 20);
    case 'update_plan': return (a.steps && a.steps.length) ? (QI18N.t('aic.n_steps', { n: a.steps.length })) : '';
    case 'spawn_agent': return cut(a.task, 60);
    default:
      for(const k in a){ if(typeof a[k] === 'string' && a[k]) return cut(a[k], 60); }
      return '';
  }
}

// 元信息：耗时（全工具）· shell 退出码/超时 · edit/write 的 ±行数。
function aiToolMetaText(ev){
  const parts = [];
  if(ev && typeof ev.durationMs === 'number' && ev.durationMs >= 0) parts.push(ev.durationMs + 'ms');
  const m = ev && ev.meta;
  if(m){
    if(m.timedOut) parts.push(QI18N.t('aic.timed_out'));
    else if(m.exitCode !== undefined && m.exitCode !== null) parts.push(QI18N.t('aic.exit_code_n', { code: m.exitCode }));
    if(m.added !== undefined || m.removed !== undefined) parts.push('+' + (m.added || 0) + ' -' + (m.removed || 0));
  }
  return parts.join(' · ');
}

function aiToolCard(ev, container, convId){
  const name = (ev && ev.tool) || 'tool';
  const wrap = aiEl('div', 'ai-tl');
  const hd = aiEl('div', 'ai-hd');
  hd.appendChild(aiIconSpan('ai-hd-ico', aiToolIcon(name)));
  hd.appendChild(aiEl('span', 'ai-hd-name', name));
  const argTxt = aiToolArg(name, ev && ev.args);
  if(argTxt) hd.appendChild(aiEl('span', 'ai-hd-arg', argTxt));
  const meta = aiEl('span', 'ai-hd-meta');
  const spin = aiEl('span', 'ai-spin');
  meta.appendChild(spin);
  hd.appendChild(meta);
  hd.appendChild(aiIconSpan('ai-hd-caret', AI_RSN_CHEVRON));
  wrap.appendChild(hd);
  const bd = aiEl('div', 'ai-bd');
  bd.hidden = true;
  wrap.appendChild(bd);
  const st = { wrap:wrap, hd:hd, bd:bd, meta:meta, spin:spin, name:name, open:false };
  hd.onclick = function(){
    st.open = !st.open;
    wrap.classList.toggle('open', st.open);
    if(window.QMOTION) QMOTION.animateHeight(bd, st.open, { useHidden: true });
    else bd.hidden = !st.open;
  };
  wrap.__setResult = function(ev2){
    if(st.spin && st.spin.parentNode) st.spin.parentNode.removeChild(st.spin);
    st.meta.textContent = aiToolMetaText(ev2);
    bd.innerHTML = '';
    if(st.name === 'shell'){
      let a = {};
      try{ a = JSON.parse((ev && ev.args) || '{}') || {}; }catch(e){ a = {}; }
      const pfx = (a.shell === 'powershell' || a.shell === 'pwsh') ? 'PS> ' : '$ ';
      if(a.command) bd.appendChild(aiEl('div', 'ai-sh-cmd', pfx + a.command));
      bd.appendChild(aiEl('div', 'ai-sh-out', (ev2 && ev2.result) || QI18N.t('aic.empty_paren')));
    }else{
      bd.appendChild(aiEl('pre', '', (ev2 && ev2.result) || QI18N.t('aic.empty_paren')));
    }
    if(ev2 && ev2.failed){
      wrap.classList.add('err');
      const btn = aiEl('button', 'btn sm ai-copybtn', 'Copy error');
      btn.type = 'button';
      btn.onclick = function(e){
        e.stopPropagation();
        qCopyText(String((ev2 && ev2.result) || ''), { silent: true });
      };
      bd.appendChild(btn);
      // 失败**自动展开**（让用户立刻看到错在哪）
      st.open = true; bd.hidden = false; wrap.classList.add('open');
    }
    aiScroll(false, convId);
  };
  // container = 当轮容器（分段流：工具卡要落在该轮提问之下）；缺省 #aiChat 保持旧行为。
  const chat = container || document.getElementById('aiChat');
  if(chat){ aiTurnAppend(chat, wrap); aiScroll(false, convId); }
  return wrap;
}
/* ==================== 图片附件====================
   三种来源：Ctrl+V 粘贴 / 「图片」按钮选文件 / 拖拽到窗口；单张 ≤5MB、单轮 ≤4 张；
   当前模型 `supportsImages === false` 时**直接拦下并提示**（上游是权威，问一次即缓存）。 */
const AI_IMG_MAX = 5 * 1024 * 1024;
const AI_IMG_MAX_N = 4;

function aiImageExt(mime){
  const m = String(mime || '').toLowerCase();
  if(m.indexOf('jpeg') >= 0 || m.indexOf('jpg') >= 0) return 'jpg';
  if(m.indexOf('webp') >= 0) return 'webp';
  if(m.indexOf('gif') >= 0) return 'gif';
  return 'png';
}

function aiImagesPayload(){
  return (aiS.images || []).map(function(x){
    return { mime: x.mime, dataBase64: x.dataBase64, name: x.name };
  });
}

function aiImageRender(){
  const box = document.getElementById('aiImgs'); if(!box) return;
  box.innerHTML = '';
  const list = aiS.images || [];
  box.hidden = list.length === 0;
  list.forEach(function(x, i){
    const t = aiEl('span', 'ai-img');
    const im = document.createElement('img'); im.src = x.dataUrl; im.alt = x.name || '';
    const rm = aiEl('button', 'x', '×'); rm.type = 'button'; rm.dataset.tip = QI18N.t('ssl.btn_remove');
    rm.onclick = function(){ aiS.images.splice(i, 1); aiImageRender(); };
    t.appendChild(im); t.appendChild(rm);
    box.appendChild(t);
  });
  if(typeof aiSyncSendControls === 'function') aiSyncSendControls();
}

function aiImageClear(){
  aiS.images = [];
  aiImageRender();
}

// 模型 ID 启发式识别常见多模态模型（与后端 ai.InferModelSupportsImages 口径一致）；未知返回 null。
function aiInferModelSupportsImages(modelId){
  let s = String(modelId || '').trim().toLowerCase();
  if(!s) return null;
  const slash = s.lastIndexOf('/');
  if(slash >= 0 && slash + 1 < s.length) s = s.slice(slash + 1);
  const nonVision = ['gpt-3.5', 'text-embedding', 'embedding', 'whisper', 'tts-', 'bge-', 'rerank', 'o1-mini', 'o1-preview', 'o3-mini'];
  for(let i = 0; i < nonVision.length; i++){ if(s.indexOf(nonVision[i]) >= 0) return false; }
  const visionKw = [
    '-vision', 'vision-', '-vl', '_vl', 'multimodal', '-omni',
    'gpt-4o', 'gpt-4.1', 'gpt-4.5', 'gpt-4-turbo', 'gpt-5', 'gpt-6', 'chatgpt-4o',
    'claude-3', 'claude-4', 'claude-5', 'claude-sonnet-', 'claude-opus-', 'claude-haiku-',
    'gemini-1.5', 'gemini-2', 'gemini-3', 'gemini-flash', 'gemini-pro-vision', 'gemini-exp', 'gemini-helium', 'gemini-neon', 'gemini-carbon', 'gemini-hydrogen', 'gemma-3',
    'qvq', 'glm-4v', 'glm-4.1v', 'glm-4.5v', 'glm-4.6v',
    'kimi-k2.5', 'doubao-1.5-vision', 'doubao-seed-1.6', 'step-1v', 'step-1o', 'step-2v',
    'internvl', 'minicpm-v', 'pixtral', 'llava', 'cogvlm', 'molmo', 'janus',
    'llama-4', 'llama-3.2-11b', 'llama-3.2-90b',
    'grok-2-vision', 'grok-3', 'grok-4'
  ];
  for(let i = 0; i < visionKw.length; i++){ if(s.indexOf(visionKw[i]) >= 0) return true; }
  if(s === 'o1' || s.indexOf('o1-') === 0 || s === 'o3' || s.indexOf('o3-') === 0 || s === 'o4' || s.indexOf('o4-') === 0) return true;
  return null;
}

// 四层视觉能力解析：手动覆写 > 上游三态元数据 > 模型名规则 > 未知(null，默认放行)。
function aiResolveModelSupportsImages(profileId, modelId, info){
  const m = String(modelId || '').trim();
  if(!m) return null;
  const profs = (typeof aiS !== 'undefined' && aiS && Array.isArray(aiS.cfgProfiles)) ? aiS.cfgProfiles : [];
  const pf = profs.filter(function(p){ return p && p.id === profileId; })[0];
  if(pf && pf.modelVisionOverrides && Object.prototype.hasOwnProperty.call(pf.modelVisionOverrides, m)){
    return !!pf.modelVisionOverrides[m];
  }
  if(info && typeof info.supportsImages === 'boolean') return info.supportsImages;
  return aiInferModelSupportsImages(m);
}

// 判定当前模型是否允许附带图片：仅明确返回 false（手动标不支持 / 上游显式声明不支持 / 明确纯文本模型）时拦截，未知一律放行。
function aiImageCheckModel(cb){
  const pid = aiS.profileId || '';
  const want = String(aiS.model || '').trim();
  if(!want){ cb(true); return; }
  // 1. 先检查用户手动覆写（最高优先级，无需网络请求）
  const profs = Array.isArray(aiS.cfgProfiles) ? aiS.cfgProfiles : [];
  const pf = profs.filter(function(p){ return p && p.id === pid; })[0];
  if(pf && pf.modelVisionOverrides && Object.prototype.hasOwnProperty.call(pf.modelVisionOverrides, want)){
    cb(!!pf.modelVisionOverrides[want]);
    return;
  }
  aiS.imageSupport = aiS.imageSupport || {};
  const ck = pid + '|' + want;
  if(aiS.imageSupport[ck] !== undefined){ cb(aiS.imageSupport[ck]); return; }
  const decideFromMeta = function(models){
    const hit = (models || []).filter(function(m){ return m && m.id === want; })[0] || null;
    const cap = aiResolveModelSupportsImages(pid, want, hit);
    const ok = (cap !== false);
    aiS.imageSupport[ck] = ok;
    cb(ok);
  };
  if(aiS.modelsMeta && Array.isArray(aiS.modelsMeta[pid])){
    decideFromMeta(aiS.modelsMeta[pid]);
    return;
  }
  fetch(CORE + '/api/ai/models', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({ profileId: pid })
  }).then(function(r){ return r.ok ? r.json() : null; }).then(function(j){
    const models = (j && Array.isArray(j.models)) ? j.models : [];
    if(models.length){
      aiS.modelsMeta = aiS.modelsMeta || {};
      aiS.modelsMeta[pid] = models;
    }
    decideFromMeta(models);
  }).catch(function(){
    const cap = aiInferModelSupportsImages(want);
    const ok = (cap !== false);
    aiS.imageSupport[ck] = ok;
    cb(ok);
  });
}

function aiImageAdd(file){
  if(!file) return;
  if(!/^image\//.test(file.type || '')){ toast(QI18N.t('aic.img_only')); return; }
  if(file.size > AI_IMG_MAX){ toast(QI18N.t('aic.img_too_big', { name: file.name || '' })); return; }
  if((aiS.images || []).length >= AI_IMG_MAX_N){ toast(QI18N.t('aic.img_max_n', { n: AI_IMG_MAX_N })); return; }
  const rd = new FileReader();
  rd.onload = function(){
    const dataUrl = String(rd.result || '');
    const comma = dataUrl.indexOf(',');
    const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : '';
    if(!b64) return;
    aiS.images = aiS.images || [];
    aiS.images.push({ mime: file.type, dataBase64: b64, dataUrl: dataUrl,
                      name: file.name || ('image.' + aiImageExt(file.type)) });
    aiImageRender();
  };
  rd.readAsDataURL(file);
}

function aiImageAddFiles(files){
  const arr = Array.prototype.slice.call(files || []).filter(function(f){ return /^image\//.test((f && f.type) || ''); });
  if(!arr.length) return;
  aiImageCheckModel(function(ok){
    if(!ok){ toast(QI18N.t('aic.no_vision')); return; }
    const room = Math.max(0, AI_IMG_MAX_N - (aiS.images || []).length); if(arr.length > room) toast(QI18N.t('aic.img_max_n', { n: AI_IMG_MAX_N })); arr.slice(0, room).forEach(aiImageAdd);
  });
}

// 历史缩略图点击放大（点任意处关闭）
function aiImageLightbox(url){
  const ov = aiEl('div', 'ai-lb');
  const im = document.createElement('img'); im.src = url;
  ov.appendChild(im);
  ov.onclick = function(){ if(ov.parentNode) ov.parentNode.removeChild(ov); };
  document.body.appendChild(ov);
}
const AI_PLAN_STATES = ['pending', 'doing', 'done', 'failed', 'skipped'];
const AI_PLAN_MARKS = { pending: '○', doing: '◐', done: '✓', failed: '✕', skipped: '⊘' };
const _aiPlanCache = {};
let _aiPlanMenuEl = null;
let _aiPlanMenuCleanup = null;

function aiPlanNormStatus(s){
  const v = String(s || 'pending').trim().toLowerCase();
  return AI_PLAN_STATES.indexOf(v) >= 0 ? v : 'pending';
}

function aiPlanStateLabel(s){
  switch(aiPlanNormStatus(s)){
    case 'doing':   return QI18N.t('aic.plan_st_doing');
    case 'done':    return QI18N.t('aic.plan_st_done');
    case 'failed':  return QI18N.t('aic.plan_st_failed');
    case 'skipped': return QI18N.t('aic.plan_st_skipped');
    default:        return QI18N.t('aic.plan_st_pending');
  }
}

function aiPlanSig(steps){
  return (Array.isArray(steps) ? steps : []).map(function(x){ return String(x == null ? '' : x); }).join('\u001f');
}

function aiPlanCounts(statuses){
  const c = { pending: 0, doing: 0, done: 0, failed: 0, skipped: 0, total: statuses.length };
  statuses.forEach(function(s){ c[aiPlanNormStatus(s)]++; });
  return c;
}

function aiPlanProgressText(statuses){
  const c = aiPlanCounts(statuses);
  let txt = QI18N.t('aic.plan_prog', { done: c.done, total: c.total });
  if(c.doing) txt += QI18N.t('aic.plan_doing', { n: c.doing });
  if(c.failed) txt += ' · ' + aiPlanStateLabel('failed') + ' ' + c.failed;
  if(c.skipped) txt += ' · ' + aiPlanStateLabel('skipped') + ' ' + c.skipped;
  return txt;
}

function aiPlanCloseStatusMenu(){
  if(_aiPlanMenuCleanup){
    try{ _aiPlanMenuCleanup(); }catch(e){}
    _aiPlanMenuCleanup = null;
  }
  if(_aiPlanMenuEl){
    _aiPlanMenuEl.hidden = true;
    _aiPlanMenuEl.innerHTML = '';
  }
}

let _aiPlanMenuReg = false;
function aiPlanOpenStatusMenu(convId, idx, curStatus, x, y, expectedSig){
  aiPlanCloseStatusMenu();
  if(!_aiPlanMenuEl){
    _aiPlanMenuEl = aiEl('div', 'ai-plan-menu');
    _aiPlanMenuEl.id = 'aiPlanStatusMenu';
    _aiPlanMenuEl.setAttribute('role', 'menu');
    _aiPlanMenuEl.hidden = true;
    document.body.appendChild(_aiPlanMenuEl);
  }
  if(!_aiPlanMenuReg && window.LAYER && typeof LAYER.reg === 'function'){
    _aiPlanMenuReg = true;
    LAYER.reg({
      id: 'aiPlanStatusMenu',
      els: [function(){ return _aiPlanMenuEl; }],
      close: function(){ aiPlanCloseStatusMenu(); }
    });
  }
  const cur = aiPlanNormStatus(curStatus);
  _aiPlanMenuEl.innerHTML = '';
  AI_PLAN_STATES.forEach(function(st){
    const btn = aiEl('button', 'ai-plan-mi is-' + st + (st === cur ? ' on' : ''));
    btn.type = 'button';
    btn.setAttribute('role', 'menuitemradio');
    btn.setAttribute('aria-checked', st === cur ? 'true' : 'false');
    btn.appendChild(aiEl('span', 'ai-plan-mi-m', AI_PLAN_MARKS[st]));
    btn.appendChild(aiEl('span', 'ai-plan-mi-t', aiPlanStateLabel(st)));
    if(st === cur) btn.appendChild(aiEl('span', 'ai-plan-mi-chk', '✓'));
    btn.onclick = function(ev){
      if(ev){ ev.preventDefault(); ev.stopPropagation(); }
      aiPlanCloseStatusMenu();
      aiPlanUserSetStatus(convId, idx, st, expectedSig);
    };
    _aiPlanMenuEl.appendChild(btn);
  });
  _aiPlanMenuEl.hidden = false;
  if(window.QUI && typeof QUI.placeMenu === 'function'){
    QUI.placeMenu(_aiPlanMenuEl, x, y, 8);
  } else {
    const mw = _aiPlanMenuEl.offsetWidth || 136;
    const mh = _aiPlanMenuEl.offsetHeight || 168;
    const vw = window.innerWidth || 800;
    const vh = window.innerHeight || 600;
    const left = Math.max(8, Math.min(x, vw - mw - 8));
    const top = (y + mh + 8 > vh) ? Math.max(8, y - mh - 4) : Math.max(8, y);
    _aiPlanMenuEl.style.left = left + 'px';
    _aiPlanMenuEl.style.top = top + 'px';
  }
  if(window.LAYER && typeof LAYER.sync === 'function') LAYER.sync();
}

function aiPlanBuildStepRow(convId, txt, status, idx, interactive, expectedSig){
  const s = aiPlanNormStatus(status);
  const row = aiEl('div', 'ai-plan-step ' + s);
  if(interactive){
    const markBtn = aiEl('button', 'ai-plan-mark ai-plan-mark-btn', AI_PLAN_MARKS[s]);
    markBtn.type = 'button';
    markBtn.setAttribute('data-tip', QI18N.t('aic.plan_toggle_tip'));
    markBtn.onclick = function(ev){
      if(ev){ ev.preventDefault(); ev.stopPropagation(); }
      const next = (s === 'done') ? 'pending' : 'done';
      aiPlanUserSetStatus(convId, idx, next, expectedSig);
    };
    row.appendChild(markBtn);
  }else{
    row.appendChild(aiEl('span', 'ai-plan-mark', AI_PLAN_MARKS[s]));
  }
  row.appendChild(aiEl('span', 'ai-plan-txt', String(txt == null ? '' : txt)));
  if(interactive){
    const stBtn = aiEl('button', 'ai-plan-stbtn is-' + s, aiPlanStateLabel(s));
    stBtn.type = 'button';
    stBtn.setAttribute('data-tip', QI18N.t('aic.plan_menu_tip'));
    stBtn.onclick = function(ev){
      if(ev){ ev.preventDefault(); ev.stopPropagation(); }
      const rect = stBtn.getBoundingClientRect();
      aiPlanOpenStatusMenu(convId, idx, s, rect.left, rect.bottom + 4, expectedSig);
    };
    row.appendChild(stBtn);
    row.oncontextmenu = function(ev){
      ev.preventDefault();
      ev.stopPropagation();
      aiPlanOpenStatusMenu(convId, idx, s, ev.clientX, ev.clientY, expectedSig);
    };
  }
  return row;
}

function aiPlanFillCardEl(card, convId, steps, statuses, interactive){
  if(!card) return;
  const sig = aiPlanSig(steps);
  card.dataset.planSig = sig;
  card.dataset.convId = convId || '';
  const prog = card.querySelector('.ai-plan-prog');
  if(prog) prog.textContent = aiPlanProgressText(statuses);
  const body = card.querySelector('.ai-plan-steps');
  if(body){
    body.innerHTML = '';
    steps.forEach(function(txt, i){
      body.appendChild(aiPlanBuildStepRow(convId, txt, statuses[i], i, interactive, sig));
    });
  }
}

function aiPlanSyncCards(convId, steps, statuses){
  const cid = convId || (typeof aiS !== 'undefined' ? aiS.conversationId : '');
  const sig = aiPlanSig(steps);
  let stage = null;
  if(typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.ensureRuntime && cid){
    const rt = AISIDEBAR.getState ? AISIDEBAR.getState().runtimes[cid] : null;
    if(rt && rt.stage) stage = rt.stage;
  }
  if(!stage && typeof aiIsConvActive === 'function' && aiIsConvActive(cid)){
    stage = document.getElementById('aiChat');
  }
  if(stage){
    const cards = Array.prototype.slice.call(stage.querySelectorAll('.ai-plan'));
    for(let i = cards.length - 1; i >= 0; i--){
      if(cards[i].dataset && cards[i].dataset.planSig === sig){
        aiPlanFillCardEl(cards[i], cid, steps, statuses, true);
        break;
      }
    }
  }
  aiPlanStickyRenderFor(cid);
}

function aiPlanStickyGet(convId){
  const cid = convId || (typeof aiS !== 'undefined' ? aiS.conversationId : '');
  if(!cid) return null;
  if(_aiPlanCache[cid]) return _aiPlanCache[cid];
  if(typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.getState){
    const rt = AISIDEBAR.getState().runtimes[cid];
    if(rt && rt.plan && Array.isArray(rt.plan.steps) && rt.plan.steps.length){
      _aiPlanCache[cid] = {
        steps: rt.plan.steps.slice(),
        planStatus: rt.plan.steps.map(function(_, i){ return aiPlanNormStatus(rt.plan.planStatus && rt.plan.planStatus[i]); }),
        dirty: !!rt.plan.dirty,
        collapsed: rt.plan.collapsed !== false
      };
      return _aiPlanCache[cid];
    }
  }
  return null;
}

function aiPlanStickySet(convId, plan, opts){
  const cid = convId || (typeof aiS !== 'undefined' ? aiS.conversationId : '');
  if(!cid) return;
  opts = opts || {};
  const prev = _aiPlanCache[cid];
  const rt = (typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.getState)
    ? AISIDEBAR.getState().runtimes[cid]
    : null;
  if(!plan || !Array.isArray(plan.steps) || !plan.steps.length){
    delete _aiPlanCache[cid];
    if(rt) rt.plan = null;
    if(typeof aiIsConvActive !== 'function' || aiIsConvActive(cid)){
      const box = document.getElementById('aiPlanSticky');
      if(box){ box.hidden = true; box.innerHTML = ''; }
    }
    return;
  }
  const steps = plan.steps.map(function(x){ return String(x == null ? '' : x); });
  const statuses = steps.map(function(_, i){
    return aiPlanNormStatus(plan.planStatus && plan.planStatus[i]);
  });
  const collapsed = (opts.collapsed !== undefined)
    ? !!opts.collapsed
    : (prev ? !!prev.collapsed : (plan.collapsed !== undefined ? !!plan.collapsed : true));
  const next = {
    steps: steps,
    planStatus: statuses,
    dirty: !!plan.dirty,
    collapsed: collapsed
  };
  _aiPlanCache[cid] = next;
  if(rt) rt.plan = next;
  if(typeof aiIsConvActive !== 'function' || aiIsConvActive(cid)){
    aiPlanStickyRenderFor(cid);
  }
}

function aiPlanClearDirty(convId){
  const cid = convId || (typeof aiS !== 'undefined' ? aiS.conversationId : '');
  const plan = aiPlanStickyGet(cid);
  if(!plan || !plan.dirty) return;
  plan.dirty = false;
  if(typeof aiIsConvActive !== 'function' || aiIsConvActive(cid)){
    aiPlanStickyRenderFor(cid);
  }
}

function aiPlanStickyRenderFor(convId){
  const cid = convId || (typeof aiS !== 'undefined' ? aiS.conversationId : '');
  if(typeof aiIsConvActive === 'function' && !aiIsConvActive(cid)) return;
  const box = document.getElementById('aiPlanSticky');
  if(!box) return;
  const plan = aiPlanStickyGet(cid);
  if(!plan || !plan.steps.length){
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  box.hidden = false;
  box.classList.toggle('is-open', !plan.collapsed);
  box.innerHTML = '';

  const hd = aiEl('button', 'ai-psticky-hd');
  hd.type = 'button';
  hd.setAttribute('aria-expanded', plan.collapsed ? 'false' : 'true');
  hd.appendChild(aiIconSpan('ai-plan-ico', aiToolIcon('update_plan')));
  hd.appendChild(aiEl('span', 'ai-psticky-ttl', QI18N.t('aic.exec_plan')));
  hd.appendChild(aiEl('span', 'ai-psticky-prog', aiPlanProgressText(plan.planStatus)));

  if(plan.collapsed){
    let curTxt = '';
    for(let i = 0; i < plan.steps.length; i++){
      if(plan.planStatus[i] === 'doing'){ curTxt = plan.steps[i]; break; }
    }
    if(!curTxt){
      for(let i = 0; i < plan.steps.length; i++){
        if(plan.planStatus[i] === 'pending'){ curTxt = plan.steps[i]; break; }
      }
    }
    if(curTxt){
      hd.appendChild(aiEl('span', 'ai-psticky-cur', curTxt));
    }
  }
  if(plan.dirty){
    hd.appendChild(aiEl('span', 'ai-psticky-dirty', QI18N.t('aic.plan_dirty_sync')));
  }
  const caret = aiEl('span', 'ai-psticky-caret');
  caret.innerHTML = (typeof qSvg === 'function') ? qSvg('ui_chevron_down', 'qi', 'aria-hidden="true"') : '▾';
  hd.appendChild(caret);
  hd.onclick = function(){
    plan.collapsed = !plan.collapsed;
    aiPlanCloseStatusMenu();
    aiPlanStickyRenderFor(cid);
  };
  box.appendChild(hd);

  if(!plan.collapsed){
    const list = aiEl('div', 'ai-psticky-body');
    const sig = aiPlanSig(plan.steps);
    plan.steps.forEach(function(txt, i){
      list.appendChild(aiPlanBuildStepRow(cid, txt, plan.planStatus[i], i, true, sig));
    });
    box.appendChild(list);
  }
}

async function aiPlanUserSetStatus(convId, idx, nextStatus, expectedSig){
  const cid = convId || (typeof aiS !== 'undefined' ? aiS.conversationId : '');
  const plan = aiPlanStickyGet(cid);
  if(!plan || idx < 0 || idx >= plan.steps.length) return;
  if(expectedSig && aiPlanSig(plan.steps) !== expectedSig) return;
  const st = aiPlanNormStatus(nextStatus);
  plan.planStatus[idx] = st;
  plan.dirty = true;
  aiPlanSyncCards(cid, plan.steps, plan.planStatus);
  try{
    const resp = await fetch(CORE + '/api/ai/conversations/' + encodeURIComponent(cid) + '/plan', {
      method: 'PATCH',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ index: idx, status: st, planStatus: plan.planStatus })
    });
    if(resp.ok){
      const j = await resp.json().catch(function(){ return null; });
      if(j && j.plan && Array.isArray(j.plan.steps) && j.plan.steps.length){
        aiPlanStickySet(cid, j.plan);
      }
    }
  }catch(e){}
}

function aiPlanCard(ev, live){
  const steps = (ev && ev.steps) || [];
  const rawSt = (ev && ev.planStatus) || [];
  const statuses = steps.map(function(_, i){ return aiPlanNormStatus(rawSt[i]); });
  const convId = (live && live.convId) || (typeof aiS !== 'undefined' ? aiS.conversationId : '');
  let card = live ? live.planEl : null;
  if(!card || !card.parentNode){
    card = aiEl('div', 'ai-plan');
    const hd = aiEl('div', 'ai-plan-hd');
    hd.appendChild(aiEl('span', 'ai-plan-ttl', QI18N.t('aic.exec_plan')));
    hd.insertBefore(aiIconSpan('ai-plan-ico', aiToolIcon('update_plan')), hd.firstChild);
    hd.appendChild(aiEl('span', 'ai-plan-prog', ''));
    card.appendChild(hd);
    card.appendChild(aiEl('div', 'ai-plan-steps'));
    if(live) live.planEl = card;
    // 与工具卡同口径：计划卡落在**当轮容器**里，卡之后的正文才排在卡下面
    const host = (live && aiTurnEnsure(live)) || document.getElementById('aiChat');
    if(host) aiTurnAppend(host, card);
  }
  const interactive = !!(live && live.interactive !== false);
  aiPlanFillCardEl(card, convId, steps, statuses, interactive);
  if(live && !live.isReplay){
    aiPlanStickySet(convId, { steps: steps, planStatus: statuses, dirty: false });
  }
  aiScroll(false, live && live.convId);
  return card;
}

/* ==================== 交互式提问向导卡（ask_user） ==================== */
function aiAskFormatSummaryVal(q, rawVal){
  if(rawVal == null) return '';
  const opts = Array.isArray(q && q.options) ? q.options : [];
  const labelOf = function(v){
    const sv = String(v == null ? '' : v).trim();
    if(!sv) return '';
    for(let i = 0; i < opts.length; i++){
      if(opts[i] && (opts[i].value === sv || opts[i].label === sv)){
        return opts[i].label || opts[i].value;
      }
    }
    return sv;
  };
  if(Array.isArray(rawVal)){
    return rawVal.map(labelOf).filter(Boolean).join('、');
  }
  return labelOf(rawVal);
}

function aiQuestionResolvePendingInHost(host, convId){
  if(host){
    host.querySelectorAll('.ai-ask.is-pending').forEach(function(card){
      if(typeof card.__markResolved === 'function'){
        card.__markResolved('skipped', null);
      }
    });
  }
  if(typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.setPendingQuestion){
    AISIDEBAR.setPendingQuestion(convId, null);
  }
}

async function aiSubmitQuestionResponse(convId, qObj, skipped, answers){
  const cid = convId || (typeof aiS !== 'undefined' ? aiS.conversationId : '');
  const rt = (typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.ensureRuntime)
    ? AISIDEBAR.ensureRuntime(cid)
    : null;
  if(rt && rt.sending) return;
  if(typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.setPendingQuestion){
    AISIDEBAR.setPendingQuestion(cid, null);
  }
  const permEl = document.getElementById('aiPerm');
  const effEl = document.getElementById('aiEffort');
  const flowEntries = ((rt ? rt.flowIds : (typeof aiS !== 'undefined' ? aiS.flowIds : [])) || []).slice();
  const displayMessage = skipped
    ? QI18N.t('aic.ask_user_skipped_msg')
    : QI18N.t('aic.ask_user_answered_msg');
  const item = {
    id: 'ask-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
    conversationId: cid,
    projectId: (rt ? rt.projectId : (typeof aiS !== 'undefined' ? aiS.projectId : '')) || '',
    message: '',
    displayMessage: displayMessage,
    images: [],
    imagePreviews: [],
    flowEntries: flowEntries,
    model: (rt && rt.model) || (typeof aiS !== 'undefined' ? aiS.model : '') || '',
    profileId: (rt && rt.profileId) || (typeof aiS !== 'undefined' ? aiS.profileId : '') || '',
    reasoningEffort: (rt && rt.reasoningEffort) || (effEl ? effEl.value : ''),
    permission: (rt && rt.permission) || (permEl ? permEl.value : (typeof aiS !== 'undefined' ? aiS.permission : 'approve')),
    questionResponse: {
      questionId: (qObj && qObj.id) || '',
      skipped: !!skipped,
      answers: skipped ? undefined : (answers || {})
    },
    createdAt: Date.now()
  };
  if(typeof aiDispatchItem === 'function'){
    await aiDispatchItem(item);
  }
}

function aiQuestionCard(qObj, opts){
  opts = opts || {};
  if(!qObj || !Array.isArray(qObj.questions) || !qObj.questions.length) return null;
  const convId = opts.convId || (opts.live && opts.live.convId) || (typeof aiS !== 'undefined' ? aiS.conversationId : '');
  const questions = qObj.questions;
  const card = aiEl('div', 'ai-ask ai-seg');
  card.dataset.questionId = qObj.id || '';
  card.dataset.convId = convId || '';

  const state = {
    status: qObj.status || 'pending',
    answers: (qObj.answers && typeof qObj.answers === 'object') ? Object.assign({}, qObj.answers) : {},
    stepIdx: 0,
    customOn: {},
    customVal: {},
    submitting: false
  };

  function collectCleanAnswers(){
    const out = {};
    questions.forEach(function(q){
      const qid = q.id;
      if(q.type === 'multiple'){
        const arr = Array.isArray(state.answers[qid]) ? state.answers[qid].slice() : [];
        if(q.allowCustom && state.customOn[qid]){
          const cv = String(state.customVal[qid] || '').trim();
          if(cv && arr.indexOf(cv) < 0) arr.push(cv);
        }
        if(arr.length) out[qid] = arr;
      }else if(q.type === 'single'){
        if(q.allowCustom && state.customOn[qid]){
          const cv = String(state.customVal[qid] || '').trim();
          if(cv) out[qid] = cv;
        }else{
          const sv = String(state.answers[qid] || '').trim();
          if(sv) out[qid] = sv;
        }
      }else{
        const tv = String(state.answers[qid] || '').trim();
        if(tv) out[qid] = tv;
      }
    });
    return out;
  }

  function hasAnswerFor(q){
    const qid = q.id;
    if(q.type === 'multiple'){
      const arr = Array.isArray(state.answers[qid]) ? state.answers[qid] : [];
      if(arr.length) return true;
      return !!(q.allowCustom && state.customOn[qid] && String(state.customVal[qid] || '').trim());
    }
    if(q.type === 'single' && q.allowCustom && state.customOn[qid]){
      return !!String(state.customVal[qid] || '').trim();
    }
    return !!String(state.answers[qid] || '').trim();
  }

  function renderReadonly(){
    card.classList.remove('is-pending');
    card.classList.add('is-done', state.status === 'skipped' ? 'is-skipped' : 'is-answered');
    card.innerHTML = '';

    const hd = aiEl('div', 'ai-ask-hd');
    hd.appendChild(aiEl('span', 'ai-ask-ico', '?'));
    hd.appendChild(aiEl('span', 'ai-ask-ttl', qObj.title || QI18N.t('aic.ask_title')));
    hd.appendChild(aiEl(
      'span',
      'ai-ask-status ' + (state.status === 'skipped' ? 'is-skipped' : 'is-answered'),
      state.status === 'skipped' ? QI18N.t('aic.ask_status_skipped') : QI18N.t('aic.ask_status_answered')
    ));
    card.appendChild(hd);

    const sum = aiEl('div', 'ai-ask-summary');
    if(state.status === 'skipped'){
      sum.appendChild(aiEl('div', 'ai-ask-skipnote', QI18N.t('aic.ask_skipped_note')));
    }else{
      questions.forEach(function(q, i){
        const row = aiEl('div', 'ai-ask-sum-row');
        row.appendChild(aiEl('span', 'ai-ask-sum-q', (questions.length > 1 ? ((i + 1) + '. ') : '') + (q.title || q.id)));
        const valTxt = aiAskFormatSummaryVal(q, state.answers[q.id]);
        row.appendChild(aiEl('span', 'ai-ask-sum-a' + (valTxt ? '' : ' is-empty'), valTxt || QI18N.t('aic.ask_unanswered')));
        sum.appendChild(row);
      });
    }
    card.appendChild(sum);
  }

  function renderPending(){
    card.classList.add('is-pending');
    card.classList.remove('is-done', 'is-skipped', 'is-answered');
    card.innerHTML = '';

    const q = questions[state.stepIdx] || questions[0];
    const total = questions.length;

    const hd = aiEl('div', 'ai-ask-hd');
    hd.appendChild(aiEl('span', 'ai-ask-ico', '?'));
    hd.appendChild(aiEl('span', 'ai-ask-ttl', qObj.title || QI18N.t('aic.ask_title')));
    if(total > 1){
      hd.appendChild(aiEl('span', 'ai-ask-step-badge', (state.stepIdx + 1) + ' / ' + total));
    }
    card.appendChild(hd);

    if(total > 1){
      const dots = aiEl('div', 'ai-ask-dots');
      questions.forEach(function(item, i){
        const dot = aiEl('button', 'ai-ask-dot' + (i === state.stepIdx ? ' cur' : '') + (hasAnswerFor(item) ? ' filled' : ''), String(i + 1));
        dot.type = 'button';
        if(item.title) dot.setAttribute('data-tip', item.title);
        dot.onclick = function(){
          state.stepIdx = i;
          renderPending();
        };
        dots.appendChild(dot);
      });
      card.appendChild(dots);
    }

    const body = aiEl('div', 'ai-ask-body');
    body.appendChild(aiEl('div', 'ai-ask-qtitle', (total > 1 ? ((state.stepIdx + 1) + '. ') : '') + (q.title || '')));
    if(q.subtitle){
      body.appendChild(aiEl('div', 'ai-ask-qsub', q.subtitle));
    }

    if(q.type === 'text'){
      const ta = document.createElement('textarea');
      ta.className = 'rpd-ta ai-ask-ta';
      ta.rows = 2;
      ta.placeholder = q.placeholder || QI18N.t('aic.ask_text_ph');
      ta.value = String(state.answers[q.id] || '');
      ta.oninput = function(){ state.answers[q.id] = ta.value; };
      body.appendChild(ta);
    }else{
      const optsWrap = aiEl('div', 'ai-ask-opts');
      const isMulti = (q.type === 'multiple');
      const curArr = isMulti ? (Array.isArray(state.answers[q.id]) ? state.answers[q.id] : []) : [];
      const curSingle = !isMulti ? String(state.answers[q.id] || '') : '';

      (q.options || []).forEach(function(opt){
        const val = opt.value || opt.label;
        const selected = isMulti ? (curArr.indexOf(val) >= 0) : (!state.customOn[q.id] && curSingle === val);
        const btn = aiEl('button', 'ai-ask-opt' + (selected ? ' on' : ''));
        btn.type = 'button';
        btn.setAttribute('aria-pressed', selected ? 'true' : 'false');

        const ind = aiEl('span', 'ai-ask-ind ' + (isMulti ? 'is-chk' : 'is-rad'));
        btn.appendChild(ind);

        const main = aiEl('span', 'ai-ask-opt-main');
        const rowTop = aiEl('span', 'ai-ask-opt-top');
        rowTop.appendChild(aiEl('span', 'ai-ask-opt-lbl', opt.label || val));
        if(opt.recommended){
          rowTop.appendChild(aiEl('span', 'ai-ask-rec', QI18N.t('aic.ask_recommended')));
        }
        main.appendChild(rowTop);
        if(opt.description){
          main.appendChild(aiEl('span', 'ai-ask-opt-desc', opt.description));
        }
        btn.appendChild(main);

        btn.onclick = function(){
          if(isMulti){
            const next = Array.isArray(state.answers[q.id]) ? state.answers[q.id].slice() : [];
            const pos = next.indexOf(val);
            if(pos >= 0) next.splice(pos, 1); else next.push(val);
            state.answers[q.id] = next;
          }else{
            state.customOn[q.id] = false;
            state.answers[q.id] = (curSingle === val && !state.customOn[q.id]) ? '' : val;
          }
          renderPending();
        };
        optsWrap.appendChild(btn);
      });

      if(q.allowCustom){
        const cOn = !!state.customOn[q.id];
        const cBtn = aiEl('button', 'ai-ask-opt is-custom' + (cOn ? ' on' : ''));
        cBtn.type = 'button';
        cBtn.setAttribute('aria-pressed', cOn ? 'true' : 'false');
        cBtn.appendChild(aiEl('span', 'ai-ask-ind ' + (isMulti ? 'is-chk' : 'is-rad')));
        cBtn.appendChild(aiEl('span', 'ai-ask-opt-lbl', QI18N.t('aic.ask_custom_opt')));
        cBtn.onclick = function(){
          state.customOn[q.id] = !cOn;
          if(!isMulti && state.customOn[q.id]){
            state.answers[q.id] = '';
          }
          renderPending();
          if(state.customOn[q.id]){
            const inp = card.querySelector('.ai-ask-custom');
            if(inp){ try{ inp.focus(); }catch(e){} }
          }
        };
        optsWrap.appendChild(cBtn);

        if(cOn){
          const cinp = document.createElement('input');
          cinp.type = 'text';
          cinp.className = 'finput ai-ask-custom';
          cinp.placeholder = q.placeholder || QI18N.t('aic.ask_custom_ph');
          cinp.value = String(state.customVal[q.id] || '');
          cinp.oninput = function(){ state.customVal[q.id] = cinp.value; };
          optsWrap.appendChild(cinp);
        }
      }
      body.appendChild(optsWrap);
    }
    card.appendChild(body);

    const ft = aiEl('div', 'ai-ask-ft');
    const skipBtn = aiEl('button', 'btn sm ai-ask-skip', QI18N.t('aic.ask_skip'));
    skipBtn.type = 'button';
    skipBtn.disabled = state.submitting;
    skipBtn.onclick = function(){
      if(state.submitting) return;
      state.submitting = true;
      card.__markResolved('skipped', null);
      aiSubmitQuestionResponse(convId, qObj, true, null);
    };
    ft.appendChild(skipBtn);
    ft.appendChild(aiEl('span', 'sp'));

    if(total > 1 && state.stepIdx > 0){
      const prevBtn = aiEl('button', 'btn sm', QI18N.t('aic.ask_prev'));
      prevBtn.type = 'button';
      prevBtn.onclick = function(){
        state.stepIdx = Math.max(0, state.stepIdx - 1);
        renderPending();
      };
      ft.appendChild(prevBtn);
    }

    if(total > 1 && state.stepIdx < total - 1){
      const nextBtn = aiEl('button', 'btn sm primary', QI18N.t('aic.ask_next'));
      nextBtn.type = 'button';
      nextBtn.onclick = function(){
        state.stepIdx = Math.min(total - 1, state.stepIdx + 1);
        renderPending();
      };
      ft.appendChild(nextBtn);
    }else{
      const subBtn = aiEl('button', 'btn sm primary', QI18N.t('aic.ask_submit'));
      subBtn.type = 'button';
      subBtn.disabled = state.submitting;
      subBtn.onclick = function(){
        if(state.submitting) return;
        state.submitting = true;
        const clean = collectCleanAnswers();
        card.__markResolved('answered', clean);
        aiSubmitQuestionResponse(convId, qObj, false, clean);
      };
      ft.appendChild(subBtn);
    }
    card.appendChild(ft);
  }

  card.__markResolved = function(status, answers){
    state.status = status || 'skipped';
    if(answers && typeof answers === 'object'){
      state.answers = Object.assign({}, answers);
    }
    renderReadonly();
  };

  const isPending = (!opts.readonly && (!state.status || state.status === 'pending'));
  if(isPending) renderPending(); else renderReadonly();

  const host = opts.turn || (opts.live && aiTurnEnsure(opts.live)) || opts.host || document.getElementById('aiChat');
  if(host){
    if(opts.turn || (opts.live && opts.live.turn)){
      aiTurnAppend(host, card);
    }else{
      host.appendChild(card);
    }
  }
  if(!opts.isReplay) aiScroll(false, convId);
  return card;
}

/* ==================== 对话页：抓包条目多选弹窗（实时列表 / 历史批次） ==================== */
const AI_FLOW_PICK_MAX = 20;
const AI_FP_ROW_H = 28;
const AI_FP_OVERSCAN = 10;
const AI_FP_HIST_PAGE = 500;
const _aiFp = {
  open: false,
  bound: false,
  tab: 'live',          // 'live' | 'history'
  batchId: '',
  onlySel: false,
  sortKey: 'id',        // 'id' | 'method' | 'status' | 'duration' | 'size' | 'time'
  sortDir: 'desc',      // 'asc' | 'desc'
  liveRows: [],
  batches: [],
  batchCache: {},       // batchId -> { rows:[], total:0, offset:0, hasMore:false, loadingMore:false }
  selected: new Map(),  // cacheKey -> normalized flow entry
  viewRows: [],
  lastIdx: -1,
  vStart: -1,
  vEnd: -1,
  vRaf: 0,
  loading: false,
  loadSeq: 0,
  moreSeq: 0
};

function aiFpKey(id, batch){
  const b = batch || '';
  return b ? (b + '\u0000' + id) : String(id || '');
}

function aiFpBatchTitle(b){
  if(!b) return '';
  let name = String(b.name || '').trim();
  if(!name && b.startedAt){
    try{
      const d = new Date(Number(b.startedAt));
      const pad = function(n){ return n < 10 ? ('0' + n) : String(n); };
      name = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    }catch(_e){}
  }
  if(!name) name = b.id || '';
  const cnt = Number(b.count || 0);
  return cnt ? (name + ' (' + cnt + ')') : name;
}

function aiFpAppLabel(raw){
  if(!raw) return '';
  if(typeof flowApp === 'function'){
    try{
      const info = flowApp(raw);
      if(info && info.label && info.label !== QI18N.t('fc.unknown_app')) return String(info.label);
    }catch(_e){}
  }
  return String(raw.appName || raw.appPackage || raw.processName || '');
}

function aiFpNormFlow(raw, batch){
  if(!raw || !raw.id) return null;
  const id = String(raw.id);
  const method = String(raw.method || '').toUpperCase();
  const statusCode = Number(raw.statusCode || 0);
  const url = String(raw.url || (typeof flowURL === 'function' ? flowURL(raw) : '') || id);
  const host = String(raw.host || '');
  const nid = (typeof numId === 'function') ? numId(id) : (parseInt(id.replace(/^f-/, ''), 10) || 0);
  const appText = aiFpAppLabel(raw);
  const remark = String(raw.remark || '');
  const item = {
    id: id,
    _numId: nid,
    batch: batch || '',
    method: method,
    statusCode: statusCode,
    url: url,
    host: host,
    path: String(raw.path || ''),
    scheme: String(raw.scheme || ''),
    respContentType: String(raw.respContentType || ''),
    reqContentType: String(raw.reqContentType || ''),
    isWebSocket: !!raw.isWebSocket,
    tunnel: !!raw.tunnel,
    pending: !!raw.pending,
    error: String(raw.error || ''),
    notes: Array.isArray(raw.notes) ? raw.notes : [],
    durationMs: (raw.durationMs != null) ? Number(raw.durationMs) : null,
    totalSize: (raw.totalSize != null) ? Number(raw.totalSize) : null,
    reqHeadersSize: Number(raw.reqHeadersSize || 0),
    respHeadersSize: Number(raw.respHeadersSize || 0),
    reqBodySize: (raw.reqBodySize != null) ? Number(raw.reqBodySize) : null,
    respBodySize: (raw.respBodySize != null) ? Number(raw.respBodySize) : null,
    reqSize: Number(raw.reqSize || 0),
    respSize: Number(raw.respSize || 0),
    reqStartMs: Number(raw.reqStartMs || 0),
    appName: String(raw.appName || ''),
    appPackage: String(raw.appPackage || ''),
    processName: String(raw.processName || ''),
    remark: remark,
    replay: !!raw.replay,
    live: raw.live !== false
  };
  item._sizeVal = (typeof flowTotalSize === 'function') ? flowTotalSize(item) : (item.totalSize || item.respSize || 0);
  item._hay = (id + ' ' + nid + ' ' + method + ' ' + (statusCode || '') + ' ' + url + ' ' + host + ' ' + appText + ' ' + remark).toLowerCase();
  return item;
}

function aiFpEnrichSelected(rows){
  if(!rows || !rows.length || !_aiFp.selected.size) return;
  for(let i = 0; i < rows.length; i++){
    const f = rows[i];
    const key = aiFpKey(f.id, f.batch);
    if(_aiFp.selected.has(key)){
      _aiFp.selected.set(key, f);
    }
  }
}

function aiFpPulseFade(){
  const listEl = document.getElementById('aiFpList');
  if(!listEl) return;
  listEl.classList.remove('is-fade');
  void listEl.offsetWidth;
  listEl.classList.add('is-fade');
}

function aiFpSyncTabInd(animate){
  const tabsEl = document.getElementById('aiFpTabs');
  if(!tabsEl || typeof syncTabIndicator !== 'function') return;
  const opts = {
    variant: 'seg',
    activeSel: '.qseg-btn.on',
    keyAttr: 'data-fp-tab',
    animate: !!animate
  };
  if(animate){
    syncTabIndicator(tabsEl, opts);
  }else if(typeof scheduleTabIndicator === 'function'){
    scheduleTabIndicator(tabsEl, opts);
  }else{
    syncTabIndicator(tabsEl, opts);
  }
}

function aiFpSyncSortHead(){
  const ths = document.querySelectorAll('#aiFpTable thead th[data-fp-sort]');
  Array.prototype.forEach.call(ths, function(th){
    const k = th.getAttribute('data-fp-sort');
    const on = (k === _aiFp.sortKey);
    th.classList.toggle('is-sort', on);
    th.setAttribute('aria-sort', on ? (_aiFp.sortDir === 'asc' ? 'ascending' : 'descending') : 'none');
    const ico = th.querySelector('.ai-fp-sort-ico');
    if(ico) ico.textContent = on ? (_aiFp.sortDir === 'asc' ? '▲' : '▼') : '';
  });
}

function aiFpSyncFooter(){
  const cntEl = document.getElementById('aiFpCount');
  const n = _aiFp.selected.size;
  if(cntEl) cntEl.textContent = QI18N.t('aic.pick_flows_sel_count', { n: n, max: AI_FLOW_PICK_MAX });
  const onlyBtn = document.getElementById('aiFpOnlySel');
  if(onlyBtn){
    onlyBtn.classList.toggle('on', _aiFp.onlySel);
    onlyBtn.setAttribute('aria-pressed', _aiFp.onlySel ? 'true' : 'false');
    if(typeof setBtnDisabled === 'function'){
      setBtnDisabled(onlyBtn, n === 0 && !_aiFp.onlySel, n === 0 && !_aiFp.onlySel ? QI18N.t('aic.pick_flows_empty_sel') : '');
    }else{
      onlyBtn.disabled = (n === 0 && !_aiFp.onlySel);
    }
  }
  const clrBtn = document.getElementById('aiFpClearSel');
  if(clrBtn){
    if(typeof setBtnDisabled === 'function'){
      setBtnDisabled(clrBtn, n === 0, n === 0 ? QI18N.t('aic.pick_flows_empty_sel') : '');
    }else{
      clrBtn.disabled = (n === 0);
    }
  }
}

function aiFpSyncMoreWrap(){
  const wrap = document.getElementById('aiFpMoreWrap');
  const btn = document.getElementById('aiFpMoreBtn');
  if(!wrap || !btn) return;
  const cache = (_aiFp.tab === 'history' && !_aiFp.onlySel && _aiFp.batchId) ? _aiFp.batchCache[_aiFp.batchId] : null;
  if(!cache || !cache.hasMore || _aiFp.loading){
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  btn.disabled = !!cache.loadingMore;
  const rem = Math.max(0, Number(cache.total || 0) - (cache.rows ? cache.rows.length : 0));
  if(cache.loadingMore){
    btn.textContent = QI18N.t('aic.pick_flows_loading_more');
  }else if(rem > 0){
    btn.textContent = QI18N.t('aic.pick_flows_load_more_rem', { n: rem });
  }else{
    btn.textContent = QI18N.t('aic.pick_flows_load_more');
  }
}

function aiFpSortValue(f, key){
  switch(key){
    case 'id': return f._numId || 0;
    case 'method': return f.method || '';
    case 'status': return f.statusCode || 0;
    case 'duration': return (f.pending || f.durationMs == null) ? -1 : f.durationMs;
    case 'size': return f.pending ? -1 : (f._sizeVal || 0);
    case 'time': return f.reqStartMs || 0;
    default: return f._numId || 0;
  }
}

function aiFpBuildRowHTML(f, idx, atCap){
  const key = aiFpKey(f.id, f.batch);
  const isSel = _aiFp.selected.has(key);
  const escFn = (typeof qEsc === 'function') ? qEsc : (typeof esc === 'function' ? esc : function(s){ return String(s == null ? '' : s); });
  const trCls = (isSel ? 'is-sel' : '') + (!isSel && atCap ? ' is-cap' : '');
  const dotHtml = (typeof resultDot === 'function') ? resultDot(f) : '';
  const icoHtml = (typeof flowIcon === 'function') ? flowIcon(f) : '';
  const rpHtml = (typeof replayMark === 'function') ? replayMark(f) : '';
  const histHtml = (_aiFp.onlySel && f.batch)
    ? '<span class="ai-chip-hist">' + escFn(QI18N.t('aic.pick_flows_hist_badge')) + '</span>'
    : '';
  const idTxt = f._numId ? String(f._numId) : escFn(f.id);
  const stTxt = f.statusCode ? String(f.statusCode) : '—';
  const durTxt = f.pending ? '—' : ((typeof fmtDur === 'function') ? fmtDur(f.durationMs) : (f.durationMs != null ? (Math.round(f.durationMs) + 'ms') : '—'));
  const sizeTxt = f.pending ? '—' : ((typeof fmtSize === 'function') ? (f._sizeVal ? fmtSize(f._sizeVal) : '—') : '—');
  const timeTxt = (f.reqStartMs && typeof fmtTimeB === 'function') ? fmtTimeB(f.reqStartMs) : '—';
  return '<tr data-fp-key="' + escFn(key) + '" data-fp-idx="' + idx + '"' + (trCls ? ' class="' + trCls.trim() + '"' : '') + '>'
    + '<td class="ai-fp-c-chk"><input type="checkbox"' + (isSel ? ' checked' : '') + '></td>'
    + '<td class="ai-fp-c-res">' + dotHtml + '</td>'
    + '<td>' + idTxt + '</td>'
    + '<td class="ai-fp-c-ico">' + icoHtml + '</td>'
    + '<td>' + escFn(f.method || 'HTTP') + '</td>'
    + '<td class="ai-fp-c-url"><div class="ai-fp-url-wrap">' + histHtml + rpHtml + '<span class="ai-fp-url-tx">' + escFn(f.url || f.id) + '</span></div></td>'
    + '<td>' + stTxt + '</td>'
    + '<td class="ai-fp-c-num">' + escFn(durTxt) + '</td>'
    + '<td class="ai-fp-c-num">' + escFn(sizeTxt) + '</td>'
    + '<td class="ai-fp-c-time">' + escFn(timeTxt) + '</td>'
    + '</tr>';
}

function aiFpRenderViewport(force){
  const listEl = document.getElementById('aiFpList');
  const bodyEl = document.getElementById('aiFpBody');
  const emptyEl = document.getElementById('aiFpEmpty');
  if(!listEl || !bodyEl) return;
  const rows = _aiFp.viewRows || [];
  const total = rows.length;
  if(!total){
    if(bodyEl.innerHTML !== '') bodyEl.innerHTML = '';
    _aiFp.vStart = -1;
    _aiFp.vEnd = -1;
    if(emptyEl){
      let msg = '';
      if(_aiFp.loading){
        msg = QI18N.t('aic.pick_flows_loading');
      }else if(_aiFp.onlySel && !_aiFp.selected.size){
        msg = QI18N.t('aic.pick_flows_empty_sel');
      }else{
        const qEl = document.getElementById('aiFpSearch');
        const hasQ = !!(qEl && String(qEl.value || '').trim());
        const src = _aiFp.onlySel
          ? Array.from(_aiFp.selected.values())
          : (_aiFp.tab === 'history'
            ? ((_aiFp.batchCache[_aiFp.batchId] && _aiFp.batchCache[_aiFp.batchId].rows) || [])
            : (_aiFp.liveRows || []));
        if(!src.length){
          msg = QI18N.t(_aiFp.onlySel ? 'aic.pick_flows_empty_sel' : (_aiFp.tab === 'history' ? 'aic.pick_flows_empty_hist' : 'aic.pick_flows_empty_live'));
        }else if(hasQ){
          msg = QI18N.t('aic.pick_flows_empty_match');
        }else{
          msg = QI18N.t(_aiFp.tab === 'history' ? 'aic.pick_flows_empty_hist' : 'aic.pick_flows_empty_live');
        }
      }
      emptyEl.textContent = msg;
      emptyEl.hidden = false;
    }
    aiFpSyncMoreWrap();
    aiFpSyncFooter();
    return;
  }
  if(emptyEl) emptyEl.hidden = true;
  const viewH = listEl.clientHeight || 420;
  const scrollTop = Math.max(0, listEl.scrollTop || 0);
  const start = Math.max(0, Math.floor(scrollTop / AI_FP_ROW_H) - AI_FP_OVERSCAN);
  const end = Math.min(total, Math.ceil((scrollTop + viewH) / AI_FP_ROW_H) + AI_FP_OVERSCAN);
  if(!force && start === _aiFp.vStart && end === _aiFp.vEnd){
    return;
  }
  _aiFp.vStart = start;
  _aiFp.vEnd = end;
  const atCap = _aiFp.selected.size >= AI_FLOW_PICK_MAX;
  const parts = [];
  if(start > 0){
    parts.push('<tr class="vpad"><td colspan="10" style="height:' + (start * AI_FP_ROW_H) + 'px"></td></tr>'); // ssot-allow: 虚拟滚动动态占位高度
  }
  for(let i = start; i < end; i++){
    parts.push(aiFpBuildRowHTML(rows[i], i, atCap));
  }
  if(end < total){
    parts.push('<tr class="vpad"><td colspan="10" style="height:' + ((total - end) * AI_FP_ROW_H) + 'px"></td></tr>'); // ssot-allow: 虚拟滚动动态占位高度
  }
  bodyEl.innerHTML = parts.join('');
  aiFpSyncMoreWrap();
  aiFpSyncFooter();
}

function aiFpSyncSelectionInPlace(){
  const bodyEl = document.getElementById('aiFpBody');
  if(!bodyEl) return;
  const atCap = _aiFp.selected.size >= AI_FLOW_PICK_MAX;
  const trs = bodyEl.querySelectorAll('tr[data-fp-key]');
  for(let i = 0; i < trs.length; i++){
    const tr = trs[i];
    const key = tr.getAttribute('data-fp-key') || '';
    const isSel = _aiFp.selected.has(key);
    tr.classList.toggle('is-sel', isSel);
    tr.classList.toggle('is-cap', !isSel && atCap);
    const ck = tr.querySelector('input[type="checkbox"]');
    if(ck && ck.checked !== isSel) ck.checked = isSel;
  }
  aiFpSyncFooter();
}

function aiFpRenderList(opts){
  opts = opts || {};
  if(_aiFp.loading){
    _aiFp.viewRows = [];
    aiFpRenderViewport(true);
    return;
  }
  const src = _aiFp.onlySel
    ? Array.from(_aiFp.selected.values())
    : (_aiFp.tab === 'history'
      ? ((_aiFp.batchCache[_aiFp.batchId] && _aiFp.batchCache[_aiFp.batchId].rows) || [])
      : (_aiFp.liveRows || []));
  const qEl = document.getElementById('aiFpSearch');
  const qRaw = qEl ? String(qEl.value || '').trim().toLowerCase() : '';
  const tokens = qRaw ? qRaw.split(/\s+/).filter(Boolean) : [];
  let rows = tokens.length ? src.filter(function(f){
    const hay = f._hay || '';
    for(let i = 0; i < tokens.length; i++){
      if(hay.indexOf(tokens[i]) < 0) return false;
    }
    return true;
  }) : src.slice();

  const sk = _aiFp.sortKey || 'id';
  const mul = (_aiFp.sortDir === 'asc') ? 1 : -1;
  rows.sort(function(a, b){
    const va = aiFpSortValue(a, sk);
    const vb = aiFpSortValue(b, sk);
    let cmp = 0;
    if(typeof va === 'string' || typeof vb === 'string'){
      cmp = String(va).localeCompare(String(vb));
    }else{
      cmp = (va < vb) ? -1 : (va > vb ? 1 : 0);
    }
    if(cmp !== 0) return cmp * mul;
    return (b._numId - a._numId);
  });

  _aiFp.viewRows = rows;
  _aiFp.lastIdx = -1;
  if(opts.resetScroll){
    const listEl = document.getElementById('aiFpList');
    if(listEl) listEl.scrollTop = 0;
  }
  aiFpSyncSortHead();
  aiFpRenderViewport(true);
  if(opts.fade) aiFpPulseFade();
}

function aiFpHandleRowToggle(idx, shiftKey){
  const rows = _aiFp.viewRows || [];
  if(idx < 0 || idx >= rows.length) return;
  const target = rows[idx];
  const targetKey = aiFpKey(target.id, target.batch);
  const wantSel = !_aiFp.selected.has(targetKey);
  let hitCap = false;

  if(shiftKey && _aiFp.lastIdx >= 0 && _aiFp.lastIdx < rows.length){
    const lo = Math.min(_aiFp.lastIdx, idx);
    const hi = Math.max(_aiFp.lastIdx, idx);
    for(let i = lo; i <= hi; i++){
      const f = rows[i];
      const k = aiFpKey(f.id, f.batch);
      if(wantSel){
        if(!_aiFp.selected.has(k)){
          if(_aiFp.selected.size >= AI_FLOW_PICK_MAX){
            hitCap = true;
            break;
          }
          _aiFp.selected.set(k, f);
        }
      }else{
        _aiFp.selected.delete(k);
      }
    }
  }else{
    if(wantSel){
      if(_aiFp.selected.size >= AI_FLOW_PICK_MAX){
        hitCap = true;
      }else{
        _aiFp.selected.set(targetKey, target);
      }
    }else{
      _aiFp.selected.delete(targetKey);
    }
  }
  _aiFp.lastIdx = idx;
  aiFpSyncSelectionInPlace();
  if(hitCap){
    toast(QI18N.t('aic.pick_flows_max_reached', { max: AI_FLOW_PICK_MAX }));
  }
}

async function aiFpLoadLive(){
  const seq = ++_aiFp.loadSeq;
  _aiFp.loading = true;
  aiFpRenderList({ resetScroll: true });
  try{
    const r = await fetch(CORE + '/api/flows?lite=1', { cache: 'no-store' });
    if(seq !== _aiFp.loadSeq) return;
    const j = r.ok ? await r.json() : [];
    const arr = Array.isArray(j) ? j : (Array.isArray(j && j.flows) ? j.flows : []);
    const norm = [];
    for(let i = arr.length - 1; i >= 0; i--){
      const item = aiFpNormFlow(arr[i], '');
      if(item) norm.push(item);
    }
    _aiFp.liveRows = norm;
    aiFpEnrichSelected(norm);
  }catch(_e){
    if(seq === _aiFp.loadSeq) _aiFp.liveRows = [];
  }
  if(seq === _aiFp.loadSeq){
    _aiFp.loading = false;
    aiFpRenderList({ fade: true });
  }
}

async function aiFpLoadHistoryBatch(bid, opts){
  opts = opts || {};
  const append = !!opts.append;
  if(!bid){
    _aiFp.loading = false;
    aiFpRenderList({ resetScroll: true });
    return;
  }
  const existing = _aiFp.batchCache[bid];
  if(append){
    if(!existing || !existing.hasMore || existing.loadingMore) return;
    existing.loadingMore = true;
    aiFpSyncMoreWrap();
    const mseq = ++_aiFp.moreSeq;
    try{
      const url = CORE + '/api/history/batch/' + encodeURIComponent(bid)
        + '?lite=1&offset=' + encodeURIComponent(String(existing.offset || 0))
        + '&limit=' + AI_FP_HIST_PAGE + '&order=desc';
      const r = await fetch(url, { cache: 'no-store' });
      if(mseq !== _aiFp.moreSeq || _aiFp.batchId !== bid) return;
      const j = r.ok ? await r.json() : null;
      const arr = (j && Array.isArray(j.flows)) ? j.flows : [];
      const seen = new Set(existing.rows.map(function(x){ return x.id; }));
      const added = [];
      for(let i = 0; i < arr.length; i++){
        const item = aiFpNormFlow(arr[i], bid);
        if(item && !seen.has(item.id)){
          seen.add(item.id);
          existing.rows.push(item);
          added.push(item);
        }
      }
      aiFpEnrichSelected(added);
      existing.offset = Number(j && j.offset != null ? j.offset : existing.offset) + arr.length;
      existing.total = Number(j && j.total != null ? j.total : existing.rows.length);
      existing.hasMore = !!(j && j.hasMore && arr.length > 0);
    }catch(_e){
      if(existing) existing.hasMore = false;
    }finally{
      if(existing) existing.loadingMore = false;
    }
    if(mseq === _aiFp.moreSeq && _aiFp.batchId === bid){
      aiFpRenderList();
    }
    return;
  }

  const seq = ++_aiFp.loadSeq;
  _aiFp.loading = true;
  aiFpRenderList({ resetScroll: true });
  try{
    const url = CORE + '/api/history/batch/' + encodeURIComponent(bid)
      + '?lite=1&offset=0&limit=' + AI_FP_HIST_PAGE + '&order=desc';
    const r = await fetch(url, { cache: 'no-store' });
    if(seq !== _aiFp.loadSeq) return;
    const j = r.ok ? await r.json() : null;
    const arr = (j && Array.isArray(j.flows)) ? j.flows : [];
    const norm = [];
    for(let i = 0; i < arr.length; i++){
      const item = aiFpNormFlow(arr[i], bid);
      if(item) norm.push(item);
    }
    aiFpEnrichSelected(norm);
    _aiFp.batchCache[bid] = {
      rows: norm,
      total: Number(j && j.total != null ? j.total : norm.length),
      offset: arr.length,
      hasMore: !!(j && j.hasMore && arr.length > 0),
      loadingMore: false
    };
  }catch(_e){
    if(seq === _aiFp.loadSeq){
      _aiFp.batchCache[bid] = { rows: [], total: 0, offset: 0, hasMore: false, loadingMore: false };
    }
  }
  if(seq === _aiFp.loadSeq){
    _aiFp.loading = false;
    aiFpRenderList({ fade: true });
  }
}

async function aiFpLoadHistoryBatches(){
  const seq = ++_aiFp.loadSeq;
  _aiFp.loading = true;
  aiFpRenderList({ resetScroll: true });
  try{
    const r = await fetch(CORE + '/api/history/batches', { cache: 'no-store' });
    if(seq !== _aiFp.loadSeq) return;
    const j = r.ok ? await r.json() : null;
    _aiFp.batches = (j && Array.isArray(j.batches)) ? j.batches : [];
  }catch(_e){
    if(seq === _aiFp.loadSeq) _aiFp.batches = [];
  }
  if(seq !== _aiFp.loadSeq) return;
  const sel = document.getElementById('aiFpBatch');
  if(sel){
    sel.innerHTML = '';
    _aiFp.batches.forEach(function(b){
      if(!b || !b.id) return;
      const opt = document.createElement('option');
      opt.value = b.id;
      opt.textContent = aiFpBatchTitle(b);
      sel.appendChild(opt);
    });
    if(!_aiFp.batchId || !_aiFp.batches.some(function(b){ return b && b.id === _aiFp.batchId; })){
      _aiFp.batchId = (_aiFp.batches[0] && _aiFp.batches[0].id) || '';
    }
    sel.value = _aiFp.batchId;
    if(typeof qsSyncEl === 'function') qsSyncEl(sel);
  }
  if(_aiFp.batchId){
    await aiFpLoadHistoryBatch(_aiFp.batchId);
  }else{
    _aiFp.loading = false;
    aiFpRenderList({ fade: true });
  }
}

function aiFpSetTab(tab, opts){
  opts = opts || {};
  _aiFp.tab = (tab === 'history') ? 'history' : 'live';
  if(opts.fromUser && _aiFp.onlySel){
    _aiFp.onlySel = false;
  }
  const tabs = document.querySelectorAll('#aiFpTabs [data-fp-tab]');
  Array.prototype.forEach.call(tabs, function(btn){
    const active = btn.getAttribute('data-fp-tab') === _aiFp.tab;
    btn.classList.toggle('on', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  aiFpSyncTabInd(!!opts.animate);
  const bw = document.getElementById('aiFpBatchWrap');
  if(bw) bw.hidden = (_aiFp.tab !== 'history');
  if(_aiFp.tab === 'history'){
    aiFpLoadHistoryBatches();
  }else{
    aiFpLoadLive();
  }
}

function aiCloseFlowPicker(){
  _aiFp.open = false;
  if(_aiFp.vRaf){
    cancelAnimationFrame(_aiFp.vRaf);
    _aiFp.vRaf = 0;
  }
  const ov = document.getElementById('aiFlowPickOverlay');
  const dlg = document.getElementById('aiFlowPickDlg');
  if(ov) ov.classList.remove('show');
  if(dlg) dlg.classList.remove('show');
}

function aiApplyFlowPicker(){
  const next = Array.from(_aiFp.selected.values()).slice(0, AI_FLOW_PICK_MAX).map(function(f){
    return {
      id: f.id,
      batch: f.batch || '',
      method: f.method || '',
      statusCode: Number(f.statusCode || 0),
      url: f.url || f.id,
      host: f.host || '',
      live: true
    };
  });
  aiS.flowIds = next;
  aiSaveFlows();
  aiRenderChips();
  aiS.ctxDirty = true;
  if(typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.persistFlowSnaps){
    AISIDEBAR.persistFlowSnaps();
  }
  aiCloseFlowPicker();
}

function aiBindFlowPickerOnce(){
  if(_aiFp.bound) return;
  _aiFp.bound = true;
  const ov = document.getElementById('aiFlowPickOverlay');
  if(ov) ov.onclick = aiCloseFlowPicker;
  const cancelBtn = document.getElementById('aiFpCancel');
  if(cancelBtn) cancelBtn.onclick = aiCloseFlowPicker;
  const applyBtn = document.getElementById('aiFpApply');
  if(applyBtn) applyBtn.onclick = aiApplyFlowPicker;
  const searchEl = document.getElementById('aiFpSearch');
  if(searchEl) searchEl.addEventListener('input', function(){
    aiFpRenderList({ resetScroll: true });
  });
  const batchSel = document.getElementById('aiFpBatch');
  if(batchSel) batchSel.addEventListener('change', function(){
    _aiFp.batchId = String(batchSel.value || '');
    if(_aiFp.onlySel) _aiFp.onlySel = false;
    aiFpLoadHistoryBatch(_aiFp.batchId);
  });
  const tabBtns = document.querySelectorAll('#aiFpTabs [data-fp-tab]');
  Array.prototype.forEach.call(tabBtns, function(btn){
    btn.onclick = function(){
      aiFpSetTab(btn.getAttribute('data-fp-tab'), { animate: true, fromUser: true });
    };
  });
  const onlyBtn = document.getElementById('aiFpOnlySel');
  if(onlyBtn) onlyBtn.onclick = function(){
    _aiFp.onlySel = !_aiFp.onlySel;
    aiFpRenderList({ resetScroll: true, fade: true });
  };
  const clrBtn = document.getElementById('aiFpClearSel');
  if(clrBtn) clrBtn.onclick = function(){
    if(!_aiFp.selected.size) return;
    _aiFp.selected.clear();
    if(_aiFp.onlySel){
      aiFpRenderList({ resetScroll: true, fade: true });
    }else{
      aiFpSyncSelectionInPlace();
    }
  };
  const moreBtn = document.getElementById('aiFpMoreBtn');
  if(moreBtn) moreBtn.onclick = function(){
    if(_aiFp.tab === 'history' && _aiFp.batchId){
      aiFpLoadHistoryBatch(_aiFp.batchId, { append: true });
    }
  };
  const tableEl = document.getElementById('aiFpTable');
  if(tableEl){
    const thead = tableEl.querySelector('thead');
    if(thead){
      thead.addEventListener('click', function(ev){
        const th = ev.target && ev.target.closest ? ev.target.closest('th[data-fp-sort]') : null;
        if(!th) return;
        const k = th.getAttribute('data-fp-sort');
        if(!k) return;
        if(_aiFp.sortKey === k){
          _aiFp.sortDir = (_aiFp.sortDir === 'asc') ? 'desc' : 'asc';
        }else{
          _aiFp.sortKey = k;
          _aiFp.sortDir = (k === 'method') ? 'asc' : 'desc';
        }
        aiFpRenderList({ resetScroll: true });
      });
    }
  }
  const bodyEl = document.getElementById('aiFpBody');
  if(bodyEl){
    bodyEl.addEventListener('mousedown', function(ev){
      if(ev.shiftKey) ev.preventDefault();
    });
    bodyEl.addEventListener('click', function(ev){
      const tr = ev.target && ev.target.closest ? ev.target.closest('tr[data-fp-idx]') : null;
      if(!tr) return;
      const idx = parseInt(tr.getAttribute('data-fp-idx'), 10);
      if(isNaN(idx)) return;
      aiFpHandleRowToggle(idx, !!ev.shiftKey);
    });
  }
  const listEl = document.getElementById('aiFpList');
  if(listEl){
    listEl.addEventListener('scroll', function(){
      if(!_aiFp.open) return;
      if(!_aiFp.vRaf){
        _aiFp.vRaf = requestAnimationFrame(function(){
          _aiFp.vRaf = 0;
          aiFpRenderViewport(false);
          if(_aiFp.tab === 'history' && !_aiFp.onlySel && _aiFp.batchId){
            const cache = _aiFp.batchCache[_aiFp.batchId];
            if(cache && cache.hasMore && !cache.loadingMore){
              if(listEl.scrollTop + listEl.clientHeight >= listEl.scrollHeight - 160){
                aiFpLoadHistoryBatch(_aiFp.batchId, { append: true });
              }
            }
          }
        });
      }
    }, { passive: true });
  }
  if(window.LAYER && LAYER.regEsc){
    LAYER.regEsc({
      id: 'aiFlowPicker',
      priority: 60,
      isOpen: function(){ return _aiFp.open; },
      onEscape: aiCloseFlowPicker
    });
  }
}

function aiOpenFlowPicker(){
  // 先收口可能开启的浮层（如 #aiCtxList / #aiPlusMenu），避免 LAYER 模态锁将 #aiPage 置为 pointer-events:none 导致列表滚轮失效。
  if(typeof window !== 'undefined' && window.LAYER && LAYER.closeAll){
    try{ LAYER.closeAll(); }catch(_e){}
  }
  aiBindFlowPickerOnce();
  const ov = document.getElementById('aiFlowPickOverlay');
  const dlg = document.getElementById('aiFlowPickDlg');
  if(!ov || !dlg) return;
  _aiFp.selected = new Map();
  (aiS.flowIds || []).forEach(function(f){
    if(!f || !f.id) return;
    const norm = aiFpNormFlow(f, f.batch || '');
    if(norm) _aiFp.selected.set(aiFpKey(norm.id, norm.batch), norm);
  });
  _aiFp.batchCache = {};
  _aiFp.onlySel = false;
  _aiFp.lastIdx = -1;
  _aiFp.vStart = -1;
  _aiFp.vEnd = -1;
  const searchEl = document.getElementById('aiFpSearch');
  if(searchEl) searchEl.value = '';
  _aiFp.open = true;
  ov.classList.add('show');
  dlg.classList.add('show');
  if(typeof qsEnhance === 'function') qsEnhance(dlg);
  aiFpSetTab(_aiFp.tab || 'live', { animate: false });
  if(typeof requestAnimationFrame === 'function'){
    requestAnimationFrame(function(){
      if(_aiFp.open) aiFpSyncTabInd(false);
    });
  }
  if(searchEl) try{ searchEl.focus(); }catch(_e){}
}
