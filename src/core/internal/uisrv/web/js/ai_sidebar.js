/* ==================== AI 对话侧栏、项目分组与多对话并发运行态 ==================== */
window.AISIDEBAR = (function(){
  const LS_OPEN = 'qing.ai.sidebar.open';
  const LS_WIDTH = 'qing.ai.sidebar.width';
  const LS_ACTIVE = 'qing.ai.activeConvId';
  const LS_HANDOFF_AT = 'qing.ai.lastHandoffAt';
  const DEFAULT_WIDTH = 260;
  const MIN_WIDTH = 200;
  const MAX_WIDTH = 420;
  const GROUP_CAP = 5;

  const state = {
    open: true,
    width: DEFAULT_WIDTH,
    projects: [],
    conversations: [],
    historyEnabled: true,
    effectiveWorkDir: '',
    searchQuery: '',
    expandedGroups: {},
    groupCollapsed: { pinned: false, ungrouped: false, tasks: false },
    activeId: '',
    activeProjectId: '',
    runtimes: {},
    ctxTarget: null,
    promptResolve: null,
    initialized: false,
    loadedOnce: false
  };

  function lsGet(k, def){
    try{
      const raw = localStorage.getItem(k);
      return raw == null ? def : JSON.parse(raw);
    }catch(_e){ return def; }
  }
  function lsSet(k, v){
    try{ localStorage.setItem(k, JSON.stringify(v)); }catch(_e){}
  }

  function newConvId(){
    return 'conv-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
  }

  function clampWidth(w){
    const n = Math.round(Number(w) || DEFAULT_WIDTH);
    return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, n));
  }

  function isNarrowViewport(){
    return (typeof window !== 'undefined') && window.innerWidth <= 900;
  }

  function applyLayout(){
    const pg = document.getElementById('aiPage');
    const panel = document.getElementById('aiHistoryPanel');
    const back = document.getElementById('aiHistBack');
    const toggleBtn = document.getElementById('aiSidebarToggle');
    const w = clampWidth(state.width);
    if(pg){
      pg.style.setProperty('--ai-sidebar-w', w + 'px');
      pg.classList.toggle('histopen', !!state.open);
    }
    if(panel) panel.hidden = !state.open;
    if(back) back.hidden = !state.open;
    if(toggleBtn){
      toggleBtn.classList.toggle('on', !!state.open);
      toggleBtn.setAttribute('aria-expanded', state.open ? 'true' : 'false');
    }
    if(typeof aiHistS !== 'undefined' && aiHistS){
      aiHistS.open = !!state.open;
    }
  }

  function toggle(force){
    const want = (typeof force === 'boolean') ? force : !state.open;
    state.open = want;
    if(!isNarrowViewport()){
      lsSet(LS_OPEN, want);
    }
    applyLayout();
    if(want && !state.loadedOnce){
      refresh();
    }
  }

  function ensureRuntime(convId, defaults){
    const id = String(convId || '').trim() || newConvId();
    let rt = state.runtimes[id];
    if(!rt){
      const d = defaults || {};
      const stage = document.createElement('div');
      stage.className = 'ai-conv-stage';
      stage.dataset.convId = id;
      rt = {
        id: id,
        projectId: d.projectId || '',
        kind: d.kind || (id.indexOf('task:') === 0 ? 'task' : 'chat'),
        title: d.title || '',
        stage: stage,
        hydrated: !!d.hydrated,
        hasMessages: !!d.hasMessages,
        sending: false,
        abort: null,
        queue: [],
        overrideMode: '',
        stopReason: '',
        pendingInterrupt: null,
        pendingApprovals: new Set(),
        plan: d.plan || null,
        pendingQuestion: d.pendingQuestion || null,
        flowIds: Array.isArray(d.flowIds) ? d.flowIds.slice() : [],
        flows: {},
        ctxDirty: !!d.ctxDirty,
        draftText: '',
        images: [],
        lastUsage: null,
        statusText: '',
        profileId: d.profileId || '',
        model: d.model || '',
        reasoningEffort: d.reasoningEffort || '',
        permission: d.permission || '',
        scrollTop: 0,
        follow: true
      };
      state.runtimes[id] = rt;
    }else if(defaults){
      if(defaults.projectId !== undefined && !rt.projectId) rt.projectId = defaults.projectId;
      if(defaults.kind && !rt.kind) rt.kind = defaults.kind;
      if(defaults.title && !rt.title) rt.title = defaults.title;
    }
    return rt;
  }

  function activeRuntime(){
    const id = state.activeId || (typeof aiS !== 'undefined' ? aiS.conversationId : '');
    return ensureRuntime(id);
  }

  function isActive(convId){
    return !!convId && convId === state.activeId;
  }

  function hasVisibleMessages(stage){
    if(!stage) return false;
    return !!stage.querySelector('.ai-msg, .ai-turn, .ai-tl, .ai-plan, .ai-appr, .ai-ask');
  }

  function snapshotActiveToRuntime(){
    if(!state.activeId) return;
    const rt = state.runtimes[state.activeId];
    if(!rt) return;
    const inp = document.getElementById('aiInput');
    const chat = document.getElementById('aiChat');
    const permEl = document.getElementById('aiPerm');
    const effEl = document.getElementById('aiEffort');
    if(inp) rt.draftText = inp.value || '';
    if(chat){
      rt.scrollTop = chat.scrollTop;
      rt.follow = (typeof _aiFollow !== 'undefined') ? !!_aiFollow : true;
    }
    if(typeof aiS !== 'undefined'){
      rt.flowIds = (aiS.flowIds || []).slice();
      rt.flows = Object.assign({}, aiS.flows || {});
      rt.ctxDirty = !!aiS.ctxDirty;
      rt.images = (aiS.images || []).slice();
      rt.overrideMode = aiS.overrideMode || '';
      rt.lastUsage = aiS.lastUsage || null;
      rt.profileId = aiS.profileId || '';
      rt.model = aiS.model || '';
      rt.permission = permEl ? permEl.value : (aiS.permission || '');
      rt.reasoningEffort = effEl ? effEl.value : rt.reasoningEffort;
    }
    rt.hasMessages = rt.hasMessages || hasVisibleMessages(rt.stage);
  }

  function mountRuntimeToView(rt){
    if(!rt) return;
    state.activeId = rt.id;
    state.activeProjectId = rt.projectId || '';
    const meta = findMeta(rt.id);
    if(meta){
      lsSet(LS_ACTIVE, rt.id);
    }

    const chat = document.getElementById('aiChat');
    const empty = document.getElementById('aiEmpty');
    if(chat){
      Array.prototype.slice.call(chat.children).forEach(function(c){
        if(c !== empty && c !== rt.stage) chat.removeChild(c);
      });
      if(rt.stage.parentNode !== chat){
        chat.appendChild(rt.stage);
      }
    }

    if(typeof aiS !== 'undefined'){
      aiS.conversationId = rt.id;
      aiS.projectId = rt.projectId || '';
      aiS.sending = !!rt.sending;
      aiS.abort = rt.abort || null;
      aiS.queue = rt.queue;
      aiS.overrideMode = rt.overrideMode || '';
      aiS.stopReason = rt.stopReason || '';
      aiS.pendingInterrupt = rt.pendingInterrupt || null;
      aiS.flowIds = rt.flowIds.slice();
      aiS.flows = Object.assign({}, rt.flows || {});
      aiS.ctxDirty = !!rt.ctxDirty;
      aiS.images = rt.images.slice();
      aiS.lastUsage = rt.lastUsage || null;
    }

    // 恢复对话级模型、思考档位与权限档；若原模型已移除则回落当前默认。
    applyConvControls(rt);

    const inp = document.getElementById('aiInput');
    if(inp){
      inp.value = rt.draftText || '';
      if(typeof aiAutoGrow === 'function') aiAutoGrow();
    }
    if(typeof aiImageRender === 'function') aiImageRender();
    if(typeof aiRenderChips === 'function') aiRenderChips();
    if(typeof aiRenderQueue === 'function') aiRenderQueue();
    if(typeof aiSetBusy === 'function') aiSetBusy(!!rt.sending);
    if(typeof aiSyncSendControls === 'function') aiSyncSendControls();

    const usageEl = document.getElementById('aiUsage');
    if(rt.lastUsage && typeof aiSetUsage === 'function'){
      aiSetUsage(rt.lastUsage);
    }else if(usageEl){
      usageEl.textContent = '';
    }
    if(typeof aiSetStatus === 'function'){
      aiSetStatus(rt.statusText || QI18N.t('aic.ready'));
    }
    if(typeof aiPlanCloseStatusMenu === 'function') aiPlanCloseStatusMenu();
    if(typeof window !== 'undefined' && window.AIINPUT && AIINPUT.closePop) AIINPUT.closePop();
    if(typeof aiPlanStickySet === 'function'){
      aiPlanStickySet(rt.id, rt.plan);
    }

    if(typeof _aiFollow !== 'undefined') _aiFollow = !!rt.follow;
    if(typeof aiMaybeEmpty === 'function') aiMaybeEmpty();
    if(chat){
      if(rt.follow) chat.scrollTop = chat.scrollHeight;
      else chat.scrollTop = rt.scrollTop || 0;
    }
    updateTopContext();
    renderSidebar();
    if(typeof window.aiFocusInput === 'function') window.aiFocusInput();
  }

  function applyConvControls(rt){
    if(!rt || typeof aiS === 'undefined') return;
    const entries = aiS.entries || [];
    if(rt.profileId && rt.model && entries.length){
      const match = entries.filter(function(e){
        return e && e.profileId === rt.profileId && e.model === rt.model;
      })[0];
      if(match && typeof aiApplyEntry === 'function'){
        aiApplyEntry(match, false);
      }
    }
    if(rt.permission){
      const permEl = document.getElementById('aiPerm');
      if(permEl){
        permEl.value = rt.permission;
        if(permEl.value){
          aiS.permission = permEl.value;
          if(typeof qsSyncEl === 'function') try{ qsSyncEl(permEl); }catch(_e){}
        }
      }
    }
    if(typeof aiFillEfforts === 'function'){
      Promise.resolve(aiFillEfforts()).then(function(){
        if(!isActive(rt.id)) return;
        const effEl = document.getElementById('aiEffort');
        if(!effEl || effEl.hidden) return;
        if(typeof rt.reasoningEffort === 'string'){
          const exists = Array.prototype.slice.call(effEl.options).some(function(o){ return o.value === rt.reasoningEffort; });
          if(exists){
            effEl.value = rt.reasoningEffort;
            if(typeof qsSyncEl === 'function') try{ qsSyncEl(effEl); }catch(_e){}
          }
        }
      });
    }
  }

  function findProject(projectId){
    if(!projectId) return null;
    for(let i = 0; i < state.projects.length; i++){
      if(state.projects[i] && state.projects[i].id === projectId) return state.projects[i];
    }
    return null;
  }

  function findMeta(convId){
    if(!convId) return null;
    for(let i = 0; i < state.conversations.length; i++){
      if(state.conversations[i] && state.conversations[i].id === convId) return state.conversations[i];
    }
    return null;
  }

  function updateTopContext(){
    const badge = document.getElementById('aiProjBadge');
    const nameEl = document.getElementById('aiProjBadgeName');
    if(!badge || !nameEl) return;
    const proj = findProject(state.activeProjectId);
    if(proj){
      badge.hidden = false;
      nameEl.textContent = proj.name;
      badge.dataset.tip = QI18N.t('aic.workdir_badge', { path: proj.path });
      badge.onclick = function(){ revealDir(proj.path); };
    }else{
      badge.hidden = true;
      nameEl.textContent = '';
      badge.removeAttribute('data-tip');
      badge.onclick = null;
    }
  }

  function replayTurns(stage, turns, convId, latestPlan){
    if(!stage) return;
    stage.innerHTML = '';
    const latestSig = (latestPlan && Array.isArray(latestPlan.steps) && latestPlan.steps.length && typeof aiPlanSig === 'function')
      ? aiPlanSig(latestPlan.steps)
      : '';
    const list = Array.isArray(turns) ? turns : [];
    list.forEach(function(t){
      if(!t) return;
      // 1. 用户消息（含历史图片缩略图）
      const imgs = Array.isArray(t.images) ? t.images : [];
      const day = t.imageDate || String(t.ts || '').slice(0, 10);
      const imagePreviews = imgs.map(function(nm){
        const url = CORE + '/api/ai/history/image?date=' + encodeURIComponent(day) + '&name=' + encodeURIComponent(nm);
        return { dataUrl: url, name: nm };
      });
      if((t.question && String(t.question).trim()) || imagePreviews.length){
        if(typeof aiAddUserMsg === 'function'){
          aiAddUserMsg({ message: t.question || '', imagePreviews: imagePreviews }, stage);
        }
      }

      // 2. 助手轮次块（思考、工具、计划、审批、正文分段、系统提示）
      const blocks = Array.isArray(t.blocks) ? t.blocks : [];
      if(blocks.length){
        const turn = aiEl('div', 'ai-turn');
        const turnTexts = [];
        blocks.forEach(function(blk){
          if(!blk || !blk.type) return;
          if(blk.type === 'reasoning'){
            if(typeof aiReasoningCreateIn === 'function' && (typeof aiReasoningEnabled !== 'function' || aiReasoningEnabled())){
              const st = aiReasoningCreateIn(turn);
              if(st){
                st.text = blk.content || '';
                st.bodyC.textContent = st.text;
                st.bodyDirty = false;
                st.done = true;
                const dur = (typeof aiReasoningFormatDuration === 'function')
                  ? aiReasoningFormatDuration(Number(blk.durationMs) || 0)
                  : ((Number(blk.durationMs) || 0) + 'ms');
                st.label.classList.remove('ai-rsn-shine');
                st.label.classList.add('ai-rsn-done-lbl');
                st.label.textContent = QI18N.t('aic.thought_dur', { dur: dur });
                st.wrap.classList.add('ai-rsn-done');
                if(st.dot) st.dot.style.display = 'none';
                if(st.prev) st.prev.style.display = 'none';
              }
            }
          }else if(blk.type === 'tool'){
            if(typeof aiToolCard === 'function'){
              const card = aiToolCard({ tool: blk.tool, args: blk.args }, turn);
              if(card && card.__setResult){
                card.__setResult({
                  tool: blk.tool,
                  args: blk.args,
                  result: blk.result || '',
                  durationMs: typeof blk.durationMs === 'number' ? blk.durationMs : 0,
                  failed: !!blk.failed,
                  meta: blk.meta || null
                });
              }
            }
          }else if(blk.type === 'plan'){
            if(typeof aiPlanCard === 'function'){
              const blkSteps = blk.steps || [];
              const blkSig = (typeof aiPlanSig === 'function') ? aiPlanSig(blkSteps) : '';
              const isLatest = !!(latestSig && blkSig === latestSig);
              const statuses = (isLatest && latestPlan && Array.isArray(latestPlan.planStatus))
                ? latestPlan.planStatus
                : (blk.planStatus || []);
              aiPlanCard(
                { steps: blkSteps, planStatus: statuses },
                { convId: convId, turn: turn, planEl: null, isReplay: true, interactive: isLatest }
              );
            }
          }else if(blk.type === 'question' && blk.question){
            if(typeof aiQuestionCard === 'function'){
              aiQuestionCard(blk.question, { convId: convId, turn: turn, isReplay: true });
            }
          }else if(blk.type === 'approval'){
            const card = aiEl('div', 'ai-appr ai-seg done' + (blk.decision === 'expired' ? ' expired' : ''));
            const apHd = aiEl('div', 't');
            if(typeof aiIconSpan === 'function' && typeof aiToolIcon === 'function'){
              apHd.appendChild(aiIconSpan('ai-appr-ico', aiToolIcon(blk.tool)));
            }
            apHd.appendChild(aiEl('span', '', QI18N.t('aih.need_approval', { tool: blk.tool || '' })));
            card.appendChild(apHd);
            if(blk.scope) card.appendChild(aiEl('div', 's', QI18N.t('aih.scope_lbl', { scope: blk.scope })));
            if(blk.preview){
              const pv = aiEl('pre', 'ai-appr-prev', blk.preview);
              card.appendChild(pv);
            }
            const noteText = blk.decision === 'always'
              ? (QI18N.t('aih.allowed') + QI18N.t('aih.always_paren'))
              : (blk.decision === 'allowed' ? QI18N.t('aih.allowed')
                : (blk.decision === 'denied' ? QI18N.t('aih.denied') : QI18N.t('aih.expired_invalid')));
            const btns = aiEl('div', 'btns');
            btns.appendChild(aiEl('span', 'ai-appr-note', noteText));
            card.appendChild(btns);
            turn.appendChild(card);
          }else if(blk.type === 'system'){
            turn.appendChild(aiEl('div', 'ai-msg system', blk.content || ''));
          }else if(blk.type === 'text'){
            const seg = aiEl('div', 'ai-msg assistant ai-seg');
            if(typeof aiSyncMarkdownBlocks === 'function'){
              aiSyncMarkdownBlocks(seg, blk.content || '');
            }else{
              seg.textContent = blk.content || '';
            }
            turn.appendChild(seg);
            turnTexts.push({ el: seg, text: blk.content || '' });
          }
        });
        if(turnTexts.length && typeof aiTurnEnsureActions === 'function'){
          aiTurnEnsureActions({ turn: turn, turnTexts: turnTexts });
        }
        stage.appendChild(turn);
      }

      if(t.error && typeof aiAddErrorMsg === 'function'){
        aiAddErrorMsg(t.error, null, stage);
      }
    });
  }

  async function switchTo(convId){
    const id = String(convId || '').trim();
    if(!id) return;
    if(id === state.activeId && state.runtimes[id] && state.runtimes[id].hydrated){
      if(isNarrowViewport()) toggle(false);
      return;
    }
    snapshotActiveToRuntime();
    const meta = findMeta(id);
    const rt = ensureRuntime(id, meta ? {
      projectId: meta.projectId || '',
      kind: meta.kind || 'chat',
      title: meta.title || '',
      profileId: meta.profileId || '',
      model: meta.model || '',
      reasoningEffort: meta.reasoningEffort || '',
      permission: meta.permission || ''
    } : null);

    // 运行中或内存中已加载过的对话直接切换，零等待且无缝保留实时流状态。
    if(rt.hydrated || rt.sending){
      mountRuntimeToView(rt);
      if(isNarrowViewport()) toggle(false);
      return;
    }

    try{
      const res = await fetch(CORE + '/api/ai/conversations/' + encodeURIComponent(id), { cache: 'no-store' });
      if(!res.ok) throw new Error((await res.text()) || ('HTTP ' + res.status));
      const j = await res.json();
      const conv = j && j.conversation;
      if(!conv) throw new Error('empty conversation');
      const m = conv.meta || {};
      rt.projectId = m.projectId || '';
      rt.kind = m.kind || 'chat';
      rt.title = m.title || '';
      rt.profileId = m.profileId || '';
      rt.model = m.model || '';
      rt.reasoningEffort = m.reasoningEffort || '';
      rt.permission = m.permission || '';
      rt.flowIds = (conv.flowSnaps || []).map(function(f){
        return {
          id: f.id || '',
          batch: f.batch || '',
          method: f.method || '',
          statusCode: f.statusCode || 0,
          url: f.url || '',
          live: f.live !== false
        };
      });
      rt.flows = {};
      rt.ctxDirty = false;
      rt.plan = (conv.plan && Array.isArray(conv.plan.steps) && conv.plan.steps.length) ? conv.plan : null;
      rt.pendingQuestion = conv.pendingQuestion || null;
      const turns = Array.isArray(conv.turns) ? conv.turns : [];
      replayTurns(rt.stage, turns, rt.id, rt.plan);
      if(rt.pendingQuestion && (!rt.pendingQuestion.status || rt.pendingQuestion.status === 'pending')){
        const hasPendingCard = !!rt.stage.querySelector('.ai-ask.is-pending');
        if(!hasPendingCard && typeof aiQuestionCard === 'function'){
          aiQuestionCard(rt.pendingQuestion, { convId: rt.id, host: rt.stage, isReplay: true });
        }
      }
      rt.hasMessages = turns.length > 0 || !!rt.pendingQuestion;
      rt.hydrated = true;
      rt.follow = true;
      if(turns.length){
        const lastT = turns[turns.length - 1];
        if(lastT && lastT.usage) rt.lastUsage = lastT.usage;
      }
      mountRuntimeToView(rt);
      if(isNarrowViewport()) toggle(false);
    }catch(e){
      if(typeof toast === 'function'){
        toast(QI18N.t('aic.conv_load_fail', { msg: (e && e.message) || e }));
      }
    }
  }

  async function createNew(projectId, opts){
    opts = opts || {};
    const cur = activeRuntime();
    if(!opts.skipQueueConfirm && cur && cur.queue && cur.queue.length && !cur.sending){
      const ok = await openConfirm({
        text: QI18N.t('aic.new_chat_queue_cfm', { n: cur.queue.length }),
        okText: QI18N.t('aic.new_chat_btn')
      });
      if(!ok) return null;
      cur.queue = [];
      cur.pendingInterrupt = null;
    }
    snapshotActiveToRuntime();

    const targetProj = (typeof projectId === 'string') ? projectId : state.activeProjectId;
    const id = newConvId();
    const rt = ensureRuntime(id, {
      projectId: targetProj || '',
      kind: 'chat',
      hydrated: true,
      hasMessages: false,
      ctxDirty: true
    });
    if(opts.flows && Array.isArray(opts.flows)){
      rt.flowIds = opts.flows.slice();
      rt.flows = {};
      opts.flows.forEach(function(f){
        if(f && f.id && (f.reqBody || f.respBody || (f.reqHeaders && f.reqHeaders.length))){
          rt.flows[aiFlowCacheKey(f)] = f;
        }
      });
    }
    mountRuntimeToView(rt);
    if(isNarrowViewport() && !opts.keepOpen) toggle(false);
    if(!opts.noFocus){
      if(typeof window.aiFocusInput === 'function') window.aiFocusInput();
      else{
        const inp = document.getElementById('aiInput');
        if(inp){ try{ inp.focus(); }catch(_e){} }
      }
    }
    return rt;
  }

  // 主窗口推送新选中抓包会话：当前空白对话直接载入，已有消息或运行中则自动新建对话。
  async function handleIncomingHandoff(h){
    const flows = (h && Array.isArray(h.flows)) ? h.flows : [];
    const at = Number(h && h.at) || 0;
    if(at) lsSet(LS_HANDOFF_AT, at);
    if(!flows.length) return;
    const rt = activeRuntime();
    const occupied = !!(rt && (rt.hasMessages || rt.sending || hasVisibleMessages(rt.stage)));
    if(occupied){
      await createNew(state.activeProjectId, { flows: flows, skipQueueConfirm: true, keepOpen: true, noFocus: false });
      return;
    }
    if(typeof aiApplyHandoff === 'function'){
      if(aiApplyHandoff(h)) aiS.ctxDirty = true;
    }
    snapshotActiveToRuntime();
    if(typeof window.aiFocusInput === 'function') window.aiFocusInput();
  }

  function persistFlowSnaps(){
    const id = state.activeId;
    if(!id || !findMeta(id)) return;
    const snaps = (aiS.flowIds || []).map(function(f){
      return {
        id: (f && f.id) || '',
        batch: (f && f.batch) || '',
        method: (f && f.method) || '',
        statusCode: Number((f && f.statusCode) || 0),
        url: (f && f.url) || ''
      };
    }).filter(function(x){ return !!x.id; });
    fetch(CORE + '/api/ai/conversations/' + encodeURIComponent(id), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ flowSnaps: snaps })
    }).catch(function(){});
  }

  async function refresh(){
    try{
      const res = await fetch(CORE + '/api/ai/conversations', { cache: 'no-store' });
      if(!res.ok) throw new Error('HTTP ' + res.status);
      const j = await res.json();
      state.projects = (j && Array.isArray(j.projects)) ? j.projects : [];
      state.conversations = (j && Array.isArray(j.conversations)) ? j.conversations : [];
      state.historyEnabled = !(j && j.historyEnabled === false);
      state.effectiveWorkDir = (j && j.effectiveWorkDir) || '';
      state.loadedOnce = true;

      // 若当前活跃对话元数据已变更（如移动项目/改名），同步运行态项目归属。
      const curMeta = findMeta(state.activeId);
      if(curMeta){
        state.activeProjectId = curMeta.projectId || '';
        const rt = state.runtimes[state.activeId];
        if(rt){
          rt.projectId = curMeta.projectId || '';
          rt.title = curMeta.title || rt.title;
        }
      }
      updateNote();
      updateTopContext();
      renderSidebar();
      return j;
    }catch(e){
      setNote(QI18N.t('aic.hist_load_fail', { msg: (e && e.message) || e }), true);
      return null;
    }
  }

  function setNote(text, isErr){
    const e = document.getElementById('aiHistNote');
    if(!e) return;
    e.textContent = text || '';
    e.classList.toggle('is-err', !!isErr);
    e.hidden = !text;
  }

  function updateNote(){
    if(!state.historyEnabled){
      setNote(QI18N.t('aic.mem_only_hint'), false);
    }else{
      setNote('', false);
    }
  }

  function formatRelTime(iso){
    if(!iso) return '';
    const d = new Date(iso);
    if(isNaN(d.getTime())) return '';
    const now = new Date();
    const diffMs = now.getTime() - d.getTime();
    if(diffMs < 60 * 1000) return '1m';
    if(diffMs < 3600 * 1000) return Math.floor(diffMs / 60000) + 'm';
    if(d.toDateString() === now.toDateString()){
      const hh = (d.getHours() < 10 ? '0' : '') + d.getHours();
      const mm = (d.getMinutes() < 10 ? '0' : '') + d.getMinutes();
      return hh + ':' + mm;
    }
    const mo = d.getMonth() + 1;
    const da = d.getDate();
    return mo + '/' + da;
  }

  function setPendingQuestion(convId, pq){
    const id = String(convId || '').trim();
    if(!id) return;
    const rt = state.runtimes[id];
    const isPend = !!(pq && (!pq.status || pq.status === 'pending'));
    if(rt) rt.pendingQuestion = isPend ? pq : null;
    (state.conversations || []).forEach(function(c){
      if(c && c.id === id) c.pendingQuestion = isPend;
    });
    renderSidebar();
  }

  function getMergedConversations(){
    const byId = {};
    const out = [];
    (state.conversations || []).forEach(function(c){
      if(!c || !c.id) return;
      const rt = state.runtimes[c.id];
      const item = Object.assign({}, c);
      if(rt){
        item.running = !!rt.sending || !!c.running;
        item.pendingApproval = (rt.pendingApprovals && rt.pendingApprovals.size > 0) || !!c.pendingApproval;
        const rtQ = !!(rt.pendingQuestion && (!rt.pendingQuestion.status || rt.pendingQuestion.status === 'pending'));
        item.pendingQuestion = rt.hydrated ? rtQ : (rtQ || !!c.pendingQuestion);
      }
      byId[c.id] = item;
      out.push(item);
    });
    // 正在首轮生成中、尚未落盘的临时对话也立即出现在侧栏（带「运行中」或「待回答」徽标）。
    Object.keys(state.runtimes).forEach(function(id){
      if(byId[id]) return;
      const rt = state.runtimes[id];
      const rtQ = !!(rt && rt.pendingQuestion && (!rt.pendingQuestion.status || rt.pendingQuestion.status === 'pending'));
      if(!rt || (!rt.sending && !(rt.pendingApprovals && rt.pendingApprovals.size) && !rtQ)) return;
      out.unshift({
        id: id,
        projectId: rt.projectId || '',
        kind: rt.kind || 'chat',
        title: rt.title || QI18N.t('aic.new_conv_title'),
        pinned: false,
        updatedAt: new Date().toISOString(),
        running: !!rt.sending,
        pendingApproval: !!(rt.pendingApprovals && rt.pendingApprovals.size > 0),
        pendingQuestion: rtQ,
        ephemeral: true
      });
    });
    return out;
  }

  function matchesQuery(conv, projName, q){
    if(!q) return true;
    const lq = q.toLowerCase();
    if(String(conv.title || '').toLowerCase().indexOf(lq) >= 0) return true;
    if(String(conv.lastPreview || '').toLowerCase().indexOf(lq) >= 0) return true;
    if(projName && String(projName).toLowerCase().indexOf(lq) >= 0) return true;
    return false;
  }

  function buildConvRow(c){
    const row = aiEl('div', 'ai-sb-item' + (c.id === state.activeId ? ' active' : ''));
    row.dataset.convId = c.id;
    row.setAttribute('role', 'button');
    row.setAttribute('tabindex', '0');

    const ico = aiEl('span', 'ai-sb-ico');
    const sym = c.kind === 'task' ? 'ic_tool_timestamp' : (c.pinned ? 'ui_star_fill' : 'ic_editor_chat');
    ico.innerHTML = (typeof qSvg === 'function') ? qSvg(sym, 'qi', 'aria-hidden="true"') : '';
    row.appendChild(ico);

    const ttl = aiEl('span', 'ai-sb-ttl', c.title || QI18N.t('aic.new_conv_title'));
    row.appendChild(ttl);

    if(c.pendingApproval){
      row.appendChild(aiEl('span', 'ai-sb-badge is-approval', QI18N.t('aic.status_approval')));
    }else if(c.running){
      const b = aiEl('span', 'ai-sb-badge is-running');
      b.appendChild(aiEl('span', 'ai-sb-dot'));
      b.appendChild(aiEl('span', '', QI18N.t('aic.status_running')));
      row.appendChild(b);
    }else if(c.pendingQuestion){
      row.appendChild(aiEl('span', 'ai-sb-badge is-question', QI18N.t('aic.status_question')));
    }else{
      const tm = formatRelTime(c.updatedAt);
      if(tm) row.appendChild(aiEl('span', 'ai-sb-time', tm));
    }

    if(!c.ephemeral){
      const more = aiEl('button', 'ai-sb-more');
      more.type = 'button';
      more.dataset.tip = QI18N.t('re2.more_ops');
      more.setAttribute('aria-label', QI18N.t('re2.more_ops'));
      more.innerHTML = (typeof qSvg === 'function') ? qSvg('ic_action_more', 'qi', 'aria-hidden="true"') : '';
      more.onclick = function(ev){
        ev.stopPropagation();
        const r = more.getBoundingClientRect();
        openConvMenu(c, r.left, r.bottom + 2, more);
      };
      row.appendChild(more);
    }

    row.onclick = function(ev){
      if(ev && ev.target && ev.target.closest && ev.target.closest('.ai-sb-more')) return;
      switchTo(c.id);
    };
    row.onkeydown = function(ev){
      if(ev.key === 'Enter' || ev.key === ' '){
        ev.preventDefault();
        switchTo(c.id);
      }
    };
    if(!c.ephemeral){
      row.oncontextmenu = function(ev){
        ev.preventDefault();
        ev.stopPropagation();
        openConvMenu(c, ev.clientX, ev.clientY, null);
      };
    }
    return row;
  }

  function renderGroupSection(box, opt){
    const key = opt.key;
    const items = opt.items || [];
    const searching = !!state.searchQuery.trim();
    const collapsed = !searching && !!opt.collapsed;
    const sec = aiEl('div', 'ai-sb-grp' + (collapsed ? ' is-col' : ''));
    sec.dataset.grpKey = key;

    const hd = aiEl('div', 'ai-sb-ghd');
    const toggleArea = aiEl('button', 'ai-sb-gtoggle');
    toggleArea.type = 'button';
    toggleArea.setAttribute('aria-expanded', collapsed ? 'false' : 'true');

    const chev = aiEl('span', 'ai-sb-gchev');
    chev.innerHTML = (typeof qSvg === 'function') ? qSvg('ui_chevron_down', 'qi', 'aria-hidden="true"') : '';
    toggleArea.appendChild(chev);

    if(opt.icon){
      const gico = aiEl('span', 'ai-sb-gico');
      gico.innerHTML = (typeof qSvg === 'function') ? qSvg(opt.icon, 'qi', 'aria-hidden="true"') : '';
      toggleArea.appendChild(gico);
    }

    const gname = aiEl('span', 'ai-sb-gname', opt.title);
    toggleArea.appendChild(gname);
    if(items.length){
      toggleArea.appendChild(aiEl('span', 'ai-sb-gcnt', String(items.length)));
    }
    toggleArea.onclick = function(){
      if(opt.onToggle) opt.onToggle(!collapsed);
    };
    hd.appendChild(toggleArea);

    if(opt.project){
      const acts = aiEl('div', 'ai-sb-gacts');
      const addB = aiEl('button', 'ai-sb-gact');
      addB.type = 'button';
      addB.dataset.tip = QI18N.t('aic.menu_new_in_proj');
      addB.setAttribute('aria-label', QI18N.t('aic.menu_new_in_proj'));
      addB.innerHTML = (typeof qSvg === 'function') ? qSvg('ic_action_add', 'qi', 'aria-hidden="true"') : '';
      addB.onclick = function(ev){
        ev.stopPropagation();
        createNew(opt.project.id);
      };
      const moreB = aiEl('button', 'ai-sb-gact');
      moreB.type = 'button';
      moreB.dataset.tip = QI18N.t('re2.more_ops');
      moreB.setAttribute('aria-label', QI18N.t('re2.more_ops'));
      moreB.innerHTML = (typeof qSvg === 'function') ? qSvg('ic_action_more', 'qi', 'aria-hidden="true"') : '';
      moreB.onclick = function(ev){
        ev.stopPropagation();
        const r = moreB.getBoundingClientRect();
        openProjMenu(opt.project, r.left, r.bottom + 2, moreB);
      };
      acts.appendChild(addB);
      acts.appendChild(moreB);
      hd.appendChild(acts);
      hd.oncontextmenu = function(ev){
        ev.preventDefault();
        ev.stopPropagation();
        openProjMenu(opt.project, ev.clientX, ev.clientY, null);
      };
    }

    sec.appendChild(hd);

    const listEl = aiEl('div', 'ai-sb-glist');
    listEl.hidden = collapsed;
    const expandedAll = searching || !!state.expandedGroups[key];
    const limit = (opt.cap && !expandedAll) ? opt.cap : items.length;
    const shown = items.slice(0, limit);
    shown.forEach(function(c){
      listEl.appendChild(buildConvRow(c));
    });
    if(opt.cap && items.length > opt.cap && !searching){
      const moreBtn = aiEl('button', 'ai-sb-expand',
        expandedAll ? QI18N.t('aic.show_less') : QI18N.t('aic.show_more_n', { n: items.length - opt.cap }));
      moreBtn.type = 'button';
      moreBtn.onclick = function(){
        state.expandedGroups[key] = !expandedAll;
        renderSidebar();
      };
      listEl.appendChild(moreBtn);
    }
    sec.appendChild(listEl);
    box.appendChild(sec);
  }

  function renderSidebar(){
    const box = document.getElementById('aiHistList');
    if(!box) return;
    const prevScroll = box.scrollTop;
    box.innerHTML = '';

    const q = state.searchQuery.trim();
    const all = getMergedConversations();
    const projById = {};
    (state.projects || []).forEach(function(p){ if(p && p.id) projById[p.id] = p; });

    const pinned = [];
    const byProject = {};
    const ungrouped = [];
    const tasks = [];

    all.forEach(function(c){
      const pname = c.projectId && projById[c.projectId] ? projById[c.projectId].name : '';
      if(!matchesQuery(c, pname, q)) return;
      if(c.kind === 'task'){
        tasks.push(c);
        return;
      }
      if(c.pinned){
        pinned.push(c);
        return;
      }
      if(c.projectId && projById[c.projectId]){
        if(!byProject[c.projectId]) byProject[c.projectId] = [];
        byProject[c.projectId].push(c);
      }else{
        ungrouped.push(c);
      }
    });

    let renderedGroups = 0;

    // 1. 置顶对话（有才显）
    if(pinned.length){
      renderedGroups++;
      renderGroupSection(box, {
        key: 'pinned',
        title: QI18N.t('aic.grp_pinned'),
        icon: 'ui_star_fill',
        items: pinned,
        collapsed: !!state.groupCollapsed.pinned,
        onToggle: function(v){ state.groupCollapsed.pinned = v; renderSidebar(); }
      });
    }

    // 2. 本地目录项目
    (state.projects || []).forEach(function(proj){
      if(!proj || !proj.id) return;
      const items = byProject[proj.id] || [];
      if(q && !items.length && String(proj.name || '').toLowerCase().indexOf(q.toLowerCase()) < 0){
        return;
      }
      renderedGroups++;
      renderGroupSection(box, {
        key: 'proj:' + proj.id,
        title: proj.name || proj.path,
        icon: proj.collapsed ? 'ic_action_folder_collapse' : 'ic_action_folder_expand',
        items: items,
        project: proj,
        cap: GROUP_CAP,
        collapsed: !!proj.collapsed,
        onToggle: function(v){ setProjectCollapsed(proj, v); }
      });
    });

    // 3. 未分组 / 默认
    if(ungrouped.length || (!q && !state.projects.length)){
      if(ungrouped.length){
        renderedGroups++;
        renderGroupSection(box, {
          key: 'ungrouped',
          title: QI18N.t('aic.grp_ungrouped'),
          icon: 'ic_tab_collection',
          items: ungrouped,
          cap: GROUP_CAP,
          collapsed: !!state.groupCollapsed.ungrouped,
          onToggle: function(v){ state.groupCollapsed.ungrouped = v; renderSidebar(); }
        });
      }
    }

    // 4. 定时任务
    if(tasks.length){
      renderedGroups++;
      renderGroupSection(box, {
        key: 'tasks',
        title: QI18N.t('aic.grp_tasks'),
        icon: 'ic_tool_timestamp',
        items: tasks,
        cap: GROUP_CAP,
        collapsed: !!state.groupCollapsed.tasks,
        onToggle: function(v){ state.groupCollapsed.tasks = v; renderSidebar(); }
      });
    }

    if(!renderedGroups){
      box.appendChild(aiEl('div', 'ai-hist-empty',
        q ? QI18N.t('aic.no_matching_convs') : QI18N.t('aic.no_convs_yet')));
    }
    box.scrollTop = prevScroll;
  }

  async function setProjectCollapsed(proj, want){
    proj.collapsed = !!want;
    renderSidebar();
    try{
      await fetch(CORE + '/api/ai/projects/' + encodeURIComponent(proj.id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collapsed: !!want })
      });
    }catch(_e){}
  }

  // ---------------- 右键与更多菜单（复用 .cmenu + LAYER + QMENU + SUBHOVER + QUI.placeMenu） ----------------

  function closeMenus(){
    const m = document.getElementById('aiSbMenu');
    const sub = document.getElementById('aiSbSubMenu');
    if(m) m.classList.remove('show');
    if(sub) sub.classList.remove('show');
    state.ctxTarget = null;
    if(window.LAYER && LAYER.sync) LAYER.sync();
  }

  function openConvMenu(conv, x, y, anchor){
    const m = document.getElementById('aiSbMenu');
    const sub = document.getElementById('aiSbSubMenu');
    if(!m) return;
    closeMenus();
    state.ctxTarget = { kind: 'conv', conv: conv };
    m.innerHTML = '';

    const addItem = function(label, onClick, opts){
      opts = opts || {};
      const b = aiEl('button', 'cmi' + (opts.danger ? ' danger' : '') + (opts.sub ? ' has-sub' : ''));
      b.type = 'button';
      if(opts.danger) b.dataset.a = 'del';
      if(opts.sub) b.dataset.sub = 'move';
      const tx = aiEl('span', 'tx', label);
      b.appendChild(tx);
      if(opts.sub){
        const tail = aiEl('span', 'tail');
        tail.appendChild(aiEl('span', 'chev', '›'));
        b.appendChild(tail);
      }
      if(onClick){
        b.onclick = function(ev){
          ev.stopPropagation();
          closeMenus();
          onClick();
        };
      }
      m.appendChild(b);
      return b;
    };

    addItem(QI18N.t('aic.menu_rename'), function(){ renameConversation(conv); });
    if(conv.kind !== 'task'){
      addItem(conv.pinned ? QI18N.t('aic.menu_unpin') : QI18N.t('aic.menu_pin'), function(){ togglePinConversation(conv); });
      const moveItem = addItem(QI18N.t('aic.menu_move_to'), null, { sub: true });
      moveItem.onclick = function(ev){
        ev.stopPropagation();
        openMoveSubMenu(conv, moveItem);
      };
    }
    m.appendChild(aiEl('div', 'sep'));
    addItem(QI18N.t('common.delete'), function(){ deleteConversation(conv); }, { danger: true });

    if(sub) sub.classList.remove('show');
    m.classList.add('show');
    placeMenuSafe(m, x, y);
    if(window.LAYER) LAYER.sync();
  }

  function openMoveSubMenu(conv, parentItem){
    const sub = document.getElementById('aiSbSubMenu');
    if(!sub || !parentItem) return;
    sub.innerHTML = '';
    const targets = [{ id: '', name: QI18N.t('aic.grp_ungrouped') }].concat(state.projects || []);
    targets.forEach(function(t){
      const cur = (conv.projectId || '') === (t.id || '');
      const b = aiEl('button', 'cmi' + (cur ? ' dis' : ''));
      b.type = 'button';
      if(cur) b.setAttribute('aria-disabled', 'true');
      b.appendChild(aiEl('span', 'tx', t.name || t.path));
      b.onclick = function(ev){
        ev.stopPropagation();
        if(cur) return;
        closeMenus();
        moveConversation(conv, t.id || '', t.name || t.path);
      };
      sub.appendChild(b);
    });
    sub.classList.add('show');
    const r = parentItem.getBoundingClientRect();
    let sx = r.right + 2;
    const sw = sub.offsetWidth || 168;
    if(sx + sw > window.innerWidth - 8) sx = Math.max(8, r.left - sw - 2);
    placeMenuSafe(sub, sx, r.top);
    if(window.LAYER) LAYER.sync();
  }

  function openProjMenu(proj, x, y){
    const m = document.getElementById('aiSbMenu');
    const sub = document.getElementById('aiSbSubMenu');
    if(!m) return;
    closeMenus();
    state.ctxTarget = { kind: 'proj', proj: proj };
    m.innerHTML = '';

    const addItem = function(label, onClick, opts){
      opts = opts || {};
      const b = aiEl('button', 'cmi' + (opts.danger ? ' danger' : ''));
      b.type = 'button';
      if(opts.danger) b.dataset.a = 'del';
      b.appendChild(aiEl('span', 'tx', label));
      b.onclick = function(ev){
        ev.stopPropagation();
        closeMenus();
        onClick();
      };
      m.appendChild(b);
    };

    addItem(QI18N.t('aic.menu_new_in_proj'), function(){ createNew(proj.id); });
    if(window.__nativeDialogs){
      addItem(QI18N.t('aic.menu_open_dir'), function(){ revealDir(proj.path); });
    }
    addItem(QI18N.t('aic.menu_rename'), function(){ renameProject(proj); });
    m.appendChild(aiEl('div', 'sep'));
    addItem(QI18N.t('aic.menu_remove_proj'), function(){ removeProject(proj); }, { danger: true });

    if(sub) sub.classList.remove('show');
    m.classList.add('show');
    placeMenuSafe(m, x, y);
    if(window.LAYER) LAYER.sync();
  }

  function placeMenuSafe(el, x, y){
    if(window.QUI && typeof QUI.placeMenu === 'function'){
      QUI.placeMenu(el, x, y, 8);
      return;
    }
    const vw = window.innerWidth, vh = window.innerHeight;
    const mw = el.offsetWidth || 176, mh = el.offsetHeight || 160;
    el.style.left = Math.max(8, Math.min(x, vw - mw - 8)) + 'px';
    el.style.top = Math.max(8, Math.min(y, vh - mh - 8)) + 'px';
  }

  // ---------------- 统一 .rpd 输入弹窗（重命名 / 非桌面端手动输路径） ----------------

  function closePromptDialog(val){
    const ov = document.getElementById('aiPromptOverlay');
    const dlg = document.getElementById('aiPromptDlg');
    if(ov) ov.classList.remove('show');
    if(dlg) dlg.classList.remove('show');
    const r = state.promptResolve;
    state.promptResolve = null;
    if(r) r(val);
  }

  function openPromptDialog(opt){
    opt = opt || {};
    if(window.LAYER && LAYER.closeAll){
      try{ LAYER.closeAll(); }catch(_e){}
    }
    const ov = document.getElementById('aiPromptOverlay');
    const dlg = document.getElementById('aiPromptDlg');
    const ttl = document.getElementById('aiPromptTitle');
    const inp = document.getElementById('aiPromptInput');
    const err = document.getElementById('aiPromptErr');
    const okB = document.getElementById('aiPromptOk');
    const noB = document.getElementById('aiPromptCancel');
    if(!dlg || !inp) return Promise.resolve(null);

    if(state.promptResolve){
      const prev = state.promptResolve;
      state.promptResolve = null;
      prev(null);
    }
    if(ttl) ttl.textContent = opt.title || '';
    inp.value = opt.value || '';
    inp.placeholder = opt.placeholder || '';
    if(err){ err.textContent = ''; err.hidden = true; }
    if(okB) okB.textContent = opt.okText || QI18N.t('common.save');

    const submit = function(){
      const v = String(inp.value || '').trim();
      if(!v){
        if(err){
          err.textContent = opt.emptyErr || QI18N.t('aic.name_empty_err');
          err.hidden = false;
        }
        try{ inp.focus(); }catch(_e){}
        return;
      }
      closePromptDialog(v);
    };
    if(okB) okB.onclick = submit;
    if(noB) noB.onclick = function(){ closePromptDialog(null); };
    if(ov) ov.onclick = function(){ closePromptDialog(null); };
    inp.onkeydown = function(ev){
      if(ev.key === 'Enter'){
        if(ev.isComposing || ev.keyCode === 229) return;
        ev.preventDefault();
        submit();
      }
    };
    inp.oninput = function(){ if(err && !err.hidden){ err.hidden = true; err.textContent = ''; } };

    if(ov) ov.classList.add('show');
    dlg.classList.add('show');
    setTimeout(function(){
      try{ inp.focus(); inp.select(); }catch(_e){}
    }, 30);
    return new Promise(function(res){ state.promptResolve = res; });
  }

  // ---------------- 项目与对话业务动作 ----------------

  async function addProjectFlow(){
    let pickedPath = '';
    if(window.__nativeDialogs){
      try{
        const r = await fetch(CORE + '/api/pickdir', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: QI18N.t('aic.pick_proj_dir'), initial: state.effectiveWorkDir || '', exts: [] })
        });
        if(r.ok){
          const j = await r.json();
          if(j && j.canceled) return;
          if(j && j.path) pickedPath = j.path;
        }
      }catch(_e){}
    }
    if(!pickedPath){
      const manual = await openPromptDialog({
        title: QI18N.t('aic.add_proj_path_title'),
        placeholder: QI18N.t('aic.add_proj_path_ph'),
        okText: QI18N.t('ho.btn_add'),
        emptyErr: QI18N.t('aic.path_empty_err')
      });
      if(!manual) return;
      pickedPath = manual;
    }
    try{
      const res = await fetch(CORE + '/api/ai/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: pickedPath })
      });
      if(!res.ok) throw new Error((await res.text()) || ('HTTP ' + res.status));
      const j = await res.json();
      await refresh();
      if(j && j.existed){
        if(typeof toast === 'function') toast(QI18N.t('aic.proj_exists'));
      }else if(j && j.project && typeof toast === 'function'){
        toast(QI18N.t('aic.proj_added', { name: j.project.name }));
      }
    }catch(e){
      if(typeof toast === 'function') toast(QI18N.t('aic.proj_add_fail', { msg: (e && e.message) || e }));
    }
  }

  async function revealDir(dirPath){
    if(!dirPath) return;
    try{
      const r = await fetch(CORE + '/api/reveal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: dirPath })
      });
      if(!r.ok){
        if(typeof toast === 'function') toast(QI18N.t('ais.open_fail'));
      }
    }catch(_e){
      if(typeof toast === 'function') toast(QI18N.t('ais.open_fail'));
    }
  }

  async function renameProject(proj){
    const next = await openPromptDialog({
      title: QI18N.t('aic.rename_proj_title'),
      value: proj.name || '',
      okText: QI18N.t('common.save'),
      emptyErr: QI18N.t('aic.name_empty_err')
    });
    if(!next || next === proj.name) return;
    try{
      const res = await fetch(CORE + '/api/ai/projects/' + encodeURIComponent(proj.id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: next })
      });
      if(!res.ok) throw new Error((await res.text()) || ('HTTP ' + res.status));
      await refresh();
      if(typeof toast === 'function') toast(QI18N.t('aic.conv_renamed'));
    }catch(e){
      if(typeof toast === 'function') toast(QI18N.t('aic.op_fail', { msg: (e && e.message) || e }));
    }
  }

  async function removeProject(proj){
    const ans = await openConfirm({
      text: QI18N.t('aic.remove_proj_cfm', { name: proj.name }),
      okText: QI18N.t('aic.remove_proj_keep'),
      okVariant: 'primary',
      altText: QI18N.t('aic.remove_proj_del_convs')
    });
    if(ans !== 'ok' && ans !== 'alt') return;
    const delConvs = (ans === 'alt');
    try{
      const url = CORE + '/api/ai/projects/' + encodeURIComponent(proj.id) + (delConvs ? '?deleteConvs=true' : '');
      const res = await fetch(url, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' }
      });
      if(!res.ok) throw new Error((await res.text()) || ('HTTP ' + res.status));
      const j = await res.json();
      const removed = (j && Array.isArray(j.removedConversations)) ? j.removedConversations : [];
      removed.forEach(function(cid){
        const rt = state.runtimes[cid];
        if(rt && rt.abort){ try{ rt.abort.abort(); }catch(_e){} }
        delete state.runtimes[cid];
      });
      if(state.activeProjectId === proj.id){
        state.activeProjectId = '';
        if(state.runtimes[state.activeId]) state.runtimes[state.activeId].projectId = '';
      }
      await refresh();
      if(removed.indexOf(state.activeId) >= 0){
        await createNew('', { skipQueueConfirm: true, keepOpen: true });
      }
      if(typeof toast === 'function') toast(QI18N.t('aic.proj_removed'));
    }catch(e){
      if(typeof toast === 'function') toast(QI18N.t('aic.proj_remove_fail', { msg: (e && e.message) || e }));
    }
  }

  async function renameConversation(conv){
    const next = await openPromptDialog({
      title: QI18N.t('aic.rename_conv_title'),
      value: conv.title || '',
      okText: QI18N.t('common.save'),
      emptyErr: QI18N.t('aic.name_empty_err')
    });
    if(!next || next === conv.title) return;
    try{
      const res = await fetch(CORE + '/api/ai/conversations/' + encodeURIComponent(conv.id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: next })
      });
      if(!res.ok) throw new Error((await res.text()) || ('HTTP ' + res.status));
      if(state.runtimes[conv.id]) state.runtimes[conv.id].title = next;
      await refresh();
      if(typeof toast === 'function') toast(QI18N.t('aic.conv_renamed'));
    }catch(e){
      if(typeof toast === 'function') toast(QI18N.t('aic.op_fail', { msg: (e && e.message) || e }));
    }
  }

  async function togglePinConversation(conv){
    try{
      const res = await fetch(CORE + '/api/ai/conversations/' + encodeURIComponent(conv.id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pinned: !conv.pinned })
      });
      if(!res.ok) throw new Error((await res.text()) || ('HTTP ' + res.status));
      await refresh();
    }catch(e){
      if(typeof toast === 'function') toast(QI18N.t('aic.op_fail', { msg: (e && e.message) || e }));
    }
  }

  async function moveConversation(conv, projectId, targetName){
    try{
      const res = await fetch(CORE + '/api/ai/conversations/' + encodeURIComponent(conv.id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: projectId })
      });
      if(!res.ok) throw new Error((await res.text()) || ('HTTP ' + res.status));
      if(state.runtimes[conv.id]) state.runtimes[conv.id].projectId = projectId;
      if(state.activeId === conv.id){
        state.activeProjectId = projectId;
        if(typeof aiS !== 'undefined') aiS.projectId = projectId;
      }
      await refresh();
      if(typeof toast === 'function') toast(QI18N.t('aic.conv_moved', { target: targetName }));
    }catch(e){
      if(typeof toast === 'function') toast(QI18N.t('aic.op_fail', { msg: (e && e.message) || e }));
    }
  }

  async function deleteConversation(conv){
    const ok = await openConfirm({
      text: QI18N.t('aic.del_conv_cfm', { title: conv.title || conv.id }),
      okText: QI18N.t('common.delete')
    });
    if(!ok) return;
    try{
      const res = await fetch(CORE + '/api/ai/conversations/' + encodeURIComponent(conv.id), {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' }
      });
      if(!res.ok) throw new Error((await res.text()) || ('HTTP ' + res.status));
      const rt = state.runtimes[conv.id];
      if(rt && rt.abort){ try{ rt.abort.abort(); }catch(_e){} }
      delete state.runtimes[conv.id];
      const wasActive = (state.activeId === conv.id);
      await refresh();
      if(wasActive){
        await createNew(state.activeProjectId, { skipQueueConfirm: true, keepOpen: true });
      }
      if(typeof toast === 'function') toast(QI18N.t('aic.conv_deleted'));
    }catch(e){
      if(typeof toast === 'function') toast(QI18N.t('aic.op_fail', { msg: (e && e.message) || e }));
    }
  }

  // ---------------- 分隔条拖拽与键盘调宽（遵守 UI-拖拽与分隔条规范） ----------------

  function bindSplitter(){
    const sp = document.getElementById('aiSidebarSplitter');
    if(!sp || sp._aiSplitBound) return;
    sp._aiSplitBound = true;
    sp.setAttribute('role', 'separator');
    sp.setAttribute('tabindex', '0');
    sp.setAttribute('aria-orientation', 'vertical');
    sp.setAttribute('aria-valuemin', String(MIN_WIDTH));
    sp.setAttribute('aria-valuemax', String(MAX_WIDTH));
    sp.setAttribute('aria-valuenow', String(clampWidth(state.width)));

    let drag = null;
    const onMove = function(ev){
      if(!drag) return;
      const dx = ev.clientX - drag.x0;
      const next = clampWidth(drag.w0 + dx);
      state.width = next;
      sp.setAttribute('aria-valuenow', String(next));
      const pg = document.getElementById('aiPage');
      if(pg) pg.style.setProperty('--ai-sidebar-w', next + 'px');
    };
    const onUp = function(){
      if(!drag) return;
      drag = null;
      sp.classList.remove('drag');
      document.body.classList.remove('is-resizing');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      lsSet(LS_WIDTH, state.width);
    };
    sp.addEventListener('pointerdown', function(ev){
      if(ev.button !== 0 || isNarrowViewport()) return;
      ev.preventDefault();
      drag = { x0: ev.clientX, w0: clampWidth(state.width) };
      sp.classList.add('drag');
      document.body.classList.add('is-resizing');
      try{ sp.setPointerCapture(ev.pointerId); }catch(_e){}
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
    sp.addEventListener('keydown', function(ev){
      const step = ev.shiftKey ? 24 : 12;
      if(ev.key === 'ArrowLeft' || ev.key === 'ArrowRight'){
        ev.preventDefault();
        state.width = clampWidth(state.width + (ev.key === 'ArrowRight' ? step : -step));
        sp.setAttribute('aria-valuenow', String(state.width));
        applyLayout();
        lsSet(LS_WIDTH, state.width);
      }
    });
  }

  function registerLayers(){
    if(window.LAYER && LAYER.reg){
      LAYER.reg({
        id: 'aiSbMenu',
        els: [
          function(){ return document.getElementById('aiSbMenu'); },
          function(){ return document.getElementById('aiSbSubMenu'); }
        ],
        close: closeMenus
      });
    }
    if(window.LAYER && LAYER.regEsc){
      LAYER.regEsc({
        id: 'aiPromptDlg',
        priority: 92,
        isOpen: function(){
          const d = document.getElementById('aiPromptDlg');
          return !!(d && d.classList.contains('show'));
        },
        onEscape: function(){ closePromptDialog(null); }
      });
      LAYER.regEsc({
        id: 'aiSidebarNarrow',
        priority: 40,
        isOpen: function(){
          return !!(state.open && isNarrowViewport());
        },
        onEscape: function(){ toggle(false); }
      });
    }
    if(window.SUBHOVER && SUBHOVER.reg){
      SUBHOVER.reg({
        root: 'aiSbMenu',
        sub: 'aiSbSubMenu',
        sel: '.cmi[data-sub="move"]',
        open: function(item){
          if(state.ctxTarget && state.ctxTarget.kind === 'conv'){
            openMoveSubMenu(state.ctxTarget.conv, item);
          }
        },
        close: function(){
          const s = document.getElementById('aiSbSubMenu');
          if(s) s.classList.remove('show');
        }
      });
    }
  }

  async function init(initHandoff){
    if(state.initialized) return;
    state.initialized = true;
    state.width = clampWidth(lsGet(LS_WIDTH, DEFAULT_WIDTH));
    const savedOpen = lsGet(LS_OPEN, true);
    state.open = isNarrowViewport() ? false : (savedOpen !== false);
    applyLayout();
    bindSplitter();
    registerLayers();

    const toggleBtn = document.getElementById('aiSidebarToggle');
    if(toggleBtn) toggleBtn.onclick = function(){ toggle(); };
    const sbNew = document.getElementById('aiSbNewBtn');
    if(sbNew) sbNew.onclick = function(){ createNew(); };
    const sbAddProj = document.getElementById('aiSbAddProjBtn');
    if(sbAddProj) sbAddProj.onclick = function(){ addProjectFlow(); };
    const searchEl = document.getElementById('aiConvSearch');
    if(searchEl){
      searchEl.addEventListener('input', function(){
        state.searchQuery = searchEl.value || '';
        renderSidebar();
      });
    }

    await refresh();

    // 决定打开窗口时的落点：有主窗口新交接则开新对话载入，否则恢复上次活跃对话。
    const lastAt = Number(lsGet(LS_HANDOFF_AT, 0)) || 0;
    const hasNewHandoff = !!(initHandoff && Array.isArray(initHandoff.flows) && initHandoff.flows.length > 0 && Number(initHandoff.at || 0) > lastAt);
    if(hasNewHandoff){
      lsSet(LS_HANDOFF_AT, Number(initHandoff.at || 0));
      await createNew('', { flows: initHandoff.flows, skipQueueConfirm: true, keepOpen: true, noFocus: true });
      return;
    }

    const lastActive = String(lsGet(LS_ACTIVE, '') || '');
    if(lastActive && findMeta(lastActive)){
      await switchTo(lastActive);
      return;
    }
    await createNew('', {
      flows: (initHandoff && Array.isArray(initHandoff.flows)) ? initHandoff.flows : [],
      skipQueueConfirm: true,
      keepOpen: true,
      noFocus: true
    });
  }

  function refreshLocale(){
    updateNote();
    updateTopContext();
    renderSidebar();
    const sp = document.getElementById('aiSidebarSplitter');
    if(sp) sp.setAttribute('aria-label', QI18N.t('aic.sidebar_resize_aria'));
  }

  return {
    init: init,
    refresh: refresh,
    toggle: toggle,
    renderSidebar: renderSidebar,
    switchTo: switchTo,
    createNew: createNew,
    ensureRuntime: ensureRuntime,
    activeRuntime: activeRuntime,
    isActive: isActive,
    handleIncomingHandoff: handleIncomingHandoff,
    persistFlowSnaps: persistFlowSnaps,
    setPendingQuestion: setPendingQuestion,
    refreshLocale: refreshLocale,
    updateTopContext: updateTopContext,
    openPromptDialog: openPromptDialog,
    closeMenus: closeMenus,
    getState: function(){ return state; }
  };
})();
