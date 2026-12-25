/* 一键导出 / 导入配置数据弹窗（标准 .rpd 壳内布局，纯令牌） */
window.QDATATRANSFER = (() => {
  const DLG_ID = 'dataTransferDlg';
  const OVL_ID = 'dataTransferOverlay';

  const HIST_MODULES = ['captureHistory', 'restHistory', 'grpcHistory', 'aiHistory'];
  const LARGE_HISTORY_WARN_BYTES = 500 * 1024 * 1024;
  const WARM_POLL_INTERVAL_MS = 1200;
  const WARM_POLL_MAX_ATTEMPTS = 6;

  // 全部字面量 t(...) 供 i18n 静态扫描器识别。
  const CONFIG_GROUPS = [
    {
      key: 'coreConfig',
      label: () => t('datatransfer.grp_core'),
      items: [
        { id: 'core.config', label: () => t('datatransfer.item_core_config') },
        { id: 'core.listui', label: () => t('datatransfer.item_core_listui') },
        { id: 'core.sslproxying', label: () => t('datatransfer.item_core_sslproxying') },
        { id: 'core.tun', label: () => t('datatransfer.item_core_tun') },
        { id: 'core.proto', label: () => t('datatransfer.item_core_proto') },
        { id: 'core.grpc_presets', label: () => t('datatransfer.item_core_grpc_presets') },
      ],
    },
    {
      key: 'rules',
      label: () => t('datatransfer.grp_rules'),
      items: [
        { id: 'rules.rules', label: () => t('datatransfer.item_rules_rules') },
        { id: 'rules.rewrite', label: () => t('datatransfer.item_rules_rewrite') },
        { id: 'rules.breakpoints', label: () => t('datatransfer.item_rules_breakpoints') },
        { id: 'rules.gateway', label: () => t('datatransfer.item_rules_gateway') },
        { id: 'rules.hosts', label: () => t('datatransfer.item_rules_hosts') },
        { id: 'rules.throttle', label: () => t('datatransfer.item_rules_throttle') },
        { id: 'rules.interceptors', label: () => t('datatransfer.item_rules_interceptors') },
        { id: 'rules.reverse_proxy', label: () => t('datatransfer.item_rules_reverse_proxy') },
        { id: 'rules.autohighlight', label: () => t('datatransfer.item_rules_autohighlight') },
        { id: 'rules.ai_rules', label: () => t('datatransfer.item_rules_ai_rules') },
      ],
    },
    {
      key: 'scripts',
      label: () => t('datatransfer.grp_scripts'),
      items: [
        { id: 'scripts.files', label: () => t('datatransfer.item_scripts_files'), showCount: true },
        { id: 'scripts.templates', label: () => t('datatransfer.item_scripts_templates') },
      ],
    },
    {
      key: 'rest',
      label: () => t('datatransfer.grp_rest'),
      items: [
        { id: 'rest.collections', label: () => t('datatransfer.item_rest_collections') },
        { id: 'rest.environments', label: () => t('datatransfer.item_rest_environments') },
        { id: 'rest.workspace', label: () => t('datatransfer.item_rest_workspace') },
        { id: 'rest.cookies', label: () => t('datatransfer.item_rest_cookies'), secret: true },
      ],
    },
    {
      key: 'ai',
      label: () => t('datatransfer.grp_ai'),
      items: [
        { id: 'ai.config', label: () => t('datatransfer.item_ai_config') },
        { id: 'ai.skills', label: () => t('datatransfer.item_ai_skills'), showCount: true },
      ],
    },
  ];

  let mode = 'export'; // 'export' | 'import'
  let busy = false;
  let overview = null;
  let exportSelectedItems = new Set();
  let exportExpandedGroups = new Set();
  let exportSelectedBatches = new Set();
  let exportTargetDir = '';
  let exportTargetDirValid = null; // null | true | false
  let exportActive = false;
  let exportCanceling = false;
  let exportTaskId = '';
  let exportEventSource = null;
  let exportElapsedTimer = null;
  let exportStartTs = 0;
  let exportLastSnap = null;
  let warmPollTimer = null;
  let warmPollAttempts = 0;
  let importFile = null;
  let importManifest = null;
  let importAvailMap = {};
  let importSelectedItems = new Set();
  let importExpandedGroups = new Set();
  let importSelectedBatches = new Set();
  let escUnreg = null;
  let exportLoadTimer = null;

  const $ = (id) => document.getElementById(id);

  function fmtTime(ts) {
    if (!ts) return '';
    try {
      const d = new Date(ts);
      if (Number.isNaN(d.getTime())) return '';
      const pad = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    } catch (_) {
      return '';
    }
  }

  function moduleDisplayName(mod) {
    switch (mod) {
      case 'coreConfig': return t('datatransfer.grp_core');
      case 'rules': return t('datatransfer.grp_rules');
      case 'scripts': return t('datatransfer.grp_scripts');
      case 'rest': return t('datatransfer.grp_rest');
      case 'ai': return t('datatransfer.grp_ai');
      case 'captureHistory': return t('datatransfer.mod_name_cap_hist');
      case 'restHistory': return t('datatransfer.mod_name_rest_hist');
      case 'grpcHistory': return t('datatransfer.mod_name_grpc_hist');
      case 'aiHistory': return t('datatransfer.mod_name_ai_hist');
      case 'manifest': return t('datatransfer.mod_name_manifest');
      default: return '';
    }
  }

  function isOpen() {
    const d = $(DLG_ID);
    return !!(d && d.classList.contains('show'));
  }

  function stopWarmPoll() {
    if (warmPollTimer) {
      clearTimeout(warmPollTimer);
      warmPollTimer = null;
    }
    warmPollAttempts = 0;
  }

  function stopExportStream() {
    if (exportEventSource) {
      try { exportEventSource.close(); } catch (_) {}
      exportEventSource = null;
    }
    if (exportElapsedTimer) {
      clearInterval(exportElapsedTimer);
      exportElapsedTimer = null;
    }
  }

  function closeDlg() {
    stopWarmPoll();
    stopExportStream();
    if (exportLoadTimer) {
      clearTimeout(exportLoadTimer);
      exportLoadTimer = null;
    }
    const ovl = $(OVL_ID);
    const dlg = $(DLG_ID);
    if (ovl) ovl.classList.remove('show');
    if (dlg) dlg.classList.remove('show');
    if (escUnreg) {
      try { escUnreg(); } catch (_) {}
      escUnreg = null;
    }
  }

  function showDlg() {
    const ovl = $(OVL_ID);
    const dlg = $(DLG_ID);
    if (ovl) ovl.classList.add('show');
    if (dlg) dlg.classList.add('show');
    if (window.LAYER && typeof window.LAYER.sync === 'function') {
      try { window.LAYER.sync(); } catch (_) {}
    }
    if (window.LAYER && typeof window.LAYER.regEsc === 'function' && !escUnreg) {
      escUnreg = window.LAYER.regEsc(DLG_ID, () => {
        if (!isOpen()) return false;
        if (exportActive) {
          cancelActiveExport();
          return true;
        }
        if (!busy) {
          closeDlg();
          return true;
        }
        return false;
      }, 65);
    }
  }

  function setBusy(flag, label) {
    busy = flag;
    const okBtn = $('dtOkBtn');
    const cancelBtn = $('dtCancelBtn');
    if (okBtn) {
      setBtnDisabled(okBtn, flag);
      if (label) okBtn.textContent = label;
    }
    if (cancelBtn) setBtnDisabled(cancelBtn, flag);
  }

  function isSecretsIncluded() {
    return !!($('dtExpSecrets') && $('dtExpSecrets').checked);
  }

  function getItemStatus(availMap, id) {
    const st = availMap && availMap[id];
    if (!st) return { available: false, count: 0 };
    return { available: !!st.available, count: st.count || 0 };
  }

  function isItemExcludedBySecret(it, secretGate) {
    return !!(secretGate && it && it.secret && !isSecretsIncluded());
  }

  function isItemSelectable(availMap, it, secretGate) {
    return getItemStatus(availMap, it.id).available && !isItemExcludedBySecret(it, secretGate);
  }

  function countEffectiveAvailItems(availMap, secretGate) {
    let total = 0;
    for (const grp of CONFIG_GROUPS) {
      for (const it of grp.items) {
        if (isItemSelectable(availMap, it, secretGate)) total++;
      }
    }
    return total;
  }

  function getEffectiveExportItems() {
    const availMap = (overview && overview.items) || {};
    const out = [];
    for (const grp of CONFIG_GROUPS) {
      for (const it of grp.items) {
        if (exportSelectedItems.has(it.id) && isItemSelectable(availMap, it, true)) {
          out.push(it.id);
        }
      }
    }
    return out;
  }

  function syncGroupHeader(grpEl, grp, availMap, selectedSet, unavailText, secretGate) {
    const grpChk = grpEl.querySelector('.dt-grp-chk');
    const metaEl = grpEl.querySelector('.dt-group-meta');
    const lblEl = grpEl.querySelector('.dt-group-lbl');
    let availCount = 0;
    let selCount = 0;
    for (const it of grp.items) {
      if (!isItemSelectable(availMap, it, secretGate)) continue;
      availCount++;
      if (selectedSet.has(it.id)) selCount++;
    }
    if (grpChk) {
      grpChk.disabled = availCount === 0;
      grpChk.checked = availCount > 0 && selCount === availCount;
      grpChk.indeterminate = selCount > 0 && selCount < availCount;
    }
    if (lblEl) lblEl.classList.toggle('is-disabled', availCount === 0);
    if (metaEl) metaEl.textContent = availCount === 0 ? unavailText : `${selCount}/${availCount}`;
  }

  function renderConfigTree(hostEl, availMap, selectedSet, expandedSet, unavailText, onChange, secretGate) {
    if (!hostEl) return;
    const secExcludedText = secretGate ? t('datatransfer.secrets_excluded') : '';
    hostEl.innerHTML = CONFIG_GROUPS.map((grp) => {
      const open = expandedSet.has(grp.key);
      const childrenHtml = grp.items.map((it) => {
        const st = getItemStatus(availMap, it.id);
        const secOff = st.available && isItemExcludedBySecret(it, secretGate);
        const selectable = st.available && !secOff;
        const checked = selectable && selectedSet.has(it.id) ? ' checked' : '';
        const dis = selectable ? '' : ' disabled';
        const cntText = it.showCount && st.available && st.count > 0 ? ` (${st.count})` : '';
        let note = '';
        if (!st.available) note = ` <span class="dt-muted">(${qEsc(unavailText)})</span>`;
        else if (secOff) note = ` <span class="dt-muted">(${qEsc(secExcludedText)})</span>`;
        return `<label class="dt-child-row${selectable ? '' : ' is-disabled'}">
          <input type="checkbox" class="dt-item-chk" data-grp="${qEsc(grp.key)}" data-item="${qEsc(it.id)}"${checked}${dis}>
          <span>${qEsc(it.label())}${qEsc(cntText)}${note}</span>
        </label>`;
      }).join('');
      return `<div class="dt-group${open ? ' is-open' : ''}" data-grp="${qEsc(grp.key)}">
        <div class="dt-group-head">
          <button type="button" class="dt-exp-btn" data-grp="${qEsc(grp.key)}" aria-expanded="${open ? 'true' : 'false'}" aria-label="${qEsc(grp.label())}">▶</button>
          <label class="dt-group-lbl">
            <input type="checkbox" class="dt-grp-chk" data-grp="${qEsc(grp.key)}">
            <span>${qEsc(grp.label())}</span>
          </label>
          <span class="dt-group-meta"></span>
        </div>
        <div class="dt-group-children"${open ? '' : ' hidden'}>${childrenHtml}</div>
      </div>`;
    }).join('');

    CONFIG_GROUPS.forEach((grp) => {
      const grpEl = hostEl.querySelector(`.dt-group[data-grp="${grp.key}"]`);
      if (!grpEl) return;
      syncGroupHeader(grpEl, grp, availMap, selectedSet, unavailText, secretGate);

      const expBtn = grpEl.querySelector('.dt-exp-btn');
      const childWrap = grpEl.querySelector('.dt-group-children');
      if (expBtn && childWrap) {
        expBtn.addEventListener('click', (e) => {
          e.preventDefault();
          const nowOpen = !expandedSet.has(grp.key);
          if (nowOpen) expandedSet.add(grp.key);
          else expandedSet.delete(grp.key);
          grpEl.classList.toggle('is-open', nowOpen);
          expBtn.setAttribute('aria-expanded', nowOpen ? 'true' : 'false');
          childWrap.hidden = !nowOpen;
        });
      }

      const grpChk = grpEl.querySelector('.dt-grp-chk');
      if (grpChk) {
        grpChk.addEventListener('change', () => {
          const check = !!grpChk.checked;
          grp.items.forEach((it) => {
            if (!isItemSelectable(availMap, it, secretGate)) return;
            if (check) selectedSet.add(it.id);
            else selectedSet.delete(it.id);
            const itemChk = grpEl.querySelector(`.dt-item-chk[data-item="${it.id}"]`);
            if (itemChk && !itemChk.disabled) itemChk.checked = check;
          });
          syncGroupHeader(grpEl, grp, availMap, selectedSet, unavailText, secretGate);
          onChange();
        });
      }

      grpEl.querySelectorAll('.dt-item-chk').forEach((chk) => {
        chk.addEventListener('change', () => {
          const id = chk.dataset.item;
          if (chk.checked) selectedSet.add(id);
          else selectedSet.delete(id);
          syncGroupHeader(grpEl, grp, availMap, selectedSet, unavailText, secretGate);
          onChange();
        });
      });
    });
  }

  function renderExportDirUI() {
    const pathEl = $('dtExportDirPath');
    const warnEl = $('dtExportDirWarn');
    if (pathEl) {
      if (exportTargetDir) {
        pathEl.textContent = exportTargetDir;
        pathEl.classList.remove('is-empty');
      } else {
        pathEl.textContent = t('datatransfer.save_dir_unset');
        pathEl.classList.add('is-empty');
      }
    }
    if (warnEl) {
      warnEl.hidden = !(exportTargetDir && exportTargetDirValid === false);
    }
  }

  async function pickExportDir() {
    const chgBtn = $('dtExportChangeDir');
    if (chgBtn) setBtnDisabled(chgBtn, true);
    try {
      const pickRes = await coreFetch('/api/pickdir', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: t('datatransfer.pick_export_dir'),
          initial: exportTargetDir || (typeof qingSavedir === 'function' ? qingSavedir() : ''),
        }),
      });
      if (pickRes.status === 501) {
        toast(t('io.export_desktop_only'));
        return '';
      }
      let pickData = null;
      try { pickData = await pickRes.json(); } catch (_) {}
      if (!pickRes.ok) {
        throw new Error((pickData && pickData.error) || pickRes.statusText);
      }
      if (!pickData || pickData.canceled || !pickData.path) {
        return '';
      }
      exportTargetDir = pickData.path;
      exportTargetDirValid = true;
      if (typeof qingSetSavedir === 'function') qingSetSavedir(exportTargetDir);
      renderExportDirUI();
      return exportTargetDir;
    } catch (err) {
      toast(t('datatransfer.export_fail', { err: coreErrText(err) }));
      return '';
    } finally {
      if (chgBtn) setBtnDisabled(chgBtn, false);
    }
  }

  function updateExportCfgSummary() {
    const sumEl = $('dtExportCfgSummary');
    if (!sumEl) return;
    if (!overview) {
      sumEl.textContent = '';
      return;
    }
    const availMap = overview.items || {};
    sumEl.textContent = t('datatransfer.cfg_selected', {
      sel: getEffectiveExportItems().length,
      total: countEffectiveAvailItems(availMap, true),
    });
  }

  function updateExportOkState() {
    if (mode !== 'export') return;
    const okBtn = $('dtOkBtn');
    if (!okBtn) return;
    if (!overview || busy || exportActive) {
      setBtnDisabled(okBtn, true);
      return;
    }
    const hasCfg = getEffectiveExportItems().length > 0;
    const hasCapHist = !!($('dtExpCapHist') && $('dtExpCapHist').checked && exportSelectedBatches.size > 0);
    const hasOtherHist = !!(
      ($('dtExpRestHist') && $('dtExpRestHist').checked) ||
      ($('dtExpGrpcHist') && $('dtExpGrpcHist').checked) ||
      ($('dtExpAiHist') && $('dtExpAiHist').checked)
    );
    setBtnDisabled(okBtn, !(hasCfg || hasCapHist || hasOtherHist));
  }

  function getFilteredExportBatches() {
    const all = (overview && overview.historyBatches) || [];
    const q = (($('dtExportBatchSearch') && $('dtExportBatchSearch').value) || '').trim().toLowerCase();
    if (!q) return all;
    return all.filter((b) => ((b.name || '') + ' ' + b.id).toLowerCase().includes(q));
  }

  function updateExportSummary() {
    const all = (overview && overview.historyBatches) || [];
    const listWrap = $('dtExportBatchList');
    const countEl = $('dtExportBatchSummary');
    const warnEl = $('dtExportSizeWarn');
    const capChecked = !!($('dtExpCapHist') && $('dtExpCapHist').checked);
    if (listWrap) listWrap.hidden = !capChecked;
    let totalBytes = 0;
    for (const b of all) {
      if (exportSelectedBatches.has(b.id)) totalBytes += (b.sizeBytes || 0);
    }
    if (countEl) {
      countEl.textContent = totalBytes > 0
        ? t('datatransfer.batch_selected', {
            sel: exportSelectedBatches.size,
            total: all.length,
            size: qFmtBytes(totalBytes),
          })
        : t('datatransfer.batch_selected_plain', {
            sel: exportSelectedBatches.size,
            total: all.length,
          });
    }
    if (warnEl) {
      if (capChecked && totalBytes > LARGE_HISTORY_WARN_BYTES) {
        warnEl.textContent = t('datatransfer.size_warn_large', { size: qFmtBytes(totalBytes) });
        warnEl.hidden = false;
      } else {
        warnEl.hidden = true;
      }
    }
    updateExportOkState();
  }

  function renderExportBatchRows() {
    const host = $('dtExportBatchRows');
    if (!host) return;
    const all = (overview && overview.historyBatches) || [];
    const rows = getFilteredExportBatches();
    if (!all.length) {
      host.innerHTML = `<div class="dt-empty">${qEsc(t('datatransfer.empty_batches'))}</div>`;
      updateExportSummary();
      return;
    }
    if (!rows.length) {
      host.innerHTML = `<div class="dt-empty">${qEsc(t('datatransfer.no_match_batches'))}</div>`;
      updateExportSummary();
      return;
    }
    host.innerHTML = rows.map((b) => {
      const checked = exportSelectedBatches.has(b.id) ? ' checked' : '';
      const name = b.name || b.id;
      const sizePart = b.sizeBytes > 0 ? ` · ${qFmtBytes(b.sizeBytes)}` : '';
      const meta = `${fmtTime(b.startedAt)} · ${b.count || 0} ${t('datatransfer.unit_flows')}${sizePart}`;
      return `<label class="dt-batch-row">
        <input type="checkbox" class="dt-exp-batch-chk" data-bid="${qEsc(b.id)}"${checked}>
        <span class="dt-batch-main">
          <span class="dt-batch-name">${qEsc(name)}</span>
          <span class="dt-batch-meta">${qEsc(meta)}</span>
        </span>
      </label>`;
    }).join('');
    host.querySelectorAll('.dt-exp-batch-chk').forEach((chk) => {
      chk.addEventListener('change', () => {
        const id = chk.dataset.bid;
        if (chk.checked) exportSelectedBatches.add(id);
        else exportSelectedBatches.delete(id);
        updateExportSummary();
      });
    });
    updateExportSummary();
  }

  function scheduleWarmSizeRefresh() {
    stopWarmPoll();
    const tick = () => {
      if (!isOpen() || mode !== 'export' || exportActive || !overview) {
        stopWarmPoll();
        return;
      }
      if (warmPollAttempts >= WARM_POLL_MAX_ATTEMPTS) {
        stopWarmPoll();
        return;
      }
      warmPollAttempts++;
      warmPollTimer = setTimeout(async () => {
        warmPollTimer = null;
        if (!isOpen() || mode !== 'export' || exportActive || !overview) return;
        try {
          const res = await coreFetch('/api/data-transfer/overview');
          if (!res.ok) return;
          const data = await res.json();
          if (!isOpen() || mode !== 'export' || exportActive || !overview) return;
          const fresh = data.historyBatches || [];
          const sizeById = new Map();
          for (const fb of fresh) {
            if (fb && fb.id && fb.sizeBytes > 0) sizeById.set(fb.id, fb.sizeBytes);
          }
          let changed = false;
          for (const b of (overview.historyBatches || [])) {
            const sz = sizeById.get(b.id);
            if (sz && b.sizeBytes !== sz) {
              b.sizeBytes = sz;
              changed = true;
            }
          }
          if (changed) {
            renderExportBatchRows();
          }
          if (data.warmingSizes) {
            tick();
          } else {
            stopWarmPoll();
          }
        } catch (_) {
          stopWarmPoll();
        }
      }, WARM_POLL_INTERVAL_MS);
    };
    tick();
  }

  function renderImportBatchRows() {
    const host = $('dtImportBatchRows');
    const wrap = $('dtImportBatchList');
    if (!host || !wrap) return;
    const all = (importManifest && importManifest.historyBatches) || [];
    const capChk = $('dtImpMod_captureHistory');
    wrap.hidden = !(capChk && capChk.checked && all.length > 0);
    if (!all.length) {
      host.innerHTML = '';
      return;
    }
    host.innerHTML = all.map((b) => {
      const exists = !!b.alreadyExists;
      const checked = !exists && importSelectedBatches.has(b.id) ? ' checked' : '';
      const dis = exists ? ' disabled' : '';
      const name = b.name || b.id;
      const sizePart = b.sizeBytes > 0 ? ` · ${qFmtBytes(b.sizeBytes)}` : '';
      const suffix = exists ? ` · ${t('datatransfer.batch_exists')}` : '';
      const meta = `${fmtTime(b.startedAt)} · ${b.count || 0} ${t('datatransfer.unit_flows')}${sizePart}${suffix}`;
      return `<label class="dt-batch-row${exists ? ' is-disabled' : ''}">
        <input type="checkbox" class="dt-imp-batch-chk" data-bid="${qEsc(b.id)}"${checked}${dis}>
        <span class="dt-batch-main">
          <span class="dt-batch-name">${qEsc(name)}</span>
          <span class="dt-batch-meta">${qEsc(meta)}</span>
        </span>
      </label>`;
    }).join('');
    host.querySelectorAll('.dt-imp-batch-chk').forEach((chk) => {
      chk.addEventListener('change', () => {
        const id = chk.dataset.bid;
        if (chk.checked) importSelectedBatches.add(id);
        else importSelectedBatches.delete(id);
        updateImportOkState();
      });
    });
  }

  function updateImportOkState() {
    if (mode !== 'import') return;
    const okBtn = $('dtOkBtn');
    if (!okBtn) return;
    if (!importManifest || busy) {
      setBtnDisabled(okBtn, true);
      return;
    }
    const hasCfg = importSelectedItems.size > 0;
    const capEl = $('dtImpMod_captureHistory');
    const hasCapHist = !!(capEl && !capEl.disabled && capEl.checked && importSelectedBatches.size > 0);
    const hasOtherHist = ['restHistory', 'grpcHistory', 'aiHistory'].some((k) => {
      const el = $('dtImpMod_' + k);
      return el && !el.disabled && el.checked;
    });
    setBtnDisabled(okBtn, !(hasCfg || hasCapHist || hasOtherHist));
  }

  function buildImportAvailMap(manifest) {
    const map = {};
    const items = (manifest && manifest.items) || [];
    const set = new Set(items);
    const counts = (manifest && manifest.counts) || {};
    for (const grp of CONFIG_GROUPS) {
      for (const it of grp.items) {
        const avail = set.has(it.id);
        let cnt = avail ? 1 : 0;
        if (it.id === 'scripts.files') cnt = counts.scriptFiles || 0;
        else if (it.id === 'ai.skills') cnt = counts.skillFiles || 0;
        map[it.id] = { available: avail, count: cnt };
      }
    }
    return map;
  }

  function renderImportManifest() {
    const area = $('dtImportPreview');
    if (!area) return;
    if (!importManifest) {
      area.hidden = true;
      updateImportOkState();
      return;
    }
    area.hidden = false;
    const m = importManifest;
    const metaEl = $('dtImportMeta');
    if (metaEl) {
      const parts = [];
      if (m.exportedAt) parts.push(fmtTime(Date.parse(m.exportedAt)) || m.exportedAt);
      if (m.appVersion) parts.push(`v${m.appVersion}`);
      if (m.platform) parts.push(m.platform);
      parts.push(m.includeSecrets ? t('datatransfer.secrets_yes') : t('datatransfer.secrets_no'));
      metaEl.textContent = parts.join(' · ');
    }

    importAvailMap = buildImportAvailMap(m);
    importSelectedItems = new Set();
    importExpandedGroups.clear();
    for (const grp of CONFIG_GROUPS) {
      for (const it of grp.items) {
        if (getItemStatus(importAvailMap, it.id).available) importSelectedItems.add(it.id);
      }
    }
    renderConfigTree(
      $('dtImportTree'),
      importAvailMap,
      importSelectedItems,
      importExpandedGroups,
      t('datatransfer.not_in_bundle'),
      updateImportOkState,
      false,
    );

    const histLabels = {
      captureHistory: t('datatransfer.mod_cap_hist', { n: (m.counts && m.counts.historyBatches) || 0 }),
      restHistory: t('datatransfer.mod_rest_hist', { n: (m.counts && m.counts.restHistory) || 0 }),
      grpcHistory: t('datatransfer.mod_grpc_hist', { n: (m.counts && m.counts.grpcHistory) || 0 }),
      aiHistory: t('datatransfer.mod_ai_hist', { n: (m.counts && m.counts.aiHistory) || 0 }),
    };
    const modHost = $('dtImportHistModules');
    if (modHost) {
      modHost.innerHTML = HIST_MODULES.map((k) => {
        const avail = !!(m.modules && m.modules[k]);
        const dis = avail ? '' : ' disabled';
        const chk = avail ? ' checked' : '';
        const note = avail ? '' : ` <span class="dt-muted">(${qEsc(t('datatransfer.not_in_bundle'))})</span>`;
        return `<label class="dt-chk-row${avail ? '' : ' is-disabled'}">
          <input type="checkbox" id="dtImpMod_${k}"${chk}${dis}>
          <span>${qEsc(histLabels[k])}${note}</span>
        </label>`;
      }).join('');
      const capEl = $('dtImpMod_captureHistory');
      if (capEl) {
        capEl.addEventListener('change', () => {
          renderImportBatchRows();
          updateImportOkState();
        });
      }
      modHost.querySelectorAll('input[type="checkbox"]').forEach((el) => {
        el.addEventListener('change', updateImportOkState);
      });
    }
    importSelectedBatches = new Set();
    for (const b of (m.historyBatches || [])) {
      if (!b.alreadyExists) importSelectedBatches.add(b.id);
    }
    renderImportBatchRows();
    updateImportOkState();
  }

  async function inspectSelectedFile(file) {
    importFile = file;
    importManifest = null;
    const nameEl = $('dtImportFileName');
    if (nameEl) nameEl.textContent = file ? `${file.name} (${qFmtBytes(file.size)})` : t('datatransfer.pick_hint');
    renderImportManifest();
    if (!file) return;
    setBusy(true, t('datatransfer.inspecting'));
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await coreFetch('/api/data-transfer/import/inspect', {
        method: 'POST',
        body: fd,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || res.statusText);
      importManifest = data.manifest || null;
      renderImportManifest();
    } catch (err) {
      importFile = null;
      importManifest = null;
      renderImportManifest();
      toast(t('datatransfer.inspect_fail', { err: coreErrText(err) }));
    } finally {
      setBusy(false, t('datatransfer.btn_import_start'));
      updateImportOkState();
    }
  }

  function renderExportProgress(ev) {
    exportLastSnap = ev;
    const stageEl = $('dtProgStage');
    const pctEl = $('dtProgPct');
    const barEl = $('dtProgBar');
    const filesEl = $('dtProgFiles');
    const bytesEl = $('dtProgBytes');
    const speedEl = $('dtProgSpeed');
    const elapsedEl = $('dtProgElapsed');
    const modEl = $('dtProgModule');
    const destEl = $('dtProgDest');

    if (stageEl) {
      if (exportCanceling) {
        stageEl.textContent = t('datatransfer.canceling');
      } else if (ev.status === 'packing') {
        stageEl.textContent = t('datatransfer.stage_packing');
      } else if (ev.status === 'finalizing' || ev.status === 'done') {
        stageEl.textContent = t('datatransfer.stage_finalizing');
      } else {
        stageEl.textContent = t('datatransfer.stage_scanning');
      }
    }

    const isIndet = typeof ev.percent !== 'number' || ev.percent < 0;
    if (barEl) {
      if (isIndet) {
        barEl.removeAttribute('value');
        barEl.classList.add('is-indet');
      } else {
        barEl.classList.remove('is-indet');
        barEl.value = Math.max(0, Math.min(100, Math.round(ev.percent)));
      }
    }
    if (pctEl) {
      pctEl.textContent = isIndet ? '' : `${Math.max(0, Math.min(100, Math.round(ev.percent)))}%`;
    }

    if (ev.status === 'scanning' || isIndet) {
      if (filesEl) {
        filesEl.textContent = t('datatransfer.prog_scan_found', {
          files: ev.totalFiles || 0,
          size: qFmtBytes(ev.totalBytes || 0),
        });
      }
      if (bytesEl) bytesEl.textContent = '';
      if (speedEl) speedEl.textContent = '';
    } else {
      if (filesEl) {
        filesEl.textContent = t('datatransfer.prog_files', {
          done: ev.doneFiles || 0,
          total: ev.totalFiles || 0,
        });
      }
      if (bytesEl) {
        bytesEl.textContent = ev.totalBytes > 0
          ? `${qFmtBytes(ev.doneBytes || 0)} / ${qFmtBytes(ev.totalBytes)}`
          : '';
      }
      if (speedEl) {
        speedEl.textContent = ev.bytesPerSec > 0
          ? t('datatransfer.prog_speed', { speed: qFmtBytes(ev.bytesPerSec) })
          : '';
      }
    }

    const elapsedMs = Math.max(ev.elapsedMs || 0, exportStartTs ? (Date.now() - exportStartTs) : 0);
    if (elapsedEl) {
      elapsedEl.textContent = t('datatransfer.prog_elapsed', { time: qFmtDuration(elapsedMs) });
    }
    if (modEl) {
      const mname = moduleDisplayName(ev.module);
      modEl.textContent = mname ? t('datatransfer.prog_current', { mod: mname }) : '';
    }
    if (destEl) {
      destEl.textContent = ev.dir || exportTargetDir || '';
    }
  }

  function enterExportProgressView(taskId, dir) {
    stopWarmPoll();
    exportActive = true;
    exportCanceling = false;
    exportTaskId = taskId;
    exportStartTs = Date.now();
    exportLastSnap = null;
    if ($('dtExportPane')) $('dtExportPane').hidden = true;
    if ($('dtExportProgressPane')) $('dtExportProgressPane').hidden = false;
    const okBtn = $('dtOkBtn');
    const cancelBtn = $('dtCancelBtn');
    const closeBtn = $('dtCloseBtn');
    if (okBtn) okBtn.hidden = true;
    if (cancelBtn) {
      setBtnDisabled(cancelBtn, false);
      cancelBtn.textContent = t('datatransfer.btn_cancel_export');
    }
    if (closeBtn) setBtnDisabled(closeBtn, false);

    renderExportProgress({
      taskId,
      status: 'scanning',
      percent: -1,
      totalFiles: 0,
      totalBytes: 0,
      elapsedMs: 0,
      dir,
    });

    exportElapsedTimer = setInterval(() => {
      if (!exportActive || !exportStartTs) return;
      const elapsedEl = $('dtProgElapsed');
      if (elapsedEl) {
        const ms = Math.max((exportLastSnap && exportLastSnap.elapsedMs) || 0, Date.now() - exportStartTs);
        elapsedEl.textContent = t('datatransfer.prog_elapsed', { time: qFmtDuration(ms) });
      }
    }, 250);
  }

  function exitExportProgressView() {
    stopExportStream();
    exportActive = false;
    exportCanceling = false;
    exportTaskId = '';
    exportStartTs = 0;
    exportLastSnap = null;
    if ($('dtExportProgressPane')) $('dtExportProgressPane').hidden = true;
    if (mode === 'export' && $('dtExportPane')) $('dtExportPane').hidden = false;
    const okBtn = $('dtOkBtn');
    const cancelBtn = $('dtCancelBtn');
    const closeBtn = $('dtCloseBtn');
    if (okBtn) {
      okBtn.hidden = false;
      okBtn.textContent = mode === 'export' ? t('datatransfer.btn_export') : t('datatransfer.btn_import_start');
    }
    if (cancelBtn) {
      setBtnDisabled(cancelBtn, false);
      cancelBtn.textContent = t('common.cancel');
    }
    if (closeBtn) setBtnDisabled(closeBtn, false);
    updateExportOkState();
  }

  async function cancelActiveExport() {
    if (!exportActive || exportCanceling) return;
    exportCanceling = true;
    const taskId = exportTaskId;
    const stageEl = $('dtProgStage');
    const cancelBtn = $('dtCancelBtn');
    const closeBtn = $('dtCloseBtn');
    if (stageEl) stageEl.textContent = t('datatransfer.canceling');
    if (cancelBtn) setBtnDisabled(cancelBtn, true);
    if (closeBtn) setBtnDisabled(closeBtn, true);
    stopExportStream();
    try {
      await coreFetch('/api/data-transfer/export/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId }),
      });
    } catch (_) {}
    exitExportProgressView();
    toast(t('datatransfer.export_canceled'));
  }

  function finishExportDone(ev) {
    const savedPath = (ev && ev.path) || '';
    const savedDir = (ev && ev.dir) || exportTargetDir;
    const savedSize = (ev && ev.size) || 0;
    const elapsedMs = (ev && ev.elapsedMs) || (exportStartTs ? (Date.now() - exportStartTs) : 0);
    if (savedDir && typeof qingSetSavedir === 'function') {
      qingSetSavedir(savedDir);
    }
    exitExportProgressView();
    closeDlg();
    if (savedPath && typeof qingReveal === 'function') {
      const label = t((window.QPLAT && QPLAT.isMac) ? 'io.reveal_finder' : 'io.open_folder');
      const msg = savedSize > 0
        ? t('datatransfer.export_ok_detail', {
            path: savedPath,
            size: qFmtBytes(savedSize),
            time: qFmtDuration(elapsedMs),
          })
        : t('common.saved_to', { path: savedPath });
      toast(msg, {
        act: { label, onClick: () => qingReveal(savedPath) },
      });
    } else {
      toast(t('datatransfer.export_ok'));
    }
  }

  function subscribeExportProgress(taskId) {
    const url = CORE + '/api/data-transfer/export/progress?id=' + encodeURIComponent(taskId);
    const es = new EventSource(url);
    exportEventSource = es;

    es.onmessage = (evt) => {
      if (!exportActive || exportCanceling) return;
      let data = null;
      try { data = JSON.parse(evt.data); } catch (_) { return; }
      if (!data) return;
      if (data.status === 'done') {
        finishExportDone(data);
        return;
      }
      if (data.status === 'canceled') {
        exitExportProgressView();
        toast(t('datatransfer.export_canceled'));
        return;
      }
      if (data.status === 'error') {
        const msg = data.error || '';
        exitExportProgressView();
        toast(t('datatransfer.export_fail', { err: msg }));
        return;
      }
      renderExportProgress(data);
    };

    es.onerror = () => {
      if (!exportActive || exportCanceling) return;
      if (es.readyState === EventSource.CLOSED) {
        exitExportProgressView();
        toast(t('datatransfer.export_fail', { err: 'connection closed' }));
      }
    };
  }

  async function doExport() {
    const effectiveItems = getEffectiveExportItems();
    const incCap = !!($('dtExpCapHist') && $('dtExpCapHist').checked && exportSelectedBatches.size > 0);
    const incRest = !!($('dtExpRestHist') && $('dtExpRestHist').checked);
    const incGrpc = !!($('dtExpGrpcHist') && $('dtExpGrpcHist').checked);
    const incAi = !!($('dtExpAiHist') && $('dtExpAiHist').checked);
    if (effectiveItems.length === 0 && !incCap && !incRest && !incGrpc && !incAi) {
      toast(t('datatransfer.empty_selection'));
      return;
    }

    const okBtn = $('dtOkBtn');
    if (okBtn && okBtn.disabled) return;
    if (okBtn) setBtnDisabled(okBtn, true);

    if (!exportTargetDir || exportTargetDirValid === false) {
      const picked = await pickExportDir();
      if (!picked) {
        updateExportOkState();
        return;
      }
    }

    const startPayload = () => ({
      targetDir: exportTargetDir,
      includeSecrets: isSecretsIncluded(),
      items: effectiveItems,
      includeCaptureHistory: incCap,
      historyBatchIds: incCap ? Array.from(exportSelectedBatches) : [],
      includeRestHistory: incRest,
      includeGrpcHistory: incGrpc,
      includeAiHistory: incAi,
    });

    try {
      let res = await coreFetch('/api/data-transfer/export/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(startPayload()),
      });
      let data = null;
      try { data = await res.json(); } catch (_) {}

      // 若目录在打开弹窗后被删除或移动，自动提示并引导重选一次。
      if (!res.ok && data && (data.code === 'dir_not_found' || data.code === 'dir_invalid' || data.code === 'dir_required')) {
        exportTargetDirValid = false;
        renderExportDirUI();
        toast(t('datatransfer.save_dir_invalid'));
        const picked = await pickExportDir();
        if (!picked) {
          updateExportOkState();
          return;
        }
        res = await coreFetch('/api/data-transfer/export/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(startPayload()),
        });
        data = null;
        try { data = await res.json(); } catch (_) {}
      }

      if (!res.ok || !data || !data.taskId) {
        throw new Error((data && data.error) || res.statusText);
      }

      enterExportProgressView(data.taskId, exportTargetDir);
      subscribeExportProgress(data.taskId);
    } catch (err) {
      toast(t('datatransfer.export_fail', { err: coreErrText(err) }));
      updateExportOkState();
    }
  }

  async function doImport() {
    if (!importFile || !importManifest) return;
    const confirmed = await openConfirm({
      text: t('datatransfer.import_confirm'),
      okText: t('datatransfer.btn_import_start'),
    });
    if (!confirmed) return;

    const modules = {};
    for (const grp of CONFIG_GROUPS) {
      modules[grp.key] = grp.items.some((it) => importSelectedItems.has(it.id));
    }
    for (const k of HIST_MODULES) {
      const el = $('dtImpMod_' + k);
      modules[k] = !!(el && !el.disabled && el.checked);
    }
    const opts = {
      modules,
      items: Array.from(importSelectedItems),
      historyBatchIds: modules.captureHistory ? Array.from(importSelectedBatches) : [],
    };
    setBusy(true, t('datatransfer.importing'));
    try {
      const fd = new FormData();
      fd.append('file', importFile);
      fd.append('options', JSON.stringify(opts));
      const res = await coreFetch('/api/data-transfer/import/apply', {
        method: 'POST',
        body: fd,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || res.statusText);
      if (typeof signalCrossWindowSync === 'function') signalCrossWindowSync();
      if (typeof refreshUIFromServer === 'function') refreshUIFromServer();
      const added = data.importedBatches || 0;
      toast(added > 0
        ? t('datatransfer.import_ok_batches', { n: added })
        : t('datatransfer.import_ok'));
      closeDlg();
    } catch (err) {
      toast(t('datatransfer.import_fail', { err: coreErrText(err) }));
    } finally {
      setBusy(false, t('datatransfer.btn_import_start'));
      updateImportOkState();
    }
  }

  function refreshExportTree() {
    if (!overview) return;
    renderConfigTree(
      $('dtExportTree'),
      overview.items || {},
      exportSelectedItems,
      exportExpandedGroups,
      t('datatransfer.not_configured'),
      () => { updateExportCfgSummary(); updateExportOkState(); },
      true,
    );
    updateExportCfgSummary();
    updateExportOkState();
  }

  function bindOnce() {
    const dlg = $(DLG_ID);
    if (!dlg || dlg.dataset.bound) return;
    dlg.dataset.bound = '1';

    const cancel = $('dtCancelBtn');
    const closeX = $('dtCloseBtn');
    const okBtn = $('dtOkBtn');
    const ovl = $(OVL_ID);
    if (cancel) {
      cancel.addEventListener('click', () => {
        if (exportActive) { cancelActiveExport(); return; }
        if (!busy) closeDlg();
      });
    }
    if (closeX) {
      closeX.addEventListener('click', () => {
        if (exportActive) { cancelActiveExport(); return; }
        if (!busy) closeDlg();
      });
    }
    if (ovl) {
      ovl.addEventListener('click', () => {
        if (!busy && !exportActive) closeDlg();
      });
    }
    if (okBtn) {
      okBtn.addEventListener('click', () => {
        if (busy || exportActive) return;
        if (mode === 'export') doExport();
        else doImport();
      });
    }

    const changeDirBtn = $('dtExportChangeDir');
    if (changeDirBtn) {
      changeDirBtn.addEventListener('click', () => {
        if (!busy && !exportActive) pickExportDir();
      });
    }

    const expSecrets = $('dtExpSecrets');
    if (expSecrets) {
      expSecrets.addEventListener('change', () => {
        refreshExportTree();
      });
    }

    const expCfgAll = $('dtExportCfgAll');
    if (expCfgAll) {
      expCfgAll.addEventListener('click', () => {
        if (!overview) return;
        const availMap = overview.items || {};
        for (const grp of CONFIG_GROUPS) {
          for (const it of grp.items) {
            if (isItemSelectable(availMap, it, true)) exportSelectedItems.add(it.id);
          }
        }
        refreshExportTree();
      });
    }
    const expCfgNone = $('dtExportCfgNone');
    if (expCfgNone) {
      expCfgNone.addEventListener('click', () => {
        if (!overview) return;
        exportSelectedItems.clear();
        refreshExportTree();
      });
    }

    const impAll = $('dtImportAll');
    if (impAll) {
      impAll.addEventListener('click', () => {
        if (!importManifest) return;
        for (const grp of CONFIG_GROUPS) {
          for (const it of grp.items) {
            if (getItemStatus(importAvailMap, it.id).available) importSelectedItems.add(it.id);
          }
        }
        renderConfigTree(
          $('dtImportTree'),
          importAvailMap,
          importSelectedItems,
          importExpandedGroups,
          t('datatransfer.not_in_bundle'),
          updateImportOkState,
          false,
        );
        HIST_MODULES.forEach((k) => {
          const el = $('dtImpMod_' + k);
          if (el && !el.disabled) el.checked = true;
        });
        importSelectedBatches = new Set();
        for (const b of (importManifest.historyBatches || [])) {
          if (!b.alreadyExists) importSelectedBatches.add(b.id);
        }
        renderImportBatchRows();
        updateImportOkState();
      });
    }
    const impNone = $('dtImportNone');
    if (impNone) {
      impNone.addEventListener('click', () => {
        if (!importManifest) return;
        importSelectedItems.clear();
        renderConfigTree(
          $('dtImportTree'),
          importAvailMap,
          importSelectedItems,
          importExpandedGroups,
          t('datatransfer.not_in_bundle'),
          updateImportOkState,
          false,
        );
        HIST_MODULES.forEach((k) => {
          const el = $('dtImpMod_' + k);
          if (el && !el.disabled) el.checked = false;
        });
        importSelectedBatches.clear();
        renderImportBatchRows();
        updateImportOkState();
      });
    }

    const expCap = $('dtExpCapHist');
    if (expCap) expCap.addEventListener('change', updateExportSummary);
    ['dtExpRestHist', 'dtExpGrpcHist', 'dtExpAiHist'].forEach((id) => {
      const el = $(id);
      if (el) el.addEventListener('change', updateExportOkState);
    });

    const search = $('dtExportBatchSearch');
    if (search) search.addEventListener('input', renderExportBatchRows);
    const selAll = $('dtExportSelAll');
    if (selAll) {
      selAll.addEventListener('click', () => {
        getFilteredExportBatches().forEach((b) => exportSelectedBatches.add(b.id));
        renderExportBatchRows();
      });
    }
    const selNone = $('dtExportSelNone');
    if (selNone) {
      selNone.addEventListener('click', () => {
        getFilteredExportBatches().forEach((b) => exportSelectedBatches.delete(b.id));
        renderExportBatchRows();
      });
    }

    const fileInput = $('dtImportFileInput');
    const dropZone = $('dtImportDrop');
    if (dropZone && fileInput) {
      dropZone.addEventListener('click', () => fileInput.click());
      dropZone.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropZone.classList.add('is-dragover');
      });
      dropZone.addEventListener('dragleave', () => dropZone.classList.remove('is-dragover'));
      dropZone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropZone.classList.remove('is-dragover');
        const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (f) inspectSelectedFile(f);
      });
      fileInput.addEventListener('change', () => {
        const f = fileInput.files && fileInput.files[0];
        if (f) inspectSelectedFile(f);
        fileInput.value = '';
      });
    }
  }

  async function openExport() {
    bindOnce();
    stopWarmPoll();
    if (exportActive) exitExportProgressView();
    mode = 'export';
    overview = null;
    exportSelectedItems.clear();
    exportExpandedGroups.clear();
    exportSelectedBatches.clear();
    exportTargetDir = typeof qingSavedir === 'function' ? qingSavedir() : '';
    exportTargetDirValid = exportTargetDir ? null : false;
    $('dtTitle').textContent = t('datatransfer.export_title');
    $('dtExportPane').hidden = false;
    if ($('dtExportProgressPane')) $('dtExportProgressPane').hidden = true;
    $('dtImportPane').hidden = true;
    const okBtn = $('dtOkBtn');
    const cancelBtn = $('dtCancelBtn');
    if (okBtn) {
      okBtn.hidden = false;
      okBtn.textContent = t('datatransfer.btn_export');
      setBtnDisabled(okBtn, true);
    }
    if (cancelBtn) {
      setBtnDisabled(cancelBtn, false);
      cancelBtn.textContent = t('common.cancel');
    }
    if ($('dtExpSecrets')) $('dtExpSecrets').checked = true;
    if ($('dtExpCapHist')) $('dtExpCapHist').checked = false;
    if ($('dtExpRestHist')) $('dtExpRestHist').checked = false;
    if ($('dtExpGrpcHist')) $('dtExpGrpcHist').checked = false;
    if ($('dtExpAiHist')) $('dtExpAiHist').checked = false;
    if ($('dtExportBatchSearch')) $('dtExportBatchSearch').value = '';
    if ($('dtExportTree')) $('dtExportTree').innerHTML = '';
    if ($('dtExportCfgSummary')) $('dtExportCfgSummary').textContent = '';
    if ($('dtExportSizeWarn')) $('dtExportSizeWarn').hidden = true;
    renderExportDirUI();

    const loadingEl = $('dtExportLoading');
    if (exportLoadTimer) {
      clearTimeout(exportLoadTimer);
      exportLoadTimer = null;
    }
    if (loadingEl) {
      loadingEl.hidden = true;
      loadingEl.textContent = t('datatransfer.loading_overview');
      exportLoadTimer = setTimeout(() => {
        if (mode === 'export' && !overview && loadingEl) {
          loadingEl.hidden = false;
        }
      }, 150);
    }
    showDlg();
    try {
      const ovUrl = exportTargetDir
        ? `/api/data-transfer/overview?targetDir=${encodeURIComponent(exportTargetDir)}`
        : '/api/data-transfer/overview';
      const res = await coreFetch(ovUrl);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || res.statusText);
      if (exportLoadTimer) {
        clearTimeout(exportLoadTimer);
        exportLoadTimer = null;
      }
      overview = data;
      if (exportTargetDir && typeof data.targetDirValid === 'boolean') {
        exportTargetDirValid = data.targetDirValid;
        renderExportDirUI();
      }
      const availMap = data.items || {};
      for (const grp of CONFIG_GROUPS) {
        for (const it of grp.items) {
          if (getItemStatus(availMap, it.id).available) exportSelectedItems.add(it.id);
        }
      }
      refreshExportTree();
      const c = data.counts || {};
      if ($('dtExpCapHistLabel')) {
        $('dtExpCapHistLabel').textContent = t('datatransfer.inc_cap_hist', { n: c.historyBatches || 0 });
      }
      if ($('dtExpRestHistLabel')) {
        $('dtExpRestHistLabel').textContent = t('datatransfer.inc_rest_hist', { n: c.restHistory || 0 });
      }
      if ($('dtExpGrpcHistLabel')) {
        $('dtExpGrpcHistLabel').textContent = t('datatransfer.inc_grpc_hist', { n: c.grpcHistory || 0 });
      }
      if ($('dtExpAiHistLabel')) {
        $('dtExpAiHistLabel').textContent = t('datatransfer.inc_ai_hist', { n: c.aiHistory || 0 });
      }
      renderExportBatchRows();
      if (loadingEl) loadingEl.hidden = true;
      updateExportOkState();
      if (data.warmingSizes) {
        scheduleWarmSizeRefresh();
      }
    } catch (err) {
      if (exportLoadTimer) {
        clearTimeout(exportLoadTimer);
        exportLoadTimer = null;
      }
      if (loadingEl) {
        loadingEl.hidden = false;
        loadingEl.textContent = t('datatransfer.overview_fail', { err: coreErrText(err) });
      }
      toast(t('datatransfer.overview_fail', { err: coreErrText(err) }));
    }
  }

  function openImport() {
    bindOnce();
    stopWarmPoll();
    if (exportActive) exitExportProgressView();
    mode = 'import';
    importFile = null;
    importManifest = null;
    importAvailMap = {};
    importSelectedItems.clear();
    importExpandedGroups.clear();
    importSelectedBatches.clear();
    $('dtTitle').textContent = t('datatransfer.import_title');
    $('dtExportPane').hidden = true;
    if ($('dtExportProgressPane')) $('dtExportProgressPane').hidden = true;
    $('dtImportPane').hidden = false;
    const okBtn = $('dtOkBtn');
    const cancelBtn = $('dtCancelBtn');
    if (okBtn) {
      okBtn.hidden = false;
      okBtn.textContent = t('datatransfer.btn_import_start');
    }
    if (cancelBtn) {
      setBtnDisabled(cancelBtn, false);
      cancelBtn.textContent = t('common.cancel');
    }
    const nameEl = $('dtImportFileName');
    if (nameEl) nameEl.textContent = t('datatransfer.pick_hint');
    renderImportManifest();
    showDlg();
  }

  return { openExport, openImport, close: closeDlg };
})();
