/* 一鍵檢查（QC）：畫面算圖錯誤＋聲音爆音
 * 畫面分析在 qc-worker.js（背景執行緒）；這裡負責啟動、備援模式、側欄介面、畫面標示、縮圖、匯出。 */
(function () {
  'use strict';
  var RT = window.RT = window.RT || {};
  var WORKER_URL = (document.currentScript && document.currentScript.src || 'js/qc.js').replace(/qc\.js/, 'qc-worker.js');

  var TYPES = {
    flash: { label: '夾格／閃格', color: '#ff4466', tip: '單獨一兩格和前後畫面接不起來，或只有 1–2 格的鏡頭' },
    blank: { label: '空白格', color: '#ff4466', tip: '全黑、全白或單色的格' },
    gap: { label: '缺格', color: '#ff4466', tip: '檔案的時間不連續，少了格' },
    magenta: { label: '缺貼圖', color: '#ff3df5', tip: '洋紅色（#FF00FF）區塊，通常是找不到貼圖' },
    glitch: { label: '局部閃爍', color: '#ffb21e', tip: '畫面某一塊只在一格不一樣：破面、物件消失、陰影閃爍' },
    pop: { label: '物件消失／出現', color: '#ff8a3d', tip: '某個物件在兩格之間突然不見或冒出來，之後一直維持：常見於算圖時圖層、物件開錯或漏開' },
    firefly: { label: '雜點', color: '#ffe14d', tip: '只出現一格的孤立亮點或黑點（firefly、NaN）' },
    noise: { label: '雜訊突增', color: '#ffb21e', tip: '某幾格的雜訊明顯比前後多' },
    dup: { label: '重複格', color: '#4c9dff', tip: '畫面在動，卻有連續相同的格' },
    skip: { label: '疑似跳格', color: '#4c9dff', tip: '動作量突然變兩倍，可能少了一格' },
    aclip: { label: '爆音', color: '#ff4466', audio: true, tip: '聲音連續滿格（0 dBFS），會破音' },
    aflat: { label: '削波', color: '#ff8a3d', audio: true, tip: '波形被削平：曾經爆掉後再把音量調小' },
    aover: { label: '超過上限', color: '#ffb21e', audio: true, tip: '峰值超過你設定的上限' }
  };
  var ORDER = ['flash', 'blank', 'gap', 'magenta', 'glitch', 'pop', 'firefly', 'noise', 'dup', 'skip', 'aclip', 'aflat', 'aover'];
  var SEV_RANK = { err: 0, warn: 1, info: 2 };
  var WHOLE = { flash: 1, blank: 1, gap: 1, dup: 1, skip: 1, noise: 1 };

  var job = null;

  /* ---------------- 畫面掃描 ---------------- */
  function scanVideo(src, opt, onProgress) {
    return new Promise(function (resolve, reject) {
      var w = new Worker(WORKER_URL);
      var me = job = { w: w, cancelled: false, done: false, cleanup: null };
      function finish(ok, v) {
        if (me.done) return;
        me.done = true;
        try { w.terminate(); } catch (e) { /* ignore */ }
        if (me.cleanup) me.cleanup();
        if (job === me) job = null;
        (ok ? resolve : reject)(v);
      }
      me.finish = finish;
      w.onmessage = function (e) {
        var m = e.data;
        if (m.type === 'progress') { if (onProgress) onProgress(m.done / Math.max(1, m.total), m); }
        else if (m.type === 'done') finish(true, m.result);
        else if (m.type === 'cancelled') finish(false, Object.assign(new Error('已取消'), { cancelled: true }));
        else if (m.type === 'error') finish(false, new Error(m.message));
        else if (m.type === 'ack') { if (me.ack) me.ack(); }
        else if (m.type === 'unsupported') {
          if (onProgress) onProgress(0, { mode: 'seek', reason: m.reason });
          seekMode(me, src, opt, onProgress).catch(function (err) { finish(false, err); });
        }
      };
      w.onerror = function (e) { finish(false, new Error((e && e.message) || '背景分析失敗')); };
      if (opt.forceSeek || typeof VideoDecoder === 'undefined') { seekMode(me, src, opt, onProgress).catch(function (err) { finish(false, err); }); return; }
      w.postMessage({ type: 'decode', src: src.file ? { file: src.file } : { url: src.url }, maxW: opt.maxW, sens: opt.sens, debug: !!opt.debug });
    });
  }

  /* 備援：瀏覽器無法直接解碼時，用隱藏的播放器逐格截圖（比較慢） */
  function seekMode(me, src, opt, onProgress) {
    return new Promise(function (resolve, reject) {
      var v = document.createElement('video');
      v.muted = true; v.preload = 'auto'; v.playsInline = true;
      var url = null;
      if (src.file) { url = URL.createObjectURL(src.file); v.src = url; }
      else { v.crossOrigin = 'anonymous'; v.src = src.url; }
      me.cleanup = function () { v.removeAttribute('src'); try { v.load(); } catch (e) { /* ignore */ } if (url) URL.revokeObjectURL(url); };
      v.onerror = function () { reject(new Error('這個檔案瀏覽器無法讀取，無法檢查畫面')); };
      v.onloadeddata = async function () {
        try {
          var fps = opt.fps, total = opt.total || Math.round(v.duration * fps);
          var scale = Math.min(1, opt.maxW / v.videoWidth);
          var W = Math.max(16, Math.round(v.videoWidth * scale / 2) * 2), H = Math.max(16, Math.round(v.videoHeight * scale / 2) * 2);
          var c = document.createElement('canvas'); c.width = W; c.height = H;
          var g = c.getContext('2d', { willReadFrequently: true });
          me.w.postMessage({ type: 'begin', W: W, H: H, total: total, sens: opt.sens, debug: !!opt.debug });
          var inflight = 0, waiters = [];
          me.ack = function () { inflight--; var r = waiters.shift(); if (r) r(); };
          var t0 = Date.now(), last = 0;
          for (var f = 0; f < total; f++) {
            if (me.cancelled) { me.finish(false, Object.assign(new Error('已取消'), { cancelled: true })); return; }
            await seekTo(v, (f + 0.5) / fps);
            g.drawImage(v, 0, 0, W, H);
            var data;
            try { data = g.getImageData(0, 0, W, H).data; }
            catch (e) { throw new Error('這個雲端連結不允許讀取畫面內容，無法檢查（請改用本機檔案）'); }
            while (inflight >= 2) await new Promise(function (r) { waiters.push(r); });
            inflight++;
            me.w.postMessage({ type: 'frame', index: f, buf: data.buffer }, [data.buffer]);
            if (onProgress && Date.now() - last > 200) { last = Date.now(); onProgress((f + 1) / total, { done: f + 1, total: total, mode: 'seek', t0: t0 }); }
          }
          while (inflight > 0) await new Promise(function (r) { waiters.push(r); });
          me.w.postMessage({ type: 'end', width: v.videoWidth, height: v.videoHeight });
          resolve();
        } catch (e) { reject(e); }
      };
    });
  }
  function seekTo(v, t) {
    return new Promise(function (resolve) {
      var done = false;
      var fin = function () { if (done) return; done = true; v.removeEventListener('seeked', fin); resolve(); };
      v.addEventListener('seeked', fin);
      v.currentTime = t;
      setTimeout(fin, 4000);
    });
  }

  /* ---------------- 聲音結果 → 檢查項目 ---------------- */
  function chName(rep, c) {
    return rep.channels === 1 ? '單聲道' : rep.channels === 2 ? ['L', 'R'][c] : ['L', 'R', 'C', 'LFE', 'Ls', 'Rs', '7', '8'][c] || ('Ch' + (c + 1));
  }
  /* 聲音的判斷標準（每台電腦各自記住） */
  // full1s:容差 —「頂到 0 dBFS」包含多低的峰值（AAC 壓縮後爆掉的地方常只剩 -0.2～-0.4 dBFS）
  var full1s = function (tol, txt) {
    return { label: '頂到 0 dBFS 超過 1 秒（' + txt + '）', tol: tol, desc: function () {
      return (tol === '0' ? '低於 0 dBFS 都算正常' : '峰值在 ' + tol + ' dBFS 以下都算正常') + '；頂到 0 dBFS' + (tol === '0' ? '' : '（' + tol + ' dBFS 以上都算，容許壓縮誤差）') + '持續超過 1 秒才列為爆音（較短的只列為提示）';
    } };
  };
  var AUD_RULES = {
    limit: { label: '依上限', desc: function (thr) { return '峰值超過上限（' + thr + ' dBFS）就列出；連續滿格為爆音、波形削平為削波'; } },
    'full1s:-0.3': full1s('-0.3', '-0.3 dBFS 以上都算'),
    'full1s:-0.1': full1s('-0.1', '-0.1 dBFS 以上都算'),
    'full1s:0': full1s('0', '只算真的 0 dBFS')
  };
  var RULE_KEYS = ['limit', 'full1s:-0.3', 'full1s:-0.1', 'full1s:0'];
  function audioRule() {
    var v = 'limit';
    try { v = localStorage.getItem('rt_aud_rule') || 'limit'; } catch (e) { /* ignore */ }
    if (v === 'full1s') v = 'full1s:-0.3';
    return AUD_RULES[v] ? v : 'limit';
  }
  function setAudioRule(r) { try { localStorage.setItem('rt_aud_rule', AUD_RULES[r] ? r : 'limit'); } catch (e) { /* ignore */ } }
  function ruleOptions() { return RULE_KEYS.map(function (k) { return '<option value="' + k + '">' + esc0(AUD_RULES[k].label) + '</option>'; }).join(''); }
  function esc0(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  // 依容差取出「頂到 0 dBFS」的區段
  function touchList(rep, rule) {
    var tol = (AUD_RULES[rule] && AUD_RULES[rule].tol) || '-0.3';
    return (rep.touchesBy && rep.touchesBy[tol]) || rep.touches || rep.clips || [];
  }
  // 換標準時重新判斷用的原始資料（存在檢查結果裡）
  function audioRaw(rep) {
    return { channels: rep.channels, thrDb: rep.thrDb, clips: rep.clips || null, touchesBy: rep.touchesBy || null, flats: rep.flats || [], hits: rep.hits || [] };
  }
  function audioIssues(rep, fps, rule) {
    rule = rule || audioRule();
    if (!AUD_RULES[rule]) rule = rule === 'full1s' ? 'full1s:-0.3' : 'limit';
    var fr = function (sec) { return Math.max(0, Math.floor(sec * fps)); };
    var ov = function (a, b) { return a.start <= b.end + 0.05 && a.end >= b.start - 0.05; };
    var clips = (rep.clips || rep.hits.filter(function (h) { return h.max >= 0.99989; }).map(function (h) { return { ch: h.ch, start: h.start, end: h.end, n: 0 }; }))
      .map(function (c) { return { ch: c.ch, start: c.start, end: c.end, n: c.n, max: 1 }; });
    // 爆音的範圍延伸到整段超過上限的區域（同一聲道）
    clips.forEach(function (c) {
      rep.hits.forEach(function (h) { if (h.ch === c.ch && ov(c, h)) { c.start = Math.min(c.start, h.start); c.end = Math.max(c.end, h.end); c.max = Math.max(c.max, h.max); } });
    });
    var inClip = function (x) { return clips.some(function (c) { return c.ch === x.ch && ov(c, x); }); };
    var flats = (rep.flats || []).filter(function (f) { return !inClip(f); }).map(function (f) { return { ch: f.ch, start: f.start, end: f.end, n: f.n, max: f.level }; });
    // 超過 0 dBFS 但沒有連續滿格的（例如只有單一樣本）也列為超過上限，不要漏掉
    var overs = rep.hits.filter(function (h) { return !inClip(h); }).map(function (h) { return { ch: h.ch, start: h.start, end: h.end, max: h.max }; });
    // 不同聲道同一時間的合成一筆
    function group(list) {
      var out = [];
      list.slice().sort(function (a, b) { return a.start - b.start; }).forEach(function (x) {
        var g = out.find(function (o) { return ov(o, x); });
        if (g) { g.start = Math.min(g.start, x.start); g.end = Math.max(g.end, x.end); g.max = Math.max(g.max, x.max); g.n = (g.n || 0) + (x.n || 0); if (g.chs.indexOf(x.ch) < 0) g.chs.push(x.ch); }
        else out.push({ start: x.start, end: x.end, max: x.max, n: x.n || 0, chs: [x.ch] });
      });
      return out;
    }
    var chs = function (g) { return g.chs.sort().map(function (c) { return chName(rep, c); }).join('+'); };
    var dur = function (g) { var s = g.end - g.start; return s >= 0.1 ? '，約 ' + s.toFixed(1) + ' 秒' : ''; };
    var out = [];
    if (rule !== 'limit') {
      // 只看「頂到 0 dBFS」（依容差）的區段（相隔 0.25 秒內的算同一段），持續超過 1 秒才算錯誤
      var tol = AUD_RULES[rule].tol, tolTxt = tol === '0' ? ' ' : '（' + tol + ' dBFS 以上）';
      var tl = touchList(rep, rule).map(function (c) { return { ch: c.ch, start: c.start, end: c.end, n: c.n, max: 1 }; });
      var shorts = [];
      group(tl).forEach(function (g) {
        var s = g.end - g.start, sec = s >= 0.1 ? s.toFixed(1) : '不到 0.1';
        if (s > 1) out.push({ type: 'aclip', sev: 'err', inF: fr(g.start), outF: fr(g.end),
          detail: '爆音：' + chs(g) + ' 頂到 0 dBFS' + tolTxt + '持續約 ' + sec + ' 秒（標準：超過 1 秒才算錯誤），聽起來會破音' });
        else shorts.push({ type: 'aclip', sev: 'info', inF: fr(g.start), outF: fr(g.end),
          detail: '短暫頂到 0 dBFS：' + chs(g) + ' 約 ' + sec + ' 秒，不到 1 秒，依目前的聲音標準不算錯誤' });
      });
      // 很多處短暫頂到：合成一筆提示，避免清單太長
      if (shorts.length > 10) out.push({ type: 'aclip', sev: 'info', inF: shorts[0].inF, outF: shorts[0].outF,
        detail: '短暫頂到 0 dBFS 共 ' + shorts.length + ' 處（每處都不到 1 秒，第一處在這裡），依目前的聲音標準不算錯誤' });
      else out = out.concat(shorts);
      return out.sort(function (a, b) { return a.inF - b.inF; });
    }
    group(clips).forEach(function (g) {
      out.push({ type: 'aclip', sev: 'err', inF: fr(g.start), outF: fr(g.end),
        detail: '爆音：' + chs(g) + ' 聲音滿格（0 dBFS）' + (g.n ? '共 ' + g.n + ' 處' : '') + dur(g) + '，聽起來會破音' });
    });
    group(flats).forEach(function (g) {
      out.push({ type: 'aflat', sev: 'warn', inF: fr(g.start), outF: fr(g.end),
        detail: '疑似削波：' + chs(g) + ' 的波形被削平 ' + g.n + ' 處（約 ' + RT.fmtDb(RT.toDb(g.max), 1) + ' dBFS）' + dur(g) + '。可能錄音或混音時爆掉後再把音量調小' });
    });
    group(overs).forEach(function (g) {
      out.push({ type: 'aover', sev: 'warn', inF: fr(g.start), outF: fr(g.end),
        detail: '超過上限：' + chs(g) + ' 峰值 ' + RT.fmtDb(RT.toDb(g.max), 2) + ' dBFS（上限 ' + rep.thrDb + ' dBFS）' + dur(g) });
    });
    return out;
  }

  /* 框（0–1）→ 註記用的圓圈畫記 */
  function shapesFor(issue, frame) {
    var boxes = boxesAt(issue, frame);
    if (!boxes) return [];
    return boxes.slice(0, 12).map(function (b) {
      var cx = b[0] + b[2] / 2, cy = b[1] + b[3] / 2;
      var w = Math.max(b[2] * 1.35, 0.035), h = Math.max(b[3] * 1.35, 0.06);
      var r = function (n) { return Math.round(Math.min(1, Math.max(0, n)) * 10000) / 10000; };
      return { t: 'ellipse', c: '#ff3b6b', w: 0.004, a: [r(cx - w / 2), r(cy - h / 2), r(cx + w / 2), r(cy + h / 2)] };
    });
  }
  function boxesAt(issue, frame) {
    if (issue.frames) {
      if (frame !== undefined && issue.frames[frame]) return issue.frames[frame];
      var k = Object.keys(issue.frames)[0];
      return frame === undefined && k !== undefined ? issue.frames[k] : null;
    }
    return issue.box || null;
  }
  // 有框的第一格（雜點可能不是每一格都有）
  function firstFrame(issue) {
    if (issue.frames) { var ks = Object.keys(issue.frames).map(Number).sort(function (a, b) { return a - b; }); if (ks.length) return ks[0]; }
    return issue.inF;
  }

  /* ---------------- 比對標註：拿人工標的【標籤】註記和檢查結果比較（用來調整判斷） ----------------
   * 註記開頭寫【夾格】【雜點】…（可以連寫好幾個）；【正常】表示這支影片沒有問題；【QC】是系統自動加的，不算。 */
  var LABELS = [
    { re: /夾格|閃格|插格/, name: '夾格', types: ['flash', 'blank', 'glitch', 'gap'] },
    { re: /髒格|破面|閃爍|跳面|穿模/, name: '髒格', types: ['glitch', 'pop', 'flash', 'firefly', 'noise', 'magenta'] },
    { re: /物件消失|物件出現|消失|多出|圖層|物件/, name: '物件消失', types: ['pop', 'glitch'] },
    { re: /雜點|亮點|黑點|白點|firefly|螢火/i, name: '雜點', types: ['firefly', 'glitch', 'noise'] },
    { re: /雜訊|噪點|噪訊|noise/i, name: '雜訊', types: ['noise', 'firefly', 'glitch'] },
    { re: /重複格|重格|卡格|停格/, name: '重複格', types: ['dup'] },
    { re: /跳格|掉格|缺格|少格/, name: '跳格', types: ['skip', 'gap', 'dup', 'flash'] },
    { re: /缺貼圖|洋紅|貼圖/, name: '缺貼圖', types: ['magenta'] },
    { re: /黑格|白格|空白格|全黑|全白/, name: '空白格', types: ['blank', 'flash'] },
    { re: /爆音|破音|削波|clip/i, name: '爆音', types: ['aclip', 'aflat', 'aover'] }
  ];
  var CLEAN_RE = /^(正常|乾淨|OK|無問題|沒問題)$/i;
  var FP_RE = /^(誤報|誤判|不是問題|非錯誤)$/;
  // 檢查項目 → 「是錯誤」時寫的標籤
  var TAG = { flash: '夾格', blank: '空白格', gap: '缺格', magenta: '缺貼圖', glitch: '髒格', pop: '物件消失', firefly: '雜點', noise: '雜訊', dup: '重複格', skip: '跳格', aclip: '爆音', aflat: '爆音', aover: '爆音' };
  function tagFor(type) { return TAG[type] || ((TYPES[type] || {}).label) || type; }
  function noteBox(n) {
    var ds = n.drawing;
    if (typeof ds === 'string') { try { ds = JSON.parse(ds); } catch (e) { ds = null; } }
    var bb = null;
    var add = function (x1, y1, x2, y2) {
      if (!bb) bb = [x1, y1, x2, y2];
      else bb = [Math.min(bb[0], x1), Math.min(bb[1], y1), Math.max(bb[2], x2), Math.max(bb[3], y2)];
    };
    (Array.isArray(ds) ? ds : []).forEach(function (s) {
      if (!s) return;
      if (s.t === 'pen' && s.p) s.p.forEach(function (q) { add(q[0], q[1], q[0], q[1]); });
      else if (s.t === 'arrow' && s.a) add(s.a[2] - 0.02, s.a[3] - 0.03, s.a[2] + 0.02, s.a[3] + 0.03); // 箭頭指的地方
      else if (s.a && s.a.length === 4) add(Math.min(s.a[0], s.a[2]), Math.min(s.a[1], s.a[3]), Math.max(s.a[0], s.a[2]), Math.max(s.a[1], s.a[3]));
    });
    if (!bb && n.pinX !== null && n.pinX !== undefined && n.pinY !== null && n.pinY !== undefined) add(n.pinX - 0.02, n.pinY - 0.03, n.pinX + 0.02, n.pinY + 0.03);
    if (!bb) return null;
    var c = function (v) { return Math.min(1, Math.max(0, v)); };
    bb = [c(bb[0]), c(bb[1]), c(bb[2]), c(bb[3])];
    return [bb[0], bb[1], Math.max(0.004, bb[2] - bb[0]), Math.max(0.004, bb[3] - bb[1])];
  }
  function parseLabels(notes) {
    var labels = [], clean = false, fps = [];
    (notes || []).forEach(function (n) {
      var t = String(n.text || ''), m, tags = [];
      var re = /^\s*【([^】]{1,12})】/;
      while ((m = re.exec(t))) { tags.push(m[1].trim()); t = t.slice(m[0].length); }
      if (!tags.length || tags.some(function (g) { return /^QC/i.test(g); })) return;
      var inF = Number(n.inFrame) || 0, outF = Math.max(inF, n.outFrame === null || n.outFrame === undefined ? inF : Number(n.outFrame));
      // 【誤報】【雜點】…：這裡的「雜點」項目是誤報
      if (tags.some(function (g) { return FP_RE.test(g); })) {
        var types = [];
        tags.forEach(function (g) {
          if (FP_RE.test(g)) return;
          var exact = Object.keys(TAG).filter(function (x) { return TAG[x] === g; });
          var L = exact.length ? { types: exact } : LABELS.find(function (l) { return l.re.test(g); });
          if (L) L.types.forEach(function (x) { if (types.indexOf(x) < 0) types.push(x); });
        });
        fps.push({ noteId: n.id, types: types.length ? types : null, inF: inF, outF: outF });
        return;
      }
      tags.forEach(function (tag) {
        if (CLEAN_RE.test(tag)) { clean = true; return; }
        var L = LABELS.find(function (l) { return l.re.test(tag); });
        labels.push({ noteId: n.id, tag: tag, name: L ? L.name : tag, types: L ? L.types : null,
          audio: !!(L && L.types.every(function (x) { return TYPES[x].audio; })),
          inF: inF, outF: outF, box: noteBox(n), text: t.trim() });
      });
    });
    labels.sort(function (a, b) { return a.inF - b.inF; });
    return { labels: labels, clean: clean, fps: fps };
  }
  // 檢查項目的識別碼（重新檢查後仍對得上）
  function issueKey(it) { return it.type + '@' + it.inF; }
  // has: { video, audio } 這次有沒有檢查畫面／聲音
  // vd: 在檢查分頁按的判斷（只存在這台電腦）{ key: 'real' | 'fp' | 'ign' }
  function compareLabels(issues, notes, has, vd) {
    var pl = parseLabels(notes);
    vd = vd || {};
    var ign = [], ignSet = {};
    issues.forEach(function (it, i) {
      var k = vd[issueKey(it)];
      if (k === 'ign') { ign.push(i); ignSet[i] = 1; }
      else if (k === 'fp') pl.fps.push({ key: issueKey(it), types: [it.type], inF: it.inF, outF: it.inF, only: i });
      else if (k === 'real') pl.labels.push({ key: issueKey(it), tag: tagFor(it.type), name: tagFor(it.type), types: [it.type], audio: !!(TYPES[it.type] && TYPES[it.type].audio),
        inF: it.inF, outF: it.outF, box: it.box && it.box.length ? it.box[0] : null, text: it.detail, local: true, only: i });
    });
    pl.labels.sort(function (a, b) { return a.inF - b.inF; });
    if (!pl.labels.length && !pl.clean && !pl.fps.length && !ign.length) return null;
    var used = {}, state = {};
    ign.forEach(function (i) { state[i] = { kind: 'ign', key: issueKey(issues[i]) }; used[i] = 1; });
    // 標成誤報的項目
    pl.fps.forEach(function (M) {
      issues.forEach(function (it, i) {
        if (ignSet[i] || (M.only !== undefined && M.only !== i)) return;
        if (it.inF > M.outF + 1 || it.outF < M.inF - 1) return;
        if (M.types && M.types.indexOf(it.type) < 0) return;
        if (state[i] && state[i].key) return; // 這台電腦上的判斷優先
        state[i] = { kind: 'fp', noteId: M.noteId, key: M.key }; used[i] = 1;
      });
    });
    pl.labels.forEach(function (L) {
      var tol = L.audio ? 3 : 2, a = L.inF - tol, b = L.outF + tol;
      var near = [];
      if (L.only !== undefined) {
        state[L.only] = { kind: 'real', key: L.key }; used[L.only] = 1;
        L.near = L.matched = [L.only]; L.status = 'hit';
        return;
      }
      issues.forEach(function (it, i) {
        if (ignSet[i]) return;
        if (it.inF > b || it.outF < a) return;
        if (L.types && !!(TYPES[it.type] && TYPES[it.type].audio) !== L.audio) return; // 畫面標籤只比畫面、聲音標籤只比聲音
        if (state[i] && state[i].kind === 'fp') return; // 已經標成誤報
        near.push(i);
      });
      var good = near.filter(function (i) { return !L.types || L.types.indexOf(issues[i].type) >= 0; });
      var checked = L.types ? L.types.some(function (x) { return TYPES[x].audio ? has.audio : has.video; }) : (has.video || has.audio);
      L.near = near; L.matched = good;
      L.status = !checked ? 'skip' : good.length ? 'hit' : near.length ? 'type' : 'miss';
      near.forEach(function (i) { used[i] = 1; if (!state[i]) state[i] = { kind: 'real', noteId: L.noteId }; });
    });
    var extra = [], fp = [];
    issues.forEach(function (it, i) {
      if (ignSet[i]) return;
      if (state[i] && state[i].kind === 'fp') { fp.push(i); return; }
      if (used[i] || it.sev === 'info') return;
      if (TYPES[it.type] && TYPES[it.type].audio ? !has.audio : !has.video) return;
      extra.push(i);
    });
    var n = { hit: 0, type: 0, miss: 0, skip: 0 };
    pl.labels.forEach(function (L) { n[L.status]++; });
    var total = n.hit + n.type + n.miss;
    return { labels: pl.labels, clean: pl.clean, extra: extra, fp: fp, ign: ign, ignSet: ignSet, state: state, n: n, total: total, recall: total ? (n.hit + n.type) / total : null };
  }

  /* ---------------- 縮圖（用另一個隱藏的播放器，不影響正在看的畫面） ---------------- */
  function Thumbs(getSrc, fps) {
    this.getSrc = getSrc; this.fps = fps; this.cache = {}; this.chain = Promise.resolve(); this.v = null; this.key = null; this.url = null;
  }
  Thumbs.prototype.video = function () {
    var src = this.getSrc(); if (!src) return Promise.reject(new Error('no src'));
    var key = src.file ? 'f:' + src.file.name + src.file.size : 'u:' + src.url;
    if (this.v && this.key === key) return this.ready;
    this.destroy();
    var v = this.v = document.createElement('video'); this.key = key;
    v.muted = true; v.preload = 'auto';
    if (src.file) { this.url = URL.createObjectURL(src.file); v.src = this.url; } else { v.crossOrigin = 'anonymous'; v.src = src.url; }
    this.ready = new Promise(function (res, rej) { v.onloadeddata = function () { res(v); }; v.onerror = function () { rej(new Error('load')); }; });
    return this.ready;
  };
  Thumbs.prototype.get = function (issue, fpsNow) {
    var self = this, f = firstFrame(issue), id = issue.type + ':' + issue.inF + ':' + f;
    if (this.cache[id]) return Promise.resolve(this.cache[id]);
    var p = this.chain.then(function () {
      if (self.cache[id]) return self.cache[id];
      return self.video().then(function (v) {
        return seekTo(v, (f + 0.5) / (fpsNow || self.fps)).then(function () {
          var TW = 192, TH = 108, c = document.createElement('canvas'); c.width = TW; c.height = TH;
          var g = c.getContext('2d'), vw = v.videoWidth, vh = v.videoHeight;
          var boxes = boxesAt(issue, f), color = (TYPES[issue.type] || {}).color || '#fff';
          try {
            if (boxes && boxes.length) {
              // 放大框起來的地方
              var b = boxes[0], cw = Math.max(b[2] * vw * 2.2, vw * 0.12), ch = cw * TH / TW;
              if (b[3] * vh * 2.2 > ch) { ch = b[3] * vh * 2.2; cw = ch * TW / TH; }
              cw = Math.min(cw, vw); ch = Math.min(ch, vh);
              var sx = Math.min(vw - cw, Math.max(0, (b[0] + b[2] / 2) * vw - cw / 2)), sy = Math.min(vh - ch, Math.max(0, (b[1] + b[3] / 2) * vh - ch / 2));
              g.imageSmoothingEnabled = false;
              g.drawImage(v, sx, sy, cw, ch, 0, 0, TW, TH);
              g.strokeStyle = color; g.lineWidth = 2;
              boxes.forEach(function (bb) { g.strokeRect((bb[0] * vw - sx) / cw * TW, (bb[1] * vh - sy) / ch * TH, bb[2] * vw / cw * TW, bb[3] * vh / ch * TH); });
            } else g.drawImage(v, 0, 0, TW, TH);
            self.cache[id] = c.toDataURL('image/jpeg', 0.8);
          } catch (e) { self.cache[id] = ''; }
          return self.cache[id];
        });
      });
    });
    this.chain = p.catch(function () { /* 繼續下一張 */ });
    return p;
  };
  Thumbs.prototype.destroy = function () {
    if (this.v) { this.v.removeAttribute('src'); try { this.v.load(); } catch (e) { /* ignore */ } }
    if (this.url) URL.revokeObjectURL(this.url);
    this.v = null; this.url = null; this.key = null; this.cache = {};
  };

  /* =====================================================================
   * 側欄面板
   * o: { root, player, vid, version, project, getSrc, fileKey, canComment, isActive, seek, toNote, batchNotes, runAudio, onUpdate }
   * ===================================================================== */
  RT.qcPanel = function (o) {
    var $ = function (s) { return o.root.querySelector(s); };
    var esc = RT.esc, player = o.player;
    var P = { video: null, audio: null, issues: [], filter: null, sel: -1, selL: -1, cmp: null, show: true, running: false, at: 0, file: null, errors: [], vd: {} };
    // 「是錯誤／誤報／刪除」的判斷：只存在這台電腦，不會建立註記
    function saveVd() { RT.fileStore.set('qcvd:' + o.vid, P.vd); }
    function isIgn(i) { return !!(P.cmp && P.cmp.ignSet[i]); }
    var thumbs = new Thumbs(o.getSrc, player.exactFps);
    var io = null, alive = true;

    o.root.innerHTML = '<div class="tool-head">' +
      '<div class="row wrap" style="gap:6px 10px"><button class="btn sm primary" id="qcRun" title="掃描整支影片的畫面與聲音">▶ 一鍵檢查</button>' +
        '<label class="chk"><input type="checkbox" id="qcV" checked> 畫面</label><label class="chk"><input type="checkbox" id="qcA" checked> 聲音</label>' +
        '<span class="sp"></span><button class="btn sm ghost" id="qcOpt" title="靈敏度、解析度">設定</button></div>' +
      '<div class="qc-opts hidden" id="qcOpts">' +
        '<label class="row" style="gap:6px">靈敏度 <select id="qcSens"><option value="low">低（只列明顯的）</option><option value="mid">中</option><option value="high">高（可能較多誤判）</option></select></label>' +
        '<label class="row" style="gap:6px">解析度 <select id="qcRes"><option value="1920">完整（最多 1920 寬，抓得到單一像素雜點）</option><option value="960">快速（960 寬）</option></select></label>' +
        '<label class="row" style="gap:6px">聲音標準 <select id="qcARule">' + ruleOptions() + '</select></label>' +
        '<div class="dim" style="font-size:11.5px" id="qcARuleDesc"></div></div>' +
      '<div id="qcProg" class="hidden"><div class="row"><span class="grow" id="qcStage"></span><button class="btn sm ghost" id="qcCancel">取消</button></div><div class="aud-progress"><i style="width:0"></i></div></div>' +
      '<div id="qcSummary" class="qc-summary"></div>' +
      '<div class="row wrap hidden" id="qcBar" style="gap:6px">' +
        '<label class="chk" title="在影片上框出問題的位置"><input type="checkbox" id="qcShow" checked> 在畫面上標示</label><span class="sp"></span>' +
        '<button class="btn sm icon" id="qcPrev" title="上一個問題">‹</button><button class="btn sm icon" id="qcNext" title="下一個問題">›</button>' +
        '<button class="btn sm" id="qcCsv" title="匯出檢查結果（Excel 可開啟）">匯出 CSV</button>' +
        (o.canComment ? '<button class="btn sm" id="qcAll" title="把目前列出的項目都建立成註記">全部加為註記</button>' : '') + '</div>' +
      '</div>' +
      '<div class="tool-list" id="qcList"><div class="empty">按「一鍵檢查」掃描整支影片：<br>' +
        '<b>畫面</b>：夾格／閃格、空白格、缺格、重複格、疑似跳格、局部閃爍（破面）、雜點（firefly）、雜訊突增、缺貼圖（洋紅色）。<br>' +
        '<b>聲音</b>：爆音（滿格）、削波、超過上限。<br>結果會列在這裡並標在時間軸上，點一下跳到那一格並框出位置，也可以直接加為註記。<br>' +
        '<b>比對標註</b>：在有問題的地方下註記，開頭寫【夾格】【髒格】【雜點】【雜訊】【跳格】【重複格】【缺貼圖】【爆音】等標籤（沒問題的影片寫【正常】），檢查後會自動比對抓到、漏抓與誤報。<br>' +
        '<span class="dim">分析在你的電腦上進行，不會上傳影片。1080p 影片大約是播放時間的 0.5–2 倍。</span></div></div>';

    var sens = localStorage.getItem('rt_qc_sens') || 'mid', res = localStorage.getItem('rt_qc_res') || '1920';
    $('#qcSens').value = sens; $('#qcRes').value = res;
    $('#qcSens').onchange = function (e) { localStorage.setItem('rt_qc_sens', e.target.value); };
    $('#qcRes').onchange = function (e) { localStorage.setItem('rt_qc_res', e.target.value); };
    function ruleUI() {
      var thr = o.audioThr(), r = audioRule(), sel = $('#qcARule');
      sel.options[0].textContent = '依上限（' + thr + ' dBFS）';
      sel.value = r;
      $('#qcARuleDesc').textContent = AUD_RULES[r].desc(thr) + (r === 'limit' ? '。上限在「聲音」分頁設定。' : '。');
    }
    ruleUI();
    $('#qcOpt').onclick = function () { ruleUI(); $('#qcOpts').classList.toggle('hidden'); };
    $('#qcARule').onchange = function (e) { setAudioRule(e.target.value); ruleUI(); applyRule(); if (o.onAudioRule) o.onAudioRule(); };
    // 換標準：用存下來的原始資料重新判斷（不用重新分析）
    function applyRule(quiet) {
      if (!P.audio) return;
      var r = audioRule();
      if (P.audio.rule === r || (!P.audio.rule && r === 'limit')) return;
      if (!P.audio.raw) { if (!quiet) RT.toast('這次的聲音結果是舊版產生的，請重新檢查聲音才會套用新的標準'); return; }
      P.audio.issues = audioIssues(P.audio.raw, player.exactFps, r); P.audio.rule = r;
      merge(); render(); o.onUpdate();
      RT.fileStore.set('qc:' + o.vid, { at: P.at, file: P.file, video: P.video, audio: P.audio });
    }
    function audioResult(rep) {
      var r = audioRule();
      return { issues: audioIssues(rep, player.exactFps, r), rule: r, raw: audioRaw(rep), thrDb: rep.thrDb, channels: rep.channels, peakDb: rep.peakDb, lufs: rep.lufs };
    }
    $('#qcRun').onclick = function () { run(); };
    $('#qcCancel').onclick = function () { cancel(); };
    $('#qcShow').onchange = function (e) { P.show = e.target.checked; o.onUpdate(); };
    $('#qcPrev').onclick = function () { step(-1); };
    $('#qcNext').onclick = function () { step(1); };
    $('#qcCsv').onclick = exportCsv;
    if ($('#qcAll')) $('#qcAll').onclick = async function () {
      var l = visible(); if (!l.length || P.running) return;
      var btn = $('#qcAll'); btn.disabled = true;
      try {
        await o.batchNotes(l.map(function (x) { return x.it; }), function (d, n) {
          $('#qcProg').classList.remove('hidden'); $('#qcCancel').classList.add('hidden');
          setStage('建立註記中… ' + d + ' / ' + n, d / Math.max(1, n));
        });
      } finally {
        if (alive) { btn.disabled = false; $('#qcProg').classList.add('hidden'); $('#qcCancel').classList.remove('hidden'); }
      }
    };
    $('#qcSummary').addEventListener('click', function (e) {
      if (e.target.closest('[data-qcjson]')) { exportCmp(); return; }
      var c = e.target.closest('[data-qf]'); if (!c) return;
      var t = c.dataset.qf;
      P.filter = t === '*' || P.filter === t ? null : t;
      P.sel = -1; P.selL = -1;
      render(); o.onUpdate();
    });
    $('#qcList').addEventListener('click', async function (e) {
      var vb = e.target.closest('[data-qv]');
      if (vb) {
        var vi = Number(vb.dataset.vi), it0 = P.issues[vi];
        if (!it0) return;
        P.vd[issueKey(it0)] = vb.dataset.qv;
        saveVd();
        if (P.sel === vi && vb.dataset.qv === 'ign') P.sel = -1;
        render(); o.onUpdate();
        // 跳到下一個還沒判斷的項目
        var nx = visible().find(function (x) { return x.i > vi && !(P.cmp && P.cmp.state[x.i]); });
        if (nx) select(nx.i, true);
        return;
      }
      var kb = e.target.closest('[data-qk]');
      if (kb) {
        delete P.vd[kb.dataset.qk];
        saveVd(); render(); o.onUpdate();
        return;
      }
      var ub = e.target.closest('[data-qu]');
      if (ub && o.unverdict) {
        ub.disabled = true;
        try { await o.unverdict(ub.dataset.qu); } catch (er) { RT.fail(er); render(); }
        return;
      }
      var nb = e.target.closest('[data-qn]');
      if (nb) { o.toNote(P.issues[Number(nb.dataset.qn)]); return; }
      var lb = e.target.closest('[data-ql]');
      if (lb) { selectLabel(Number(lb.dataset.ql), true); return; }
      var it = e.target.closest('[data-qi]');
      if (it) select(Number(it.dataset.qi), true);
    });

    function setStage(txt, p) {
      if (!alive) return;
      $('#qcStage').textContent = txt;
      if (p !== null && p !== undefined) $('#qcProg .aud-progress i').style.width = Math.round(p * 100) + '%';
    }
    function fmtEta(sec) { sec = Math.max(0, Math.round(sec)); return sec >= 60 ? Math.floor(sec / 60) + ' 分 ' + (sec % 60) + ' 秒' : sec + ' 秒'; }

    async function run() {
      var src = o.getSrc();
      if (!src || !player.loaded()) { RT.toast('請先載入影片'); return; }
      var doV = $('#qcV').checked, doA = $('#qcA').checked;
      if (!doV && !doA) { RT.toast('請至少勾選「畫面」或「聲音」'); return; }
      if (job) { RT.toast('另一個版本正在檢查中，請等它完成或取消'); return; }
      P.running = true; P.errors = [];
      $('#qcRun').disabled = true; $('#qcProg').classList.remove('hidden');
      var audio = doA ? null : P.audio, video = doV ? null : P.video;
      var opt = { maxW: Number($('#qcRes').value) || 1920, sens: $('#qcSens').value, fps: player.exactFps, total: player.total };
      try {
        if (doA) {
          setStage('讀取聲音中…', 0);
          try {
            var rep = await o.runAudio(function (p) { setStage('分析聲音中… ' + Math.round(p * 100) + '%', p); });
            audio = rep ? audioResult(rep) : null;
          } catch (e) { P.errors.push('聲音：' + e.message); }
        }
        if (doV && alive) {
          setStage('準備讀取畫面…', 0);
          var t0 = Date.now();
          try {
            video = await scanVideo(src, opt, function (p, m) {
              var mode = m && m.mode === 'seek' ? '（相容模式，較慢）' : '';
              if (m && m.reason && !m.done) { setStage('改用相容模式逐格讀取：' + m.reason, 0); return; }
              var el = (Date.now() - ((m && m.t0) || t0)) / 1000, eta = p > 0.02 ? el / p - el : 0;
              setStage('分析畫面' + mode + ' ' + (m ? m.done + ' / ' + m.total + ' 格' : '') + (eta ? '・約剩 ' + fmtEta(eta) : ''), p);
            });
          } catch (e) {
            if (e.cancelled) { if (alive) RT.toast('已取消檢查'); return; } // 保留上次的結果
            P.errors.push('畫面：' + e.message);
          }
        }
        if (!alive) return;
        P.video = video; P.audio = audio; P.at = Date.now(); P.file = o.fileKey(); P.sel = -1; P.selL = -1;
        merge(); render(); o.onUpdate();
        RT.fileStore.set('qc:' + o.vid, { at: P.at, file: P.file, video: P.video, audio: P.audio });
        var errN = P.issues.filter(function (x) { return x.sev === 'err'; }).length;
        if (!P.errors.length) RT.toast(P.issues.length ? '檢查完成：' + P.issues.length + ' 個項目' + (errN ? '（' + errN + ' 個嚴重）' : '') : '檢查完成，沒有發現問題 👍', P.issues.length ? '' : 'ok');
      } finally {
        P.running = false;
        if (alive) { $('#qcRun').disabled = false; $('#qcProg').classList.add('hidden'); }
      }
    }
    function cancel() { if (job) { job.cancelled = true; try { job.w.postMessage({ type: 'cancel' }); } catch (e) { /* ignore */ } } }

    function merge() {
      var list = [];
      if (P.video) P.video.issues.forEach(function (x) { list.push(x); });
      if (P.audio) P.audio.issues.forEach(function (x) { list.push(x); });
      list.sort(function (a, b) { return a.inF - b.inF || SEV_RANK[a.sev] - SEV_RANK[b.sev]; });
      P.issues = list;
    }
    function visible() {
      var f = P.filter;
      if (f === '@ign') return P.issues.map(function (it, i) { return { it: it, i: i }; }).filter(function (x) { return isIgn(x.i); });
      var all = P.issues.map(function (it, i) { return { it: it, i: i }; }).filter(function (x) { return !isIgn(x.i); }); // 刪除的項目不顯示
      if (!f) return all;
      if (f.charAt(0) !== '@') return all.filter(function (x) { return x.it.type === f; });
      var C = P.cmp, s = {};
      if (!C) return all;
      if (f === '@extra') C.extra.forEach(function (i) { s[i] = 1; });
      else if (f === '@fp') C.fp.forEach(function (i) { s[i] = 1; });
      else C.labels.forEach(function (L) { if ('@' + L.status === f) L.near.forEach(function (i) { s[i] = 1; }); });
      return all.filter(function (x) { return s[x.i]; });
    }
    function labelMode() { return P.filter === '@hit' || P.filter === '@type' || P.filter === '@miss'; }
    function labelList() {
      if (!P.cmp || !labelMode()) return [];
      return P.cmp.labels.map(function (L, k) { return { L: L, k: k }; }).filter(function (x) { return '@' + x.L.status === P.filter; });
    }
    function computeCmp() {
      P.cmp = P.video || P.audio ? compareLabels(P.issues, o.getNotes ? o.getNotes() : [], { video: !!P.video, audio: !!P.audio }, P.vd) : null;
      if (P.filter && P.filter.charAt(0) === '@' && (!P.cmp || (P.filter === '@ign' && !P.cmp.ign.length))) P.filter = null;
    }
    function cmpHTML() {
      var C = P.cmp;
      if (!C) {
        if (!o.getNotes || !(P.video || P.audio)) return '';
        return '<div class="qc-cmp"><div><b>比對標註</b> <span class="dim">（還沒有判斷任何項目）</span></div>' +
          '<div class="dim" style="font-size:12px;line-height:1.6">在下面每一項按 <b>✓ 是錯誤</b>、<b>✗ 誤報</b> 或 <b>🗑 刪除</b>（不是錯誤、只是比較極端的鏡頭運動或特效，不想再看到）。判斷只存在這台電腦，<b>不會</b>建立註記；要讓廠商知道的，再按「＋註記」。' +
          '系統<b>沒抓到</b>的錯誤，再到「註記」分頁下註記，開頭寫標籤，例如 <b>【雜點】左上角兩顆亮點</b>（可用：【夾格】【髒格】【雜點】【雜訊】【跳格】【重複格】【缺貼圖】【空白格】【爆音】）；整支沒問題就在第一格寫【正常】。</div></div>';
      }
      var chip = function (f, label, n, tip) {
        return '<button class="qc-chip ' + (P.filter === f ? 'on' : '') + '" data-qf="' + f + '" title="' + esc(tip) + '">' + label + ' ' + n + '</button>';
      };
      var info = [];
      if (C.total) info.push('已確認／標註 ' + C.total + ' 處');
      if (C.clean) info.push('標記為正常');
      if (C.n.skip) info.push(C.n.skip + ' 處這次沒檢查');
      return '<div class="qc-cmp"><div class="row" style="gap:6px"><b>比對標註</b><span class="dim">' + info.join('・') + '</span><span class="sp"></span>' +
        '<button class="btn sm ghost" data-qcjson title="下載比對結果（JSON），用來調整判斷">匯出比對資料</button></div>' +
        '<div class="qc-chips">' +
        (C.total ? chip('@hit', '✅ 抓到', C.n.hit, '你標的地方，系統也列出同類型的問題') +
          chip('@type', '🔶 類型不同', C.n.type, '你標的地方系統有列出，但歸成別的類型') +
          chip('@miss', '❌ 漏抓', C.n.miss, '你標的地方，系統沒有列出任何項目') : '') +
        chip('@fp', '✗ 誤報', C.fp.length, '你按了「誤報」的項目') +
        chip('@extra', '⚠ 未確認', C.extra.length, '系統列出、但你還沒判斷的項目（不含「提示」）。在每一項按「✓ 是錯誤」、「✗ 誤報」或「🗑 刪除」。') +
        (C.ign.length ? chip('@ign', '🗑 已刪除', C.ign.length, '你按了「刪除」的項目，不會顯示在清單、時間軸和畫面上。點這裡可以看到並復原。') : '') +
        '</div>' +
        '<div class="dim" style="font-size:12px">' + (C.recall !== null ? '抓到率 ' + Math.round(C.recall * 100) + '%（' + (C.n.hit + C.n.type) + ' / ' + C.total + '）・' : '') +
          '誤報 ' + C.fp.length + ' 項・未確認 ' + C.extra.length + ' 項</div>' +
        '</div>';
    }
    function labelCard(x) {
      var L = x.L, st = { hit: ['✅ 抓到', 'ok'], type: ['🔶 類型不同', 'warn'], miss: ['❌ 漏抓', 'err'], skip: ['這次沒檢查', 'info'] }[L.status];
      var found = [];
      L.near.forEach(function (i) { var lb = (TYPES[P.issues[i].type] || {}).label; if (lb && found.indexOf(lb) < 0) found.push(lb); });
      var range = L.outF > L.inF ? '<span class="dim mono">→ ' + player.tc(L.outF) + '</span>' : '';
      return '<div class="qc-it lv-' + st[1] + (x.k === P.selL ? ' sel' : '') + '" data-ql="' + x.k + '">' +
        (L.audio ? '<div class="qc-th qc-th-a">♪</div>' : '<img class="qc-th" data-thl="' + x.k + '" alt="">') +
        '<div class="qc-b"><div class="qc-h"><span class="qc-tag" style="--c:#9aa3ad">' + esc(L.tag) + '</span><span class="mono">' + player.tc(L.inF) + '</span>' + range +
        '<span class="sp"></span><span class="qc-st">' + st[0] + '</span></div>' +
        (L.text ? '<div class="qc-d">' + esc(L.text) + '</div>' : '') +
        '<div class="qc-d dim">' + (L.status === 'miss' ? '系統在這附近（前後 2 格內）沒有列出任何項目' : L.status === 'skip' ? '這次沒有檢查' + (L.audio ? '聲音' : '畫面') : '系統列出：' + esc(found.join('、'))) + '</div></div></div>';
    }
    function labelIssue(L) { return { type: 'label', inF: L.inF, outF: L.outF, box: L.box ? [L.box] : null }; }
    function selectLabel(k, seek) {
      var L = P.cmp && P.cmp.labels[k]; if (!L) return;
      P.selL = k; P.sel = L.matched.length ? L.matched[0] : L.near.length ? L.near[0] : -1;
      o.root.querySelectorAll('.qc-it.sel').forEach(function (el) { el.classList.remove('sel'); });
      var el = o.root.querySelector('[data-ql="' + k + '"]');
      if (el) { el.classList.add('sel'); el.scrollIntoView({ block: 'nearest' }); }
      if (seek) o.seek(L.inF);
      o.onUpdate();
    }
    function exportCmp() {
      var C = P.cmp; if (!C) return;
      var st = P.video && P.video.stats;
      var slim = function (it) { var r = { type: it.type, sev: it.sev, inF: it.inF, outF: it.outF, detail: it.detail }; if (it.box) r.box = it.box; if (it.frames) r.frames = it.frames; return r; };
      var data = {
        kind: 'retake-notes-qc-compare', app: RT.VERSION, exportedAt: new Date().toISOString(), checkedAt: P.at ? new Date(P.at).toISOString() : null,
        project: o.project.name, version: o.version.label, versionId: o.vid, fileName: o.version.fileName || '', fileKey: P.file || '',
        fps: player.exactFps, totalFrames: player.total, sens: $('#qcSens').value, res: Number($('#qcRes').value),
        stats: st ? Object.keys(st).reduce(function (a, k) { if (k !== 'dbg') a[k] = st[k]; return a; }, {}) : null,
        audio: P.audio ? { rule: P.audio.rule || 'limit', thrDb: P.audio.thrDb, peakDb: P.audio.peakDb, lufs: P.audio.lufs, channels: P.audio.channels } : null,
        clean: C.clean, counts: { labels: C.total, hit: C.n.hit, type: C.n.type, miss: C.n.miss, skip: C.n.skip, fp: C.fp.length, extra: C.extra.length, ignored: C.ign.length },
        falsePositives: C.fp.map(function (i) { var r = slim(P.issues[i]); r.inTC = player.tc(r.inF); return r; }),
        ignored: C.ign.map(function (i) { var r = slim(P.issues[i]); r.inTC = player.tc(r.inF); return r; }),
        labels: C.labels.map(function (L) {
          return { tag: L.tag, name: L.name, inF: L.inF, outF: L.outF, inTC: player.tc(L.inF), box: L.box, text: L.text, status: L.status, source: L.local ? 'verdict' : 'note',
            found: L.near.map(function (i) { return slim(P.issues[i]); }) };
        }),
        extra: C.extra.map(function (i) { var r = slim(P.issues[i]); r.inTC = player.tc(r.inF); return r; })
      };
      var a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' }));
      a.download = (o.project.name + '_' + o.version.label + '_比對.json').replace(/[\\/:*?"<>|]/g, '_');
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
    }

    function render() {
      if (!alive) return;
      computeCmp();
      var cnt = {}, sev = { err: 0, warn: 0, info: 0 }, nShow = 0;
      P.issues.forEach(function (x, i) { if (isIgn(i)) return; nShow++; cnt[x.type] = (cnt[x.type] || 0) + 1; sev[x.sev]++; });
      var has = P.video || P.audio;
      $('#qcBar').classList.toggle('hidden', !P.issues.length);
      var sum = '';
      if (has) {
        var st = P.video && P.video.stats;
        sum += '<div class="qc-meta dim">' + (P.at ? '檢查時間 ' + new Date(P.at).toLocaleString('zh-TW', { hour12: false }) : '') +
          (st ? '・畫面 ' + st.frames + ' 格（分析 ' + st.analysisW + '×' + st.analysisH + (st.mode === 'seek' ? '，相容模式' : '') + (st.ms ? '，' + fmtEta(st.ms / 1000) : '') + '）' : '') +
          (P.audio ? (P.audio.rule && P.audio.rule !== 'limit' ? '・聲音標準：' + (AUD_RULES[P.audio.rule] || AUD_RULES['full1s:-0.3']).label : '・聲音上限 ' + P.audio.thrDb + ' dBFS') : '') + '</div>';
        if (P.file && o.fileKey() && P.file !== o.fileKey()) sum += '<div class="lv-warn" style="font-size:12px">⚠ 目前載入的檔案和上次檢查的不同，建議重新檢查。</div>';
        sum += '<div class="qc-chips"><button class="qc-chip ' + (!P.filter ? 'on' : '') + '" data-qf="*">全部 ' + nShow + '</button>' +
          ORDER.filter(function (t) { return cnt[t]; }).map(function (t) {
            return '<button class="qc-chip ' + (P.filter === t ? 'on' : '') + '" data-qf="' + t + '" title="' + esc(TYPES[t].tip) + '"><i style="background:' + TYPES[t].color + '"></i>' + TYPES[t].label + ' ' + cnt[t] + '</button>';
          }).join('') + '</div>';
        sum += cmpHTML();
        if (!P.issues.length) sum += '<div class="lv-ok" style="font-size:13px;margin-top:4px">✓ 沒有發現問題</div>';
        if (!P.video) sum += '<div class="dim" style="font-size:12px">（這次沒有檢查畫面）</div>';
        if (!P.audio) sum += '<div class="dim" style="font-size:12px">（這次沒有檢查聲音）</div>';
      }
      if (P.errors.length) sum += P.errors.map(function (e) { return '<div class="err" style="font-size:12.5px">' + esc(e) + '</div>'; }).join('');
      $('#qcSummary').innerHTML = sum;
      var tabCnt = o.tabCnt;
      if (tabCnt) tabCnt.innerHTML = !has ? '' : sev.err ? '<b class="bad-n">' + sev.err + '</b>' : nShow ? '<b class="warn-n">' + nShow + '</b>' : '✓';

      var list = visible();
      if (!has) return;
      if (io) io.disconnect();
      if (labelMode()) {
        var ll = labelList();
        $('#qcList').innerHTML = ll.length ? ll.map(labelCard).join('') : '<div class="empty">沒有項目。</div>';
        io = new IntersectionObserver(function (ents) {
          ents.forEach(function (en) {
            if (!en.isIntersecting) return;
            var img = en.target; io.unobserve(img);
            var L = P.cmp && P.cmp.labels[Number(img.dataset.thl)];
            if (!L) return;
            thumbs.get(labelIssue(L), player.exactFps).then(function (url) { if (url) img.src = url; else img.classList.add('none'); }).catch(function () { img.classList.add('none'); });
          });
        }, { root: $('#qcList'), rootMargin: '200px' });
        o.root.querySelectorAll('img[data-thl]').forEach(function (img) { io.observe(img); });
        return;
      }
      $('#qcList').innerHTML = list.length ? list.slice(0, 600).map(function (x) {
        var it = x.it, T = TYPES[it.type] || { label: it.type, color: '#999' };
        var range = it.outF > it.inF ? '<span class="dim mono">→ ' + player.tc(it.outF) + '</span>' : '';
        var vs = P.cmp && P.cmp.state[x.i];
        var acts = '';
        if (!vs) {
          acts = '<div class="qc-acts">' +
            '<button class="btn sm qc-yes" data-qv="real" data-vi="' + x.i + '" title="這是真的錯誤（只記在檢查分頁；要讓廠商知道請按「＋註記」）">✓ 是錯誤</button>' +
            '<button class="btn sm qc-no" data-qv="fp" data-vi="' + x.i + '" title="系統判斷錯了，這不是錯誤（例如特效、設計本來就這樣）。會記錄下來，用來調整檢查">✗ 誤報</button>' +
            '<button class="btn sm qc-del" data-qv="ign" data-vi="' + x.i + '" title="從清單拿掉，不算錯誤也不算誤報（例如比較極端的鏡頭運動、動態、粒子）。可以在「🗑 已刪除」復原">🗑 刪除</button></div>';
        } else {
          var vtxt = { real: '✓ 已確認是錯誤', fp: '✗ 已標為誤報', ign: '🗑 已刪除' }[vs.kind];
          var undo = vs.key ? '<button class="btn sm ghost" data-qk="' + esc(vs.key) + '" title="取消這個判斷">復原</button>'
            : o.unverdict && vs.noteId ? '<button class="btn sm ghost" data-qu="' + esc(vs.noteId) + '" title="取消這個判斷（刪除對應的標籤註記）">復原</button>' : '';
          acts = '<div class="qc-acts"><span class="qc-vd ' + vs.kind + '">' + vtxt + (vs.noteId ? '<span class="dim">（註記）</span>' : '') + '</span>' + undo + '</div>';
        }
        return '<div class="qc-it lv-' + it.sev + (x.i === P.sel ? ' sel' : '') + (vs && (vs.kind === 'fp' || vs.kind === 'ign') ? ' qc-isfp' : '') + '" data-qi="' + x.i + '">' +
          (T.audio ? '<div class="qc-th qc-th-a">♪</div>' : '<img class="qc-th" data-th="' + x.i + '" alt="">') +
          '<div class="qc-b"><div class="qc-h"><span class="qc-tag" style="--c:' + T.color + '">' + T.label + '</span><span class="mono">' + player.tc(it.inF) + '</span>' + range +
          '<span class="sp"></span>' + (o.canComment ? '<button class="btn sm ghost" data-qn="' + x.i + '" title="把這個項目加為註記（自動帶入時間與圈選位置，可以先修改說明）">＋註記</button>' : '') + '</div>' +
          '<div class="qc-d">' + esc(it.detail) + '</div>' + acts + '</div></div>';
      }).join('') + (list.length > 600 ? '<div class="dim" style="padding:8px">只列出前 600 筆</div>' : '') : '<div class="empty">沒有項目。</div>';
      // 縮圖：捲到才產生
      io = new IntersectionObserver(function (ents) {
        ents.forEach(function (en) {
          if (!en.isIntersecting) return;
          var img = en.target; io.unobserve(img);
          var it = P.issues[Number(img.dataset.th)];
          if (!it) return;
          thumbs.get(it, player.exactFps).then(function (url) { if (url) img.src = url; else img.classList.add('none'); }).catch(function () { img.classList.add('none'); });
        });
      }, { root: $('#qcList'), rootMargin: '200px' });
      o.root.querySelectorAll('img[data-th]').forEach(function (img) { io.observe(img); });
    }

    function select(i, seek) {
      P.sel = i;
      var it = P.issues[i]; if (!it) return;
      o.root.querySelectorAll('.qc-it.sel').forEach(function (el) { el.classList.remove('sel'); });
      var el = o.root.querySelector('[data-qi="' + i + '"]');
      if (el) { el.classList.add('sel'); el.scrollIntoView({ block: 'nearest' }); }
      if (seek) o.seek(firstFrame(it));
      o.onUpdate();
    }
    function step(dir) {
      if (labelMode()) {
        var ll = labelList(); if (!ll.length) return;
        var lp = ll.findIndex(function (x) { return x.k === P.selL; });
        lp = lp < 0 ? (dir > 0 ? 0 : ll.length - 1) : (lp + dir + ll.length) % ll.length;
        selectLabel(ll[lp].k, true);
        return;
      }
      var list = visible(); if (!list.length) return;
      var pos = list.findIndex(function (x) { return x.i === P.sel; });
      if (pos < 0) {
        // 從目前畫面的位置往前／往後找
        var f = player.frame;
        pos = dir > 0 ? list.findIndex(function (x) { return x.it.inF > f; }) : (function () { for (var q = list.length - 1; q >= 0; q--) if (list[q].it.inF < f) return q; return -1; })();
        if (pos < 0) pos = dir > 0 ? 0 : list.length - 1;
      } else pos = (pos + dir + list.length) % list.length;
      select(list[pos].i, true);
    }

    function exportCsv() {
      var rows = [['類型', '嚴重度', '入點 TC', '出點 TC', '入點格', '出點格', '說明']];
      var sevName = { err: '嚴重', warn: '警告', info: '提示' };
      visible().forEach(function (x) {
        var it = x.it;
        rows.push([(TYPES[it.type] || {}).label || it.type, sevName[it.sev], player.tc(it.inF), player.tc(it.outF), it.inF, it.outF, it.detail]);
      });
      var csv = '﻿' + rows.map(function (r) { return r.map(function (c) { c = String(c); return /[",\n]/.test(c) ? '"' + c.replace(/"/g, '""') + '"' : c; }).join(','); }).join('\r\n');
      var a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
      a.download = (o.project.name + '_' + o.version.label + '_QC檢查.csv').replace(/[\\/:*?"<>|]/g, '_');
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
    }

    /* ---- 畫面標示 ---- */
    function drawOverlay(canvas, frame) {
      var g = canvas.getContext('2d'), w = canvas.width, h = canvas.height;
      g.clearRect(0, 0, w, h);
      if (!P.show || !P.issues.length || !o.isActive()) return;
      var dpr = window.devicePixelRatio || 1;
      var labels = [];
      visible().forEach(function (x) {
        var it = x.it, T = TYPES[it.type];
        if (!T || T.audio || frame < it.inF || frame > it.outF) return;
        var sel = x.i === P.sel;
        var boxes = it.frames ? it.frames[frame] : it.box;
        g.save();
        g.strokeStyle = T.color; g.lineWidth = (sel ? 3 : 2) * dpr;
        g.shadowColor = 'rgba(0,0,0,.7)'; g.shadowBlur = 3 * dpr;
        if (!sel) g.setLineDash([6 * dpr, 4 * dpr]);
        if (boxes && boxes.length) {
          boxes.forEach(function (b) { g.strokeRect(b[0] * w, b[1] * h, Math.max(4 * dpr, b[2] * w), Math.max(4 * dpr, b[3] * h)); });
          labels.push({ x: boxes[0][0] * w, y: boxes[0][1] * h, T: T });
        } else if (WHOLE[it.type] || it.frames) {
          var m = 2 * dpr; g.strokeRect(m, m, w - 2 * m, h - 2 * m);
          labels.push({ x: 6 * dpr, y: 6 * dpr + 18 * dpr, T: T, inside: true });
        }
        g.restore();
      });
      g.font = '600 ' + Math.round(12 * dpr) + 'px "Noto Sans TC", sans-serif';
      g.textBaseline = 'bottom';
      labels.forEach(function (l, i) {
        var tw = g.measureText(l.T.label).width + 10 * dpr, th = 18 * dpr;
        var x = Math.min(w - tw, Math.max(0, l.x)), y = Math.max(th, l.y - 2 * dpr) + (l.inside ? i * (th + 2 * dpr) : 0);
        g.fillStyle = l.T.color; g.fillRect(x, y - th, tw, th);
        g.fillStyle = '#000'; g.fillText(l.T.label, x + 5 * dpr, y - 3 * dpr);
      });
    }

    /* ---- 時間軸標記 ---- */
    function marksHTML(pctOf) {
      if (!P.issues.length || !player.total) return '';
      return visible().map(function (x) {
        var it = x.it, T = TYPES[it.type] || { color: '#999', label: '' };
        var l = pctOf(it.inF), wd = Math.max(0, pctOf(it.outF) - l);
        return '<div class="tl-qcm' + (x.i === P.sel ? ' sel' : '') + (T.audio ? ' a' : '') + '" data-qi="' + x.i + '" style="left:' + l + '%;width:calc(' + wd + '% + 3px);background:' + T.color + '" title="' + esc(T.label + '　' + player.tc(it.inF)) + '"></div>';
      }).join('');
    }

    // 上次的結果（只存在這台電腦）
    RT.fileStore.get('qcvd:' + o.vid).then(function (vd) {
      if (!alive || !vd) return;
      Object.keys(vd).forEach(function (k) { if (!(k in P.vd)) P.vd[k] = vd[k]; });
      if (P.issues.length) { render(); o.onUpdate(); }
    });
    RT.fileStore.get('qc:' + o.vid).then(function (saved) {
      if (!alive || !saved || P.issues.length || P.running) return;
      P.video = saved.video || null; P.audio = saved.audio || null; P.at = saved.at; P.file = saved.file;
      merge(); render(); o.onUpdate();
      applyRule(true);
    });

    return {
      drawOverlay: drawOverlay,
      marksHTML: marksHTML,
      select: select,
      step: step,
      label: function (i) { var it = P.issues[i]; return it ? (TYPES[it.type] || {}).label + '　' + it.detail : ''; },
      rerender: function () { render(); o.onUpdate(); },
      // 聲音分頁單獨分析的結果，放進檢查清單（畫面結果保留）
      audioRuleChanged: function () { ruleUI(); applyRule(true); },
      useAudio: function (rep) {
        if (P.running) return;
        P.audio = audioResult(rep);
        P.at = P.at || Date.now(); P.file = P.file || o.fileKey();
        merge(); render(); o.onUpdate();
        RT.fileStore.set('qc:' + o.vid, { at: P.at, file: P.file, video: P.video, audio: P.audio });
      },
      sourceChanged: function () { thumbs.destroy(); render(); },
      hasIssues: function () { return P.issues.length > 0; },
      destroy: function () { alive = false; cancel(); thumbs.destroy(); if (io) io.disconnect(); }
    };
  };

  RT.qc = {
    TYPES: TYPES, scanVideo: scanVideo, audioIssues: audioIssues, audioRule: audioRule, setAudioRule: setAudioRule, AUD_RULES: AUD_RULES, ruleOptions: ruleOptions, touchList: touchList, shapesFor: shapesFor, firstFrame: firstFrame,
    parseLabels: parseLabels, compareLabels: compareLabels, tagFor: tagFor, issueKey: issueKey,
    running: function () { return !!job; },
    cancel: function () { if (job) { job.cancelled = true; try { job.w.postMessage({ type: 'cancel' }); } catch (e) { /* ignore */ } } }
  };
})();
