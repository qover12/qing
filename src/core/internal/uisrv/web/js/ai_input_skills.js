(function(){
  'use strict';

  const st = {
    skills: [],
    dirs: [],
    commands: [],
    skillsLoaded: false,
    skillsLoading: false,
    loadedProjectId: '',
    selectedSkills: [],
    planMode: false,
    mentionFiles: [],
    mentionTools: [],
    popOpen: false,
    popMode: '',       // 'slash' | 'mention'
    mentionKind: 'all', // 'all' | 'flow' | 'file' | 'tool'
    query: '',
    rangeStart: -1,
    rangeEnd: -1,
    items: [],
    activeIdx: 0,
    fetchTimer: 0,
    fetchSeq: 0,
    layerReg: false,
    inited: false,
    settingsBound: false
  };

  function el(tag, cls, txt){
    const n = document.createElement(tag);
    if(cls) n.className = cls;
    if(txt != null) n.textContent = txt;
    return n;
  }

  function curProjectId(){
    return (typeof aiS !== 'undefined' && aiS && aiS.projectId) ? String(aiS.projectId) : '';
  }

  function sourceLabel(src){
    switch(src){
      case 'workspace': return QI18N.t('aic.skill_src_workspace');
      case 'user':      return QI18N.t('aic.skill_src_user');
      case 'compat':    return QI18N.t('aic.skill_src_compat');
      case 'builtin':   return QI18N.t('aic.skill_src_builtin');
      default:          return String(src || '');
    }
  }

  async function fetchSkills(force){
    const pid = curProjectId();
    if(st.skillsLoading) return st.skills;
    if(st.skillsLoaded && !force && st.loadedProjectId === pid) return st.skills;
    st.skillsLoading = true;
    try{
      const qs = new URLSearchParams();
      if(pid) qs.set('projectId', pid);
      if(force) qs.set('refresh', '1');
      const r = await fetch(CORE + '/api/ai/skills' + (qs.toString() ? ('?' + qs.toString()) : ''), { cache: 'no-store' });
      if(r.ok){
        const j = await r.json();
        st.skills = Array.isArray(j.skills) ? j.skills : [];
        st.dirs = Array.isArray(j.dirs) ? j.dirs : [];
        st.commands = Array.isArray(j.commands) ? j.commands : [];
        st.skillsLoaded = true;
        st.loadedProjectId = pid;
      }
    }catch(e){
    }finally{
      st.skillsLoading = false;
    }
    return st.skills;
  }

  function renderDraftChips(){
    const bar = document.getElementById('aiDraftChips');
    if(!bar) return;
    bar.innerHTML = '';
    let count = 0;

    if(st.planMode){
      count++;
      const chip = el('span', 'ai-dchip is-plan');
      chip.appendChild(el('span', 'ai-dchip-k', '/plan'));
      chip.appendChild(el('span', 'ai-dchip-v', QI18N.t('aic.plan_mode_chip')));
      const x = el('button', 'ai-dchip-x', '×');
      x.type = 'button';
      x.onclick = function(){ st.planMode = false; renderDraftChips(); };
      chip.appendChild(x);
      bar.appendChild(chip);
    }

    st.selectedSkills.forEach(function(sk){
      count++;
      const chip = el('span', 'ai-dchip is-skill');
      chip.appendChild(el('span', 'ai-dchip-k', '/'));
      chip.appendChild(el('span', 'ai-dchip-v', sk.name || sk.id));
      const x = el('button', 'ai-dchip-x', '×');
      x.type = 'button';
      x.onclick = function(){
        st.selectedSkills = st.selectedSkills.filter(function(item){ return item.id !== sk.id; });
        renderDraftChips();
      };
      chip.appendChild(x);
      bar.appendChild(chip);
    });

    st.mentionFiles.forEach(function(f){
      count++;
      const chip = el('span', 'ai-dchip is-file');
      chip.dataset.tip = f.subtitle || f.id;
      chip.appendChild(el('span', 'ai-dchip-k', '@file'));
      chip.appendChild(el('span', 'ai-dchip-v', f.label || f.id));
      const x = el('button', 'ai-dchip-x', '×');
      x.type = 'button';
      x.onclick = function(){
        st.mentionFiles = st.mentionFiles.filter(function(item){ return item.id !== f.id; });
        renderDraftChips();
      };
      chip.appendChild(x);
      bar.appendChild(chip);
    });

    st.mentionTools.forEach(function(tl){
      count++;
      const chip = el('span', 'ai-dchip is-tool');
      chip.dataset.tip = tl.subtitle || tl.id;
      chip.appendChild(el('span', 'ai-dchip-k', '@tool'));
      chip.appendChild(el('span', 'ai-dchip-v', tl.label || tl.id));
      const x = el('button', 'ai-dchip-x', '×');
      x.type = 'button';
      x.onclick = function(){
        st.mentionTools = st.mentionTools.filter(function(item){ return item.id !== tl.id; });
        renderDraftChips();
      };
      chip.appendChild(x);
      bar.appendChild(chip);
    });

    bar.hidden = (count === 0);
  }

  function closePop(){
    const pop = document.getElementById('aiTriggerPop');
    if(pop) pop.hidden = true;
    st.popOpen = false;
    st.popMode = '';
    st.items = [];
    st.activeIdx = 0;
    if(st.fetchTimer){ clearTimeout(st.fetchTimer); st.fetchTimer = 0; }
    if(typeof window !== 'undefined' && window.LAYER && LAYER.sync) LAYER.sync();
  }

  function ensureLayer(){
    if(st.layerReg) return;
    if(typeof window === 'undefined' || !window.LAYER || !LAYER.reg) return;
    st.layerReg = true;
    LAYER.reg({
      id: 'aiTriggerPop',
      els: [function(){ return document.getElementById('aiTriggerPop'); }],
      anchors: [function(){ return document.getElementById('aiInput'); }],
      close: closePop
    });
  }

  function removeTriggerToken(inp){
    if(!inp || st.rangeStart < 0 || st.rangeEnd < st.rangeStart) return;
    const val = inp.value || '';
    const before = val.slice(0, st.rangeStart);
    const after = val.slice(st.rangeEnd);
    const next = before + after;
    inp.value = next;
    try{
      inp.selectionStart = inp.selectionEnd = before.length;
      inp.focus();
    }catch(e){}
    if(typeof aiAutoGrow === 'function') aiAutoGrow();
    if(typeof aiSyncSendControls === 'function') aiSyncSendControls();
  }

  function addMentionFlow(item){
    if(typeof aiS === 'undefined' || !aiS) return;
    const batch = (item && item.batch) || '';
    const list = aiS.flowIds || [];
    const exists = list.some(function(f){ return f && f.id === item.id && ((f.batch || '') === batch); });
    if(exists) return;
    const maxN = (typeof AI_FLOW_PICK_MAX === 'number') ? AI_FLOW_PICK_MAX : 20;
    if(list.length >= maxN){
      if(typeof toast === 'function') toast(QI18N.t('aic.pick_flows_max_reached', { max: maxN }));
      return;
    }
    aiS.flowIds.push({
      id: item.id,
      batch: batch,
      method: item.method || '',
      statusCode: Number(item.statusCode || 0),
      url: item.label || item.id,
      live: true
    });
    if(typeof aiSaveFlows === 'function') aiSaveFlows();
    if(typeof aiRenderChips === 'function') aiRenderChips();
    aiS.ctxDirty = true;
    if(typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.persistFlowSnaps){
      AISIDEBAR.persistFlowSnaps();
    }
  }

  function applySelection(item){
    const inp = document.getElementById('aiInput');
    removeTriggerToken(inp);
    closePop();
    if(!item) return;

    if(item._kind === 'command'){
      if(item.id === 'clear'){
        if(typeof aiS !== 'undefined' && aiS.conversationId){
          fetch(CORE + '/api/ai/reset', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({ conversationId: aiS.conversationId })
          }).catch(function(){});
        }
        const chat = document.getElementById('aiChat');
        if(chat){
          Array.from(chat.children).forEach(function(ch){
            if(ch.id !== 'aiEmpty') ch.remove();
          });
        }
        if(typeof aiMaybeEmpty === 'function') aiMaybeEmpty();
        if(typeof aiPlanStickySet === 'function') aiPlanStickySet(aiS.conversationId, null);
        if(typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.setPendingQuestion){
          AISIDEBAR.setPendingQuestion(aiS.conversationId, null);
        }
        if(typeof toast === 'function') toast(QI18N.t('aic.cmd_cleared'));
        return;
      }
      if(item.id === 'new'){
        if(typeof aiNewChat === 'function') aiNewChat();
        return;
      }
      if(item.id === 'plan'){
        st.planMode = !st.planMode;
        renderDraftChips();
        return;
      }
      if(item.id === 'skills'){
        if(typeof aiSettingsOpen === 'function') aiSettingsOpen('skills');
        return;
      }
      return;
    }

    if(item._kind === 'skill'){
      if(!st.selectedSkills.some(function(x){ return x.id === item.id; })){
        st.selectedSkills.push({ id: item.id, name: item.name, source: item.source });
      }
      renderDraftChips();
      return;
    }

    if(item.kind === 'flow'){
      addMentionFlow(item);
      return;
    }
    if(item.kind === 'file'){
      if(!st.mentionFiles.some(function(x){ return x.id === item.id; })){
        st.mentionFiles.push({ id: item.id, label: item.label, subtitle: item.subtitle });
      }
      renderDraftChips();
      return;
    }
    if(item.kind === 'tool'){
      if(!st.mentionTools.some(function(x){ return x.id === item.id; })){
        st.mentionTools.push({ id: item.id, label: item.label, subtitle: item.subtitle, mutating: !!item.mutating });
      }
      renderDraftChips();
    }
  }

  function renderPop(){
    const pop = document.getElementById('aiTriggerPop');
    const tabs = document.getElementById('aiTrigTabs');
    const body = document.getElementById('aiTrigBody');
    if(!pop || !body) return;

    if(tabs){
      tabs.hidden = (st.popMode !== 'mention');
      if(st.popMode === 'mention'){
        tabs.querySelectorAll('[data-mkind]').forEach(function(btn){
          const active = btn.getAttribute('data-mkind') === st.mentionKind;
          btn.classList.toggle('on', active);
          btn.setAttribute('aria-selected', active ? 'true' : 'false');
        });
      }
    }

    const wasOpen = st.popOpen && !pop.hidden;
    const syncTabsInd = () => {
      if(tabs && st.popMode === 'mention' && typeof syncTabIndicator === 'function'){
        syncTabIndicator(tabs, { variant: 'seg', activeSel: '.qseg-btn.on', keyAttr: 'data-mkind', animate: wasOpen });
      }
    };
    body.innerHTML = '';
    if(!st.items.length){
      body.appendChild(el('div', 'ai-trig-empty', QI18N.t('aic.trig_empty')));
      pop.hidden = false;
      st.popOpen = true;
      syncTabsInd();
      return;
    }

    if(st.activeIdx < 0) st.activeIdx = 0;
    if(st.activeIdx >= st.items.length) st.activeIdx = st.items.length - 1;

    let lastGroup = '';
    st.items.forEach(function(item, idx){
      const grp = item._group || '';
      if(grp && grp !== lastGroup){
        lastGroup = grp;
        body.appendChild(el('div', 'ai-trig-grp', grp));
      }
      const row = el('button', 'ai-trig-item' + (idx === st.activeIdx ? ' hi' : ''));
      row.type = 'button';
      row.dataset.idx = String(idx);

      const badge = el('span', 'ai-trig-badge', item._badge || '');
      row.appendChild(badge);

      const main = el('span', 'ai-trig-main');
      main.appendChild(el('span', 'ai-trig-ttl', item._title || ''));
      if(item._sub){
        main.appendChild(el('span', 'ai-trig-sub', item._sub));
      }
      row.appendChild(main);

      if(item._tag){
        row.appendChild(el('span', 'ai-trig-tag', item._tag));
      }

      row.onmouseenter = function(){
        st.activeIdx = idx;
        syncHighlight();
      };
      row.onmousedown = function(ev){
        // 阻止 textarea 失焦导致选区丢失。
        ev.preventDefault();
        applySelection(item);
      };
      body.appendChild(row);
    });

    pop.hidden = false;
    st.popOpen = true;
    syncTabsInd();
    syncHighlight();
  }

  function syncHighlight(){
    const body = document.getElementById('aiTrigBody');
    if(!body) return;
    const rows = body.querySelectorAll('.ai-trig-item');
    rows.forEach(function(r, i){
      const on = (i === st.activeIdx);
      r.classList.toggle('hi', on);
      if(on){
        try{ r.scrollIntoView({ block: 'nearest' }); }catch(e){}
      }
    });
  }

  async function openSlash(query){
    await fetchSkills(false);
    const q = String(query || '').toLowerCase();
    const list = [];

    const cmds = st.commands.length ? st.commands : [
      { id: 'plan', command: '/plan', label: QI18N.t('aic.plan_mode_chip'), description: '' },
      { id: 'skills', command: '/skills', label: QI18N.t('htmlui.set_ai_grp_skills'), description: '' },
      { id: 'clear', command: '/clear', label: QI18N.t('aic.cmd_cleared'), description: '' },
      { id: 'new', command: '/new', label: QI18N.t('aic.new_chat_btn'), description: '' }
    ];
    cmds.forEach(function(c){
      const hay = (c.command + ' ' + c.label + ' ' + c.description).toLowerCase();
      if(q && hay.indexOf(q) < 0) return;
      list.push({
        _kind: 'command',
        _group: QI18N.t('aic.trig_grp_cmd'),
        _badge: '/',
        _title: c.command + ' · ' + c.label,
        _sub: c.description,
        _tag: (c.id === 'plan' && st.planMode) ? QI18N.t('aic.on') : '',
        id: c.id
      });
    });

    st.skills.forEach(function(sk){
      if(!sk.enabled) return;
      const hay = (sk.id + ' ' + sk.name + ' ' + (sk.description || '')).toLowerCase();
      if(q && hay.indexOf(q) < 0) return;
      list.push({
        _kind: 'skill',
        _group: QI18N.t('aic.trig_grp_skill'),
        _badge: 'S',
        _title: sk.name || sk.id,
        _sub: sk.description || sk.id,
        _tag: sourceLabel(sk.source),
        id: sk.id,
        name: sk.name,
        source: sk.source
      });
    });

    st.items = list;
    st.activeIdx = 0;
    renderPop();
  }

  function scheduleMentionFetch(query){
    if(st.fetchTimer) clearTimeout(st.fetchTimer);
    const seq = ++st.fetchSeq;
    st.fetchTimer = setTimeout(async function(){
      st.fetchTimer = 0;
      const qs = new URLSearchParams();
      if(st.mentionKind && st.mentionKind !== 'all') qs.set('kind', st.mentionKind);
      if(query) qs.set('q', query);
      const pid = curProjectId();
      if(pid) qs.set('projectId', pid);
      qs.set('limit', '20');
      try{
        const r = await fetch(CORE + '/api/ai/mentions?' + qs.toString(), { cache: 'no-store' });
        if(seq !== st.fetchSeq || !st.popOpen || st.popMode !== 'mention') return;
        if(!r.ok) return;
        const j = await r.json();
        const raw = Array.isArray(j.items) ? j.items : [];
        st.items = raw.map(function(it){
          let grp = '';
          let badge = '@';
          let tag = '';
          if(it.kind === 'flow'){
            grp = QI18N.t('aic.trig_grp_flow');
            badge = (it.method || 'HTTP').slice(0, 4);
            tag = it.statusCode ? String(it.statusCode) : '';
            if(it.batch){
              const hb = QI18N.t('aic.pick_flows_hist_badge');
              tag = tag ? (hb + ' · ' + tag) : hb;
            }
          }else if(it.kind === 'file'){
            grp = QI18N.t('aic.trig_grp_file');
            badge = 'F';
          }else if(it.kind === 'tool'){
            grp = QI18N.t('aic.trig_grp_tool');
            badge = 'T';
            tag = it.mutating ? QI18N.t('aic.tool_mutating') : QI18N.t('aic.tool_readonly');
          }
          let sub = it.subtitle || '';
          if(it.kind === 'flow' && it.batch && it.batchLabel){
            sub = sub ? (it.batchLabel + ' · ' + sub) : it.batchLabel;
          }
          return Object.assign({}, it, {
            _kind: 'mention',
            _group: grp,
            _badge: badge,
            _title: it.label || it.id,
            _sub: sub,
            _tag: tag
          });
        });
        st.activeIdx = 0;
        renderPop();
      }catch(e){}
    }, 100);
  }

  function detectTrigger(inp){
    if(!inp) return;
    const pos = typeof inp.selectionStart === 'number' ? inp.selectionStart : (inp.value || '').length;
    const before = (inp.value || '').slice(0, pos);
    const m = before.match(/(^|\s)([\/@])([^\s\/@]*)$/);
    if(!m){
      if(st.popOpen) closePop();
      return;
    }
    const ch = m[2];
    const query = m[3] || '';
    const tokenStart = pos - query.length - 1;
    st.rangeStart = tokenStart;
    st.rangeEnd = pos;
    st.query = query;
    st.popMode = (ch === '/') ? 'slash' : 'mention';
    st.popOpen = true;
    ensureLayer();
    if(st.popMode === 'slash'){
      openSlash(query);
    }else{
      scheduleMentionFetch(query);
    }
  }

  function bindInput(){
    const inp = document.getElementById('aiInput');
    if(!inp || inp._aiTrigBound) return;
    inp._aiTrigBound = true;

    // 捕获阶段优先拦截浮层键盘导航，防止 Enter 误触发送消息。
    inp.addEventListener('keydown', function(e){
      if(!st.popOpen || e.isComposing) return;
      if(e.key === 'ArrowDown'){
        e.preventDefault();
        e.stopImmediatePropagation();
        if(st.items.length){
          st.activeIdx = (st.activeIdx + 1) % st.items.length;
          syncHighlight();
        }
        return;
      }
      if(e.key === 'ArrowUp'){
        e.preventDefault();
        e.stopImmediatePropagation();
        if(st.items.length){
          st.activeIdx = (st.activeIdx - 1 + st.items.length) % st.items.length;
          syncHighlight();
        }
        return;
      }
      if(e.key === 'Enter' || e.key === 'Tab'){
        if(st.items.length){
          e.preventDefault();
          e.stopImmediatePropagation();
          applySelection(st.items[st.activeIdx]);
        }
        return;
      }
      if(e.key === 'Escape'){
        e.preventDefault();
        e.stopImmediatePropagation();
        closePop();
      }
    }, true);

    inp.addEventListener('input', function(){ detectTrigger(inp); });
    inp.addEventListener('click', function(){ detectTrigger(inp); });

    const tabs = document.getElementById('aiTrigTabs');
    if(tabs){
      tabs.addEventListener('mousedown', function(ev){ ev.preventDefault(); });
      tabs.addEventListener('click', function(ev){
        const btn = ev.target && ev.target.closest ? ev.target.closest('[data-mkind]') : null;
        if(!btn) return;
        st.mentionKind = btn.getAttribute('data-mkind') || 'all';
        scheduleMentionFetch(st.query);
      });
    }
  }

  // ---- AI 设置抽屉「技能」管理分区 ----

  async function renderSkillsSettings(force){
    const listEl = document.getElementById('setAiSkillsList');
    const dirsEl = document.getElementById('setAiSkillsDirs');
    const hintEl = document.getElementById('setAiSkillsHint');
    if(!listEl) return;
    if(hintEl) hintEl.textContent = QI18N.t('ais.loading');
    await fetchSkills(!!force);
    if(hintEl) hintEl.textContent = '';

    if(dirsEl){
      dirsEl.innerHTML = '';
      st.dirs.forEach(function(d){
        const row = el('div', 'ai-skdir-row' + (d.exists ? '' : ' is-miss'));
        row.appendChild(el('span', 'ai-skdir-scope', sourceLabel(d.scope)));
        const p = el('span', 'ai-skdir-path', d.path);
        p.dataset.tip = d.path;
        row.appendChild(p);
        row.appendChild(el('span', 'ai-skdir-st', d.exists ? QI18N.t('aic.dir_exists') : QI18N.t('aic.dir_missing')));
        dirsEl.appendChild(row);
      });
    }

    listEl.innerHTML = '';
    if(!st.skills.length){
      listEl.appendChild(el('div', 'ai-set-empty', QI18N.t('aic.skills_empty')));
      return;
    }

    st.skills.forEach(function(sk){
      const card = el('div', 'ai-sk-row');
      const info = el('div', 'ai-sk-info');
      const hd = el('div', 'ai-sk-hd');
      hd.appendChild(el('span', 'ai-sk-name', sk.name || sk.id));
      hd.appendChild(el('span', 'ai-sk-id', '/' + sk.id));
      hd.appendChild(el('span', 'ai-sk-src is-' + (sk.source || 'builtin'), sourceLabel(sk.source)));
      if(Array.isArray(sk.files) && sk.files.length){
        hd.appendChild(el('span', 'ai-sk-aux', '+' + sk.files.length + ' ' + QI18N.t('aic.skill_aux_files')));
      }
      info.appendChild(hd);
      if(sk.description){
        info.appendChild(el('div', 'ai-sk-desc', sk.description));
      }
      card.appendChild(info);

      const ctrl = el('label', 'switch ai-sk-sw');
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = !!sk.enabled;
      chk.onchange = async function(){
        sk.enabled = chk.checked;
        const disabled = st.skills.filter(function(x){ return !x.enabled; }).map(function(x){ return x.id; });
        try{
          if(typeof setAiPost === 'function'){
            await setAiPost({ disabledSkills: disabled });
          }else{
            const resp = await fetch(CORE + '/api/ai/config', {
              method: 'POST',
              headers: {'Content-Type': 'application/json'},
              body: JSON.stringify({ disabledSkills: disabled })
            });
            if(!resp.ok) throw new Error((await resp.text()) || ('HTTP ' + resp.status));
            if(typeof signalAiConfigSync === 'function') signalAiConfigSync();
          }
          if(typeof setAiStatus === 'function') setAiStatus(QI18N.t('aic.skill_saved'), false);
          if(typeof toast === 'function') toast(QI18N.t('aic.skill_saved'));
        }catch(e){
          chk.checked = !chk.checked;
          sk.enabled = chk.checked;
          const msg = (e && e.message) || String(e);
          if(typeof setAiStatus === 'function') setAiStatus(msg, true);
          if(typeof toast === 'function') toast(msg, true);
        }
      };
      ctrl.appendChild(chk);
      ctrl.appendChild(el('span', 'slider'));
      card.appendChild(ctrl);
      listEl.appendChild(card);
    });
  }

  async function openSkillDir(scope){
    const hintEl = document.getElementById('setAiSkillsHint');
    try{
      const r = await fetch(CORE + '/api/ai/skills', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ action: 'open_dir', scope: scope || 'user', projectId: curProjectId() })
      });
      const j = await r.json().catch(function(){ return {}; });
      if(!r.ok || j.ok === false){
        const msg = j.reason || j.error || ('HTTP ' + r.status);
        if(typeof toast === 'function') toast(msg, true);
        else if(hintEl) hintEl.textContent = msg;
        return;
      }
      if(typeof toast === 'function') toast(QI18N.t('aic.skill_dir_opened'));
      renderSkillsSettings(true);
    }catch(e){
      if(typeof toast === 'function') toast((e && e.message) || String(e), true);
    }
  }

  function bindSettingsControls(){
    if(st.settingsBound) return;
    const refBtn = document.getElementById('setAiSkillsRefresh');
    const openUserBtn = document.getElementById('setAiSkillsOpenUser');
    const openWsBtn = document.getElementById('setAiSkillsOpenWs');
    if(!refBtn && !openUserBtn && !openWsBtn) return;
    st.settingsBound = true;
    if(refBtn) refBtn.onclick = function(){ renderSkillsSettings(true); };
    if(openUserBtn) openUserBtn.onclick = function(){ openSkillDir('user'); };
    if(openWsBtn) openWsBtn.onclick = function(){ openSkillDir('workspace'); };
  }

  function getDraftExtras(){
    return {
      skillIds: st.selectedSkills.map(function(x){ return x.id; }),
      planMode: !!st.planMode,
      mentionFiles: st.mentionFiles.map(function(x){ return x.id; }),
      mentionTools: st.mentionTools.map(function(x){ return x.id; })
    };
  }

  function clearDraftExtras(){
    st.selectedSkills = [];
    st.planMode = false;
    st.mentionFiles = [];
    st.mentionTools = [];
    renderDraftChips();
    closePop();
  }

  function init(){
    if(st.inited) return;
    st.inited = true;
    bindInput();
    bindSettingsControls();
    renderDraftChips();
    if(document.getElementById('aiInput')){
      fetchSkills(false);
    }
  }

  window.AIINPUT = {
    init: init,
    getDraftExtras: getDraftExtras,
    clearDraftExtras: clearDraftExtras,
    refreshSkills: function(){ return fetchSkills(true); },
    loadSkillsSettings: function(force){ bindSettingsControls(); return renderSkillsSettings(force); },
    isPopOpen: function(){ return !!st.popOpen; },
    closePop: closePop
  };

  if(document.readyState === 'loading'){
    document.addEventListener('DOMContentLoaded', init, { once: true });
  }else{
    init();
  }
})();
