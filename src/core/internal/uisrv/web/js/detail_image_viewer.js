// ==================== 响应体「图片」查看器 ====================
// 图片查看器交互设计要点：
// · 字节来源：完整 respBodyBase64 → /api/flow/{id}/body/decoded（落盘 + 按 Content-Encoding 解码）→ 说明态
// · 一律 blob URL + img.decode：data URL 会多一份 base64 常驻，且解码失败拿不到原因
// · 9 个按钮：缩小 / 放大 / 原始大小 / 适应窗口 / 左旋 / 右旋 / 显示边界 / 重置 / 另存为
// · 「显示边界」在图片外沿绘制 1px 边框，不影响 1:1 原始像素尺寸
const IMG_KIND = { jpeg:'JPG', jpg:'JPG', png:'PNG', gif:'GIF', webp:'WebP', bmp:'BMP',
                   svg:'SVG', 'svg+xml':'SVG', ico:'ICO', avif:'AVIF', tiff:'TIFF', heic:'HEIC' };
const IMG_EXT  = { jpeg:'jpg', jpg:'jpg', png:'png', gif:'gif', webp:'webp', bmp:'bmp',
                   svg:'svg', 'svg+xml':'svg', ico:'ico', avif:'avif', tiff:'tiff' };
const IMG_FULL_AUTO_MAX = 16 * 1024 * 1024;   // ≤16MB 自动拉完整图；更大的点一下再拉
const IMG_CACHE_MAX = 3;                       // 完整图缓存最近 3 张
function respImageSub(f){
  const ct = String(f.respContentType || headerVal(f.respHeaders, 'content-type') || '');
  return (ct.split('/')[1] || '').split(';')[0].trim().toLowerCase();
}
function imageKindLabel(f){
  const sub = respImageSub(f);
  if(IMG_KIND[sub]) return IMG_KIND[sub];
  const m = /\.([a-z0-9]+)(?:$|[?#])/i.exec(f.path || f.url || '');
  if(m && IMG_KIND[m[1].toLowerCase()]) return IMG_KIND[m[1].toLowerCase()];
  return sub ? sub.toUpperCase() : 'IMG';
}
function respImageMime(f){
  const ct = String(f.respContentType || headerVal(f.respHeaders, 'content-type') || '').split(';')[0].trim();
  return /^image\//i.test(ct) ? ct : 'image/png';
}

// ---------- 完整图缓存（最近 3 张；淘汰时释放 blob URL，避免内存泄漏） ----------
const _imgCache = new Map();   // id → { blob, url, mime, size }
function imgCacheGet(id){
  const e = _imgCache.get(id);
  if(e){ _imgCache.delete(id); _imgCache.set(id, e); }   // LRU：命中即提到队尾
  return e || null;
}
function imgCachePut(id, ent){
  const old = _imgCache.get(id);
  if(old){ try{ URL.revokeObjectURL(old.url); }catch(_){} _imgCache.delete(id); }
  _imgCache.set(id, ent);
  while(_imgCache.size > IMG_CACHE_MAX){
    const k = _imgCache.keys().next().value;
    const v = _imgCache.get(k);
    try{ URL.revokeObjectURL(v.url); }catch(_){}
    _imgCache.delete(k);
  }
}

// 内存里的 base64 是否完整：被 512KB 上限或「记录正文体积上限」裁过就不能拿来预览
function imgBase64Usable(f){
  if(!f || (!(f._respBytes instanceof Uint8Array) && !f.respBodyBase64)) return false;
  if(f.respTruncated) return false;
  const total = Number(f.respBodySize || f.respSize || 0);
  const kept  = Number(f.respBodyKept || 0);
  return !(kept > 0 && total > kept);
}
// 「一个字节都没有」时给可执行的原因（对齐 bodyCompletenessInfo 的分档）
function imgNoBytesReason(f){
  if(!f) return QI18N.t('di.no_img_bytes');
  if(f.statusCode === 304) return QI18N.t('di.status_304_cached');
  const omit = String(f.respBodyOmitted || '');
  if(omit === 'binary_type') return QI18N.t('di.omit_bin_type');
  if(omit === 'too_large')   return QI18N.t('di.omit_too_large');
  if(omit === 'spool_evicted') return QI18N.t('di.omit_evicted');
  if(omit === 'spool_failed')  return QI18N.t('di.omit_spool_fail');
  if(f.respTruncated) return QI18N.t('di.img_trunc_no_file');
  if(Number(f.respBodySize || 0) === 0) return QI18N.t('di.no_resp_body');
  return QI18N.t('di.no_img_bytes');
}

// ---------- 取字节 ----------
// 优先级：完整 base64 → 落盘文件的「解码后正文」端点（内核解 br/gzip）
async function imgBytes(f){
  if(imgBase64Usable(f)) return { bytes: (f._respBytes instanceof Uint8Array) ? f._respBytes : bytesFromBase64(f.respBodyBase64), mime: respImageMime(f) };
  if(!f.respBodyFile && !isRespBodyLite(f)){
    const e = new Error(imgNoBytesReason(f));
    e.kind = 'nobytes';
    throw e;
  }
  const r = await fetch(flowApiBase(f.id, flowSource(f)) + '/body/decoded');
  if(!r.ok){
    const d = await r.json().catch(() => ({}));
    const e = new Error((d && d.error) || ('HTTP ' + r.status));
    e.kind = 'bytes';
    throw e;
  }
  const buf = new Uint8Array(await r.arrayBuffer());
  const mime = String(r.headers.get('Content-Type') || respImageMime(f)).split(';')[0].trim();
  return { bytes: buf, mime: mime };
}
// 取（并缓存）完整图；查看、复制、另存为共用同一份，避免重复读盘
async function imgEnsure(f){
  const key = flowRefKey(f.id, flowSource(f));
  const hit = imgCacheGet(key);
  if(hit) return hit;
  const got = await imgBytes(f);
  const blob = new Blob([got.bytes], { type: got.mime || 'image/png' });
  const ent = { blob: blob, url: URL.createObjectURL(blob), mime: got.mime, size: got.bytes.length };
  imgCachePut(key, ent);
  return ent;
}

// ---------- 复制图片（写系统剪贴板） ----------
// 目标：复制出来是**真正的图片**（可直接粘到桌面/微信/Word），不是 base64 文本。
// 首选交内核写 Win32 剪贴板（CF_DIB + CF_HDROP）：WebView2 自己写只注册 PNG 自有格式，资源管理器读不到。
// 关键纪律：**先解码校验再转 PNG** —— 把坏字节直接塞给剪贴板就是那条
// 『Failed to read or decode ClipboardItemData for type image/png』。
function imgIsPng(b){
  return !!b && b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
}
// 字节 → 应用的旋转角度的 PNG（同时也是一次解码校验）
async function imgToPngBlob(bytes, mime, deg){
  const d = ((Number(deg) || 0) % 360 + 360) % 360;
  if(d === 0 && imgIsPng(bytes) && imgState.natW > 0) return new Blob([bytes], { type: 'image/png' });   // 不重编码、不碰 canvas 尺寸上限
  const blob = new Blob([bytes], { type: mime || 'image/png' });
  let bmp;
  try{ bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' }); }
  catch(e){ bmp = await createImageBitmap(blob); }
  const swap = d === 90 || d === 270;
  const w = swap ? bmp.height : bmp.width;
  const h = swap ? bmp.width : bmp.height;
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d');
  ctx.translate(w / 2, h / 2);
  ctx.rotate(d * Math.PI / 180);
  ctx.drawImage(bmp, -bmp.width / 2, -bmp.height / 2);
  if(bmp.close) try{ bmp.close(); }catch(_){}
  return await new Promise((res, rej) => cv.toBlob(b => b ? res(b) : rej(new Error(QI18N.t('di.png_convert_fail'))), 'image/png'));
}
async function copyImageBlob(bytes, mime, deg){
  if(!bytes || !bytes.length) throw new Error(QI18N.t('dp.no_img_bytes'));
  let pngBlob;
  try{ pngBlob = await imgToPngBlob(bytes, mime, deg); }
  catch(e){ const err = new Error(QI18N.t('di.decode_fail')); err.kind = 'decode'; throw err; }
  // 首选：交内核用 Win32 写剪贴板（CF_DIB + CF_HDROP）—— 桌面/资源管理器/微信都认。
  try{
    const buf = await pngBlob.arrayBuffer();
    const r = await fetch(CORE + '/api/clipboard/image', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ pngBase64: bytesToBase64(new Uint8Array(buf)) })
    });
    const d = await r.json().catch(()=>({}));
    if(r.ok && d && d.ok) return;
    throw new Error((d && d.error) || ('HTTP ' + r.status));
  }catch(err){
    // 兜底：内核不可用（纯前端预览）时退回浏览器 Clipboard API（资源管理器可能仍粘不出文件）
    if(navigator.clipboard && typeof ClipboardItem !== 'undefined'){
      try{
        await navigator.clipboard.write([ new ClipboardItem({ 'image/png': pngBlob }) ]);
        return;
      }catch(e2){
        const er = new Error(QI18N.t('di.clip_fail')); er.kind = 'clipboard'; throw er;
      }
    }
    const er = new Error(QI18N.t('di.clip_fail')); er.kind = 'clipboard'; throw er;
  }
}
function imgErrText(e, f){
  if(e && e.kind === 'decode')    return QI18N.t('di.decode_fail');
  if(e && e.kind === 'clipboard') return QI18N.t('di.clip_fail');
  if(e && e.kind === 'bytes')     return String(e.message || QI18N.t('di.read_img_fail'));
  if(f && !imgBase64Usable(f) && !f.respBodyFile) return imgNoBytesReason(f);
  return String((e && e.message) || e || QI18N.t('fa.unknown_error'));
}
async function copyRespImage(f){
  try{
    const ent = await imgEnsure(f);
    const bytes = new Uint8Array(await ent.blob.arrayBuffer());
    await copyImageBlob(bytes, ent.mime, imgState.deg);
    toast(QI18N.t('di.copied_img'));
  }catch(e){
    // 只有「字节确实存在」时才给「另存为」出口，避免给一个点了也失败的按钮
    const canSave = !!(f && (imgBase64Usable(f) || f.respBodyFile));
    const msg = QI18N.t('di.copy_img_fail', { msg: imgErrText(e, f) });
    if(canSave) toast(msg, { act: { label: QI18N.t('dp.save_as_btn'), onClick: function(){ imgSave(f); } } });
    else toast(msg);
  }
}
// 复制 multipart 里的图片字段（部件自带原始字节与 contentType）
async function copyMultipartImage(part){
  try{
    await copyImageBlob(part && part.bytes, (part && part.contentType) || 'image/png', 0);
    toast(QI18N.t('di.copied_img'));
  }catch(e){
    toast(QI18N.t('di.copy_img_fail', { msg: imgErrText(e, null) }));
  }
}
function imgExtSniff(b){
  if(!b || b.length < 4) return '';
  if(b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if(b[0] === 0xff && b[1] === 0xd8) return 'jpg';
  if(b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'gif';
  if(b[0] === 0x42 && b[1] === 0x4d) return 'bmp';
  if(b.length > 12 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'webp';
  return '';
}
// 另存为：永远保存**解码后的原始字节**（保真，不应用缩放/旋转）
async function imgSave(f){
  try{
    const ent = await imgEnsure(f);
    const bytes = new Uint8Array(await ent.blob.arrayBuffer());
    const ext = imgExtSniff(bytes) || IMG_EXT[respImageSub(f)] || 'png';
    await qingDownload('qing-image.' + ext, new Blob([bytes], { type: ent.mime || 'application/octet-stream' }));
  }catch(e){
    toast(QI18N.t('di.save_img_fail', { msg: imgErrText(e, f) }));
  }
}

// ---------- 查看器：工具条 + 状态机 ----------
// 9 个按钮（id 与 tooltip 一一对应，断言 assert_respimage 会逐字核对）
function getImgActsHtml(){
  const _imgFmtTip = (s) => (window.QPLAT && QPLAT.formatShortcutText ? QPLAT.formatShortcutText(s) : s);
  return `
          <button class="tb" data-imgact="in"     data-tip="${esc(_imgFmtTip(QI18N.t('dp.img_zoom_out') + ' (Alt+-)'))}">${qSvg('ic_action_zoom_out')}</button>
          <button class="tb" data-imgact="out"    data-tip="${esc(_imgFmtTip(QI18N.t('dp.img_zoom_in') + ' (Alt++)'))}">${qSvg('ic_action_zoom_in')}</button>
          <button class="tb" data-imgact="actual" data-tip="${esc(_imgFmtTip(QI18N.t('dp.img_actual_tip') + ' 1:1 (Alt+1)'))}"><span class="img-1to1">1:1</span></button>
          <button class="tb" data-imgact="fit"    data-tip="${esc(_imgFmtTip(QI18N.t('dp.img_fit_tip') + ' (Alt+0)'))}">${qSvg('ic_action_expand')}</button>
          <button class="tb" data-imgact="rotl"   data-tip="${esc(_imgFmtTip(QI18N.t('dp.img_rot_l') + ' (Alt+Shift+R)'))}">${qSvg('ic_action_rotate', 'qi u-flip-x')}</button>
          <button class="tb" data-imgact="rotr"   data-tip="${esc(_imgFmtTip(QI18N.t('dp.img_rot_r') + ' (Alt+R)'))}">${qSvg('ic_action_rotate')}</button>
          <button class="tb" data-imgact="bound"  data-tip="${esc(_imgFmtTip(QI18N.t('dp.img_bound_tip') + ' (Alt+B)'))}">${qSvg('ui_bound')}</button>
          <button class="tb" data-imgact="reset"  data-tip="${esc(QI18N.t('dp.img_reset_tip'))}">${qSvg('ic_action_zoom_reset')}</button>
          <button class="tb" data-imgact="save"   data-tip="${esc(QI18N.t('dp.save_as_btn'))}">${qSvg('ic_action_download')}</button>`;
}
Object.defineProperty(window, 'IMG_ACTS_HTML', { get: getImgActsHtml, configurable: true });
function renderImageView(f){
  const kind = imageKindLabel(f);
  const size = fmtSize(f.respBodySize || f.respSize || 0);
  return `
    <div class="img-view" data-img-ext="${esc(IMG_EXT[respImageSub(f)] || 'png')}">
      <div class="img-bar">
        <span class="img-info"><b class="img-kind">${esc(kind)}</b><span class="img-sep">|</span><span class="img-dim">…</span><span class="img-sep">|</span><span class="img-size">${esc(size)}</span></span>
        <span class="img-mode"></span>
      </div>
      <div class="img-stage"><div class="img-loading" aria-busy="true">${esc(QI18N.t('di.loading_img'))}</div></div>
    </div>`;
}

// 每次渲染图片视图都归位；gz 标记「当前字节来自解压端点」（复制时不要再叠加旋转以外的处理）
const imgState = { mode:'fit', zoom:1, deg:0, dx:0, dy:0, border:false, natW:0, natH:0, stageW:0, stageH:0, bytes:0, mime:'' };
let _imgDragMove = null, _imgDragUp = null, _imgHotkeysBound = false, _imgSeq = 0, _imgRO = null;
function resetImgState(){
  imgState.mode = 'fit'; imgState.zoom = 1; imgState.deg = 0;
  imgState.dx = 0; imgState.dy = 0; imgState.border = false;
  imgState.natW = 0; imgState.natH = 0; imgState.stageW = 0; imgState.stageH = 0;
  imgState.bytes = 0; imgState.mime = '';
}
function imgEl(){ return document.querySelector('#respBody .img-el'); }
function imgStageEl(){ return document.querySelector('#respBody .img-stage'); }
function imgRotated(){ return ((imgState.deg % 180) + 180) % 180 === 90; }
// 适应窗口：contain 且**不放大**（小图保持 1:1，不被拉糊）；旋转 90° 时按交换后的宽高算
function imgFitZoom(){
  const w0 = imgState.natW, h0 = imgState.natH;
  const sw = imgState.stageW, sh = imgState.stageH;
  if(!w0 || !h0 || !sw || !sh) return 1;
  const rot = imgRotated();
  const w = rot ? h0 : w0, h = rot ? w0 : h0;
  return Math.max(0.05, Math.min(1, sw / w, sh / h));
}
// 小图不允许拖出画布：按缩放后的可视尺寸钳制平移量
function imgClamp(){
  if(!imgState.natW || !imgState.natH || !imgState.stageW || !imgState.stageH){ imgState.dx = 0; imgState.dy = 0; return; }
  const rot = imgRotated();
  const bw = (rot ? imgState.natH : imgState.natW) * imgState.zoom;
  const bh = (rot ? imgState.natW : imgState.natH) * imgState.zoom;
  const mx = Math.max(0, (bw - imgState.stageW) / 2);
  const my = Math.max(0, (bh - imgState.stageH) / 2);
  imgState.dx = Math.max(-mx, Math.min(mx, imgState.dx));
  imgState.dy = Math.max(-my, Math.min(my, imgState.dy));
}
function imgModeText(){
  const z = Math.round(imgState.zoom * 100);
  // 放得下时「适应窗口」就是 100%，直接写 100%；缩过才标「适应」
  if(imgState.mode === 'fit' && imgState.zoom < 0.999) return QI18N.t('dp.img_fit') + ' · ' + z + '%';
  return z + '%';
}
function imgApply(){
  const el = imgEl();
  if(!el) return;
  el.style.transform = `translate(${imgState.dx}px, ${imgState.dy}px) rotate(${imgState.deg}deg) scale(${imgState.zoom})`;
  el.classList.toggle('bordered', !!imgState.border);
  const mode = document.querySelector('#respBody .img-mode');
  if(mode) mode.textContent = imgModeText();
  const bb = document.querySelector('#respImgActs [data-imgact="bound"]');
  if(bb) bb.classList.toggle('on', !!imgState.border);
}
function imgSetMode(m){
  imgState.mode = m;
  if(m === 'fit'){ imgState.zoom = imgFitZoom(); imgState.dx = 0; imgState.dy = 0; }
  else if(m === 'actual'){ imgState.zoom = 1; imgState.dx = 0; imgState.dy = 0; }
  imgClamp(); imgApply();
}
// 指针锚点缩放：t' = t + (1-k)·(P - C - t)（与旋转角无关，推导见 PLAN §8）
function imgZoomBy(k, anchor){
  const stage = imgStageEl();
  if(!stage || !imgState.natW) return;
  const rect = stage.getBoundingClientRect();
  const C = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  const P = anchor || C;
  const z2 = Math.min(16, Math.max(0.05, imgState.zoom * k));
  const real = z2 / imgState.zoom;
  if(!isFinite(real) || real === 1) return;
  imgState.dx += (1 - real) * (P.x - C.x - imgState.dx);
  imgState.dy += (1 - real) * (P.y - C.y - imgState.dy);
  imgState.zoom = z2;
  imgState.mode = 'custom';
  imgClamp(); imgApply();
}
function imgRotate(d){
  imgState.deg = (imgState.deg + d + 360) % 360;
  if(imgState.mode === 'fit'){ imgState.zoom = imgFitZoom(); imgState.dx = 0; imgState.dy = 0; }
  imgClamp(); imgApply();
}
function imgFail(stage, f, err){
  if(!stage) return;
  const kind = (err && err.kind) || '';
  const noBytes = kind === 'nobytes';
  const readFail = kind === 'bytes';
  const title = noBytes ? QI18N.t('di.no_img_title') : (readFail ? QI18N.t('di.read_img_fail') : QI18N.t('di.decode_img_title'));
  let detail;
  if(noBytes)       detail = String((err && err.message) || imgNoBytesReason(f));
  else if(readFail) detail = String((err && err.message) || QI18N.t('di.read_img_fail'));
  else              detail = String((err && err.message) || QI18N.t('di.bytes_decode_fail'));
  stage.innerHTML = '<div class="img-msg">'
    + '<div class="img-msg-t">' + title + '</div>'
    + '<div class="img-msg-d">' + esc(detail) + '</div>'
    + '<div class="img-msg-acts">'
    + (f && f.respBodyFile ? '<button class="btn" type="button" data-imgfail="load">' + esc(QI18N.t('di.retry_load')) + '</button>' : '')
    + '<button class="btn" type="button" data-imgfail="hex">' + esc(QI18N.t('di.view_hex')) + '</button>'
    + '</div></div>';
}
function imgBindFailActions(f, box, seq){
  const stage = box.querySelector('.img-stage');
  if(!stage) return;
  stage.querySelectorAll('[data-imgfail]').forEach(function(b){
    b.onclick = function(){
      if(b.dataset.imgfail === 'hex'){
        if(window._QDetail && typeof window._QDetail.setTempViewOnce === 'function') window._QDetail.setTempViewOnce('resp', 'body', f, 'hex');
        else state.respView = 'hex';
        if(state._detailCache) renderDetailBody(state._detailCache);
        return;
      }
      imgStartLoad(f, box, seq);
    };
  });
}
async function imgStartLoad(f, box, seq){
  const stage = box.querySelector('.img-stage');
  if(!stage) return;
  stage.innerHTML = '<div class="img-loading" aria-busy="true">' + esc(QI18N.t('di.loading_img')) + '</div>';
  try{
    const ent = await imgEnsure(f);
    if(seq !== _imgSeq) return;
    const img = new Image();
    img.className = 'img-el'; img.tabIndex = 0;
    img.alt = QI18N.t('di.resp_img_alt');
    img.decoding = 'async';
    img.style.visibility = 'hidden';   // 套好 fit 再显示，避免闪一下原尺寸
    img.src = ent.url;
    try{ await img.decode(); }catch(e){ const er = new Error(QI18N.t('di.bytes_decode_fail')); er.kind = 'decode'; throw er; }
    if(seq !== _imgSeq) return;
    stage.innerHTML = '';
    stage.appendChild(img);
    imgState.natW = img.naturalWidth || 0;
    imgState.natH = img.naturalHeight || 0;
    imgState.bytes = ent.size;
    imgState.mime = ent.mime;
    const rect = stage.getBoundingClientRect();
    imgState.stageW = rect.width;
    imgState.stageH = rect.height;
    const dim = box.querySelector('.img-dim');
    if(dim) dim.textContent = imgState.natW ? (imgState.natW + ' x ' + imgState.natH) : '—';
    const sz = box.querySelector('.img-size');
    if(sz){
      const tx = Number(f.respBodySize || f.respSize || 0);
      sz.textContent = fmtSize(ent.size) + (tx && tx !== ent.size ? QI18N.t('di.transfer_size', { size: fmtSize(tx) }) : '');
    }
    imgSetMode('fit');
    img.style.visibility = '';
    imgBindGestures(stage, img);
  }catch(err){
    if(seq !== _imgSeq) return;
    imgFail(stage, f, err);
    imgBindFailActions(f, box, seq);
  }
}
function imgBindGestures(stage, el){
  stage.onwheel = function(e){
    if(!imgState.natW) return;
    e.preventDefault();
    imgZoomBy(e.deltaY < 0 ? 1.1 : 1/1.1, { x: e.clientX, y: e.clientY });
  };
  stage.ondblclick = function(){
    if(!imgState.natW) return;
    imgSetMode(imgState.mode === 'fit' ? 'actual' : 'fit');
  };
  // 拖拽平移：move/up 挂 document（移出画布也能继续拖），每次重渲染先解绑上一次
  if(_imgDragMove) document.removeEventListener('mousemove', _imgDragMove);
  if(_imgDragUp)   document.removeEventListener('mouseup', _imgDragUp);
  let drag = null;
  _imgDragMove = function(e){
    if(!drag) return;
    imgState.dx = drag.dx + (e.clientX - drag.x);
    imgState.dy = drag.dy + (e.clientY - drag.y);
    imgClamp(); imgApply();
  };
  _imgDragUp = function(){ if(drag){ drag = null; stage.classList.remove('dragging'); } };
  stage.onmousedown = function(e){
    if(e.button !== 0) return;
    const rect = stage.getBoundingClientRect();
    imgState.stageW = rect.width; imgState.stageH = rect.height;
    drag = { x: e.clientX, y: e.clientY, dx: imgState.dx, dy: imgState.dy };
    stage.classList.add('dragging');
    e.preventDefault();
  };
  document.addEventListener('mousemove', _imgDragMove);
  document.addEventListener('mouseup', _imgDragUp);
}
function imgBindActs(f, box){
  document.querySelectorAll('#respImgActs [data-imgact]').forEach(function(b){
    b.onclick = function(){
      const a = b.dataset.imgact;
      if(a === 'in')          imgZoomBy(1/1.25, null);
      else if(a === 'out')    imgZoomBy(1.25, null);
      else if(a === 'actual') imgSetMode('actual');
      else if(a === 'fit')    imgSetMode('fit');
      else if(a === 'rotl')   imgRotate(-90);
      else if(a === 'rotr')   imgRotate(90);
      else if(a === 'bound'){ imgState.border = !imgState.border; imgApply(); }
      else if(a === 'reset'){ imgState.deg = 0; imgSetMode('fit'); }
      else if(a === 'save')   imgSave(f);
    };
  });
}

function bindImageView(){
  const box = document.querySelector('#respBody .img-view');
  if(!box) return;
  const stage = box.querySelector('.img-stage');
  if(!stage) return;
  const f = state._detailCache;
  if(!f) return;

  resetImgState();
  const seq = ++_imgSeq;
  imgBindActs(f, box);

  // 面板尺寸变化（拖分栏 / 切布局）时重算适应窗口
  if(typeof ResizeObserver !== 'undefined'){
    if(_imgRO){ try{ _imgRO.disconnect(); }catch(_){} }
    _imgRO = new ResizeObserver(function(){
      const rect = stage.getBoundingClientRect();
      imgState.stageW = rect.width; imgState.stageH = rect.height;
      if(imgState.mode === 'fit' && imgState.natW){
        imgState.zoom = imgFitZoom(); imgState.dx = 0; imgState.dy = 0;
      }
      imgClamp(); imgApply();
    });
    try{ _imgRO.observe(stage); }catch(_){}
  }

  // 大图（>16MB）不自动拉：点一下再读，避免打开会话就卡
  const needFull = !imgBase64Usable(f);
  const sizeHint = Math.max(Number(f.respBodySize || 0), Number(f.respBodyFileSize || 0));
  if(needFull && f.respBodyFile && sizeHint > IMG_FULL_AUTO_MAX){
    stage.innerHTML = '<div class="img-msg">'
      + '<div class="img-msg-t">' + esc(QI18N.t('di.large_img_title', { size: fmtSize(sizeHint) })) + '</div>'
      + '<div class="img-msg-d">' + esc(QI18N.t('di.large_img_desc')) + '</div>'
      + '<div class="img-msg-acts"><button class="btn" type="button" data-imgfail="load">' + esc(QI18N.t('di.load_full_img')) + '</button>'
      + '<button class="btn" type="button" data-imgfail="hex">' + esc(QI18N.t('di.view_hex')) + '</button></div></div>';
    imgBindFailActions(f, box, seq);
    return;
  }
  imgStartLoad(f, box, seq);

  // Alt 快捷键（只在图片视图存在时生效，避免和全局快捷键打架）
  if(!_imgHotkeysBound){
    _imgHotkeysBound = true;
    document.addEventListener('keydown', function(e){
      if(!e.altKey) return;
      const v = document.querySelector('#respBody .img-view');
      if(!v) return;
      const k = window.QPLAT ? QPLAT.eventKey(e) : String(e.key || '').toLowerCase();
      let act = null;
      if(k === '+' || k === '=' || e.code === 'Equal') act = 'out';
      else if(k === '-' || k === '_' || e.code === 'Minus') act = 'in';
      else if(k === '1') act = 'actual';
      else if(k === '0') act = 'fit';
      else if(k === 'b') act = 'bound';
      else if(k === 'r') act = e.shiftKey ? 'rotl' : 'rotr';
      if(!act) return;
      e.preventDefault();
      const btn = v.querySelector('[data-imgact="' + act + '"]');
      if(btn) btn.click();
    });
  }
}
// ==================== 请求体「图片」查看器 ====================
// 与响应侧同一套 9 个按钮；差异只在字节来源（reqBodyBytes / body/decoded?side=req）
// 与 DOM 根（#reqBody / #reqImgActs）。
const reqImgState = { mode:'fit', zoom:1, deg:0, dx:0, dy:0, border:false, natW:0, natH:0, stageW:0, stageH:0, bytes:0, mime:'' };
let _reqImgRO = null, _reqImgSeq = 0, _reqImgDragMove = null, _reqImgDragUp = null;
const _reqImgCache = new Map();
function reqImgCacheGet(id){
  const e = _reqImgCache.get(id);
  if(e){ _reqImgCache.delete(id); _reqImgCache.set(id, e); }
  return e || null;
}
function reqImgCachePut(id, ent){
  const old = _reqImgCache.get(id);
  if(old){ try{ URL.revokeObjectURL(old.url); }catch(_){} _reqImgCache.delete(id); }
  _reqImgCache.set(id, ent);
  while(_reqImgCache.size > IMG_CACHE_MAX){
    const k = _reqImgCache.keys().next().value;
    const v = _reqImgCache.get(k);
    try{ URL.revokeObjectURL(v.url); }catch(_){}
    _reqImgCache.delete(k);
  }
}
function reqImageKindLabel(f){
  const sub = reqImageSub(f);
  if(IMG_KIND[sub]) return IMG_KIND[sub];
  const m = /\.([a-z0-9]+)(?:$|[?#])/i.exec(f.path || f.url || '');
  if(m && IMG_KIND[m[1].toLowerCase()]) return IMG_KIND[m[1].toLowerCase()];
  return sub ? sub.toUpperCase() : 'IMG';
}
function reqImageExt(f){ return IMG_EXT[reqImageSub(f)] || 'png'; }
function reqImgRoot(){ return document.querySelector('#reqBody .img-view'); }
function reqImgEl(){ return document.querySelector('#reqBody .img-el'); }
function reqImgStageEl(){ return document.querySelector('#reqBody .img-stage'); }
function reqImgRotated(){ return ((reqImgState.deg % 180) + 180) % 180 === 90; }
function reqImgFitZoom(){
  const w0 = reqImgState.natW, h0 = reqImgState.natH;
  const sw = reqImgState.stageW, sh = reqImgState.stageH;
  if(!w0 || !h0 || !sw || !sh) return 1;
  const rot = reqImgRotated();
  const w = rot ? h0 : w0, h = rot ? w0 : h0;
  return Math.max(0.05, Math.min(1, sw / w, sh / h));
}
function reqImgClamp(){
  if(!reqImgState.natW || !reqImgState.natH || !reqImgState.stageW || !reqImgState.stageH){ reqImgState.dx = 0; reqImgState.dy = 0; return; }
  const rot = reqImgRotated();
  const bw = (rot ? reqImgState.natH : reqImgState.natW) * reqImgState.zoom;
  const bh = (rot ? reqImgState.natW : reqImgState.natH) * reqImgState.zoom;
  const mx = Math.max(0, (bw - reqImgState.stageW) / 2);
  const my = Math.max(0, (bh - reqImgState.stageH) / 2);
  reqImgState.dx = Math.max(-mx, Math.min(mx, reqImgState.dx));
  reqImgState.dy = Math.max(-my, Math.min(my, reqImgState.dy));
}
function reqImgModeText(){
  const z = Math.round(reqImgState.zoom * 100);
  // 与响应侧同口径：放得下就是 100%，缩过才标「适应」
  if(reqImgState.mode === 'fit' && reqImgState.zoom < 0.999) return QI18N.t('dp.img_fit') + ' · ' + z + '%';
  return z + '%';
}
function reqImgApply(){
  const el = reqImgEl();
  if(!el) return;
  el.style.transform = `translate(${reqImgState.dx}px, ${reqImgState.dy}px) rotate(${reqImgState.deg}deg) scale(${reqImgState.zoom})`;
  el.classList.toggle('bordered', !!reqImgState.border);
  const mode = document.querySelector('#reqBody .img-mode');
  if(mode) mode.textContent = reqImgModeText();
  const bb = document.querySelector('#reqImgActs [data-imgact="bound"]');
  if(bb) bb.classList.toggle('on', !!reqImgState.border);
}
function reqImgSetMode(m){
  reqImgState.mode = m;
  if(m === 'fit'){ reqImgState.zoom = reqImgFitZoom(); reqImgState.dx = 0; reqImgState.dy = 0; }
  else if(m === 'actual'){ reqImgState.zoom = 1; reqImgState.dx = 0; reqImgState.dy = 0; }
  reqImgClamp(); reqImgApply();
}
function reqImgZoomBy(k, anchor){
  const stage = reqImgStageEl();
  if(!stage || !reqImgState.natW) return;
  const rect = stage.getBoundingClientRect();
  const C = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  const P = anchor || C;
  const z2 = Math.min(16, Math.max(0.05, reqImgState.zoom * k));
  const real = z2 / reqImgState.zoom;
  if(!isFinite(real) || real === 1) return;
  reqImgState.dx += (1 - real) * (P.x - C.x - reqImgState.dx);
  reqImgState.dy += (1 - real) * (P.y - C.y - reqImgState.dy);
  reqImgState.zoom = z2;
  reqImgState.mode = 'custom';
  reqImgClamp(); reqImgApply();
}
function reqImgRotate(d){
  reqImgState.deg = (reqImgState.deg + d + 360) % 360;
  if(reqImgState.mode === 'fit'){ reqImgState.zoom = reqImgFitZoom(); reqImgState.dx = 0; reqImgState.dy = 0; }
  reqImgClamp(); reqImgApply();
}
async function reqImgBytes(f){
  // 去截断 / lite：请求体被剥离或内存副本不完整时直接走端点取全量字节
  if(f && (isReqBodyLite(f) || f.bodyLite || reqPartial(f))){
    const r = await fetch(flowApiBase(f.id, flowSource(f)) + '/body/decoded?side=req');
    if(!r.ok){
      const d = await r.json().catch(() => ({}));
      const e = new Error((d && d.error) || ('HTTP ' + r.status));
      e.kind = 'bytes';
      throw e;
    }
    const buf = new Uint8Array(await r.arrayBuffer());
    const mime = String(r.headers.get('Content-Type') || reqImageMime(f)).split(';')[0].trim();
    return { bytes: buf, mime, truncated: r.headers.get('X-Qing-Body-Truncated') === '1' };
  }
  const bytes = reqBodyBytes(f);
  if(!bytes || !bytes.length){
    const e = new Error(QI18N.t('di.no_req_img_bytes'));
    e.kind = 'nobytes';
    throw e;
  }
  return { bytes, mime: reqImageMime(f), truncated: !!f.reqTruncated };
}
async function reqImgEnsure(f){
  const key = 'req:' + flowRefKey(f.id, flowSource(f));
  const hit = reqImgCacheGet(key);
  if(hit) return hit;
  const got = await reqImgBytes(f);
  const blob = new Blob([got.bytes], { type: got.mime || 'image/png' });
  const ent = { blob, url: URL.createObjectURL(blob), mime: got.mime, size: got.bytes.length, truncated: !!got.truncated };
  reqImgCachePut(key, ent);
  return ent;
}
function reqImgFail(stage, f, err){
  if(!stage) return;
  const kind = (err && err.kind) || '';
  const noBytes = kind === 'nobytes';
  const readFail = kind === 'bytes';
  const title = noBytes ? QI18N.t('di.no_req_img_bytes') : (readFail ? QI18N.t('df.load_req_body_fail', { msg: '' }) : QI18N.t('di.decode_img_title'));
  const detail = noBytes
    ? QI18N.t('di.req_img_missing_desc')
    : String((err && err.message) || QI18N.t('di.bytes_decode_fail'));
  stage.innerHTML = '<div class="img-msg">'
    + '<div class="img-msg-t">' + title + '</div>'
    + '<div class="img-msg-d">' + esc(detail) + '</div>'
    + '<div class="img-msg-acts">'
    + '<button class="btn" type="button" data-reqimgfail="load">' + esc(QI18N.t('di.retry_load')) + '</button>'
    + '<button class="btn" type="button" data-reqimgfail="hex">' + esc(QI18N.t('di.view_hex')) + '</button>'
    + '</div></div>';
}
function reqImgBindFailActions(f, box, seq){
  const stage = box.querySelector('.img-stage');
  if(!stage) return;
  stage.querySelectorAll('[data-reqimgfail]').forEach(function(b){
    b.onclick = function(){
      if(b.dataset.reqimgfail === 'hex'){
        if(window._QDetail && typeof window._QDetail.setTempViewOnce === 'function') window._QDetail.setTempViewOnce('req', 'body', f, 'hex');
        else state.reqBodyView = 'hex';
        if(state._detailCache) renderDetailBody(state._detailCache);
        return;
      }
      reqImgStartLoad(f, box, seq);
    };
  });
}
async function reqImgStartLoad(f, box, seq){
  const stage = box.querySelector('.img-stage');
  if(!stage) return;
  stage.innerHTML = '<div class="img-loading" aria-busy="true">' + esc(QI18N.t('di.loading_img')) + '</div>';
  try{
    const ent = await reqImgEnsure(f);
    if(seq !== _reqImgSeq) return;
    const img = new Image();
    img.className = 'img-el'; img.tabIndex = 0;
    img.alt = QI18N.t('di.req_img_alt');
    img.decoding = 'async';
    img.src = ent.url;
    try{ await img.decode(); }catch(e){ const er = new Error(QI18N.t('di.bytes_decode_fail')); er.kind = 'decode'; throw er; }
    if(seq !== _reqImgSeq) return;
    stage.innerHTML = '';
    stage.appendChild(img);
    reqImgState.natW = img.naturalWidth || 0;
    reqImgState.natH = img.naturalHeight || 0;
    reqImgState.bytes = ent.size;
    reqImgState.mime = ent.mime;
    const rect = stage.getBoundingClientRect();
    reqImgState.stageW = rect.width;
    reqImgState.stageH = rect.height;
    const dim = box.querySelector('.img-dim');
    if(dim) dim.textContent = reqImgState.natW ? (reqImgState.natW + ' x ' + reqImgState.natH) : '—';
    const sz = box.querySelector('.img-size');
    if(sz){
      const tx = Number(f.reqBodySize || f.reqSize || 0);
      sz.textContent = fmtSize(ent.size) + (ent.truncated ? QI18N.t('di.truncated_tag') : '') + (tx && tx !== ent.size ? QI18N.t('di.transfer_size', { size: fmtSize(tx) }) : '');
    }
    reqImgSetMode('fit');
    reqImgBindGestures(stage, img);
  }catch(err){
    if(seq !== _reqImgSeq) return;
    reqImgFail(stage, f, err);
    reqImgBindFailActions(f, box, seq);
  }
}
function reqImgBindGestures(stage, el){
  stage.onwheel = function(e){
    if(!reqImgState.natW) return;
    e.preventDefault();
    reqImgZoomBy(e.deltaY < 0 ? 1.1 : 1/1.1, { x: e.clientX, y: e.clientY });
  };
  stage.ondblclick = function(){
    if(!reqImgState.natW) return;
    reqImgSetMode(reqImgState.mode === 'fit' ? 'actual' : 'fit');
  };
  if(_reqImgDragMove) document.removeEventListener('mousemove', _reqImgDragMove);
  if(_reqImgDragUp)   document.removeEventListener('mouseup', _reqImgDragUp);
  let drag = null;
  _reqImgDragMove = function(e){
    if(!drag) return;
    reqImgState.dx = drag.dx + (e.clientX - drag.x);
    reqImgState.dy = drag.dy + (e.clientY - drag.y);
    reqImgClamp(); reqImgApply();
  };
  _reqImgDragUp = function(){ if(drag){ drag = null; stage.classList.remove('dragging'); } };
  stage.onmousedown = function(e){
    if(e.button !== 0) return;
    const rect = stage.getBoundingClientRect();
    reqImgState.stageW = rect.width; reqImgState.stageH = rect.height;
    drag = { x: e.clientX, y: e.clientY, dx: reqImgState.dx, dy: reqImgState.dy };
    stage.classList.add('dragging');
    e.preventDefault();
  };
  document.addEventListener('mousemove', _reqImgDragMove);
  document.addEventListener('mouseup', _reqImgDragUp);
}
function reqImgBindActs(f, box){
  document.querySelectorAll('#reqImgActs [data-imgact]').forEach(function(b){
    b.onclick = function(){
      const a = b.dataset.imgact;
      if(a === 'in')          reqImgZoomBy(1/1.25, null);
      else if(a === 'out')    reqImgZoomBy(1.25, null);
      else if(a === 'actual') reqImgSetMode('actual');
      else if(a === 'fit')    reqImgSetMode('fit');
      else if(a === 'rotl')   reqImgRotate(-90);
      else if(a === 'rotr')   reqImgRotate(90);
      else if(a === 'bound'){ reqImgState.border = !reqImgState.border; reqImgApply(); }
      else if(a === 'reset'){ reqImgState.deg = 0; reqImgSetMode('fit'); }
      else if(a === 'save')   reqImgSave(f);
    };
  });
}
function bindReqImageView(){
  if(state.reqTab !== 'body') return;
  const box = reqImgRoot();
  if(!box) return;
  const f = state._detailCache;
  if(!f) return;
  if(currentReqViewKey(f) !== 'image') return;
  const stage = box.querySelector('.img-stage');
  if(!stage) return;
  reqImgState.mode = 'fit'; reqImgState.zoom = 1; reqImgState.deg = 0;
  reqImgState.dx = 0; reqImgState.dy = 0; reqImgState.border = false;
  reqImgState.natW = 0; reqImgState.natH = 0; reqImgState.stageW = 0; reqImgState.stageH = 0;
  const seq = ++_reqImgSeq;
  reqImgBindActs(f, box);
  if(typeof ResizeObserver !== 'undefined'){
    if(_reqImgRO){ try{ _reqImgRO.disconnect(); }catch(_){} }
    _reqImgRO = new ResizeObserver(function(){
      const rect = stage.getBoundingClientRect();
      reqImgState.stageW = rect.width; reqImgState.stageH = rect.height;
      if(reqImgState.mode === 'fit' && reqImgState.natW){
        reqImgState.zoom = reqImgFitZoom(); reqImgState.dx = 0; reqImgState.dy = 0;
      }
      reqImgClamp(); reqImgApply();
    });
    try{ _reqImgRO.observe(stage); }catch(_){}
  }
  reqImgStartLoad(f, box, seq);
}
async function copyReqImage(f){
  try{
    const ent = await reqImgEnsure(f);
    const bytes = new Uint8Array(await ent.blob.arrayBuffer());
    await copyImageBlob(bytes, ent.mime, reqImgState.deg);
    toast(QI18N.t('di.copied_img'));
  }catch(e){
    toast(QI18N.t('di.copy_img_fail', { msg: imgErrText(e, null) }));
  }
}
async function reqImgSave(f){
  try{
    const ent = await reqImgEnsure(f);
    const bytes = new Uint8Array(await ent.blob.arrayBuffer());
    const ext = imgExtSniff(bytes) || reqImageExt(f) || 'png';
    await qingDownload('qing-request-image.' + ext, new Blob([bytes], { type: ent.mime || 'application/octet-stream' }));
  }catch(e){
    toast(QI18N.t('di.save_img_fail', { msg: imgErrText(e, null) }));
  }
}
function renderReqImageView(f){
  const kind = reqImageKindLabel(f);
  const size = fmtSize(f.reqBodySize || f.reqSize || 0);
  return `
    <div class="img-view" data-img-ext="${esc(reqImageExt(f))}">
      <div class="img-bar">
        <span class="img-info"><b class="img-kind">${esc(kind)}</b><span class="img-sep">|</span><span class="img-dim">…</span><span class="img-sep">|</span><span class="img-size">${esc(size)}</span></span>
        <span class="img-mode"></span>
      </div>
      <div class="img-stage"><div class="img-loading" aria-busy="true">${esc(QI18N.t('di.loading_img'))}</div></div>
    </div>`;
}

// Phase 3 A3：SSE 实时流面板（事件表增量轮询 / 原始流双视图）。
var _ssePanel = null;
function stopSsePoll(){
  if(_ssePanel && _ssePanel.timer){ clearTimeout(_ssePanel.timer); _ssePanel.timer = 0; }
}
function renderSseTab(f){
  stopSsePoll();
  if(!f) return '<div class="det-scroll"><div class="empty-hdr">' + esc(QI18N.t('di.no_sse_body')) + '</div></div>';
  const fid = f.id;
  const keepMode = (_ssePanel && _ssePanel.flowId === fid) ? _ssePanel.mode : 'events';
  const keepFilter = (_ssePanel && _ssePanel.flowId === fid) ? (_ssePanel.filter || '') : '';
  const keepCs = (_ssePanel && _ssePanel.flowId === fid) ? !!_ssePanel.filterCs : false;
  const keepRe = (_ssePanel && _ssePanel.flowId === fid) ? !!_ssePanel.filterRe : false;
  _ssePanel = { flowId: fid, mode: keepMode, filter: keepFilter, filterCs: keepCs, filterRe: keepRe, filterCur: 0, findCtrl: null, events: [], open: !!f.pending, total: 0, dropped: 0, timer: 0 };
  const body = f.respBody || '';
  const html = `
    <div class="sse-wrap" data-sse-flow="${esc(fid)}">
      <div class="sse-bar">
        <span class="sse-badge" id="sseStatusBadge">${esc(QI18N.t('di.loading_sse'))}</span>
        ${QFINDBAR.inlineHTML({ id: 'sseFilterInp', placeholder: QI18N.t('di.filter_sse_ph'), value: keepFilter, cs: keepCs, re: keepRe })}
        <div class="sse-mode-grp">
          <button class="tb ${keepMode==='events'?'on':''}" id="sseModeEvents" type="button">${esc(QI18N.t('di.event_stream'))}</button>
          <button class="tb ${keepMode==='raw'?'on':''}" id="sseModeRaw" type="button">${esc(QI18N.t('di.raw_text'))}</button>
        </div>
      </div>
      <div id="sseContent" class="sse-content"></div>
    </div>`;
  setTimeout(() => mountSsePanel(f, body), 0);
  return html;
}
function mountSsePanel(f, rawBody){
  if(!_ssePanel || _ssePanel.flowId !== f.id) return;
  const host = document.querySelector(`.sse-wrap[data-sse-flow="${CSS.escape(f.id)}"]`);
  if(!host) return;
  const bEv = host.querySelector('#sseModeEvents');
  const bRaw = host.querySelector('#sseModeRaw');
  _ssePanel.findCtrl = QFINDBAR.bindInline(host, {
    debounceMs: 90,
    onChange(st){
      if(!_ssePanel) return;
      _ssePanel.filter = st.q;
      _ssePanel.filterCs = st.cs;
      _ssePanel.filterRe = st.re;
      _ssePanel.filterCur = 0;
      paintSseContent(host, rawBody, true);
    },
    onStep(delta){
      if(!_ssePanel) return;
      const box = host.querySelector('#sseContent');
      const hits = box ? box.querySelectorAll('mark.search-mark') : [];
      if(!hits.length) return;
      _ssePanel.filterCur = QFINDBAR.setCurrentHit(hits, (_ssePanel.filterCur || 0) + delta, true);
      if(_ssePanel.findCtrl){
        _ssePanel.findCtrl.updateStatus({
          q: _ssePanel.filter, cur: _ssePanel.filterCur, hits: hits.length,
          rowMatched: _ssePanel._lastMatched, rowTotal: _ssePanel.mode === 'raw' ? 0 : _ssePanel.events.length, err: false
        });
      }
    }
  });
  if(bEv) bEv.addEventListener('click', () => { if(_ssePanel){ _ssePanel.mode = 'events'; bEv.classList.add('on'); bRaw && bRaw.classList.remove('on'); paintSseContent(host, rawBody, false); } });
  if(bRaw) bRaw.addEventListener('click', () => { if(_ssePanel){ _ssePanel.mode = 'raw'; bRaw.classList.add('on'); bEv && bEv.classList.remove('on'); paintSseContent(host, rawBody, false); } });
  pollSseEvents(f, host, rawBody);
}
async function pollSseEvents(f, host, rawBody){
  if(!_ssePanel || _ssePanel.flowId !== f.id || !document.body.contains(host)) return;
  const after = _ssePanel.events.length ? (_ssePanel.events[_ssePanel.events.length - 1].seq + 1) : 0;
  try{
    const base = typeof flowApiBase === 'function' ? flowApiBase(f.id, typeof flowSource === 'function' ? flowSource(f) : '') : `/api/flow/${encodeURIComponent(f.id)}`;
    const resp = await fetch(`${base}/sse?after=${after}`);
    if(resp.ok){
      const d = await resp.json();
      if(!_ssePanel || _ssePanel.flowId !== f.id || !document.body.contains(host)) return;
      if(Array.isArray(d.events) && d.events.length){
        _ssePanel.events = _ssePanel.events.concat(d.events);
      }
      _ssePanel.open = !!d.open;
      _ssePanel.total = d.total || _ssePanel.events.length;
      _ssePanel.dropped = d.dropped || 0;
      paintSseContent(host, rawBody);
      if(_ssePanel.open){
        _ssePanel.timer = setTimeout(() => pollSseEvents(f, host, rawBody), 600);
      }
      return;
    }
  }catch(_){}
  // 历史旧批次或接口回落：若内存已有原始 SSE 文本，直接在前端解析出事件表，避免空白。
  if(_ssePanel && !_ssePanel.events.length && rawBody){
    const parsed = parseSseBodyClient(rawBody);
    if(parsed.length){
      _ssePanel.events = parsed;
      _ssePanel.total = parsed.length;
      _ssePanel.open = false;
    }
  }
  paintSseContent(host, rawBody);
}
function parseSseBodyClient(raw){
  const lines = String(raw || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const out = [];
  let ev = '', id = '', data = [];
  const flush = () => {
    if(!data.length && !ev && !id) return;
    out.push({ seq: out.length, id, event: ev || (data.length ? 'message' : ''), data: data.join('\n'), timeMs: 0 });
    ev = ''; id = ''; data = [];
  };
  for(const ln of lines){
    if(ln === ''){ flush(); continue; }
    if(ln.startsWith(':')) continue;
    const idx = ln.indexOf(':');
    const k = idx < 0 ? ln : ln.slice(0, idx);
    let v = idx < 0 ? '' : ln.slice(idx + 1);
    if(v.startsWith(' ')) v = v.slice(1);
    if(k === 'data') data.push(v);
    else if(k === 'event') ev = v;
    else if(k === 'id') id = v;
  }
  flush();
  return out;
}
function paintSseContent(host, rawBody, scrollCur){
  if(!_ssePanel) return;
  const badge = host.querySelector('#sseStatusBadge');
  const box = host.querySelector('#sseContent');
  if(!box) return;
  if(badge){
    const stText = _ssePanel.open ? QI18N.t('di.sse_live') : QI18N.t('di.sse_ended');
    const dropText = _ssePanel.dropped ? QI18N.t('di.dropped_oldest_n', { n: _ssePanel.dropped }) : '';
    badge.textContent = QI18N.t('di.sse_badge_txt', { st: stText, total: _ssePanel.total, drop: dropText });
    badge.style.color = _ssePanel.open ? 'var(--green, #22c55e)' : 'var(--fg3)';
  }
  const built = QFINDBAR.buildRx(_ssePanel.filter || '', !!_ssePanel.filterCs, !!_ssePanel.filterRe);
  if(_ssePanel.mode === 'raw'){
    box.innerHTML = renderSseRawFallback(rawBody || _ssePanel.events.map(e => (e.event ? `event: ${e.event}\n` : '') + (e.id ? `id: ${e.id}\n` : '') + `data: ${e.data}\n`).join('\n'));
    const hits = built.rx ? QFINDBAR.highlightDom(box, built.rx) : [];
    _ssePanel._lastMatched = 0;
    if(hits.length) _ssePanel.filterCur = QFINDBAR.setCurrentHit(hits, _ssePanel.filterCur || 0, !!scrollCur);
    else _ssePanel.filterCur = 0;
    if(_ssePanel.findCtrl){
      _ssePanel.findCtrl.updateStatus({ q: _ssePanel.filter, cur: _ssePanel.filterCur, hits: hits.length, err: built.err });
    }
    return;
  }
  const list = (!built.err && built.rx) ? _ssePanel.events.filter(e =>
    QFINDBAR.matchText(e.event || '', built.rx) ||
    QFINDBAR.matchText(e.id || '', built.rx) ||
    QFINDBAR.matchText(e.data || '', built.rx)
  ) : _ssePanel.events;
  _ssePanel._lastMatched = list.length;
  if(!list.length){
    box.innerHTML = `<div class="empty-hdr">${esc(_ssePanel.open ? QI18N.t('di.sse_waiting') : QI18N.t('di.sse_empty'))}</div>`;
    if(_ssePanel.findCtrl){
      _ssePanel.findCtrl.updateStatus({ q: _ssePanel.filter, cur: 0, hits: 0, rowMatched: 0, rowTotal: _ssePanel.events.length, err: built.err });
    }
    return;
  }
  const lazyRaw = new Map();
  const rows = list.map(ev => {
    const dt = ev.timeMs ? new Date(ev.timeMs).toTimeString().slice(0, 8) : '';
    const rawData = ev.data || '';
    let dataCell = rawData.length > 262144
      ? `${esc(rawData.slice(0, 4096))}… <span class="muted">${esc(QI18N.t('di.omitted_kb', { kb: (rawData.length / 1024).toFixed(1) }))}</span>`
      : esc(rawData);
    const t = rawData.trim();
    if(t.length <= 262144 && ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']')))){
      if(t.length > 2048){
        // 大块 JSON 事件在折叠态延迟至用户展开 <details> 时再格式化，消除切会话首帧全量 JSON.parse/stringify 卡顿。
        lazyRaw.set(String(ev.seq), t);
        dataCell = `<details class="qfold" data-sse-seq="${ev.seq}"><summary>${esc(t.slice(0, 140))}…</summary><pre class="qfold-body" data-sse-lazy="1"></pre></details>`;
      } else {
        try{
          const pretty = JSON.stringify(JSON.parse(t), null, 2);
          dataCell = `<details class="qfold"><summary>${esc(t.slice(0, 140))}${t.length>140?'…':''}</summary><pre class="qfold-body">${esc(pretty)}</pre></details>`;
        }catch(_){}
      }
    }
    return `<tr>
      <td class="m">#${ev.seq + 1}</td>
      <td class="m">${esc(dt)}</td>
      <td class="acc">${esc(ev.event || 'message')}</td>
      <td class="m">${esc(ev.id || '')}</td>
      <td class="mono">${dataCell}</td>
    </tr>`;
  }).join('');
  box._sseLazyRaw = lazyRaw;
  if(!box._sseToggleBound){
    box._sseToggleBound = true;
    box.addEventListener('toggle', (e) => {
      const det = e.target;
      if(!det || !det.open || !det.matches || !det.matches('details.qfold[data-sse-seq]')) return;
      const pre = det.querySelector('pre.qfold-body[data-sse-lazy]');
      if(!pre) return;
      pre.removeAttribute('data-sse-lazy');
      const raw = box._sseLazyRaw && box._sseLazyRaw.get(det.getAttribute('data-sse-seq'));
      if(raw == null) return;
      try{ pre.textContent = JSON.stringify(JSON.parse(raw), null, 2); }
      catch(_){ pre.textContent = raw; }
    }, true);
  }
  box.innerHTML = `<table class="qdec-table">
    <thead><tr>
      <th>#</th>
      <th>${esc(QI18N.t('di.col_time'))}</th>
      <th>Event</th>
      <th>ID</th>
      <th>Data</th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
  const sseHits = built.rx ? QFINDBAR.highlightDom(box, built.rx, { skipSelector: 'thead' }) : [];
  if(sseHits.length) _ssePanel.filterCur = QFINDBAR.setCurrentHit(sseHits, _ssePanel.filterCur || 0, !!scrollCur);
  else _ssePanel.filterCur = 0;
  if(_ssePanel.findCtrl){
    _ssePanel.findCtrl.updateStatus({
      q: _ssePanel.filter, cur: _ssePanel.filterCur, hits: sseHits.length,
      rowMatched: list.length, rowTotal: _ssePanel.events.length, err: built.err
    });
  }
}
function renderSseRawFallback(body){
  if(!body) return '<div class="empty-hdr">' + esc(QI18N.t('di.no_raw_sse')) + '</div>';
  let nl = 0, p = -1;
  while((p = body.indexOf('\n', p + 1)) !== -1) nl++;
  const wrapped = isSideWrapped('resp');
  if(!wrapped && (body.length > VIEW_MAX || nl + 1 > 1000)){
    return renderVirtualBodyView(body, 'raw', 'sse');
  }
  if(wrapped && (body.length > QHL_RAW_COLOR_MAX || nl + 1 > QHL_RAW_MAX_LINES)){
    return renderPlainTextHTML(body, 'plain');
  }
  const rows = [];
  body.split('\n').forEach((ln, i) => {
    rows.push(`<div class="rawrow"><span class="rawln">${i + 1}</span><span class="rawtext">${esc(ln) || ' '}</span></div>`);
  });
  return `<div class="raw-view">${rows.join('')}</div>`;
}

var _tcpPanel = null;
function stopTcpPoll(){
  if(_tcpPanel && _tcpPanel.timer){ clearTimeout(_tcpPanel.timer); _tcpPanel.timer = 0; }
}
function renderTcpTab(f){
  stopTcpPoll();
  if(!f) return '<div class="det-scroll"><div class="empty-hdr">' + esc(QI18N.t('di.not_tcp_tunnel')) + '</div></div>';
  const fid = f.id;
  const keepMode = (_tcpPanel && _tcpPanel.flowId === fid) ? _tcpPanel.mode : 'text';
  const keepFilter = (_tcpPanel && _tcpPanel.flowId === fid) ? (_tcpPanel.filter || '') : '';
  const keepCs = (_tcpPanel && _tcpPanel.flowId === fid) ? !!_tcpPanel.filterCs : false;
  const keepRe = (_tcpPanel && _tcpPanel.flowId === fid) ? !!_tcpPanel.filterRe : false;
  _tcpPanel = { flowId: fid, mode: keepMode, filter: keepFilter, filterCs: keepCs, filterRe: keepRe, filterCur: 0, findCtrl: null, chunks: [], open: !!f.pending, total: 0, dropped: 0, appProto: f.appProto || '', timer: 0 };
  const html = `
    <div class="sse-wrap" data-tcp-flow="${esc(fid)}">
      <div class="sse-bar">
        <span class="sse-badge" id="tcpStatusBadge">${esc(QI18N.t('di.loading_tcp'))}</span>
        ${QFINDBAR.inlineHTML({ id: 'tcpFilterInp', placeholder: QI18N.t('di.filter_tcp_ph'), value: keepFilter, cs: keepCs, re: keepRe })}
        <div class="sse-mode-grp">
          <button class="tb ${keepMode==='text'?'on':''}" id="tcpModeText" type="button">${esc(QI18N.t('fl.mime_text'))}</button>
          <button class="tb ${keepMode==='hex'?'on':''}" id="tcpModeHex" type="button">HEX</button>
        </div>
      </div>
      <div id="tcpContent" class="sse-content"></div>
    </div>`;
  setTimeout(() => mountTcpPanel(f), 0);
  return html;
}
function mountTcpPanel(f){
  if(!_tcpPanel || _tcpPanel.flowId !== f.id) return;
  const host = document.querySelector(`.sse-wrap[data-tcp-flow="${CSS.escape(f.id)}"]`);
  if(!host) return;
  const bTxt = host.querySelector('#tcpModeText');
  const bHex = host.querySelector('#tcpModeHex');
  _tcpPanel.findCtrl = QFINDBAR.bindInline(host, {
    debounceMs: 90,
    onChange(st){
      if(!_tcpPanel) return;
      _tcpPanel.filter = st.q;
      _tcpPanel.filterCs = st.cs;
      _tcpPanel.filterRe = st.re;
      _tcpPanel.filterCur = 0;
      paintTcpContent(host, true);
    },
    onStep(delta){
      if(!_tcpPanel) return;
      const box = host.querySelector('#tcpContent');
      const hits = box ? box.querySelectorAll('mark.search-mark') : [];
      if(!hits.length) return;
      _tcpPanel.filterCur = QFINDBAR.setCurrentHit(hits, (_tcpPanel.filterCur || 0) + delta, true);
      if(_tcpPanel.findCtrl){
        _tcpPanel.findCtrl.updateStatus({
          q: _tcpPanel.filter, cur: _tcpPanel.filterCur, hits: hits.length,
          rowMatched: _tcpPanel._lastMatched, rowTotal: _tcpPanel.chunks.length, err: false
        });
      }
    }
  });
  if(bTxt) bTxt.addEventListener('click', () => { if(_tcpPanel){ _tcpPanel.mode = 'text'; bTxt.classList.add('on'); bHex && bHex.classList.remove('on'); paintTcpContent(host, false); } });
  if(bHex) bHex.addEventListener('click', () => { if(_tcpPanel){ _tcpPanel.mode = 'hex'; bHex.classList.add('on'); bTxt && bTxt.classList.remove('on'); paintTcpContent(host, false); } });
  pollTcpChunks(f, host);
}
async function pollTcpChunks(f, host){
  if(!_tcpPanel || _tcpPanel.flowId !== f.id || !document.body.contains(host)) return;
  const after = _tcpPanel.chunks.length ? (_tcpPanel.chunks[_tcpPanel.chunks.length - 1].seq + 1) : 0;
  try{
    const base = typeof flowApiBase === 'function' ? flowApiBase(f.id, typeof flowSource === 'function' ? flowSource(f) : '') : `/api/flow/${encodeURIComponent(f.id)}`;
    const resp = await fetch(`${base}/tcp?after=${after}`);
    if(resp.ok){
      const d = await resp.json();
      if(!_tcpPanel || _tcpPanel.flowId !== f.id || !document.body.contains(host)) return;
      if(Array.isArray(d.chunks) && d.chunks.length){
        _tcpPanel.chunks = _tcpPanel.chunks.concat(d.chunks);
      }
      _tcpPanel.open = !!d.open;
      _tcpPanel.total = d.total || _tcpPanel.chunks.length;
      _tcpPanel.dropped = d.dropped || 0;
      if(d.appProto) _tcpPanel.appProto = d.appProto;
      paintTcpContent(host);
      if(_tcpPanel.open){
        _tcpPanel.timer = setTimeout(() => pollTcpChunks(f, host), 600);
      }
      return;
    }
  }catch(_){}
  paintTcpContent(host);
}
function paintTcpContent(host, scrollCur){
  if(!_tcpPanel) return;
  const badge = host.querySelector('#tcpStatusBadge');
  const box = host.querySelector('#tcpContent');
  if(!box) return;
  if(badge){
    const stText = _tcpPanel.open ? QI18N.t('di.tcp_open') : QI18N.t('di.tcp_closed');
    const protoTag = _tcpPanel.appProto ? ` · ${_tcpPanel.appProto}` : '';
    const dropText = _tcpPanel.dropped ? QI18N.t('di.tcp_dropped', { n: _tcpPanel.dropped }) : '';
    badge.textContent = QI18N.t('di.tcp_badge_txt', { st: stText, proto: protoTag, total: _tcpPanel.total, drop: dropText });
    badge.style.color = _tcpPanel.open ? 'var(--green, #22c55e)' : 'var(--fg3)';
  }
  const built = QFINDBAR.buildRx(_tcpPanel.filter || '', !!_tcpPanel.filterCs, !!_tcpPanel.filterRe);
  const list = (!built.err && built.rx) ? _tcpPanel.chunks.filter(c =>
    QFINDBAR.matchText(c.text || '', built.rx) ||
    QFINDBAR.matchText(c.hex || '', built.rx) ||
    QFINDBAR.matchText(c.summary || '', built.rx)
  ) : _tcpPanel.chunks;
  _tcpPanel._lastMatched = list.length;
  if(!list.length){
    box.innerHTML = `<div class="empty-hdr">${esc(_tcpPanel.open ? QI18N.t('di.tcp_waiting') : QI18N.t('di.tcp_empty'))}</div>`;
    if(_tcpPanel.findCtrl){
      _tcpPanel.findCtrl.updateStatus({ q: _tcpPanel.filter, cur: 0, hits: 0, rowMatched: 0, rowTotal: _tcpPanel.chunks.length, err: built.err });
    }
    return;
  }
  const rows = list.map(ch => {
    const dt = ch.timeMs ? new Date(ch.timeMs).toTimeString().slice(0, 8) : '';
    const dirLbl = ch.dir === 'up' ? QI18N.t('di.dir_up') : QI18N.t('di.dir_down');
    let bodyText = '';
    if(_tcpPanel.mode === 'hex'){
      if(ch.hex) bodyText = ch.hex;
      else if(ch.b64 && typeof bytesFromBase64 === 'function'){
        bodyText = Array.from(bytesFromBase64(ch.b64)).map(b => b.toString(16).padStart(2, '0')).join(' ');
      }
    } else {
      bodyText = ch.text || ch.summary || '';
      if(!bodyText && ch.b64 && typeof bytesFromBase64 === 'function'){
        try{ bodyText = new TextDecoder('utf-8').decode(bytesFromBase64(ch.b64)); }catch(_){ bodyText = ch.hex || ''; }
      }
    }
    return `<tr>
      <td class="m">#${(ch.seq || 0) + 1}</td>
      <td class="m">${esc(dt)}</td>
      <td class="acc">${dirLbl}</td>
      <td class="m">${ch.size || 0} B</td>
      <td class="mono">${esc(bodyText)}</td>
    </tr>`;
  }).join('');
  box.innerHTML = `<table class="qdec-table">
    <thead><tr>
      <th>#</th><th>${esc(QI18N.t('di.col_time'))}</th><th>${esc(QI18N.t('di.col_dir'))}</th><th>${esc(QI18N.t('di.col_size'))}</th><th>${esc(QI18N.t('di.col_data'))}</th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
  const tcpHits = built.rx ? QFINDBAR.highlightDom(box, built.rx, { skipSelector: 'thead' }) : [];
  if(tcpHits.length) _tcpPanel.filterCur = QFINDBAR.setCurrentHit(tcpHits, _tcpPanel.filterCur || 0, !!scrollCur);
  else _tcpPanel.filterCur = 0;
  if(_tcpPanel.findCtrl){
    _tcpPanel.findCtrl.updateStatus({
      q: _tcpPanel.filter, cur: _tcpPanel.filterCur, hits: tcpHits.length,
      rowMatched: list.length, rowTotal: _tcpPanel.chunks.length, err: built.err
    });
  }
}

function renderResponseBody(f){
  // 消息不在详情 JSON 里 —— 由 wsPanel 内部轮询 /api/flow/{id}/ws 增量拉取。
  if(state.respTab === 'sse') return renderSseTab(f);
  if(state.respTab === 'tcp') return renderTcpTab(f);
  if(state.respTab === 'ws') return renderWSPanel(f);
  if(state.respTab === 'headers'){
  return renderRespHdrBlock(f);   // ：响应头补齐与请求头同构的工具条
  }
  if(state.respTab === 'trailers'){
    return renderTrailerTab(f.respTrailers, QI18N.t('di.no_resp_trailers'));
  }
  if(state.respTab === 'raw'){
    if(currentRespViewKey(f) === 'hex')
      return `<div class="det-scroll${isSideWrapped('resp')?' wrap':''}"><div class="hex-view-inner">${renderHexView(respRawBytesDecoded(f))}</div></div>`;
    if(autoRespBodyReadable(f) && respPartial(f) && !f._largeRawLoaded && !f._largeLoading && !f._rawPartialTried && !respBodyOver(f, LARGE_RAW_MAX)){ f._rawPartialTried = true; setTimeout(() => loadLargeRespText(f, 'raw', undefined, { silent: true }), 0); }
    return renderRespRawText(f);
  }
  if(state.respTab === 'intercept') return renderInterceptorPanel(f, 'resp');
  if(state.respTab === 'earlyHint') return renderEarlyHintTab(f);
  if(state.respTab === 'setCookie') return renderRespSetCookie(f);
  if(state.respTab === 'console')   return renderConsoleTab(f, 'resp');

  const plan = respBodyPlan(f);
  const body = f.respBody || '';
  const view = currentRespViewKey(f);
  // 响应体超过 10MiB 时不自动渲染，改为灰字提示并支持双击按需加载。
  // 只拦文本类子视图；Hex/Image/表单/解码走各自通道，不受这条闸门约束。
  // 去截断：内存副本不完整时自动拉全文（≤10MiB 自动；>10MiB 走下方双击闸门）
  if((view === 'json' || view === 'tree' || view === 'raw') && autoRespBodyReadable(f) && respPartial(f) && !f._largeBodyLoaded && !f._largeLoading && !f._partialTried && !respBodyOver(f, LARGE_BODY_MAX)){ f._partialTried = true; setTimeout(() => loadLargeRespText(f, state.respTab === 'raw' ? 'raw' : 'body', undefined, { silent: true }), 0); }
  if((view === 'json' || view === 'tree' || view === 'raw') && !f._largeBodyLoaded && respBodyOver(f, LARGE_BODY_MAX)){
    return `<div class="det-scroll">${largeTextGateHTML('respLargeBody', QI18N.t('df.dblclick_big_text'))}</div>`;
  }
  // 图片视图不依赖 respBody —— 二进制经 JSON 序列化会被 U+FFFD 破坏，它走 respBodyBase64 或 /body/decoded
  if(view === 'image') return renderImageView(f);
  // ?lite=1 剥离了大响应体：非图片视图按需拉取（gRPC/Protobuf 等服务端解码视图跳过整份 /body/decoded）
  const _ctRespEarly = f.respContentType || headerVal(f.respHeaders, 'content-type') || '';
  const _skipLiteForServerDec = view === 'decoded' && typeof isServerDecodedCT === 'function' && isServerDecodedCT(_ctRespEarly, f, 'resp');
  if(isRespBodyLite(f) && !_skipLiteForServerDec){
    if(f._respBodyLoadErr){
      return `<div class="det-scroll"><div class="empty-hdr">${esc(QI18N.t('dr.load_resp_body_fail', { msg: f._respBodyLoadErr }))}</div></div>`;
    }
    ensureRespBodyLoaded(f, { needBytes: view === 'hex' || view === 'multiparts' || view === 'decoded' })
      .then(() => { const cur = typeof resolveCurrentDetailFlow === 'function' ? resolveCurrentDetailFlow(f, 'resp') : (state._detailCache === f ? f : null); if(cur){ if(window.QDetail && typeof window.QDetail.renderSide === 'function') window.QDetail.renderSide('resp', cur); else renderDetailBody(cur); } })
      .catch(() => { const cur = typeof resolveCurrentDetailFlow === 'function' ? resolveCurrentDetailFlow(f, 'resp') : (state._detailCache === f ? f : null); if(cur){ if(window.QDetail && typeof window.QDetail.renderSide === 'function') window.QDetail.renderSide('resp', cur); else renderDetailBody(cur); } });
    return `<div class="det-scroll"><div class="img-loading" aria-busy="true">${esc(QI18N.t('dr.loading_resp_body'))}</div></div>`;
  }
  // ：响应体也能解析表单（urlencoded / multipart），与请求侧同构
  if(view === 'urlencode' || view === 'multiparts'){
    if(plan.spec) return kvRenderTable(plan.spec, f, 'resp');
    return `<div class="det-scroll"><div class="empty-hdr">${esc(QI18N.t('df.no_form_fields'))}</div></div>`;
  }
  const _ctRespV = f.respContentType || headerVal(f.respHeaders, 'content-type') || '';
  if(view === 'decoded') return renderDecodedBody(f._respBytes || f.respBodyBase64, body, _ctRespV, 'resp', f);
  const hasB64 = !!((f._respBytes instanceof Uint8Array && f._respBytes.length) || f.respBodyBase64);
  if(!body && !hasB64){
    // 内存副本为空但完整字节已落盘（二进制/超限）⇒ Hex 直接读文件前 256KB
    if(view === 'hex' && f.respBodyFile){
      return `<div class="det-scroll"><div class="hex-view-inner" data-bodyfile-hex="${esc(f.id)}"></div>`
        + `<div class="u-muted-pad6">${esc(QI18N.t('dr.raw_file_256k'))}</div></div>`;
    }
    if(f.isWebSocket){
      return `<div class="det-scroll"><div class="empty-hdr">${esc(QI18N.t('di.ws_resp_hint'))}</div></div>`;
    }
    if(f.tunnel){
      return `<div class="det-scroll"><div class="empty-hdr">${esc(QI18N.t('di.tunnel_resp_hint'))}</div></div>`;
    }
    if(Number(f.statusCode) === 204){
      return `<div class="det-scroll"><div class="empty-hdr">${esc(QI18N.t('di.resp_204'))}</div></div>`;
    }
    if(String(f.method || '').toUpperCase() === 'HEAD'){
      return `<div class="det-scroll"><div class="empty-hdr">${esc(QI18N.t('di.resp_head'))}</div></div>`;
    }
    const omit = String(f.respBodyOmitted || '');
    const omitText = omit === 'spool_evicted' ? QI18N.t('di.omit_evicted_short')
      : omit === 'spool_failed' ? QI18N.t('di.omit_spool_short')
      : omit === 'binary_type' ? QI18N.t('di.omit_bin_short')
      : omit === 'too_large' ? QI18N.t('di.omit_large_short')
      : QI18N.t('di.empty_resp_body');
    return `<div class="det-scroll"><div class="empty-hdr">${omitText}</div></div>`;
  }
  const wrapped = isSideWrapped('resp');
  const wrapCls = wrapped ? ' wrap' : '';
  const _bytesRespV = (f._respBytes instanceof Uint8Array) ? f._respBytes.subarray(0, 8192) : firstBytes(f.respBodyBase64, 8192);
  const _clsRespV = classifyBody(body, _bytesRespV, _ctRespV, f.url);
  let inner;
  if(view === 'hex'){
    inner = renderHexView((f._respBytes instanceof Uint8Array) ? f._respBytes : (f.respBodyBase64 ? bytesFromBase64(f.respBodyBase64) : body));
  }
  else if(view === 'tree') inner = renderJSONView(body, { bytes: _bytesRespV, ct: _ctRespV, url: f.url, id: f.id, part: 'resptree', wrap: wrapped });
  else if(view === 'raw') inner = renderRawView(body, _clsRespV.lang, { bytes: _bytesRespV, ct: _ctRespV, url: f.url, id: f.id, part: 'respraw', wrap: wrapped });
  else inner = renderJSONView(body, { bytes: _bytesRespV, ct: _ctRespV, url: f.url, id: f.id, part: 'respjson', wrap: wrapped });
  return `<div class="det-scroll${wrapCls}">${inner}</div>`;
}

// 见 SPEC/ref §10
// 工具条：搜索过滤 / 自动滚动到最新 / 跳顶 / 跳底 / 换行 / 清空显示 / 主动发送 / 挂起。
// 消息不在详情 JSON 里（长连接可持续产生上千条），由这里 1s 轮询
// /api/flow/{id}/ws?after=N 按累计序号游标增量拉取；切走会话、切离页签或会话关闭即停。
const WS_OP_LABEL = { ping:'PING', pong:'PONG', close:'CLOSE' };
const WS_MAX_KEEP = 2000;
const WS_CLOSE_CODES = {
  get 1000(){ return QI18N.t('di.ws_1000'); },
  get 1001(){ return QI18N.t('di.ws_1001'); },
  get 1002(){ return QI18N.t('di.ws_1002'); },
  get 1003(){ return QI18N.t('di.ws_1003'); },
  get 1005(){ return QI18N.t('di.ws_1005'); },
  get 1006(){ return QI18N.t('di.ws_1006'); },
  get 1007(){ return QI18N.t('di.ws_1007'); },
  get 1008(){ return QI18N.t('di.ws_1008'); },
  get 1009(){ return QI18N.t('di.ws_1009'); },
  get 1010(){ return QI18N.t('di.ws_1010'); },
  get 1011(){ return QI18N.t('di.ws_1011'); },
  get 1012(){ return QI18N.t('di.ws_1012'); },
  get 1013(){ return QI18N.t('di.ws_1013'); },
  get 1014(){ return QI18N.t('di.ws_1014'); },
  get 1015(){ return QI18N.t('di.ws_1015'); },
};
const WS_BIN_MODES = ['hex', 'b64', 'utf8', 'pb'];
const WS_BIN_LABELS = { hex: 'HEX', b64: 'B64', utf8: 'UTF-8', pb: 'PB' };
const WS_VIEW_MODE_KEY = 'qing.ws.viewMode';
const WS_HIDE_HB_KEY = 'qing.ws.hideHeartbeat';
const WS_SPLIT_RATIO_KEY = 'qing.ws.splitRatio';
const WS_SPLIT_DIR_KEY = 'qing.ws.splitDir';
const WS_SPLIT_ROW_MIN_W = 760;
let wsPanel = null;

function wsLoadPrefs(){
  let viewMode = 'list';
  let hideHeartbeat = true;
  try{
    const vm = localStorage.getItem(WS_VIEW_MODE_KEY);
    if(vm === 'chat' || vm === 'list') viewMode = vm;
    const hb = localStorage.getItem(WS_HIDE_HB_KEY);
    if(hb === '0') hideHeartbeat = false;
    else if(hb === '1') hideHeartbeat = true;
  }catch(e){}
  return { viewMode, hideHeartbeat };
}

function wsSavePrefs(){
  if(!wsPanel) return;
  try{
    localStorage.setItem(WS_VIEW_MODE_KEY, wsPanel.viewMode === 'chat' ? 'chat' : 'list');
    localStorage.setItem(WS_HIDE_HB_KEY, wsPanel.hideHeartbeat ? '1' : '0');
  }catch(e){}
}

// 极简方向斜箭头（无方底背景，复用现有排序箭头并旋转 45° 呈现 ↗ / ↙）
function wsDirArrowHTML(m){
  const isUp = m && m.dir === 'up';
  let cls = isUp ? 'up' : 'down';
  if(m && (m.kind === 'ping' || m.kind === 'pong')) cls = 'hb';
  else if(m && m.kind === 'close') cls = 'close';
  const icon = isUp ? 'ic_action_sort_up' : 'ic_action_sort_down';
  return `<span class="ws-dir-arrow ${cls}" aria-hidden="true">${qSvg(icon)}</span>`;
}

function wsFmtTimeMs(ts){
  const d = new Date(ts || Date.now());
  return String(d.getHours()).padStart(2, '0') + ':'
    + String(d.getMinutes()).padStart(2, '0') + ':'
    + String(d.getSeconds()).padStart(2, '0') + '.'
    + String(d.getMilliseconds()).padStart(3, '0');
}

function wsFmtDateTimeFull(ts){
  const d = new Date(ts || Date.now());
  return d.getFullYear() + '-'
    + String(d.getMonth() + 1).padStart(2, '0') + '-'
    + String(d.getDate()).padStart(2, '0') + ' '
    + wsFmtTimeMs(ts);
}

function wsIsHeartbeat(m){
  return !!(m && (m.kind === 'ping' || m.kind === 'pong'));
}

function wsIsJsonText(m){
  if(!m || WS_OP_LABEL[m.kind] || wsIsBinaryLike(m)) return false;
  if(m._isJson !== undefined) return m._isJson;
  const t = (m.text || '').trim();
  if(!t || m.trunc || t.length > VIEW_MAX || (t[0] !== '{' && t[0] !== '[')){
    m._isJson = false;
    return false;
  }
  try{
    m._jsonVal = JSON.parse(t);
    m._isJson = true;
  }catch(e){
    m._isJson = false;
  }
  return m._isJson;
}

function wsPrettyJsonText(m){
  if(!wsIsJsonText(m)) return m ? (m.text || '') : '';
  if(m._prettyText === undefined){
    try{ m._prettyText = JSON.stringify(m._jsonVal, null, 2); }
    catch(e){ m._prettyText = m.text || ''; }
  }
  return m._prettyText;
}

function wsPrettyJsonHTML(m){
  if(m._hlPretty !== undefined) return m._hlPretty;
  const txt = wsPrettyJsonText(m);
  m._hlPretty = txt.length > VIEW_MAX ? esc(txt) : txt.split('\n').map(syntaxLine).join('\n');
  return m._hlPretty;
}

function wsTextMayOverflow(text){
  const s = String(text || '');
  if(s.length > 260) return true;
  let nl = 0;
  for(let i = 0; i < s.length; i++){
    if(s.charCodeAt(i) === 10 && ++nl >= 6) return true;
  }
  return false;
}

function wsMsgKey(m, fallbackIdx){
  return (m && typeof m.seq === 'number') ? m.seq : fallbackIdx;
}

function wsMsgBytes(m){
  if(!m) return new Uint8Array(0);
  if(m._rawBytes instanceof Uint8Array) return m._rawBytes;
  if(m.rawB64){
    try{
      m._rawBytes = bytesFromBase64(m.rawB64);
      return m._rawBytes;
    }catch(e){}
  }
  if(m.text){
    try{ return new TextEncoder().encode(m.text); }catch(e){}
  }
  return new Uint8Array(0);
}

function wsMsgBase64(m){
  if(!m) return '';
  if(m._fullB64 !== undefined) return m._fullB64;
  if(m.rawB64) return m.rawB64;
  const u8 = wsMsgBytes(m);
  return u8.length ? bytesToBase64(u8) : '';
}

function wsBytesToHexInline(u8, maxBytes){
  const lim = Math.min(u8.length, maxBytes || 64);
  const parts = [];
  for(let i = 0; i < lim; i++){
    parts.push((u8[i] < 16 ? '0' : '') + u8[i].toString(16));
  }
  return parts.join(' ') + (u8.length > lim ? ' …' : '');
}

function wsBytesToHexDump(u8, maxBytes){
  const lim = Math.min(u8.length, maxBytes || 16384);
  const lines = [];
  for(let off = 0; off < lim; off += 16){
    const addr = off.toString(16).padStart(8, '0');
    let hexL = '', hexR = '', ascii = '';
    for(let j = 0; j < 16; j++){
      const idx = off + j;
      if(idx < lim){
        const b = u8[idx];
        const h = (b < 16 ? '0' : '') + b.toString(16);
        if(j < 8) hexL += (j ? ' ' : '') + h;
        else hexR += (j > 8 ? ' ' : '') + h;
        ascii += (b >= 32 && b <= 126) ? String.fromCharCode(b) : '.';
      } else {
        if(j < 8) hexL += (j ? ' ' : '') + '  ';
        else hexR += (j > 8 ? ' ' : '') + '  ';
      }
    }
    lines.push(`${addr}  ${hexL}  ${hexR}  |${ascii}|`);
  }
  if(u8.length > lim) lines.push(QI18N.t('di.ws_folded', { size: fmtSize(u8.length - lim) }));
  return lines.join('\n');
}

function wsParseClose(m){
  if(!m || m.kind !== 'close') return { code: 0, desc: '', reason: '' };
  let code = Number(m.closeCode || 0);
  let reason = String(m.closeReason || '');
  if(!code && m.rawB64){
    const u8 = wsMsgBytes(m);
    if(u8.length >= 2){
      code = (u8[0] << 8) | u8[1];
      if(u8.length > 2) reason = utf8FromBytes(u8.subarray(2));
    }
  }
  let desc = WS_CLOSE_CODES[code] || '';
  if(!desc && code >= 3000 && code <= 3999) desc = QI18N.t('di.ws_lib_reserved');
  else if(!desc && code >= 4000 && code <= 4999) desc = QI18N.t('di.ws_app_custom');
  return { code, desc, reason };
}

function wsIsBinaryLike(m){
  return !!(m && (m.kind === 'binary' || m.opaque));
}

function wsBinModeOf(m){
  if(!wsPanel || !m) return 'hex';
  const k = wsMsgKey(m, -1);
  if(wsPanel.binModes && wsPanel.binModes.has(k)) return wsPanel.binModes.get(k);
  const pm = wsPanel.pbMatch;
  if(pm){
    const isUp = m.dir === 'up';
    if((isUp && pm.matchedReq) || (!isUp && pm.matchedResp)) return 'pb';
  }
  return 'hex';
}

function wsCheckProtoMatch(panel){
  if(!panel || !panel.host) return;
  const url = '/api/proto/match?host=' + encodeURIComponent(panel.host) + '&path=' + encodeURIComponent(panel.path || '');
  fetch(url, { cache: 'no-store' })
    .then(r => r.ok ? r.json() : null)
    .then(d => {
      if(!d || wsPanel !== panel) return;
      const prev = panel.pbMatch;
      panel.pbMatch = d;
      if((d.matchedReq || d.matchedResp) || (prev && (prev.matchedReq || prev.matchedResp))){
        if(panel.pbCache) panel.pbCache.clear();
        wsRenderList();
      }
    })
    .catch(() => {});
}

const _wsPbQueue = [];
let _wsPbActive = 0;
function _wsPbPump(){
  while(_wsPbActive < 4 && _wsPbQueue.length){
    const task = _wsPbQueue.shift();
    if(!task) continue;
    _wsPbActive++;
    Promise.resolve().then(task).finally(() => {
      _wsPbActive--;
      _wsPbPump();
    });
  }
}

function wsDecodeProtoMsg(m, key){
  if(!wsPanel || !m) return { loading: false, ok: false, text: '', err: '' };
  if(!wsPanel.pbCache) wsPanel.pbCache = new Map();
  const cached = wsPanel.pbCache.get(key);
  if(cached) return cached;
  const panel = wsPanel;
  const rec = { loading: true, ok: false, text: '', messageType: '', matchedBy: '', err: '' };
  panel.pbCache.set(key, rec);
  _wsPbQueue.push(() => {
    if(wsPanel !== panel) return;
    const loadB64 = (m.trunc && m.fileLen > 0 && typeof wsFullBytes === 'function')
      ? wsFullBytes(m).then(u8 => (u8 && u8.length && typeof bytesToBase64 === 'function') ? bytesToBase64(u8) : wsMsgBase64(m))
      : Promise.resolve(wsMsgBase64(m));
    return loadB64.then(b64 => {
      if(wsPanel !== panel) return;
      const side = m.dir === 'up' ? 'req' : 'resp';
      return fetch('/api/proto/decode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rawB64: b64 || '',
          format: 'raw',
          host: panel.host || '',
          path: panel.path || '',
          side: side,
          omitMessages: true,
        }),
      }).then(r => r.json()).then(d => {
        if(wsPanel !== panel) return;
        const fr = (d && Array.isArray(d.frames) && d.frames.length) ? d.frames[0] : null;
        const obj = fr ? ((fr.json !== undefined && fr.json !== null) ? fr.json : fr.wire) : null;
        const next = {
          loading: false,
          ok: !!(d && d.ok && obj !== null && obj !== undefined),
          text: (obj !== null && obj !== undefined) ? JSON.stringify(obj, null, 2) : '',
          compact: (obj !== null && obj !== undefined) ? JSON.stringify(obj) : '',
          messageType: (fr && fr.messageType) || '',
          matchedBy: (d && d.matchedBy) || '',
          err: (d && !d.ok ? d.error : '') || (fr && fr.error) || '',
        };
        panel.pbCache.set(key, next);
        if(!(typeof wsPatchMsgItem === 'function' && wsPatchMsgItem(key))) wsRenderList();
      });
    }).catch(e => {
      if(wsPanel !== panel) return;
      panel.pbCache.set(key, { loading: false, ok: false, text: '', compact: '', messageType: '', matchedBy: '', err: String(e && e.message || e) });
      if(!(typeof wsPatchMsgItem === 'function' && wsPatchMsgItem(key))) wsRenderList();
    });
  });
  _wsPbPump();
  return rec;
}

function wsProtoHTML(rec, expanded){
  if(!rec || rec.loading){
    return `<span class="ws-pb-meta">${esc(QI18N.t('dw.ws_pb_decoding'))}</span>`;
  }
  const tag = rec.messageType || QI18N.t('dw.ws_pb_wire');
  const badge = `<span class="ws-pb-tag">${esc(tag)}</span>`;
  if(!rec.text){
    return `${badge}<span class="ws-pb-err">${esc(rec.err || QI18N.t('dw.decode_failed'))}</span>`;
  }
  const txt = expanded ? rec.text : (rec.compact || rec.text);
  const hl = (window.QHLCore && typeof QHLCore.qhl === 'function')
    ? QHLCore.qhl(txt, 'json')
    : esc(txt);
  return `${badge}${hl}`;
}

function wsSyncFilterBtn(){
  const btn = document.getElementById('wsFilterBtn');
  if(!btn || !wsPanel) return;
  const kind = wsPanel.kindFilter || 'all';
  const showHb = !wsPanel.hideHeartbeat;
  const active = kind !== 'all' || showHb;
  btn.classList.toggle('active', active);
  btn.setAttribute('aria-expanded', wsPanel.filterPopOpen ? 'true' : 'false');
  const parts = [];
  if(kind === 'text') parts.push(QI18N.t('di.ws_kind_text'));
  else if(kind === 'binary') parts.push(QI18N.t('di.ws_kind_binary'));
  else if(kind === 'ctl') parts.push(QI18N.t('di.ws_kind_ctl'));
  parts.push(showHb ? QI18N.t('di.ws_hb_shown') : QI18N.t('di.ws_hb_hidden'));
  btn.setAttribute('data-tip', parts.join(' · '));
}

function wsSyncActionButtons(){
  if(!wsPanel) return;
  const sendBtn = document.getElementById('wsSend');
  const holdBtn = document.getElementById('wsHold');
  const modeBtn = document.getElementById('wsMode');
  const hbBtn = document.getElementById('wsHeartbeat');
  const isChat = wsPanel.viewMode === 'chat';
  if(modeBtn){
    modeBtn.classList.toggle('on', isChat);
    const tip = isChat ? QI18N.t('di.ws_view_chat') : QI18N.t('di.ws_view_table');
    modeBtn.setAttribute('data-tip', tip);
    modeBtn.setAttribute('aria-label', tip);
    if(typeof qSetIcon === 'function') qSetIcon(modeBtn, isChat ? 'ic_state_list_table' : 'ic_editor_chat');
  }
  if(hbBtn){
    hbBtn.checked = !wsPanel.hideHeartbeat;
  }
  wsSyncFilterBtn();
  const batch = isBatchTab();
  const closed = wsPanel.loaded && !wsPanel.open;
  const apply = (btn, baseTip, reason) => {
    if(!btn) return;
    if(reason){
      btn.setAttribute('data-tip', reason);
      if(typeof setBtnDisabled === 'function') setBtnDisabled(btn, true, reason);
      else btn.disabled = true;
      btn.removeAttribute('title');
    } else {
      if(typeof setBtnDisabled === 'function') setBtnDisabled(btn, false);
      else btn.disabled = false;
      btn.removeAttribute('title');
      btn.setAttribute('data-tip', baseTip);
    }
  };
  apply(sendBtn, QI18N.t('di.ws_send_tip'),
    batch ? QI18N.t('di.ws_batch_no_send')
    : (closed ? QI18N.t('di.ws_closed_no_send') : ''));
  apply(holdBtn, QI18N.t('di.ws_hold_tip'),
    batch ? QI18N.t('di.ws_batch_no_hold')
    : (closed ? QI18N.t('di.ws_closed_no_hold') : ''));
}

function wsEnsurePanelState(f){
  const src = flowSource(f);
  if(!wsPanel || wsPanel.id !== f.id || wsPanel.source !== src){
    if(wsPanel && wsPanel._ro){
      try{ wsPanel._ro.disconnect(); }catch(e){}
      wsPanel._ro = null;
    }
    wsStopPolling();
    const prefs = wsLoadPrefs();
    wsPanel = {
      id: f.id, source: src, host: f.host || '', path: String(f.path || '').split('?')[0],
      timer: 0, count: 0, msgs: [], open: !f.wsClosed,
      dropped: 0, loaded: false, loadErr: '',
      filter: '', searchOpen: false, dirFilter: 'all', kindFilter: 'all',
      viewMode: prefs.viewMode, hideHeartbeat: prefs.hideHeartbeat,
      filterPopOpen: false, _ro: null, _roRaf: 0, _savedListScroll: 0,
      autoScroll: true, expanded: new Set(), prettyJson: new Set(), binModes: new Map(),
      selectedSeq: null, inspectorOpen: false,
      inspViews: new Map(), inspWrap: true,
      inspFindOpen: false, inspFindQ: '', inspFindCs: false, inspFindRe: false, inspFindCur: 0,
      pbMatch: null, pbCache: new Map(),
      holds: [], state: null, editorOpen: false, holdOpen: false,
      editMode: 'send', editHoldId: 0, editSeq: -1, editDir: 'up', editKind: 'text', editText: '',
      pending: false,
    };
    wsCheckProtoMatch(wsPanel);
    if(!window.__wsProtoSubBound && typeof window.subscribeConfigChanges === 'function'){
      window.__wsProtoSubBound = true;
      window.subscribeConfigChanges('proto', () => {
        if(wsPanel){
          if(wsPanel.pbCache) wsPanel.pbCache.clear();
          wsCheckProtoMatch(wsPanel);
        }
      });
    }
  }
  return wsPanel;
}

function isWsInspectorVisible(){
  return !!(wsPanel && wsPanel.viewMode !== 'chat' && wsPanel.inspectorOpen && wsPanel.selectedSeq !== null);
}

function wsSyncSplitClasses(){
  const view = document.getElementById('wsView');
  const mainSplit = document.getElementById('wsMainSplit');
  const listPane = document.getElementById('wsListPane');
  if(!mainSplit || !wsPanel) return;
  const isChat = wsPanel.viewMode === 'chat';
  const inspVisible = isWsInspectorVisible();
  if(view) view.classList.toggle('is-inspecting', inspVisible);
  mainSplit.classList.toggle('chat-mode', isChat);
  if(listPane) listPane.classList.toggle('chat-mode', isChat);
  const searchBar = document.getElementById('wsSearchBar');
  const searchOpen = !!(wsPanel.searchOpen || wsPanel.filter);
  if(searchBar) searchBar.hidden = !searchOpen;
  const searchBtn = document.getElementById('wsSearchBtn');
  if(searchBtn){
    searchBtn.classList.toggle('on', searchOpen);
    searchBtn.setAttribute('aria-expanded', searchOpen ? 'true' : 'false');
  }
}

function wsEnsureResizeObserver(){
  if(!wsPanel) return;
  const view = document.getElementById('wsView');
  const list = document.getElementById('wsList');
  if(!view) return;
  if(wsPanel._ro){
    try{ wsPanel._ro.disconnect(); }catch(e){}
    wsPanel._ro = null;
  }
  if(wsPanel._roRaf){
    cancelAnimationFrame(wsPanel._roRaf);
    wsPanel._roRaf = 0;
  }
  const syncSize = () => {
    if(!wsPanel) return;
    if(wsPanel.viewMode !== 'chat') return;
    if(wsPanel._roRaf) return;
    wsPanel._roRaf = requestAnimationFrame(() => {
      if(!wsPanel) return;
      wsPanel._roRaf = 0;
      wsSyncChatOverflow();
    });
  };
  if(typeof ResizeObserver === 'function'){
    const ro = new ResizeObserver(syncSize);
    ro.observe(view);
    if(list) ro.observe(list);
    wsPanel._ro = ro;
  }
}

function wsSyncHeldBanner(){
  const bar = document.getElementById('wsHeldBanner');
  if(!bar || !wsPanel) return;
  const holds = wsPanel.holds || [];
  if(!holds.length){
    bar.hidden = true;
    bar.innerHTML = '';
    return;
  }
  const txt = QI18N.t('di.ws_held_banner', { n: holds.length });
  bar.hidden = false;
  bar.innerHTML = `<span class="ws-held-banner-txt"><span class="ws-held-dot" aria-hidden="true"></span><span>${esc(txt)}</span></span>`
    + `<button type="button" class="btn sm" id="wsHeldNextBtn" data-tip="${esc(QI18N.t('di.ws_held_banner_act', { text: txt }))}">${esc(QI18N.t('di.ws_held_next'))}</button>`;
  const btn = document.getElementById('wsHeldNextBtn');
  if(btn){
    btn.onclick = () => {
      if(!wsPanel || !wsPanel.holds || !wsPanel.holds.length) return;
      const hs = wsPanel.holds;
      let idx = hs.findIndex(h => h.seq === wsPanel.selectedSeq);
      const next = hs[(idx + 1) % hs.length];
      if(!next) return;
      wsSelectFrame(next.seq, { openInspector: true, scrollIntoView: true });
    };
  }
}

function renderWSPanel(f){
  wsEnsurePanelState(f);
  // 仅在实时活跃会话轮询；历史批次是静态快照，不轮询。
  wsFetch();
  if(!isBatchTab() && wsPanel.open){ if(!wsPanel.timer) wsPanel.timer = setInterval(wsFetch, 1000); }
  else wsStopPolling();
  if(wsPanel.loaded || wsPanel.msgs.length){
    setTimeout(() => {
      wsSyncSplitClasses();
      wsSyncHeldBanner();
      wsRenderList();
      wsRenderInspector();
      wsUpdateStat();
      wsSyncActionButtons();
    }, 0);
  }
  const isChat = wsPanel.viewMode === 'chat';
  const showHb = !wsPanel.hideHeartbeat;
  const dir = wsPanel.dirFilter || 'all';
  const kind = wsPanel.kindFilter || 'all';
  const filterActive = kind !== 'all' || showHb;
  const searchOpen = !!(wsPanel.searchOpen || wsPanel.filter);
  const inspecting = isWsInspectorVisible();

  return `
    <div class="ws-view${inspecting ? ' is-inspecting' : ''}" id="wsView">
      <div class="ws-bar ws-bar-v3">
        <div class="ws-bar-stat" id="wsBarStat"></div>
        <div class="ws-bar-right">
          <button type="button" class="tb${searchOpen ? ' on' : ''}" id="wsSearchBtn" aria-expanded="${searchOpen ? 'true' : 'false'}" data-tip="${esc(QI18N.t('common.search'))}" data-tip-k="Ctrl+F" aria-label="${esc(QI18N.t('common.search'))}">${qSvg('ui_search')}</button>
          <button type="button" class="tb ws-filter-btn${filterActive ? ' active' : ''}" id="wsFilterBtn" aria-haspopup="dialog" aria-expanded="${wsPanel.filterPopOpen ? 'true' : 'false'}" data-tip="${esc(QI18N.t('di.ws_filter_pop_title'))}" aria-label="${esc(QI18N.t('di.ws_filter_pop_title'))}">
            ${qSvg('ic_action_settings')}
            <span class="ws-filter-dot" aria-hidden="true"></span>
          </button>
          <button type="button" class="tb ws-dir-btn up${dir === 'up' ? ' on' : ''}" id="wsDirUpBtn" data-wsdir="up" aria-pressed="${dir === 'up' ? 'true' : 'false'}" data-tip="${esc(QI18N.t('di.ws_menu_only_up'))}" aria-label="${esc(QI18N.t('di.ws_menu_only_up'))}">${qSvg('ic_action_sort_up')}</button>
          <button type="button" class="tb ws-dir-btn down${dir === 'down' ? ' on' : ''}" id="wsDirDownBtn" data-wsdir="down" aria-pressed="${dir === 'down' ? 'true' : 'false'}" data-tip="${esc(QI18N.t('di.ws_menu_only_down'))}" aria-label="${esc(QI18N.t('di.ws_menu_only_down'))}">${qSvg('ic_action_sort_down')}</button>
          <span class="ws-bar-sep" aria-hidden="true"></span>
          <button type="button" class="tb ${wsPanel.autoScroll ? 'on' : ''}" id="wsAuto" data-tip="${esc(QI18N.t('di.ws_auto_tip'))}" aria-label="${esc(QI18N.t('di.ws_auto_aria'))}">${qSvg('ui_auto_scroll')}</button>
          <button type="button" class="tb" id="wsClear" data-tip="${esc(QI18N.t('di.ws_clear_tip'))}" aria-label="${esc(QI18N.t('di.ws_clear_aria'))}">${qSvg('ic_action_clean')}</button>
          <button type="button" class="tb ${isChat ? 'on' : ''}" id="wsMode" data-tip="${esc(isChat ? QI18N.t('di.ws_view_chat') : QI18N.t('di.ws_view_table'))}" aria-label="${esc(QI18N.t('di.ws_mode_aria'))}">${qSvg(isChat ? 'ic_state_list_table' : 'ic_editor_chat')}</button>
        </div>
      </div>
      <div class="ws-search-bar" id="wsSearchBar"${searchOpen ? '' : ' hidden'}>
        ${QFINDBAR.inlineHTML({ id: 'wsFilter', placeholder: QI18N.t('di.ws_filter_ph'), value: wsPanel.filter, cs: !!wsPanel.filterCs, re: !!wsPanel.filterRe })}
        <button type="button" class="tb ws-search-close" id="wsSearchClose" data-tip="${esc(QI18N.t('common.close'))}" aria-label="${esc(QI18N.t('common.close'))}">${qSvg('ic_close')}</button>
      </div>
      <div class="ws-held-banner" id="wsHeldBanner" hidden></div>
      <div class="ws-main-split${isChat ? ' chat-mode' : ''}" id="wsMainSplit">
        <div class="ws-list-pane${isChat ? ' chat-mode' : ''}" id="wsListPane">
          <div class="ws-list-scroll ws-list${isChat ? ' chat' : ''}" id="wsList" tabindex="0"><div class="empty-hdr">${esc(QI18N.t('dp.loading_ell'))}</div></div>
        </div>
        <div class="ws-inspector" id="wsInspector"></div>
      </div>
      <div class="ws-send-drawer" id="wsSendDrawer" hidden></div>
      <div class="ws-foot" id="wsFoot">
        <span class="ws-stat" id="wsStat"></span>
        <div class="ws-foot-acts">
          <button type="button" class="ws-foot-btn" id="wsHold" data-tip="${esc(QI18N.t('di.ws_hold_tip'))}" aria-label="${esc(QI18N.t('dw.hold_msg'))}">${qSvg('ic_action_suspend_request')}<span>${esc(QI18N.t('di.ws_btn_hold'))}</span></button>
          <button type="button" class="ws-foot-btn" id="wsSend" data-tip="${esc(QI18N.t('di.ws_send_tip'))}" aria-label="${esc(QI18N.t('di.ws_send_aria'))}">${qSvg('ic_action_send')}<span>${esc(QI18N.t('di.ws_btn_send'))}</span></button>
        </div>
      </div>
    </div>`;
}

function wsFetch(){
  if(!wsPanel || wsPanel.pending || wsPanel.clearing || wsPanel.reloading) return;   // 校正/重取期间不拉，避免回填
  const panel = wsPanel;
  wsPanel.pending = true;
  fetch(flowApiBase(wsPanel.id, wsPanel.source) + '/ws' + (isBatchTab() ? '' : '?after=' + wsPanel.count))
    .then(r => r.ok ? r.json() : Promise.reject(r.status))
    .then(data => {
      if(wsPanel !== panel) return;
      wsPanel.pending = false;
      const firstLoad = !wsPanel.loaded;
      wsPanel.loaded = true;
      wsPanel.loadErr = '';
      if(typeof data.dropped === 'number') wsPanel.dropped = data.dropped;
      let needRender = firstLoad;
      if(isBatchTab()){
        wsPanel.msgs = (data.messages || []).slice();
        wsPanel.count = (typeof data.total === 'number') ? data.total : wsPanel.msgs.length;
        needRender = true;
      } else {
        if(data.messages && data.messages.length){
          const seen = new Set();
          wsPanel.msgs.forEach(x => { if(typeof x.seq === 'number') seen.add(x.seq); });
          const added = data.messages.filter(x => typeof x.seq !== 'number' || !seen.has(x.seq));
          if(added.length){
            wsPanel.msgs = wsPanel.msgs.concat(added);
            if(wsPanel.msgs.length > WS_MAX_KEEP){
              wsPanel.msgs = wsPanel.msgs.slice(wsPanel.msgs.length - WS_MAX_KEEP);
            }
            needRender = true;
          }
        }
        if(typeof data.total === 'number' && data.total > wsPanel.count){
          wsPanel.count = data.total;
        } else if(wsPanel.msgs.length){
          const last = wsPanel.msgs[wsPanel.msgs.length - 1];
          if(typeof last.seq === 'number' && last.seq + 1 > wsPanel.count){
            wsPanel.count = last.seq + 1;
          }
        }
      }
      if(typeof data.open === 'boolean') wsPanel.open = data.open;
      if(needRender){
        wsRenderList();
        if(isWsInspectorVisible()) wsSyncInspNavBtns();
      }
      if(firstLoad){
        wsSyncHeldBanner();
        wsRenderInspector();
      }
      wsApplyState(data);
      wsUpdateStat();
      wsSyncActionButtons();
      if(!wsPanel.open && !(wsPanel.holds && wsPanel.holds.length)) wsStopPolling();
    })
    .catch(err => {
      if(wsPanel !== panel) return;
      wsPanel.pending = false;
      if(!wsPanel.loaded){
        wsPanel.loaded = true;
        wsPanel.loadErr = (typeof err === 'number') ? ('HTTP ' + err) : QI18N.t('di.ws_conn_err');
        wsRenderList();
        wsUpdateStat();
        wsSyncActionButtons();
      }
    });
}

function wsStopPolling(){
  if(wsPanel && wsPanel.timer){ clearInterval(wsPanel.timer); wsPanel.timer = 0; }
}

function wsUpdateStat(){
  const barEl = document.getElementById('wsBarStat');
  const footEl = document.getElementById('wsStat');
  if(!wsPanel) return;
  if(!wsPanel.loaded){
    const loadingTxt = QI18N.t('dp.loading_ell');
    if(barEl){ barEl.textContent = loadingTxt; barEl.removeAttribute('data-tip'); }
    if(footEl){ footEl.textContent = loadingTxt; footEl.removeAttribute('data-tip'); }
    return;
  }
  let validUp = 0, validDown = 0, hbN = 0, closeN = 0, dropN = 0;
  for(const m of wsPanel.msgs){
    if(wsIsHeartbeat(m)){ hbN++; continue; }
    if(m.kind === 'close'){ closeN++; continue; }
    if(m.dropped){ dropN++; continue; }
    if(m.dir === 'up') validUp++;
    else validDown++;
  }
  const live = !!(wsPanel.open && !isBatchTab());
  const heldN = (wsPanel.holds || []).length;
  const evictedN = Number(wsPanel.dropped || 0);
  const dotCls = live ? 'open' : 'closed';
  const connText = live ? QI18N.t('di.ws_connected') : QI18N.t('di.tcp_closed');
  const heldHtml = heldN ? `<span class="ws-stat-held">${esc(QI18N.t('di.ws_held_part', { n: heldN }))}</span>` : '';
  const parts = [QI18N.t('di.ws_stat_data', { up: validUp, down: validDown })];
  if(hbN) parts.push(QI18N.t('di.ws_stat_hb', { n: hbN, state: wsPanel.hideHeartbeat ? QI18N.t('di.ws_hb_hid_st') : QI18N.t('di.ws_hb_vis_st') }));
  if(closeN) parts.push(QI18N.t('di.ws_stat_close', { n: closeN }));
  if(dropN) parts.push(QI18N.t('di.ws_stat_drop', { n: dropN }));
  if(evictedN) parts.push(QI18N.t('di.ws_stat_evict', { n: evictedN }));
  const tipText = parts.join('；');

  if(barEl){
    barEl.innerHTML = `<span class="ws-stat-pair"><span class="ws-stat-lbl">${esc(QI18N.t('di.ws_dir_up_short'))}</span><span class="ws-stat-num">${validUp}</span></span>`
      + `<span class="ws-stat-pair"><span class="ws-stat-lbl">${esc(QI18N.t('di.ws_dir_down_short'))}</span><span class="ws-stat-num">${validDown}</span></span>`;
    barEl.setAttribute('data-tip', tipText);
  }
  if(footEl){
    footEl.innerHTML = `<span class="ws-conn-dot ${dotCls}" aria-hidden="true"></span>`
      + `<span class="ws-conn-lbl ${dotCls}">${esc(connText)}</span>`
      + heldHtml;
    footEl.setAttribute('data-tip', tipText);
  }
}

function wsVisibleMsgs(){
  if(!wsPanel) return [];
  const built = QFINDBAR.buildRx(wsPanel.filter || '', !!wsPanel.filterCs, !!wsPanel.filterRe);
  wsPanel._filterRx = built.rx;
  wsPanel._filterErr = built.err;
  const rx = built.err ? null : built.rx;
  const hideHb = !!wsPanel.hideHeartbeat;
  const dirF = wsPanel.dirFilter || 'all';
  const kindF = wsPanel.kindFilter || 'all';
  if(!rx && !hideHb && dirF === 'all' && kindF === 'all') return wsPanel.msgs;
  return wsPanel.msgs.filter(m => {
    if(hideHb && wsIsHeartbeat(m)) return false;
    if(dirF === 'up' && m.dir !== 'up') return false;
    if(dirF === 'down' && m.dir !== 'down') return false;
    if(kindF === 'text' && (WS_OP_LABEL[m.kind] || wsIsBinaryLike(m))) return false;
    if(kindF === 'binary' && !wsIsBinaryLike(m)) return false;
    if(kindF === 'ctl' && !WS_OP_LABEL[m.kind]) return false;
    if(!rx) return true;
    if(m.kind === 'close'){
      const cl = wsParseClose(m);
      const hay = `close ${cl.code || ''} ${cl.desc} ${cl.reason}`;
      return QFINDBAR.matchText(hay, rx);
    }
    if(WS_OP_LABEL[m.kind]) return QFINDBAR.matchText(WS_OP_LABEL[m.kind], rx) || QFINDBAR.matchText(m.text || '', rx);
    if(wsIsBinaryLike(m)){
      const u8 = wsMsgBytes(m);
      const hex = wsBytesToHexInline(u8, 128);
      return QFINDBAR.matchText(m.kind, rx) || QFINDBAR.matchText(hex, rx) || QFINDBAR.matchText(m.rawB64 || '', rx) || QFINDBAR.matchText(m.text || '', rx);
    }
    return QFINDBAR.matchText(m.text || '', rx) || QFINDBAR.matchText(m.kind, rx);
  });
}

function wsRenderList(opts){
  const list = document.getElementById('wsList');
  if(!list || !wsPanel) return;
  const isChat = wsPanel.viewMode === 'chat';
  list.classList.toggle('chat', isChat);
  wsSyncSplitClasses();
  if(!wsPanel.loaded && !wsPanel.msgs.length){
    list.innerHTML = '<div class="empty-hdr">' + esc(QI18N.t('dp.loading_ell')) + '</div>';
    return;
  }
  if(wsPanel.loadErr && !wsPanel.msgs.length){
    list.innerHTML = `<div class="empty-hdr">${esc(QI18N.t('di.ws_load_fail', { err: wsPanel.loadErr }))}</div>`;
    return;
  }
  const msgs = wsVisibleMsgs();
  wsPanel._lastMatched = msgs.length;
  const keep = list.scrollTop;
  const atBottom = list.scrollTop + list.clientHeight >= list.scrollHeight - 4;
  if(!msgs.length){
    const hiddenHb = wsPanel.hideHeartbeat ? wsPanel.msgs.filter(wsIsHeartbeat).length : 0;
    const hasExtraFilter = !!(wsPanel.filter || wsPanel.dirFilter !== 'all' || wsPanel.kindFilter !== 'all');
    let emptyTxt = QI18N.t('di.ws_no_msg');
    if(hasExtraFilter) emptyTxt = QI18N.t('di.ws_no_match');
    else if(hiddenHb > 0) emptyTxt = QI18N.t('di.ws_only_hb', { n: hiddenHb });
    list.innerHTML = `<div class="empty-hdr">${emptyTxt}</div>`;
    if(wsPanel.findCtrl){
      wsPanel.findCtrl.updateStatus({
        q: wsPanel.filter || '', cur: 0, hits: 0,
        rowMatched: 0, rowTotal: wsPanel.msgs.length, err: !!wsPanel._filterErr
      });
    }
  } else {
    list.innerHTML = msgs.map((m, i) => isChat ? wsChatMsgHTML(m, i) : wsMsgHTML(m, i)).join('');
    if(isChat) wsSyncChatOverflow(list);
    const hits = wsPanel._filterRx ? QFINDBAR.highlightDom(list, wsPanel._filterRx) : [];
    if(hits.length) wsPanel.filterCur = QFINDBAR.setCurrentHit(hits, wsPanel.filterCur || 0, !!(opts && opts.filterChanged));
    else wsPanel.filterCur = 0;
    if(wsPanel.findCtrl){
      wsPanel.findCtrl.updateStatus({
        q: wsPanel.filter || '', cur: wsPanel.filterCur, hits: hits.length,
        rowMatched: msgs.length, rowTotal: wsPanel.msgs.length, err: !!wsPanel._filterErr
      });
    }
  }
  const filterChanged = !!(opts && opts.filterChanged);
  if(wsPanel.autoScroll && (atBottom || filterChanged)) list.scrollTop = list.scrollHeight;
  else list.scrollTop = keep;
}

// WS 消息体做代码着色（与「原始/Raw」同一套 token 色）。
// 判定**严格**（JSON.parse 成功）—— 被截断的消息天然解析失败 ⇒ 保持纯文本（用户选定口径）。
// 结果缓存在消息对象上（`wsRenderList` 是整表重刷，缓存避免每次重算）。
function wsTextHTML(m){
  if(m._hl !== undefined) return m._hl;
  const text = m.text || '';
  let html;
  if(m.trunc || text.length > VIEW_MAX){
    html = esc(text);
  } else {
    try{ JSON.parse(text); html = text.split('\n').map(syntaxLine).join('\n'); }
    catch(e){ html = esc(text); }
  }
  m._hl = html;
  return html;
}

// 去截断：按需拉取 ws 消息完整原始字节（超过预览的部分在消息日志里）。
async function wsFullBytes(m){
  if(!m) return new Uint8Array(0);
  if(!m.trunc || !(m.fileLen > 0)) return wsMsgBytes(m);
  if(m._fullBytes instanceof Uint8Array) return m._fullBytes;
  const sz = Number(m.size || m.fileLen || 0);
  if(sz > 32 * 1024 * 1024){ toast(QI18N.t('di.ws_too_big_toast', { size: fmtSize(sz) })); return wsMsgBytes(m); }
  try{
    const r = await fetch(flowApiBase(wsPanel.id, wsPanel.source) + '/wsmsg?seq=' + encodeURIComponent(m.seq));
    if(!r.ok){ const d = await r.json().catch(() => ({})); toast(QI18N.t('di.ws_full_fail', { msg: (d && d.error) || ('HTTP ' + r.status) })); return wsMsgBytes(m); }
    const u8 = new Uint8Array(await r.arrayBuffer());
    m._fullBytes = u8;
    m._rawBytes = u8;
    m._fullText = new TextDecoder('utf-8', { fatal: false }).decode(u8);
    if(wsIsBinaryLike(m)) m._fullB64 = bytesToBase64(u8);
    return u8;
  }catch(e){ toast(QI18N.t('di.ws_full_fail', { msg: e && e.message || e })); return wsMsgBytes(m); }
}

// 去截断：按需拉取 ws 消息完整正文（文本消息返回 UTF-8，二进制消息优先给 Base64 或 UTF-8）。
async function wsFullText(m){
  if(!m) return '';
  if(!m.trunc || !(m.fileLen > 0)) return m.text || '';
  if(m._fullText !== undefined) return m._fullText;
  await wsFullBytes(m);
  return m._fullText !== undefined ? m._fullText : (m.text || '');
}

async function wsFullEditPayload(m){
  if(!m) return '';
  if(m.kind === 'binary'){
    if(m.trunc && m.fileLen > 0){
      const u8 = await wsFullBytes(m);
      return u8.length ? bytesToBase64(u8) : wsMsgBase64(m);
    }
    return wsMsgBase64(m);
  }
  return wsFullText(m);
}

// 列表模式单条消息正文列 HTML（全量渲染与原地局部更新共用）
function wsListBodyColHTML(m, i){
  const key = wsMsgKey(m, i);
  const opq = m.opaque ? '<span class="ws-badge ws-badge-opq" data-tip="' + esc(QI18N.t('di.ws_badge_opq_tip')) + '">' + esc(QI18N.t('di.ws_badge_opq')) + '</span>' : '';
  const streamBadge = m.streamed ? '<span class="ws-badge ws-badge-opq" data-tip="' + esc(QI18N.t('di.ws_badge_stream_tip')) + '">' + esc(QI18N.t('di.ws_badge_stream')) + '</span>' : '';
  const capBadge = m.capped ? '<span class="ws-badge ws-badge-opq" data-tip="' + esc(QI18N.t('di.ws_badge_cap_tip')) + '">' + esc(QI18N.t('di.ws_badge_cap')) + '</span>' : '';
  const expanded = wsPanel.expanded.has(key);
  const truncHint = m.trunc ? '<span class="ws-trunc">' + (m.capped ? QI18N.t('di.ws_pv_cap', { size: fmtSize(Number(m.fileLen || 0)) }) : QI18N.t('di.ws_pv_full', { size: fmtSize(Number(m.fileLen || m.size || 0)) })) + '</span>' : '';
  if(wsIsBinaryLike(m)){
    const mode = wsBinModeOf(m);
    const u8 = wsMsgBytes(m);
    let contentHtml = '';
    let extraCls = '';
    if(mode === 'hex'){
      if(expanded){
        contentHtml = esc(wsBytesToHexDump(u8, 16384));
        extraCls = ' ws-hex';
      } else {
        contentHtml = esc(wsBytesToHexInline(u8, 64));
      }
    } else if(mode === 'b64'){
      const b64 = wsMsgBase64(m);
      contentHtml = esc(expanded ? b64 : b64.slice(0, 256) + (b64.length > 256 ? '…' : ''));
    } else if(mode === 'pb'){
      const rec = wsDecodeProtoMsg(m, key);
      contentHtml = wsProtoHTML(rec, expanded);
      if(expanded) extraCls = ' ws-pb';
    } else {
      contentHtml = esc(m._fullText !== undefined ? m._fullText : (m.text || utf8FromBytes(u8)));
    }
    const modePill = !expanded
      ? `<button type="button" class="ws-fmt-pill" data-wsfmt="${key}" data-tip="${esc(QI18N.t('di.ws_fmt_bin_tip'))}">${WS_BIN_LABELS[mode]}</button>`
      : '';
    const modeBar = expanded
      ? `<div class="ws-fmt-bar" data-wsfmt-bar="${key}">${WS_BIN_MODES.map(md => `<button type="button" class="ws-fmt-btn${md === mode ? ' on' : ''}" data-wsfmt-set="${md}" data-wsfmt-seq="${key}">${WS_BIN_LABELS[md]}</button>`).join('')}</div>`
      : '';
    return `<div class="ws-body-col">${modeBar}<div class="ws-body-line">${opq}${streamBadge}${capBadge}${modePill}<span class="ws-text${wsPanel.wrap ? ' wrap' : ''}${expanded ? ' expanded' : ''}${extraCls}">${contentHtml}${truncHint}</span></div></div>`;
  }
  return `<div class="ws-body-col"><div class="ws-body-line">${opq}${streamBadge}${capBadge}<span class="ws-text${wsPanel.wrap ? ' wrap' : ''}${expanded ? ' expanded' : ''}">${wsTextHTML(m)}${truncHint}</span></div></div>`;
}

// 对话模式单个气泡内部 HTML（溢出与展开按钮统一由 wsSyncChatOverflow 基于真实 DOM 高度精确控制）
function wsChatBubbleInnerHTML(m, i){
  const key = wsMsgKey(m, i);
  const expanded = wsPanel.expanded.has(key);
  const isPretty = !!(wsPanel.prettyJson && wsPanel.prettyJson.has(key));
  const isBin = wsIsBinaryLike(m);

  let headHtml = '';
  let contentHtml = '';
  let textCls = 'ws-text ws-chat-text';
  let hexMoreAttr = '';
  if(isBin){
    const mode = wsBinModeOf(m);
    const u8 = wsMsgBytes(m);
    headHtml = `<div class="ws-bubble-head"><div class="ws-fmt-bar" data-wsfmt-bar="${key}">${WS_BIN_MODES.map(md => `<button type="button" class="ws-fmt-btn${md === mode ? ' on' : ''}" data-wsfmt-set="${md}" data-wsfmt-seq="${key}">${WS_BIN_LABELS[md]}</button>`).join('')}</div></div>`;
    if(mode === 'hex'){
      if(u8.length > 32) hexMoreAttr = ' data-ws-hex-more="1"';
      if(expanded){
        contentHtml = esc(wsBytesToHexDump(u8, 16384));
        textCls += ' ws-hex';
      } else {
        contentHtml = esc(wsBytesToHexInline(u8, 96));
        textCls += ' clamped';
      }
    } else if(mode === 'b64'){
      contentHtml = esc(wsMsgBase64(m));
      if(!expanded) textCls += ' clamped';
    } else if(mode === 'pb'){
      const rec = wsDecodeProtoMsg(m, key);
      contentHtml = wsProtoHTML(rec, true);
      textCls += ' ws-pb';
      if(!expanded) textCls += ' clamped';
    } else {
      const utf8Txt = m._fullText !== undefined ? m._fullText : (m.text || utf8FromBytes(u8));
      contentHtml = esc(utf8Txt);
      if(!expanded) textCls += ' clamped';
    }
  } else {
    contentHtml = isPretty ? wsPrettyJsonHTML(m) : wsTextHTML(m);
    if(!expanded) textCls += ' clamped';
  }

  const truncHint = m.trunc
    ? (m.capped ? QI18N.t('di.ws_pv_cap', { size: fmtSize(Number(m.fileLen || 0)) }) : QI18N.t('di.ws_pv_full', { size: fmtSize(Number(m.fileLen || m.size || 0)) }))
    : '';
  const hasTrunc = !!truncHint;
  const footLbl = truncHint || (expanded ? QI18N.t('di.ws_expanded') : QI18N.t('di.ws_pv_6'));
  const footHidden = (!expanded && !hasTrunc) ? ' hidden' : '';
  const btnHidden = !expanded ? ' hidden' : '';
  const btnTxt = expanded ? QI18N.t('fa.collapse') : QI18N.t('di.ws_expand_full');
  const footHtml = `<div class="ws-bubble-foot" data-ws-trunc="${hasTrunc ? '1' : '0'}"${footHidden}><span class="ws-foot-lbl">${esc(footLbl)}</span><button type="button" class="ws-chat-toggle" data-wstoggle="${key}"${btnHidden}>${esc(btnTxt)}</button></div>`;

  return `${headHtml}<div class="ws-bubble-body"><span class="${textCls}"${hexMoreAttr}>${contentHtml}</span></div>${footHtml}`;
}

// 基于真实渲染高度精确同步对话模式「展开全文 / 收起」按钮显隐，避免不超过 6 行的消息误现展开入口
function wsSyncChatOverflow(scopeEl){
  if(!wsPanel || wsPanel.viewMode !== 'chat') return;
  const list = document.getElementById('wsList');
  if(!list || list.clientWidth <= 0) return;
  const rows = (scopeEl && scopeEl.classList && scopeEl.classList.contains('ws-chat-row'))
    ? [scopeEl]
    : (scopeEl || list).querySelectorAll('.ws-chat-row');
  rows.forEach(row => {
    const textEl = row.querySelector('.ws-chat-text');
    const foot = row.querySelector('.ws-bubble-foot');
    const toggleBtn = row.querySelector('[data-wstoggle]');
    if(!textEl || !foot || !toggleBtn) return;
    const lblEl = foot.querySelector('.ws-foot-lbl');
    const key = parseInt(row.dataset.seq, 10);
    const hasTrunc = foot.dataset.wsTrunc === '1';
    const hexMore = textEl.dataset.wsHexMore === '1';
    const expanded = !Number.isNaN(key) && wsPanel.expanded.has(key);

    if(!expanded){
      const overflow = hexMore || (textEl.scrollHeight > textEl.clientHeight + 1);
      toggleBtn.hidden = !overflow;
      toggleBtn.textContent = QI18N.t('di.ws_expand_full');
      foot.hidden = !(overflow || hasTrunc);
      if(lblEl && !hasTrunc) lblEl.textContent = QI18N.t('di.ws_pv_6');
    } else {
      const cs = getComputedStyle(textEl);
      const lh = parseFloat(cs.lineHeight) || 19;
      const canFold = hexMore || (textEl.scrollHeight > lh * 6 + 2);
      if(!canFold){
        if(!Number.isNaN(key)) wsPanel.expanded.delete(key);
        textEl.classList.add('clamped');
        toggleBtn.hidden = true;
        foot.hidden = !hasTrunc;
        if(lblEl && !hasTrunc) lblEl.textContent = QI18N.t('di.ws_pv_6');
      } else {
        toggleBtn.hidden = false;
        toggleBtn.textContent = QI18N.t('fa.collapse');
        foot.hidden = false;
        if(lblEl && !hasTrunc) lblEl.textContent = QI18N.t('di.ws_expanded');
      }
    }
  });
}

// 原地更新单条消息（展开/收起、JSON 格式化、二进制视图切换时保留外层节点与右上角操作栏，避免 hover 重算闪烁）
function wsPatchMsgItem(seqKey){
  const list = document.getElementById('wsList');
  if(!list || !wsPanel) return false;
  const item = list.querySelector(`.ws-item[data-seq="${seqKey}"]`);
  if(!item) return false;
  const idx = parseInt(item.dataset.wsidx, 10);
  const msgs = wsVisibleMsgs();
  const m = msgs.find((x, i) => wsMsgKey(x, i) === seqKey) || msgs[idx];
  if(!m || WS_OP_LABEL[m.kind]) return false;
  const keepScroll = list.scrollTop;
  if(wsPanel.viewMode === 'chat'){
    const bubble = item.querySelector('.ws-bubble');
    if(!bubble) return false;
    bubble.innerHTML = wsChatBubbleInnerHTML(m, idx);
    const jsonBtn = item.querySelector('[data-wsfmt-json]');
    if(jsonBtn){
      const isPretty = !!(wsPanel.prettyJson && wsPanel.prettyJson.has(seqKey));
      jsonBtn.classList.toggle('on', isPretty);
      jsonBtn.setAttribute('data-tip', isPretty ? QI18N.t('di.ws_json_compact') : QI18N.t('di.ws_json_pretty'));
    }
    wsSyncChatOverflow(item);
  } else {
    item.outerHTML = wsMsgHTML(m, idx);
    if(wsPanel.selectedSeq === seqKey) wsRenderInspector();
  }
  list.scrollTop = keepScroll;
  return true;
}

function wsMsgHTML(m, i){
  const label = WS_OP_LABEL[m.kind];
  const key = wsMsgKey(m, i);
  const seqNum = (typeof m.seq === 'number') ? (m.seq + 1) : (i + 1);
  const isUp = m.dir === 'up';
  const dirLabel = isUp ? QI18N.t('di.ws_dir_up_short') : QI18N.t('di.ws_dir_down_short');
  const timeFull = wsFmtDateTimeFull(m.ts);
  const rowTip = `${QI18N.t('di.ws_dir_tip_row', { seq: seqNum, dir: dirLabel, time: timeFull })} · ${fmtSize(m.size || 0)}`;
  const held = (wsPanel.holds || []).find(h => h.seq === m.seq && m.seq !== undefined);
  const sel = wsPanel.selectedSeq === key;

  const badges = [
    m.injected ? '<span class="ws-badge ws-badge-inj" data-tip="' + esc(QI18N.t('di.ws_badge_inj_tip')) + '">' + esc(QI18N.t('di.ws_badge_inj')) + '</span>' : '',
    m.zipped ? '<span class="ws-badge ws-badge-zip" data-tip="' + esc(QI18N.t('di.ws_badge_zip_tip')) + '">' + esc(QI18N.t('di.ws_badge_zip')) + '</span>' : '',
    m.opaque ? '<span class="ws-badge ws-badge-opq" data-tip="' + esc(QI18N.t('di.ws_badge_opq_tip')) + '">' + esc(QI18N.t('di.ws_badge_opq')) + '</span>' : '',
    m.streamed ? '<span class="ws-badge ws-badge-opq" data-tip="' + esc(QI18N.t('di.ws_badge_stream_tip')) + '">' + esc(QI18N.t('di.ws_badge_stream')) + '</span>' : '',
    m.capped ? '<span class="ws-badge ws-badge-opq" data-tip="' + esc(QI18N.t('di.ws_badge_cap_tip')) + '">' + esc(QI18N.t('di.ws_badge_cap')) + '</span>' : '',
    m.dropped ? '<span class="ws-badge ws-badge-drop" data-tip="' + esc(QI18N.t('di.ws_badge_drop_tip')) + '">' + esc(QI18N.t('di.ws_badge_drop')) + '</span>' : '',
  ].filter(Boolean).join('');

  let mainHtml = '';
  if(label){
    if(m.kind === 'close'){
      const cl = wsParseClose(m);
      const codeCls = cl.code === 1000 ? ' ok' : (cl.code >= 1002 && cl.code !== 1001 ? ' err' : '');
      const codeHtml = cl.code ? `<span class="ws-close-code${codeCls}">${cl.code}${cl.desc ? ' · ' + esc(cl.desc) : ''}</span>` : '';
      mainHtml = `<span class="ws-ctl ws-ctl-close">${label}</span>${codeHtml}${cl.reason ? `<span class="ws-row-preview">${esc(cl.reason)}</span>` : ''}`;
    } else {
      const pTxt = m.size ? (m.text ? m.text : wsBytesToHexInline(wsMsgBytes(m), 32)) : '';
      mainHtml = `<span class="ws-ctl ws-ctl-${m.kind}">${label}</span>${pTxt ? `<span class="ws-row-preview">${esc(pTxt)}</span>` : ''}`;
    }
  } else if(wsIsBinaryLike(m)){
    const mode = wsBinModeOf(m);
    const pill = `<span class="ws-fmt-pill">${WS_BIN_LABELS[mode]}</span>`;
    let preview = '';
    if(mode === 'pb'){
      const rec = wsPanel.pbCache ? wsPanel.pbCache.get(key) : null;
      preview = (rec && rec.compact) ? rec.compact : ((rec && rec.messageType) ? rec.messageType : wsBytesToHexInline(wsMsgBytes(m), 48));
    } else if(mode === 'b64'){
      preview = wsMsgBase64(m).slice(0, 140);
    } else if(mode === 'utf8'){
      preview = (m._fullText !== undefined ? m._fullText : (m.text || utf8FromBytes(wsMsgBytes(m)))).replace(/\s+/g, ' ').slice(0, 180);
    } else {
      preview = wsBytesToHexInline(wsMsgBytes(m), 48);
    }
    mainHtml = `${badges}${pill}<span class="ws-row-preview">${esc(preview)}</span>`;
  } else {
    const raw = (m._fullText !== undefined ? m._fullText : (m.text || '')).replace(/\s+/g, ' ').slice(0, 220);
    mainHtml = `${badges}<span class="ws-row-preview">${esc(raw)}</span>`;
  }

  return `<div class="ws-tbl-row ws-item ${m.dir} ${m.kind}${m.dropped ? ' dropped' : ''}${held ? ' held' : ''}${sel ? ' sel' : ''}" data-wsidx="${i}" data-seq="${key}" data-tip="${esc(rowTip)}" role="option" aria-selected="${sel ? 'true' : 'false'}">
    ${wsDirArrowHTML(m)}
    <span class="ws-row-main">${mainHtml}</span>
  </div>`;
}

// ==================== Master-Detail 单帧检视器与 WS 专属全宽容器 ====================
function wsFindMsgBySeq(seq){
  if(!wsPanel || seq === null || seq === undefined) return null;
  const hit = wsPanel.msgs.find((x, i) => wsMsgKey(x, i) === seq);
  return hit || null;
}

function wsInspAvailableViews(m){
  if(!m || WS_OP_LABEL[m.kind]) return [];
  if(wsIsBinaryLike(m)) return ['hex', 'b64', 'utf8', 'pb'];
  if(wsIsJsonText(m)) return ['json', 'tree', 'text', 'hex'];
  return ['text', 'hex'];
}

function wsInspViewOf(m){
  if(!wsPanel || !m) return 'text';
  const views = wsInspAvailableViews(m);
  if(!views.length) return 'ctl';
  const key = wsMsgKey(m, -1);
  if(wsPanel.inspViews && wsPanel.inspViews.has(key)){
    const saved = wsPanel.inspViews.get(key);
    if(views.includes(saved)) return saved;
  }
  if(wsIsBinaryLike(m)) return wsBinModeOf(m);
  return wsIsJsonText(m) ? 'json' : 'text';
}

function wsSyncInspNavBtns(){
  if(!wsPanel) return;
  const prevBtn = document.getElementById('wsInspPrevBtn');
  const nextBtn = document.getElementById('wsInspNextBtn');
  if(!prevBtn && !nextBtn) return;
  const msgs = wsVisibleMsgs();
  const idx = msgs.findIndex((x, i) => wsMsgKey(x, i) === wsPanel.selectedSeq);
  if(prevBtn) prevBtn.disabled = !(idx > 0);
  if(nextBtn) nextBtn.disabled = !(idx >= 0 && idx < msgs.length - 1);
}

function wsStepInspector(delta){
  if(!wsPanel) return;
  const msgs = wsVisibleMsgs();
  if(!msgs.length) return;
  const idx = msgs.findIndex((x, i) => wsMsgKey(x, i) === wsPanel.selectedSeq);
  if(idx < 0) return;
  const nextIdx = idx + delta;
  if(nextIdx < 0 || nextIdx >= msgs.length) return;
  const target = msgs[nextIdx];
  wsSelectFrame(wsMsgKey(target, nextIdx), { openInspector: true });
}

function wsCloseInspector(){
  if(!wsPanel) return;
  wsPanel.inspectorOpen = false;
  wsPanel.inspFindOpen = false;
  wsSyncSplitClasses();
  const list = document.getElementById('wsList');
  if(list){
    list.scrollTop = wsPanel._savedListScroll || 0;
  }
}

function wsSelectFrame(seq, opts){
  if(!wsPanel) return;
  opts = opts || {};
  const list = document.getElementById('wsList');
  const alreadyOpen = isWsInspectorVisible();
  if(!alreadyOpen && opts.openInspector){
    wsPanel._savedListScroll = list ? list.scrollTop : 0;
    // 打开整片详情时自动收起普通发送抽屉，避免挤占详情高度；保留挂起改写抽屉
    if(wsPanel.editorOpen && wsPanel.editMode === 'send'){
      wsPanel.editorOpen = false;
      if(typeof wsSyncPanels === 'function') wsSyncPanels();
    }
  }
  wsPanel.selectedSeq = seq;
  if(opts.openInspector){
    wsPanel.inspectorOpen = true;
  }
  wsSyncSplitClasses();
  if(list){
    list.querySelectorAll('.ws-tbl-row.sel').forEach(el => {
      el.classList.remove('sel');
      el.setAttribute('aria-selected', 'false');
    });
    const row = list.querySelector(`.ws-item[data-seq="${seq}"]`);
    if(row && row.classList.contains('ws-tbl-row')){
      row.classList.add('sel');
      row.setAttribute('aria-selected', 'true');
    }
  }
  wsRenderInspector();
}

function wsExportMsgFrame(m){
  if(!m) return;
  const seqNum = (typeof m.seq === 'number') ? (m.seq + 1) : 1;
  const dirTag = m.dir === 'up' ? 'sent' : 'recv';
  if(wsIsBinaryLike(m)){
    const load = (m.trunc && m.fileLen > 0) ? wsFullBytes(m) : Promise.resolve(wsMsgBytes(m));
    load.then(u8 => {
      const blob = new Blob([u8], { type: 'application/octet-stream' });
      const fname = `ws-frame-${seqNum}-${dirTag}.bin`;
      if(typeof qingDownload === 'function'){
        qingDownload(fname, blob, { okMsg: QI18N.t('di.ws_exported') });
      }else{
        toast(t('io.export_desktop_only'));
      }
    });
    return;
  }
  const load = (m.trunc && m.fileLen > 0) ? wsFullText(m) : Promise.resolve(m.text || '');
  load.then(t => {
    const ext = wsIsJsonText(m) ? 'json' : 'txt';
    const blob = new Blob([t], { type: 'text/plain;charset=utf-8' });
    const fname = `ws-frame-${seqNum}-${dirTag}.${ext}`;
    if(typeof qingDownload === 'function'){
      qingDownload(fname, blob, { okMsg: QI18N.t('di.ws_exported') });
    }else{
      toast(t('io.export_desktop_only'));
    }
  });
}

function wsCopyMsgFrame(m, formatJson){
  if(!m) return;
  const key = wsMsgKey(m, -1);
  const doCopy = (txt) => { if(typeof copyText === 'function') copyText(txt, QI18N.t('dw.copied_msg')); };
  if(wsIsBinaryLike(m)){
    const mode = wsInspViewOf(m);
    if(mode === 'pb' && wsPanel && wsPanel.pbCache){
      const cached = wsPanel.pbCache.get(key);
      if(cached && cached.text){ doCopy(cached.text); return; }
    }
    const load = (m.trunc && m.fileLen > 0) ? wsFullBytes(m) : Promise.resolve(wsMsgBytes(m));
    load.then(u8 => {
      if(mode === 'b64') doCopy(u8.length ? bytesToBase64(u8) : wsMsgBase64(m));
      else if(mode === 'utf8') doCopy(m._fullText !== undefined ? m._fullText : utf8FromBytes(u8));
      else doCopy(wsBytesToHexDump(u8, u8.length || 16384));
    });
    return;
  }
  const load = (m.trunc && m.fileLen > 0) ? wsFullText(m) : Promise.resolve(m.text || '');
  load.then(t => {
    if(formatJson){
      try{ doCopy(JSON.stringify(JSON.parse(t), null, 2)); return; }catch(e){}
    }
    doCopy(t);
  });
}

function wsClearInspMarks(root){
  if(!root) return;
  const marks = root.querySelectorAll('mark.search-mark');
  if(!marks.length) return;
  const parents = new Set();
  marks.forEach(mk => {
    const p = mk.parentNode;
    if(p){ p.replaceChild(document.createTextNode(mk.textContent), mk); parents.add(p); }
  });
  parents.forEach(p => p.normalize());
}

function wsApplyInspFind(scrollCur){
  const body = document.getElementById('wsInspBody');
  const bar = document.getElementById('wsInspFindBar');
  const cnt = document.getElementById('wsInspFindCount');
  if(!body || !wsPanel) return;
  const hexWrap = body.querySelector('.qd-hex-wrap');
  const hexCtrl = (hexWrap && hexWrap._qdHexFind) ? hexWrap._qdHexFind : null;
  const hexBtn = document.getElementById('wsInspFindHex');
  const aaBtn = document.getElementById('wsInspFindAa');
  const reBtn = document.getElementById('wsInspFindRe');
  if(hexBtn){ hexBtn.hidden = !hexCtrl; hexBtn.classList.toggle('on', !!wsPanel.inspFindHex); }
  const hideTextOpts = !!(hexCtrl && wsPanel.inspFindHex);
  if(aaBtn) aaBtn.hidden = hideTextOpts;
  if(reBtn) reBtn.hidden = hideTextOpts;

  const q = wsPanel.inspFindOpen ? (wsPanel.inspFindQ || '') : '';
  if(hexCtrl){
    if(!q){
      hexCtrl.clear();
      if(bar && window.QFINDBAR) QFINDBAR.setStatus(bar, { text: '', bad: false, hasHits: false, boxBad: false });
      return;
    }
    const res = hexCtrl.search(q, { hexMode: !!wsPanel.inspFindHex, cs: !!wsPanel.inspFindCs, re: !!wsPanel.inspFindRe });
    if(res.err){
      const msg = res.err === 'hex' ? QI18N.t('detail.find_hex_invalid') : QI18N.t('ex.regex_invalid');
      if(bar && window.QFINDBAR) QFINDBAR.setStatus(bar, { text: msg, bad: true, hasHits: false, boxBad: true });
      return;
    }
    if(!res.hits){
      wsPanel.inspFindCur = 0;
      if(bar && window.QFINDBAR) QFINDBAR.setStatus(bar, { text: QI18N.t('common.no_results'), bad: true, hasHits: false, boxBad: false });
      return;
    }
    wsPanel.inspFindCur = res.cur;
    if(bar && window.QFINDBAR) QFINDBAR.setStatus(bar, { text: `${res.cur + 1}/${res.hits}${res.capped ? '+' : ''}`, bad: false, hasHits: true, boxBad: false });
    return;
  }

  wsClearInspMarks(body);
  if(!q){
    if(bar && window.QFINDBAR) QFINDBAR.setStatus(bar, { text: '', bad: false, hasHits: false, boxBad: false });
    else if(cnt){ cnt.textContent = ''; cnt.classList.remove('err', 'bad'); }
    return;
  }
  const built = QFINDBAR.buildRx(q, !!wsPanel.inspFindCs, !!wsPanel.inspFindRe);
  if(built.err){
    if(bar && window.QFINDBAR) QFINDBAR.setStatus(bar, { text: QI18N.t('ex.regex_invalid'), bad: true, hasHits: false, boxBad: true });
    else if(cnt){ cnt.textContent = QI18N.t('ex.regex_invalid'); cnt.classList.add('err', 'bad'); }
    return;
  }
  const hits = QFINDBAR.highlightDom(body, built.rx);
  if(!hits.length){
    wsPanel.inspFindCur = 0;
    if(bar && window.QFINDBAR) QFINDBAR.setStatus(bar, { text: QI18N.t('common.no_results'), bad: true, hasHits: false, boxBad: false });
    else if(cnt){ cnt.textContent = QI18N.t('common.no_results'); cnt.classList.add('err', 'bad'); }
    return;
  }
  wsPanel.inspFindCur = QFINDBAR.setCurrentHit(hits, wsPanel.inspFindCur || 0, !!scrollCur);
  const txt = `${wsPanel.inspFindCur + 1}/${hits.length}${hits.length >= 2000 ? '+' : ''}`;
  if(bar && window.QFINDBAR) QFINDBAR.setStatus(bar, { text: txt, bad: false, hasHits: true, boxBad: false });
  else if(cnt){ cnt.textContent = txt; cnt.classList.remove('err', 'bad'); }
}

function wsToggleInspFind(forceOpen){
  if(!wsPanel) return;
  const bar = document.getElementById('wsInspFindBar');
  const btn = document.getElementById('wsInspFindBtn');
  if(!bar) return false;
  const next = typeof forceOpen === 'boolean' ? forceOpen : !wsPanel.inspFindOpen;
  wsPanel.inspFindOpen = next;
  bar.classList.toggle('show', next);
  if(btn) btn.classList.toggle('on', next);
  if(next){
    const inp = document.getElementById('wsInspFindInput');
    if(inp){
      inp.value = wsPanel.inspFindQ || '';
      if(window.QFINDBAR && typeof QFINDBAR.focusSelect === 'function') QFINDBAR.focusSelect(inp);
      else { inp.focus(); try{ inp.select(); }catch(e){} }
    }
    wsApplyInspFind(true);
  } else {
    wsApplyInspFind(false);
  }
  return true;
}

function wsRenderInspector(){
  const host = document.getElementById('wsInspector');
  if(!host || !wsPanel) return;
  const m = wsFindMsgBySeq(wsPanel.selectedSeq);
  if(!m){
    host.innerHTML = `<div class="ws-insp-empty">
      <div>${esc(QI18N.t('di.ws_insp_empty'))}</div>
      <div class="ws-insp-empty-sub">${esc(QI18N.t('di.ws_insp_empty_sub'))}</div>
    </div>`;
    return;
  }
  const key = wsMsgKey(m, -1);
  const seqNum = (typeof m.seq === 'number') ? (m.seq + 1) : 1;
  const isUp = m.dir === 'up';
  const dirLabel = isUp ? ('↑ ' + QI18N.t('di.ws_sender_up')) : ('↓ ' + QI18N.t('di.ws_sender_down'));
  const kindLabel = m.kind === 'close' ? 'CLOSE'
    : (m.kind === 'ping' ? 'PING'
    : (m.kind === 'pong' ? 'PONG'
    : (wsIsBinaryLike(m) ? QI18N.t('di.ws_kind_binary') : QI18N.t('di.ws_kind_text'))));
  const held = (wsPanel.holds || []).find(h => h.seq === m.seq && m.seq !== undefined);
  const views = wsInspAvailableViews(m);
  const curView = wsInspViewOf(m);
  const isCtl = !!WS_OP_LABEL[m.kind];
  const canEdit = !isCtl && !held && m.editable && !isBatchTab() && wsPanel.open;
  const canFind = !isCtl && curView !== 'tree';
  const viewLbls = {
    json: QI18N.t('di.ws_insp_json'),
    tree: QI18N.t('di.ws_insp_tree'),
    text: QI18N.t('di.ws_insp_text'),
    hex: QI18N.t('di.ws_insp_hex'),
    b64: QI18N.t('di.ws_insp_b64'),
    utf8: QI18N.t('di.ws_insp_utf8'),
    pb: QI18N.t('di.ws_insp_pb'),
  };

  const badges = [
    m.injected ? '<span class="ws-badge ws-badge-inj">' + esc(QI18N.t('di.ws_badge_inj')) + '</span>' : '',
    m.zipped ? '<span class="ws-badge ws-badge-zip">' + esc(QI18N.t('di.ws_badge_zip')) + '</span>' : '',
    m.opaque ? '<span class="ws-badge ws-badge-opq">' + esc(QI18N.t('di.ws_badge_opq')) + '</span>' : '',
    m.dropped ? '<span class="ws-badge ws-badge-drop">' + esc(QI18N.t('di.ws_badge_drop')) + '</span>' : '',
  ].filter(Boolean).join('');

  const timeFull = wsFmtDateTimeFull(m.ts);
  const metaFullTip = `${dirLabel} · #${seqNum} · ${kindLabel} · ${fmtSize(m.size || 0)} · ${timeFull}`;

  const holdBarHtml = held ? `<div class="ws-insp-holdbar">
    <span>${esc(QI18N.t('dw.hold_msg'))} · #${seqNum}</span>
    <span class="ws-insp-holdbar-acts">
      <button type="button" class="btn sm" data-wsact="allow" data-hold="${held.id}">${esc(QI18N.t('di.ws_act_allow'))}</button>
      <button type="button" class="btn sm ws-live" data-wsact="modify" data-hold="${held.id}">${esc(QI18N.t('dw.modify_forward'))}</button>
      <button type="button" class="btn sm danger" data-wsact="drop" data-hold="${held.id}">${esc(QI18N.t('di.ws_act_drop'))}</button>
    </span>
  </div>` : '';

  const segHtml = views.length
    ? `<div class="qseg qseg-subtle ws-insp-seg" role="tablist">${views.map(v =>
        `<button type="button" class="qseg-btn${curView === v ? ' on' : ''}" data-wsiv="${v}" role="tab" aria-selected="${curView === v ? 'true' : 'false'}">${esc(viewLbls[v] || v)}</button>`
      ).join('')}</div>`
    : `<span class="ws-ctl ws-ctl-${m.kind}">${esc(kindLabel)}</span>`;

  const fullBtnHtml = (m.trunc && m.fileLen > 0)
    ? `<button type="button" class="btn sm ws-insp-full-btn" id="wsInspLoadFull" data-tip="${esc(QI18N.t('di.ws_act_full_tip'))}">${esc(QI18N.t('di.ws_act_full'))}</button>`
    : '';

  const findBarHtml = `<div class="qd-find qfind qfind-dock codefind ws-insp-find${(wsPanel.inspFindOpen && canFind) ? ' show' : ''}" id="wsInspFindBar">
    <div class="qfind-row">
      <div class="qfind-box">
        <span class="qfind-ico" aria-hidden="true">${qSvg('ui_search')}</span>
        <input data-qsearch id="wsInspFindInput" placeholder="${esc(QI18N.t('common.find_placeholder'))}" spellcheck="false" value="${esc(wsPanel.inspFindQ || '')}">
        <button type="button" class="qfind-opt cf-btn${wsPanel.inspFindCs ? ' on' : ''}" id="wsInspFindAa" data-tip="${esc(QI18N.t('common.case_sensitive'))}">Aa</button>
        <button type="button" class="qfind-opt cf-btn${wsPanel.inspFindRe ? ' on' : ''}" id="wsInspFindRe" data-tip="${esc(QI18N.t('common.regex'))}">.*</button>
        <button type="button" class="qfind-opt qfind-mode${wsPanel.inspFindHex ? ' on' : ''}" id="wsInspFindHex"${curView === 'hex' ? '' : ' hidden'} data-tip="${esc(QI18N.t('detail.find_hex_tip'))}">Hex</button>
      </div>
      <span class="qfind-count cf-count" id="wsInspFindCount"></span>
      <div class="qfind-nav">
        <button type="button" class="qicon sm qfind-btn cf-btn" id="wsInspFindPrev" data-tip="${esc(QI18N.t('detail.prev_tip'))}">${qSvg('ui_arrow_up')}</button>
        <button type="button" class="qicon sm qfind-btn cf-btn" id="wsInspFindNext" data-tip="${esc(QI18N.t('detail.next_tip'))}">${qSvg('ui_arrow_down')}</button>
        <button type="button" class="qicon sm qfind-btn cf-btn" id="wsInspFindClose" data-tip="${esc(QI18N.t('common.close'))}">${qSvg('ic_close')}</button>
      </div>
    </div>
  </div>`;

  host.innerHTML = `${holdBarHtml}
    <div class="ws-insp-head">
      <div class="ws-insp-head-left" data-tip="${esc(metaFullTip)}">
        ${wsDirArrowHTML(m)}
        <span class="ws-insp-seq">#${seqNum}</span>
        <span class="ws-insp-time">${esc(timeFull)}</span>
        ${badges}
        ${fullBtnHtml}
      </div>
      <div class="ws-insp-acts">
        ${segHtml}
        <span class="ws-bar-sep" aria-hidden="true"></span>
        ${canFind ? `<button type="button" class="tb${wsPanel.inspFindOpen ? ' on' : ''}" id="wsInspFindBtn" data-tip="${esc(QI18N.t('di.ws_insp_find'))}" data-tip-k="Ctrl+F">${qSvg('ui_search')}</button>` : ''}
        ${(!isCtl && curView !== 'tree' && curView !== 'hex') ? `<button type="button" class="tb${wsPanel.inspWrap ? ' on' : ''}" id="wsInspWrapBtn" data-tip="${esc(QI18N.t('di.ws_insp_wrap'))}">${qSvg('ic_action_word_wrap')}</button>` : ''}
        <button type="button" class="tb" id="wsInspCopyBtn" data-tip="${esc(QI18N.t('common.copy'))}">${qSvg('ic_action_copy')}</button>
        <button type="button" class="tb" id="wsInspPrevBtn" data-tip="${esc(QI18N.t('detail.prev_tip'))}" aria-label="${esc(QI18N.t('detail.prev_tip'))}">${qSvg('ic_action_sort_up')}</button>
        <button type="button" class="tb" id="wsInspNextBtn" data-tip="${esc(QI18N.t('detail.next_tip'))}" aria-label="${esc(QI18N.t('detail.next_tip'))}">${qSvg('ic_action_sort_down')}</button>
        ${!isCtl ? `<button type="button" class="tb" id="wsInspMoreBtn" aria-haspopup="menu" data-tip="${esc(QI18N.t('di.ws_insp_more'))}">${qSvg('ic_action_more')}</button>` : ''}
        <button type="button" class="tb" id="wsInspCloseBtn" data-tip="${esc(QI18N.t('common.close'))}" aria-label="${esc(QI18N.t('common.close'))}">${qSvg('ic_close')}</button>
      </div>
    </div>
    ${findBarHtml}
    <div class="ws-insp-body" id="wsInspBody" data-sel-scope="ws-inspector"></div>`;

  // 绑定挂起条动作
  host.querySelectorAll('[data-wsact]').forEach(btn => {
    btn.onclick = () => wsHoldAct(parseInt(btn.dataset.hold, 10), btn.dataset.wsact);
  });
  // 绑定子视图切换
  host.querySelectorAll('[data-wsiv]').forEach(btn => {
    btn.onclick = () => {
      if(!wsPanel) return;
      const next = btn.dataset.wsiv;
      if(!wsPanel.inspViews) wsPanel.inspViews = new Map();
      wsPanel.inspViews.set(key, next);
      if(wsIsBinaryLike(m)) wsPanel.binModes.set(key, next);
      wsRenderInspector();
    };
  });
  const fullBtn = document.getElementById('wsInspLoadFull');
  if(fullBtn){
    fullBtn.onclick = () => {
      wsFullBytes(m).then(() => {
        if(m._fullText !== undefined) m.text = m._fullText;
        if(m._fullB64 !== undefined) m.rawB64 = m._fullB64;
        m.trunc = false;
        m._hl = undefined;
        m._isJson = undefined;
        m._prettyText = undefined;
        m._hlPretty = undefined;
        wsRenderInspector();
        wsRenderList();
      });
    };
  }
  const fBtn = document.getElementById('wsInspFindBtn');
  if(fBtn) fBtn.onclick = () => wsToggleInspFind();
  const wBtn = document.getElementById('wsInspWrapBtn');
  if(wBtn) wBtn.onclick = () => { wsPanel.inspWrap = !wsPanel.inspWrap; wsRenderInspector(); };
  const cBtn = document.getElementById('wsInspCopyBtn');
  if(cBtn) cBtn.onclick = () => wsCopyMsgFrame(m, curView === 'json');
  const moreBtn = document.getElementById('wsInspMoreBtn');
  if(moreBtn && typeof wsOpenInspMoreMenu === 'function'){
    moreBtn.onclick = (e) => {
      e.stopPropagation();
      wsOpenInspMoreMenu(moreBtn, m, canEdit);
    };
  }
  const prevBtn = document.getElementById('wsInspPrevBtn');
  if(prevBtn) prevBtn.onclick = () => wsStepInspector(-1);
  const nextBtn = document.getElementById('wsInspNextBtn');
  if(nextBtn) nextBtn.onclick = () => wsStepInspector(1);
  const clBtn = document.getElementById('wsInspCloseBtn');
  if(clBtn) clBtn.onclick = () => wsCloseInspector();
  wsSyncInspNavBtns();

  // 绑定检视器查找条
  const fi = document.getElementById('wsInspFindInput');
  if(fi){
    let ft = 0;
    fi.oninput = () => {
      wsPanel.inspFindQ = fi.value;
      wsPanel.inspFindCur = 0;
      clearTimeout(ft);
      ft = setTimeout(() => wsApplyInspFind(true), 100);
    };
    fi.onkeydown = (e) => {
      if(e.key === 'Enter'){
        e.preventDefault();
        wsPanel.inspFindCur += e.shiftKey ? -1 : 1;
        wsApplyInspFind(true);
      }
    };
  }
  const faa = document.getElementById('wsInspFindAa');
  if(faa) faa.onclick = () => { wsPanel.inspFindCs = !wsPanel.inspFindCs; faa.classList.toggle('on', wsPanel.inspFindCs); wsPanel.inspFindCur = 0; wsApplyInspFind(true); };
  const fre = document.getElementById('wsInspFindRe');
  if(fre) fre.onclick = () => { wsPanel.inspFindRe = !wsPanel.inspFindRe; fre.classList.toggle('on', wsPanel.inspFindRe); wsPanel.inspFindCur = 0; wsApplyInspFind(true); };
  const fhex = document.getElementById('wsInspFindHex');
  if(fhex) fhex.onclick = () => { wsPanel.inspFindHex = !wsPanel.inspFindHex; fhex.classList.toggle('on', wsPanel.inspFindHex); wsPanel.inspFindCur = 0; wsApplyInspFind(true); };
  const wsStepInsp = (delta) => {
    const body = document.getElementById('wsInspBody');
    const hexWrap = body && body.querySelector('.qd-hex-wrap');
    if(hexWrap && hexWrap._qdHexFind){
      const res = hexWrap._qdHexFind.step(delta);
      if(res.hits){
        wsPanel.inspFindCur = res.cur;
        const bar = document.getElementById('wsInspFindBar');
        if(bar && window.QFINDBAR) QFINDBAR.setStatus(bar, { text: `${res.cur + 1}/${res.hits}`, bad: false, hasHits: true, boxBad: false });
      }
      return;
    }
    wsPanel.inspFindCur += delta;
    wsApplyInspFind(true);
  };
  const fprev = document.getElementById('wsInspFindPrev');
  if(fprev) fprev.onclick = () => wsStepInsp(-1);
  const fnext = document.getElementById('wsInspFindNext');
  if(fnext) fnext.onclick = () => wsStepInsp(1);
  const fclose = document.getElementById('wsInspFindClose');
  if(fclose) fclose.onclick = () => wsToggleInspFind(false);

  // 挂载内容区
  const bodyEl = document.getElementById('wsInspBody');
  if(!bodyEl) return;
  const wrapCls = wsPanel.inspWrap ? ' wrap' : '';
  if(isCtl){
    if(m.kind === 'close'){
      const cl = wsParseClose(m);
      const codeCls = cl.code === 1000 ? ' ok' : (cl.code >= 1002 && cl.code !== 1001 ? ' err' : '');
      bodyEl.innerHTML = `<div class="ws-insp-ctl">
        <div class="ws-insp-ctl-row"><span class="ws-ctl ws-ctl-close">CLOSE</span>${cl.code ? `<span class="ws-close-code${codeCls}">${cl.code}${cl.desc ? ' · ' + esc(cl.desc) : ''}</span>` : ''}</div>
        <div>${esc(cl.reason || QI18N.t('di.ws_ctl_no_payload'))}</div>
      </div>`;
    } else {
      const pTxt = m.size ? (m.text || wsBytesToHexInline(wsMsgBytes(m), 128)) : QI18N.t('di.ws_ctl_no_payload');
      bodyEl.innerHTML = `<div class="ws-insp-ctl"><div class="ws-insp-ctl-row"><span class="ws-ctl ws-ctl-${m.kind}">${labelOfCtl(m.kind)}</span></div><pre class="ws-insp-b64">${esc(pTxt)}</pre></div>`;
    }
    return;
  }
  function labelOfCtl(k){ return WS_OP_LABEL[k] || String(k || '').toUpperCase(); }

  const textVal = m._fullText !== undefined ? m._fullText : (m.text || '');
  if(curView === 'tree' && window._QDetail && typeof window._QDetail.mountJsonTree === 'function'){
    window._QDetail.mountJsonTree(bodyEl, textVal);
    return;
  }
  if(curView === 'hex' && window._QDetail && typeof window._QDetail.mountHexViewer === 'function'){
    window._QDetail.mountHexViewer(bodyEl, wsMsgBytes(m));
    return;
  }
  if(curView === 'json'){
    bodyEl.innerHTML = `<div class="det-scroll${wrapCls}">${renderJSONView(textVal, { wrap: !!wsPanel.inspWrap })}</div>`;
    if(wsPanel.inspFindOpen && wsPanel.inspFindQ) wsApplyInspFind(false);
    return;
  }
  if(curView === 'b64'){
    bodyEl.innerHTML = `<div class="det-scroll${wrapCls}"><pre class="ws-insp-b64">${esc(wsMsgBase64(m))}</pre></div>`;
    if(wsPanel.inspFindOpen && wsPanel.inspFindQ) wsApplyInspFind(false);
    return;
  }
  if(curView === 'utf8'){
    const u8 = wsMsgBytes(m);
    const uText = m._fullText !== undefined ? m._fullText : (m.text || utf8FromBytes(u8));
    bodyEl.innerHTML = `<div class="det-scroll${wrapCls}"><div class="raw-view">${esc(uText)}</div></div>`;
    if(wsPanel.inspFindOpen && wsPanel.inspFindQ) wsApplyInspFind(false);
    return;
  }
  if(curView === 'pb'){
    const rec = wsDecodeProtoMsg(m, key);
    bodyEl.innerHTML = `<div class="det-scroll${wrapCls}"><div class="json-view ws-pb">${wsProtoHTML(rec, true)}</div></div>`;
    if(wsPanel.inspFindOpen && wsPanel.inspFindQ) wsApplyInspFind(false);
    return;
  }
  bodyEl.innerHTML = `<div class="det-scroll${wrapCls}">${typeof renderRawView === 'function' ? renderRawView(textVal, 'plain', { wrap: !!wsPanel.inspWrap }) : `<pre class="ws-insp-b64">${esc(textVal)}</pre>`}</div>`;
  if(wsPanel.inspFindOpen && wsPanel.inspFindQ) wsApplyInspFind(false);
}

// 对话模式：居中系统提示条（PING/PONG/CLOSE）+ 左右中性底气泡（发送与接收拉开一档灰度）
function wsChatMsgHTML(m, i){
  const label = WS_OP_LABEL[m.kind];
  const key = wsMsgKey(m, i);
  const seqNum = (typeof m.seq === 'number') ? (m.seq + 1) : (i + 1);
  const arrow = m.dir === 'up' ? '\u2191' : '\u2193';
  const t = new Date(m.ts || Date.now());
  const hh = String(t.getHours()).padStart(2,'0') + ':' + String(t.getMinutes()).padStart(2,'0') + ':' + String(t.getSeconds()).padStart(2,'0');

  if(label){
    if(m.kind === 'close'){
      const cl = wsParseClose(m);
      const codeCls = cl.code === 1000 ? ' ok' : (cl.code >= 1002 && cl.code !== 1001 ? ' err' : '');
      const codeHtml = cl.code
        ? `<span class="ws-close-code${codeCls}" data-tip="${esc(QI18N.t('di.ws_rfc_code', { code: cl.code }))}${cl.desc ? ' · ' + esc(cl.desc) : ''}">${cl.code}${cl.desc ? ' · ' + esc(cl.desc) : ''}</span>`
        : '';
      const reasonHtml = cl.reason ? `<span class="ws-sys-reason">${esc(cl.reason)}</span>` : '';
      return `<div class="ws-chat-sys ws-item ${m.dir} close" data-wsidx="${i}" data-seq="${key}">
        <span class="ws-sys-pill close">${arrow} ${esc(QI18N.t('di.ws_sys_close'))}${codeHtml}${reasonHtml}<span>#${seqNum} · ${hh}</span></span>
      </div>`;
    }
    const pTxt = m.size ? (m.text ? esc(m.text) : esc(wsBytesToHexInline(wsMsgBytes(m), 24))) : '';
    return `<div class="ws-chat-sys ws-item ${m.dir} ${m.kind}" data-wsidx="${i}" data-seq="${key}">
      <span class="ws-sys-pill">${arrow} ${esc(QI18N.t('di.ws_sys_hb'))}${label}${pTxt ? `<span class="ws-sys-reason">${pTxt}</span>` : ''}<span>#${seqNum} · ${fmtSize(m.size || 0)} · ${hh}</span></span>
    </div>`;
  }

  const held = (wsPanel.holds || []).find(h => h.seq === m.seq && m.seq !== undefined);
  const isPretty = !!(wsPanel.prettyJson && wsPanel.prettyJson.has(key));
  const isJson = wsIsJsonText(m);
  const sender = m.dir === 'up' ? QI18N.t('di.ws_sender_up') : QI18N.t('di.ws_sender_down');

  const badges = [
    m.injected ? '<span class="ws-badge ws-badge-inj" data-tip="' + esc(QI18N.t('di.ws_badge_inj_tip')) + '">' + esc(QI18N.t('di.ws_badge_inj')) + '</span>' : '',
    m.zipped ? '<span class="ws-badge ws-badge-zip" data-tip="' + esc(QI18N.t('di.ws_badge_zip_tip')) + '">' + esc(QI18N.t('di.ws_badge_zip')) + '</span>' : '',
    m.opaque ? '<span class="ws-badge ws-badge-opq" data-tip="' + esc(QI18N.t('di.ws_badge_opq_tip')) + '">' + esc(QI18N.t('di.ws_badge_opq')) + '</span>' : '',
    m.streamed ? '<span class="ws-badge ws-badge-opq" data-tip="' + esc(QI18N.t('di.ws_badge_stream_tip')) + '">' + esc(QI18N.t('di.ws_badge_stream')) + '</span>' : '',
    m.capped ? '<span class="ws-badge ws-badge-opq" data-tip="' + esc(QI18N.t('di.ws_badge_cap_tip')) + '">' + esc(QI18N.t('di.ws_badge_cap')) + '</span>' : '',
    m.dropped ? '<span class="ws-badge ws-badge-drop" data-tip="' + esc(QI18N.t('di.ws_badge_drop_tip')) + '">' + esc(QI18N.t('di.ws_badge_drop')) + '</span>' : '',
  ].filter(Boolean).join('');

  const acts = [];
  if(held){
    acts.push(`<button type="button" class="btn sm" data-wsact="allow" data-hold="${held.id}" data-tip="${esc(QI18N.t('di.ws_act_allow_tip'))}">${esc(QI18N.t('di.ws_act_allow'))}</button>`);
    acts.push(`<button type="button" class="btn sm ws-live" data-wsact="modify" data-hold="${held.id}" data-tip="${esc(QI18N.t('di.ws_act_modify_tip'))}">${esc(QI18N.t('dw.modify_forward'))}</button>`);
    acts.push(`<button type="button" class="btn sm danger" data-wsact="drop" data-hold="${held.id}" data-tip="${esc(QI18N.t('di.ws_act_drop_tip'))}">${esc(QI18N.t('di.ws_act_drop'))}</button>`);
  }
  acts.push(`<button type="button" class="btn sm" data-wscopy="${key}" data-tip="${esc(QI18N.t('di.ws_copy_tip'))}">${esc(QI18N.t('common.copy'))}</button>`);
  if(isJson){
    acts.push(`<button type="button" class="btn sm${isPretty ? ' on' : ''}" data-wsfmt-json="${key}" data-tip="${esc(isPretty ? QI18N.t('di.ws_json_compact') : QI18N.t('di.ws_json_pretty'))}">${esc(QI18N.t('di.ws_json_fmt_btn'))}</button>`);
  }
  if(!held && m.editable && !isBatchTab() && wsPanel.open){
    acts.push(`<button type="button" class="btn sm" data-wsedit="1" data-tip="${esc(QI18N.t('di.ws_act_edit_tip'))}">${esc(QI18N.t('di.ws_act_edit'))}</button>`);
  }
  if(m.trunc && m.fileLen > 0){
    acts.push(`<button type="button" class="btn sm" data-wsfull="${key}" data-tip="${esc(QI18N.t('di.ws_act_full_tip'))}">${esc(QI18N.t('di.ws_act_full'))}</button>`);
  }

  return `<div class="ws-chat-row ws-item ${m.dir} ${m.kind}${m.dropped ? ' dropped' : ''}${held ? ' held' : ''}" data-wsidx="${i}" data-seq="${key}">
    <div class="ws-chat-meta">
      <span class="ws-chat-sender">${sender}</span>
      <span>#${seqNum}</span>
      <span>${fmtSize(m.size || 0)}</span>
      <span>${hh}</span>
      ${badges}
      <span class="ws-chat-acts">${acts.join('')}</span>
    </div>
    <div class="ws-bubble" data-sel-scope="ws-msg-${key}">
      ${wsChatBubbleInnerHTML(m, i)}
    </div>
  </div>`;
}
