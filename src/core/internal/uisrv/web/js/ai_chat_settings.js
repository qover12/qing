/* ==================== 独立「AI 助手」窗口====================
   后端契约（已实现并自测）：GET /api/ai/config；POST /api/ai/chat（SSE）/
   /api/ai/approve / /api/ai/stop / /api/ai/ping —— 全部写操作带
   `Content-Type: application/json`。
   三条硬规则：
     ① /api/ai/chat 是 POST ⇒ SSE **不能用 EventSource**（只支持 GET），
        改用 fetch + response.body.getReader 手工按 \n\n 切帧、去掉 data: 前缀再 JSON.parse；
     ② #aiPage 的 DOM 在主 script 块**之后**解析 ⇒ 本函数首行等 DOMContentLoaded；
     ③ 权限档 = readonly/approve/full，默认取 config.defaultPermission。 */
// AI_WIN 已上移至常驻脚本 core_icons_state.js，避免裁剪该脚本的子路由报 ReferenceError。
/* ==================== Markdown 轻量渲染====================
   为什么自写：qing 是纯本地工具，CDN 不可靠；也避免长期背一个三方库版本。
   安全纪律：**所有文本先 HTML 转义，再拼结构** —— 绝不把模型/用户原文直接 innerHTML。
   支持：ATX 标题 / 嵌套有序·无序列表 / GFM 任务列表 / 围栏代码块（长命令默认收起 + 换行切换）/
        表格（转义管道与列对齐 + 左下角三点菜单）/ 粗体·斜体·删除线·行内码 / 引用 / 链接与裸 URL /
        水平线 / 段落。刻意**不支持** HTML 内联与图片（避免 XSS 与 base64 膨胀）。 */
function aiMdEscape(s){ return qEsc(s); }
const AI_CODE_COLLAPSE_LINES = 8;
const AI_CODE_COLLAPSE_CHARS = 480;
const AI_MD_LINK_RE = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
const AI_MD_BARE_URL_RE = /(^|[\s(（【])((?:https?:\/\/)[^\s<>()（）【】"'`]+)/g;

// 行内：先提取行内代码占位隔离（防 * / ~ 误伤通配符），再转义并解析链接、强调与删除线。
function aiMdInline(t){
  const raw = String(t == null ? '' : t);
  const tokens = [];
  const hold = function(html){
    const idx = tokens.length;
    tokens.push(html);
    return '\u0000' + idx + '\u0000';
  };
  let s = raw.replace(/``([\s\S]+?)``|`([^`\n]+)`/g, function(m, dbl, sgl){
    const body = (dbl != null) ? dbl.replace(/^ | $/g, '') : sgl;
    return hold('<code class="ai-md-code">' + aiMdEscape(body) + '</code>');
  });
  s = aiMdEscape(s);
  s = s.replace(AI_MD_LINK_RE, function(m, label, url){
    return hold('<a class="ai-md-a" href="' + url + '" target="_blank" rel="noopener noreferrer">' + label + '</a>');
  });
  s = s.replace(AI_MD_BARE_URL_RE, function(m, pre, url){
    let clean = url;
    let tail = '';
    while(/[.,;:!?。，；：！？]$/.test(clean)){
      tail = clean.slice(-1) + tail;
      clean = clean.slice(0, -1);
    }
    return pre + hold('<a class="ai-md-a" href="' + clean + '" target="_blank" rel="noopener noreferrer">' + clean + '</a>') + tail;
  });
  s = s.replace(/\*\*\*([^*\n]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  return s.replace(/\u0000(\d+)\u0000/g, function(m, idx){ return tokens[Number(idx)] || ''; });
}
function aiMdSplitTableRow(row){
  let s = String(row == null ? '' : row).trim();
  if(s.charAt(0) === '|') s = s.slice(1);
  if(s.length && s.charAt(s.length - 1) === '|' && !(s.length >= 2 && s.charAt(s.length - 2) === '\\')){
    s = s.slice(0, -1);
  }
  const out = [];
  let cur = '', inCode = false;
  for(let i = 0; i < s.length; i++){
    const ch = s.charAt(i);
    if(ch === '`'){ inCode = !inCode; cur += ch; continue; }
    if(!inCode && ch === '\\' && s.charAt(i + 1) === '|'){ cur += '|'; i++; continue; }
    if(!inCode && ch === '|'){ out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur.trim());
  return out;
}
function aiMdParseTableAlign(sepRow){
  return aiMdSplitTableRow(sepRow).map(function(c){
    const t = c.replace(/\s+/g, '');
    if(t.charAt(0) === ':' && t.charAt(t.length - 1) === ':') return 'center';
    if(t.charAt(t.length - 1) === ':') return 'right';
    return 'left';
  });
}
function aiMdIsTableSep(ln){
  return /^\s*\|?[\s:-]*\|[\s:|-]*$/.test(ln) && ln.indexOf('-') >= 0;
}
function aiMdParseListBlock(lines, startIdx){
  const items = [];
  let i = startIdx;
  while(i < lines.length){
    const m = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if(!m) break;
    const indent = m[1].replace(/\t/g, '  ').length;
    const ordered = /^\d/.test(m[2]);
    let text = m[3];
    let task = null;
    if(!ordered){
      const tm = text.match(/^\[([ xX])\]\s+(.*)$/);
      if(tm){ task = tm[1].toLowerCase() === 'x'; text = tm[2]; }
    }
    items.push({ indent: indent, ordered: ordered, task: task, text: text });
    i++;
  }
  const chkIco = (typeof qSvg === 'function') ? qSvg('ui_check', 'qi', 'aria-hidden="true"') : '';
  const renderLevel = function(start, baseIndent){
    if(start >= items.length) return { html: '', next: start };
    const first = items[start];
    const isTaskList = first.task !== null;
    const tag = first.ordered ? 'ol' : 'ul';
    const cls = (first.ordered ? 'ai-md-ol' : 'ai-md-ul') + (isTaskList ? ' ai-md-task' : '');
    let html = '<' + tag + ' class="' + cls + '">';
    let k = start;
    while(k < items.length){
      const it = items[k];
      if(it.indent < baseIndent) break;
      if(it.indent > baseIndent){
        const sub0 = renderLevel(k, it.indent);
        html += sub0.html;
        k = sub0.next;
        continue;
      }
      if(it.ordered !== first.ordered || (it.task !== null) !== isTaskList) break;
      let inner = '';
      if(it.task !== null){
        inner = '<span class="ai-md-chk' + (it.task ? ' on' : '') + '" aria-hidden="true">' +
          (it.task ? chkIco : '') + '</span><span class="ai-md-task-txt">' + aiMdInline(it.text) + '</span>';
      }else{
        inner = aiMdInline(it.text);
      }
      k++;
      if(k < items.length && items[k].indent > baseIndent){
        const sub = renderLevel(k, items[k].indent);
        inner += sub.html;
        k = sub.next;
      }
      const liCls = (it.task !== null) ? (' class="ai-md-task-li' + (it.task ? ' done' : '') + '"') : '';
      html += '<li' + liCls + '>' + inner + '</li>';
    }
    html += '</' + tag + '>';
    return { html: html, next: k };
  };
  let html = '', idx = 0;
  while(idx < items.length){
    const r = renderLevel(idx, items[idx].indent);
    html += r.html;
    idx = r.next;
  }
  return { html: html, nextIdx: i };
}
// 将 Markdown 拆分为块级数组，供流式阶段按块复用 DOM（避免全量 innerHTML 冲掉划选选区与代码块/表格按钮）
function aiMdParseBlocks(text){
  const lines = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  while(i < lines.length){
    const ln = lines[i];
    const fence = ln.match(/^\s*```+\s*(\S*)\s*$/);
    if(fence){
      const lang = fence[1] || '';
      const buf = [];
      i++;
      while(i < lines.length && !/^\s*```+\s*$/.test(lines[i])){ buf.push(lines[i]); i++; }
      i++;
      const code = buf.join('\n');
      blocks.push({
        type: 'code',
        lang: lang,
        code: code,
        html: qhl(code, lang || 'plain')
      });
      continue;
    }
    if(/^\s*([-*_])\s*(\1\s*){2,}$/.test(ln)){
      blocks.push({ type: 'html', html: '<hr class="ai-md-hr">' });
      i++; continue;
    }
    const hd = ln.match(/^(#{1,6})\s+(.*)$/);
    if(hd){
      const lv = Math.min(6, hd[1].length);
      blocks.push({
        type: 'html',
        html: '<h' + lv + ' class="ai-md-h ai-md-h' + lv + '">' + aiMdInline(hd[2]) + '</h' + lv + '>'
      });
      i++; continue;
    }
    if(ln.indexOf('|') >= 0 && i + 1 < lines.length && aiMdIsTableSep(lines[i + 1])){
      const mdLines = [ln, lines[i + 1]];
      const head = aiMdSplitTableRow(ln);
      const aligns = aiMdParseTableAlign(lines[i + 1]);
      i += 2;
      const body = [];
      while(i < lines.length && lines[i].indexOf('|') >= 0 && lines[i].trim() !== ''){
        mdLines.push(lines[i]);
        body.push(aiMdSplitTableRow(lines[i]));
        i++;
      }
      const clsOf = function(k){
        if(aligns[k] === 'center') return ' class="ai-md-ac"';
        if(aligns[k] === 'right') return ' class="ai-md-ar"';
        return '';
      };
      const tsvRows = [head].concat(body).map(function(r){
        return head.map(function(_, k){
          return String(r[k] || '').replace(/`/g, '').replace(/\t/g, ' ');
        }).join('\t');
      });
      blocks.push({
        type: 'table',
        tsv: tsvRows.join('\n'),
        md: mdLines.join('\n'),
        html: '<table class="ai-md-table"><thead><tr>' +
          head.map(function(c, k){ return '<th' + clsOf(k) + '>' + aiMdInline(c) + '</th>'; }).join('') +
          '</tr></thead><tbody>' +
          body.map(function(r){
            return '<tr>' + head.map(function(_, k){
              return '<td' + clsOf(k) + '>' + aiMdInline(r[k] || '') + '</td>';
            }).join('') + '</tr>';
          }).join('') +
          '</tbody></table>'
      });
      continue;
    }
    const qt = ln.match(/^\s*>\s?(.*)$/);
    if(qt){
      const buf = [qt[1]];
      i++;
      while(i < lines.length){ const q2 = lines[i].match(/^\s*>\s?(.*)$/); if(!q2) break; buf.push(q2[1]); i++; }
      blocks.push({
        type: 'html',
        html: '<blockquote class="ai-md-q">' + buf.map(function(x){ return '<p>' + aiMdInline(x) + '</p>'; }).join('') + '</blockquote>'
      });
      continue;
    }
    if(/^\s*([-*+]|\d+[.)])\s+/.test(ln)){
      const lr = aiMdParseListBlock(lines, i);
      blocks.push({ type: 'html', html: lr.html });
      i = lr.nextIdx; continue;
    }
    if(ln.trim() === ''){ i++; continue; }
    const buf = [ln];
    i++;
    while(i < lines.length && lines[i].trim() !== '' &&
          !/^\s*([-*+]\s|\d+[.)]\s|#{1,6}\s|>\s?|```)/.test(lines[i]) &&
          !(lines[i].indexOf('|') >= 0 && i + 1 < lines.length && aiMdIsTableSep(lines[i + 1]))){
      buf.push(lines[i]); i++;
    }
    blocks.push({
      type: 'html',
      html: '<p class="ai-md-p">' + aiMdInline(buf.join('\n')).replace(/\n/g, '<br>') + '</p>'
    });
  }
  return blocks;
}
function aiMdRender(text){
  const copyTip = aiMdEscape(QI18N.t('aic.copy_code'));
  const copyIco = (typeof qSvg === 'function') ? qSvg('ic_action_copy', 'qi', 'aria-hidden="true"') : '';
  return aiMdParseBlocks(text).map(function(blk){
    if(blk.type === 'code'){
      return '<div class="ai-md-codewrap"><div class="ai-md-codebar">' +
        '<span class="ai-md-codelang">' + aiMdEscape(blk.lang || '') + '</span>' +
        '<button type="button" class="ai-md-codecopy" data-ai-copy-tip="aic.copy_code" data-tip="' + copyTip + '" aria-label="' + copyTip + '">' +
        copyIco + '</button></div><pre class="ai-md-pre"><code>' + blk.html + '</code></pre></div>';
    }
    if(blk.type === 'table'){
      return '<div class="ai-md-tw-shell"><div class="ai-md-tw">' + blk.html + '</div></div>';
    }
    return blk.html;
  }).join('');
}
function aiFlashCopyBtn(btn, restoreIcon){
  if(!btn) return;
  if(btn.__aiCopyTimer){ clearTimeout(btn.__aiCopyTimer); btn.__aiCopyTimer = 0; }
  btn.classList.add('copied');
  if(typeof qSetIcon === 'function') qSetIcon(btn, 'ui_check');
  const iconName = restoreIcon || 'ic_action_copy';
  btn.__aiCopyTimer = setTimeout(function(){
    btn.__aiCopyTimer = 0;
    btn.classList.remove('copied');
    if(typeof qSetIcon === 'function') qSetIcon(btn, iconName);
  }, 1400);
}
function aiMakeCopyBtn(cls, tipKey, getText){
  const btn = aiEl('button', cls);
  btn.type = 'button';
  const tip = QI18N.t(tipKey);
  btn.dataset.aiCopyTip = tipKey;
  btn.dataset.tip = tip;
  btn.setAttribute('aria-label', tip);
  btn.innerHTML = (typeof qSvg === 'function') ? qSvg('ic_action_copy', 'qi', 'aria-hidden="true"') : '';
  btn.onmousedown = function(ev){ ev.stopPropagation(); };
  btn.onclick = function(ev){
    ev.stopPropagation();
    const raw = (typeof getText === 'function') ? String(getText() || '') : '';
    if(!raw){
      if(typeof toast === 'function') toast(QI18N.t('common.nothing_to_copy'));
      return;
    }
    const p = qCopyText(raw, { okMsg: QI18N.t('common.copied') });
    if(p && typeof p.then === 'function'){
      p.then(function(ok){ if(ok) aiFlashCopyBtn(btn); });
    }else{
      aiFlashCopyBtn(btn);
    }
  };
  return btn;
}
function aiCodeLineCount(code){
  if(!code) return 0;
  return String(code).split('\n').length;
}
function aiIsLongCode(code){
  const s = String(code || '');
  return aiCodeLineCount(s) > AI_CODE_COLLAPSE_LINES || s.length > AI_CODE_COLLAPSE_CHARS;
}
function aiSyncCodeFoldUI(wrap){
  if(!wrap || wrap.__aiBlockType !== 'code') return;
  const code = wrap.__aiCodeText || '';
  const lineCount = aiCodeLineCount(code);
  const isLong = aiIsLongCode(code);
  const wasLong = !!wrap.__aiIsLong;
  wrap.__aiIsLong = isLong;
  if(isLong){
    wrap.classList.add('is-collapsible');
    if(!wasLong && !wrap.__aiFoldManual){
      wrap.classList.add('is-collapsed');
    }
  }else{
    wrap.classList.remove('is-collapsible');
    wrap.classList.remove('is-collapsed');
  }
  const collapsed = isLong && wrap.classList.contains('is-collapsed');
  if(wrap.__aiLinesEl){
    wrap.__aiLinesEl.hidden = !isLong;
    wrap.__aiLinesEl.textContent = isLong ? ('· ' + QI18N.t('aic.code_lines_n', { n: lineCount })) : '';
  }
  if(wrap.__aiFoldBtn){
    wrap.__aiFoldBtn.hidden = !isLong;
    wrap.__aiFoldBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  }
  if(wrap.__aiMoreBtn){
    wrap.__aiMoreBtn.hidden = !isLong;
    wrap.__aiMoreBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    if(wrap.__aiMoreLbl){
      wrap.__aiMoreLbl.textContent = collapsed
        ? QI18N.t('aic.expand_code_n', { n: lineCount })
        : QI18N.t('aic.collapse_code');
    }
  }
}
// 表格左下角三点菜单复用全站共享 .cmenu + LAYER + QUI.placeMenu，避免重复造浮层与点外关闭逻辑。
let _aiTableMenuAnchor = null;
let _aiTableMenuReg = false;
function aiTableMenuClose(){
  const m = document.getElementById('aiTableMenu');
  if(m) m.classList.remove('show');
  if(_aiTableMenuAnchor){
    _aiTableMenuAnchor.setAttribute('aria-expanded', 'false');
    _aiTableMenuAnchor = null;
  }
  if(typeof window !== 'undefined' && window.LAYER && LAYER.sync) LAYER.sync();
}
function aiTableMenuEnsure(){
  let m = document.getElementById('aiTableMenu');
  if(!m && document.body){
    m = aiEl('div', 'cmenu');
    m.id = 'aiTableMenu';
    m.setAttribute('role', 'menu');
    document.body.appendChild(m);
  }
  if(m && !_aiTableMenuReg && typeof window !== 'undefined' && window.LAYER && LAYER.reg){
    _aiTableMenuReg = true;
    LAYER.reg({
      id: 'aiTableMenu',
      els: [function(){ return document.getElementById('aiTableMenu'); }],
      anchors: [function(){ return _aiTableMenuAnchor; }],
      close: aiTableMenuClose
    });
  }
  return m;
}
function aiOpenTableMenu(anchorBtn, shell){
  const m = aiTableMenuEnsure();
  if(!m || !anchorBtn || !shell) return;
  const sameOpen = (_aiTableMenuAnchor === anchorBtn) && m.classList.contains('show');
  aiTableMenuClose();
  if(sameOpen) return;
  m.innerHTML = '';
  const copyIco = (typeof qSvg === 'function') ? qSvg('ic_action_copy', 'qi', 'aria-hidden="true"') : '';
  const addItem = function(label, getText, okMsg){
    const b = aiEl('button', 'cmi');
    b.type = 'button';
    b.innerHTML = copyIco;
    b.appendChild(aiEl('span', 'tx', label));
    b.onclick = function(ev){
      ev.stopPropagation();
      aiTableMenuClose();
      const raw = String(getText() || '');
      if(!raw){
        if(typeof toast === 'function') toast(QI18N.t('common.nothing_to_copy'));
        return;
      }
      const p = qCopyText(raw, { okMsg: okMsg });
      if(p && typeof p.then === 'function'){
        p.then(function(ok){ if(ok) aiFlashCopyBtn(anchorBtn, 'ic_action_more'); });
      }else{
        aiFlashCopyBtn(anchorBtn, 'ic_action_more');
      }
    };
    m.appendChild(b);
  };
  addItem(QI18N.t('aic.copy_table_tsv'), function(){ return shell.__aiTableTsv || ''; }, QI18N.t('aic.copied_table_tsv'));
  addItem(QI18N.t('aic.copy_table_md'), function(){ return shell.__aiTableMd || ''; }, QI18N.t('aic.copied_table_md'));

  _aiTableMenuAnchor = anchorBtn;
  anchorBtn.setAttribute('aria-expanded', 'true');
  m.classList.add('show');
  if(typeof anchorBtn.getBoundingClientRect === 'function'){
    const r = anchorBtn.getBoundingClientRect();
    const x = r.left;
    const y = r.bottom + 5;
    if(typeof window !== 'undefined' && window.QUI && typeof QUI.placeMenu === 'function'){
      QUI.placeMenu(m, x, y, 8);
    }else if(m.style){
      const vw = (typeof window !== 'undefined' && window.innerWidth) || 1280;
      const vh = (typeof window !== 'undefined' && window.innerHeight) || 720;
      const mw = m.offsetWidth || 168;
      const mh = m.offsetHeight || 72;
      m.style.left = Math.max(8, Math.min(x, vw - mw - 8)) + 'px';
      m.style.top = ((y + mh > vh - 8) ? Math.max(8, r.top - mh - 5) : y) + 'px';
    }
  }
  if(typeof window !== 'undefined' && window.LAYER && LAYER.sync) LAYER.sync();
}
function aiBuildBlockNode(blk){
  if(blk.type === 'code'){
    const wrap = aiEl('div', 'ai-md-codewrap');
    const bar = aiEl('div', 'ai-md-codebar');
    const head = aiEl('div', 'ai-md-codehead');
    const langEl = aiEl('span', 'ai-md-codelang', blk.lang || '');
    const linesEl = aiEl('span', 'ai-md-codelines', '');
    linesEl.hidden = true;
    head.appendChild(langEl);
    head.appendChild(linesEl);

    const acts = aiEl('div', 'ai-md-codeacts');
    const foldBtn = aiEl('button', 'ai-md-codefold-btn');
    foldBtn.type = 'button';
    const foldTip = QI18N.t('aic.fold_code');
    foldBtn.dataset.aiTip = 'aic.fold_code';
    foldBtn.dataset.tip = foldTip;
    foldBtn.setAttribute('aria-label', foldTip);
    foldBtn.innerHTML = (typeof qSvg === 'function') ? qSvg('ui_chevron_down', 'qi', 'aria-hidden="true"') : '';
    foldBtn.hidden = true;
    foldBtn.onmousedown = function(ev){ ev.stopPropagation(); };

    const wrapBtn = aiEl('button', 'ai-md-codewrap-btn');
    wrapBtn.type = 'button';
    const wrapTip = QI18N.t('aic.wrap_code');
    wrapBtn.dataset.aiTip = 'aic.wrap_code';
    wrapBtn.dataset.tip = wrapTip;
    wrapBtn.setAttribute('aria-label', wrapTip);
    wrapBtn.setAttribute('aria-pressed', 'false');
    wrapBtn.innerHTML = (typeof qSvg === 'function') ? qSvg('ic_action_word_wrap', 'qi', 'aria-hidden="true"') : '';
    wrapBtn.onmousedown = function(ev){ ev.stopPropagation(); };
    wrapBtn.onclick = function(ev){
      ev.stopPropagation();
      const on = wrap.classList.toggle('is-wrap');
      wrapBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    };

    const copyBtn = aiMakeCopyBtn('ai-md-codecopy', 'aic.copy_code', function(){ return wrap.__aiCodeText || ''; });
    acts.appendChild(foldBtn);
    acts.appendChild(wrapBtn);
    acts.appendChild(copyBtn);
    bar.appendChild(head);
    bar.appendChild(acts);

    const bodyWrap = aiEl('div', 'ai-md-codebody');
    const pre = aiEl('pre', 'ai-md-pre');
    const codeEl = document.createElement('code');
    codeEl.innerHTML = blk.html;
    pre.appendChild(codeEl);
    const fadeEl = aiEl('div', 'ai-md-code-fade');
    bodyWrap.appendChild(pre);
    bodyWrap.appendChild(fadeEl);

    const moreBtn = aiEl('button', 'ai-md-code-more');
    moreBtn.type = 'button';
    moreBtn.hidden = true;
    const moreLbl = aiEl('span', '', '');
    moreBtn.appendChild(moreLbl);
    if(typeof qSvg === 'function'){
      const chevWrap = aiEl('span', '', '');
      chevWrap.innerHTML = qSvg('ui_chevron_down', 'qi', 'aria-hidden="true"');
      if(chevWrap.firstElementChild) moreBtn.appendChild(chevWrap.firstElementChild);
    }
    moreBtn.onmousedown = function(ev){ ev.stopPropagation(); };

    const toggleFold = function(ev){
      if(ev) ev.stopPropagation();
      wrap.__aiFoldManual = true;
      wrap.classList.toggle('is-collapsed');
      aiSyncCodeFoldUI(wrap);
    };
    foldBtn.onclick = toggleFold;
    moreBtn.onclick = toggleFold;

    wrap.appendChild(bar);
    wrap.appendChild(bodyWrap);
    wrap.appendChild(moreBtn);
    wrap.__aiBlockType = 'code';
    wrap.__aiLangEl = langEl;
    wrap.__aiLinesEl = linesEl;
    wrap.__aiFoldBtn = foldBtn;
    wrap.__aiMoreBtn = moreBtn;
    wrap.__aiMoreLbl = moreLbl;
    wrap.__aiCodeEl = codeEl;
    wrap.__aiCodeText = blk.code || '';
    wrap.__aiCodeHtml = blk.html || '';
    wrap.__aiFoldManual = false;
    wrap.__aiIsLong = false;
    aiSyncCodeFoldUI(wrap);
    return wrap;
  }
  if(blk.type === 'table'){
    const shell = aiEl('div', 'ai-md-tw-shell');
    const tw = aiEl('div', 'ai-md-tw');
    tw.innerHTML = blk.html;
    const foot = aiEl('div', 'ai-md-tw-foot');
    const moreBtn = aiEl('button', 'ai-md-tw-more');
    moreBtn.type = 'button';
    const tip = QI18N.t('aic.table_actions');
    moreBtn.dataset.aiTip = 'aic.table_actions';
    moreBtn.dataset.tip = tip;
    moreBtn.setAttribute('aria-label', tip);
    moreBtn.setAttribute('aria-haspopup', 'menu');
    moreBtn.setAttribute('aria-expanded', 'false');
    moreBtn.innerHTML = (typeof qSvg === 'function') ? qSvg('ic_action_more', 'qi ai-md-tw-more-ico', 'aria-hidden="true"') : '···';
    moreBtn.onmousedown = function(ev){ ev.stopPropagation(); };
    moreBtn.onclick = function(ev){
      ev.stopPropagation();
      aiOpenTableMenu(moreBtn, shell);
    };
    foot.appendChild(moreBtn);
    shell.appendChild(tw);
    shell.appendChild(foot);
    shell.__aiBlockType = 'table';
    shell.__aiTableWrap = tw;
    shell.__aiTableHtml = blk.html || '';
    shell.__aiTableTsv = blk.tsv || '';
    shell.__aiTableMd = blk.md || '';
    return shell;
  }
  const tpl = document.createElement('template');
  tpl.innerHTML = blk.html;
  const node = tpl.content.firstElementChild || aiEl('div', 'ai-md-p', '');
  node.__aiBlockType = 'html';
  node.__aiBlockHtml = blk.html;
  return node;
}
// 选区保护：拖选期间与选区触及活跃尾块时暂缓替换被选中节点，取消选区后自动补刷。
let _aiSelectingInChat = false;
let _aiSelGuardBound = false;
let _aiDeferredRaf = 0;
const _aiDeferredTargets = new Set();
const _aiSelectedInlineCodes = new Set();

function aiSyncSelectedInlineCodes(){
  const chat = document.getElementById('aiChat');
  const next = new Set();
  const sel = (typeof document.getSelection === 'function') ? document.getSelection() : null;
  if(chat && sel && !sel.isCollapsed && sel.rangeCount && typeof chat.querySelectorAll === 'function'){
    for(let i = 0; i < sel.rangeCount; i++){
      let rng = null;
      try{ rng = sel.getRangeAt(i); }catch(_e){ continue; }
      if(!rng) continue;
      try{
        const ancRaw = rng.commonAncestorContainer;
        const anc = ancRaw && (ancRaw.nodeType === 1 ? ancRaw : ancRaw.parentElement);
        if(anc && anc.closest){
          const single = anc.closest('.ai-md-code');
          if(single && chat.contains(single) && !single.closest('.ai-md-table')){
            next.add(single);
            continue;
          }
        }
        const scope = (anc && chat.contains(anc)) ? anc : chat;
        if(typeof scope.querySelectorAll !== 'function') continue;
        const codes = scope.querySelectorAll('.ai-md-code');
        for(let j = 0; j < codes.length; j++){
          const el = codes[j];
          if(el.closest && el.closest('.ai-md-table')) continue;
          if(typeof rng.intersectsNode === 'function' && rng.intersectsNode(el)) next.add(el);
        }
      }catch(_e){}
    }
  }
  _aiSelectedInlineCodes.forEach(function(el){
    if(!next.has(el)){
      if(el && el.classList) el.classList.remove('is-sel');
      _aiSelectedInlineCodes.delete(el);
    }
  });
  next.forEach(function(el){
    if(!_aiSelectedInlineCodes.has(el)){
      if(el && el.classList) el.classList.add('is-sel');
      _aiSelectedInlineCodes.add(el);
    }
  });
}

function aiGetActiveSelectionIn(root){
  if(!root || typeof document.getSelection !== 'function') return null;
  const sel = document.getSelection();
  if(!sel || sel.isCollapsed || !sel.rangeCount) return null;
  if(root.contains(sel.anchorNode) || root.contains(sel.focusNode)) return sel;
  try{
    const rng = sel.getRangeAt(0);
    if(rng && typeof rng.intersectsNode === 'function' && rng.intersectsNode(root)) return sel;
  }catch(_e){}
  return null;
}
function aiSelectionTouchesNode(sel, node){
  if(!sel || !node) return false;
  if(node.contains(sel.anchorNode) || node.contains(sel.focusNode)) return true;
  try{
    for(let i = 0; i < sel.rangeCount; i++){
      const r = sel.getRangeAt(i);
      if(r && typeof r.intersectsNode === 'function' && r.intersectsNode(node)) return true;
    }
  }catch(_e){}
  return false;
}
function aiFlushDeferredMarkdown(){
  _aiDeferredRaf = 0;
  if(_aiSelectingInChat || !_aiDeferredTargets.size) return;
  const list = Array.from(_aiDeferredTargets);
  list.forEach(function(target){
    if(!target || !target.parentNode){
      _aiDeferredTargets.delete(target);
      return;
    }
    const pending = target.__aiPendingText;
    if(typeof pending !== 'string'){
      _aiDeferredTargets.delete(target);
      return;
    }
    if(!aiSyncMarkdownBlocks(target, pending)){
      // 仍被选区占用，继续保留在集合中等下一次 selectionchange 触发
      return;
    }
    _aiDeferredTargets.delete(target);
    target.__aiPendingText = null;
  });
}
function aiScheduleDeferredFlush(){
  if(_aiDeferredRaf || !_aiDeferredTargets.size) return;
  if(typeof requestAnimationFrame === 'function'){
    _aiDeferredRaf = requestAnimationFrame(aiFlushDeferredMarkdown);
  }else{
    _aiDeferredRaf = setTimeout(aiFlushDeferredMarkdown, 16);
  }
}
function aiBindSelectionGuard(){
  if(_aiSelGuardBound) return;
  const chat = document.getElementById('aiChat');
  if(!chat) return;
  _aiSelGuardBound = true;
  const onDown = function(ev){
    if(ev && ev.button != null && ev.button !== 0) return;
    const t = ev && ev.target;
    if(t && t.closest && t.closest('button, a, input, textarea, select')) return;
    _aiSelectingInChat = true;
  };
  const onUp = function(){
    if(!_aiSelectingInChat) return;
    _aiSelectingInChat = false;
    aiScheduleDeferredFlush();
  };
  const onSelChange = function(){
    aiScheduleDeferredFlush();
    aiSyncSelectedInlineCodes();
  };
  chat.addEventListener('pointerdown', onDown);
  chat.addEventListener('mousedown', onDown);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('mouseup', onUp);
  window.addEventListener('blur', onUp);
  document.addEventListener('selectionchange', onSelChange);
}
// 按块增量同步 Markdown DOM；返回值表示是否已全部落盘（false 表示有节点因选区保护暂缓更新）。
function aiSyncMarkdownBlocks(target, text){
  if(!target) return true;
  aiBindSelectionGuard();
  const str = String(text == null ? '' : text);
  if(_aiSelectingInChat){
    target.__aiPendingText = str;
    _aiDeferredTargets.add(target);
    return false;
  }
  const blocks = aiMdParseBlocks(str);
  const sel = aiGetActiveSelectionIn(target);
  let deferred = false;

  for(let i = 0; i < blocks.length; i++){
    const blk = blocks[i];
    const existing = target.children[i] || null;
    if(!existing){
      target.appendChild(aiBuildBlockNode(blk));
      continue;
    }
    if(blk.type === 'code' && existing.__aiBlockType === 'code'){
      const sameLang = (existing.__aiLangEl ? existing.__aiLangEl.textContent : '') === (blk.lang || '');
      const sameCode = existing.__aiCodeHtml === blk.html && existing.__aiCodeText === blk.code;
      if(sameLang && sameCode) continue;
      if(sel && aiSelectionTouchesNode(sel, existing)){
        deferred = true;
        continue;
      }
      if(existing.__aiLangEl && !sameLang) existing.__aiLangEl.textContent = blk.lang || '';
      if(existing.__aiCodeEl && existing.__aiCodeHtml !== blk.html) existing.__aiCodeEl.innerHTML = blk.html;
      existing.__aiCodeText = blk.code || '';
      existing.__aiCodeHtml = blk.html || '';
      aiSyncCodeFoldUI(existing);
      continue;
    }
    if(blk.type === 'table' && existing.__aiBlockType === 'table'){
      if(existing.__aiTableHtml === blk.html && existing.__aiTableTsv === blk.tsv && existing.__aiTableMd === blk.md){
        continue;
      }
      if(sel && aiSelectionTouchesNode(sel, existing)){
        deferred = true;
        continue;
      }
      if(existing.__aiTableWrap) existing.__aiTableWrap.innerHTML = blk.html;
      existing.__aiTableHtml = blk.html || '';
      existing.__aiTableTsv = blk.tsv || '';
      existing.__aiTableMd = blk.md || '';
      continue;
    }
    if(blk.type === 'html' && existing.__aiBlockType === 'html' && existing.__aiBlockHtml === blk.html){
      continue;
    }
    if(sel && aiSelectionTouchesNode(sel, existing)){
      deferred = true;
      continue;
    }
    target.replaceChild(aiBuildBlockNode(blk), existing);
  }
  while(target.children.length > blocks.length){
    const extra = target.lastElementChild;
    if(sel && aiSelectionTouchesNode(sel, extra)){
      deferred = true;
      break;
    }
    target.removeChild(extra);
  }
  if(deferred){
    target.__aiPendingText = str;
    _aiDeferredTargets.add(target);
    return false;
  }
  target.__aiPendingText = null;
  _aiDeferredTargets.delete(target);
  return true;
}

const AI_FLOWS_KEY = 'qing.ai.flowIds';

const aiS = {
  conversationId: 'conv-' + Date.now(),
  projectId: '',
  profileId: '',
  model: '',            // 当前模型（接入点 × 模型里的 model 部分）
  permission: 'approve',
  flowIds: [],
  flows: {},            // 「批次 + id」→ 完整 Flow（本窗口内存缓存；文件/历史/实时都往里放）
  images: [], imageSupport: null, cfgProfiles: [],
  // ：模型条目 = 接入点 × 模型；meta 按接入点缓存上游清单。
  entries: [], modelsMeta: {}, templates: [],
  sending: false,
  abort: null,
  sendMode: 'queue',
  queue: [],
  overrideMode: '',
  stopReason: '',
  pendingInterrupt: null,
  // 本轮之后新增：选中集是否变化过 ⇒ 下一轮发送前重建上下文；
  // lastHandoffSig 用于 storage 事件去重；ctxDirty 由 chips 手动编辑置位。
  ctxDirty: false,
  lastHandoffSig: ''
};

function aiEl(tag, cls, txt){
  const e = document.createElement(tag);
  if(cls) e.className = cls;
  if(txt != null) e.textContent = txt;
  return e;
}
function aiWhenReady(){
  if(document.readyState === 'loading'){
    return new Promise(function(res){ document.addEventListener('DOMContentLoaded', res, {once:true}); });
  }
  return Promise.resolve();
}
// 「贴底跟随」状态：_aiFollow = 用户是否处于跟随态。
// 只有两处会把它置 true：① 用户滚回底部（scroll 监听）② 用户主动发送（见 aiSendMessage 里的 aiScroll(true)）。
// 不在跟随态时 `aiScroll` **一律不碰 scrollTop** ⇒ 看历史时流式刷新不会把视口拉走（对齐主列表的做法）。
let _aiFollow = true;
let _aiScrollBound = false;
// 判「贴底」的容差：8px（主列表用 1px、WS 面板用 4px；32px 太松 —— 用户只往上滚≈1.5 行就会被判成
// 「在底部」而拽回，正是本次要修的观感）
function aiAtBottom(c, slack){ return (c.scrollTop + c.clientHeight) >= (c.scrollHeight - (slack == null ? 8 : slack)); }
function aiActiveHost(host){
  if(host) return host;
  if(typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.activeRuntime){
    const rt = AISIDEBAR.activeRuntime();
    if(rt && rt.stage) return rt.stage;
  }
  return document.getElementById('aiChat');
}
function aiIsConvActive(convId){
  if(!convId) return true;
  if(typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.isActive){
    return AISIDEBAR.isActive(convId);
  }
  return convId === aiS.conversationId;
}
function aiScroll(force, convId){
  if(convId && !aiIsConvActive(convId)) return;
  const c = document.getElementById('aiChat'); if(!c) return;
  if(!_aiScrollBound){                     // 懒挂监听（#aiChat 由页面 HTML 提供，随第一次调用绑定最稳）
    _aiScrollBound = true;
    c.addEventListener('scroll', function(){ _aiFollow = aiAtBottom(c); }, { passive: true });
  }
  if(force === true) _aiFollow = true;
  if(_aiSelectingInChat && force !== true) return;
  if(_aiFollow) c.scrollTop = c.scrollHeight;   // 跟随态才贴底；否则一动不动
}
function aiSetStatus(t, convId){
  if(convId && typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.ensureRuntime){
    AISIDEBAR.ensureRuntime(convId).statusText = t || '';
  }
  if(convId && !aiIsConvActive(convId)) return;
  const e = document.getElementById('aiStatus'); if(e) e.textContent = t;
}
function aiEffectiveSendMode(){
  const m = aiS.overrideMode || aiS.sendMode || 'queue';
  return m === 'interrupt' ? 'interrupt' : 'queue';
}
function aiFocusInput(){
  const inp = document.getElementById('aiInput');
  if(!inp || inp.disabled) return false;
  // 若用户正在其他输入控件中输入，或存在打开的浮层/弹窗，避免抢走焦点。
  const ae = document.activeElement;
  if(ae && ae !== inp && ae !== document.body && ae !== document.documentElement){
    const tag = ae.tagName;
    if(tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || ae.isContentEditable){
      return false;
    }
  }
  const popIds = ['aiModelPop', 'aiCtxList', 'aiPlusMenu', 'aiTriggerPop'];
  for(let i = 0; i < popIds.length; i++){
    const el = document.getElementById(popIds[i]);
    if(el && !el.hidden && el.offsetParent !== null) return false;
  }
  // 窄屏下侧栏以抽屉形式覆盖主对话区，打开时避让；宽屏常驻侧栏不阻断聚焦。
  const pg = document.getElementById('aiPage');
  if(pg && pg.classList.contains('histopen') && window.innerWidth <= 900) return false;
  const dialogs = document.querySelectorAll('.dlg.show, .modal.show, .ov.show, dialog[open], [role="dialog"]:not([hidden])');
  for(let i = 0; i < dialogs.length; i++){
    const d = dialogs[i];
    if(d && d.offsetParent !== null) return false;
  }
  try{ inp.focus(); return true; }catch(e){ return false; }
}
window.aiFocusInput = aiFocusInput;
function aiHasDraftContent(){
  const inp = document.getElementById('aiInput');
  const txt = inp ? inp.value.trim() : '';
  return !!txt || !!((aiS.images || []).length);
}
function aiSyncSendControls(){
  const wrap = document.getElementById('aiSendModeWrap');
  const modeBtn = document.getElementById('aiSendModeBtn');
  const sendBtn = document.getElementById('aiSendBtn');
  const stopBtn = document.getElementById('aiStopBtn');
  const busy = !!aiS.sending;
  const hasDraft = aiHasDraftContent();
  const mode = aiEffectiveSendMode();
  if(modeBtn){
    modeBtn.textContent = QI18N.t((mode === 'interrupt') ? 'aih.mode_interrupt' : 'aih.mode_queue');
    modeBtn.classList.toggle('is-interrupt', mode === 'interrupt');
  }
  if(stopBtn) stopBtn.disabled = !busy;
  if(busy){
    if(wrap) wrap.hidden = !hasDraft;
    if(sendBtn){
      sendBtn.hidden = !hasDraft;
      sendBtn.disabled = !hasDraft;
      if(hasDraft) sendBtn.textContent = QI18N.t((mode === 'interrupt') ? 'aih.send_interrupt' : 'aih.send_queue');
    }
  }else{
    if(wrap) wrap.hidden = true;
    if(sendBtn){
      sendBtn.hidden = false;
      sendBtn.disabled = !hasDraft;
      sendBtn.textContent = QI18N.t('re2.send_btn');
    }
  }
}
function aiSyncSendModeUI(){
  aiSyncSendControls();
}
function aiRenderQueue(){
  const bar = document.getElementById('aiQueueBar');
  const title = document.getElementById('aiQueueTitle');
  const list = document.getElementById('aiQueueList');
  if(!bar || !list) return;
  const q = aiS.queue || [];
  if(!q.length){
    bar.hidden = true;
    list.innerHTML = '';
    if(title) title.textContent = QI18N.t('aih.queue_title', { n: 0 });
    return;
  }
  bar.hidden = false;
  if(title) title.textContent = QI18N.t('aih.queue_title', { n: q.length });
  list.innerHTML = '';
  q.forEach(function(it, idx){
    const row = aiEl('div', 'ai-queue-item');
    row.dataset.qid = it.id || '';
    row.appendChild(aiEl('span', 'ai-queue-idx', (idx + 1) + '.'));
    const brief = String(it.message || '').replace(/\s+/g, ' ').trim() || QI18N.t('aih.img_msg_paren');
    row.appendChild(aiEl('span', 'ai-queue-txt', brief));
    if(it.images && it.images.length){
      row.appendChild(aiEl('span', 'ai-queue-imgbadge', QI18N.t('aih.img_badge_n', { n: it.images.length })));
    }
    const sendNow = aiEl('button', 'btn sm ai-queue-act', QI18N.t('aih.send_now'));
    sendNow.type = 'button';
    sendNow.onclick = function(){
      const i = (aiS.queue || []).indexOf(it);
      if(i >= 0) aiS.queue.splice(i, 1);
      aiRenderQueue();
      if(aiS.sending) aiInterruptWith(it);
      else aiDispatchItem(it);
    };
    const delBtn = aiEl('button', 'btn sm danger ai-queue-act', QI18N.t('common.delete'));
    delBtn.type = 'button';
    delBtn.onclick = function(){
      const i = (aiS.queue || []).indexOf(it);
      if(i >= 0) aiS.queue.splice(i, 1);
      aiRenderQueue();
      if(!aiS.sending && !aiS.queue.length) aiSetStatus(QI18N.t('aic.ready'));
    };
    row.appendChild(sendNow);
    row.appendChild(delBtn);
    list.appendChild(row);
  });
}
function aiInterruptWith(item){
  if(!item) return;
  const cid = item.conversationId || aiS.conversationId;
  const rt = (typeof window !== 'undefined' && window.AISIDEBAR) ? AISIDEBAR.ensureRuntime(cid) : null;
  if(rt){
    rt.stopReason = 'interrupt';
    rt.pendingInterrupt = item;
  }
  if(aiIsConvActive(cid)){
    aiS.stopReason = 'interrupt';
    aiS.pendingInterrupt = item;
  }
  aiAddMsg('system', QI18N.t('aih.interrupted_msg'), rt ? rt.stage : null, cid);
  aiStopCurrent('interrupt', cid);
}
function aiSetBusy(b){
  const comp = document.getElementById('aiComposer');
  if(comp) comp.classList.toggle('generating', !!b);
  // 生成中禁切模型：本轮用的是发送那一刻的快照，中途换会让按钮与回复来源不一致。
  const mb = document.getElementById('aiModelBtn');
  if(mb) mb.disabled = !!b;
  if(b) aiModelPopOpen(false);
  aiSyncSendControls();
}
function aiAddMsg(role, text, host, convId){
  const chat = aiActiveHost(host); if(!chat) return null;
  const el = aiEl('div', 'ai-msg ' + role, text || '');
  chat.appendChild(el);
  if(aiIsConvActive(convId)){ aiScroll(false, convId); aiMaybeEmpty(); }
  return el;
}
function aiImageDataUrl(img){
  if(!img) return '';
  if(img.dataUrl) return String(img.dataUrl);
  if(img.dataBase64) return 'data:' + (img.mime || 'image/png') + ';base64,' + img.dataBase64;
  return '';
}
function aiAddUserMsg(item, host, convId){
  const chat = aiActiveHost(host); if(!chat || !item) return null;
  const el = aiEl('div', 'ai-msg user');
  const imgs = (Array.isArray(item.imagePreviews) && item.imagePreviews.length)
    ? item.imagePreviews
    : (Array.isArray(item.images) ? item.images : []);
  const text = String(item.displayMessage || item.message || '');
  const metaTags = [];
  if(item.planMode) metaTags.push('/plan');
  (Array.isArray(item.skillIds) ? item.skillIds : []).forEach(function(id){ metaTags.push('/' + id); });
  (Array.isArray(item.mentionFiles) ? item.mentionFiles : []).forEach(function(f){ metaTags.push('@' + f); });
  (Array.isArray(item.mentionTools) ? item.mentionTools : []).forEach(function(tl){ metaTags.push('@' + tl); });
  if(metaTags.length){
    const bar = aiEl('div', 'ai-user-tags');
    metaTags.forEach(function(tag){ bar.appendChild(aiEl('span', 'ai-user-tag', tag)); });
    el.appendChild(bar);
  }
  if(imgs.length){
    const iw = aiEl('div', 'ai-user-imgs');
    imgs.forEach(function(x){
      const url = aiImageDataUrl(x);
      if(!url) return;
      const im = document.createElement('img');
      im.src = url;
      im.className = 'ai-user-thumb';
      im.alt = (x && x.name) || '';
      im.onclick = function(e){ if(e) e.stopPropagation(); aiImageLightbox(url); };
      iw.appendChild(im);
    });
    if(iw.childNodes.length) el.appendChild(iw);
    if(text.trim()){
      el.appendChild(aiEl('div', 'ai-user-txt', text));
    }
  }else{
    el.appendChild(aiEl('div', 'ai-user-txt', text));
  }
  if(text){
    el.appendChild(aiMakeCopyBtn('ai-user-copy', 'aic.copy_msg', function(){ return text; }));
  }
  chat.appendChild(el);
  if(aiIsConvActive(convId)){ aiScroll(false, convId); aiMaybeEmpty(); }
  return el;
}
async function aiRetryDraft(item){
  if(!item) return;
  const inp = document.getElementById('aiInput');
  if(!inp) return;
  if(aiHasDraftContent()){
    const ok = await openConfirm({
      text: QI18N.t('aih.overwrite_draft_cfm'),
      okText: QI18N.t('aih.overwrite_btn')
    });
    if(!ok) return;
  }
  inp.value = item.message || '';
  const imgs = (Array.isArray(item.imagePreviews) && item.imagePreviews.length)
    ? item.imagePreviews
    : (Array.isArray(item.images) ? item.images : []);
  aiS.images = imgs.map(function(x){
    const url = aiImageDataUrl(x);
    return {
      mime: (x && x.mime) || 'image/png',
      dataBase64: (x && x.dataBase64) || '',
      dataUrl: url,
      name: (x && x.name) || ''
    };
  }).filter(function(x){ return !!x.dataBase64; });
  aiImageRender();
  aiAutoGrow();
  aiSyncSendControls();
  try{
    inp.focus();
    inp.setSelectionRange(inp.value.length, inp.value.length);
  }catch(e){}
}
function aiAddErrorMsg(text, retryItem, host, convId){
  const chat = aiActiveHost(host); if(!chat) return null;
  const el = aiEl('div', 'ai-msg err');
  el.appendChild(aiEl('div', 'ai-err-txt', text || QI18N.t('aih.error_generic')));
  if(retryItem){
    const acts = aiEl('div', 'ai-err-acts');
    const btn = aiEl('button', 'btn sm ai-err-retry', QI18N.t('aih.edit_retry'));
    btn.type = 'button';
    btn.onclick = function(){ aiRetryDraft(retryItem); };
    acts.appendChild(btn);
    el.appendChild(acts);
  }
  chat.appendChild(el);
  if(aiIsConvActive(convId)){ aiScroll(false, convId); aiMaybeEmpty(); }
  return el;
}
/* 见 SPEC/ref §1 */
function aiTurnAppend(host, child){
  if(!host || !child) return;
  const acts = host.classList && host.classList.contains('ai-turn') ? host.querySelector(':scope > .ai-turn-acts') : null;
  if(acts) host.insertBefore(child, acts);
  else host.appendChild(child);
}
function aiTurnEnsureActions(live){
  const turn = live && live.turn;
  if(!turn || !turn.parentNode) return null;
  if(live.turnActs && live.turnActs.parentNode === turn) return live.turnActs;
  const acts = aiEl('div', 'ai-turn-acts');
  const btn = aiMakeCopyBtn('ai-copy-act', 'aic.copy_msg', function(){
    return (live.turnTexts || []).map(function(rec){ return rec && rec.text; }).filter(Boolean).join('\n\n');
  });
  acts.appendChild(btn);
  turn.appendChild(acts);
  live.turnActs = acts;
  return acts;
}
function aiTurnEnsure(live){
  const chat = aiActiveHost(live && live.host); if(!chat) return null;
  if(live.turn && live.turn.parentNode) return live.turn;
  const turn = aiEl('div', 'ai-turn');
  if(!Array.isArray(live.turnTexts)) live.turnTexts = [];
  // 轮次容器本身不额外加气泡样式；段各自带 ai-seg
  chat.appendChild(turn);
  live.turn = turn;
  if(aiIsConvActive(live && live.convId)) aiMaybeEmpty();
  return turn;
}
// 正文段：同一段里**增量追加**，段满（再出现新的思考/工具）时才另起一段
function aiTurnText(live){
  const turn = aiTurnEnsure(live);
  if(!turn) return live.bubble;
  if(live.segText && live.segText.parentNode === turn) return live.segText;
  // 段切换前先把在途渲染冲到旧段，避免同一 macrotask 内切段丢失上一帧文字。
  if(live.mdRaf || live.mdDirty) aiFlushMarkdown(live);
  const seg = aiEl('div', 'ai-msg assistant ai-seg');
  seg.textContent = '';
  aiTurnAppend(turn, seg);
  live.segText = seg;
  live.bubble = seg;          // 兼容旧引用（aiReasoningBody 等）
  // 新段必须从空 md 源开始：mdText 仅对应本段，而非整轮累计。
  live.mdText = '';
  live.mdDirty = false;
  live.mdTarget = seg;        // 落盘目标锁在本段（切段后残留的 rAF 不许写到别的段）
  const rec = { el: seg, text: '' };
  live.turnTexts.push(rec);
  live.curSegRec = rec;
  aiTurnEnsureActions(live);
  return seg;
}
// 思考段：每次「从文本切到思考」都另起一个 ai-rsn（多段思考 = 多段展示）
function aiTurnReasoning(live){
  const turn = aiTurnEnsure(live);
  if(!turn) return null;
  const st = aiReasoningCreateIn(turn);
  // 记下本轮所有思考段：收尾时要逐个结束（见 aiReasoningFinalize）
  if(st){ if(!Array.isArray(live.rsnAll)) live.rsnAll = []; live.rsnAll.push(st); }
  return st;
}
// 载荷解析的**纯函数**（不碰 localStorage ⇒ 可在断言里直接喂数据测兼容性）。
// 两种形态都要认：**旧**的裸数组（历史遗留）、**新**的 {at, flows}。
// 不认旧形态的后果：升级后用户第一次进 AI 窗口会拿不到之前选的会话。
function aiHandoffFlows(raw){
  if(Array.isArray(raw)) return raw;
  if(raw && Array.isArray(raw.flows)) return raw.flows;
  return [];
}
function aiHandoffAt(raw){
  return (raw && !Array.isArray(raw)) ? (Number(raw.at) || 0) : 0;
}
function aiReadHandoff(){
  try{
    const raw = JSON.parse(localStorage.getItem(AI_FLOWS_KEY) || 'null');
    return { at: aiHandoffAt(raw), flows: aiHandoffFlows(raw) };
  }catch(e){ return { at: 0, flows: [] }; }
}
function aiReadFlows(){
  return aiReadHandoff().flows;
}
function aiSaveFlows(){
  // 只回写选中清单（保持旧形态的「本窗口编辑」语义），不把正文再塞回 localStorage。
  try{ localStorage.setItem(AI_FLOWS_KEY + '.sel', JSON.stringify(aiS.flowIds)); }catch(e){}
}

function aiFlowCacheKey(f){ const id = (f && f.id) || ''; const b = (f && f.batch) || ''; return b ? (b + '\u0000' + id) : id; }
// 把交接载荷套用到本窗口：chips 同步为最新选择，正文进 aiS.flows 缓存。
// 返回 true = 选中集真的变了（调用方据此置 ctxDirty，让下一轮重建上下文）。
function aiApplyHandoff(h){
  const flows = (h && Array.isArray(h.flows)) ? h.flows : [];
  const before = aiS.flowIds.map(aiFlowCacheKey).join(',');
  const after = flows.map(aiFlowCacheKey).join(',');
  const changed = (before !== after);
  aiS.flowIds = flows.slice();
  // 正文缓存按「批次 + id」认人：不同批次可能有同 id，单用 id 会串缓存。
  // 交接只带引用，真正正文由 aiCollectFlows 按 batch 回源取。
  const keep = {};
  flows.forEach(function(f){
    if(!f || !f.id) return;
    const key = aiFlowCacheKey(f);
    if(f.reqBody || f.respBody || (f.reqHeaders && f.reqHeaders.length)){
      aiS.flows[key] = f;
    }
    keep[key] = true;
  });
  Object.keys(aiS.flows).forEach(function(key){ if(!keep[key]) delete aiS.flows[key]; });
  aiRenderChips();
  return changed;
}
function aiRenderChips(){
  const box = document.getElementById('aiChips');
  const n = aiS.flowIds.length;
  const cnt = document.getElementById('aiCtxCount');
  if(cnt) cnt.textContent = n ? QI18N.t('aic.selected_n_flows', { n }) : QI18N.t('aih.no_flows_sel');
  const btn = document.getElementById('aiCtxBtn');
  if(btn) btn.classList.toggle('none', !n);
  if(box){
    box.innerHTML = '';
    aiS.flowIds.forEach(function(f){
      const stale = (f && f.live === false);
      const chip = aiEl('span', 'ai-chip' + (stale ? ' stale' : ''));
      chip.appendChild(aiEl('span', 'm', String((f && f.method) || '').toUpperCase()));
      const sc = Number((f && f.statusCode) || 0);
      if(sc) chip.appendChild(aiEl('span', 'st', String(sc)));
      const u = aiEl('span', 'u', String((f && (f.url || f.id)) || ''));
      // 内容值不挂原生 title；.ai-chip .u 自带 ellipsis，真截断时由共享层 #rcTip 给全文。
      chip.appendChild(u);
      if(f && f.batch){
        chip.appendChild(aiEl('span', 'ai-chip-hist', QI18N.t('aic.pick_flows_hist_badge')));
      }
      if(stale){
        const tag = aiEl('span', 'ai-chip-snap', QI18N.t('aic.flow_snapshot_badge'));
        tag.dataset.tip = QI18N.t('aic.flow_snapshot_tip');
        chip.appendChild(tag);
      }
      const x = aiEl('button', 'x', '×'); x.type = 'button'; x.dataset.tip = QI18N.t('ssl.btn_remove');
      x.onclick = function(){
        const key = aiFlowCacheKey(f);
        const k = aiS.flowIds.findIndex(function(y){ return aiFlowCacheKey(y) === key; });
        if(k >= 0) aiS.flowIds.splice(k, 1);
        if(f) delete aiS.flows[aiFlowCacheKey(f)];
        aiSaveFlows();
        aiRenderChips();
        aiS.ctxDirty = true;
        if(typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.persistFlowSnaps){
          AISIDEBAR.persistFlowSnaps();
        }
      };
      chip.appendChild(x);
      box.appendChild(chip);
    });
  }
  const cclr = document.getElementById('aiCtxClear');
  if(cclr) cclr.disabled = !n;
  aiMaybeEmpty();
}
// 模型条目 = 接入点 × 模型。恢复顺序：上次使用 → 设置里的 activeProfile → 第一个。
// opts.keep = 刷新清单时保持当前选择（添加/删除模型后不跳走）。
function aiFillModels(cfg, opts){
  opts = opts || {};
  const list = ((cfg && cfg.profiles) || []);
  const entries = [];
  list.forEach(function(p){
    const ms = (p.models && p.models.length) ? p.models : (p.model ? [p.model] : []);
    ms.forEach(function(m){
      entries.push({key: aiModelKey(p.id, m), profileId: p.id, profileName: p.name || p.id,
                    baseUrl: p.baseUrl || '', model: m, hasKey: !!p.hasKey});
    });
  });
  aiS.entries = entries;
  let pick = null;
  if(opts.keep){
    pick = entries.filter(function(e){ return e.profileId === aiS.profileId && e.model === aiS.model; })[0] || null;
  }
  if(!pick){
    const last = aiLSGet(AI_LAST_MODEL_KEY, null);
    if(last && last.profileId){
      pick = entries.filter(function(e){ return e.profileId === last.profileId && e.model === last.model; })[0] || null;
    }
  }
  if(!pick){
    const ap = (cfg && cfg.activeProfile) || '';
    pick = entries.filter(function(e){ return e.profileId === ap; })[0] || entries[0] || null;
  }
  if(pick) aiApplyEntry(pick);
  else { aiS.profileId = ''; aiS.model = ''; aiSyncModelBtn(); }
  aiFillAddProfileSel(cfg);
  aiFillEfforts();
}
// 思考档位：选项来自上游元数据；按「接入点|模型」分别记住，没记过 = 跟随上游。
// 不支持思考 / 没有档位元数据 ⇒ 整块隐藏（不占位）。
async function aiFillEfforts(){
  const sel = document.getElementById('aiEffort');
  const lbl = document.getElementById('aiEffortLbl');
  const grp = document.getElementById('aiEffortGrp');
  const show = function(on){
    if(grp) grp.hidden = !on;
    if(lbl) lbl.hidden = !on;
    if(!sel) return;
    sel.hidden = !on;
    sel.disabled = !on;
    // qsel 是自绘壳：触发器是 select 的下一个兄弟节点，必须一起隐藏
    const b = sel.nextElementSibling;
    if(b && b.classList && b.classList.contains('qsel-btn')) b.hidden = !on;
  };
  if(!sel) return;
  const pid = aiS.profileId || '', model = aiS.model || '';
  if(!pid || !model){ show(false); return; }
  await aiModelFetchUpstream(pid, false);
  // 拉取期间用户可能又切了模型 ⇒ 旧响应直接丢弃（否则 A 的档位会画到 B 上）。
  if(aiS.profileId !== pid || aiS.model !== model) return;
  const meta = (aiS.modelsMeta[pid] || []).filter(function(m){ return m && m.id === model; })[0] || null;
  if(meta && meta.supportsReasoning === false){ show(false); return; }
  const opts = (meta && meta.reasoningSupportedEfforts) || [];
  if(!opts.length){ show(false); return; }
  sel.innerHTML = '';
  const def = (meta && meta.reasoningDefaultEffort) || '';
  const none = document.createElement('option'); none.value = '';
  none.textContent = def ? QI18N.t('ais.follow_upstream_def', { eff: def }) : QI18N.t('ais.follow_upstream');
  sel.appendChild(none);
  opts.forEach(function(v){ const o = document.createElement('option'); o.value = v; o.textContent = v; sel.appendChild(o); });
  const saved = aiEffortGet(pid, model);
  if(saved && opts.indexOf(saved) < 0){ const o = document.createElement('option'); o.value = saved; o.textContent = saved; sel.appendChild(o); }
  sel.value = saved || '';
  show(true);
}
function aiFillPerms(cfg){
  const sel = document.getElementById('aiPerm'); if(!sel) return;
  const dp = (cfg && cfg.defaultPermission) || 'approve';
  sel.value = dp;
  if(!sel.value) sel.value = 'approve';
  aiS.permission = sel.value;
}
// 模板：主界面不常驻（收进「+」菜单），空态露前 3 个。
function aiFillTemplates(tpls){
  aiS.templates = (tpls || []).slice();
  const menu = document.getElementById('aiPlusTpls'), sep = document.getElementById('aiPlusSep');
  if(menu){
    menu.innerHTML = '';
    const has = !!aiS.templates.length;
    menu.hidden = !has;
    if(sep) sep.hidden = !has;
    aiS.templates.forEach(function(t){
      const b = aiEl('button', 'ai-plusitem');
      b.type = 'button';
      b.appendChild(aiEl('span', 'tx', t.label || t.id));
      b.onclick = function(){ aiTemplateApply(t); };
      menu.appendChild(b);
    });
  }
  aiMaybeEmpty();
}
function aiSetUsage(u, convId){
  if(convId && typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.ensureRuntime){
    AISIDEBAR.ensureRuntime(convId).lastUsage = u || null;
  }
  if(convId && !aiIsConvActive(convId)) return;
  aiS.lastUsage = u || null;
  const el = document.getElementById('aiUsage'); if(!el || !u) return;
  const p = u.prompt_tokens || 0, c = u.completion_tokens || 0;
  const total = u.total_tokens || (p + c);
  el.textContent = QI18N.t('aih.tokens_summary', { t: total, p, c });
}
function aiRefreshLocale(){
  if(!document.getElementById('aiChat')) return;
  if(document.body && document.body.classList.contains('aiwin')){
    document.title = QI18N.t('aih.win_title');
  }
  if(typeof aiSyncModelBtn === 'function') aiSyncModelBtn();
  if(typeof aiMaybeEmpty === 'function') aiMaybeEmpty();
  if(typeof aiSyncSendControls === 'function') aiSyncSendControls();
  if(typeof aiRenderQueue === 'function') aiRenderQueue();
  if(typeof aiRenderChips === 'function') aiRenderChips();
  if(aiS.lastUsage) aiSetUsage(aiS.lastUsage);
  if(typeof aiFillEfforts === 'function') aiFillEfforts();
  if(typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.refreshLocale){
    AISIDEBAR.refreshLocale();
  }else if(typeof aiHistS !== 'undefined' && aiHistS && aiHistS.open && typeof aiHistRender === 'function'){
    aiHistRender();
  }
  const pop = document.getElementById('aiModelPop');
  if(pop && !pop.hidden && typeof aiModelPopRender === 'function') aiModelPopRender();
  if(typeof aiSyncRefreshAllBtn === 'function') aiSyncRefreshAllBtn();
  const chat = document.getElementById('aiChat');
  if(chat){
    chat.querySelectorAll('[data-ai-copy-tip]').forEach(function(btn){
      const key = btn.dataset.aiCopyTip;
      if(!key) return;
      const tip = QI18N.t(key);
      btn.dataset.tip = tip;
      btn.setAttribute('aria-label', tip);
    });
    chat.querySelectorAll('[data-ai-tip]').forEach(function(btn){
      const key = btn.dataset.aiTip;
      if(!key) return;
      const tip = QI18N.t(key);
      btn.dataset.tip = tip;
      btn.setAttribute('aria-label', tip);
    });
    chat.querySelectorAll('.ai-md-codewrap').forEach(function(wrap){
      aiSyncCodeFoldUI(wrap);
    });
  }
}
window.aiRefreshLocale = aiRefreshLocale;
function aiApprovalCard(ev, container, convId){
  const targetConvId = convId || aiS.conversationId;
  const card = aiEl('div', 'ai-appr ai-seg');
  if(ev && ev.requestId) card.dataset.requestId = ev.requestId;
  const apHd = aiEl('div', 't'); apHd.appendChild(aiIconSpan('ai-appr-ico', aiToolIcon(ev.tool))); apHd.appendChild(aiEl('span', '', QI18N.t('aih.need_approval', { tool: ev.tool || '' }))); card.appendChild(apHd);
  if(ev.scope) card.appendChild(aiEl('div', 's', QI18N.t('aih.scope_lbl', { scope: ev.scope })));
  // preview 是给人看的预览：write_file/edit_file 为紧凑 diff，shell 为「$ 命令」
  if(ev.preview){
    const pv = aiEl('pre', 'ai-appr-prev', '');
    const pvLines = String(ev.preview).split('\n');
    pvLines.forEach(function(ln, i){
      const cls = /^\+/.test(ln) ? 'ai-dv-add' : (/^-/.test(ln) ? 'ai-dv-del' : '');
      const sp = aiEl('span', cls, '');
      sp.textContent = (i < pvLines.length - 1) ? (ln + '\n') : ln;
      pv.appendChild(sp);
    });
    card.appendChild(pv);
  }
  const btns = aiEl('div', 'btns');
  const bAllow = aiEl('button', 'btn sm primary', QI18N.t('aih.allow')); bAllow.type = 'button';
  const bDeny = aiEl('button', 'btn sm danger', QI18N.t('aih.deny')); bDeny.type = 'button';
  const bAlways = aiEl('button', 'btn sm', QI18N.t('aih.always_allow')); bAlways.type = 'button';
  btns.appendChild(bAllow); btns.appendChild(bDeny); btns.appendChild(bAlways);
  card.appendChild(btns);
  const chat = container || aiActiveHost();
  if(chat){ aiTurnAppend(chat, card); if(aiIsConvActive(targetConvId)) aiScroll(true, targetConvId); }
  const clearPendingBadge = function(){
    if(ev && ev.requestId && typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.ensureRuntime){
      const rt = AISIDEBAR.ensureRuntime(targetConvId);
      if(rt && rt.pendingApprovals){
        rt.pendingApprovals.delete(ev.requestId);
        AISIDEBAR.renderSidebar();
      }
    }
  };
  const markDone = function(labelText, isExpired){
    if(card.classList.contains('done')) return false;
    card.classList.add('done');
    if(isExpired) card.classList.add('expired');
    [bAllow, bDeny, bAlways].forEach(function(b){ b.disabled = true; });
    btns.appendChild(aiEl('span', 'ai-appr-note', labelText));
    clearPendingBadge();
    return true;
  };
  card.__expire = function(){
    markDone(QI18N.t('aih.expired_invalid'), true);
  };
  const settle = function(approved, always){
    if(!markDone(QI18N.t(approved ? 'aih.allowed' : 'aih.denied') + (always ? QI18N.t('aih.always_paren') : ''), false)) return;
    fetch(CORE + '/api/ai/approve', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({conversationId: targetConvId, requestId: ev.requestId,
                            approved: !!approved, always: !!always})
    }).catch(function(e){ aiAddMsg('err', QI18N.t('aih.appr_fail', { msg: (e && e.message) || e }), container, targetConvId); });
  };
  bAllow.onclick = function(){ settle(true, false); };
  bDeny.onclick = function(){ settle(false, false); };
  bAlways.onclick = function(){ settle(true, true); };
}
function aiApplyEvent(ev, live){
  const convId = (live && live.convId) || aiS.conversationId;
  switch(ev.type){
    case 'meta':
      if(ev.message){
        if(live) live.convId = ev.message;
        if(aiIsConvActive(ev.message)) aiS.conversationId = ev.message;
      }
      break;
    case 'phase':
      if(ev.phase) aiPendingSetPhase(live, ev.phase);
      break;
    case 'delta':
      if(ev.content){
        aiPendingClear(live);
        if(live.rsn && !live.rsn.done) aiReasoningFinalizeOne(live.rsn);
        live.rsnAfterText = true;
        const seg = aiTurnText(live);
        if(seg){
          live.mdText = (live.mdText || '') + ev.content;
          if(live.curSegRec) live.curSegRec.text = live.mdText;
          live.mdDirty = true;
          aiScheduleMarkdown(live, seg);
        }
        aiScroll(false, convId);
      }
      break;
    case 'tool_start':
      aiPendingClear(live);
      if(live.rsn && !live.rsn.done) aiReasoningFinalizeOne(live.rsn);
      live.lastTool = aiToolCard(ev, aiTurnEnsure(live), convId);
      live.rsnAfterText = true;
      live.segText = null;
      break;
    case 'tool_end': {
      const card = live.lastTool;
      if(card && card.__setResult) card.__setResult(ev);
      live.lastTool = null;
      aiPendingShow(live, 'calling_model');
      break;
    }
    case 'approval':
      aiPendingClear(live);
      if(live.rsn && !live.rsn.done) aiReasoningFinalizeOne(live.rsn);
      if(ev.requestId && typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.ensureRuntime){
        const rt = AISIDEBAR.ensureRuntime(convId);
        if(rt && rt.pendingApprovals){
          rt.pendingApprovals.add(ev.requestId);
          AISIDEBAR.renderSidebar();
        }
      }
      aiApprovalCard(ev, aiTurnEnsure(live), convId);
      break;
    case 'approval_expired': {
      const rid = ev.requestId || '';
      if(rid && typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.ensureRuntime){
        const rt = AISIDEBAR.ensureRuntime(convId);
        if(rt && rt.pendingApprovals){
          rt.pendingApprovals.delete(rid);
          AISIDEBAR.renderSidebar();
        }
      }
      const host = (live && live.turn) || aiActiveHost(live && live.host);
      if(host && rid){
        host.querySelectorAll('.ai-appr').forEach(function(c){
          if(c.dataset && c.dataset.requestId === rid && c.__expire) c.__expire();
        });
      }
      break;
    }
    case 'plan':
      aiPendingClear(live);
      if(live.rsn && !live.rsn.done) aiReasoningFinalizeOne(live.rsn);
      aiPlanCard(ev, live);
      live.segText = null;
      break;
    case 'question':
      aiPendingClear(live);
      if(live.rsn && !live.rsn.done) aiReasoningFinalizeOne(live.rsn);
      live.suspendedForQuestion = true;
      if(ev.question && typeof aiQuestionCard === 'function'){
        aiQuestionCard(ev.question, { convId: convId, live: live, turn: live.turn });
      }
      if(typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.setPendingQuestion){
        AISIDEBAR.setPendingQuestion(convId, ev.question || null);
      }
      live.segText = null;
      break;
    case 'compact':
      if(ev.message) aiAddMsg('system', ev.message, live && live.host, convId);
      break;
    case 'reasoning':
      aiReasoningEvent(ev, live);
      break;
    case 'usage':
      aiSetUsage(ev.usage, convId);
      break;
    case 'done':
      aiPendingClear(live);
      aiReasoningFinalize(live);
      if(ev.message && aiIsConvActive(ev.message)) aiS.conversationId = ev.message;
      aiSetStatus(live.suspendedForQuestion ? QI18N.t('aic.status_question') : QI18N.t('rs.done_btn'), convId);
      break;
    case 'end':
      aiPendingClear(live);
      aiReasoningFinalize(live);
      break;
    case 'error': {
      aiPendingClear(live);
      aiReasoningFinalize(live);
      const errMsg = ev.error || QI18N.t('aih.error_generic');
      if(!live.hadError || live.lastErrText !== errMsg){
        live.hadError = true;
        live.lastErrText = errMsg;
        aiAddErrorMsg(errMsg, live.item, live && live.host, convId);
      }
      break;
    }
    default:
      break;
  }
}
function aiHandleFrame(frame, live){
  let data = '';
  frame.split('\n').forEach(function(ln){
    if(ln.indexOf('data:') === 0) data += ln.slice(5).replace(/^ /, '');
  });
  if(!data) return;
  let ev = null;
  try{ ev = JSON.parse(data); }catch(e){ return; }
  if(ev && ev.type) aiApplyEvent(ev, live);
}
function aiCaptureDraftItem(){
  const inp = document.getElementById('aiInput');
  const permEl = document.getElementById('aiPerm');
  const effEl = document.getElementById('aiEffort');
  const message = inp ? inp.value.trim() : '';
  const flowEntries = (aiS.flowIds || []).slice();
  const flowIds = flowEntries.map(function(f){ return f && f.id; }).filter(Boolean);
  const flowRefs = flowEntries.map(function(f){ return { id:(f && f.id) || '', batch:(f && f.batch) || '' }; });
  const imagePreviews = (aiS.images || []).map(function(x){
    return { mime: x.mime, dataBase64: x.dataBase64, dataUrl: aiImageDataUrl(x), name: x.name };
  });
  const flowSnaps = flowEntries.map(function(f){
    return {
      id: (f && f.id) || '',
      batch: (f && f.batch) || '',
      method: (f && f.method) || '',
      statusCode: Number((f && f.statusCode) || 0),
      url: (f && f.url) || ''
    };
  }).filter(function(x){ return !!x.id; });
  const extras = (typeof window !== 'undefined' && window.AIINPUT && AIINPUT.getDraftExtras)
    ? AIINPUT.getDraftExtras()
    : { skillIds: [], planMode: false, mentionFiles: [], mentionTools: [] };
  return {
    id: 'q-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
    conversationId: aiS.conversationId,
    projectId: aiS.projectId || '',
    message: message,
    images: aiImagesPayload(),
    imagePreviews: imagePreviews,
    flowIds: flowIds,
    flowRefs: flowRefs,
    flowSnaps: flowSnaps,
    flows: [],
    flowEntries: flowEntries,
    skillIds: Array.isArray(extras.skillIds) ? extras.skillIds.slice() : [],
    planMode: !!extras.planMode,
    mentionFiles: Array.isArray(extras.mentionFiles) ? extras.mentionFiles.slice() : [],
    mentionTools: Array.isArray(extras.mentionTools) ? extras.mentionTools.slice() : [],
    model: aiS.model || '',
    profileId: aiS.profileId || '',
    reasoningEffort: effEl ? effEl.value : '',
    permission: permEl ? permEl.value : aiS.permission,
    createdAt: Date.now()
  };
}
async function aiSendMessage(){
  const inp = document.getElementById('aiInput');
  if(!inp) return;
  const message = inp.value.trim();
  if(!message && !(aiS.images || []).length) return;
  const item = aiCaptureDraftItem();
  inp.value = '';
  aiAutoGrow();
  aiImageClear();
  if(typeof window !== 'undefined' && window.AIINPUT && AIINPUT.clearDraftExtras){
    AIINPUT.clearDraftExtras();
  }
  if(aiS.sending){
    const mode = aiEffectiveSendMode();
    aiS.overrideMode = '';
    if(mode === 'interrupt'){
      aiInterruptWith(item);
    }else{
      aiS.queue.push(item);
      aiRenderQueue();
    }
    aiSyncSendControls();
    return;
  }
  aiS.overrideMode = '';
  aiSyncSendControls();
  await aiDispatchItem(item);
}
async function aiDispatchItem(item){
  if(!item) return;
  const convId = item.conversationId || aiS.conversationId;
  const rt = (typeof window !== 'undefined' && window.AISIDEBAR) ? AISIDEBAR.ensureRuntime(convId) : null;
  const host = rt ? rt.stage : document.getElementById('aiChat');
  const profileId = item.profileId || (rt && rt.profileId) || aiS.profileId || '';
  const model = item.model || (rt && rt.model) || aiS.model || '';
  const permission = item.permission || (rt && rt.permission) || aiS.permission;
  const projectId = (rt ? rt.projectId : (item.projectId || aiS.projectId || ''));

  const ctrl = new AbortController();
  if(rt){
    rt.profileId = profileId;
    rt.model = model;
    rt.permission = permission;
    rt.reasoningEffort = item.reasoningEffort || '';
    rt.stopReason = '';
    rt.abort = ctrl;
    rt.sending = true;
    rt.hasMessages = true;
    rt.hydrated = true;
    if(!rt.title && item.message){
      rt.title = String(item.message).replace(/\s+/g, ' ').trim().slice(0, 40);
    }
  }
  if(aiIsConvActive(convId)){
    aiS.profileId = profileId; aiS.permission = permission;
    aiS.stopReason = '';
    aiS.abort = ctrl;
    aiS.sending = true; aiSetBusy(true);
  }
  if(typeof window !== 'undefined' && window.AISIDEBAR) AISIDEBAR.renderSidebar();

  const flowEntries = Array.isArray(item.flowEntries) ? item.flowEntries : ((rt ? rt.flowIds : aiS.flowIds) || []).slice();
  const liveFlowEntries = flowEntries.filter(function(f){ return !(f && f.live === false); });
  const flowIds = item.flowIds || liveFlowEntries.map(function(f){ return f && f.id; }).filter(Boolean);
  const flowRefs = item.flowRefs || liveFlowEntries.map(function(f){ return { id:(f && f.id) || '', batch:(f && f.batch) || '' }; });
  const flowSnaps = Array.isArray(item.flowSnaps) ? item.flowSnaps : flowEntries.map(function(f){
    return {
      id: (f && f.id) || '',
      batch: (f && f.batch) || '',
      method: (f && f.method) || '',
      statusCode: Number((f && f.statusCode) || 0),
      url: (f && f.url) || ''
    };
  }).filter(function(x){ return !!x.id; });

  if(!item.questionResponse && typeof aiQuestionResolvePendingInHost === 'function'){
    aiQuestionResolvePendingInHost(host, convId);
  }
  if(aiIsConvActive(convId)) aiScroll(true, convId);
  aiAddUserMsg(item, host, convId);
  const live = {convId: convId, host: host, item: item, bubble: null, lastTool: null, turn: null, segText: null,
                mdText: '', mdDirty: false, mdRaf: 0, mdTarget: null, rsn: null, rsnAfterText: false,
                pend: null, hadError: false, lastErrText: '', suspendedForQuestion: false};
  aiTurnEnsure(live);
  aiPendingShow(live, liveFlowEntries.length ? 'reading_flows' : 'calling_model');
  try{
    let got = {flows: [], missing: [], aborted: false};
    if(liveFlowEntries.length){
      try{ got = await aiCollectFlows(liveFlowEntries, ctrl.signal); }
      catch(e){ got = {flows: [], missing: [], aborted: ctrl.signal.aborted}; }
      if(ctrl.signal.aborted || (got && got.aborted)){
        const ae = new Error('aborted'); ae.name = 'AbortError'; throw ae;
      }
      aiPendingSetPhase(live, 'assembling_context');
    }
    if(rt) rt.ctxDirty = false;
    if(aiIsConvActive(convId)) aiS.ctxDirty = false;
    if(typeof aiPlanClearDirty === 'function') aiPlanClearDirty(convId);
    if(got.missing.length){
      const warn = aiEl('div', 'ai-msg system', QI18N.t('aih.missing_flows_warn', { n: got.missing.length, ids: got.missing.join('、') }));
      if(host && live.turn && live.turn.parentNode === host) host.insertBefore(warn, live.turn);
      else if(host) host.appendChild(warn);
    }

    const resp = await fetch(CORE + '/api/ai/chat', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        conversationId: convId,
        projectId: projectId,
        flowIds: liveFlowEntries.map(function(f){ return f && f.id; }).filter(Boolean),
        flowRefs: liveFlowEntries.map(function(f){ return { id:(f && f.id) || '', batch:(f && f.batch) || '' }; }),
        flowSnaps: flowSnaps,
        flows: got.flows,
        message: item.message,
        permission: permission,
        profileId: profileId, model: model, images: item.images || [],
        reasoningEffort: item.reasoningEffort || '',
        skillIds: item.skillIds || [],
        planMode: !!item.planMode,
        mentionFiles: item.mentionFiles || [],
        mentionTools: item.mentionTools || [],
        questionResponse: item.questionResponse || undefined
      }),
      signal: ctrl.signal
    });
    if(!resp.ok){
      let msg = '';
      try{ msg = (await resp.text()) || ''; }catch(e){}
      throw new Error(String(msg).trim() || ('HTTP ' + resp.status));
    }
    if(!resp.body) throw new Error('HTTP ' + resp.status);
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while(true){
      const r = await reader.read();
      if(r.done) break;
      buf += dec.decode(r.value, {stream: true});
      let idx;
      while((idx = buf.indexOf('\n\n')) >= 0){
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        aiHandleFrame(frame, live);
      }
    }
  }catch(err){
    aiPendingClear(live);
    const curReason = rt ? rt.stopReason : aiS.stopReason;
    if(err && err.name === 'AbortError'){
      if(curReason !== 'interrupt'){ aiAddMsg('system', QI18N.t('aih.stopped'), host, convId); }
    }else{
      const msg = QI18N.t('aih.req_fail_msg', { msg: (err && err.message) || err });
      if(!live.hadError){
        live.hadError = true;
        live.lastErrText = msg;
        aiAddErrorMsg(msg, item, host, convId);
      }
    }
  }finally{
    if(live){
      aiPendingClear(live, false);
      if(live.turn){
        live.turn.querySelectorAll('.ai-appr:not(.done)').forEach(function(c){
          if(c.__expire) c.__expire();
        });
      }
      aiReasoningFinalize(live);
      aiFlushMarkdown(live);
    }
    const reason = rt ? rt.stopReason : aiS.stopReason;
    if(rt){
      rt.sending = false;
      if(rt.abort === ctrl) rt.abort = null;
      rt.stopReason = '';
      if(rt.pendingApprovals) rt.pendingApprovals.clear();
    }
    if(aiIsConvActive(convId)){
      aiS.sending = false;
      if(aiS.abort === ctrl) aiS.abort = null;
      aiS.stopReason = '';
      aiSetBusy(false);
    }
    if(typeof window !== 'undefined' && window.AISIDEBAR){
      AISIDEBAR.refresh();
    }
    const pendingInt = rt ? rt.pendingInterrupt : aiS.pendingInterrupt;
    const queue = rt ? rt.queue : aiS.queue;
    if(pendingInt){
      if(rt) rt.pendingInterrupt = null;
      if(aiIsConvActive(convId)) aiS.pendingInterrupt = null;
      setTimeout(function(){ aiDispatchItem(pendingInt); }, 0);
    }else if(reason === 'user'){
      aiSetStatus(queue.length ? QI18N.t('aih.stopped_queue_n', { n: queue.length }) : QI18N.t('aih.stopped'), convId);
    }else if(queue.length){
      const next = queue.shift();
      if(aiIsConvActive(convId)) aiRenderQueue();
      setTimeout(function(){ aiDispatchItem(next); }, 0);
    }else if(live && live.suspendedForQuestion){
      aiSetStatus(QI18N.t('aic.status_question'), convId);
    }else{
      aiSetStatus(QI18N.t('aic.ready'), convId);
    }
  }
}
async function aiStopCurrent(reason, convId){
  const cid = convId || aiS.conversationId;
  const rt = (typeof window !== 'undefined' && window.AISIDEBAR) ? AISIDEBAR.ensureRuntime(cid) : null;
  if(reason !== 'interrupt'){
    if(rt){ rt.stopReason = 'user'; rt.pendingInterrupt = null; }
    if(aiIsConvActive(cid)){ aiS.stopReason = 'user'; aiS.pendingInterrupt = null; }
  }
  const ab = rt ? rt.abort : aiS.abort;
  if(ab){ try{ ab.abort(); }catch(e){} }
  try{
    await fetch(CORE + '/api/ai/stop', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({conversationId: cid})
    });
  }catch(e){}
  if(reason !== 'interrupt'){
    const q = rt ? rt.queue : aiS.queue;
    aiSetStatus(q.length ? QI18N.t('aih.stopped_queue_n', { n: q.length }) : QI18N.t('aih.stopped'), cid);
  }
}
async function initAIWindow(){
  await aiWhenReady();
  document.body.classList.add('aiwin');
  document.title = QI18N.t('aih.win_title');
  applyThemeFromLocalOrSSR();
  // 已有 SSR 有效明暗时后台异步校准，避免阻塞首帧（system 模式下仍会在后台以内核有效值校正）
  try{ await syncThemeAfterSSR(); }catch(e){}

  const initH = aiReadHandoff();
  aiS.lastHandoffSig = (initH.at || 0) + '|' + initH.flows.map(aiFlowCacheKey).join(',');
  if(!(typeof window !== 'undefined' && window.AISIDEBAR)){
    aiApplyHandoff(initH);
  }

  // 「再次点 AI 操作…」时窗口**不重载**（单实例，只 bringToTop）⇒ 必须靠 storage 事件
  // 才能拿到主窗口刚写的新选择；同时监听 AI 配置变更同步信号。
  let _aiCfgLastSync = 0;
  async function aiReloadConfigFromServer(){
    try{
      const r = await fetch(CORE + '/api/ai/config', { cache:'no-store', headers: {'Accept': 'application/json'} });
      if(!r.ok) return;
      const j = await r.json();
      const cfg = (j && j.config) || {};
      aiS.cfgProfiles = (cfg.profiles || []).slice();
      aiS.imageSupport = {};
      aiS.showReasoning = (cfg.showReasoning !== false);
      aiS.sendMode = (cfg.sendMode === 'interrupt') ? 'interrupt' : 'queue';
      aiSyncSendModeUI();
      const chatEl = document.getElementById('aiChat');
      if(chatEl) chatEl.classList.toggle('hide-reasoning', !aiS.showReasoning);
      aiFillModels(cfg, { keep: true });
      aiFillPerms(cfg);
      const permEl = document.getElementById('aiPerm');
      if(permEl && typeof qsSyncEl === 'function') qsSyncEl(permEl);
      if(typeof window !== 'undefined' && window.AISIDEBAR){
        AISIDEBAR.refresh();
      }else if(typeof aiHistS !== 'undefined' && aiHistS.open && typeof aiHistLoad === 'function'){
        aiHistLoad(aiHistS.date || aiHistTodayISO());
      }
      if(typeof window !== 'undefined' && window.AIINPUT && AIINPUT.refreshSkills){
        AIINPUT.refreshSkills();
      }
      _aiCfgLastSync = Date.now();
    }catch(e){}
  }
  window.aiReloadConfigFromServer = aiReloadConfigFromServer;
  window.addEventListener('storage', function(e){
    if(!e) return;
    if(e.key === AI_CFG_SYNC_KEY){ aiReloadConfigFromServer(); return; }
    if(e.key !== AI_FLOWS_KEY) return;
    const h = aiReadHandoff();
    const sig = (h.at || 0) + '|' + h.flows.map(aiFlowCacheKey).join(',');
    if(sig === aiS.lastHandoffSig) return;
    aiS.lastHandoffSig = sig;
    if(typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.handleIncomingHandoff){
      AISIDEBAR.handleIncomingHandoff(h);
    }else if(aiApplyHandoff(h)){
      aiS.ctxDirty = true;
    }
  });
  window.addEventListener('focus', function(){
    if(Date.now() - _aiCfgLastSync < 1500) return;
    aiReloadConfigFromServer();
  });

  const send = document.getElementById('aiSendBtn'); if(send) send.onclick = aiSendMessage;
  const stop = document.getElementById('aiStopBtn'); if(stop) stop.onclick = function(){ aiStopCurrent('user'); };
  const modeBtn = document.getElementById('aiSendModeBtn');
  if(modeBtn){
    modeBtn.onclick = function(){
      aiS.overrideMode = (aiEffectiveSendMode() === 'queue') ? 'interrupt' : 'queue';
      aiSyncSendModeUI();
    };
  }
  const qClr = document.getElementById('aiQueueClear');
  if(qClr){
    qClr.onclick = function(){
      aiS.queue = [];
      aiRenderQueue();
      if(!aiS.sending) aiSetStatus(QI18N.t('aic.ready'));
    };
  }

  // 图片附件：按钮选文件 / Ctrl+V 粘贴 / 拖拽到窗口
  const atBtn = document.getElementById('aiAttachBtn'), fileEl = document.getElementById('aiFile');
  if(atBtn && fileEl) atBtn.onclick = function(){ fileEl.click(); };
  if(fileEl) fileEl.onchange = function(){ aiImageAddFiles(fileEl.files); fileEl.value = ''; };
  const aiPageEl = document.getElementById('aiPage');
  if(aiPageEl){
    aiPageEl.addEventListener('paste', function(e){
      const fs = (e.clipboardData && e.clipboardData.files) || [];
      if(fs && fs.length){ e.preventDefault(); aiImageAddFiles(fs); }
    });
    aiPageEl.addEventListener('dragover', function(e){
      if(window.__qingIsInternalDrag && window.__qingIsInternalDrag(e)) return;
      const dt = e.dataTransfer;
      if(dt && Array.from(dt.types || []).indexOf('Files') >= 0){
        e.preventDefault();
        try{ dt.dropEffect = 'copy'; }catch(err){}
      }
    });
    aiPageEl.addEventListener('drop', function(e){
      if(window.__qingIsInternalDrag && window.__qingIsInternalDrag(e)){ e.preventDefault(); return; }
      const fs = (e.dataTransfer && e.dataTransfer.files) || [];
      if(fs && fs.length){ e.preventDefault(); aiImageAddFiles(fs); }
    });
  }

  const eff = document.getElementById('aiEffort');
  if(eff) eff.addEventListener('change', function(){ aiEffortSet(aiS.profileId, aiS.model, eff.value); });

  // 模型浮层
  const mbtn = document.getElementById('aiModelBtn');
  if(mbtn) mbtn.onclick = function(ev){ ev.stopPropagation(); aiModelPopOpen(); };
  const mpop = document.getElementById('aiModelPop');
  if(mpop) mpop.addEventListener('click', function(ev){ ev.stopPropagation(); });
  const msearch = document.getElementById('aiModelSearch');
  if(msearch){
    msearch.addEventListener('input', aiModelPopRender);
    msearch.addEventListener('keydown', aiModelSearchKey);
  }
  const mrefresh = document.getElementById('aiModelRefresh');
  if(mrefresh){
    mrefresh.onclick = aiModelRefreshAll;
    if(typeof aiSyncRefreshAllBtn === 'function') aiSyncRefreshAllBtn();
  }
  const madd = document.getElementById('aiModelAddBtn'); if(madd) madd.onclick = aiModelAddManual;
  const maddin = document.getElementById('aiModelAddInput');
  if(maddin) maddin.addEventListener('keydown', function(ev){
    if(ev.key === 'Enter' || ev.keyCode === 13){ ev.preventDefault(); aiModelAddManual(); }
  });

  // 顶栏：新建对话 / 历史 / 设置 / 摘要展开
  const nbtn = document.getElementById('aiNewChatBtn'); if(nbtn) nbtn.onclick = aiNewChat;
  const sbtn = document.getElementById('aiSettingsBtn'); if(sbtn) sbtn.onclick = function(){ aiSettingsOpen('models'); };
  const cbtn = document.getElementById('aiCtxBtn');
  if(cbtn) cbtn.onclick = function(ev){ ev.stopPropagation(); aiCtxToggle(); };
  const cpick = document.getElementById('aiCtxPick');
  if(cpick) cpick.onclick = function(){
    if(!window.LAYER || !LAYER.closeById('aiCtxList')){
      if(typeof aiCtxToggle === 'function') aiCtxToggle(false);
    }
    if(typeof aiOpenFlowPicker === 'function') aiOpenFlowPicker();
  };
  const pfp = document.getElementById('aiPickFlowsBtn');
  if(pfp) pfp.onclick = function(){
    if(window.LAYER && LAYER.closeById) LAYER.closeById('aiPlusMenu');
    if(typeof aiOpenFlowPicker === 'function') aiOpenFlowPicker();
  };
  const cclr = document.getElementById('aiCtxClear');
  if(cclr) cclr.onclick = function(){
    aiS.flowIds = []; aiS.flows = {};
    aiSaveFlows(); aiRenderChips(); aiS.ctxDirty = true;
    if(typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.persistFlowSnaps){
      AISIDEBAR.persistFlowSnaps();
    }
  };

  // 历史抽屉
  const hbtn = document.getElementById('aiHistoryBtn'); if(hbtn) hbtn.onclick = function(){ aiHistToggle(); };
  const hcls = document.getElementById('aiHistClose'); if(hcls) hcls.onclick = function(){ aiHistToggle(false); };
  const hclr = document.getElementById('aiHistClear'); if(hclr) hclr.onclick = function(){ aiHistClear(false); };
  const hcla = document.getElementById('aiHistClearAll'); if(hcla) hcla.onclick = function(){ aiHistClear(true); };
  const hback = document.getElementById('aiHistBack'); if(hback) hback.onclick = function(){ aiHistToggle(false); };

  const inp = document.getElementById('aiInput');
  if(inp){
    let _aiComposing = false;
    let _aiLastCompEnd = 0;
    inp.addEventListener('compositionstart', function(){ _aiComposing = true; });
    inp.addEventListener('compositionend', function(){
      _aiComposing = false;
      _aiLastCompEnd = Date.now();
    });
    inp.addEventListener('keydown', function(e){
      const isEnter = (e.key === 'Enter' || e.keyCode === 13);
      if(!isEnter) return;
      // 仅回车发送；Shift/⌘/Ctrl/Alt + 回车 一律换行。
      if(e.shiftKey || e.ctrlKey || e.metaKey || e.altKey){ return; }
      // Windows WebView2 上部分输入法会在 compositionend 后同拍补发确认 Enter，加短时窗口防误发。
      if(_aiComposing || e.isComposing || e.keyCode === 229 || (Date.now() - _aiLastCompEnd < 80)){
        return;
      }
      e.preventDefault();
      aiSendMessage();
    });
    inp.addEventListener('input', function(){
      aiAutoGrow();
      aiSyncSendControls();
    });
  }

  // 左侧「+」菜单（图片 / 模板）
  const plusBtn = document.getElementById('aiPlusBtn'), plusMenu = document.getElementById('aiPlusMenu');
  if(plusBtn && plusMenu){
    const closeMenu = function(){
      plusMenu.hidden = true;
      plusBtn.setAttribute('aria-expanded', 'false');
      if(window.LAYER && LAYER.sync) LAYER.sync();
    };
    plusBtn.onclick = function(e){
      e.stopPropagation();
      const open = plusMenu.hidden;
      plusMenu.hidden = !open;
      plusBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    };
    plusMenu.onclick = function(e){ e.stopPropagation(); closeMenu(); };
    inp && inp.addEventListener('focus', closeMenu);
  }

  // 停止当前对话生成统一走 LAYER.regEsc 最低优先级兜底，不干扰弹窗/菜单/窄屏侧栏的 Esc 层序。
  if(window.LAYER && LAYER.regEsc){
    LAYER.regEsc({
      id: 'aiStopGeneration',
      priority: 10,
      isOpen: function(){ return !!aiS.sending; },
      onEscape: function(){ aiStopCurrent('user'); }
    });
  }

  // /api/health 仅用于探测原生对话框能力，不阻塞首帧；/api/ai/config 与侧栏会话列表并发拉取。
  fetch(CORE + '/api/health', { cache: 'no-store' })
    .then(hr => hr.ok ? hr.json() : null)
    .then(hj => { if(hj) window.__nativeDialogs = !!hj.nativeDialogs; })
    .catch(() => {});

  const loadConfigTask = (async () => {
    try{
      const r = await fetch(CORE + '/api/ai/config', {headers: {'Accept': 'application/json'}});
      if(r.ok){
        const j = await r.json();
        const cfg = (j && j.config) || {};
        aiS.cfgProfiles = (cfg.profiles || []).slice();
        aiS.imageSupport = {};
        aiS.showReasoning = (cfg.showReasoning !== false);
        aiS.sendMode = (cfg.sendMode === 'interrupt') ? 'interrupt' : 'queue';
        aiSyncSendModeUI();
        const _chat0 = document.getElementById('aiChat');
        if(_chat0) _chat0.classList.toggle('hide-reasoning', !aiS.showReasoning);
        aiFillModels(cfg);
        aiFillPerms(cfg);
        aiFillTemplates((j && j.templates) || []);
      }else{
        aiAddMsg('err', QI18N.t('ais.load_fail', { msg: 'HTTP ' + r.status }));
      }
    }catch(e){
      aiAddMsg('err', QI18N.t('ais.load_fail', { msg: (e && e.message) || e }));
    }
  })();
  const initSidebarTask = (typeof window !== 'undefined' && window.AISIDEBAR && AISIDEBAR.init)
    ? AISIDEBAR.init(initH)
    : Promise.resolve();
  await Promise.all([loadConfigTask, initSidebarTask]);
  try{ if(typeof qsEnhance === 'function') qsEnhance(document.getElementById('aiPage')); }catch(e){}
  aiMaybeEmpty();
  aiAutoGrow();
  aiSyncSendControls();
  aiFillEfforts();
  hideBootMask();
  aiFocusInput();
}
