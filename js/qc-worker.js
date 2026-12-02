/* 畫面檢查（背景執行緒）
 * 1. 讀取 MP4 / MOV 的影像軌（自己解析 moov，不需外部函式庫）
 * 2. 用 WebCodecs 解碼每一格（瀏覽器硬體解碼）
 * 3. 逐格分析：夾格、空白格、重複格、跳格、局部閃爍、雜點、雜訊突增、缺貼圖（洋紅色）、缺格
 * 不支援的格式由主執行緒逐格截圖後傳進來（feed 模式），分析方式相同。 */
'use strict';

let cancelled = false;
let feed = null; // feed 模式的分析器

self.onmessage = async (e) => {
  const m = e.data;
  if (m.type === 'cancel') { cancelled = true; return; }
  if (m.type === 'decode') {
    cancelled = false;
    self.QC_DEBUG = !!m.debug;
    try {
      const res = await runDecode(m);
      if (res) self.postMessage({ type: 'done', result: res });
    } catch (err) {
      if (err && err.code === 'UNSUPPORTED') self.postMessage({ type: 'unsupported', reason: err.message });
      else if (cancelled) self.postMessage({ type: 'cancelled' });
      else self.postMessage({ type: 'error', message: (err && err.message) || String(err) });
    }
    return;
  }
  if (m.type === 'begin') { cancelled = false; feed = new Analyzer(m.W, m.H, m.total || 1000, m.sens); feed.t0 = Date.now(); return; }
  if (m.type === 'frame') {
    try { feed.push(m.index, new Uint8ClampedArray(m.buf)); self.postMessage({ type: 'ack', index: m.index }); }
    catch (err) { self.postMessage({ type: 'error', message: err.message }); }
    return;
  }
  if (m.type === 'end') {
    try {
      const res = feed.finish();
      res.stats.mode = 'seek'; res.stats.ms = Date.now() - feed.t0;
      res.stats.width = m.width; res.stats.height = m.height;
      self.postMessage({ type: 'done', result: res });
    } catch (err) { self.postMessage({ type: 'error', message: err.message }); }
    feed = null;
  }
};

function unsupported(msg) { const e = new Error(msg); e.code = 'UNSUPPORTED'; return e; }

/* =====================================================================
 * 讀檔（本機 File 或支援 Range 的網址）
 * ===================================================================== */
function makeReader(src) {
  if (src.file) {
    return { size: async () => src.file.size, read: (s, l) => src.file.slice(s, s + l).arrayBuffer() };
  }
  let total = null, whole = null;
  async function read(s, l) {
    if (whole) return whole.slice(s, s + l);
    let r;
    try { r = await fetch(src.url, { headers: { Range: `bytes=${s}-${s + l - 1}` } }); }
    catch (e) { throw new Error('這個雲端連結不允許讀取檔案內容，無法檢查畫面（請改用本機檔案）'); }
    if (r.status === 206) {
      const cr = r.headers.get('Content-Range');
      const mm = cr && /\/(\d+)$/.exec(cr);
      if (mm) total = Number(mm[1]);
      return r.arrayBuffer();
    }
    if (r.status === 200) {
      // 伺服器不支援分段讀取：整個檔案下載一次
      const len = Number(r.headers.get('Content-Length') || 0);
      if (len > 1.5 * 1024 * 1024 * 1024) throw new Error('伺服器不支援分段讀取，檔案太大無法檢查（請改用本機檔案）');
      whole = await r.arrayBuffer(); total = whole.byteLength;
      return whole.slice(s, s + l);
    }
    throw new Error('讀取影片失敗（' + r.status + '）');
  }
  return {
    size: async () => { if (total === null) await read(0, 16); return total || Infinity; },
    read
  };
}

/* =====================================================================
 * MP4 / MOV 解析：取得影像軌的每個 sample 位置、大小、時間
 * ===================================================================== */
function fourcc(dv, off) { return String.fromCharCode(dv.getUint8(off), dv.getUint8(off + 1), dv.getUint8(off + 2), dv.getUint8(off + 3)); }
function u64(dv, off) { return dv.getUint32(off) * 4294967296 + dv.getUint32(off + 4); }
function kids(dv, start, end) {
  const out = []; let off = start;
  while (off + 8 <= end) {
    let size = dv.getUint32(off); const t = fourcc(dv, off + 4); let hdr = 8;
    if (size === 1) { size = u64(dv, off + 8); hdr = 16; } else if (size === 0) size = end - off;
    if (size < hdr || off + size > end) break;
    out.push({ type: t, start: off, body: off + hdr, end: off + size });
    off += size;
  }
  return out;
}
function child(dv, box, path) {
  let cur = box;
  for (const p of path) {
    cur = kids(dv, cur.body, cur.end).find((c) => c.type === p);
    if (!cur) return null;
  }
  return cur;
}

async function findMoov(reader) {
  const size = await reader.size();
  let off = 0, guard = 0;
  while (off < size && guard++ < 200) {
    const dv = new DataView(await reader.read(off, 16));
    if (dv.byteLength < 8) break;
    let bsize = dv.getUint32(0); const t = fourcc(dv, 4); let hdr = 8;
    if (bsize === 1) { bsize = u64(dv, 8); hdr = 16; } else if (bsize === 0) bsize = size - off;
    if (bsize < 8) break;
    if (t === 'moov') {
      if (bsize > 300 * 1024 * 1024) throw new Error('檔頭（moov）過大');
      return new DataView(await reader.read(off + hdr, bsize - hdr));
    }
    off += bsize;
  }
  throw new Error('讀不到影片的檔頭（moov），可能不是 MP4 / MOV 檔');
}

const hex2 = (n) => ('0' + n.toString(16)).slice(-2);
function reverseBits32(v) { let r = 0; for (let i = 0; i < 32; i++) { r = (r << 1) | (v & 1); v >>>= 1; } return r >>> 0; }

function codecString(type, desc) {
  if (type === 'avc1' || type === 'avc3') return type + '.' + hex2(desc[1]) + hex2(desc[2]) + hex2(desc[3]);
  if (type === 'hvc1' || type === 'hev1') {
    const b1 = desc[1], space = b1 >> 6, tier = (b1 >> 5) & 1, prof = b1 & 31;
    const compat = ((desc[2] << 24) | (desc[3] << 16) | (desc[4] << 8) | desc[5]) >>> 0;
    const cons = [desc[6], desc[7], desc[8], desc[9], desc[10], desc[11]];
    while (cons.length && cons[cons.length - 1] === 0) cons.pop();
    let s = type + '.' + ['', 'A', 'B', 'C'][space] + prof + '.' + reverseBits32(compat).toString(16) + '.' + (tier ? 'H' : 'L') + desc[12];
    cons.forEach((c) => { s += '.' + c.toString(16).toUpperCase(); });
    return s;
  }
  return null;
}

function parseVideoTrack(dv) {
  const moov = { body: 0, end: dv.byteLength };
  for (const tr of kids(dv, moov.body, moov.end).filter((b) => b.type === 'trak')) {
    const hdlr = child(dv, tr, ['mdia', 'hdlr']);
    if (!hdlr || fourcc(dv, hdlr.body + 8) !== 'vide') continue;
    const mdhd = child(dv, tr, ['mdia', 'mdhd']);
    const stbl = child(dv, tr, ['mdia', 'minf', 'stbl']);
    if (!mdhd || !stbl) continue;
    const timescale = dv.getUint8(mdhd.body) === 1 ? dv.getUint32(mdhd.body + 20) : dv.getUint32(mdhd.body + 12);
    const boxes = {};
    kids(dv, stbl.body, stbl.end).forEach((b) => { boxes[b.type] = b; });
    // 編碼格式與解碼設定
    const stsd = boxes.stsd;
    const entry = kids(dv, stsd.body + 8, stsd.end)[0];
    const type = entry.type;
    const width = dv.getUint16(entry.body + 24), height = dv.getUint16(entry.body + 26);
    let desc = null;
    kids(dv, entry.body + 78, entry.end).forEach((c) => {
      if (c.type === 'avcC' || c.type === 'hvcC') desc = new Uint8Array(dv.buffer.slice(dv.byteOffset + c.body, dv.byteOffset + c.end));
    });
    // sample 大小
    const stsz = boxes.stsz;
    const fixed = dv.getUint32(stsz.body + 4), count = dv.getUint32(stsz.body + 8);
    const size = new Uint32Array(count);
    for (let i = 0; i < count; i++) size[i] = fixed || dv.getUint32(stsz.body + 12 + i * 4);
    // chunk 位置
    let chunkOff = [];
    if (boxes.stco) { const n = dv.getUint32(boxes.stco.body + 4); for (let i = 0; i < n; i++) chunkOff.push(dv.getUint32(boxes.stco.body + 8 + i * 4)); }
    else if (boxes.co64) { const n = dv.getUint32(boxes.co64.body + 4); for (let i = 0; i < n; i++) chunkOff.push(u64(dv, boxes.co64.body + 8 + i * 8)); }
    const stsc = [];
    { const b = boxes.stsc, n = dv.getUint32(b.body + 4); for (let i = 0; i < n; i++) stsc.push([dv.getUint32(b.body + 8 + i * 12), dv.getUint32(b.body + 12 + i * 12)]); }
    const offset = new Float64Array(count);
    let si = 0;
    for (let e = 0; e < stsc.length; e++) {
      const first = stsc[e][0], per = stsc[e][1], last = e + 1 < stsc.length ? stsc[e + 1][0] - 1 : chunkOff.length;
      for (let c = first; c <= last && si < count; c++) {
        let o = chunkOff[c - 1];
        for (let k = 0; k < per && si < count; k++) { offset[si] = o; o += size[si]; si++; }
      }
    }
    // 時間
    const dts = new Float64Array(count), cts = new Float64Array(count);
    const deltas = {};
    { const b = boxes.stts, n = dv.getUint32(b.body + 4); let t = 0, i = 0;
      for (let e = 0; e < n; e++) {
        const c = dv.getUint32(b.body + 8 + e * 8), d = dv.getUint32(b.body + 12 + e * 8);
        deltas[d] = (deltas[d] || 0) + c;
        for (let k = 0; k < c && i < count; k++) { dts[i++] = t; t += d; }
      } }
    cts.set(dts);
    if (boxes.ctts) {
      const b = boxes.ctts, n = dv.getUint32(b.body + 4); let i = 0;
      for (let e = 0; e < n; e++) {
        const c = dv.getUint32(b.body + 8 + e * 8), o = dv.getInt32(b.body + 12 + e * 8);
        for (let k = 0; k < c && i < count; k++) { cts[i] = dts[i] + o; i++; }
      }
    }
    const key = new Uint8Array(count);
    if (boxes.stss) { const b = boxes.stss, n = dv.getUint32(b.body + 4); for (let e = 0; e < n; e++) { const s = dv.getUint32(b.body + 8 + e * 4); if (s >= 1 && s <= count) key[s - 1] = 1; } }
    else key.fill(1);
    let best = 0, frameDur = 0;
    Object.keys(deltas).forEach((d) => { if (deltas[d] > best) { best = deltas[d]; frameDur = Number(d); } });
    return { type, width, height, desc, timescale, count, size, offset, cts, key, frameDur };
  }
  throw new Error('找不到影像軌');
}

/* =====================================================================
 * 解碼（WebCodecs）
 * ===================================================================== */
async function runDecode(m) {
  if (typeof VideoDecoder === 'undefined' || typeof OffscreenCanvas === 'undefined') throw unsupported('瀏覽器不支援 WebCodecs');
  const t0 = Date.now();
  const reader = makeReader(m.src);
  const tr = parseVideoTrack(await findMoov(reader));
  const codec = tr.desc ? codecString(tr.type, tr.desc) : null;
  if (!codec) throw unsupported('不支援的編碼格式：' + tr.type);
  const config = { codec, codedWidth: tr.width, codedHeight: tr.height, description: tr.desc };
  let sup = null;
  try { sup = await VideoDecoder.isConfigSupported(config); } catch (e) { sup = null; }
  if (!sup || !sup.supported) throw unsupported('瀏覽器無法解碼 ' + codec);

  const scale = Math.min(1, m.maxW / tr.width);
  const W = Math.max(16, Math.round(tr.width * scale / 2) * 2), H = Math.max(16, Math.round(tr.height * scale / 2) * 2);
  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const A = new Analyzer(W, H, tr.count, m.sens);
  let minCts = Infinity;
  for (let i = 0; i < tr.count; i++) if (tr.cts[i] < minCts) minCts = tr.cts[i];
  const durUs = tr.frameDur / tr.timescale * 1e6;
  const t0us = minCts / tr.timescale * 1e6;
  let done = 0, lastPost = 0, decodeErr = null;

  const dec = new VideoDecoder({
    output: (vf) => {
      try {
        if (!cancelled && !decodeErr) {
          const idx = Math.round((vf.timestamp - t0us) / durUs);
          ctx.drawImage(vf, 0, 0, W, H);
          A.push(idx, ctx.getImageData(0, 0, W, H).data);
        }
      } catch (e) { decodeErr = e; }
      finally { vf.close(); }
      done++;
      const now = Date.now();
      if (now - lastPost > 200) { lastPost = now; self.postMessage({ type: 'progress', done, total: tr.count }); }
    },
    error: (e) => { decodeErr = e; }
  });
  dec.configure(config);

  const waitQueue = () => new Promise((r) => {
    if (dec.decodeQueueSize <= 8) { r(); return; }
    let fin = false;
    const go = () => { if (!fin) { fin = true; r(); } };
    try { dec.addEventListener('dequeue', go, { once: true }); } catch (e) { /* 舊版沒有 dequeue 事件 */ }
    setTimeout(go, 20);
  });

  const n = tr.count;
  for (let i = 0; i < n;) {
    // 一次讀一段連續的資料（最多 8MB）
    let j = i, start = tr.offset[i], end = tr.offset[i] + tr.size[i];
    while (j + 1 < n) {
      const o = tr.offset[j + 1], s = tr.size[j + 1];
      if (o < end || o - end > 1048576 || o + s - start > 8388608) break;
      j++; end = o + s;
    }
    const buf = await reader.read(start, end - start);
    for (let k = i; k <= j; k++) {
      if (cancelled) { try { dec.close(); } catch (e) { /* ignore */ } self.postMessage({ type: 'cancelled' }); return null; }
      if (decodeErr) throw new Error('解碼失敗：' + (decodeErr.message || decodeErr));
      while (dec.decodeQueueSize > 8) await waitQueue();
      dec.decode(new EncodedVideoChunk({
        type: tr.key[k] ? 'key' : 'delta',
        timestamp: Math.round(tr.cts[k] / tr.timescale * 1e6),
        duration: Math.round(durUs),
        data: new Uint8Array(buf, tr.offset[k] - start, tr.size[k])
      }));
    }
    i = j + 1;
  }
  await dec.flush();
  try { dec.close(); } catch (e) { /* ignore */ }
  if (cancelled) { self.postMessage({ type: 'cancelled' }); return null; }
  if (decodeErr) throw new Error('解碼失敗：' + (decodeErr.message || decodeErr));
  self.postMessage({ type: 'progress', done: n, total: n });
  const res = A.finish();
  res.stats.mode = 'webcodecs'; res.stats.codec = codec; res.stats.ms = Date.now() - t0;
  res.stats.width = tr.width; res.stats.height = tr.height;
  return res;
}

/* =====================================================================
 * 分析
 * ===================================================================== */
const SC = 4;            // 小圖縮小倍數（算差異用）
const BX = 16, BY = 9;   // 局部閃爍的區塊
const NX = 8, NY = 6;    // 雜訊估算的區塊
const MX = 32, MY = 18;  // 洋紅色偵測的格子
const PX = 48, PY = 27, PR = 3, PW = 10; // 物件突然消失／出現：細格子、對位搜尋範圍、快速移動的搜尋範圍（小圖像素）

function Analyzer(W, H, total, sens) {
  this.W = W; this.H = H;
  this.s = sens === 'low' ? 1.5 : sens === 'high' ? 0.7 : 1;
  this.sens = sens || 'mid';
  this.sw = Math.floor(W / SC); this.sh = Math.floor(H / SC);
  this.cap = Math.max(16, total + 8);
  this.n = 0;
  this.idx = new Int32Array(this.cap);
  this.d = new Float32Array(this.cap);   // 和前一格的差異
  this.d2 = new Float32Array(this.cap);  // 前一格和後一格的差異
  this.d3 = new Float32Array(this.cap);  // 前兩格和後一格的差異（兩格夾格）
  this.mean = new Float32Array(this.cap);
  this.std = new Float32Array(this.cap);
  this.bd = new Float32Array(this.cap * BX * BY);
  this.bd2 = new Float32Array(this.cap * BX * BY);
  this.nz = new Float32Array(this.cap * NX * NY);
  this.ff = new Map();   // 序號 → 雜點 [{x,y,v,dark}]
  this.mag = new Map();  // 序號 → 洋紅色區塊
  this.gaps = [];
  this.Y = [0, 1, 2, 3].map(() => new Uint8Array(W * H));
  this.S = [0, 1, 2, 3].map(() => new Float32Array(this.sw * this.sh));
  // 對照表
  this.sbx = new Uint8Array(this.sw); this.sby = new Uint8Array(this.sh);
  for (let x = 0; x < this.sw; x++) this.sbx[x] = Math.min(BX - 1, Math.floor(x * BX / this.sw));
  for (let y = 0; y < this.sh; y++) this.sby[y] = Math.min(BY - 1, Math.floor(y * BY / this.sh));
  this.bcount = new Float32Array(BX * BY);
  for (let y = 0; y < this.sh; y++) for (let x = 0; x < this.sw; x++) this.bcount[this.sbx[x] + BX * this.sby[y]]++;
  this.nbx = new Uint8Array(W); this.nby = new Uint8Array(H);
  for (let x = 0; x < W; x++) this.nbx[x] = Math.min(NX - 1, Math.floor(x * NX / W));
  for (let y = 0; y < H; y++) this.nby[y] = Math.min(NY - 1, Math.floor(y * NY / H));
  this.mcx = new Uint8Array(W); this.mcy = new Uint8Array(H);
  for (let x = 0; x < W; x++) this.mcx[x] = Math.min(MX - 1, Math.floor(x * MX / W));
  for (let y = 0; y < H; y++) this.mcy[y] = Math.min(MY - 1, Math.floor(y * MY / H));
  this.flat = new Uint8Array(this.sw * this.sh);
  this.lastIdx = null;
  // 細格子（物件突然消失／出現）
  this.pcx0 = new Int32Array(PX + 1); for (let i = 0; i <= PX; i++) this.pcx0[i] = Math.floor(i * this.sw / PX);
  this.pcy0 = new Int32Array(PY + 1); for (let i = 0; i <= PY; i++) this.pcy0[i] = Math.floor(i * this.sh / PY);
  this.spx = new Uint8Array(this.sw); this.spy = new Uint8Array(this.sh);
  for (let x = 0; x < this.sw; x++) this.spx[x] = Math.min(PX - 1, Math.floor(x * PX / this.sw));
  for (let y = 0; y < this.sh; y++) this.spy[y] = Math.min(PY - 1, Math.floor(y * PY / this.sh));
  this.pcount = new Float32Array(PX * PY);
  for (let y = 0; y < this.sh; y++) for (let x = 0; x < this.sw; x++) this.pcount[this.spx[x] + PX * this.spy[y]]++;
  this.pfd = new Float32Array(4 * PX * PY); // 最近 4 格：每個細格子和前一格的差異（未對位）
  this.pop = new Map();
  this.hx = 0; this.hy = 0; // 上一次找到的位移（先試這個，比較快）
}

// 搜尋順序：由近到遠
const OFFS = {};
function offsets(R) {
  if (!OFFS[R]) {
    const o = [];
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) o.push([dx, dy]);
    o.sort((a, b) => (a[0] * a[0] + a[1] * a[1]) - (b[0] * b[0] + b[1] * b[1]));
    OFFS[R] = o;
  }
  return OFFS[R];
}

// 細格子 i 在 p 的內容，到 q 的 ±R 範圍內找最像的位置；差異到 cap 就不再算（只想知道「有沒有低於 cap」）
Analyzer.prototype.mc1 = function (p, q, i, R, cap) {
  const sw = this.sw, sh = this.sh, cx = i % PX, cy = (i / PX) | 0;
  const x0 = this.pcx0[cx], x1 = this.pcx0[cx + 1], y0 = this.pcy0[cy], y1 = this.pcy0[cy + 1];
  const area = (x1 - x0) * (y1 - y0);
  if (area <= 0) return 0;
  let best = cap * area, bx = 0, by = 0;
  const tryOff = (dx, dy) => {
    if (y0 + dy < 0 || y1 + dy > sh || x0 + dx < 0 || x1 + dx > sw) return;
    let s = 0;
    for (let y = y0; y < y1 && s < best; y++) {
      const r = y * sw, r2 = (y + dy) * sw + dx;
      for (let x = x0; x < x1; x++) { const v = p[r + x] - q[r2 + x]; s += v < 0 ? -v : v; }
    }
    if (s < best) { best = s; bx = dx; by = dy; }
  };
  if (Math.abs(this.hx) <= R && Math.abs(this.hy) <= R) tryOff(this.hx, this.hy);
  const o = offsets(R);
  for (let k = 0; k < o.length; k++) tryOff(o[k][0], o[k][1]);
  if (best >= cap * area) return cap; // 沒有低於 cap 的位置（直接回傳 cap，避免除法誤差變成「略低於 cap」）
  this.hx = bx; this.hy = by;
  return best / area;
};

// 對位後的差異（雙向取大）：移動中的東西找得到位置 → 小；突然消失或出現的東西找不到 → 大。結果最多到 cap
Analyzer.prototype.mc = function (a, b, i, R, cap) {
  const u = this.mc1(a, b, i, R, cap);
  return u >= cap ? cap : Math.max(u, this.mc1(b, a, i, R, cap));
};

// 第 c 格（和前一格比）：這一格對不起來、之後一直維持、前後格和周圍都對得起來、附近也找不到移走的同一個東西
Analyzer.prototype.popCheck = function (c) {
  const NP = PX * PY, s = this.s, fd = this.pfd, E = 14 * s;
  const fp = ((c - 1) % 4) * NP, fc = (c % 4) * NP, fn = ((c + 1) % 4) * NP;
  const S2 = this.S[(c - 2) % 4], Sa = this.S[(c - 1) % 4], Sc = this.S[c % 4], Sn = this.S[(c + 1) % 4];
  // 「對位後差異 ≤ cap」：沒對位就已經夠小的不用再算
  const low = (f, A, B, j, cap) => f <= cap || this.mc(A, B, j, PR, cap) < cap;
  const cells = [], det = [];
  let emax = 0;
  for (let i = 0; i < NP; i++) {
    const p0 = fd[fc + i];
    if (p0 < E) continue;
    if (!low(fd[fn + i], Sn, Sc, i, Math.max(2, 0.15 * p0))) continue;   // 變了之後下一格穩定
    if (this.mc(Sc, Sa, i, PR, E) < E) continue;                          // 對位後還是不一樣
    const e = this.mc(Sc, Sa, i, PR, p0 + 1);
    if (!low(fd[fn + i], Sn, Sc, i, Math.max(2, 0.15 * e))) continue;
    if (!low(fd[fp + i], Sa, S2, i, 0.4 * e)) continue;                    // 變之前也穩定
    const x = i % PX, y = (i / PX) | 0;
    let hot = 0, bad = false;
    for (let dy = -1; dy <= 1 && !bad; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= PX || yy >= PY) continue;
      const j = yy * PX + xx;
      // 周圍在前後格都要對得起來（不是一大片在亂動）
      if (!low(fd[fp + j], Sa, S2, j, 0.2 * e) || !low(fd[fn + j], Sn, Sc, j, 0.2 * e)) { bad = true; break; }
      if (!low(fd[fc + j], Sc, Sa, j, 0.5 * e)) hot++;
    }
    if (bad || hot > 2) continue;
    if (this.mc(Sn, Sa, i, PR, 0.8 * e) < 0.8 * e) continue;               // 下一格又變回來 → 單格閃爍
    if (this.mc(Sc, Sa, i, PW, 0.4 * e) < 0.4 * e) continue;               // 附近找得到 → 快速移動的小東西
    cells.push(i); emax = Math.max(emax, e);
    if (self.QC_DEBUG) det.push([i, Math.round(e)]);
    if (cells.length > 40) break;
  }
  if (cells.length) this.pop.set(c, { cells, e: Math.round(emax * 10) / 10, det });
};

Analyzer.prototype.grow = function () {
  const cap = this.cap * 2;
  const g = (a, k) => { const b = new a.constructor(cap * (k || 1)); b.set(a); return b; };
  this.idx = g(this.idx); this.d = g(this.d); this.d2 = g(this.d2); this.d3 = g(this.d3);
  this.mean = g(this.mean); this.std = g(this.std);
  this.bd = g(this.bd, BX * BY); this.bd2 = g(this.bd2, BX * BY); this.nz = g(this.nz, NX * NY);
  this.cap = cap;
};

// 兩張小圖的平均絕對差；blockOut 有給就順便算每個區塊
Analyzer.prototype.mad = function (a, b, blockOut, bo) {
  const sw = this.sw, sh = this.sh, sbx = this.sbx, sby = this.sby;
  let sum = 0;
  if (blockOut) for (let i = 0; i < BX * BY; i++) blockOut[bo + i] = 0;
  for (let y = 0; y < sh; y++) {
    const row = y * sw, by = BX * sby[y];
    for (let x = 0; x < sw; x++) {
      const v = a[row + x] - b[row + x], av = v < 0 ? -v : v;
      sum += av;
      if (blockOut) blockOut[bo + sbx[x] + by] += av;
    }
  }
  if (blockOut) for (let i = 0; i < BX * BY; i++) blockOut[bo + i] /= this.bcount[i] || 1;
  return sum / (sw * sh);
};

Analyzer.prototype.push = function (frameIdx, rgba) {
  if (this.lastIdx !== null) {
    if (frameIdx === this.lastIdx) return;               // 重複的時間戳記
    if (frameIdx > this.lastIdx + 1) this.gaps.push({ k: this.n, from: this.lastIdx + 1, to: frameIdx - 1 });
  }
  this.lastIdx = frameIdx;
  if (this.n >= this.cap - 2) this.grow();
  const k = this.n++;
  const W = this.W, H = this.H, sw = this.sw, sh = this.sh;
  const Y = this.Y[k % 4], S = this.S[k % 4];
  this.idx[k] = frameIdx;

  // 亮度＋洋紅色格子
  const mc = new Uint32Array(MX * MY);
  const mcx = this.mcx, mcy = this.mcy;
  for (let y = 0, p = 0, i = 0; y < H; y++) {
    const my = MX * mcy[y];
    for (let x = 0; x < W; x++, p += 4, i++) {
      const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
      Y[i] = (r * 77 + g * 150 + b * 29) >> 8;
      if (r > 215 && b > 215 && g < 60 && r - b < 40 && b - r < 40) mc[mcx[x] + my]++;
    }
  }
  // 小圖、平均、標準差
  let sum = 0, sum2 = 0;
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      let s = 0;
      for (let yy = 0; yy < SC; yy++) {
        const r = (y * SC + yy) * W + x * SC;
        for (let xx = 0; xx < SC; xx++) s += Y[r + xx];
      }
      s /= SC * SC;
      S[y * sw + x] = s; sum += s; sum2 += s * s;
    }
  }
  const np = sw * sh, mean = sum / np;
  this.mean[k] = mean;
  this.std[k] = Math.sqrt(Math.max(0, sum2 / np - mean * mean));

  // 雜訊（Immerkær 快速估算，只取平坦區域，避免邊緣干擾）
  const flat = this.flat;
  for (let y = 1; y < sh - 1; y++) for (let x = 1; x < sw - 1; x++) {
    const i = y * sw + x;
    const gx = S[i + 1] - S[i - 1], gy = S[i + sw] - S[i - sw];
    flat[i] = (gx < 0 ? -gx : gx) + (gy < 0 ? -gy : gy) < 16 ? 1 : 0;
  }
  const nzS = new Float64Array(NX * NY), nzC = new Uint32Array(NX * NY);
  const nbx = this.nbx, nby = this.nby;
  for (let y = SC; y < H - SC; y += 2) {
    const row = y * W, srow = (y / SC | 0) * sw, ny = NX * nby[y];
    for (let x = SC; x < W - SC; x += 2) {
      if (!flat[srow + (x / SC | 0)]) continue;
      const i = row + x;
      let c = Y[i - W - 1] - 2 * Y[i - W] + Y[i - W + 1] - 2 * Y[i - 1] + 4 * Y[i] - 2 * Y[i + 1] + Y[i + W - 1] - 2 * Y[i + W] + Y[i + W + 1];
      if (c < 0) c = -c;
      const b = nbx[x] + ny;
      nzS[b] += c; nzC[b]++;
    }
  }
  const nzo = k * NX * NY, K = Math.sqrt(Math.PI / 2) / 6;
  const minCnt = (W * H) / (NX * NY) / 4 * 0.05;
  for (let b = 0; b < NX * NY; b++) this.nz[nzo + b] = nzC[b] > minCnt ? K * nzS[b] / nzC[b] : NaN;

  // 洋紅色區塊
  const cellArea = (W / MX) * (H / MY);
  const cells = [];
  for (let c = 0; c < MX * MY; c++) if (mc[c] > cellArea * 0.3) cells.push(c);
  if (cells.length) {
    let total = 0; cells.forEach((c) => { total += mc[c]; });
    if (total > W * H * 0.0005 * this.s) this.mag.set(k, gridBoxes(cells, MX, MY));
  }

  // 和前面的格比較
  const NB = BX * BY;
  if (k >= 1) this.d[k] = this.mad(S, this.S[(k - 1) % 4], this.bd, k * NB);
  if (k >= 2) {
    this.d2[k - 1] = this.mad(S, this.S[(k - 2) % 4], this.bd2, (k - 1) * NB);
    this.fireflies(k - 1);
  }
  if (k >= 3) this.d3[k - 1] = this.mad(S, this.S[(k - 3) % 4]);

  // 物件突然消失／出現：先算每個細格子和前一格的差異（便宜），可疑的才在 popCheck 做對位比較
  if (k >= 1) {
    const prev = this.S[(k - 1) % 4], NP = PX * PY, fo = (k % 4) * NP, fd = this.pfd;
    const spx = this.spx, spy = this.spy, pc = this.pcount;
    fd.fill(0, fo, fo + NP);
    for (let y = 0; y < sh; y++) {
      const row = y * sw, cy = fo + PX * spy[y];
      for (let x = 0; x < sw; x++) { const v = S[row + x] - prev[row + x]; fd[cy + spx[x]] += v < 0 ? -v : v; }
    }
    for (let i = 0; i < NP; i++) fd[fo + i] /= (pc[i] || 1);
    if (k >= 3) this.popCheck(k - 1);
  }
};

// 雜點：只出現在這一格、比周圍亮（或暗）很多的孤立小點
Analyzer.prototype.fireflies = function (j) {
  const W = this.W, H = this.H;
  const p = this.Y[(j - 1) % 4], c = this.Y[j % 4], n = this.Y[(j + 1) % 4];
  const base = 45 * this.s;
  const T = new Float32Array(NX * NY), nzo = j * NX * NY;
  for (let b = 0; b < NX * NY; b++) { const z = this.nz[nzo + b]; T[b] = Math.max(base, isNaN(z) ? base : 5 * z); }
  const nbx = this.nbx, nby = this.nby;
  const pts = [];
  const R = 3, TR = 4;
  for (let y = R + 1; y < H - R - 1; y++) {
    const row = y * W, ny = NX * nby[y];
    for (let x = R + 1; x < W - R - 1; x++) {
      const i = row + x, v = c[i], l = c[i - R], r = c[i + R];
      const t = T[nbx[x] + ny];
      let dark;
      if (v - l >= t && v - r >= t) dark = false;
      else if (l - v >= t && r - v >= t) dark = true;
      else continue;
      // 3×3 內必須是最亮（最暗）
      let ok = true;
      for (let dy = -1; dy <= 1 && ok; dy++) for (let dx = -1; dx <= 1; dx++) {
        const q = c[i + dy * W + dx];
        if (dark ? q < v : q > v) { ok = false; break; }
      }
      if (!ok) continue;
      // 7×7 外框每一點都要差很多（取外框中最接近中心亮度的值）
      let ringNear = dark ? 255 : 0;
      for (let d = -R; d <= R; d++) {
        const a1 = c[i - R * W + d], a2 = c[i + R * W + d], a3 = c[i + d * W - R], a4 = c[i + d * W + R];
        if (dark) ringNear = Math.min(ringNear, a1, a2, a3, a4); else ringNear = Math.max(ringNear, a1, a2, a3, a4);
      }
      if (dark ? ringNear - v < t : v - ringNear < t) continue;
      // 前後格同一位置附近也有 → 是畫面本來的亮點（星星、反光），不算
      const half = t * 0.5;
      let persist = false;
      for (let dy = -TR; dy <= TR && !persist; dy++) {
        const yy = y + dy; if (yy < 0 || yy >= H) continue;
        for (let dx = -TR; dx <= TR; dx++) {
          const xx = x + dx; if (xx < 0 || xx >= W) continue;
          const q = yy * W + xx;
          if (dark ? (p[q] <= v + half || n[q] <= v + half) : (p[q] >= v - half || n[q] >= v - half)) { persist = true; break; }
        }
      }
      if (persist) continue;
      // 前後格附近也有類似的孤立小點 → 是移動中的粒子（火花、灰塵），不是雜點
      if (this.nearPeak(p, x, y, v, t, dark) || this.nearPeak(n, x, y, v, t, dark)) continue;
      pts.push({ x, y, v, dark, c: dark ? ringNear - v : v - ringNear, t });
      if (pts.length > 400) break;
    }
    if (pts.length > 400) break;
  }
  if (pts.length) this.ff.set(j, pts);
};

// 在 (x,y) 附近 ±24 像素找亮度相近、而且比周圍亮（暗）很多的小點
Analyzer.prototype.nearPeak = function (img, x, y, v, t, dark) {
  const W = this.W, H = this.H, RR = 24, half = t * 0.5;
  for (let yy = Math.max(3, y - RR); yy <= Math.min(H - 4, y + RR); yy++) {
    const row = yy * W;
    for (let xx = Math.max(3, x - RR); xx <= Math.min(W - 4, x + RR); xx++) {
      const i = row + xx, q = img[i];
      if (dark ? q > v + half : q < v - half) continue;
      const a = img[i - 3], b = img[i + 3], c = img[i - 3 * W], d = img[i + 3 * W];
      if (dark ? (a - q >= half && b - q >= half && c - q >= half && d - q >= half)
        : (q - a >= half && q - b >= half && q - c >= half && q - d >= half)) return true;
    }
  }
  return false;
};

// 格子 → 相連區塊的外框（0–1）
function gridBoxes(cells, GX, GY) {
  const set = new Set(cells), seen = new Set(), boxes = [];
  cells.forEach((c0) => {
    if (seen.has(c0)) return;
    let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
    const st = [c0]; seen.add(c0);
    while (st.length) {
      const c = st.pop(), x = c % GX, y = (c / GX) | 0;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      [[1, 0], [-1, 0], [0, 1], [0, -1]].forEach(([dx, dy]) => {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= GX || ny >= GY) return;
        const q = ny * GX + nx;
        if (set.has(q) && !seen.has(q)) { seen.add(q); st.push(q); }
      });
    }
    boxes.push([r3(x0 / GX), r3(y0 / GY), r3((x1 - x0 + 1) / GX), r3((y1 - y0 + 1) / GY)]);
  });
  return boxes.slice(0, 8);
}
function r3(v) { return Math.round(v * 1000) / 1000; }

// 鄰近的點合併成框（像素）→ 0–1
function clusterPoints(pts, W, H) {
  const boxes = [];
  pts.forEach((pt) => {
    let b = boxes.find((b) => pt.x >= b[0] - 10 && pt.x <= b[2] + 10 && pt.y >= b[1] - 10 && pt.y <= b[3] + 10);
    if (b) { b[0] = Math.min(b[0], pt.x); b[1] = Math.min(b[1], pt.y); b[2] = Math.max(b[2], pt.x); b[3] = Math.max(b[3], pt.y); b[4]++; }
    else boxes.push([pt.x, pt.y, pt.x, pt.y, 1]);
  });
  const pad = Math.max(6, W * 0.006);
  return boxes.slice(0, 30).map((b) => {
    const x0 = Math.max(0, b[0] - pad), y0 = Math.max(0, b[1] - pad), x1 = Math.min(W, b[2] + pad + 1), y1 = Math.min(H, b[3] + pad + 1);
    return [r3(x0 / W), r3(y0 / H), r3((x1 - x0) / W), r3((y1 - y0) / H)];
  });
}

/* 掃完之後：依整段的統計找出問題 */
Analyzer.prototype.finish = function () {
  const n = this.n, s = this.s, NB = BX * BY, NZ = NX * NY;
  const d = this.d, d2 = this.d2, d3 = this.d3, idx = this.idx;
  const issues = [];
  const tmp = new Float64Array(64);
  const median = (cnt) => {
    if (!cnt) return NaN;
    const a = tmp.subarray(0, cnt).sort();
    return cnt % 2 ? a[cnt >> 1] : (a[cnt / 2 - 1] + a[cnt / 2]) / 2;
  };
  // 視窗中位數（只在同一個鏡頭內）
  const shotOf = new Int32Array(n);
  const wmed = (get, k, r, skip) => {
    let c = 0;
    const lo = Math.max(0, k - r), hi = Math.min(n - 1, k + r);
    for (let j = lo; j <= hi; j++) {
      if (j === k || shotOf[j] !== shotOf[k]) continue;
      if (skip && skip(j)) continue;
      const v = get(j);
      if (!isNaN(v) && c < 64) tmp[c++] = v;
    }
    return median(c);
  };

  // 每格的雜訊量（區塊中位數）；雜訊會墊高格與格之間的差異，判斷跳格時要扣掉
  const frameNz = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    let c = 0;
    for (let b = 0; b < NZ; b++) { const z = this.nz[k * NZ + b]; if (!isNaN(z) && c < 64) tmp[c++] = z; }
    frameNz[k] = median(c);
  }
  const floor = (k) => (isNaN(frameNz[k]) ? 0 : 0.3 * frameNz[k]);
  const hard = new Uint8Array(n); // 閃格、空白格

  // 1. 剪接點（鏡頭切換）
  const m0 = new Float32Array(n);
  for (let k = 1; k < n; k++) {
    let c = 0;
    for (let j = Math.max(1, k - 8); j <= Math.min(n - 1, k + 8); j++) if (j !== k) tmp[c++] = d[j];
    m0[k] = median(c) || 0;
  }
  const cut = new Uint8Array(n);
  for (let k = 1; k < n; k++) {
    if (d[k] > Math.max(18 * s, 5 * m0[k]) && (k + 1 >= n || d2[k] > 0.6 * d[k])) cut[k] = 1;
  }
  for (let k = 1, sh = 0; k < n; k++) { if (cut[k]) sh++; shotOf[k] = sh; }

  // 動作量（同鏡頭、排除剪接點）
  const motion = new Float32Array(n);
  for (let k = 1; k < n; k++) motion[k] = wmed((j) => (j >= 1 && !cut[j] ? d[j] : NaN), k, 8) || 0;

  const solid = new Uint8Array(n);
  for (let k = 0; k < n; k++) if (this.std[k] < 1.5) solid[k] = 1;
  const flagged = new Uint8Array(n); // 已經被歸類（避免同一格重複列出）
  const F = (k) => idx[k];
  const add = (o) => { issues.push(o); };

  // 2. 空白格（全黑 / 全白 / 單色）
  for (let k = 0; k < n;) {
    if (!solid[k]) { k++; continue; }
    let e = k; while (e + 1 < n && solid[e + 1]) e++;
    const len = e - k + 1, mean = this.mean[k];
    const what = mean < 16 ? '全黑' : mean > 235 ? '全白' : '單色';
    const edge = k === 0 || e === n - 1;
    if (edge) add({ type: 'blank', sev: 'info', inF: F(k), outF: F(e), detail: `${k === 0 ? '片頭' : '片尾'}${what}畫面 ${len} 格（如果是刻意的黑場可以忽略）` });
    else if (len <= 3) add({ type: 'blank', sev: 'err', inF: F(k), outF: F(e), detail: `${what}畫面 ${len} 格夾在中間：可能是沒算出來或輸出失敗的格` });
    else add({ type: 'blank', sev: 'info', inF: F(k), outF: F(e), detail: `中段${what}畫面 ${len} 格（如果是刻意的黑場可以忽略）` });
    for (let j = k; j <= e; j++) flagged[j] = hard[j] = 1;
    k = e + 1;
  }

  // 3. 夾格／閃格：這一格和前後都差很多，前後兩格卻很像
  for (let k = 1; k < n - 1; k++) {
    if (flagged[k]) continue;
    const a1 = d[k], a2 = d[k + 1], b = d2[k], mn = Math.min(a1, a2);
    const thr = Math.max(6 * s, 4 * Math.max(motion[k - 1] || 0, 0.3));
    if (mn > thr && b < 0.4 * mn) {
      add({ type: 'flash', sev: 'err', inF: F(k), outF: F(k), detail: `單格閃格：這一格和前後格差異很大（${mn.toFixed(1)}），前後兩格卻很相似（${b.toFixed(1)}）。可能是錯誤的算圖格、插錯的格或剪接殘留` });
      flagged[k] = hard[k] = 1; cut[k] = 0; if (k + 1 < n) cut[k + 1] = 0;
    }
  }
  for (let k = 2; k < n - 1; k++) {
    if (flagged[k] || flagged[k - 1]) continue;
    const a1 = d[k - 1], a2 = d[k + 1], b = d3[k], mn = Math.min(a1, a2);
    const thr = Math.max(6 * s, 4 * Math.max(motion[k - 2] || 0, 0.3));
    if (mn > thr && b < 0.4 * mn) {
      add({ type: 'flash', sev: 'err', inF: F(k - 1), outF: F(k), detail: `兩格閃格：這兩格和前後差異很大，前後畫面卻接得起來。可能是錯誤的算圖格或剪接殘留` });
      flagged[k] = flagged[k - 1] = hard[k] = hard[k - 1] = 1; cut[k - 1] = 0; if (k + 1 < n) cut[k + 1] = 0;
    }
  }
  // 只有 1–2 格的鏡頭（剪接夾格）
  for (let k = 1; k < n - 1; k++) {
    if (!cut[k] || flagged[k]) continue;
    if (cut[k + 1]) { add({ type: 'flash', sev: 'err', inF: F(k), outF: F(k), detail: '夾格：只有 1 格的鏡頭（前後都是剪接點），通常是剪接時殘留的格' }); flagged[k] = hard[k] = 1; }
    else if (k + 2 < n && cut[k + 2] && !flagged[k + 1]) { add({ type: 'flash', sev: 'err', inF: F(k), outF: F(k + 1), detail: '夾格：只有 2 格的鏡頭（前後都是剪接點），請確認是否為剪接殘留' }); flagged[k] = flagged[k + 1] = hard[k] = hard[k + 1] = 1; }
  }

  // 4. 重複格（停格）
  const dupThr = 0.08 / s;
  const isDup = (k) => k >= 1 && !cut[k] && !solid[k] && d[k] < dupThr;
  const dupCtx = new Float32Array(n);
  for (let k = 1; k < n; k++) dupCtx[k] = wmed((j) => (j >= 1 && !cut[j] && d[j] >= dupThr ? d[j] : NaN), k, 10) || 0;
  // 規律的重複格（每 2–6 格重複一格）：幀率轉換（24→30）或變速，整段合成一筆「提示」
  const cadence = []; // [起, 迄, 間隔]
  const dupRuns = (a, b, sh) => {
    const st = [];
    for (let j = Math.max(1, a); j <= Math.min(n - 1, b); j++) {
      if (shotOf[j] !== sh || !isDup(j)) continue;
      if (!st.length || j - st[st.length - 1].e > 1) st.push({ s: j, e: j }); else st[st.length - 1].e = j;
    }
    return st;
  };
  for (let k = 1; k < n;) {
    if (!isDup(k) || flagged[k]) { k++; continue; }
    let e = k; while (e + 1 < n && isDup(e + 1)) e++;
    const runs = dupRuns(k - 15, e + 15, shotOf[k]);
    if (runs.length >= 3 && e - k < 2) {
      const gaps = []; for (let q = 1; q < runs.length; q++) gaps.push(runs[q].s - runs[q - 1].s);
      gaps.sort((a, b) => a - b);
      const g = gaps[gaps.length >> 1];
      if (g >= 2 && g <= 6) {
        const last = cadence[cadence.length - 1];
        if (last && k - last[1] <= 8) { last[1] = e; } else cadence.push([k - 1, e, g]);
        for (let j = k; j <= e; j++) flagged[j] = 1;
        k = e + 1; continue;
      }
    }
    // 一拍二（每格重複一次）或刻意的慢動作：附近重複的比例很高就不列出
    let dc = 0, tc = 0;
    for (let j = Math.max(1, k - 12); j <= Math.min(n - 1, e + 12); j++) { if (shotOf[j] !== shotOf[k]) continue; tc++; if (isDup(j)) dc++; }
    const ctx = dupCtx[k];
    if (ctx > Math.max(0.3, 5 * d[k]) && dc / Math.max(1, tc) < 0.3 + (e - k + 1) / Math.max(1, tc)) {
      const len = e - k + 1;
      add({ type: 'dup', sev: 'warn', inF: F(k - 1), outF: F(e), detail: `重複格：連續 ${len + 1} 格畫面相同（前後畫面都在動）。可能是算圖重複輸出、少算一格被補上，或停格` });
      for (let j = k; j <= e; j++) flagged[j] = 1;
    }
    k = e + 1;
  }
  cadence.forEach(([a, b, g]) => {
    add({ type: 'dup', sev: 'info', inF: F(a), outF: F(b),
      detail: `規律的重複格：這段大約每 ${g} 格就有 1 格和前一格相同。通常是幀率轉換（例如 24→30 fps）或變速（慢動作）造成；如果不是刻意的，請檢查輸出設定` });
  });

  // 5. 疑似跳格（少一格：動作量突然變成前後的兩倍左右）
  const R = s >= 1.5 ? 2.3 : s <= 0.7 ? 1.6 : 1.85;
  // 規律出現的「變快」（每 3–6 格一次）是幀率轉換造成的，不是少一格
  const spike = (j, sh, fl, m) => j >= 1 && j < n && shotOf[j] === sh && !cut[j] && d[j] - fl > 1.35 * m;
  const periodic = (k, fl, m) => {
    const sh = shotOf[k];
    for (let P = 3; P <= 6; P++) {
      const a = spike(k - P, sh, fl, m), b = spike(k + P, sh, fl, m);
      if ((a && b) || (a && spike(k - 2 * P, sh, fl, m)) || (b && spike(k + 2 * P, sh, fl, m))) return P;
    }
    return 0;
  };
  const skipCad = [];
  // 少一格時，畫面上「會動的地方」大多同時變快；只有一小塊變（例如數字跳動）不算
  const spreadUp = (k, fl) => {
    let moving = 0, up = 0;
    for (let b = 0; b < NB; b++) {
      const mb = wmed((j) => (j >= 1 && !cut[j] ? this.bd[j * NB + b] : NaN), k, 6) || 0;
      if (mb - fl < 0.3) continue;
      moving++;
      if (this.bd[k * NB + b] - fl > 1.5 * (mb - fl)) up++;
    }
    return moving >= 3 && up >= moving * 0.5;
  };
  for (let k = 2; k < n - 1; k++) {
    if (flagged[k] || cut[k] || cut[k + 1] || cut[k - 1]) continue;
    const fl = floor(k), m = motion[k] - fl;
    if (m < 0.4) continue;
    const dk = d[k] - fl, dp = d[k - 1] - fl, dn = d[k + 1] - fl;
    if (dk > R * m && d[k] > 1.2 && Math.abs(dp - m) < 0.3 * m && Math.abs(dn - m) < 0.3 * m && spreadUp(k, fl)) {
      const P = periodic(k, fl, m);
      if (P) {
        const last = skipCad[skipCad.length - 1];
        if (last && shotOf[last[1]] === shotOf[k] && k - last[1] <= 3 * P) last[1] = k; else skipCad.push([k - 1, k, P]);
      } else add({ type: 'skip', sev: 'warn', inF: F(k - 1), outF: F(k), detail: `疑似跳格：這兩格之間的動作量約是前後的 ${(dk / m).toFixed(1)} 倍，可能少了一格（或動作本身突然加速）` });
      flagged[k] = 1;
    }
  }
  skipCad.forEach(([a, b, P]) => {
    add({ type: 'skip', sev: 'info', inF: F(a), outF: F(b),
      detail: `規律的動作跳動：這段大約每 ${P} 格動作就快一拍。通常是幀率轉換或變速造成，不是單獨少一格；如果不是刻意的，請檢查輸出設定` });
  });

  // 轉場（剪接點、溶接、快速甩鏡）前後的格：和前後格比較沒有意義，不判斷局部閃爍與雜點
  const bigJump = (k) => k >= 1 && k < n && d[k] > Math.max(18 * s, 3 * (motion[k] || 0) + 6);
  const trans = (k) => cut[k] || (k + 1 < n && cut[k + 1]) || bigJump(k) || bigJump(k + 1);

  // 6. 局部閃爍／破面：畫面某一塊只在這一格不一樣
  const bmedBuf = (b, k) => wmed((j) => (j >= 1 && !cut[j] ? this.bd[j * NB + b] : NaN), k, 6);
  const glitchHits = new Map();
  for (let k = 1; k < n - 1; k++) {
    if (flagged[k] || trans(k) || solid[k]) continue;
    const thrAbs = Math.max(10 * s, 3 * (motion[k] || 0));
    const hits = [];
    for (let b = 0; b < NB; b++) {
      const a1 = this.bd[k * NB + b], a2 = this.bd[(k + 1) * NB + b], c = this.bd2[k * NB + b];
      const mn = Math.min(a1, a2);
      if (mn < thrAbs || c >= 0.35 * mn) continue;
      const mb = bmedBuf(b, k) || 0;
      if (mn > 4 * mb) hits.push(b);
    }
    if (hits.length) glitchHits.set(k, hits);
  }
  // 連續好幾格都「只有這一格不一樣」→ 是快速移動的小物件（零件飛散、粒子），不是破面
  {
    const ks = [...glitchHits.keys()].sort((a, b) => a - b);
    const near = (h1, h2) => h1.some((a) => h2.some((b) => Math.abs((a % BX) - (b % BX)) <= 1 && Math.abs(((a / BX) | 0) - ((b / BX) | 0)) <= 1));
    for (let i = 0; i < ks.length;) {
      let j = i; while (j + 1 < ks.length && ks[j + 1] - ks[j] <= 1 && shotOf[ks[j + 1]] === shotOf[ks[i]]) j++;
      const len = j - i + 1;
      const moving = len >= 3 || (len === 2 && !near(glitchHits.get(ks[i]), glitchHits.get(ks[j])));
      if (!moving) {
        for (let q = i; q <= j; q++) {
          const k = ks[q], hits = glitchHits.get(k);
          add({ type: 'glitch', sev: 'warn', inF: F(k), outF: F(k), box: gridBoxes(hits, BX, BY),
            detail: `局部閃爍：框起來的區域只在這一格不一樣（${hits.length} 個區塊），常見於破面、物件消失、貼圖或陰影閃一下` });
          flagged[k] = 1;
        }
      }
      i = j + 1;
    }
  }

  // 6b. 物件突然消失／出現（例如圖層開錯：某個物件到某一格突然不見）
  [...this.pop.keys()].sort((a, b) => a - b).forEach((c) => {
    if (c < 2 || c >= n - 1 || flagged[c] || hard[c] || hard[c - 1] || solid[c] || trans(c) || trans(c - 1)) return;
    const pp = this.pop.get(c);
    if (pp.cells.length > PX * PY * 0.03) return; // 大範圍一起變：燈光或畫面本身的變化
    if (pp.cells.length < 2 && pp.e < 40 * s) return; // 只有一小格又不明顯：多半是快速飛過的小東西
    if (d[c] > 2 * d[c - 1] + 3) return; // 整個畫面突然大動（甩鏡、轉場）
    // 前後是重複格、但鏡頭其實在動（24→30 fps 轉換）：這一格的移動量是兩格份，對位找不到
    if (Math.min(d[c - 1], d[c + 1]) < 0.2 * d[c] && Math.max(c >= 2 ? d[c - 2] : 0, c + 2 < n ? d[c + 2] : 0) > 0.5 * d[c]) return;
    add({ type: 'pop', sev: 'warn', inF: F(c - 1), outF: F(c), box: gridBoxes(pp.cells, PX, PY),
      detail: `物件突然消失／出現：框起來的地方從這一格到下一格突然改變，之後就一直維持（畫面其他地方正常移動）。常見於算圖時圖層、物件或貼圖開錯或漏開` });
    flagged[c] = 1;
  });

  // 7. 雜訊突增
  const nzCtx = new Float32Array(n);
  for (let k = 0; k < n; k++) nzCtx[k] = wmed((j) => frameNz[j], k, 12);
  const noisy = (k) => !solid[k] && !isNaN(frameNz[k]) && !isNaN(nzCtx[k]) && frameNz[k] > nzCtx[k] * (1 + 0.5 * s) && frameNz[k] - nzCtx[k] > 1.2 * s;
  for (let k = 0; k < n;) {
    if (!noisy(k)) { k++; continue; }
    let e = k, peak = frameNz[k]; while (e + 1 < n && noisy(e + 1)) { e++; peak = Math.max(peak, frameNz[e]); }
    // 哪些區塊變多
    const hit = [];
    for (let b = 0; b < NZ; b++) {
      const z = this.nz[k * NZ + b];
      const zc = wmed((j) => this.nz[j * NZ + b], k, 12);
      if (!isNaN(z) && !isNaN(zc) && z > zc * 1.6 && z - zc > 1.5 * s) hit.push(b);
    }
    add({ type: 'noise', sev: 'warn', inF: F(k), outF: F(e), box: hit.length && hit.length < NZ * 0.8 ? gridBoxes(hit, NX, NY) : null,
      detail: `雜訊突然增加：雜訊量從約 ${nzCtx[k].toFixed(1)} 升到 ${peak.toFixed(1)}（${e - k + 1} 格）。可能是取樣數不足、降噪沒套用或這幾格算圖設定不同` });
    k = e + 1;
  }
  let allNz = 0;
  { let c = 0; for (let k = 0; k < n; k += Math.max(1, Math.floor(n / 60))) if (!isNaN(frameNz[k]) && c < 64) tmp[c++] = frameNz[k]; allNz = median(c) || 0; }

  // 8. 雜點
  // 轉場前後的格不判斷。同一區域在前後幾格也一直有「只出現一格的小點」→ 粒子特效（灰塵、火花、亮片），
  // 整個鏡頭合成一筆「提示」；真正的雜點通常偶爾才出現一兩個。
  const GXc = 16, GYc = 9;
  const cellOf = (p) => Math.min(GYc - 1, (p.y / this.H * GYc) | 0) * GXc + Math.min(GXc - 1, (p.x / this.W * GXc) | 0);
  const ffAll = [...this.ff.keys()].filter((k) => !hard[k] && !trans(k)).sort((a, b) => a - b);
  const cellSet = new Map();
  ffAll.forEach((k) => { const set = new Set(); this.ff.get(k).forEach((p) => set.add(cellOf(p))); cellSet.set(k, set); });
  const busy = (k, c) => {
    const cx = c % GXc, cy = (c / GXc) | 0;
    let cnt = 0;
    for (let j = k - 6; j <= k + 6; j++) {
      if (j === k || !cellSet.has(j) || shotOf[j] !== shotOf[k]) continue;
      const set = cellSet.get(j); let hit = false;
      for (let dy = -1; dy <= 1 && !hit; dy++) for (let dx = -1; dx <= 1; dx++) {
        const x = cx + dx, y = cy + dy;
        if (x >= 0 && y >= 0 && x < GXc && y < GYc && set.has(y * GXc + x)) { hit = true; break; }
      }
      if (hit && ++cnt >= 2) return true;
    }
    return false;
  };
  // 鏡頭裡有 20% 以上的格都有小點 → 整個鏡頭當成粒子／閃爍材質
  const shotLen = new Map(), shotFF = new Map();
  for (let k = 0; k < n; k++) shotLen.set(shotOf[k], (shotLen.get(shotOf[k]) || 0) + 1);
  ffAll.forEach((k) => shotFF.set(shotOf[k], (shotFF.get(shotOf[k]) || 0) + 1));
  const particleShot = (k) => { const c = shotFF.get(shotOf[k]) || 0; return c >= 4 && c >= 0.2 * shotLen.get(shotOf[k]); };
  // 單獨出現的雜點要夠明顯（真正的算圖雜點通常很亮）
  const strong = (p) => p.c >= Math.max(1.6 * p.t, 72 * s);
  const lone = new Map(), part = new Map();
  ffAll.forEach((k) => {
    const a = [], b = [], ps = particleShot(k);
    this.ff.get(k).forEach((p) => {
      if (ps || busy(k, cellOf(p))) b.push(p);
      else if (strong(p)) a.push(p);
    });
    if (a.length) lone.set(k, a);
    if (b.length) part.set(k, b);
  });
  {
    const pk = [...part.keys()];
    for (let i = 0; i < pk.length;) {
      let j = i; while (j + 1 < pk.length && shotOf[pk[j + 1]] === shotOf[pk[i]]) j++;
      const frames = {}; let total = 0;
      for (let q = i; q <= j; q++) { const pts = part.get(pk[q]); total += pts.length; frames[F(pk[q])] = clusterPoints(pts, this.W, this.H); }
      add({ type: 'firefly', sev: 'info', inF: F(pk[i]), outF: F(pk[j]), frames,
        detail: `粒子或閃爍材質：這個鏡頭有 ${j - i + 1} 格在同一區域連續出現會閃的小點（共 ${total >= 400 ? '400+' : total} 個），看起來是特效（灰塵、火花、亮片）。如果畫面上不該有這些點，可能是整段雜點` });
      i = j + 1;
    }
  }
  const ffKeys = [...lone.keys()];
  for (let i = 0; i < ffKeys.length;) {
    let j = i; while (j + 1 < ffKeys.length && ffKeys[j + 1] - ffKeys[j] <= 2) j++;
    const frames = {}; let total = 0, darkN = 0, maxPer = 0;
    for (let q = i; q <= j; q++) {
      const k = ffKeys[q], pts = lone.get(k);
      total += pts.length; maxPer = Math.max(maxPer, pts.length);
      darkN += pts.filter((p) => p.dark).length;
      frames[F(k)] = clusterPoints(pts, this.W, this.H);
    }
    const nf = j - i + 1, kind = darkN === total ? '黑點' : darkN ? '亮點／黑點' : '亮點';
    add({ type: 'firefly', sev: 'warn', inF: F(ffKeys[i]), outF: F(ffKeys[j]), frames,
      detail: `雜點：${nf > 1 ? nf + ' 格內' : ''}共 ${total >= 400 ? '400+' : total} 個只出現一格的孤立${kind}${maxPer >= 400 ? '（數量很多，可能是整片閃爍的雜訊或亮片材質）' : ''}。常見於算圖取樣不足（firefly）或 NaN 像素` });
    i = j + 1;
  }

  // 9. 洋紅色（缺貼圖）
  const mKeys = [...this.mag.keys()].filter((k) => !hard[k]).sort((a, b) => a - b); // 閃格那一格已經列過
  for (let i = 0; i < mKeys.length;) {
    let j = i; while (j + 1 < mKeys.length && mKeys[j + 1] - mKeys[j] <= 1) j++;
    const frames = {};
    for (let q = i; q <= j; q++) frames[F(mKeys[q])] = this.mag.get(mKeys[q]);
    const len = j - i + 1, most = len >= n * 0.5;
    add({ type: 'magenta', sev: most ? 'info' : 'err', inF: F(mKeys[i]), outF: F(mKeys[j]), frames,
      detail: most ? `整段 ${len} 格都有洋紅色（#FF00FF）區塊，可能是畫面本來的設計顏色；如果不是，可能是缺貼圖`
        : `疑似缺貼圖：出現洋紅色（#FF00FF）區塊 ${len} 格。3D 軟體找不到貼圖時常顯示這個顏色（如果是設計本來的顏色可以忽略）` });
    i = j + 1;
  }

  // 10. 缺格（時間戳記不連續）
  this.gaps.forEach((g) => {
    const len = g.to - g.from + 1;
    add({ type: 'gap', sev: 'err', inF: g.from, outF: g.to, detail: `缺格：檔案在這裡少了 ${len} 格（時間不連續），播放時會跳一下` });
  });

  // 每一類最多 500 筆
  const per = {};
  const out = issues.sort((a, b) => a.inF - b.inF || a.outF - b.outF).filter((x) => (per[x.type] = (per[x.type] || 0) + 1) <= 500);
  let mAll = 0;
  { let c = 0; for (let k = 1; k < n; k += Math.max(1, Math.floor(n / 60))) if (c < 64) tmp[c++] = motion[k]; mAll = median(c) || 0; }
  let cuts = 0; for (let k = 1; k < n; k++) if (cut[k]) cuts++;
  return {
    issues: out,
    stats: { frames: n, firstFrame: n ? idx[0] : 0, lastFrame: n ? idx[n - 1] : 0, analysisW: this.W, analysisH: this.H, sens: this.sens,
      noise: Math.round(allNz * 10) / 10, motion: Math.round(mAll * 100) / 100, cuts, truncated: issues.length - out.length,
      dbg: self.QC_DEBUG ? { d: Array.from(d.slice(0, n)).map((v) => +v.toFixed(2)), motion: Array.from(motion.slice(0, n)).map((v) => +v.toFixed(2)), cut: Array.from(cut.slice(0, n)),
        shot: Array.from(shotOf.slice(0, n)), pop: [...this.pop.entries()].map(([k, v]) => [k, v.cells.length, v.e, v.det]), bd: Array.from(this.bd.slice(0, n * NB)).map((v) => Math.round(v * 10) / 10), bd2: Array.from(this.bd2.slice(0, n * NB)).map((v) => Math.round(v * 10) / 10), ff: [...this.ff.entries()].map(([k, pts]) => [k, pts.map((p) => [p.x, p.y, p.v, p.c, Math.round(p.t)])]) } : undefined }
  };
};
