/* ============================================================
   会话切换：点一次必生效 + ≤100ms 出内容

   1) LRU 20 详情缓存 —— A→B→A 回切直接命中，0 网络 0 等待；
   2) 未命中时先用列表摘要即时占位，正文位置 120ms 后才淡入骨架条
      （快速连点不会一路闪骨架）；
   3) 请求带 AbortController + 序号闸门：旧请求立刻作废，晚到的结果绝不
      盖回新选中；接口失败/会话过期必须显式提示，不再静默停在上一屏。
   ============================================================ */
var DETAIL_CACHE_MAX = 20;
var _detCache = new Map();     // id -> flow（Map 保插入序，最旧的在最前）
var _detSeq = 0;               // 每次切换 +1；异步回调只认这个数
var _detCtl = null;            // 当前在飞的 AbortController
var _detSkTimer = 0;           // 骨架延迟计时器
var _detSumTimer = 0;          // 摘要占位延迟计时器（本地接口快，不铺你位）

function detCacheGet(id){
  id = flowRefKey(id);
  if(!_detCache.has(id)) return null;
  const v = _detCache.get(id);
  _detCache.delete(id); _detCache.set(id, v);    // 触达即刷新 LRU 位置
  return v;
}
// 将已按需拉回的正文缓存（?lite=1 补拉结果）继承到同会话新快照上，
// 避免缓存命中后服务端返回新的 ?lite=1 空壳把已加载的表单/大正文冲掉。
function detMergeLoadedBody(prev, next){
  if(!prev || !next || prev === next) return next;
  if(prev.pending || next.pending) return next;
  const sameReqMeta = Number(prev.reqBodySize || 0) === Number(next.reqBodySize || 0)
    && String(prev.reqBodyFile || '') === String(next.reqBodyFile || '');
  if(sameReqMeta && (next.reqBodyLite || next.bodyLite) && !next._reqBodyLoaded){
    if(prev._reqBodyLoaded){
      if(prev._reqBytes instanceof Uint8Array) next._reqBytes = prev._reqBytes;
      if(prev.reqBody) next.reqBody = prev.reqBody;
      next._reqBodyLoaded = true;
      if(prev._largeReqRawLoaded) next._largeReqRawLoaded = true;
      next._reqBodyLoadErr = '';
      next._planReq = null; next._qdPlanReq = null; next._mpPartsReq = null;
    } else if(prev._reqBodyLoading && prev._reqBodyPromise){
      next._reqBodyPromise = prev._reqBodyPromise;
      next._reqBodyLoading = true;
    }
  }
  const sameRespMeta = Number(prev.respBodySize || 0) === Number(next.respBodySize || 0)
    && String(prev.respBodyFile || '') === String(next.respBodyFile || '')
    && Number(prev.respRev || 0) === Number(next.respRev || 0);
  if(sameRespMeta && (next.respBodyLite || next.bodyLite) && !next._respBodyLoaded){
    if(prev._respBodyLoaded){
      if(prev._respBytes instanceof Uint8Array) next._respBytes = prev._respBytes;
      if(prev.respBody) next.respBody = prev.respBody;
      next._respBodyLoaded = true;
      if(prev._respBytesLoaded) next._respBytesLoaded = true;
      if(prev._largeBodyLoaded) next._largeBodyLoaded = true;
      if(prev._largeRawLoaded) next._largeRawLoaded = true;
      next._respBodyLoadErr = '';
      next._planResp = null; next._qdPlanResp = null;
    } else if(prev._respBodyLoading && prev._respBodyPromise){
      next._respBodyPromise = prev._respBodyPromise;
      next._respBodyLoading = true;
    }
  }
  return next;
}

// 按会话逻辑键（id + source）比对当前详情对象，避免服务端同指纹新快照替换引用后丢弃在飞异步回调。
function isCurrentDetailFlow(f){
  const cur = state._detailCache;
  if(!cur || !f) return false;
  if(cur === f) return true;
  return flowRefKey(cur.id, flowSource(cur)) === flowRefKey(f.id, flowSource(f));
}

function syncLoadedBodyToTarget(src, target, side){
  if(!src || !target || src === target) return target || src;
  if(!side || side === 'req'){
    if(src._reqBodyLoaded){
      if(src._reqBytes instanceof Uint8Array) target._reqBytes = src._reqBytes;
      if(src.reqBody) target.reqBody = src.reqBody;
      if(!target.reqBodySize && src.reqBodySize) target.reqBodySize = src.reqBodySize;
      target._reqBodyLoaded = true;
      if(src._largeReqRawLoaded) target._largeReqRawLoaded = true;
      target._reqBodyLoadErr = '';
      target._planReq = null; target._qdPlanReq = null; target._mpPartsReq = null;
    } else if(src._largeReqRawLoaded){
      if(src.reqBody) target.reqBody = src.reqBody;
      target._largeReqRawLoaded = true;
    } else if(src._reqBodyLoadErr){
      target._reqBodyLoadErr = src._reqBodyLoadErr;
    }
    target._reqBodyLoading = !!src._reqBodyLoading;
    if(!src._reqBodyLoading) target._reqBodyPromise = null;
  }
  if(!side || side === 'resp'){
    if(src._respBodyLoaded){
      if(src._respBytes instanceof Uint8Array) target._respBytes = src._respBytes;
      if(src.respBody) target.respBody = src.respBody;
      if(!target.respBodySize && src.respBodySize) target.respBodySize = src.respBodySize;
      target._respBodyLoaded = true;
      if(src._respBytesLoaded) target._respBytesLoaded = true;
      if(src._largeBodyLoaded) target._largeBodyLoaded = true;
      if(src._largeRawLoaded) target._largeRawLoaded = true;
      target._respBodyLoadErr = '';
      target._planResp = null; target._qdPlanResp = null;
    } else if(src._largeBodyLoaded || src._largeRawLoaded){
      if(src.respBody) target.respBody = src.respBody;
      if(src._largeBodyLoaded) target._largeBodyLoaded = true;
      if(src._largeRawLoaded) target._largeRawLoaded = true;
    } else if(src._respBodyLoadErr){
      target._respBodyLoadErr = src._respBodyLoadErr;
    }
    target._respBodyLoading = !!src._respBodyLoading;
    if(!src._respBodyLoading) target._respBodyPromise = null;
  }
  return target;
}

function syncLoadedBodyToCache(src, side){
  if(!src || !src.id) return;
  const key = flowRefKey(src.id, flowSource(src));
  const cached = _detCache.get(key);
  if(cached && cached !== src){
    syncLoadedBodyToTarget(src, cached, side);
  }
  if(isCurrentDetailFlow(src) && state._detailCache !== src){
    syncLoadedBodyToTarget(src, state._detailCache, side);
  }
}

function resolveCurrentDetailFlow(f, side){
  if(!isCurrentDetailFlow(f)) return null;
  return syncLoadedBodyToTarget(f, state._detailCache, side);
}

function detCachePut(f){
  if(!f || !f.id) return;
  const key = flowRefKey(f.id, flowSource(f));
  const prev = _detCache.get(key);
  if(prev && prev !== f) detMergeLoadedBody(prev, f);
  _detCache.delete(key); _detCache.set(key, f);
  while(_detCache.size > DETAIL_CACHE_MAX) _detCache.delete(_detCache.keys().next().value);
}
function detCacheClear(){
  _detCache.clear();
  if(typeof detBodyCacheClear === 'function') detBodyCacheClear();
}

// 摘要行：切换瞬间就能画出来的全部信息（列表里本来就有，不用等接口）
function detSummaryLine(f){
  if(!f) return '';
  const url = String(flowURL(f) || f.url || '');
  const code = f.statusCode
    ? `<span class="detsk-code ${statusClass(f.statusCode)}">${f.statusCode}</span>` : '';
  const bits = [];
  if(!f.pending && f.durationMs != null) bits.push(fmtDur(f.durationMs));
  if(f.reqSize != null || f.respSize != null) bits.push((f.reqSize||0) + ' B → ' + (f.respSize||0) + ' B');
  return `<div class="detsk-head">`
    + `<span class="detsk-method method-${esc(f.method || 'GET')}">${esc(f.method || 'GET')}</span>`
    + `<span class="detsk-url">${typeof renderHighlightUrlHtml === 'function' ? renderHighlightUrlHtml(url) : esc(url)}</span>`
    + code
    + `<span class="detsk-meta">${esc(bits.join(' · '))}</span>`
    + `</div>`;
}
function detSkBars(n){
  const w = ['w80','w100','w60','w45','w100','w30','w80','w60','w100','w45'];
  let h = '<div class="detsk detsk-fade">';
  for(let i=0;i<n;i++) h += `<div class="sk-bar ${w[i % w.length]}"></div>`;
  return h + '</div>';
}
// 0ms：摘要占位（正文先空着，避免闪）
function renderDetailPending(f){
  renderRespOverlay(f);
  $('#reqBody').innerHTML = detSummaryLine(f);
  $('#respBody').innerHTML = '';
  kvPruneDetached();
}
// 120ms 后仍未回来：正文位置淡入骨架条
function renderDetailSkeleton(f){
  $('#reqBody').innerHTML = detSummaryLine(f) + detSkBars(7);
  $('#respBody').innerHTML = detSkBars(5);
  kvPruneDetached();
}

var _detBodyPaintRaf = 0;
var _detBodyPaintGen = 0;
var _detLastStoredRef = '';

function detFlowFingerprint(f){
  if(!f) return '';
  return [
    String(f.id || ''),
    f.pending ? '1' : '0',
    String(f.statusCode || 0),
    String(f.reqSize || 0),
    String(f.respSize || 0),
    String(f.durationMs || 0),
    String(f.remark || ''),
    String(f.highlight || ''),
    String(f.error || ''),
    String((f.reqHeaders && f.reqHeaders.length) || 0),
    String((f.respHeaders && f.respHeaders.length) || 0),
    String((f.notes && f.notes.length) || 0),
    String((f.scriptLogs && f.scriptLogs.length) || 0),
    String((f.reqBody && f.reqBody.length) || 0),
    String((f.respBody && f.respBody.length) || 0),
    String((f._reqBytes && f._reqBytes.length) || 0),
    String((f._respBytes && f._respBytes.length) || 0),
    f.reqBodyLite ? '1' : '0',
    f.respBodyLite ? '1' : '0',
    f.reqBodyFile ? '1' : '0',
    f.respBodyFile ? '1' : '0',
    String(f.sseCount || 0),
    f.wsClosed ? '1' : '0'
  ].join('|');
}

// 把一份 flow 画进详情面板（缓存命中也走这里，保证状态一致）
function detPaintDetail(f, opts){
  opts = opts || {};
  const restoreDetailFocus = window.BODYCTX && BODYCTX.captureRepaintFocus(f);
  rememberFlowSource(f);
  state._detailCache = f;
  if(_detailViewFlowId !== flowRefKey(f.id, flowSource(f))){
    _detailViewFlowId = flowRefKey(f.id, flowSource(f));
    closeDetStatusPopover();
  }
  if(_detBodyPaintRaf){ cancelAnimationFrame(_detBodyPaintRaf); _detBodyPaintRaf = 0; }
  const paintGen = ++_detBodyPaintGen;
  // 让「独立详情窗口」跟随主窗口的选中会话：值相同不触发它重载
  // 主窗口在选择时交接；独立窗口不回写。
  if(!state.detailOpen) return;
  try{
    $('#reqTabs').hidden = false;
    $('#respTabs').hidden = false;
    // 由随后的 syncSubTabCounts 与 renderDetailBody 统一同步滑块与工具条，避免同一切换触发多次连锁回流。
    applyTabVisibility({ skipToolbar: true, skipIndicator: true });
    syncSubTabCounts(f);
    if(!opts.pending) detMarkActiveTabsSeen(f);
    renderDetailStatus(f, opts);
    // 正文渲染要先取消延时占位，否则占位会把正文盖掉
    if(!opts.pending){
      if(_detSkTimer){ clearTimeout(_detSkTimer); _detSkTimer = 0; }
      if(_detSumTimer){ clearTimeout(_detSumTimer); _detSumTimer = 0; }
    }
    if(opts.pending){
      renderDetailPending(f);
      if(_detSkTimer) clearTimeout(_detSkTimer);
      const mySeq = _detSeq, myId = f.id;
      _detSkTimer = setTimeout(()=>{
        _detSkTimer = 0;
        if(mySeq === _detSeq && state.selectedId === myId) renderDetailSkeleton(state._detailCache);
      }, 120);
      return;
    }
    const targetKey = flowRefKey(f.id, flowSource(f));
    const isSameDetailTarget = () => {
      const cur = state._detailCache;
      return !!(cur && flowRefKey(cur.id, flowSource(cur)) === targetKey);
    };
    const finishBody = (targetFlow) => {
      const activeFlow = targetFlow || f;
      try{
        renderDetailBody(activeFlow);
        if(restoreDetailFocus) restoreDetailFocus();
        if(opts.warn){
          // 显式反馈：接口加载失败时在请求侧保留提示，非请求体页签下同时轻吐司提示
          if(state.reqTab !== 'body' && typeof toast === 'function') toast(opts.warn);
        }
        // 详情面板已打开并在展示该会话 → 触发「查看后自动已阅」
        markViewedReadIfAuto(activeFlow);
      }catch(e){
        try{ setDetailEmpty(QI18N.t('ds.render_fail', { msg: (e && e.message) || e })); }catch(_e){}
      }
    };
    // 点击触发路径将正文渲染调度到首帧 Paint 之后（双 rAF），确保列表行 .sel 强调色与页签滑块先完成上屏，
    // 消除按下态中性灰（:active:hover）在点击大体积会话时的粘滞感。
    // 守卫按 flowRefKey 校验而非对象引用相等：本机详情接口可能先于 rAF 返回并替换同指纹快照，仍应继续绘制最新快照而非静默丢弃。
    if(opts.deferBody && typeof requestAnimationFrame === 'function'){
      const justOpened = !!(window._detJustOpenedAt && (performance.now() - window._detJustOpenedAt) < 120);
      const inClickFrame = justOpened || (_detClickAt > 0 && (performance.now() - _detClickAt) < 32);
      const runBody = () => {
        _detBodyPaintRaf = 0;
        if(paintGen !== _detBodyPaintGen || !state.detailOpen || !isSameDetailTarget()) return;
        finishBody(state._detailCache || f);
      };
      if(inClickFrame){
        _detBodyPaintRaf = requestAnimationFrame(() => {
          if(paintGen !== _detBodyPaintGen || !state.detailOpen || !isSameDetailTarget()){ _detBodyPaintRaf = 0; return; }
          _detBodyPaintRaf = requestAnimationFrame(runBody);
        });
      } else {
        _detBodyPaintRaf = requestAnimationFrame(runBody);
      }
      return;
    }
    finishBody(f);
  }catch(e){
    // 渲染异常同样要看得见（旧实现裸奔 ⇒ 面板停在上一屏且零提示）
    try{ setDetailEmpty(QI18N.t('ds.render_fail', { msg: (e && e.message) || e })); }catch(_e){}
  }
}

let _detLastSwitchAt = 0;
let _detFetchDelayTimer = 0;
let _detClickAt = 0;
let _detStoreTimer = 0;
let _detPendingStore = null;
function scheduleDetailRefStore(refPayload, reqId){
  _detPendingStore = { refPayload, reqId: String(reqId) };
  if(_detStoreTimer) return;
  _detStoreTimer = setTimeout(() => {
    _detStoreTimer = 0;
    const job = _detPendingStore;
    _detPendingStore = null;
    if(!job) return;
    try{
      localStorage.setItem(DETAIL_REF_KEY, job.refPayload);
      localStorage.setItem(DETAIL_FLOW_KEY, job.reqId);
    }catch(e){}
  }, 0);
}

async function renderDetail(){
  if(!state.selectedId){
    // 取消到空（Ctrl+点掉最后一条）：只撤高亮，详情面板内容与缓存都保持不动
    //
    return;
  }
  const reqId = state.selectedId;
  const source = currentBatchId(), refKey = flowRefKey(reqId, source);
  const nowTs = performance.now();
  _detClickAt = nowTs;
  if(!DETAIL_WIN){
    const refPayload = JSON.stringify({id:String(reqId), batch:source});
    if(refPayload !== _detLastStoredRef){
      _detLastStoredRef = refPayload;
      scheduleDetailRefStore(refPayload, reqId);
    }
  }
  const seq = ++_detSeq;
  if(_detSkTimer){ clearTimeout(_detSkTimer); _detSkTimer = 0; }
  if(_detSumTimer){ clearTimeout(_detSumTimer); _detSumTimer = 0; }
  if(_detFetchDelayTimer){ clearTimeout(_detFetchDelayTimer); _detFetchDelayTimer = 0; }
  if(_detCtl){ try{ _detCtl.abort(); }catch(e){} _detCtl = null; }
  if(typeof abortDetailBodyFetches === 'function') abortDetailBodyFetches(refKey);
  if(typeof cancelBodyPrefetch === 'function') cancelBodyPrefetch();

  const rapidSwitch = (nowTs - _detLastSwitchAt) < 55;
  _detLastSwitchAt = nowTs;

  const cached = detCacheGet(reqId);
  if(cached && typeof detHydrateCachedBody === 'function') detHydrateCachedBody(cached);
  // 缓存命中就不必再扫一遍列表；未命中优先走 O(1) 虚拟行索引，避免 5 万条全表线性扫描。
  let summary = null;
  if(!cached){
    let found = null;
    if(typeof virtIdxOf === 'function'){
      const vi = virtIdxOf(reqId);
      if(vi >= 0 && _virt && _virt.rows && _virt.rows[vi] && _virt.rows[vi].id === reqId) found = _virt.rows[vi];
    }
    if(!found) found = activeFlows().find(x => x.id === reqId);
    summary = rememberFlowSource(found, source);
  }

  // 命中缓存：当帧先完成选中高亮与页签头更新，正文延后一帧绘制以消除点击当帧卡顿。
  // 未命中缓存但有列表摘要：0ms 立即用已知信息渲染轻区（历史批次直接秒显头与 Cookie；实时先秒显总览基础与 Query）。
  const cachedFp = cached ? detFlowFingerprint(cached) : '';
  const paintedCached = !!(state.detailOpen && cached);
  if(paintedCached){
    detPaintDetail(cached, { pending: false, deferBody: true });
    if(typeof scheduleBodyPrefetch === 'function') scheduleBodyPrefetch(cached);
  } else if(state.detailOpen && summary){
    const hasSummaryHeaders = (Array.isArray(summary.reqHeaders) && summary.reqHeaders.length > 0)
      || (Array.isArray(summary.respHeaders) && summary.respHeaders.length > 0)
      || (Number(summary.reqHeadersSize || 0) === 0 && Number(summary.respHeadersSize || 0) === 0 && typeof isBatchTab === 'function' && isBatchTab());
    const snap = Object.assign({}, summary, {
      _fromSummary: true,
      _metaLoading: !hasSummaryHeaders && !!state.coreOnline,
      reqBodyLite: Number(summary.reqBodySize || 0) > 0,
      respBodyLite: !summary.pending && Number(summary.respBodySize || summary.respSize || 0) > 0
    });
    if(typeof detHydrateCachedBody === 'function') detHydrateCachedBody(snap);
    detPaintDetail(snap, { pending: false, fromSummary: true });
  }


  if(!state.coreOnline){
    // 内核离线：只能用列表摘要，保持原有「离线不报错」的克制
    if(!cached && summary) detPaintDetail(summary, { pending: false });
    if(!cached && !summary) state._detailCache = null;
    return;
  }

  // 连续快速按方向键切换时，对未命中的网络详情拉取做 35ms 微合并，避免瞬间并发几十次请求并反复中断重绘。
  if(rapidSwitch && !cached){
    const passed = await new Promise(resolve => {
      _detFetchDelayTimer = setTimeout(() => { _detFetchDelayTimer = 0; resolve(true); }, 35);
    });
    if(!passed || seq !== _detSeq || reqId !== state.selectedId || refKey !== flowRefKey(state.selectedId)) return;
  }

  const ctl = new AbortController();
  _detCtl = ctl;
  let f = null, err = '';
  try{
    const res = await fetch(flowApiBase(reqId, source) + (bodyLiteWanted(cached || summary) ? '?lite=1' : ''),
                            { signal: ctl.signal });
    if(seq !== _detSeq || reqId !== state.selectedId || refKey !== flowRefKey(state.selectedId)) return;
    if(!res.ok) err = 'HTTP ' + res.status;
    else f = await res.json();
  }catch(e){
    if(e && (e.name === 'AbortError' || e.code === 20)) return;   // 已被新的一次切换取代
    err = (e && e.message) ? e.message : QI18N.t('ds.net_err');
  }
  if(seq !== _detSeq || reqId !== state.selectedId || refKey !== flowRefKey(state.selectedId)) return;
  if(_detSkTimer){ clearTimeout(_detSkTimer); _detSkTimer = 0; }
  if(_detSumTimer){ clearTimeout(_detSumTimer); _detSumTimer = 0; }
  _detCtl = null;

  if(!f){
    {
      const fallback = cached || summary;
      if(fallback){
        // 有摘要就先把摘要留在屏上，并把失败原因写出来
        detPaintDetail(fallback, { pending: false, warn: QI18N.t('ds.load_fail', { msg: err || QI18N.t('fa.unknown_error') }) });
      } else if(state.detailOpen){
        setDetailEmpty(isBatchTab() ? QI18N.t('ds.not_in_batch') : QI18N.t('ds.expired'));
      }
    }
    if(!cached && !summary) state._detailCache = null;
    return;
  }
  rememberFlowSource(f, source);
  if(typeof detHydrateCachedBody === 'function') detHydrateCachedBody(f);
  detCachePut(f);
  // 仅当本次调用已基于缓存进入绘制（含排队中的延迟帧）且服务端返回的已完成快照与缓存指纹完全一致时，才跳过重复全量重绘。
  // 已结束/历史批次的 SSE 与已关闭/历史批次的 WS 同样满足快照定格条件，避免回切重复重绘大详情。
  const batchNow = (typeof isBatchTab === 'function') && isBatchTab();
  const streamSettled = (!f.isWebSocket || !!f.wsClosed || batchNow) && (!f.isSSE || !f.pending || batchNow);
  if(paintedCached && state.detailOpen && !cached.pending && !f.pending && streamSettled && cachedFp === detFlowFingerprint(f)){
    if(state._detailCache === cached) state._detailCache = f;
    if(typeof scheduleBodyPrefetch === 'function') scheduleBodyPrefetch(f);
    return;
  }
  // 详情已开时始终经 deferBody 交由 rAF 分帧绘制（首帧窗口内双 rAF 保 .sel 先上屏，逾窗后单 rAF 切分任务不阻塞后续点击）。
  detPaintDetail(f, { pending: false, deferBody: !!state.detailOpen, prevFromSummary: !paintedCached });
  if(typeof scheduleBodyPrefetch === 'function') scheduleBodyPrefetch(f);
}



// 详情运行提示按内容归属分流：
// · 请求体 / 响应体自身完整度与正文加载失败 → 对应正文工具栏右侧紧凑胶囊 + 点击浮层（不常驻挤压正文）
// · 所有运行提醒（脚本失败、二级代理回退、上游超时、TLS/SNI 放行、旧连接重试、QUIC 阻断、弱网命中、WS 异常等）→ 按归属拆侧归入「提醒」页签
// · 仅存在 err 或 warn 级别提醒时点亮页签红点，纯 info 静默不亮
var DET_SEEN = new Map();          // flowId → { 'req:console' / 'resp:console' / 'resp:body' / 'req:body' / 'resp:intercept' }
var DET_SEEN_MAX = 2000;
const _detStatusModels = { req: null, resp: null };
let _detStatusPopSide = '';
let _detStatusPopLayerBound = false;

function detSeenClear(){ DET_SEEN.clear(); }

function detSeenSet(id){
  const k = String(id || '');
  if(!DET_SEEN.has(k)){
    if(DET_SEEN.size >= DET_SEEN_MAX){
      const oldest = DET_SEEN.keys().next().value;
      if(oldest !== undefined) DET_SEEN.delete(oldest);
    }
    DET_SEEN.set(k, {});
  }
  return DET_SEEN.get(k);
}
function detMarkSeen(id, key){ if(id && key) detSeenSet(id)[key] = 1; }
function detHasDot(id, key){ return !!id && !detSeenSet(id)[key]; }

// 进入或展开会话详情时，当前已经激活在屏幕上的页签自动记为已读，避免看着该页签却仍残留未读红点
function detMarkActiveTabsSeen(f){
  if(!f || !f.id || f.pending || !state.detailOpen) return;
  if(state.reqTab === 'body') detMarkSeen(f.id, 'req:body');
  if(state.reqTab === 'console') detMarkSeen(f.id, 'req:console');
  if(state.respTab === 'body') detMarkSeen(f.id, 'resp:body');
  if(state.respTab === 'console') detMarkSeen(f.id, 'resp:console');
  if(state.respTab === 'intercept') detMarkSeen(f.id, 'resp:intercept');
}

// 页签上的小圆点（有则挂、无则摘）
function detDot(tabSel, on){
  const el = document.querySelector(tabSel);
  if(!el) return;
  let d = el.querySelector('.ndot');
  if(on){ if(!d){ d = document.createElement('span'); d.className = 'ndot'; el.appendChild(d); } }
  else if(d && d.parentNode) d.parentNode.removeChild(d);
}

// 页签被点开 → 记已读并重画圆点（请求/响应两侧「提醒」独立消点）
function detMarkTabSeen(side, tab){
  const f = state._detailCache;
  if(!f) return;
  if(side === 'req'){
    if(tab === 'body') detMarkSeen(f.id, 'req:body');
    if(tab === 'console') detMarkSeen(f.id, 'req:console');
  } else {
    if(tab === 'body') detMarkSeen(f.id, 'resp:body');
    if(tab === 'intercept') detMarkSeen(f.id, 'resp:intercept');
    if(tab === 'console') detMarkSeen(f.id, 'resp:console');
  }
  renderDetailStatus(f);
}

function detPlainTextFromHtml(html){
  const tmp = document.createElement('div');
  tmp.innerHTML = String(html || '');
  return (tmp.textContent || '').replace(/\s+/g, ' ').trim();
}

function detChipLabelForKind(kind, count){
  if(count > 1) return QI18N.t('ds.chip_multi', { n: count });
  switch(kind){
    case 'spool_fail': return QI18N.t('ds.chip_spool_fail');
    case 'evicted': return QI18N.t('ds.chip_evicted');
    case 'omitted': return QI18N.t('ds.chip_omitted');
    case 'truncated': return QI18N.t('ds.chip_truncated');
    case 'load_fail': return QI18N.t('ds.chip_load_fail');
    case 'rule_skipped': return QI18N.t('ds.chip_rule_skipped');
    default: return QI18N.t('ds.chip_multi', { n: count || 1 });
  }
}

function buildSideBodyStatus(side, f, opts){
  if(!f) return null;
  const items = [];
  let lvl = '';
  let primaryKind = '';
  let fileActions = false;
  const bumpLvl = (next) => {
    if(next === 'err') lvl = 'err';
    else if(next === 'warn' && lvl !== 'err') lvl = 'warn';
  };
  if(side === 'resp'){
    const info = bodyCompletenessInfo(f);
    if(info){
      bumpLvl(info.lvl || 'warn');
      primaryKind = info.kind || 'truncated';
      if(info.file) fileActions = true;
      const html = info.html + (info.sub ? '<span class="s-sub">' + esc(info.sub) + '</span>' : '');
      items.push({ lvl: info.lvl || 'warn', html: html, text: detPlainTextFromHtml(html) });
    }
  } else {
    if(!f.pending && !f.isWebSocket && f.reqTruncated && !(f.reqBodyFile && !f.reqBodyFileCapped)){
      bumpLvl('warn');
      primaryKind = 'truncated';
      const html = QI18N.t('ds.req_trunc_head', { kept: esc(fmtSize(Number(f.reqBodyKept || 0))), total: esc(fmtSize(Number(f.reqBodySize || 0))) }) +
        (f.reqBodyFile ? esc(QI18N.t('ds.req_trunc_file')) : esc(QI18N.t('ds.req_trunc_mem')));
      items.push({ lvl: 'warn', html: html, text: detPlainTextFromHtml(html) });
    }
    if(opts && opts.warn){
      const wl = opts.warnLvl || 'warn';
      bumpLvl(wl);
      if(!primaryKind) primaryKind = 'load_fail';
      items.push({ lvl: wl, html: esc(opts.warn), text: String(opts.warn) });
    }
  }
  if(!items.length) return null;
  const chipLabel = detChipLabelForKind(primaryKind, items.length);
  const tipText = items.map(it => it.text).filter(Boolean).join('\n');
  return {
    side: side,
    flowId: String(f.id || ''),
    lvl: lvl || 'warn',
    chipLabel: chipLabel,
    tipText: tipText,
    items: items,
    fileActions: fileActions
  };
}

function detHasBodyStatus(side){
  return !!_detStatusModels[side === 'req' ? 'req' : 'resp'];
}

function syncDetStatusChipVis(side){
  const s = side === 'req' ? 'req' : 'resp';
  const chip = document.getElementById(s === 'req' ? 'reqStatusChip' : 'respStatusChip');
  if(!chip) return;
  const tab = s === 'req' ? state.reqTab : state.respTab;
  const show = tab === 'body' && !!_detStatusModels[s];
  chip.hidden = !show;
  if(!show && _detStatusPopSide === s) closeDetStatusPopover();
}

function closeDetStatusPopover(){
  const pop = document.getElementById('qdStatusPopover');
  if(pop) pop.classList.remove('show');
  ['reqStatusChip', 'respStatusChip'].forEach(id => {
    const btn = document.getElementById(id);
    if(btn){
      btn.classList.remove('active');
      btn.setAttribute('aria-expanded', 'false');
    }
  });
  _detStatusPopSide = '';
}

function ensureDetStatusPopover(){
  let pop = document.getElementById('qdStatusPopover');
  if(!pop){
    pop = document.createElement('div');
    pop.id = 'qdStatusPopover';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('data-sel-scope', 'det-status-pop');
    document.body.appendChild(pop);
  }
  if(!_detStatusPopLayerBound && window.LAYER && typeof LAYER.reg === 'function'){
    _detStatusPopLayerBound = true;
    LAYER.reg({
      id: 'qdStatusPopover',
      els: [() => document.getElementById('qdStatusPopover')],
      anchors: [() => document.getElementById('reqStatusChip'), () => document.getElementById('respStatusChip')],
      close: closeDetStatusPopover
    });
  }
  return pop;
}

function openDetStatusPopover(side, anchor){
  const s = side === 'req' ? 'req' : 'resp';
  const model = _detStatusModels[s];
  if(!model || !anchor){ closeDetStatusPopover(); return; }
  if(_detStatusPopSide === s){
    const existing = document.getElementById('qdStatusPopover');
    if(existing && existing.classList.contains('show')){ closeDetStatusPopover(); return; }
  }
  const pop = ensureDetStatusPopover();
  const title = QI18N.t(s === 'req' ? 'ds.pop_req_title' : 'ds.pop_resp_title');
  const iconName = model.lvl === 'err' ? 'ic_state_error' : 'ic_warning';
  const listHtml = model.items.map(it =>
    `<div class="qd-st-item ${esc(it.lvl)}"><span class="qd-st-dot"></span><div class="qd-st-item-body">${it.html}</div></div>`
  ).join('');
  let footBtns = '';
  if(model.fileActions){
    footBtns += `<button type="button" class="btn sm primary" data-body-act="save" data-body-id="${esc(model.flowId)}">${esc(QI18N.t('dp.save_as_btn'))}</button>`
      + `<button type="button" class="btn sm" data-body-act="hex" data-body-id="${esc(model.flowId)}">${esc(QI18N.t('ds.hex_btn'))}</button>`;
  }
  pop.setAttribute('aria-label', title);
  pop.innerHTML =
    `<div class="qd-st-head">` +
      `<span class="qd-st-title ${esc(model.lvl)}">${qSvg(iconName, 'qd-st-ico')}<span>${esc(title)}</span></span>` +
      `<span class="qd-st-head-acts">` +
        `<button type="button" class="qd-ip-close" data-st-act="copy" data-tip="${esc(QI18N.t('common.copy'))}" data-tip-always="1">${qSvg('ic_action_copy')}</button>` +
        `<button type="button" class="qd-ip-close" data-st-act="close" data-tip="${esc(QI18N.t('common.close'))}" data-tip-always="1">${qSvg('ic_close')}</button>` +
      `</span>` +
    `</div>` +
    `<div class="qd-st-body">${listHtml}</div>` +
    (footBtns ? `<div class="qd-st-foot">${footBtns}</div>` : '');

  pop.classList.add('show');
  _detStatusPopSide = s;
  ['reqStatusChip', 'respStatusChip'].forEach(id => {
    const btn = document.getElementById(id);
    if(!btn) return;
    const active = (id === (s === 'req' ? 'reqStatusChip' : 'respStatusChip'));
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-expanded', active ? 'true' : 'false');
  });

  const rect = anchor.getBoundingClientRect();
  const pw = pop.offsetWidth || 360;
  const x = Math.max(8, rect.right - pw);
  const y = rect.bottom + 6;
  if(window.QUI && typeof QUI.placeMenu === 'function'){
    QUI.placeMenu(pop, x, y, 8);
  } else {
    pop.style.left = Math.min(x, Math.max(8, window.innerWidth - pw - 8)) + 'px';
    pop.style.top = Math.min(y, Math.max(8, window.innerHeight - (pop.offsetHeight || 160) - 8)) + 'px';
  }
  if(window.LAYER && typeof LAYER.sync === 'function') LAYER.sync();
}

function renderStatusChip(side, model){
  const s = side === 'req' ? 'req' : 'resp';
  const chip = document.getElementById(s === 'req' ? 'reqStatusChip' : 'respStatusChip');
  if(!chip) return;
  if(!model){
    chip.hidden = true;
    chip.className = 'qd-status-chip';
    chip.innerHTML = '';
    chip.removeAttribute('data-tip');
    chip.removeAttribute('data-tip-always');
    chip.setAttribute('aria-expanded', 'false');
    if(_detStatusPopSide === s) closeDetStatusPopover();
    return;
  }
  const iconName = model.lvl === 'err' ? 'ic_state_error' : 'ic_warning';
  chip.className = 'qd-status-chip ' + model.lvl + (_detStatusPopSide === s ? ' active' : '');
  chip.innerHTML = qSvg(iconName, 'qd-sc-ico') + '<span class="qd-sc-txt">' + esc(model.chipLabel) + '</span>';
  chip.setAttribute('data-tip', model.tipText);
  chip.setAttribute('data-tip-always', '1');
  chip.onclick = (e) => {
    e.stopPropagation();
    openDetStatusPopover(s, chip);
  };
  syncDetStatusChipVis(s);
}

// 详情状态胶囊 + 页签圆点：正文完整度告警收口进工具栏胶囊，运行提醒按归属拆侧并仅对 err/warn 亮红点
function renderDetailStatus(f, opts){
  const id = f && f.id;
  _detStatusModels.resp = buildSideBodyStatus('resp', f, opts);
  _detStatusModels.req = buildSideBodyStatus('req', f, opts);

  // 清除旧的常驻状态条内容，不再挤压正文高度
  const respBar = document.querySelector('#respBodyStatus');
  if(respBar){
    respBar.className = 'det-status';
    respBar.innerHTML = '';
    respBar.removeAttribute('data-on');
  }
  const reqBar = document.querySelector('#reqBodyStatus');
  if(reqBar){
    reqBar.className = 'det-status';
    reqBar.innerHTML = '';
    reqBar.removeAttribute('data-on');
  }

  renderStatusChip('resp', _detStatusModels.resp);
  renderStatusChip('req', _detStatusModels.req);
  if(window._QDetail && typeof window._QDetail.syncAutoBypassChip === 'function'){
    window._QDetail.syncAutoBypassChip(f);
  }

  const hasReqConsoleAlert = (typeof flowConsoleHasWarnOrErr === 'function')
    ? flowConsoleHasWarnOrErr(f, 'req')
    : ((typeof flowAlertsBySide === 'function') ? flowAlertsBySide(f, 'req').some(it => it.level === 'err' || it.level === 'warn') : false);
  const hasRespConsoleAlert = (typeof flowConsoleHasWarnOrErr === 'function')
    ? flowConsoleHasWarnOrErr(f, 'resp')
    : ((typeof flowAlertsBySide === 'function') ? flowAlertsBySide(f, 'resp').some(it => it.level === 'err' || it.level === 'warn') : false);

  detDot('#reqTabs .subtab[data-rtab="console"]', hasReqConsoleAlert && detHasDot(id, 'req:console'));
  detDot('#respTabs .subtab[data-stab="console"]', hasRespConsoleAlert && detHasDot(id, 'resp:console'));
  detDot('#respTabs .subtab[data-stab="ws"]', false);
  detDot('#respTabs .subtab[data-stab="body"]', !!_detStatusModels.resp && detHasDot(id, 'resp:body'));
  detDot('#reqTabs .subtab[data-rtab="body"]', !!_detStatusModels.req && detHasDot(id, 'req:body'));
}

// 正文保留情况。
// 为什么必须显式告诉用户：内存副本有 512KB 上限，过去半截正文与完整正文长得一模一样 ——
// 用户会把「记录不完整」当成「工具没抓到」。按后端下发的三个字段如实分档：
// respBodyFile → 完整字节已落盘（可另存为 / 十六进制）
// respBodyOmitted → 压根没保留（类型 / 体积 / 落盘失败 / 文件被清理）
// respBodyKept<总量 → 只保留了前一段
// 返回 { lvl:'ok|warn|err', html, sub?, file? }；无话可说返回 null（不占位）。
function bodyCompletenessInfo(f){
  if(!f || f.pending) return null;
  if(f.statusCode === 101 || f.isWebSocket) return null;   // ws 会话的「正文」是消息，另有页签
  const total = Number(f.respBodySize || f.respSize || 0);
  if(!(total > 0)) return null;
  const kept = Number(f.respBodyKept || 0);
  const file = String(f.respBodyFile || '');
  const fileSize = Number(f.respBodyFileSize || 0);
  const omitted = String(f.respBodyOmitted || '');
  const rows = [];
  const row = function(txt){ rows.push(txt); };
  // （用户定板）：完整正文落盘属于正常态，不再用状态条提示；下面几档才是
  // 「数据可能不完整」的警告。需要原始字节时走「原始」页签的导出 / Hex 子视图。
  // ：撞「单文件上限」时文件只是前一段 —— 请求体与 WS 消息都有标记，响应侧此前漏了，
  // 用户会以为落盘文件就是全部。这里补同口径提示。
  if(file && f.respBodyFileCapped){
    return { lvl: 'warn', kind: 'truncated', file: file, html: QI18N.t('ds.resp_file_limit', { kept: esc(fmtSize(fileSize)), total: esc(fmtSize(total)) }) };
  }
  if(file){
    return null;
  }
  if(omitted === 'spool_evicted'){
    return { lvl: 'warn', kind: 'evicted', html: QI18N.t('ds.resp_evicted', { total: esc(fmtSize(total)) }) };
  } else if(omitted === 'binary_type'){
    return { lvl: 'warn', kind: 'omitted', html: QI18N.t('ds.resp_bin_omit', { ct: esc(String(f.respContentType || QI18N.t('fl.mime_binary'))), total: esc(fmtSize(total)) }) };
  } else if(omitted === 'too_large'){
    return { lvl: 'warn', kind: 'omitted', html: QI18N.t('ds.resp_large_omit', { total: esc(fmtSize(total)) }) };
  } else if(omitted === 'spool_failed'){
    return { lvl: 'err', kind: 'spool_fail', html: QI18N.t('ds.resp_spool_fail', { kept: esc(fmtSize(kept)), total: esc(fmtSize(total)) }) };
  } else if(kept > 0 && kept < total){
    return { lvl: 'warn', kind: 'truncated', html: QI18N.t('ds.resp_trunc_mem', { kept: esc(fmtSize(kept)), total: esc(fmtSize(total)) }) };
  }
  return null;
}
// 旧名保留（自验断言与外部调用仍在用）：只要展示文本
function bodyCompletenessHTML(f){
  const info = bodyCompletenessInfo(f);
  return info ? info.html : '';
}

// 「十六进制」按钮：按 Range 只取前 256KB，直接复用现有的 hex 渲染（不把整个文件读进内存）。
async function showBodyFileHex(id){
  const key = flowRefKey(id);
  try{
    const res = await fetch(flowApiBase(id) + '/body', { headers: { Range: 'bytes=0-262143' } });
    if(!res.ok){ toast(QI18N.t('df.read_raw_fail_cleaned')); return; }
    const buf = new Uint8Array(await res.arrayBuffer());
    if(key !== flowRefKey(state.selectedId)) return;
    const host = document.querySelector('#respBody');
    if(!host) return;
    host.innerHTML = '<div class="det-scroll"><div class="hex-view-inner">' + renderHexView(buf) + '</div>' +
      '<div class="u-muted-pad6">' + esc(QI18N.t('ds.raw_file_bytes', { n: Math.min(buf.length, 262144) })) + '</div></div>';
  }catch(err){ toast(QI18N.t('ds.read_raw_fail_msg', { msg: err && err.message || err })); }
}
window.bodyCompletenessHTML = bodyCompletenessHTML;   // 供自验断言直接调用

// 按钮走文档级委托：提示条每次渲染都会重建，逐个绑定必然漏绑。
// ⚠ e.target 可能不是 Element（断言里派发到 document 的合成事件），必须先判 closest 存在。
// 「另存为」：取原始文件再走统一导出（原生另存为对话框）。 起不再用浏览器下载。
async function saveBodyFile(id){
  if(!id) return;
  try{
    const r = await fetch(flowApiBase(id) + '/body');
    if(!r.ok){ toast(QI18N.t('df.read_raw_fail_cleaned')); return; }
    qingDownload('qing-' + id + '.bin', await r.blob());
  }catch(err){ toast(QI18N.t('ds.read_raw_fail_msg', { msg: err && err.message || err })); }
}
document.addEventListener('click', function(e){
  const t = e.target;
  if(!t || typeof t.closest !== 'function') return;
  const stBtn = t.closest('[data-st-act]');
  if(stBtn){
    const act = stBtn.getAttribute('data-st-act');
    if(act === 'close'){ e.preventDefault(); closeDetStatusPopover(); return; }
    if(act === 'copy'){
      e.preventDefault();
      const m = _detStatusModels[_detStatusPopSide || 'resp'];
      if(m && m.tipText) qCopyText(m.tipText, QI18N.t('common.copied'));
      return;
    }
  }
  const qalCopyAll = t.closest('[data-qal-copy-all]');
  if(qalCopyAll){
    e.preventDefault();
    const side = qalCopyAll.getAttribute('data-qal-copy-all') || 'all';
    const txt = (typeof formatConsoleCopyAll === 'function')
      ? formatConsoleCopyAll(state._detailCache, side)
      : ((typeof flowAlertsBySide === 'function') ? flowAlertsBySide(state._detailCache, side).map(it => it.raw).filter(Boolean).join('\n') : '');
    if(txt) qCopyText(txt, QI18N.t('al.copied_all'));
    return;
  }
  const qalCopy = t.closest('[data-qal-copy]');
  if(qalCopy){
    e.preventDefault();
    const spec = String(qalCopy.getAttribute('data-qal-copy') || '');
    const sep = spec.indexOf(':');
    const side = sep >= 0 ? spec.slice(0, sep) : 'all';
    const idx = sep >= 0 ? Number(spec.slice(sep + 1)) : -1;
    const items = (typeof flowConsoleData === 'function')
      ? flowConsoleData(state._detailCache, side).alerts
      : ((typeof flowAlertsBySide === 'function') ? flowAlertsBySide(state._detailCache, side) : []);
    if(idx >= 0 && items[idx] && items[idx].raw){
      qCopyText(items[idx].raw, QI18N.t('common.copied'));
    }
    return;
  }
  const qscCopy = t.closest('[data-qsc-copy]');
  if(qscCopy){
    e.preventDefault();
    const spec = String(qscCopy.getAttribute('data-qsc-copy') || '');
    const sep = spec.indexOf(':');
    const side = sep >= 0 ? spec.slice(0, sep) : 'all';
    const idx = sep >= 0 ? Number(spec.slice(sep + 1)) : -1;
    const logs = (typeof flowConsoleData === 'function')
      ? flowConsoleData(state._detailCache, side).scriptLogs
      : ((typeof flowScriptLogsBySide === 'function') ? flowScriptLogsBySide(state._detailCache, side) : []);
    if(idx >= 0 && logs[idx]){
      const txt = (typeof formatScriptLogBlockCopy === 'function') ? formatScriptLogBlockCopy(logs[idx], false) : '';
      if(txt) qCopyText(txt, QI18N.t('common.copied'));
    }
    return;
  }
  const qscOpen = t.closest('[data-qsc-open]');
  if(qscOpen){
    e.preventDefault();
    const ruleId = String(qscOpen.getAttribute('data-qsc-open') || '').trim();
    const ruleName = String(qscOpen.getAttribute('data-qsc-name') || '');
    if(ruleId && typeof openInterceptorTarget === 'function'){
      openInterceptorTarget('script', ruleId, ruleName);
    }
    return;
  }
  const qalAct = t.closest('[data-qal-act]');
  if(qalAct){
    e.preventDefault();
    const act = qalAct.getAttribute('data-qal-act');
    if(act === 'upstream'){
      if(typeof openUpstreamManager === 'function' && openUpstreamManager(false)) return;
      if(typeof window.openUpstreamWindow === 'function' && window.openUpstreamWindow() !== false) return;
      if(typeof toast === 'function') toast(QI18N.t('al.no_win_tip'));
      return;
    }
    if(act === 'tunBypass'){
      try{ if(typeof pushSettingsGoto === 'function') pushSettingsGoto('#setOutboundTunBypass'); }catch(_e){}
      if(typeof openSettingsWindowIfSupported === 'function'){
        openSettingsWindowIfSupported();
        return;
      }
      if(typeof window.openSettingsWindow === 'function' && window.openSettingsWindow() !== false) return;
      if(typeof toast === 'function') toast(QI18N.t('al.no_win_tip'));
      return;
    }
    if(act === 'scripts'){
      if(typeof window.openScriptWindow === 'function' && window.openScriptWindow() !== false) return;
      if(typeof toast === 'function') toast(QI18N.t('al.no_win_tip'));
      return;
    }
  }
  const btn = t.closest('[data-body-act]');
  if(!btn) return;
  const act = btn.getAttribute('data-body-act');
  const id = btn.getAttribute('data-body-id') || '';
  if(act === 'hex' && id){ e.preventDefault(); closeDetStatusPopover(); showBodyFileHex(id); return; }
  if(act === 'save' && id){ e.preventDefault(); closeDetStatusPopover(); saveBodyFile(id); }
});

// 无选中会话时，清空两个面板
function setDetailEmpty(msg){
  const empty = (t) => `<div class="empty">
      ${qSvg('ic_page_empty', '', 'width="44" height="44"')}<div>${t}</div></div>`;
  $('#reqTabs').hidden = true;
  $('#respTabs').hidden = true;
  $('#reqHead').style.display = 'none';
  $('#respViewBar').style.display = 'none';
  // （需求）：空态把临时「只放查找条/框」态与形态类一并收干净
  state.reqFindOnly = false;
  // ：响应侧查找状态也要一起复位——否则清空后
  // state 还说「开着」、条已隐藏，下次 Ctrl+F 第一按会变成「关」。
  state.respFindOpen = false;
  const rfb = $('#respFindBar'); if(rfb) rfb.classList.remove('show');
  $('#reqHead').classList.remove('find-only');
  $('#respViewBar').classList.remove('find-only');
  const iaE = $('#respImgActs'); if(iaE) iaE.innerHTML = '';
  $('#reqBody').innerHTML = empty(msg);
  $('#respBody').innerHTML = empty(msg);
  kvPruneDetached();
  renderRespOverlay(null);
  closeDetStatusPopover();
  renderDetailStatus(null);
}

// ---- 未响应 / 连接断开：整块覆盖响应面板----
// 判定只看「有没有拿到响应」：有状态码就是正常响应（502/403 这类带正文的错误照常展示，
// 原因由正文状态条说明）；没有状态码才用这张空态，避免把有用的错误正文盖掉。
function isNonHttpOrTunnelFlow(f){
  if(!f) return false;
  if(f.tunnel || Number(f.tcpChunkCount || 0) > 0) return true;
  const p = String(f.protocol || '').toUpperCase();
  const s = String(f.scheme || '').toLowerCase();
  if(p === 'TCP' || p === 'UDP' || p === 'DNS' || p === 'QUIC' || p === 'TLS' || p === 'SOCKS4' || p === 'SOCKS5') return true;
  return s === 'tcp' || s === 'udp' || s === 'dns';
}

function hasBpRespOverlayBypass(f){
  if(!f) return false;
  if(f.respOrig || f.respDraft) return true;
  const hits = Array.isArray(f.interceptorHits) ? f.interceptorHits : [];
  for(let i = hits.length - 1; i >= 0; i--){
    const h = hits[i];
    if(h && h.kind === 'breakpoint' && (h.respStatus === 'pending' || h.respStatus === 'aborted')) return true;
  }
  return false;
}

function respOverlayKind(f){
  if(!f) return '';
  if(hasBpRespOverlayBypass(f)) return '';
  const hasStream = !!(f.isSSE || f.isWebSocket || Number(f.tcpChunkCount || 0) > 0);
  if(f.pending){
    // 流式会话（SSE/WS/TCP）有专属实时面板或状态码，不遮挡内容区。
    if(hasStream || f.statusCode > 0) return '';
    return 'wait';
  }
  if(isNonHttpOrTunnelFlow(f)){
    const hasRespData = !!(f.respBody || f.respBodyBase64 || f.respBodyFile || Number(f.respSize || 0) > 0 || Number(f.tcpChunkCount || 0) > 0);
    if(f.error && !hasRespData) return 'closed';
    return '';
  }
  if(!f.statusCode) return 'closed';
  return '';
}
const RO_MONITOR_X = qSvg('ic_page_error', '', 'width="44" height="44"');
function renderRespOverlay(f){
  const host = $('#respOverlay');
  if(!host) return;
  const kind = respOverlayKind(f);
  const box = $('#respOverlayIn');
  if(!kind){ host.hidden = true; if(box) box.innerHTML = ''; return; }
  if(!box) return;
  if(kind === 'wait'){
    box.innerHTML = '<div class="ro-spin"></div><div class="ro-title">' + esc(QI18N.t('ds.waiting_resp')) + '</div>';
  }else{
    const err = String((f && f.error) || '').trim();
    box.innerHTML = '<div class="ro-icon">' + RO_MONITOR_X + '</div>'
      + '<div class="ro-title">' + esc(QI18N.t('ds.conn_closed')) + '</div>'
      + (err ? '<div class="ro-sub">' + esc(err) + '</div>' : '');
  }
  host.hidden = false;
}

// 缓存单条会话的页签计数派生元数据（随 flow 对象 GC 自动回收），
// 消除同一次详情切换里 applyTabVisibility 与 syncSubTabCounts 重复解析 Cookie / Query / Set-Cookie / 拦截器。
const _detTabMetaCache = new WeakMap();
function detFlowTabMeta(f){
  if(!f || typeof f !== 'object'){
    return { nH: 0, nQ: 0, hasQuery: false, nSC: 0, nC: 0, nRH: 0, nRT: 0, nRRT: 0, nEH: 0, nIHReq: 0, nIHResp: 0, nAlertReq: 0, nAlertResp: 0 };
  }
  const url = String(flowURL(f) || '');
  const reqH = f.reqHeaders || null;
  const respH = f.respHeaders || null;
  const itc = f.interceptorHits || null;
  const notes = Array.isArray(f.notes) ? f.notes : null;
  const slogs = Array.isArray(f.scriptLogs) ? f.scriptLogs : null;
  const reqLen = reqH ? reqH.length : 0;
  const respLen = respH ? respH.length : 0;
  const itcLen = itc ? itc.length : 0;
  const notesLen = notes ? notes.length : 0;
  const slogsLen = slogs ? slogs.length : 0;
  const scVal = Number(f.statusCode || 0);
  const hit = _detTabMetaCache.get(f);
  if(hit && hit.url === url && hit.reqH === reqH && hit.reqLen === reqLen &&
     hit.respH === respH && hit.respLen === respLen && hit.itc === itc && hit.itcLen === itcLen &&
     hit.notes === notes && hit.notesLen === notesLen && hit.slogs === slogs && hit.slogsLen === slogsLen && hit.scVal === scVal){
    return hit.meta;
  }
  const qi = url.indexOf('?');
  const hasQuery = qi >= 0;
  const nQ = hasQuery ? parseForm(url.slice(qi + 1)).length : 0;
  let nSC = 0;
  if(respH){
    for(let i = 0; i < respH.length; i++){
      if(String(respH[i][0] || '').toLowerCase() === 'set-cookie') nSC++;
    }
  }
  const nC = parseCookies(f).length;
  const nAlertReq = (typeof flowAlertsBySide === 'function') ? flowAlertsBySide(f, 'req').length : 0;
  const nAlertResp = (typeof flowAlertsBySide === 'function') ? flowAlertsBySide(f, 'resp').length : 0;
  const meta = {
    nH: reqLen,
    nQ: nQ,
    hasQuery: hasQuery,
    nSC: nSC,
    nC: nC,
    nRH: respLen,
    nRT: (f.reqTrailers || []).length,
    nRRT: (f.respTrailers || []).length,
    nEH: (f.earlyHints || []).length,
    nIHReq: interceptorSideTotal(f, 'req'),
    nIHResp: interceptorSideTotal(f, 'resp'),
    nAlertReq: nAlertReq,
    nAlertResp: nAlertResp,
  };
  _detTabMetaCache.set(f, { url, reqH, reqLen, respH, respLen, itc, itcLen, notes, notesLen, slogs, slogsLen, scVal, meta });
  return meta;
}

// 原地更新页签文案并保留 .ndot 圆点，避免反复清空重建子节点。
function _setSubTabTextPreserveDot(el, nextText){
  const s = String(nextText == null ? '' : nextText);
  const dot = el.querySelector(':scope > .ndot');
  if(!dot){
    if(el.textContent !== s) el.textContent = s;
    return;
  }
  const first = el.firstChild;
  if(first && first.nodeType === 3 && first.nextSibling === dot && !dot.nextSibling){
    if(first.nodeValue !== s) first.nodeValue = s;
    return;
  }
  el.textContent = s;
  el.appendChild(dot);
}

// 同步两个面板子标签的计数与选中态
function syncSubTabCounts(f, animSide){
  const sameFlow = !!(f && syncSubTabCounts._lastFlow === f);
  const onlyReq = sameFlow && animSide === 'req';
  const onlyResp = sameFlow && animSide === 'resp';
  syncSubTabCounts._lastFlow = f || null;
  const m = detFlowTabMeta(f);
  const nH = m.nH;
  const nQ = m.nQ;
  const nSC = m.nSC;
  const nC = m.nC;
  const nRH = m.nRH;
  const nRT = m.nRT;
  const nRRT = m.nRRT;
  const nEH = m.nEH;   // B2-4：1xx 中间响应的条数

  // 拦截器次数按方向分开：请求页签只显示本侧命中，响应页签同理。
  const nIHReq = m.nIHReq;
  const nIHResp = m.nIHResp;
  const nAlertReq = m.nAlertReq;
  const nAlertResp = m.nAlertResp;
  const reqTabsEl = $('#reqTabs');
  const respTabsEl = $('#respTabs');
  if(!onlyResp && reqTabsEl){
    reqTabsEl.querySelectorAll('.subtab').forEach(t => {
      const tab = t.dataset.rtab;
      t.classList.toggle('active', tab === state.reqTab);
      if(tab === 'headers') _setSubTabTextPreserveDot(t, QI18N.t('ds.tab_cnt_headers', { n: nH }));
      else if(tab === 'query') _setSubTabTextPreserveDot(t, QI18N.t('ds.tab_cnt_query', { n: nQ }));
      else if(tab === 'trailers') _setSubTabTextPreserveDot(t, QI18N.t('ds.tab_cnt_trailers', { n: nRT }));
      else if(tab === 'cookies') _setSubTabTextPreserveDot(t, `Cookie(${nC})`);
      else if(tab === 'intercept') _setSubTabTextPreserveDot(t, QI18N.t('ds.tab_cnt_itc', { n: nIHReq }));
      else if(tab === 'console') _setSubTabTextPreserveDot(t, QI18N.t('detail.tab_console'));
    });
    syncDetailTabAria(reqTabsEl, state.reqTab, 'rtab', 'reqWrap');
    const _rb = document.getElementById('reqItcBadges');
    if(_rb){
      const h = interceptorBadgesHTML(f, 'req');
      if(_rb._qdHtml !== h){ _rb._qdHtml = h; _rb.innerHTML = h; }
    }
  }
  if(!onlyReq && respTabsEl){
    respTabsEl.querySelectorAll('.subtab').forEach(t => {
      const tab = t.dataset.stab;
      t.classList.toggle('active', tab === state.respTab);
      if(tab === 'headers') _setSubTabTextPreserveDot(t, QI18N.t('ds.tab_cnt_resp_headers', { n: nRH }));
      else if(tab === 'trailers') _setSubTabTextPreserveDot(t, QI18N.t('ds.tab_cnt_trailers', { n: nRRT }));
      else if(tab === 'setCookie') _setSubTabTextPreserveDot(t, `Set-Cookie(${nSC})`);
      else if(tab === 'intercept') _setSubTabTextPreserveDot(t, QI18N.t('ds.tab_cnt_itc', { n: nIHResp }));
      else if(tab === 'earlyHint') _setSubTabTextPreserveDot(t, QI18N.t('ds.tab_cnt_early_hint', { n: nEH }));
      else if(tab === 'console') _setSubTabTextPreserveDot(t, QI18N.t('detail.tab_console'));
    });
    syncDetailTabAria(respTabsEl, state.respTab, 'stab', 'respWrap');
    const _sb = document.getElementById('respItcBadges');
    if(_sb){
      const h = interceptorBadgesHTML(f, 'resp');
      if(_sb._qdHtml !== h){ _sb._qdHtml = h; _sb.innerHTML = h; }
    }
  }
  // 计数改完宽度可能变，侧条要跟着落位；非交互态经 scheduleTabIndicator 延至 rAF 合并测量，避免同步强制布局。
  const _syncInd = (typeof scheduleTabIndicator === 'function') ? scheduleTabIndicator : syncTabIndicator;
  if(!onlyResp) _syncInd(reqTabsEl, { variant:'bar', activeSel:'.subtab.active', keyAttr:'data-rtab', barH:3, animate: animSide === 'req' });
  if(!onlyReq) _syncInd(respTabsEl, { variant:'bar', activeSel:'.subtab.active', keyAttr:'data-stab', barH:3, animate: animSide === 'resp' });
}

// 渲染请求面板 + 响应面板
function renderDetailBody(f){
  renderRespOverlay(f);   // ：未响应 / 断开时整块覆盖响应面板
  // WebSocket 轮询的生命周期：换了会话 → 整个状态重置；还在原会话但切走了
  // ws 页签 → 只停轮询（保留筛选等状态，切回来接着用）。
  if(wsPanel && (wsPanel.id !== f.id || wsPanel.source !== flowSource(f))){ wsStopPolling(); wsPanel = null; }
  else if(wsPanel && state.respTab !== 'ws'){ wsStopPolling(); }
  // 请求面板
  let reqHtml = '';
  switch(state.reqTab){
    case 'overview': reqHtml = renderOverview(f); break;
    case 'raw':      reqHtml = renderReqRaw(f); break;
    case 'headers':  reqHtml = renderReqHeaders(f); break;
    case 'body':     reqHtml = renderReqBody(f); break;
    case 'trailers': reqHtml = renderTrailerTab(f.reqTrailers, QI18N.t('ds.no_req_trailers')); break;
    case 'cookies':  reqHtml = renderReqCookies(f); break;
    case 'query':    reqHtml = renderReqQuery(f); break;
    case 'console':  reqHtml = renderConsoleTab(f, 'req'); break;
    case 'intercept':reqHtml = renderInterceptorPanel(f, 'req'); break;
    default:         reqHtml = renderOverview(f);
  }
  $('#reqBody').innerHTML = reqHtml;
  syncReqChrome(f);

  // 响应面板
  $('#respBody').innerHTML = renderResponseBody(f);
  syncRespChrome(f);

  bindVirtualBodies();    // ：大正文行虚拟化（窗口外只占位）
  bindPlainTextHL();      // ：大正文纯文本视图的视口着色
  bindDetailViewEvents();
  bindWSPanelEvents();   // ws 面板的 DOM 每次重建后都要重绑（内部自判是否存在）
}


// ---------- 请求区渲染（对齐参考图）----------

function directRespOverviewText(f){
  if(!f || !f.directResponse) return '';
  if(f.directUpstream === 'sent'){
    return QI18N.t('ds.ov_direct_sent', { code: f.directUpstreamStatus || '—' });
  }
  if(f.directUpstream === 'pending'){
    return QI18N.t('ds.ov_direct_pending');
  }
  if(f.directUpstream === 'failed'){
    return QI18N.t('ds.ov_direct_failed', { err: f.directUpstreamError || '—' });
  }
  return QI18N.t('ds.ov_direct_local');
}

// 概览：URL 框 + 键值表 + 可折叠「连接」
function renderOverview(f){
  // ws/wss 会话按惯例显示 ws:// / wss://（数据层仍存 http(s)://，只改显示）
  const url = f.isWebSocket ? String(f.url || '').replace(/^http/i, 'ws') : (f.url || '');
  const rows = [
    // ：等待响应时不能写 Completed（响应都还没来）
    [QI18N.t('col.status'), f.pending ? QI18N.t('flow.status_pending') : (f.error ? `<span class="s5">Failed</span>` : 'Completed')],
    [QI18N.t('fl.find_method'), `<span class="method-${esc(f.method)}">${esc(f.method)}</span>`],
    [QI18N.t('col.proto'), esc(f.protocol || 'HTTP/1.1')],
    // ：同上一处 —— 断连无状态码时显示灰色 s0，不落 s2 绿色
    ['Code', `<span class="${statusClassFor(f)}">${f.statusCode ?? '—'}</span>`],
    // WebSocket 会话：升级状态一目了然（URL 同时按 ws/wss 惯例显示）
    ...(f.isWebSocket ? [['WebSocket', `<span class="ws-ok">${esc(QI18N.t('ds.ws_upgraded'))}</span>`]] : []),
    [QI18N.t('fx.server_addr'), esc(f.serverIP ? (f.serverIP + ':' + (f.serverPort||'')) : '—')],
    // ：网关命中可追溯（空 = 没命中网关规则，不占一行）
    ...(f.gatewayAction ? [[QI18N.t('fl.itc_gate'), esc(gwActionText(f))]] : []),
    ...(f.directResponse ? [[QI18N.t('ds.ov_direct_lbl'), esc(directRespOverviewText(f))]] : []),
    ['Keep Alive', f.keepAlive ? 'true' : (f.keepAlive === false ? 'false' : '—')],
    [QI18N.t('fa.tab_time'), f.pending ? '—' : fmtDur(f.durationMs)],
    [QI18N.t('fa.tab_req_size'), (f.reqSize ?? 0) + ' B'],
    [QI18N.t('fa.tab_resp_size'), (f.respSize ?? 0) + ' B'],
    ['Content Type', esc(f.respContentType || headerVal(f.reqHeaders,'content-type') || '—')],
    // 设备型号：后端抓包时从 UA 尽力解析，空值多为 OkHttp / 自研 UA 不带机型
    [QI18N.t('fc.device_model'), esc(f.clientModel || '—')],
    // ：发起方（用户 / AI 自己发的 / AI 操控设备期间）
    [QI18N.t('ds.ov_initiator'), (f.origin === 'ai-local' ? QI18N.t('fc.origin_ai_local') : (f.origin === 'ai-driven' ? QI18N.t('fc.origin_ai_driven') : QI18N.t('fc.origin_user')))],
    [QI18N.t('ds.ov_proxy_proto'), esc(f.scheme === 'https' ? 'https' : 'http')],
  ];
  const body = rows.map(([k,v]) => `<tr><td class="ovk">${k}</td><td class="ovv">${kvCell(v)}</td></tr>`).join('');
  return `
    <div class="det-scroll">
      <div class="ov-url">
        <div class="ov-url-box">
          <span class="ov-url-text">${esc(url)}</span>
          <button class="ov-copy" id="ovCopyUrl" data-tip="${esc(QI18N.t('fa.copy_url'))}">${qSvg('ic_action_copy')}</button>
        </div>
      </div>
      <table class="ov-table"><tbody>${body}</tbody></table>
      <div class="conn-head" id="connHead">
        <span>${esc(QI18N.t('ds.ov_conn'))}</span>
        <span class="cv">▾</span>
      </div>
      <div id="connBody">
        <table class="ov-table"><tbody>
          <tr><td class="ovk">ID</td><td class="ovv">${esc(f.id)}</td></tr>
          <tr><td class="ovk">${esc(QI18N.t('fcu.grp_time'))}</td><td class="ovv">${fmtTimeMs(f.reqStartMs || (f.time && Date.parse(f.time)) || 0)}</td></tr>
          <tr><td class="ovk">${esc(QI18N.t('ds.ov_stream'))}</td><td class="ovv">${f.streamId ?? '—'}</td></tr>
          <tr><td class="ovk">${esc(QI18N.t('fc.conn_id'))}</td><td class="ovv">${f.connId ?? '—'}</td></tr>
          <tr><td class="ovk">${esc(QI18N.t('ds.ov_client'))}</td><td class="ovv">${esc(f.clientAddr || 'local')}</td></tr>
          <tr><td class="ovk">${esc(QI18N.t('fc.req_start'))}</td><td class="ovv">${fmtTimeMs(f.reqStartMs)}</td></tr>
          <tr><td class="ovk">${esc(QI18N.t('fc.resp_start'))}</td><td class="ovv">${fmtTimeMs(f.respStartMs)}</td></tr>
          <tr><td class="ovk">${esc(QI18N.t('fc.resp_end'))}</td><td class="ovv">${fmtTimeMs(f.respEndMs)}</td></tr>
        </tbody></table>
      </div>
      ${renderTLSBlock(f)}
    </div>`;
}

// ---------- TLS 与证书详情区块 ----------
// 数据来源：后端 Flow.TLS（见 internal/proxy/tlsinfo.go）。
// 明文 HTTP 会话没有 tls 字段 ⇒ 整块不渲染（返回空串）。
function renderTLSBlock(f){
  const t = f && f.tls;
  if(!t) return '';
  const rows = [];
  const add = (k, v) => { if(v !== undefined && v !== null && String(v) !== '') rows.push([k, String(v)]); };
  add(QI18N.t('ds.tls_version'), t.version);
  add(QI18N.t('ds.tls_cipher'), t.cipherSuite);
  add('ALPN', t.alpn);
  add('SNI', t.serverName);
  if(t.chainLen) add(QI18N.t('ds.tls_chain'), QI18N.t('ds.tls_chain_len', { n: t.chainLen }));
  const sc = t.serverCert;
  if(sc){
    add(QI18N.t('ds.tls_cn'), sc.commonName);
    add(QI18N.t('ds.tls_issuer'), sc.issuerCommonName || sc.issuer);
    add(QI18N.t('ds.tls_subject'), sc.subject);
    add(QI18N.t('ds.tls_serial'), sc.serialNumber);
    add(QI18N.t('ds.tls_not_before'), sc.notBefore);
    add(QI18N.t('ds.tls_not_after'), sc.notAfter);
    add(QI18N.t('ds.tls_sha1'), sc.fingerprintSha1);
    add(QI18N.t('ds.tls_sha256'), sc.fingerprintSha256);
    if(sc.dnsNames && sc.dnsNames.length) add('SAN', sc.dnsNames.join(', '));
  }
  const cc = t.clientCert;
  if(cc){
    add(QI18N.t('ds.tls_client_cn'), cc.commonName);
    add(QI18N.t('ds.tls_client_issuer'), cc.issuerCommonName || cc.issuer);
    add(QI18N.t('ds.tls_client_exp'), cc.notAfter);
  }
  if(t.certWarning) add(QI18N.t('det.tls_cert_warn'), t.certWarning);
  if(t.handshakeError) add(QI18N.t('ds.tls_handshake_err'), t.handshakeError);
  if(!rows.length) return '';
  const body = rows.map(([k,v]) => `<tr><td class="ovk">${k}</td><td class="ovv">${kvCell(esc(v))}</td></tr>`).join('');
  return `<div class="conn-head" id="tlsHead"><span>TLS</span><span class="cv">▾</span></div>`
       + `<div id="tlsBody"><table class="ov-table"><tbody>${body}</tbody></table></div>`;
}

// 原始：带行号的请求报文，方法/协议着色
function isBinaryBody(f){
  // 保留旧口径：后端只下发原始字节（multipart 等）时，原始报文不尝试解码
  if(f && (f.reqBodyBase64 || (f._reqBytes instanceof Uint8Array && !f.reqBody))) return true;
  const ct = headerVal(f.reqHeaders, 'content-type') || '';
  const sample = (f && f._reqBytes instanceof Uint8Array) ? f._reqBytes.subarray(0, 8192) : firstBytes(f.reqBodyRaw || f.reqBodyBase64, 8192);
  if(f && !f.reqBody && f.reqBodyBase64) return true;
  const cls = classifyBody(f.reqBody || '', sample, ct, f.url);
  return cls.kind === 'binary';
}
// 请求体原始字节：优先直接内存 Uint8Array，其次后端下发的原始 Base64，否则退回文本 UTF-8 编码
function reqBodyBytes(f){
  if(f && f._reqBytes instanceof Uint8Array) return f._reqBytes;
  if(f && f.reqBodyBase64){
    try{ return bytesFromBase64(f.reqBodyBase64); }catch(e){ /* 落到文本 */ }
  }
  // 后端在「展示文本无法无损还原原始字节」（gzip / 非法 UTF-8）时只写 reqBodyRaw、不写 reqBodyBase64
  if(f && f.reqBodyRaw){
    try{ return bytesFromBase64(f.reqBodyRaw); }catch(e){ /* 落到文本 */ }
  }
  return new TextEncoder().encode((f && f.reqBody) || '');
}
// 整份请求报文的原始字节（请求行 + 头 + 空行 + body），供「原始 → Hex」使用
function reqRawBytes(f){
  const proto = f.protocol || 'HTTP/1.1';
  const head = `${f.method} ${f.path || pathOf(f.url)} ${proto}\r\n` +
    (f.reqHeaders || []).map(h => `${h[0]}: ${h[1]}`).join('\r\n') + '\r\n\r\n';
  const headBytes = new TextEncoder().encode(head);
  const bodyBytes = reqBodyBytes(f);
  const out = new Uint8Array(headBytes.length + bodyBytes.length);
  out.set(headBytes, 0);
  out.set(bodyBytes, headBytes.length);
  return out;
}

// 响应体 / 整份响应报文的**原始字节**。与请求侧 `reqBodyBytes`/`reqRawBytes` 对称：
// · 响应侧只有一个 base64 字段 `respBodyBase64`（图片与「文本无法无损还原原始字节」共用）
// · 没有它 ⇒ 回落 `respBody` 文本（普通文本响应本来就无损）
function respBodyBytes(f){
  if(f && f._respBytes instanceof Uint8Array) return f._respBytes;
  if(f && f.respBodyBase64){ try{ return bytesFromBase64(f.respBodyBase64); }catch(e){ /* 落到文本 */ } }
  return new TextEncoder().encode((f && f.respBody) || '');
}
function respRawBytes(f, bodyBytes){
  const proto = f.protocol || 'HTTP/1.1';
  const head = `${proto} ${f.statusCode ?? ''} ${statusReasonText(f.statusCode, f.statusText)}`.trimEnd() + '\r\n' +
    (f.respHeaders || []).map(h => `${h[0]}: ${h[1]}`).join('\r\n') + '\r\n\r\n';
  const hb = new TextEncoder().encode(head);
  const bb = bodyBytes || respBodyBytes(f);
  const out = new Uint8Array(hb.length + bb.length);
  out.set(hb, 0); out.set(bb, hb.length);
  return out;
}
// 原始页 Hex 视图展示解码后的正文字节（避免直接展示压缩流），
// 而 respBodyBase64 是传输态（gzip 压缩）字节 ⇒ 优先用解码文本重编码。
// 二进制响应没有解码文本，退回原始字节（否则 Hex 会变空）。
function respRawBytesDecoded(f){
  let bb = null;
  if(f && f.respBody){
    try{ bb = new TextEncoder().encode(f.respBody); }catch(e){ bb = null; }
  }
  return respRawBytes(f, bb);
}
function renderReqRaw(f){
  if(currentReqViewKey(f) === 'hex'){
    if(isReqBodyLite(f)){
      if(f._reqBodyLoadErr){
        return `<div class="det-scroll"><div class="empty-hdr">${esc(QI18N.t('df.load_req_body_fail', { msg: f._reqBodyLoadErr }))}</div></div>`;
      }
      ensureReqBodyRaw(f).then(()=>{ const cur = resolveCurrentDetailFlow(f, 'req'); if(cur){ if(window.QDetail && typeof window.QDetail.renderSide === 'function') window.QDetail.renderSide('req', cur); else renderDetailBody(cur); } })
        .catch(()=>{ const cur = resolveCurrentDetailFlow(f, 'req'); if(cur){ if(window.QDetail && typeof window.QDetail.renderSide === 'function') window.QDetail.renderSide('req', cur); else renderDetailBody(cur); } });
      return `<div class="det-scroll"><div class="img-loading" aria-busy="true">${esc(QI18N.t('df.loading_req_body'))}</div></div>`;
    }
    return `<div class="det-scroll"><div class="hex-view-inner">${renderHexView(reqRawBytes(f))}</div></div>`;
  }
  if(isReqBodyLite(f) && !isBinaryReqBody(f) && !reqBodyOver(f, LARGE_RAW_MAX)){
    if(!f._reqBodyLoadErr){
      ensureReqBodyRaw(f).then(()=>{ const cur = resolveCurrentDetailFlow(f, 'req'); if(cur){ if(window.QDetail && typeof window.QDetail.renderSide === 'function') window.QDetail.renderSide('req', cur); else renderDetailBody(cur); } })
        .catch(()=>{ const cur = resolveCurrentDetailFlow(f, 'req'); if(cur){ if(window.QDetail && typeof window.QDetail.renderSide === 'function') window.QDetail.renderSide('req', cur); else renderDetailBody(cur); } });
      return `<div class="det-scroll"><div class="img-loading" aria-busy="true">${esc(QI18N.t('df.loading_req_body'))}</div></div>`;
    }
  }
  return renderReqRawText(f);
}
// 报文 Text 视图：行号 + 请求行（方法紫/路径蓝/协议青）+ 头（名绿/值正文色）+ 空行 + body
function renderReqRawText(f){
  const wantWrap = isSideWrapped('req');
  const proto = f.protocol || 'HTTP/1.1';
  const headHtml = [];
  const headRawLines = [];
  headHtml.push(`<span class="rh-method">${esc(f.method)}</span> <span class="rh-path">${esc(f.path || pathOf(f.url))}</span> ` +
    `<span class="rh-proto">${esc(proto)}</span>`);
  headRawLines.push(`${f.method} ${f.path || pathOf(f.url)} ${proto}`);
  (f.reqHeaders || []).forEach(([k, v]) => {
    const vHtml = (typeof isDisplayUrl === 'function' && isDisplayUrl(String(v || '')) && typeof renderHighlightUrlHtml === 'function')
      ? renderHighlightUrlHtml(v) : esc(v);
    headHtml.push(`<span class="rh-hname">${esc(k)}</span><span class="rh-hval">: ${vHtml}</span>`);
    headRawLines.push(`${k}: ${v}`);
  });
  headHtml.push(' ');
  headRawLines.push('');

  const bodyFull = f.reqBody || '';
  const _reqSample = (f._reqBytes instanceof Uint8Array) ? f._reqBytes.subarray(0, 8192) : firstBytes(f.reqBodyRaw || f.reqBodyBase64, 8192);
  const _ctReqRaw = headerVal(f.reqHeaders, 'content-type') || '';
  const _clsReqRaw = classifyBody(bodyFull, _reqSample, _ctReqRaw, f.url);
  if(isBinaryBody(f) || _clsReqRaw.kind === 'binary'){
    const rows = headHtml.map((inner, i) => `<div class="rawrow"><span class="rawln">${i + 1}</span><span class="rawtext${i === headHtml.length - 1 ? ' hl-sep' : ''}">${inner}</span></div>`);
    rows.push(`<div class="rawrow"><span class="rawln">${headHtml.length + 1}</span><span class="rawtext rh-binary">&lt;binary body&gt; ${esc(_clsReqRaw.reason)}</span></div>`);
    return `<div class="det-scroll${wantWrap ? ' wrap' : ''}"><div class="raw-view">${rows.join('')}</div></div>`;
  }
  if(!f._largeReqRawLoaded && reqBodyOver(f, LARGE_RAW_MAX)){
    const rows = headHtml.map((inner, i) => `<div class="rawrow"><span class="rawln">${i + 1}</span><span class="rawtext${i === headHtml.length - 1 ? ' hl-sep' : ''}">${inner}</span></div>`);
    rows.push(`<div class="rawrow"><span class="rawln"></span><span class="rawtext rh-oversize" id="reqRawLarge" data-tip="${esc(QI18N.t('df.dblclick_big_text'))}">&lt;...&gt;</span></div>`);
    return `<div class="det-scroll${wantWrap ? ' wrap' : ''}"><div class="raw-view">${rows.join('')}</div></div>`;
  }
  const lineCnt = qhlRawLineCount(bodyFull);
  // 非折行大原始请求走行虚拟化，避免数千行 DOM 或超长单行在绘制期引发数百毫秒栅格化卡顿。
  if(!wantWrap && lineCnt <= QHL_RAW_MAX_LINES && (bodyFull.length > VIEW_MAX || lineCnt > RAW_VIRT_MIN_LINES)){
    const fullText = headRawLines.join('\n') + '\n' + bodyFull;
    const bodyLang = pickLang(_ctReqRaw, bodyFull, f.url);
    return `<div class="det-scroll">${renderVirtualBodyView(fullText, 'raw', bodyLang, { headHtml })}</div>`;
  }
  if(lineCnt > QHL_RAW_MAX_LINES || bodyFull.length > QHL_RAW_COLOR_MAX){
    const _rawReq = buildRawText(f, true);
    return `<div class="det-scroll${wantWrap ? ' wrap' : ''}">${renderPlainTextHTML(_rawReq, 'http',
      bodyFull ? _rawReq.length - bodyFull.length : 0, _clsReqRaw.lang)}</div>`;
  }
  const rows = headHtml.map((inner, i) => `<div class="rawrow"><span class="rawln">${i + 1}</span><span class="rawtext${i === headHtml.length - 1 ? ' hl-sep' : ''}">${inner}</span></div>`);
  const n = headHtml.length + 1;
  const _langReqRaw = pickLang(_ctReqRaw, bodyFull, f.url);
  const rawBodyLines = bodyFull.split('\n');
  const hlBodyLines = qhlLines(bodyFull, _langReqRaw);
  for(let i = 0; i < rawBodyLines.length; i++){
    const inner = qhlLineHtmlWithCap(rawBodyLines[i], hlBodyLines[i], _langReqRaw);
    rows.push(`<div class="rawrow"><span class="rawln">${n + i}</span><span class="rawtext">${inner || ' '}</span></div>`);
  }
  return `<div class="det-scroll${wantWrap ? ' wrap' : ''}"><div class="raw-view">${rows.join('')}</div></div>`;
}

// 请求头：两列表格
// 见 SPEC/ref §10
// 布局 = 标题行（左「请求头列表」+ 右工具组）+ 内容区（表格视图 / 文本视图）
// 表格视图：键|值 两列，单元格三态（普通 → 单击选中文字 → 再击只读光标态）
// 文本视图：行号 +「头名: 值」，头名红 / 值绿
// 工具组随视图切换：表格 {} ⇅ ⧉ 📋 ｜ 文本 🔍 ⇅ ⇉ ⊞
function reqHeaderPairs(f){
  const hs = (f && f.reqHeaders) || [];
  const pairs = hs.map(h => [String(h[0] || ''), String(h[1] || '')]);
  if(state.reqHdrSorted){
    pairs.sort((a, b) => {
      const x = a[0].toLowerCase(), y = b[0].toLowerCase();
      return x < y ? -1 : x > y ? 1 : 0;
    });
  }
  return pairs;
}
function renderReqHeaders(f){
  const pairs = reqHeaderPairs(f);
  const isText = state.reqHdrView === 'text';
  const tools = isText
    ? `<button class="tb" data-rh="find" data-tip="${esc(QI18N.t('common.search'))}">${qSvg('ui_search')}</button>` +
      `<button class="tb${state.reqHdrWrap ? ' rh-on' : ''}" data-rh="wrap" data-tip="${esc(QI18N.t('ds.word_wrap'))}">${qSvg('ic_action_word_wrap')}</button>` +
      `<button class="tb rh-on" data-rh="textmode" data-tip="${esc(QI18N.t('dv.text_mode'))}">${qSvg('ic_editor_text')}</button>` +
      `<button class="tb" data-rh="table" data-tip="${esc(QI18N.t('dv.table_mode'))}">${qSvg('ic_action_table')}</button>`
    : `<button class="tb" data-rh="json" data-tip="${esc(QI18N.t('df.copy_as_json'))}">${qSvg('ic_code_json')}</button>` +
      `<button class="tb${state.reqHdrSorted ? ' rh-on' : ''}" data-rh="sort" data-tip="${esc(QI18N.t('ds.sort_tip'))}">${qSvg('ic_action_sort')}</button>` +
      `<button class="tb" data-rh="copy" data-tip="${esc(QI18N.t('common.copy'))}">${qSvg('ic_action_copy')}</button>` +
      `<button class="tb" data-rh="text" data-tip="${esc(QI18N.t('dv.text_mode'))}">${qSvg('ic_editor_text')}</button>`;
  const bar = `<div class="reqhdr-bar"><span class="reqhdr-title">${esc(QI18N.t('dr.req_hdr_list'))}</span><div class="reqhdr-tools">${tools}</div></div>`;
  const findBox = (isText && state.reqHdrFind !== null && state.reqHdrFindOpen)
    ? `<div class="codefind show" id="reqHdrFindBar">
         <input data-qsearch id="reqHdrFindInput" placeholder="${esc(QI18N.t('common.find_placeholder'))}" spellcheck="false" value="${esc(state.reqHdrFind || '')}">
         <span class="cf-btn${state.reqHdrFindCs ? ' on' : ''}" data-hf="cs" data-tip="${esc(QI18N.t('common.case_sensitive'))}">Aa</span>
         <span class="cf-btn${state.reqHdrFindRe ? ' on' : ''}" data-hf="re" data-tip="${esc(QI18N.t('ds.regex_tip'))}">.*</span>
         <span class="cf-btn" data-hf="prev" data-tip="${esc(window.QPLAT && QPLAT.formatShortcutText ? QPLAT.formatShortcutText(QI18N.t('common.prev_match')) : QI18N.t('common.prev_match'))}">${qSvg('ui_arrow_up')}</span>
         <span class="cf-btn" data-hf="next" data-tip="${esc(window.QPLAT && QPLAT.formatShortcutText ? QPLAT.formatShortcutText(QI18N.t('common.next_match')) : QI18N.t('common.next_match'))}">${qSvg('ui_arrow_down')}</span>
         <span class="cf-count" data-hf="count"></span>
         <span class="cf-btn" data-hf="close" data-tip="${esc(window.QPLAT && QPLAT.formatShortcutText ? QPLAT.formatShortcutText(QI18N.t('common.close_esc')) : QI18N.t('common.close_esc'))}">${qSvg('ic_close')}</span>
       </div>` : '';
  let body;
  if(!pairs.length){
    body = `<div class="empty-hdr">${esc(QI18N.t('dr.no_req_hdr'))}</div>`;
  } else if(isText){
    const q = state.reqHdrFind || '';
    const rxH = q ? findRx(q, state.reqHdrFindCs, state.reqHdrFindRe) : null;
    const hl = (s) => {
      const t = esc(s);
      if(!rxH) return t;
      rxH.lastIndex = 0;
      return t.replace(rxH, m => `<span class="rh-hit">${m}</span>`);
    };
    body = `<div class="reqhdr-text${state.reqHdrWrap ? ' wrap' : ''}">` +
      pairs.map((p, i) =>
        `<div class="rh-ln"><span class="rh-no">${i + 1}</span><span><span class="rh-k">${hl(p[0])}</span><span class="rh-c">: </span><span class="rh-v">${hl(p[1])}</span></span></div>`
      ).join('') + `</div>`;
  } else {
    body = `<table class="reqhdr-table"><tbody>` +
      pairs.map(p =>
        `<tr><td class="rhk rh-cell">${esc(p[0])}</td><td class="rhv rh-cell">${kvCell(esc(p[1]))}</td></tr>`
      ).join('') + `</tbody></table>`;
  }
  return `<div class="reqhdr" id="reqHdrRoot">${bar}${findBox}<div class="reqhdr-body" id="reqHdrBody">${body}</div></div>`;
}

// 请求头区重渲染：rerender 是 bindDetailViewEvents 的局部函数（见其注释），
// 全局工具函数不能复用，这里直接用 renderDetailBody 重画当前详情。
function refreshReqHdr(){
  const f = state._detailCache;
  if(f && state.reqTab === 'headers') renderDetailBody(f);
}
function refreshRespHdr(){
  const f = state._detailCache;
  if(f && state.respTab === 'headers') renderDetailBody(f);
}
// （用户定板：完全对齐请求头）：响应头区与请求头区同构 ——
// 同样的标题行 + 工具组（表格：{} ⇅ ⧉ 📋｜文本：🔍 ⇅ ⇉ ⊞）+ 同样的三态单元格。
// 为什么另写一份而不是改 renderReqHeaders：请求头那块的 id / data-rh 已被既有断言与
// bindReqHeader 绑死，改成带 side 参数的通用件会把两边的行为一起搅动；这里只共享 CSS 类。
function respHeaderPairs(f){
  const hs = (f && f.respHeaders) || [];
  const pairs = hs.map(h => [String(h[0] || ''), String(h[1] || '')]);
  if(state.respHdrSorted){
    pairs.sort((a, b) => {
      const x = a[0].toLowerCase(), y = b[0].toLowerCase();
      return x < y ? -1 : x > y ? 1 : 0;
    });
  }
  return pairs;
}
function renderRespHdrBlock(f){
  const pairs = respHeaderPairs(f);
  const isText = state.respHdrView === 'text';
  const tools = isText
    ? `<button class="tb" data-rh2="find" data-tip="${esc(QI18N.t('common.search'))}">${qSvg('ui_search')}</button>` +
      `<button class="tb${state.respHdrWrap ? ' rh-on' : ''}" data-rh2="wrap" data-tip="${esc(QI18N.t('ds.word_wrap'))}">${qSvg('ic_action_word_wrap')}</button>` +
      `<button class="tb rh-on" data-rh2="textmode" data-tip="${esc(QI18N.t('dv.text_mode'))}">${qSvg('ic_editor_text')}</button>` +
      `<button class="tb" data-rh2="table" data-tip="${esc(QI18N.t('dv.table_mode'))}">${qSvg('ic_action_table')}</button>`
    : `<button class="tb" data-rh2="json" data-tip="${esc(QI18N.t('df.copy_as_json'))}">${qSvg('ic_code_json')}</button>` +
      `<button class="tb${state.respHdrSorted ? ' rh-on' : ''}" data-rh2="sort" data-tip="${esc(QI18N.t('ds.sort_tip'))}">${qSvg('ic_action_sort')}</button>` +
      `<button class="tb" data-rh2="copy" data-tip="${esc(QI18N.t('common.copy'))}">${qSvg('ic_action_copy')}</button>` +
      `<button class="tb" data-rh2="text" data-tip="${esc(QI18N.t('dv.text_mode'))}">${qSvg('ic_editor_text')}</button>`;
  const bar = `<div class="reqhdr-bar"><span class="reqhdr-title">${esc(QI18N.t('dr.resp_hdr_list'))}</span><div class="reqhdr-tools">${tools}</div></div>`;
  const findBox = (isText && state.respHdrFind !== null && state.respHdrFindOpen)
    ? `<div class="codefind show" id="respHdrFindBar">
         <input data-qsearch id="respHdrFindInput" placeholder="${esc(QI18N.t('common.find_placeholder'))}" spellcheck="false" value="${esc(state.respHdrFind || '')}">
         <span class="cf-btn${state.respHdrFindCs ? ' on' : ''}" data-hf="cs" data-tip="${esc(QI18N.t('common.case_sensitive'))}">Aa</span>
         <span class="cf-btn${state.respHdrFindRe ? ' on' : ''}" data-hf="re" data-tip="${esc(QI18N.t('ds.regex_tip'))}">.*</span>
         <span class="cf-btn" data-hf="prev" data-tip="${esc(window.QPLAT && QPLAT.formatShortcutText ? QPLAT.formatShortcutText(QI18N.t('common.prev_match')) : QI18N.t('common.prev_match'))}">${qSvg('ui_arrow_up')}</span>
         <span class="cf-btn" data-hf="next" data-tip="${esc(window.QPLAT && QPLAT.formatShortcutText ? QPLAT.formatShortcutText(QI18N.t('common.next_match')) : QI18N.t('common.next_match'))}">${qSvg('ui_arrow_down')}</span>
         <span class="cf-count" data-hf="count"></span>
         <span class="cf-btn" data-hf="close" data-tip="${esc(window.QPLAT && QPLAT.formatShortcutText ? QPLAT.formatShortcutText(QI18N.t('common.close_esc')) : QI18N.t('common.close_esc'))}">${qSvg('ic_close')}</span>
       </div>` : '';
  let body;
  if(!pairs.length){
    body = `<div class="empty-hdr">${esc(QI18N.t('dbt.no_resp_headers'))}</div>`;
  } else if(isText){
    const q = state.respHdrFind || '';
    const rxH = q ? findRx(q, state.respHdrFindCs, state.respHdrFindRe) : null;
    const hl = (s) => {
      const t = esc(s);
      if(!rxH) return t;
      rxH.lastIndex = 0;
      return t.replace(rxH, m => `<span class="rh-hit">${m}</span>`);
    };
    body = `<div class="reqhdr-text${state.respHdrWrap ? ' wrap' : ''}">` +
      pairs.map((p, i) =>
        `<div class="rh-ln"><span class="rh-no">${i + 1}</span><span><span class="rh-k">${hl(p[0])}</span><span class="rh-c">: </span><span class="rh-v">${hl(p[1])}</span></span></div>`
      ).join('') + `</div>`;
  } else {
    body = `<table class="reqhdr-table"><tbody>` +
      pairs.map(p => `<tr><td class="rhk rh-cell">${esc(p[0])}</td><td class="rhv rh-cell">${kvCell(esc(p[1]))}</td></tr>`).join('') +
      `</tbody></table>`;
  }
  return `<div class="reqhdr" id="respHdrRoot">${bar}${findBox}<div class="reqhdr-body" id="respHdrBody">${body}</div></div>`;
}
function respHdrTool(tool, f, persist){
  const pairs = respHeaderPairs(f);
  switch(tool){
    case 'text': case 'textmode': state.respHdrView = 'text'; if(persist) saveHdrViewPref('text'); clearHdrSel(); refreshRespHdr(); break;
    case 'table': state.respHdrView = 'table'; if(persist) saveHdrViewPref('table'); state.respHdrFindOpen = false; clearHdrSel(); refreshRespHdr(); break;
    case 'sort': state.respHdrSorted = !state.respHdrSorted; refreshRespHdr(); break;
    case 'wrap': state.respHdrWrap = !state.respHdrWrap; refreshRespHdr(); break;
    case 'find': state.respHdrFindOpen = !state.respHdrFindOpen; refreshRespHdr(); break;
    case 'copy':
      qCopyText(pairs.map(p => p[0] + ': ' + p[1]).join('\n'), QI18N.t('common.copied'));
      break;
    case 'json': {
      const o = {};
      pairs.forEach(p => { o[p[0]] = p[1]; });
      qCopyText(JSON.stringify(o, null, 2), QI18N.t('df.copied_json'));
      break;
    }
  }
}
function bindRespHdr(f){
  const root = document.getElementById('respHdrRoot');
  if(!root) return;
  root.querySelectorAll('[data-rh2]').forEach(btn => { btn.onclick = () => respHdrTool(btn.dataset.rh2, f, true); });
  const inp = document.getElementById('respHdrFindInput');
  if(inp){
    inp.oninput = () => {
      state.respHdrFind = inp.value;
      const body = document.getElementById('respHdrBody');
      if(body){
        const tmp = document.createElement('div');
        tmp.innerHTML = renderRespHdrBlock(f);
        const nb = tmp.querySelector('#respHdrBody');
        if(nb) body.innerHTML = nb.innerHTML;
      }
      inp.focus();
      try { inp.setSelectionRange(inp.value.length, inp.value.length); } catch(e){}
      state.respHdrFindCur = 0;
      bindHdrFindBar('resp', f);
    };
    inp.onkeydown = (e) => {
      if(e.key === 'Escape'){ e.preventDefault(); state.respHdrFindOpen = false; refreshRespHdr(); return; }
      if(e.key === 'Enter'){ e.preventDefault(); hdrFindStep('resp', e.shiftKey ? -1 : 1); }
    };
  }
  bindHdrFindBar('resp', f);
  bindKVCells(document.getElementById('respHdrBody'));
}
