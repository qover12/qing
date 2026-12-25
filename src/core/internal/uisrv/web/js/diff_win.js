// ============================================================
// 会话对比独立窗口 (/diff)
//
// 支持：
// · 5 维度页签（总览 / 请求头 / 请求体 / 响应头 / 响应体）+ 差异计数角标 + .qseg 滑动指示器
// · 并排（双栏固定行号槽 + 左右联动横滚）/ 行内（固定列宽）双视图 + 语法着色 + 字符级高亮
// · 动态噪音忽略（支持勾选与自定义字段）+ JSON 格式化与键排序 + 窗内查找 (Ctrl+F)
// · 窗内直切左/右会话（同接口置顶 + 归并路径参数 + 空态/左右同会话防呆提醒）
// · 右侧差异概览条（Minimap）+ 1/N 差异跳转脉冲 + 跨源回源 + 大报文/二进制两级降级
// ============================================================
(function(){
  'use strict';

  const DIFF_INTENT_KEY = 'qing.tool.intent.diff';
  const DIFF_RELAX_KEY = 'qing.diff.relaxPath';
  const DIFF_NOISE_KEY = 'qing.diff.noiseKeys';
  const CHAR_DIFF_BYTE_LIMIT = 256 * 1024;
  const FULL_DIFF_BYTE_LIMIT = 2 * 1024 * 1024;
  const HEX_PREVIEW_BYTES = 4096;
  const MAX_CHAR_DIFF_LINE = 1600;
  const HUNK_CONTEXT = 3;
  const BINARY_CT_RE = /^(image\/|audio\/|video\/|font\/|application\/(octet-stream|x-protobuf|protobuf|grpc|zip|gzip|x-7z-compressed|x-rar-compressed|x-tar|pdf|wasm|vnd\.ms-|x-msdownload|x-font-))/i;

  const DEFAULT_NOISE_KEYS = ['date', 'etag', 'expires', 'x-request-id', 'x-trace-id', 'requestId', 'timestamp', 'traceId'];

  const TABS = [
    { id: 'overview',    get label(){ return QI18N.t('diff.tab_overview'); } },
    { id: 'reqHeaders',  get label(){ return QI18N.t('diff.tab_req_headers'); } },
    { id: 'reqBody',     get label(){ return QI18N.t('diff.tab_req_body'); } },
    { id: 'respHeaders', get label(){ return QI18N.t('diff.tab_resp_headers'); } },
    { id: 'respBody',    get label(){ return QI18N.t('diff.tab_resp_body'); } },
  ];

  function loadStoredNoise(){
    try{
      const raw = localStorage.getItem(DIFF_NOISE_KEY);
      if(raw){
        const parsed = JSON.parse(raw);
        if(parsed && Array.isArray(parsed.active) && Array.isArray(parsed.pool)){
          return { active: new Set(parsed.active), pool: parsed.pool };
        }
      }
    }catch(e){}
    return { active: new Set(DEFAULT_NOISE_KEYS), pool: DEFAULT_NOISE_KEYS.slice() };
  }

  function saveStoredNoise(){
    try{
      localStorage.setItem(DIFF_NOISE_KEY, JSON.stringify({
        active: Array.from(D.noiseKeys),
        pool: D.noisePool,
      }));
    }catch(e){}
  }

  function readRelaxPref(){
    try{ return localStorage.getItem(DIFF_RELAX_KEY) === '1'; }catch(e){ return false; }
  }

  function writeRelaxPref(v){
    try{ localStorage.setItem(DIFF_RELAX_KEY, v ? '1' : '0'); }catch(e){}
  }

  const initNoise = loadStoredNoise();

  const D = {
    mounted: false,
    shellBuilt: false,
    loading: false,
    loadSeq: 0,
    leftRef: null,
    rightRef: null,
    leftFlow: null,
    rightFlow: null,
    leftMissing: false,
    rightMissing: false,
    swapped: false,
    tab: 'respBody',
    viewMode: 'split',
    onlyChanges: true,
    formatJson: true,
    ignoreNoise: false,
    noiseKeys: initNoise.active,
    noisePool: initNoise.pool,
    wrap: false,
    expandedFolds: new Set(),
    hunkIdx: -1,
    findOpen: false,
    findQuery: '',
    findCs: false,
    findRe: false,
    findErr: false,
    findHits: [],
    findIdx: -1,
    cache: new Map(),
    bodyCache: new Map(),
    switchSide: '',
    switchItems: [],
    switchLoading: false,
    mmDrag: false,
    wrapSyncRaf: 0,
  };

  function escHtml(s){
    if(typeof qEsc === 'function') return qEsc(s);
    return String(s == null ? '' : s);
  }

  function fmtBytes(n){
    if(typeof fmtSize === 'function') return fmtSize(Number(n) || 0);
    const v = Number(n) || 0;
    if(v < 1024) return v + ' B';
    if(v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
    return (v / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function normPath(path, relax){
    if(typeof window.diffNormalizePath === 'function') return window.diffNormalizePath(path, relax);
    const p = String(path || '/') || '/';
    if(!relax) return p;
    return p.split('/').map(seg => {
      if(!seg) return seg;
      if(/^\d+$/.test(seg)) return ':id';
      if(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)) return ':uuid';
      if(/^[0-9a-f]{24,}$/i.test(seg)) return ':hash';
      return seg;
    }).join('/');
  }

  function endpointKeyOf(flow, relax){
    if(!flow) return '';
    const m = String(flow.method || '').toUpperCase();
    const raw = String(flow.url || '');
    let host = String(flow.host || '').toLowerCase();
    let path = String(flow.path || '');
    if(raw){
      try{
        const u = new URL(raw);
        host = u.host.toLowerCase();
        path = u.pathname || '/';
      }catch(e){
        const qi = path.indexOf('?');
        if(qi >= 0) path = path.slice(0, qi);
      }
    } else {
      const qi = path.indexOf('?');
      if(qi >= 0) path = path.slice(0, qi);
    }
    if(!host && !path) return '';
    return m + '|' + host + '|' + normPath(path || '/', !!relax);
  }

  function sameRef(a, b){
    return !!(a && b && String(a.id || '') === String(b.id || '') && String(a.batch || '') === String(b.batch || ''));
  }

  function getHeaderVal(hs, name){
    const target = String(name || '').toLowerCase();
    if(!hs) return '';
    if(Array.isArray(hs)){
      for(let i = 0; i < hs.length; i++){
        const p = hs[i];
        if(Array.isArray(p) && String(p[0] || '').toLowerCase() === target){
          return String(p[1] == null ? '' : p[1]);
        }
      }
      return '';
    }
    if(typeof hs === 'object'){
      const keys = Object.keys(hs);
      for(let i = 0; i < keys.length; i++){
        if(keys[i].toLowerCase() === target){
          const v = hs[keys[i]];
          return Array.isArray(v) ? v.join(', ') : String(v == null ? '' : v);
        }
      }
    }
    return '';
  }

  function normalizeHeaders(hs){
    const pairs = [];
    if(Array.isArray(hs)){
      for(let i = 0; i < hs.length; i++){
        const p = hs[i];
        if(Array.isArray(p) && p.length >= 1){
          pairs.push([String(p[0] || ''), String(p[1] == null ? '' : p[1])]);
        }
      }
    } else if(hs && typeof hs === 'object'){
      Object.keys(hs).forEach(k => {
        const v = hs[k];
        if(Array.isArray(v)) v.forEach(item => pairs.push([k, String(item == null ? '' : item)]));
        else pairs.push([k, String(v == null ? '' : v)]);
      });
    }
    pairs.sort((a, b) => {
      const ka = a[0].toLowerCase(), kb = b[0].toLowerCase();
      if(ka !== kb) return ka < kb ? -1 : 1;
      return a[1] < b[1] ? -1 : (a[1] > b[1] ? 1 : 0);
    });
    return pairs.map(p => p[0] + ': ' + p[1]).join('\n');
  }

  function base64ToBytes(b64){
    try{
      const bin = atob(String(b64 || ''));
      const out = new Uint8Array(bin.length);
      for(let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }catch(e){
      return null;
    }
  }

  function utf8Bytes(str){
    try{
      return new TextEncoder().encode(String(str || ''));
    }catch(e){
      const s = String(str || '');
      const arr = new Uint8Array(s.length);
      for(let i = 0; i < s.length; i++) arr[i] = s.charCodeAt(i) & 0xff;
      return arr;
    }
  }

  function isLikelyBinaryBytes(bytes, ct){
    if(ct && BINARY_CT_RE.test(ct)) return true;
    if(!bytes || !bytes.length) return false;
    const sample = Math.min(bytes.length, 4096);
    let ctrl = 0;
    for(let i = 0; i < sample; i++){
      const b = bytes[i];
      if(b === 0) return true;
      if(b < 9 || (b > 13 && b < 32)) ctrl++;
    }
    return (ctrl / sample) > 0.12;
  }

  function sha256FallbackHex(bytes){
    const K = [
      0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
      0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
      0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
      0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
      0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
      0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
      0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
      0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2,
    ];
    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    const len = bytes.length;
    const bitLenHi = Math.floor((len * 8) / 0x100000000);
    const bitLenLo = (len * 8) >>> 0;
    const padLen = ((len + 9 + 63) >> 6) << 6;
    const buf = new Uint8Array(padLen);
    buf.set(bytes);
    buf[len] = 0x80;
    const dv = new DataView(buf.buffer);
    dv.setUint32(padLen - 8, bitLenHi, false);
    dv.setUint32(padLen - 4, bitLenLo, false);
    const w = new Int32Array(64);
    for(let off = 0; off < padLen; off += 64){
      for(let i = 0; i < 16; i++) w[i] = dv.getInt32(off + i * 4, false);
      for(let i = 16; i < 64; i++){
        const w15 = w[i - 15], w2 = w[i - 2];
        const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
        const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for(let i = 0; i < 64; i++){
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K[i] + w[i]) | 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0;
        d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
      h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
    }
    return [h0, h1, h2, h3, h4, h5, h6, h7].map(v => (v >>> 0).toString(16).padStart(8, '0')).join('');
  }

  async function sha256Hex(bytes){
    if(!bytes) return '';
    if(window.crypto && crypto.subtle && typeof crypto.subtle.digest === 'function'){
      try{
        const dig = await crypto.subtle.digest('SHA-256', bytes);
        const arr = new Uint8Array(dig);
        let hex = '';
        for(let i = 0; i < arr.length; i++) hex += arr[i].toString(16).padStart(2, '0');
        return hex;
      }catch(e){}
    }
    return sha256FallbackHex(bytes);
  }

  function bytesToHexDump(bytes, limit){
    if(!bytes || !bytes.length) return '';
    const n = Math.min(bytes.length, limit || HEX_PREVIEW_BYTES);
    const lines = [];
    for(let off = 0; off < n; off += 16){
      const hexParts = [];
      let ascii = '';
      for(let j = 0; j < 16; j++){
        if(off + j < n){
          const b = bytes[off + j];
          hexParts.push(b.toString(16).padStart(2, '0'));
          ascii += (b >= 32 && b <= 126) ? String.fromCharCode(b) : '.';
        } else {
          hexParts.push('  ');
          ascii += ' ';
        }
      }
      const hexCol = hexParts.slice(0, 8).join(' ') + '  ' + hexParts.slice(8).join(' ');
      lines.push(off.toString(16).padStart(6, '0') + '  ' + hexCol + '  |' + ascii + '|');
    }
    return lines.join('\n');
  }

  function sortJsonDeep(v){
    if(Array.isArray(v)) return v.map(sortJsonDeep);
    if(v && typeof v === 'object'){
      const out = {};
      Object.keys(v).sort().forEach(k => { out[k] = sortJsonDeep(v[k]); });
      return out;
    }
    return v;
  }

  function maybeFormatJson(text){
    const raw = String(text || '');
    if(!D.formatJson) return raw;
    const t = raw.trim();
    if(!t) return raw;
    if((t[0] === '{' && t[t.length - 1] === '}') || (t[0] === '[' && t[t.length - 1] === ']')){
      try{ return JSON.stringify(sortJsonDeep(JSON.parse(t)), null, 2); }catch(e){}
    }
    return raw;
  }

  function flowApiUrl(id, batch){
    if(typeof flowApiBase === 'function') return flowApiBase(id, batch);
    if(batch && typeof isFileTabId === 'function' && isFileTabId(batch)){
      return CORE + '/api/import/tab/' + encodeURIComponent(batch) + '/flow/' + encodeURIComponent(id);
    }
    if(batch && (typeof isFavTabId !== 'function' || !isFavTabId(batch))){
      return CORE + '/api/history/batch/' + encodeURIComponent(batch) + '/flow/' + encodeURIComponent(id);
    }
    return CORE + '/api/flow/' + encodeURIComponent(id);
  }

  async function fetchSideBodyInfo(flow, ref, side){
    const isReq = side === 'req';
    const ct = isReq
      ? (flow.reqContentType || getHeaderVal(flow.reqHeaders, 'content-type') || '')
      : (flow.respContentType || getHeaderVal(flow.respHeaders, 'content-type') || '');
    const rawText = isReq ? (flow.reqBody || '') : (flow.respBody || '');
    const rawB64 = isReq ? (flow.reqBodyBase64 || flow.reqBodyRawB64 || '') : (flow.respBodyBase64 || '');
    const fileSize = Number(isReq ? (flow.reqBodyFileSize || 0) : (flow.respBodyFileSize || 0)) || 0;
    const hasFile = fileSize > 0 || !!(isReq ? flow.reqBodyFile : flow.respBodyFile);
    const metaSize = Number(isReq ? (flow.reqBodySize || flow.reqSize || 0) : (flow.respBodySize || flow.respSize || 0)) || 0;

    let bytes = null;
    let text = rawText;
    let binary = !!(ct && BINARY_CT_RE.test(ct));

    if(rawB64){
      bytes = base64ToBytes(rawB64);
      if(bytes && !text && !binary){
        binary = isLikelyBinaryBytes(bytes, ct);
        if(!binary){
          try{ text = new TextDecoder('utf-8').decode(bytes); }catch(e){ binary = true; }
        }
      }
    }

    if(!text && !bytes && hasFile && ref && ref.id){
      const fetchAllowed = fileSize === 0 || fileSize <= 16 * 1024 * 1024;
      if(fetchAllowed){
        const base = flowApiUrl(ref.id, ref.batch || '');
        const url = base + '/body/decoded' + (isReq ? '?side=req' : '');
        try{
          const r = await fetch(url, { cache: 'no-store' });
          if(r.ok){
            const ab = await r.arrayBuffer();
            bytes = new Uint8Array(ab);
            binary = isLikelyBinaryBytes(bytes, ct);
            if(!binary && bytes.length <= FULL_DIFF_BYTE_LIMIT){
              text = new TextDecoder('utf-8').decode(bytes);
            }
          }
        }catch(e){}
      }
    }

    if(!bytes && text) bytes = utf8Bytes(text);
    const byteLen = bytes ? bytes.length : (fileSize || metaSize || 0);
    if(!binary && bytes && byteLen > 0) binary = isLikelyBinaryBytes(bytes, ct);

    let sha256 = '';
    let hexPreview = '';
    if(bytes && bytes.length > 0 && (binary || bytes.length > FULL_DIFF_BYTE_LIMIT)){
      sha256 = await sha256Hex(bytes);
    }
    if(binary && bytes && bytes.length > 0){
      hexPreview = bytesToHexDump(bytes, HEX_PREVIEW_BYTES);
    }

    return {
      ct: ct,
      text: binary ? '' : text,
      binary: binary,
      byteLen: byteLen,
      sha256: sha256,
      hexPreview: hexPreview,
      hexBytes: bytes ? Math.min(bytes.length, HEX_PREVIEW_BYTES) : 0,
      hasRawBytes: !!(bytes && bytes.length > 0),
      summaryOnly: !!flow._summaryOnly,
    };
  }

  async function loadSingleFlow(ref){
    if(!ref || !ref.id) return { flow: null, missing: true };
    const base = flowApiUrl(ref.id, ref.batch || '');
    let got = null;
    try{
      const r = await fetch(base, { cache: 'no-store' });
      if(r.ok){
        const j = await r.json();
        const f = (j && (j.flow || j)) || null;
        if(f && f.id) got = f;
      }
    }catch(e){}
    if(!got){
      const snap = Object.assign({}, ref.snapshot || ref, { _summaryOnly: true });
      return { flow: snap, missing: true };
    }
    return { flow: got, missing: false };
  }

  // ---------------- 动态噪音归一化与 Myers 行级 Diff ----------------
  function buildLowerNoiseSet(){
    const s = new Set();
    if(!D.ignoreNoise) return s;
    D.noiseKeys.forEach(k => {
      const low = String(k || '').trim().toLowerCase();
      if(low) s.add(low);
    });
    return s;
  }

  function canonicalLineKey(line, tabId, noiseSet){
    if(!noiseSet || !noiseSet.size) return line;
    if(tabId === 'reqHeaders' || tabId === 'respHeaders'){
      const idx = line.indexOf(':');
      if(idx > 0){
        const k = line.slice(0, idx).trim().toLowerCase();
        if(noiseSet.has(k)) return '__NOISE_HDR__:' + k;
      }
      return line;
    }
    if(tabId === 'reqBody' || tabId === 'respBody'){
      const m = line.match(/^\s*"([^"]+)"\s*:/);
      if(m && noiseSet.has(m[1].toLowerCase())) return '__NOISE_JSON__:' + m[1].toLowerCase();
    }
    return line;
  }

  function splitLines(text){
    if(!text) return [];
    return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  }

  function myersLines(a, b){
    const N = a.length, M = b.length;
    if(N === 0) return b.map((_, j) => ({ kind: 'add', bi: j }));
    if(M === 0) return a.map((_, i) => ({ kind: 'del', ai: i }));

    const maxD = Math.min(N + M, 1800);
    const offset = maxD;
    const v = new Int32Array(2 * maxD + 1);
    const trace = [];
    let foundD = -1;

    for(let d = 0; d <= maxD; d++){
      trace.push(v.slice());
      for(let k = -d; k <= d; k += 2){
        let x;
        if(k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])){
          x = v[offset + k + 1];
        } else {
          x = v[offset + k - 1] + 1;
        }
        let y = x - k;
        while(x < N && y < M && a[x] === b[y]){ x++; y++; }
        v[offset + k] = x;
        if(x >= N && y >= M){ foundD = d; break; }
      }
      if(foundD >= 0) break;
    }

    if(foundD < 0){
      const fallback = [];
      for(let i = 0; i < N; i++) fallback.push({ kind: 'del', ai: i });
      for(let j = 0; j < M; j++) fallback.push({ kind: 'add', bi: j });
      return fallback;
    }

    const rev = [];
    let x = N, y = M;
    for(let d = foundD; d > 0; d--){
      const prevV = trace[d];
      const k = x - y;
      const prevK = (k === -d || (k !== d && prevV[offset + k - 1] < prevV[offset + k + 1])) ? (k + 1) : (k - 1);
      const prevX = prevV[offset + prevK];
      const prevY = prevX - prevK;
      while(x > prevX && y > prevY){
        rev.push({ kind: 'eq', ai: x - 1, bi: y - 1 });
        x--; y--;
      }
      if(x === prevX){ rev.push({ kind: 'add', bi: y - 1 }); y--; }
      else { rev.push({ kind: 'del', ai: x - 1 }); x--; }
    }
    while(x > 0 && y > 0){
      rev.push({ kind: 'eq', ai: x - 1, bi: y - 1 });
      x--; y--;
    }
    rev.reverse();
    return rev;
  }

  function computeLineDiff(leftText, rightText, tabId){
    const a = splitLines(leftText);
    const b = splitLines(rightText);
    const n = a.length, m = b.length;
    if(n === 0 && m === 0) return { ops: [], noiseIgnored: 0 };
    if(n === 0) return { ops: b.map((s, i) => ({ kind: 'add', lnL: 0, lnR: i + 1, textL: '', textR: s, noise: false })), noiseIgnored: 0 };
    if(m === 0) return { ops: a.map((s, i) => ({ kind: 'del', lnL: i + 1, lnR: 0, textL: s, textR: '', noise: false })), noiseIgnored: 0 };

    const noiseSet = buildLowerNoiseSet();
    const ak = noiseSet.size ? a.map(s => canonicalLineKey(s, tabId, noiseSet)) : a;
    const bk = noiseSet.size ? b.map(s => canonicalLineKey(s, tabId, noiseSet)) : b;

    let pre = 0;
    while(pre < n && pre < m && ak[pre] === bk[pre]) pre++;
    let suf = 0;
    while(suf < (n - pre) && suf < (m - pre) && ak[n - 1 - suf] === bk[m - 1 - suf]) suf++;

    const midOps = myersLines(ak.slice(pre, n - suf), bk.slice(pre, m - suf));
    const ops = [];
    let noiseIgnored = 0;
    const pushEq = (li, ri) => {
      const noise = a[li] !== b[ri];
      if(noise) noiseIgnored++;
      ops.push({ kind: 'eq', lnL: li + 1, lnR: ri + 1, textL: a[li], textR: b[ri], noise: noise });
    };
    for(let i = 0; i < pre; i++) pushEq(i, i);
    for(let k = 0; k < midOps.length; k++){
      const op = midOps[k];
      if(op.kind === 'eq') pushEq(pre + op.ai, pre + op.bi);
      else if(op.kind === 'del') ops.push({ kind: 'del', lnL: pre + op.ai + 1, lnR: 0, textL: a[pre + op.ai], textR: '', noise: false });
      else ops.push({ kind: 'add', lnL: 0, lnR: pre + op.bi + 1, textL: '', textR: b[pre + op.bi], noise: false });
    }
    for(let i = 0; i < suf; i++) pushEq(n - suf + i, m - suf + i);
    return { ops: ops, noiseIgnored: noiseIgnored };
  }

  // ---------------- 语法着色 + 字符级高亮 ----------------
  function syntaxHighlightLine(str, tabId){
    const raw = String(str || '');
    if(!raw) return '';
    if(tabId === 'reqHeaders' || tabId === 'respHeaders' || tabId === 'overview'){
      const idx = raw.indexOf(':');
      if(idx > 0){
        return '<span class="dw-sy-k">' + escHtml(raw.slice(0, idx)) + '</span><span class="dw-sy-p">:</span>' + escHtml(raw.slice(idx + 1));
      }
      return escHtml(raw);
    }
    if(tabId === 'reqBody' || tabId === 'respBody'){
      return escHtml(raw).replace(/(&quot;(?:\\.|[^&])*?&quot;)(\s*:)?|\b(true|false|null)\b|\b(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g, (m, q, colon, bool, num) => {
        if(q) return colon ? ('<span class="dw-sy-k">' + q + '</span><span class="dw-sy-p">' + colon + '</span>') : ('<span class="dw-sy-s">' + q + '</span>');
        if(bool) return '<span class="dw-sy-b">' + bool + '</span>';
        if(num) return '<span class="dw-sy-n">' + num + '</span>';
        return m;
      });
    }
    return escHtml(raw);
  }

  function splitTokens(s){
    const str = String(s || '');
    if(str.length <= 160) return Array.from(str);
    return str.match(/[A-Za-z0-9_]+|\s+|./g) || [];
  }

  function renderInlineDiffPair(leftStr, rightStr, enableChar, tabId){
    if(!enableChar || leftStr === rightStr || leftStr.length > MAX_CHAR_DIFF_LINE || rightStr.length > MAX_CHAR_DIFF_LINE){
      return { leftHtml: syntaxHighlightLine(leftStr, tabId), rightHtml: syntaxHighlightLine(rightStr, tabId) };
    }
    const ta = splitTokens(leftStr);
    const tb = splitTokens(rightStr);
    if(ta.length + tb.length > 600){
      return { leftHtml: syntaxHighlightLine(leftStr, tabId), rightHtml: syntaxHighlightLine(rightStr, tabId) };
    }
    const ops = myersLines(ta, tb);
    let lHtml = '', rHtml = '';
    let lBuf = '', rBuf = '', eqBuf = '';
    const flushEq = () => {
      if(!eqBuf) return;
      const e = syntaxHighlightLine(eqBuf, tabId);
      lHtml += e; rHtml += e; eqBuf = '';
    };
    const flushL = () => { if(lBuf){ lHtml += '<mark class="dw-ch-del">' + escHtml(lBuf) + '</mark>'; lBuf = ''; } };
    const flushR = () => { if(rBuf){ rHtml += '<mark class="dw-ch-add">' + escHtml(rBuf) + '</mark>'; rBuf = ''; } };
    for(let i = 0; i < ops.length; i++){
      const op = ops[i];
      if(op.kind === 'eq'){
        flushL(); flushR();
        eqBuf += ta[op.ai];
      } else if(op.kind === 'del'){
        flushEq();
        lBuf += ta[op.ai];
      } else {
        flushEq();
        rBuf += tb[op.bi];
      }
    }
    flushEq(); flushL(); flushR();
    return { leftHtml: lHtml, rightHtml: rHtml };
  }

  function buildPairedRows(ops, enableChar, tabId){
    const rows = [];
    let i = 0;
    let hunkId = 0;
    let addCount = 0, delCount = 0;
    while(i < ops.length){
      if(ops[i].kind === 'eq'){
        rows.push({
          type: 'eq',
          hunk: -1,
          lnL: ops[i].lnL,
          lnR: ops[i].lnR,
          noise: !!ops[i].noise,
          htmlL: syntaxHighlightLine(ops[i].textL, tabId),
          htmlR: syntaxHighlightLine(ops[i].textR, tabId),
        });
        i++;
        continue;
      }
      const dels = [], adds = [];
      while(i < ops.length && ops[i].kind !== 'eq'){
        if(ops[i].kind === 'del'){ dels.push(ops[i]); delCount++; }
        else { adds.push(ops[i]); addCount++; }
        i++;
      }
      const curHunk = hunkId++;
      const pairs = Math.max(dels.length, adds.length);
      for(let p = 0; p < pairs; p++){
        const dl = dels[p] || null;
        const ad = adds[p] || null;
        if(dl && ad){
          const hl = renderInlineDiffPair(dl.textL, ad.textR, enableChar, tabId);
          rows.push({
            type: 'mod', hunk: curHunk, hunkStart: p === 0,
            lnL: dl.lnL, lnR: ad.lnR, htmlL: hl.leftHtml, htmlR: hl.rightHtml,
          });
        } else if(dl){
          rows.push({
            type: 'del', hunk: curHunk, hunkStart: p === 0,
            lnL: dl.lnL, lnR: 0, htmlL: syntaxHighlightLine(dl.textL, tabId), htmlR: '',
          });
        } else if(ad){
          rows.push({
            type: 'add', hunk: curHunk, hunkStart: p === 0,
            lnL: 0, lnR: ad.lnR, htmlL: '', htmlR: syntaxHighlightLine(ad.textR, tabId),
          });
        }
      }
    }
    return { rows: rows, hunks: hunkId, addCount: addCount, delCount: delCount };
  }

  function buildVisibleItems(rows){
    if(!D.onlyChanges) return rows.map((r, idx) => ({ kind: 'row', row: r, idx: idx }));
    const keep = new Uint8Array(rows.length);
    for(let i = 0; i < rows.length; i++){
      if(rows[i].type !== 'eq'){
        const from = Math.max(0, i - HUNK_CONTEXT);
        const to = Math.min(rows.length - 1, i + HUNK_CONTEXT);
        for(let j = from; j <= to; j++) keep[j] = 1;
      }
    }
    const items = [];
    let i = 0;
    while(i < rows.length){
      if(keep[i]){ items.push({ kind: 'row', row: rows[i], idx: i }); i++; continue; }
      const start = i;
      while(i < rows.length && !keep[i]) i++;
      const count = i - start;
      const foldKey = D.tab + ':' + start + '-' + i;
      if(count <= 2 || D.expandedFolds.has(foldKey)){
        for(let j = start; j < i; j++) items.push({ kind: 'row', row: rows[j], idx: j, expandedKey: foldKey });
      } else {
        items.push({ kind: 'fold', key: foldKey, count: count });
      }
    }
    return items;
  }

  function applyFindHighlight(html){
    const q = D.findOpen ? String(D.findQuery || '') : '';
    if(!q){ D.findErr = false; return html; }
    const built = QFINDBAR.buildRx(q, !!D.findCs, !!D.findRe);
    D.findErr = built.err;
    if(built.err || !built.rx) return html;
    const rx = built.rx;
    return html.replace(/(<[^>]+>)|([^<]+)/g, (m, tag, txt) => {
      if(tag) return tag;
      rx.lastIndex = 0;
      let out = '', last = 0, hit, n = 0;
      while((hit = rx.exec(txt)) && n < 500){
        if(!hit[0].length){ rx.lastIndex++; continue; }
        if(hit.index > last) out += txt.slice(last, hit.index);
        out += '<mark class="dw-find-hit">' + hit[0] + '</mark>';
        last = hit.index + hit[0].length;
        n++;
      }
      if(last < txt.length) out += txt.slice(last);
      return out;
    });
  }

  // ---------------- 维度数据构造 ----------------
  function sourceBadgeText(ref){
    if(!ref) return '';
    const kind = ref.sourceKind || (!ref.batch ? 'live' : (typeof isFavTabId === 'function' && isFavTabId(ref.batch) ? 'fav' : (typeof isFileTabId === 'function' && isFileTabId(ref.batch) ? 'file' : 'history')));
    const base = kind === 'live' ? QI18N.t('diff.src_live')
      : kind === 'fav' ? QI18N.t('diff.src_fav')
      : kind === 'file' ? QI18N.t('diff.src_file')
      : QI18N.t('diff.src_history');
    return ref.sourceLabel ? (base + ' · ' + ref.sourceLabel) : base;
  }

  function buildOverviewText(flow, ref){
    if(!flow) return '';
    const rawUrl = flow.url || ((flow.scheme || 'https') + '://' + (flow.host || '') + (flow.path || ''));
    let host = flow.host || '', path = flow.path || '', query = '';
    try{
      const u = new URL(rawUrl);
      if(!host) host = u.host;
      path = u.pathname || '/';
      query = u.search ? u.search.slice(1) : '';
    }catch(e){
      const qi = rawUrl.indexOf('?');
      if(qi >= 0) query = rawUrl.slice(qi + 1);
    }
    const status = flow.statusCode ? (flow.statusCode + (flow.statusText ? (' ' + flow.statusText) : '')) : '—';
    const dur = flow.durationMs != null ? (flow.durationMs + ' ms') : '—';
    return [
      QI18N.t('diff.ov_method') + ': ' + (flow.method || '—'),
      QI18N.t('diff.ov_url') + ': ' + (rawUrl || '—'),
      QI18N.t('diff.ov_host') + ': ' + (host || '—'),
      QI18N.t('diff.ov_path') + ': ' + (path || '—'),
      QI18N.t('diff.ov_query') + ': ' + (query || '—'),
      QI18N.t('diff.ov_status') + ': ' + status,
      QI18N.t('diff.ov_protocol') + ': ' + (flow.protocol || '—'),
      QI18N.t('diff.ov_duration') + ': ' + dur,
      QI18N.t('diff.ov_req_size') + ': ' + fmtBytes(flow.reqSize || flow.reqBodySize || 0),
      QI18N.t('diff.ov_resp_size') + ': ' + fmtBytes(flow.respSize || flow.respBodySize || 0),
      QI18N.t('diff.ov_client_ip') + ': ' + (flow.clientIP || '—'),
      QI18N.t('diff.ov_server_ip') + ': ' + (flow.serverIP || '—'),
      QI18N.t('diff.ov_req_ct') + ': ' + (flow.reqContentType || getHeaderVal(flow.reqHeaders, 'content-type') || '—'),
      QI18N.t('diff.ov_resp_ct') + ': ' + (flow.respContentType || getHeaderVal(flow.respHeaders, 'content-type') || '—'),
      QI18N.t('diff.ov_source') + ': ' + (sourceBadgeText(ref) || '—'),
    ].join('\n');
  }

  function effectiveSides(){
    const lRef = D.swapped ? D.rightRef : D.leftRef;
    const rRef = D.swapped ? D.leftRef : D.rightRef;
    const lFlow = D.swapped ? D.rightFlow : D.leftFlow;
    const rFlow = D.swapped ? D.leftFlow : D.rightFlow;
    return { lRef, rRef, lFlow, rFlow };
  }

  function computeTabModel(tabId){
    const noiseSig = D.ignoreNoise ? Array.from(D.noiseKeys).sort().join(',') : 'off';
    const cacheKey = [tabId, D.swapped ? '1' : '0', D.formatJson ? '1' : '0', noiseSig, D.loadSeq].join('|');
    if(D.cache.has(cacheKey)) return D.cache.get(cacheKey);
    const { lRef, rRef, lFlow, rFlow } = effectiveSides();
    if(!lFlow || !rFlow){
      const empty = { mode: 'empty', diffCount: 0, hunks: 0, addCount: 0, delCount: 0, noiseIgnored: 0, rows: [] };
      D.cache.set(cacheKey, empty);
      return empty;
    }

    let model;
    if(tabId === 'overview'){
      const lt = buildOverviewText(lFlow, lRef);
      const rt = buildOverviewText(rFlow, rRef);
      const res = computeLineDiff(lt, rt, tabId);
      const paired = buildPairedRows(res.ops, true, tabId);
      model = { mode: 'text', banner: '', rows: paired.rows, hunks: paired.hunks, addCount: paired.addCount, delCount: paired.delCount, diffCount: paired.addCount + paired.delCount, noiseIgnored: 0 };
    } else if(tabId === 'reqHeaders' || tabId === 'respHeaders'){
      const isReq = tabId === 'reqHeaders';
      const lt = normalizeHeaders(isReq ? lFlow.reqHeaders : lFlow.respHeaders);
      const rt = normalizeHeaders(isReq ? rFlow.reqHeaders : rFlow.respHeaders);
      const res = computeLineDiff(lt, rt, tabId);
      const paired = buildPairedRows(res.ops, true, tabId);
      model = { mode: 'text', banner: '', rows: paired.rows, hunks: paired.hunks, addCount: paired.addCount, delCount: paired.delCount, diffCount: paired.addCount + paired.delCount, noiseIgnored: res.noiseIgnored };
    } else {
      const side = tabId === 'reqBody' ? 'req' : 'resp';
      const lKey = (D.swapped ? 'R:' : 'L:') + side;
      const rKey = (D.swapped ? 'L:' : 'R:') + side;
      const lb = D.bodyCache.get(lKey) || { ct: '', text: '', binary: false, byteLen: 0, sha256: '', hexPreview: '', hexBytes: 0, hasRawBytes: false };
      const rb = D.bodyCache.get(rKey) || { ct: '', text: '', binary: false, byteLen: 0, sha256: '', hexPreview: '', hexBytes: 0, hasRawBytes: false };

      if(lb.binary || rb.binary){
        const hasHex = !!(lb.hexPreview || rb.hexPreview);
        const res = hasHex ? computeLineDiff(lb.hexPreview, rb.hexPreview, 'hex') : { ops: [], noiseIgnored: 0 };
        const paired = hasHex ? buildPairedRows(res.ops, false, 'hex') : { rows: [], hunks: 0, addCount: 0, delCount: 0 };
        const hashDiff = (lb.sha256 && rb.sha256) ? (lb.sha256 !== rb.sha256) : (lb.byteLen !== rb.byteLen);
        const dc = paired.addCount + paired.delCount + (hashDiff && paired.addCount + paired.delCount === 0 ? 1 : 0);
        model = {
          mode: 'binary',
          banner: hasHex ? QI18N.t('diff.binary_banner') : QI18N.t('diff.binary_only_summary'),
          leftInfo: lb, rightInfo: rb,
          rows: paired.rows, hunks: paired.hunks, addCount: paired.addCount, delCount: paired.delCount,
          diffCount: dc, noiseIgnored: 0,
        };
      } else if(lb.byteLen > FULL_DIFF_BYTE_LIMIT || rb.byteLen > FULL_DIFF_BYTE_LIMIT){
        const hashDiff = (lb.sha256 && rb.sha256) ? (lb.sha256 !== rb.sha256) : (lb.byteLen !== rb.byteLen);
        model = {
          mode: 'too_large', banner: QI18N.t('diff.too_large_banner'),
          leftInfo: lb, rightInfo: rb,
          rows: [], hunks: 0, addCount: 0, delCount: 0, diffCount: hashDiff ? 1 : 0, noiseIgnored: 0,
        };
      } else {
        const lt = maybeFormatJson(lb.text);
        const rt = maybeFormatJson(rb.text);
        const largeLineOnly = lb.byteLen > CHAR_DIFF_BYTE_LIMIT || rb.byteLen > CHAR_DIFF_BYTE_LIMIT || lt.length > CHAR_DIFF_BYTE_LIMIT || rt.length > CHAR_DIFF_BYTE_LIMIT;
        const res = computeLineDiff(lt, rt, tabId);
        const paired = buildPairedRows(res.ops, !largeLineOnly, tabId);
        model = {
          mode: 'text',
          banner: largeLineOnly ? QI18N.t('diff.large_line_only') : '',
          rows: paired.rows, hunks: paired.hunks, addCount: paired.addCount, delCount: paired.delCount,
          diffCount: paired.addCount + paired.delCount, noiseIgnored: res.noiseIgnored,
        };
      }
    }
    D.cache.set(cacheKey, model);
    return model;
  }

  // ---------------- 增量渲染 ----------------
  function methodClass(m){
    const low = String(m || '').toLowerCase();
    return ['get','post','put','delete','patch','options','head'].indexOf(low) >= 0 ? ('m-' + low) : '';
  }

  function statusClass(code){
    const n = Number(code) || 0;
    if(n >= 200 && n < 300) return 'st-ok';
    if(n >= 300 && n < 400) return 'st-redir';
    if(n >= 400 && n < 500) return 'st-warn';
    if(n >= 500) return 'st-err';
    return '';
  }

  function sideCardHTML(side, flow, ref, peerFlow){
    const tagCls = side === 'left' ? 'left' : 'right';
    const tagTxt = side === 'left' ? QI18N.t('diff.left_tag') : QI18N.t('diff.right_tag');
    const switchLbl = QI18N.t('diff.switch_flow');
    const chevIco = (typeof qSvg === 'function') ? qSvg('ui_chevron_down', '') : '';
    if(!flow){
      return ''
        + '<div class="dw-side-card">'
        +   '<div class="dw-side-top"><span class="dw-side-badge ' + tagCls + '">' + escHtml(tagTxt) + '</span></div>'
        +   '<div class="dw-url-row">'
        +     '<span class="dw-url">—</span>'
        +     '<button type="button" class="btn sm dw-switch-btn" data-dw-switch="' + side + '">' + escHtml(switchLbl) + chevIco + '</button>'
        +   '</div>'
        + '</div>';
    }
    const url = flow.url || ((flow.scheme || 'https') + '://' + (flow.host || '') + (flow.path || ''));
    const method = String(flow.method || '').toUpperCase() || '—';
    const st = flow.statusCode ? String(flow.statusCode) : '—';
    const dur = flow.durationMs != null ? (flow.durationMs + 'ms') : '';
    const szNum = Number(flow.respSize || flow.respBodySize || 0) || 0;
    const sz = fmtBytes(szNum);
    const srcTxt = sourceBadgeText(ref);
    const copyIco = (typeof qSvg === 'function') ? qSvg('ic_action_copy', '') : '';
    const copyTip = QI18N.t('diff.copy_url');

    let metaHtml = '';
    if(side === 'right' && peerFlow){
      const stDiff = !!(peerFlow.statusCode && flow.statusCode && peerFlow.statusCode !== flow.statusCode);
      const dMs = (peerFlow.durationMs != null && flow.durationMs != null) ? (Number(flow.durationMs) - Number(peerFlow.durationMs)) : null;
      const pSz = Number(peerFlow.respSize || peerFlow.respBodySize || 0) || 0;
      const dSz = szNum - pSz;
      const stChipCls = flow.statusCode >= 400 ? 'err' : 'better';
      const msChipCls = dMs == null ? '' : (dMs < 0 ? 'better' : (dMs > 30 ? 'worse' : ''));
      metaHtml = ''
        + (stDiff ? '<span class="dw-delta-chip ' + stChipCls + '" data-tip="' + escHtml(QI18N.t('diff.delta_status_tip')) + '">' + escHtml(peerFlow.statusCode + ' → ' + flow.statusCode) + '</span>' : '')
        + (dMs != null ? '<span class="dw-delta-chip ' + msChipCls + '" data-tip="' + escHtml(QI18N.t('diff.delta_dur_tip')) + '">' + escHtml((dMs >= 0 ? '+' : '') + dMs + 'ms') + '</span>' : (dur ? '<span>' + escHtml(dur) + '</span>' : ''))
        + (dSz !== 0 ? '<span class="dw-delta-chip" data-tip="' + escHtml(QI18N.t('diff.delta_size_tip')) + '">' + escHtml((dSz > 0 ? '+' : '-') + fmtBytes(Math.abs(dSz))) + '</span>' : '<span>' + escHtml(sz) + '</span>');
    } else {
      metaHtml = (dur ? '<span>' + escHtml(dur) + '</span>' : '') + '<span>' + escHtml(sz) + '</span>';
    }

    return ''
      + '<div class="dw-side-card">'
      +   '<div class="dw-side-top">'
      +     '<span class="dw-side-badge ' + tagCls + '">' + escHtml(tagTxt) + '</span>'
      +     (srcTxt ? '<span class="dw-src-tag" data-tip="' + escHtml(srcTxt) + '">' + escHtml(srcTxt) + '</span>' : '')
      +     '<span class="dw-method ' + methodClass(method) + '">' + escHtml(method) + '</span>'
      +     '<span class="dw-status ' + statusClass(flow.statusCode) + '">' + escHtml(st) + '</span>'
      +     '<span class="dw-meta-right">' + metaHtml + '</span>'
      +   '</div>'
      +   '<div class="dw-url-row">'
      +     '<span class="dw-url" data-tip="' + escHtml(url) + '">' + escHtml(url) + '</span>'
      +     '<button type="button" class="btn sm dw-switch-btn" data-dw-switch="' + side + '" data-tip="' + escHtml(QI18N.t('diff.switch_flow_tip')) + '">' + escHtml(switchLbl) + chevIco + '</button>'
      +     '<button type="button" class="btn sm dw-copy-btn" data-dw-copy="' + side + '" data-tip="' + escHtml(copyTip) + '" aria-label="' + escHtml(copyTip) + '">' + copyIco + '</button>'
      +   '</div>'
      + '</div>';
  }

  function renderDigestHTML(model){
    const lb = model.leftInfo || {}, rb = model.rightInfo || {};
    const sameHash = !!(lb.sha256 && rb.sha256 && lb.sha256 === rb.sha256);
    const showHashPill = !!(lb.sha256 || rb.sha256);
    const card = (side, info) => {
      const badgeCls = side === 'left' ? 'left' : 'right';
      const badgeTxt = side === 'left' ? QI18N.t('diff.left_tag') : QI18N.t('diff.right_tag');
      return ''
        + '<div class="dw-digest-card">'
        +   '<div class="dw-side-top"><span class="dw-side-badge ' + badgeCls + '">' + escHtml(badgeTxt) + '</span></div>'
        +   '<div class="dw-digest-row"><span class="dw-digest-k">' + escHtml(QI18N.t('diff.size_label')) + '</span><span class="dw-digest-v">' + escHtml(fmtBytes(info.byteLen) + ' (' + (info.byteLen || 0) + ' B)') + '</span></div>'
        +   '<div class="dw-digest-row"><span class="dw-digest-k">' + escHtml(QI18N.t('diff.ct_label')) + '</span><span class="dw-digest-v">' + escHtml(info.ct || '—') + '</span></div>'
        +   '<div class="dw-digest-row"><span class="dw-digest-k">SHA-256</span><span class="dw-digest-v">' + escHtml(info.sha256 || '—') + '</span></div>'
        + '</div>';
    };
    return ''
      + '<div class="dw-digest-wrap">'
      +   (showHashPill ? '<div class="dw-digest-head"><span class="dw-hash-pill ' + (sameHash ? 'same' : 'diff') + '">' + escHtml(QI18N.t(sameHash ? 'diff.hash_same' : 'diff.hash_diff')) + '</span></div>' : '')
      +   '<div class="dw-digest-grid">' + card('left', lb) + card('right', rb) + '</div>'
      + '</div>';
  }

  function ensureShell(root){
    if(D.shellBuilt && document.getElementById('dwBody')) return;
    D.shellBuilt = true;
    const upIco = (typeof qSvg === 'function') ? qSvg('ui_arrow_up', '') : '↑';
    const dnIco = (typeof qSvg === 'function') ? qSvg('ui_arrow_down', '') : '↓';
    const refIco = (typeof qSvg === 'function') ? qSvg('ic_action_refresh', '') : '';
    const cfgIco = (typeof qSvg === 'function') ? qSvg('ic_action_settings', '') : '';
    const findIco = (typeof qSvg === 'function') ? qSvg('ui_search', '') : '';
    const closeIco = (typeof qSvg === 'function') ? qSvg('ic_close', '') : '×';

    root.innerHTML = ''
      + '<div class="dw-head" id="dwHead"></div>'
      + '<div class="dw-bar">'
      +   '<div class="qseg dw-tabs" id="dwTabs" role="tablist"></div>'
      +   '<span class="dw-spacer"></span>'
      +   '<div class="dw-controls">'
      +     '<div class="qseg qseg-subtle dw-mode-seg" id="dwModeSeg" role="group">'
      +       '<button type="button" class="qseg-btn" data-dw-mode="split"></button>'
      +       '<button type="button" class="qseg-btn" data-dw-mode="unified"></button>'
      +     '</div>'
      +     '<button type="button" class="btn sm dw-toggle" id="dwOnlyBtn"></button>'
      +     '<button type="button" class="btn sm dw-toggle" id="dwJsonBtn"></button>'
      +     '<div class="dw-noise-grp">'
      +       '<button type="button" class="btn sm dw-toggle" id="dwNoiseBtn"></button>'
      +       '<button type="button" class="btn sm dw-ico-btn" id="dwNoiseCfgBtn">' + cfgIco + '</button>'
      +     '</div>'
      +     '<button type="button" class="btn sm dw-toggle" id="dwWrapBtn"></button>'
      +     '<div class="dw-nav-grp">'
      +       '<button type="button" class="btn sm dw-ico-btn" id="dwPrevBtn">' + upIco + '</button>'
      +       '<span class="dw-nav-pos" id="dwNavPos">0 / 0</span>'
      +       '<button type="button" class="btn sm dw-ico-btn" id="dwNextBtn">' + dnIco + '</button>'
      +     '</div>'
      +     '<button type="button" class="btn sm dw-ico-btn" id="dwFindBtn">' + findIco + '</button>'
      +     '<button type="button" class="btn sm dw-ico-btn" id="dwReloadBtn">' + refIco + '</button>'
      +   '</div>'
      + '</div>'
      + '<div class="dw-subbar" id="dwSubbar" hidden></div>'
      + '<div class="dw-banner" id="dwBanner" hidden></div>'
      + '<div class="dw-stage" id="dwStage">'
      +   '<div class="dw-find-float qfind qfind-float" id="dwFindFloat"></div>'
      +   '<div class="dw-body" id="dwBody"></div>'
      +   '<div class="dw-minimap" id="dwMinimap" hidden></div>'
      + '</div>';

    const findFloat = document.getElementById('dwFindFloat');
    if(findFloat && window.QFINDBAR && typeof QFINDBAR.mountInto === 'function'){
      const ui = QFINDBAR.mountInto(findFloat, { placeholder: QI18N.t('diff.find_ph') });
      ui.qin.id = 'dwFindInput';
      ui.tCs.id = 'dwFindAa';
      ui.tRe.id = 'dwFindRe';
      ui.cnt.id = 'dwFindCnt';
      ui.bPrev.id = 'dwFindPrev';
      ui.bNext.id = 'dwFindNext';
      ui.bClose.id = 'dwFindClose';
    }

    bindShellEvents();
  }

  function syncToolbarText(){
    const splitBtn = document.querySelector('#dwModeSeg [data-dw-mode="split"]');
    const uniBtn = document.querySelector('#dwModeSeg [data-dw-mode="unified"]');
    if(splitBtn) splitBtn.textContent = QI18N.t('diff.split');
    if(uniBtn) uniBtn.textContent = QI18N.t('diff.unified');
    const setTxt = (id, label, tip) => {
      const el = document.getElementById(id);
      if(!el) return;
      if(label) el.textContent = label;
      if(tip){
        el.setAttribute('data-tip', tip);
        el.setAttribute('aria-label', tip);
      }
    };
    setTxt('dwOnlyBtn', QI18N.t('diff.only_changes'), QI18N.t('diff.only_changes_tip'));
    setTxt('dwJsonBtn', QI18N.t('diff.json_fmt'), QI18N.t('diff.json_fmt_tip'));
    setTxt('dwNoiseBtn', QI18N.t('diff.ignore_noise'), QI18N.t('diff.ignore_noise_tip'));
    setTxt('dwNoiseCfgBtn', '', QI18N.t('diff.noise_cfg_tip'));
    setTxt('dwWrapBtn', QI18N.t('diff.wrap'), QI18N.t('diff.wrap_tip'));
    setTxt('dwPrevBtn', '', QI18N.t('diff.prev_hunk'));
    setTxt('dwNextBtn', '', QI18N.t('diff.next_hunk'));
    setTxt('dwFindBtn', '', QI18N.t('diff.find_tip'));
    setTxt('dwReloadBtn', '', QI18N.t('diff.refresh'));
    setTxt('dwFindPrev', '', QI18N.t('diff.find_prev'));
    setTxt('dwFindNext', '', QI18N.t('diff.find_next'));
    setTxt('dwFindClose', '', QI18N.t('common.close'));
    const findInput = document.getElementById('dwFindInput');
    if(findInput) findInput.placeholder = QI18N.t('diff.find_ph');
    const mm = document.getElementById('dwMinimap');
    if(mm) mm.setAttribute('data-tip', QI18N.t('diff.minimap_tip'));
  }

  function renderHeader(){
    const head = document.getElementById('dwHead');
    if(!head) return;
    const { lRef, rRef, lFlow, rFlow } = effectiveSides();
    const hasPair = !!(lFlow && rFlow);
    const swapIco = (typeof qSvg === 'function') ? qSvg('ic_action_sort', '') : '⇄';
    const swapTip = QI18N.t('diff.swap');
    head.innerHTML = ''
      + sideCardHTML('left', lFlow, lRef, rFlow)
      + '<div class="dw-swap-col">'
      +   '<button type="button" class="btn sm dw-swap-btn" id="dwSwapBtn" data-tip="' + escHtml(swapTip) + '" aria-label="' + escHtml(swapTip) + '">' + swapIco + '</button>'
      + '</div>'
      + sideCardHTML('right', rFlow, rRef, lFlow);

    const swapBtn = document.getElementById('dwSwapBtn');
    if(swapBtn){
      if(typeof setBtnDisabled === 'function') setBtnDisabled(swapBtn, !hasPair, QI18N.t('diff.empty_title'));
      else swapBtn.disabled = !hasPair;
      swapBtn.onclick = () => {
        if(!hasPair) return;
        swapBtn.classList.add('is-spun');
        D.swapped = !D.swapped;
        D.hunkIdx = -1;
        D.expandedFolds.clear();
        setTimeout(() => renderAll({ animateTabs: false }), document.body.classList.contains('motion-reduced') ? 0 : 90);
      };
    }

    head.querySelectorAll('[data-dw-copy]').forEach(btn => {
      btn.onclick = () => {
        const cur = effectiveSides();
        const f = btn.getAttribute('data-dw-copy') === 'left' ? cur.lFlow : cur.rFlow;
        const url = f ? (f.url || ((f.scheme || 'https') + '://' + (f.host || '') + (f.path || ''))) : '';
        if(!url) return;
        if(typeof qCopyText === 'function') qCopyText(url, { okMsg: QI18N.t('diff.copied_url') });
      };
    });

    head.querySelectorAll('[data-dw-switch]').forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        openSwitchPop(btn.getAttribute('data-dw-switch'), btn);
      };
    });
  }

  function renderTabs(animate){
    const tabsEl = document.getElementById('dwTabs');
    if(!tabsEl) return;
    const { lFlow, rFlow } = effectiveSides();
    const hasPair = !!(lFlow && rFlow);

    if(!tabsEl.querySelector('.dw-tab')){
      tabsEl.innerHTML = TABS.map(tb => ''
        + '<button type="button" class="qseg-btn dw-tab" role="tab" data-dw-tab="' + tb.id + '">'
        +   '<span class="dw-tab-lbl"></span>'
        +   '<span class="dw-tab-cnt" hidden>0</span>'
        + '</button>'
      ).join('');
    }
    TABS.forEach(tb => {
      const btn = tabsEl.querySelector('[data-dw-tab="' + tb.id + '"]');
      if(!btn) return;
      const active = D.tab === tb.id;
      btn.classList.toggle('on', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      const lbl = btn.querySelector('.dw-tab-lbl');
      if(lbl) lbl.textContent = tb.label;
      const cntEl = btn.querySelector('.dw-tab-cnt');
      if(cntEl){
        if(hasPair){
          const m = computeTabModel(tb.id);
          const c = m.diffCount || 0;
          cntEl.hidden = false;
          cntEl.textContent = String(c);
          cntEl.classList.toggle('has-diff', c > 0);
        } else {
          cntEl.hidden = true;
        }
      }
    });
    if(typeof syncTabIndicator === 'function'){
      syncTabIndicator(tabsEl, { variant: 'seg', activeSel: '.dw-tab.on', keyAttr: 'data-dw-tab', animate: !!animate });
    }
  }

  function renderControls(activeModel, animateMode){
    const { lFlow, rFlow } = effectiveSides();
    const hasPair = !!(lFlow && rFlow);
    const modeSeg = document.getElementById('dwModeSeg');
    if(modeSeg){
      modeSeg.querySelectorAll('[data-dw-mode]').forEach(b => b.classList.toggle('on', b.getAttribute('data-dw-mode') === D.viewMode));
      if(typeof syncTabIndicator === 'function'){
        syncTabIndicator(modeSeg, { variant: 'seg', activeSel: '.qseg-btn.on', keyAttr: 'data-dw-mode', animate: !!animateMode });
      }
    }
    const setOn = (id, on) => { const el = document.getElementById(id); if(el) el.classList.toggle('on', !!on); };
    setOn('dwOnlyBtn', D.onlyChanges);
    setOn('dwJsonBtn', D.formatJson);
    setOn('dwNoiseBtn', D.ignoreNoise);
    setOn('dwWrapBtn', D.wrap);
    setOn('dwFindBtn', D.findOpen);

    const stage = document.getElementById('dwStage');
    if(stage) stage.classList.toggle('is-wrap', D.wrap);

    const hunks = activeModel.hunks || 0;
    const prevBtn = document.getElementById('dwPrevBtn');
    const nextBtn = document.getElementById('dwNextBtn');
    const reloadBtn = document.getElementById('dwReloadBtn');
    if(typeof setBtnDisabled === 'function'){
      setBtnDisabled(prevBtn, hunks <= 0, QI18N.t('diff.no_hunks'));
      setBtnDisabled(nextBtn, hunks <= 0, QI18N.t('diff.no_hunks'));
      setBtnDisabled(reloadBtn, !hasPair, QI18N.t('diff.empty_title'));
    } else {
      if(prevBtn) prevBtn.disabled = hunks <= 0;
      if(nextBtn) nextBtn.disabled = hunks <= 0;
      if(reloadBtn) reloadBtn.disabled = !hasPair;
    }
    const navPos = document.getElementById('dwNavPos');
    if(navPos){
      navPos.textContent = hunks > 0 ? ((D.hunkIdx >= 0 ? (D.hunkIdx + 1) : 0) + ' / ' + hunks) : '0 / 0';
    }
  }

  function renderSubbarAndBanner(activeModel){
    const { lRef, rRef, lFlow, rFlow } = effectiveSides();
    const hasPair = !!(lFlow && rFlow);
    const samePair = hasPair && sameRef(lRef, rRef);

    const subbar = document.getElementById('dwSubbar');
    if(subbar){
      const showSub = hasPair && (activeModel.mode === 'text' || (activeModel.mode === 'binary' && activeModel.rows.length > 0));
      subbar.hidden = !showSub;
      if(showSub){
        const noiseBtn = activeModel.noiseIgnored > 0
          ? '<button type="button" class="dw-noise-pill" id="dwNoiseFromBar">' + escHtml(QI18N.t('diff.noise_ignored_badge', { n: activeModel.noiseIgnored })) + '</button>'
          : '';
        const statHtml = activeModel.diffCount === 0
          ? '<span>' + escHtml(QI18N.t('diff.identical')) + '</span>'
          : '<span class="dw-stat-add">+' + activeModel.addCount + '</span> / <span class="dw-stat-del">-' + activeModel.delCount + '</span> <span>' + escHtml(QI18N.t('diff.hunks_count', { hunks: activeModel.hunks })) + '</span>';
        const hint = (D.viewMode === 'split' && !D.wrap) ? QI18N.t('diff.sync_scroll_hint') : QI18N.t('diff.shortcut_hint');
        subbar.innerHTML = '<span class="dw-stats">' + statHtml + '</span>' + noiseBtn + '<span class="dw-subbar-hint">' + escHtml(hint) + '</span>';
        const nb = document.getElementById('dwNoiseFromBar');
        if(nb) nb.onclick = (e) => { e.stopPropagation(); openNoisePop(document.getElementById('dwNoiseCfgBtn') || nb); };
      }
    }

    const banner = document.getElementById('dwBanner');
    if(banner){
      let msg = '';
      if(samePair) msg = QI18N.t('diff.same_pair_banner');
      else if(D.leftMissing || D.rightMissing) msg = QI18N.t('diff.load_partial');
      else if(activeModel.banner) msg = activeModel.banner;
      banner.hidden = !msg;
      if(msg){
        const warnIco = (typeof qSvg === 'function') ? qSvg('ic_warning', '') : '';
        banner.innerHTML = warnIco + '<span>' + escHtml(msg) + '</span>';
      }
    }
  }

  function renderDiffContentHTML(model, items, expandKey){
    const rows = model.rows || [];
    if(!rows.length){
      const summaryHint = (D.tab !== 'overview' && (D.leftMissing || D.rightMissing))
        ? '<div class="dw-empty-sub">' + escHtml(QI18N.t('diff.summary_only_hint')) + '</div>'
        : '';
      return '<div class="dw-empty"><div class="dw-empty-title">' + escHtml(QI18N.t('diff.both_empty')) + '</div>' + summaryHint + '</div>';
    }
    if(model.diffCount === 0 && D.onlyChanges){
      return ''
        + '<div class="dw-empty">'
        +   '<div class="dw-empty-title">' + escHtml(QI18N.t('diff.identical')) + '</div>'
        +   (model.noiseIgnored > 0 ? '<div class="dw-empty-sub">' + escHtml(QI18N.t('diff.noise_ignored_badge', { n: model.noiseIgnored })) + '</div>' : '')
        +   '<button type="button" class="btn sm" id="dwShowAllBtn">' + escHtml(QI18N.t('diff.show_all_lines', { n: rows.length })) + '</button>'
        + '</div>';
    }

    if(D.viewMode === 'split'){
      const gL = [], cL = [], gR = [], cR = [];
      for(let i = 0; i < items.length; i++){
        const it = items[i];
        if(it.kind === 'fold'){
          const foldTxt = escHtml(QI18N.t('diff.collapsed_lines', { n: it.count }));
          gL.push('<div class="dw-fold-gutter" data-dw-vis="' + i + '">⋯</div>');
          cL.push('<button type="button" class="dw-fold-code" data-dw-fold="' + escHtml(it.key) + '" data-dw-vis="' + i + '">' + foldTxt + '</button>');
          gR.push('<div class="dw-fold-gutter" data-dw-vis="' + i + '">⋯</div>');
          cR.push('<button type="button" class="dw-fold-code" data-dw-fold="' + escHtml(it.key) + '" data-dw-vis="' + i + '">' + foldTxt + '</button>');
          continue;
        }
        const r = it.row;
        const expCls = (expandKey && it.expandedKey === expandKey) ? ' qm-expand-in' : '';
        const hAttr = r.hunkStart ? (' data-dw-hunk="' + r.hunk + '"') : '';
        const lCls = (r.type === 'del' || r.type === 'mod') ? 'dw-cell-del' : (r.type === 'add' ? 'dw-cell-empty' : (r.noise ? 'dw-cell-noise' : ''));
        const rCls = (r.type === 'add' || r.type === 'mod') ? 'dw-cell-add' : (r.type === 'del' ? 'dw-cell-empty' : (r.noise ? 'dw-cell-noise' : ''));
        const noiseTip = r.noise ? (' data-tip="' + escHtml(QI18N.t('diff.noise_line_tip')) + '"') : '';
        const hL = applyFindHighlight(r.htmlL);
        const hR = applyFindHighlight(r.htmlR);
        gL.push('<div class="dw-ln-cell ' + lCls + expCls + '" data-dw-vis="' + i + '"' + hAttr + '>' + (r.lnL || '') + '</div>');
        cL.push('<div class="dw-code-line ' + lCls + expCls + '" data-dw-vis="' + i + '"' + hAttr + noiseTip + '>' + (hL || '&nbsp;') + '</div>');
        gR.push('<div class="dw-ln-cell ' + rCls + expCls + '" data-dw-vis="' + i + '"' + hAttr + '>' + (r.lnR || '') + '</div>');
        cR.push('<div class="dw-code-line ' + rCls + expCls + '" data-dw-vis="' + i + '"' + hAttr + noiseTip + '>' + (hR || '&nbsp;') + '</div>');
      }
      return ''
        + '<div class="dw-split-frame">'
        +   '<div class="dw-pane">'
        +     '<div class="dw-gutter-col">' + gL.join('') + '</div>'
        +     '<div class="dw-code-col" id="dwCodeL" data-sel-scope="diff-left"><div class="dw-code-inner">' + cL.join('') + '</div></div>'
        +   '</div>'
        +   '<div class="dw-split-div"></div>'
        +   '<div class="dw-pane">'
        +     '<div class="dw-gutter-col">' + gR.join('') + '</div>'
        +     '<div class="dw-code-col" id="dwCodeR" data-sel-scope="diff-right"><div class="dw-code-inner">' + cR.join('') + '</div></div>'
        +   '</div>'
        + '</div>';
    }

    const out = ['<table class="dw-uni-tbl" data-sel-scope="diff-uni"><colgroup><col class="dw-col-ln"><col class="dw-col-ln"><col class="dw-col-sig"><col></colgroup><tbody>'];
    for(let i = 0; i < items.length; i++){
      const it = items[i];
      if(it.kind === 'fold'){
        out.push('<tr><td colspan="4"><button type="button" class="dw-fold-code" data-dw-fold="' + escHtml(it.key) + '">' + escHtml(QI18N.t('diff.collapsed_lines', { n: it.count })) + '</button></td></tr>');
        continue;
      }
      const r = it.row;
      const expCls = (expandKey && it.expandedKey === expandKey) ? ' qm-expand-in' : '';
      const hAttr = r.hunkStart ? (' data-dw-hunk="' + r.hunk + '"') : '';
      if(r.type === 'eq'){
        const nCls = r.noise ? ' dw-cell-noise' : '';
        out.push('<tr class="' + (nCls + expCls).trim() + '"><td class="dw-u-ln">' + r.lnL + '</td><td class="dw-u-ln">' + r.lnR + '</td><td class="dw-u-sig"> </td><td><div class="dw-u-code">' + (applyFindHighlight(r.htmlL) || '&nbsp;') + '</div></td></tr>');
      } else if(r.type === 'del'){
        out.push('<tr' + hAttr + '><td class="dw-u-ln dw-cell-del">' + r.lnL + '</td><td class="dw-u-ln dw-cell-del"></td><td class="dw-u-sig dw-sig-del">-</td><td class="dw-cell-del"><div class="dw-u-code">' + (applyFindHighlight(r.htmlL) || '&nbsp;') + '</div></td></tr>');
      } else if(r.type === 'add'){
        out.push('<tr' + hAttr + '><td class="dw-u-ln dw-cell-add"></td><td class="dw-u-ln dw-cell-add">' + r.lnR + '</td><td class="dw-u-sig dw-sig-add">+</td><td class="dw-cell-add"><div class="dw-u-code">' + (applyFindHighlight(r.htmlR) || '&nbsp;') + '</div></td></tr>');
      } else {
        out.push('<tr' + hAttr + '><td class="dw-u-ln dw-cell-del">' + r.lnL + '</td><td class="dw-u-ln dw-cell-del"></td><td class="dw-u-sig dw-sig-del">-</td><td class="dw-cell-del"><div class="dw-u-code">' + (applyFindHighlight(r.htmlL) || '&nbsp;') + '</div></td></tr>');
        out.push('<tr><td class="dw-u-ln dw-cell-add"></td><td class="dw-u-ln dw-cell-add">' + r.lnR + '</td><td class="dw-u-sig dw-sig-add">+</td><td class="dw-cell-add"><div class="dw-u-code">' + (applyFindHighlight(r.htmlR) || '&nbsp;') + '</div></td></tr>');
      }
    }
    out.push('</tbody></table>');
    return out.join('');
  }

  function syncWrappedRowHeights(){
    if(D.viewMode !== 'split' || !D.wrap) return;
    const colL = document.getElementById('dwCodeL');
    const colR = document.getElementById('dwCodeR');
    if(!colL || !colR) return;
    const gL = colL.previousElementSibling;
    const gR = colR.previousElementSibling;
    if(!gL || !gR) return;
    const ls = colL.querySelectorAll('[data-dw-vis]');
    const rs = colR.querySelectorAll('[data-dw-vis]');
    const gls = gL.querySelectorAll('[data-dw-vis]');
    const grs = gR.querySelectorAll('[data-dw-vis]');
    const len = Math.min(ls.length, rs.length, gls.length, grs.length);
    for(let i = 0; i < len; i++){
      ls[i].style.height = '';
      rs[i].style.height = '';
      gls[i].style.height = '';
      grs[i].style.height = '';
    }
    for(let i = 0; i < len; i++){
      const h = Math.max(22, ls[i].offsetHeight, rs[i].offsetHeight);
      const px = h + 'px';
      ls[i].style.height = px;
      rs[i].style.height = px;
      gls[i].style.height = px;
      grs[i].style.height = px;
    }
  }

  function scheduleWrapSync(){
    if(D.wrapSyncRaf) cancelAnimationFrame(D.wrapSyncRaf);
    D.wrapSyncRaf = requestAnimationFrame(() => {
      D.wrapSyncRaf = 0;
      syncWrappedRowHeights();
      updateMinimapViewport();
    });
  }

  function bindSplitHorizontalSync(){
    const colL = document.getElementById('dwCodeL');
    const colR = document.getElementById('dwCodeR');
    if(!colL || !colR) return;
    let syncing = false;
    colL.addEventListener('scroll', () => {
      if(syncing) return;
      syncing = true;
      colR.scrollLeft = colL.scrollLeft;
      syncing = false;
    }, { passive: true });
    colR.addEventListener('scroll', () => {
      if(syncing) return;
      syncing = true;
      colL.scrollLeft = colR.scrollLeft;
      syncing = false;
    }, { passive: true });
  }

  function renderMinimap(items, show){
    const mm = document.getElementById('dwMinimap');
    if(!mm) return;
    mm.hidden = !show;
    if(!show){ mm.textContent = ''; return; }
    mm.textContent = '';
    const frag = document.createDocumentFragment();
    const total = Math.max(1, items.length);
    for(let i = 0; i < items.length; i++){
      const it = items[i];
      if(it.kind !== 'row' || it.row.type === 'eq') continue;
      const mk = document.createElement('div');
      mk.className = 'dw-mm-mark ' + it.row.type;
      mk.style.top = ((i / total) * 100).toFixed(2) + '%';
      mk.style.height = Math.max(1.2, (1 / total) * 100).toFixed(2) + '%';
      frag.appendChild(mk);
    }
    const vp = document.createElement('div');
    vp.className = 'dw-mm-vp';
    vp.id = 'dwMmVp';
    frag.appendChild(vp);
    mm.appendChild(frag);
    updateMinimapViewport();
  }

  function updateMinimapViewport(){
    const sc = document.getElementById('dwBody');
    const vp = document.getElementById('dwMmVp');
    if(!sc || !vp) return;
    const sh = Math.max(1, sc.scrollHeight);
    vp.style.top = ((sc.scrollTop / sh) * 100).toFixed(2) + '%';
    vp.style.height = Math.max(5, Math.min(100, (sc.clientHeight / sh) * 100)).toFixed(2) + '%';
  }

  function renderBody(opts){
    const body = document.getElementById('dwBody');
    if(!body) return;
    const preserveScroll = !!(opts && opts.preserveScroll);
    const fade = !!(opts && opts.fade);
    const expandKey = (opts && opts.expandKey) || '';
    const prevTop = preserveScroll ? body.scrollTop : 0;

    const { lFlow, rFlow } = effectiveSides();
    const hasPair = !!(lFlow && rFlow);
    const activeModel = hasPair ? computeTabModel(D.tab) : { mode: 'empty', diffCount: 0, hunks: 0, addCount: 0, delCount: 0, noiseIgnored: 0, rows: [] };

    renderControls(activeModel, opts && opts.animateMode);
    renderSubbarAndBanner(activeModel);

    let items = [];
    let showMinimap = false;
    if(D.loading){
      body.innerHTML = '<div class="dw-empty"><div class="dw-empty-title">' + escHtml(QI18N.t('diff.loading')) + '</div></div>';
    } else if(!hasPair){
      body.innerHTML = '<div class="dw-empty"><div class="dw-empty-title">' + escHtml(QI18N.t('diff.empty_title')) + '</div><div class="dw-empty-sub">' + escHtml(QI18N.t('diff.empty_sub')) + '</div></div>';
    } else if(activeModel.mode === 'too_large'){
      body.innerHTML = renderDigestHTML(activeModel);
    } else if(activeModel.mode === 'binary'){
      const hexN = Math.max((activeModel.leftInfo && activeModel.leftInfo.hexBytes) || 0, (activeModel.rightInfo && activeModel.rightInfo.hexBytes) || 0);
      items = hexN > 0 ? buildVisibleItems(activeModel.rows) : [];
      body.innerHTML = renderDigestHTML(activeModel)
        + (hexN > 0 ? '<div class="dw-hex-title">' + escHtml(QI18N.t('diff.hex_preview_title', { n: hexN })) + '</div>' + renderDiffContentHTML(activeModel, items, expandKey) : '');
      showMinimap = items.length > 0 && activeModel.diffCount > 0;
    } else {
      items = buildVisibleItems(activeModel.rows);
      body.innerHTML = renderDiffContentHTML(activeModel, items, expandKey);
      showMinimap = items.length > 0 && (activeModel.diffCount > 0 || !D.onlyChanges);
    }

    if(fade){
      body.classList.remove('is-fade');
      void body.offsetWidth;
      body.classList.add('is-fade');
    }

    const showAllBtn = document.getElementById('dwShowAllBtn');
    if(showAllBtn){
      showAllBtn.onclick = () => { D.onlyChanges = false; renderBody({ fade: true }); };
    }

    body.querySelectorAll('[data-dw-fold]').forEach(btn => {
      btn.onclick = () => {
        const key = btn.getAttribute('data-dw-fold');
        if(key){
          D.expandedFolds.add(key);
          renderBody({ preserveScroll: true, expandKey: key });
        }
      };
    });

    if(D.viewMode === 'split'){
      bindSplitHorizontalSync();
      if(D.wrap) scheduleWrapSync();
    }

    if(preserveScroll) body.scrollTop = prevTop;
    refreshFindHits(false);
    renderMinimap(items, showMinimap);
  }

  function renderAll(opts){
    const root = document.getElementById('diffPage');
    if(!root) return;
    ensureShell(root);
    syncToolbarText();
    renderHeader();
    renderTabs(opts && opts.animateTabs);
    renderBody(opts);
  }

  // ---------------- 差异跳转与查找 ----------------
  function jumpHunk(delta){
    const model = computeTabModel(D.tab);
    const total = model.hunks || 0;
    if(total <= 0) return;
    if(D.hunkIdx < 0) D.hunkIdx = delta > 0 ? 0 : total - 1;
    else D.hunkIdx = (D.hunkIdx + delta + total) % total;
    const navPos = document.getElementById('dwNavPos');
    if(navPos) navPos.textContent = (D.hunkIdx + 1) + ' / ' + total;
    const body = document.getElementById('dwBody');
    if(!body) return;
    body.querySelectorAll('.qm-diff-pulse').forEach(el => el.classList.remove('qm-diff-pulse'));
    const targets = body.querySelectorAll('[data-dw-hunk="' + D.hunkIdx + '"]');
    if(targets.length){
      targets.forEach(el => { void el.offsetWidth; el.classList.add('qm-diff-pulse'); });
      const behavior = document.body.classList.contains('motion-reduced') ? 'auto' : 'smooth';
      try{ targets[0].scrollIntoView({ block: 'center', behavior: behavior }); }catch(e){ targets[0].scrollIntoView(); }
    }
  }

  function openFindBar(){
    D.findOpen = true;
    const el = document.getElementById('dwFindFloat');
    if(el) el.classList.add('show');
    const btn = document.getElementById('dwFindBtn');
    if(btn) btn.classList.add('on');
    const inp = document.getElementById('dwFindInput');
    if(inp) setTimeout(() => { inp.focus(); inp.select(); }, 20);
    if(D.findQuery) renderBody({ preserveScroll: true });
  }

  function closeFindBar(){
    if(!D.findOpen) return;
    D.findOpen = false;
    const el = document.getElementById('dwFindFloat');
    if(el) el.classList.remove('show');
    const btn = document.getElementById('dwFindBtn');
    if(btn) btn.classList.remove('on');
    renderBody({ preserveScroll: true });
  }

  function refreshFindHits(scrollToCur){
    const body = document.getElementById('dwBody');
    D.findHits = body ? Array.from(body.querySelectorAll('.dw-find-hit')) : [];
    D.findIdx = D.findHits.length ? Math.min(Math.max(0, D.findIdx), D.findHits.length - 1) : -1;
    paintFindCurrent(scrollToCur);
  }

  function paintFindCurrent(scrollToCur){
    D.findHits.forEach((el, i) => el.classList.toggle('cur', i === D.findIdx));
    const bar = document.getElementById('dwFindFloat');
    if(bar && window.QFINDBAR && typeof QFINDBAR.setStatus === 'function'){
      if(D.findErr){
        QFINDBAR.setStatus(bar, { text: QI18N.t('ex.regex_invalid'), bad: true, hasHits: false, boxBad: true });
      } else if(!D.findQuery){
        QFINDBAR.setStatus(bar, { text: '', bad: false, hasHits: false, boxBad: false });
      } else if(!D.findHits.length){
        QFINDBAR.setStatus(bar, { text: QI18N.t('common.no_results'), bad: true, hasHits: false, boxBad: false });
      } else {
        QFINDBAR.setStatus(bar, { text: (D.findIdx + 1) + '/' + D.findHits.length, bad: false, hasHits: true, boxBad: false });
      }
    }
    if(scrollToCur && D.findIdx >= 0 && D.findHits[D.findIdx]){
      const behavior = document.body.classList.contains('motion-reduced') ? 'auto' : 'smooth';
      try{ D.findHits[D.findIdx].scrollIntoView({ block: 'center', behavior: behavior }); }catch(e){ D.findHits[D.findIdx].scrollIntoView(); }
    }
  }

  // ---------------- 动态噪音字段配置浮层 ----------------
  function closeNoisePop(){
    const pop = document.getElementById('dwNoisePop');
    if(pop) pop.classList.remove('show');
  }
  window.__dwCloseNoisePop = closeNoisePop;

  function ensureNoisePop(){
    let pop = document.getElementById('dwNoisePop');
    if(pop) return pop;
    pop = document.createElement('div');
    pop.id = 'dwNoisePop';
    pop.className = 'dw-noise-pop';
    const closeIco = (typeof qSvg === 'function') ? qSvg('ic_close', '') : '×';
    pop.innerHTML = ''
      + '<div class="dw-noise-head">'
      +   '<span class="dw-noise-title">' + escHtml(QI18N.t('diff.noise_pop_title')) + '</span>'
      +   '<button type="button" class="btn sm dw-picker-close" id="dwNoiseClose" aria-label="' + escHtml(QI18N.t('common.close')) + '">' + closeIco + '</button>'
      + '</div>'
      + '<div class="dw-noise-desc">' + escHtml(QI18N.t('diff.noise_pop_desc')) + '</div>'
      + '<div class="dw-noise-chips" id="dwNoiseChips"></div>'
      + '<div class="dw-noise-add">'
      +   '<input type="text" class="finput" id="dwNoiseInput" autocomplete="off" placeholder="' + escHtml(QI18N.t('diff.noise_add_ph')) + '">'
      +   '<button type="button" class="btn sm primary" id="dwNoiseAddBtn">' + escHtml(QI18N.t('diff.noise_add_btn')) + '</button>'
      + '</div>';
    document.body.appendChild(pop);

    const closeBtn = document.getElementById('dwNoiseClose');
    if(closeBtn) closeBtn.onclick = closeNoisePop;

    const chips = document.getElementById('dwNoiseChips');
    if(chips){
      chips.onclick = (e) => {
        const chip = e.target.closest('[data-dw-nk]');
        if(!chip) return;
        const k = chip.getAttribute('data-dw-nk');
        if(D.noiseKeys.has(k)) D.noiseKeys.delete(k);
        else D.noiseKeys.add(k);
        D.ignoreNoise = true;
        saveStoredNoise();
        D.cache.clear();
        renderNoiseChips();
        renderTabs(false);
        renderBody({ preserveScroll: true });
      };
    }

    const addOne = () => {
      const inp = document.getElementById('dwNoiseInput');
      const v = String((inp && inp.value) || '').trim();
      if(!v) return;
      if(D.noisePool.indexOf(v) < 0) D.noisePool.push(v);
      D.noiseKeys.add(v);
      D.ignoreNoise = true;
      if(inp) inp.value = '';
      saveStoredNoise();
      D.cache.clear();
      renderNoiseChips();
      renderTabs(false);
      renderBody({ preserveScroll: true });
    };
    const addBtn = document.getElementById('dwNoiseAddBtn');
    if(addBtn) addBtn.onclick = addOne;
    const inp = document.getElementById('dwNoiseInput');
    if(inp){
      inp.addEventListener('keydown', (e) => { if(e.key === 'Enter'){ e.preventDefault(); addOne(); } });
    }
    return pop;
  }

  function renderNoiseChips(){
    const chips = document.getElementById('dwNoiseChips');
    if(!chips) return;
    chips.innerHTML = D.noisePool.map(k => ''
      + '<button type="button" class="dw-noise-chip' + (D.noiseKeys.has(k) ? ' on' : '') + '" data-dw-nk="' + escHtml(k) + '">'
      +   escHtml(k)
      + '</button>'
    ).join('');
  }

  function openNoisePop(anchor){
    const pop = ensureNoisePop();
    if(pop.classList.contains('show')){ closeNoisePop(); return; }
    closeSwitchPop();
    renderNoiseChips();
    pop.classList.add('show');
    const r = anchor ? anchor.getBoundingClientRect() : { right: innerWidth - 16, bottom: 110 };
    const pw = pop.offsetWidth || 320;
    const ph = pop.offsetHeight || 220;
    pop.style.left = Math.round(Math.max(10, Math.min(r.right - pw, innerWidth - pw - 10))) + 'px';
    pop.style.top = Math.round(Math.max(44, Math.min(r.bottom + 6, innerHeight - ph - 10))) + 'px';
    if(window.LAYER && typeof LAYER.sync === 'function') LAYER.sync();
  }

  // ---------------- 窗内切换左/右会话浮层 ----------------
  function closeSwitchPop(){
    const pop = document.getElementById('dwSwitchPop');
    if(pop) pop.classList.remove('show');
    D.switchSide = '';
  }
  window.__dwCloseSwitchPop = closeSwitchPop;

  function fmtShortTime(ms){
    const n = Number(ms) || 0;
    if(!n) return '';
    try{
      const d = new Date(n);
      const p = (x) => String(x).padStart(2, '0');
      return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    }catch(e){ return ''; }
  }

  function flowToRef(f, batch, sourceKind, sourceLabel){
    const url = f.url || ((f.scheme || 'https') + '://' + (f.host || '') + (f.path || ''));
    return {
      id: String(f.id || ''),
      batch: String(batch || ''),
      sourceKind: sourceKind || (batch ? 'history' : 'live'),
      sourceLabel: String(sourceLabel || ''),
      method: String(f.method || ''),
      url: url,
      host: String(f.host || ''),
      path: String(f.path || ''),
      reqStartMs: f.reqStartMs || 0,
      snapshot: {
        id: String(f.id || ''),
        method: String(f.method || ''),
        url: url,
        scheme: String(f.scheme || ''),
        host: String(f.host || ''),
        path: String(f.path || ''),
        protocol: String(f.protocol || ''),
        statusCode: f.statusCode || 0,
        statusText: String(f.statusText || ''),
        durationMs: f.durationMs != null ? f.durationMs : null,
        reqSize: f.reqSize || 0,
        respSize: f.respSize || 0,
        reqBodySize: f.reqBodySize || 0,
        respBodySize: f.respBodySize || 0,
        reqStartMs: f.reqStartMs || 0,
      },
    };
  }

  async function fetchSwitchCandidates(ref){
    const list = [];
    const seen = new Set();
    const pushList = (arr, batch, kind, label) => {
      if(!Array.isArray(arr)) return;
      for(let i = 0; i < arr.length; i++){
        const f = arr[i];
        if(!f || !f.id) continue;
        const k = String(batch || '') + '|' + String(f.id);
        if(seen.has(k)) continue;
        seen.add(k);
        list.push({ flow: f, ref: flowToRef(f, batch, kind, label) });
      }
    };
    const batch = (ref && ref.batch) || '';
    if(batch){
      try{
        const isFile = typeof isFileTabId === 'function' && isFileTabId(batch);
        const url = isFile
          ? (CORE + '/api/import/tab/' + encodeURIComponent(batch))
          : (CORE + '/api/history/batch/' + encodeURIComponent(batch));
        const r = await fetch(url, { cache: 'no-store' });
        if(r.ok){
          const j = await r.json();
          const arr = Array.isArray(j) ? j : (j && (j.flows || j.items || []));
          pushList(arr, batch, isFile ? 'file' : 'history', ref.sourceLabel || batch);
        }
      }catch(e){}
    }
    try{
      const r = await fetch(CORE + '/api/flows?lite=1', { cache: 'no-store' });
      if(r.ok){
        const j = await r.json();
        const arr = Array.isArray(j) ? j : (j && (j.flows || j.items || []));
        pushList(arr, '', 'live', '');
      }
    }catch(e){}
    list.sort((a, b) => (Number(b.flow.reqStartMs) || 0) - (Number(a.flow.reqStartMs) || 0));
    return list;
  }

  function ensureSwitchPop(){
    let pop = document.getElementById('dwSwitchPop');
    if(pop) return pop;
    pop = document.createElement('div');
    pop.id = 'dwSwitchPop';
    pop.className = 'dw-picker-pop';
    const closeIco = (typeof qSvg === 'function') ? qSvg('ic_close', '') : '×';
    pop.innerHTML = ''
      + '<div class="dw-picker-head">'
      +   '<span class="dw-picker-title" id="dwSwTitle"></span>'
      +   '<label class="dw-picker-relax" data-tip="' + escHtml(QI18N.t('diff.relax_path_tip')) + '">'
      +     '<input type="checkbox" id="dwSwRelax"> <span>' + escHtml(QI18N.t('diff.relax_path')) + '</span>'
      +   '</label>'
      +   '<button type="button" class="btn sm dw-picker-close" id="dwSwClose" aria-label="' + escHtml(QI18N.t('common.close')) + '">' + closeIco + '</button>'
      + '</div>'
      + '<div class="dw-picker-sub">'
      +   '<input type="text" class="finput" id="dwSwSearch" data-qsearch autocomplete="off" placeholder="' + escHtml(QI18N.t('diff.picker_search_ph')) + '">'
      + '</div>'
      + '<div class="dw-picker-list" id="dwSwList"></div>';
    document.body.appendChild(pop);

    const searchEl = document.getElementById('dwSwSearch');
    if(searchEl && window.QSEARCH && typeof QSEARCH.mount === 'function') QSEARCH.mount(searchEl);
    const closeBtn = document.getElementById('dwSwClose');
    if(closeBtn) closeBtn.onclick = closeSwitchPop;
    const relaxChk = document.getElementById('dwSwRelax');
    if(relaxChk){
      relaxChk.onchange = () => { writeRelaxPref(relaxChk.checked); renderSwitchList(); };
    }
    if(searchEl) searchEl.addEventListener('input', renderSwitchList);

    const listEl = document.getElementById('dwSwList');
    if(listEl){
      listEl.onclick = (e) => {
        const relaxBtn = e.target.closest('[data-dw-sw-relax]');
        if(relaxBtn){
          writeRelaxPref(true);
          if(relaxChk) relaxChk.checked = true;
          renderSwitchList();
          return;
        }
        const row = e.target.closest('[data-dw-sw-idx]');
        if(!row) return;
        const idx = Number(row.getAttribute('data-dw-sw-idx'));
        const entry = D.switchItems[idx];
        if(!entry) return;
        const { lRef, rRef } = effectiveSides();
        const otherRef = D.switchSide === 'left' ? rRef : lRef;
        if(otherRef && sameRef(entry.ref, otherRef)){
          if(typeof toast === 'function') toast(QI18N.t('diff.other_side_busy'));
          return;
        }
        const curSide = D.switchSide;
        closeSwitchPop();
        const nextLeft = curSide === 'left' ? entry.ref : lRef;
        const nextRight = curSide === 'right' ? entry.ref : rRef;
        if(nextLeft && nextRight){
          loadFromIntent({ left: nextLeft, right: nextRight }, true);
        } else {
          // 单侧待选时允许先填入当前侧
          if(curSide === 'left') D.leftRef = entry.ref;
          else D.rightRef = entry.ref;
          if(D.leftRef && D.rightRef) loadFromIntent({ left: D.leftRef, right: D.rightRef }, true);
        }
      };
    }
    return pop;
  }

  function renderSwitchList(){
    const listEl = document.getElementById('dwSwList');
    if(!listEl) return;
    if(D.switchLoading){
      listEl.innerHTML = '<div class="dw-picker-empty"><div class="dw-picker-empty-sub">' + escHtml(QI18N.t('diff.loading')) + '</div></div>';
      return;
    }
    const relax = readRelaxPref();
    const relaxChk = document.getElementById('dwSwRelax');
    if(relaxChk) relaxChk.checked = relax;
    const searchEl = document.getElementById('dwSwSearch');
    const q = String((searchEl && searchEl.value) || '').trim().toLowerCase();
    const { lRef, rRef, lFlow, rFlow } = effectiveSides();
    const curRef = D.switchSide === 'left' ? lRef : rRef;
    const otherRef = D.switchSide === 'left' ? rRef : lRef;
    const anchorFlow = D.switchSide === 'left' ? (rFlow || lFlow) : (lFlow || rFlow);
    const anchorKey = endpointKeyOf(anchorFlow, relax);

    const sameList = [];
    const otherList = [];
    let relaxedOnlyCount = 0;
    const relaxedKey = (!relax && anchorFlow) ? endpointKeyOf(anchorFlow, true) : '';

    for(let i = 0; i < D.switchItems.length; i++){
      const it = D.switchItems[i];
      const f = it.flow;
      if(q){
        const hay = [f.id, f.method, f.statusCode, f.host, f.path, f.url, f.remark, fmtShortTime(f.reqStartMs)].join(' ').toLowerCase();
        if(hay.indexOf(q) < 0) continue;
      }
      if(anchorKey && endpointKeyOf(f, relax) === anchorKey){
        sameList.push({ idx: i, item: it });
      } else {
        otherList.push({ idx: i, item: it });
        if(relaxedKey && endpointKeyOf(f, true) === relaxedKey && (!otherRef || !sameRef(it.ref, otherRef))){
          relaxedOnlyCount++;
        }
      }
    }

    const rowHTML = (pair) => {
      const it = pair.item;
      const f = it.flow;
      const isCur = !!(curRef && sameRef(it.ref, curRef));
      const isOther = !!(otherRef && sameRef(it.ref, otherRef));
      const m = String(f.method || '').toUpperCase() || '—';
      const st = f.statusCode ? String(f.statusCode) : '—';
      const dur = f.durationMs != null ? (f.durationMs + 'ms') : '';
      const sz = fmtBytes(f.respSize || f.respBodySize || 0);
      const tm = fmtShortTime(f.reqStartMs);
      const p = String(f.path || '') || String(f.url || '');
      const cls = isOther ? ' is-other' : (isCur ? ' is-cur' : '');
      const tag = isOther
        ? '<span class="dw-picker-tag other">' + escHtml(QI18N.t('diff.other_side_tag')) + '</span>'
        : (isCur ? '<span class="dw-picker-tag cur">' + escHtml(QI18N.t('diff.current_side_tag')) + '</span>' : '');
      return ''
        + '<div class="dw-picker-row' + cls + '" data-dw-sw-idx="' + pair.idx + '">'
        +   '<span class="dw-picker-method ' + methodClass(m) + '">' + escHtml(m) + '</span>'
        +   '<div class="dw-picker-main">'
        +     '<div class="dw-picker-top">'
        +       '<span class="dw-picker-id">#' + escHtml(f.id) + '</span>'
        +       '<span class="dw-picker-st ' + statusClass(f.statusCode) + '">' + escHtml(st) + '</span>'
        +       tag
        +       '<span class="dw-picker-meta">'
        +         (dur ? '<span>' + escHtml(dur) + '</span>' : '')
        +         '<span>' + escHtml(sz) + '</span>'
        +         (tm ? '<span>' + escHtml(tm) + '</span>' : '')
        +       '</span>'
        +     '</div>'
        +     '<div class="dw-picker-path" data-tip="' + escHtml(p) + '">' + escHtml(p) + '</div>'
        +   '</div>'
        + '</div>';
    };

    let html = '';
    const sameNonOther = sameList.filter(p => !(otherRef && sameRef(p.item.ref, otherRef)));
    html += '<div class="dw-picker-sec">' + escHtml(QI18N.t('diff.switch_same_sec')) + '</div>';
    if(sameNonOther.length){
      html += sameList.map(rowHTML).join('');
    } else if(relaxedOnlyCount > 0){
      html += ''
        + '<div class="dw-picker-empty">'
        +   '<div class="dw-picker-empty-sub">' + escHtml(QI18N.t('diff.picker_empty_relax_hint', { n: relaxedOnlyCount })) + '</div>'
        +   '<div class="dw-picker-empty-acts"><button type="button" class="btn sm primary" data-dw-sw-relax="1">' + escHtml(QI18N.t('diff.enable_relax_path')) + '</button></div>'
        + '</div>';
    } else {
      html += '<div class="dw-picker-empty"><div class="dw-picker-empty-sub">' + escHtml(QI18N.t('diff.switch_same_empty')) + '</div></div>';
    }

    if(otherList.length){
      html += '<div class="dw-picker-sec">' + escHtml(QI18N.t('diff.switch_all_sec')) + '</div>';
      html += otherList.slice(0, 120).map(rowHTML).join('');
    } else if(!sameList.length){
      html = '<div class="dw-picker-empty"><div class="dw-picker-empty-title">' + escHtml(QI18N.t('diff.picker_no_match')) + '</div></div>';
    }
    listEl.innerHTML = html;
  }

  async function openSwitchPop(side, anchor){
    const pop = ensureSwitchPop();
    if(pop.classList.contains('show') && D.switchSide === side){ closeSwitchPop(); return; }
    closeNoisePop();
    D.switchSide = side;
    const titleEl = document.getElementById('dwSwTitle');
    if(titleEl) titleEl.textContent = QI18N.t(side === 'left' ? 'diff.switch_left_title' : 'diff.switch_right_title');
    const searchEl = document.getElementById('dwSwSearch');
    if(searchEl){
      searchEl.value = '';
      searchEl.dispatchEvent(new Event('input'));
    }
    D.switchLoading = true;
    renderSwitchList();
    pop.classList.add('show');
    const r = anchor ? anchor.getBoundingClientRect() : { left: 24, bottom: 90 };
    const pw = pop.offsetWidth || 430;
    const ph = pop.offsetHeight || 360;
    const idealLeft = side === 'right' ? (r.right - pw) : r.left;
    pop.style.left = Math.round(Math.max(10, Math.min(idealLeft, innerWidth - pw - 10))) + 'px';
    pop.style.top = Math.round(Math.max(44, Math.min(r.bottom + 6, innerHeight - ph - 10))) + 'px';
    if(window.LAYER && typeof LAYER.sync === 'function') LAYER.sync();

    const { lRef, rRef } = effectiveSides();
    const targetRef = side === 'left' ? (lRef || rRef) : (rRef || lRef);
    const items = await fetchSwitchCandidates(targetRef);
    if(D.switchSide !== side) return;
    D.switchItems = items;
    D.switchLoading = false;
    renderSwitchList();
    if(searchEl) setTimeout(() => searchEl.focus(), 10);
  }

  // ---------------- 事件绑定 ----------------
  function bindShellEvents(){
    const tabsEl = document.getElementById('dwTabs');
    if(tabsEl){
      tabsEl.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-dw-tab]');
        if(!btn) return;
        const next = btn.getAttribute('data-dw-tab');
        if(next && next !== D.tab){
          D.tab = next;
          D.hunkIdx = -1;
          D.expandedFolds.clear();
          renderTabs(true);
          renderBody({ fade: true });
        }
      });
    }

    const modeSeg = document.getElementById('dwModeSeg');
    if(modeSeg){
      modeSeg.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-dw-mode]');
        if(!btn) return;
        const next = btn.getAttribute('data-dw-mode');
        if(next && next !== D.viewMode){
          D.viewMode = next;
          D.hunkIdx = -1;
          renderBody({ preserveScroll: true, animateMode: true });
        }
      });
    }

    const bindClick = (id, fn) => { const el = document.getElementById(id); if(el) el.onclick = fn; };
    bindClick('dwOnlyBtn', () => { D.onlyChanges = !D.onlyChanges; D.hunkIdx = -1; D.expandedFolds.clear(); renderBody(); });
    bindClick('dwJsonBtn', () => { D.formatJson = !D.formatJson; D.hunkIdx = -1; D.cache.clear(); renderTabs(false); renderBody(); });
    bindClick('dwNoiseBtn', () => { D.ignoreNoise = !D.ignoreNoise; D.hunkIdx = -1; D.cache.clear(); renderTabs(false); renderBody({ preserveScroll: true }); });
    bindClick('dwNoiseCfgBtn', (e) => { e.stopPropagation(); openNoisePop(e.currentTarget); });
    bindClick('dwWrapBtn', () => {
      D.wrap = !D.wrap;
      renderBody({ preserveScroll: true });
    });
    bindClick('dwPrevBtn', () => jumpHunk(-1));
    bindClick('dwNextBtn', () => jumpHunk(1));
    bindClick('dwFindBtn', () => { if(D.findOpen) closeFindBar(); else openFindBar(); });
    bindClick('dwReloadBtn', () => loadFromIntent(null, true));
    bindClick('dwFindClose', closeFindBar);
    bindClick('dwFindAa', () => {
      D.findCs = !D.findCs;
      document.getElementById('dwFindAa')?.classList.toggle('on', D.findCs);
      D.findIdx = 0;
      renderBody({ preserveScroll: true });
    });
    bindClick('dwFindRe', () => {
      D.findRe = !D.findRe;
      document.getElementById('dwFindRe')?.classList.toggle('on', D.findRe);
      D.findIdx = 0;
      renderBody({ preserveScroll: true });
    });
    bindClick('dwFindPrev', () => { if(!D.findHits.length) return; D.findIdx = (D.findIdx - 1 + D.findHits.length) % D.findHits.length; paintFindCurrent(true); });
    bindClick('dwFindNext', () => { if(!D.findHits.length) return; D.findIdx = (D.findIdx + 1) % D.findHits.length; paintFindCurrent(true); });

    const findInput = document.getElementById('dwFindInput');
    if(findInput){
      findInput.addEventListener('input', () => {
        D.findQuery = findInput.value;
        D.findIdx = 0;
        renderBody({ preserveScroll: true });
      });
      findInput.addEventListener('keydown', (e) => {
        if(e.key === 'Enter'){
          e.preventDefault();
          if(!D.findHits.length) return;
          D.findIdx = e.shiftKey
            ? ((D.findIdx - 1 + D.findHits.length) % D.findHits.length)
            : ((D.findIdx + 1) % D.findHits.length);
          paintFindCurrent(true);
        }
      });
    }

    const body = document.getElementById('dwBody');
    if(body){
      body.addEventListener('scroll', updateMinimapViewport, { passive: true });
    }

    const mm = document.getElementById('dwMinimap');
    const mmJump = (clientY) => {
      const sc = document.getElementById('dwBody');
      if(!mm || !sc) return;
      const r = mm.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientY - r.top) / Math.max(1, r.height)));
      sc.scrollTop = ratio * Math.max(0, sc.scrollHeight - sc.clientHeight);
    };
    if(mm){
      mm.addEventListener('mousedown', (e) => { D.mmDrag = true; mmJump(e.clientY); });
    }
    window.addEventListener('mousemove', (e) => { if(D.mmDrag) mmJump(e.clientY); });
    window.addEventListener('mouseup', () => { D.mmDrag = false; });
  }

  function readStoredIntent(){
    try{
      const raw = localStorage.getItem(DIFF_INTENT_KEY);
      if(!raw) return null;
      const obj = JSON.parse(raw);
      if(obj && obj.left && obj.right && obj.left.id && obj.right.id) return obj;
    }catch(e){}
    return null;
  }

  async function loadFromIntent(intent, force){
    const data = intent || readStoredIntent();
    if(!data || !data.left || !data.right){
      D.leftRef = null; D.rightRef = null;
      D.leftFlow = null; D.rightFlow = null;
      D.loading = false;
      renderAll({ animateTabs: false });
      return;
    }
    const isSameInput = !force && sameRef(D.leftRef, data.left) && sameRef(D.rightRef, data.right);
    if(isSameInput) return;

    const seq = ++D.loadSeq;
    D.leftRef = data.left;
    D.rightRef = data.right;
    D.swapped = false;
    D.loading = true;
    D.hunkIdx = -1;
    D.cache.clear();
    D.bodyCache.clear();
    D.expandedFolds.clear();
    renderAll({ animateTabs: false });

    const [resL, resR] = await Promise.all([
      loadSingleFlow(D.leftRef),
      loadSingleFlow(D.rightRef),
    ]);
    if(seq !== D.loadSeq) return;
    D.leftFlow = resL.flow;
    D.rightFlow = resR.flow;
    D.leftMissing = resL.missing;
    D.rightMissing = resR.missing;

    const [lReqB, rReqB, lRespB, rRespB] = await Promise.all([
      fetchSideBodyInfo(D.leftFlow, D.leftRef, 'req'),
      fetchSideBodyInfo(D.rightFlow, D.rightRef, 'req'),
      fetchSideBodyInfo(D.leftFlow, D.leftRef, 'resp'),
      fetchSideBodyInfo(D.rightFlow, D.rightRef, 'resp'),
    ]);
    if(seq !== D.loadSeq) return;
    D.bodyCache.set('L:req', lReqB);
    D.bodyCache.set('R:req', rReqB);
    D.bodyCache.set('L:resp', lRespB);
    D.bodyCache.set('R:resp', rRespB);
    D.loading = false;

    const order = ['respBody', 'reqBody', 'respHeaders', 'reqHeaders', 'overview'];
    let pick = 'respBody';
    for(let i = 0; i < order.length; i++){
      const m = computeTabModel(order[i]);
      if(m.diffCount > 0){ pick = order[i]; break; }
    }
    D.tab = pick;
    renderAll({ animateTabs: false, fade: true });
    if(sameRef(D.leftRef, D.rightRef) && typeof toast === 'function'){
      toast(QI18N.t('diff.same_flow_warn'), { ms: 3000 });
    }
  }

  window.initDiffWindow = function(){
    document.body.classList.add('diffwin');
    document.title = QI18N.t('win.title.diffwin') + ' — qing';
    if(typeof childTitleBarInit === 'function') childTitleBarInit();
    if(!D.mounted){
      D.mounted = true;
      window.addEventListener('storage', (e) => {
        if(!e) return;
        if(e.key === DIFF_INTENT_KEY) loadFromIntent(null, true);
      });
      window.addEventListener('resize', () => {
        if(!document.body.classList.contains('diffwin')) return;
        renderTabs(false);
        renderControls(computeTabModel(D.tab), false);
        if(D.wrap) scheduleWrapSync();
        else updateMinimapViewport();
      });
      document.addEventListener('keydown', (e) => {
        if(!document.body.classList.contains('diffwin')) return;
        if((e.ctrlKey || e.metaKey) && String(e.key || '').toLowerCase() === 'f'){
          e.preventDefault();
          openFindBar();
          return;
        }
        if(e.key === 'F7' || (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp'))){
          e.preventDefault();
          jumpHunk((e.shiftKey || e.key === 'ArrowUp') ? -1 : 1);
        }
      });
      if(window.LAYER && typeof LAYER.regEsc === 'function'){
        LAYER.regEsc({
          id: 'dwFindFloat',
          priority: 60,
          isOpen: () => D.findOpen,
          onEscape: () => closeFindBar(),
        });
      }
      if(window.QI18N && typeof QI18N.onChange === 'function'){
        QI18N.onChange(() => {
          D.cache.clear();
          document.title = QI18N.t('win.title.diffwin') + ' — qing';
          renderAll({ animateTabs: false });
        });
      }
    }
    loadFromIntent(null, false);
  };
})();
