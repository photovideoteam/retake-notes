/* Retake Notes — Styleframe（靜態圖審閱）與下載
 * Styleframe 存在 Versions 表（kind = 'frame'），註記、回覆、摘要、權限都和影片共用。
 * 原檔 / 顯示用圖 / 縮圖存在系統的雲端硬碟資料夾；也可以只記錄 Google Drive 連結。 */
(function () {
  'use strict';
  const RT = window.RT;
  const cfg = window.RT_CONFIG || {};
  const { esc, $, $$ } = RT;
  const COLORS = ['#ffd400', '#ff3b6b', '#3ecf8e', '#4c9dff', '#ffffff', '#b072ff'];
  const WIDTHS = [[0.0025, '細'], [0.004, '中'], [0.007, '粗']];
  const STATUS_VAR = { '待修改': 'var(--s-todo)', '修改中': 'var(--s-doing)', '已修改': 'var(--s-fixed)', '已確認': 'var(--s-ok)', '不修改': 'var(--s-skip)' };
  const MAX_MB = 25;
  const IMG_TYPES = /^image\/(jpeg|png|webp|gif|bmp|avif)$/;
  const escText = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  /* ================= 共用：Google Drive、下載 ================= */
  RT.driveId = function (url) {
    const m = String(url || '').match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:export=\w+&)?id=)([\w-]{20,})/) ||
      String(url || '').match(/googleapis\.com\/drive\/v3\/files\/([\w-]{20,})/);
    return m ? m[1] : '';
  };
  // 讀 Google Drive 檔案的名稱、大小（需設為「知道連結的人都能檢視」，且只在正式網址可用：API 金鑰限制了來源網站）
  const metaCache = {};
  RT.driveMeta = async function (url) {
    const id = RT.driveId(url);
    if (!id || !cfg.GOOGLE_API_KEY) return null;
    if (metaCache[id]) return metaCache[id];
    const r = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?fields=name,size,mimeType&supportsAllDrives=true&key=${encodeURIComponent(cfg.GOOGLE_API_KEY)}`);
    if (!r.ok) throw new Error('無法讀取雲端檔案資訊（' + r.status + '）');
    return (metaCache[id] = await r.json());
  };
  function urlBaseName(url) {
    try {
      const u = new URL(url, location.href);
      const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
      return /\.\w{2,5}$/.test(last) ? last : '';
    } catch (e) { return ''; }
  }
  RT.urlFileName = urlBaseName;
  function safeName(name) { return String(name || 'file').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim() || 'file'; }

  RT.downloadBlob = function (blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = safeName(name);
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  };
  function dataUrlToBlob(dataUrl) {
    const m = /^data:([^;]+);base64,(.*)$/.exec(dataUrl);
    const bin = atob(m[2]);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: m[1] });
  }

  // 右下角的下載進度
  function progressBox(name) {
    const box = RT.el(`<div class="dl-box"><div class="row"><b class="grow ellipsis" title="${esc(name)}">⬇ ${esc(name)}</b><button class="btn sm ghost" data-cancel>取消</button></div>
      <div class="dl-bar"><i></i></div><div class="dim dl-txt">準備中…</div></div>`);
    document.body.appendChild(box);
    const ac = new AbortController();
    $('[data-cancel]', box).onclick = () => { ac.abort(); box.remove(); };
    return {
      signal: ac.signal,
      set(done, total) {
        const mb = (n) => (n / 1048576).toFixed(1);
        $('i', box).style.width = total ? Math.min(100, done / total * 100) + '%' : '30%';
        $('.dl-txt', box).textContent = total ? `${mb(done)} / ${mb(total)} MB` : `${mb(done)} MB`;
      },
      text(t) { $('.dl-txt', box).textContent = t; },
      done() { box.remove(); }
    };
  }
  async function streamTo(resp, writable, pb) {
    const total = Number(resp.headers.get('content-length')) || 0;
    const reader = resp.body.getReader();
    let done = 0;
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      await writable.write(r.value);
      done += r.value.length;
      pb.set(done, total);
    }
  }

  /* 存檔：先問存到哪裡（必須在點擊當下呼叫），再取得內容。
   * src = { url } 直接下載網址，或 { get: async () => Blob } */
  RT.saveAs = async function (name, src) {
    name = safeName(name);
    let handle = null;
    if (window.showSaveFilePicker) {
      try { handle = await window.showSaveFilePicker({ suggestedName: name }); }
      catch (e) { if (e.name === 'AbortError') return false; handle = null; }
    }
    const pb = progressBox(name);
    try {
      if (src.url) {
        let resp;
        try { resp = await fetch(src.url, { signal: pb.signal }); }
        catch (e) {
          if (e.name === 'AbortError') return false;
          resp = null;
        }
        if (!resp || !resp.ok) {
          // 不允許跨網域讀取：改用新分頁開啟，由瀏覽器下載
          pb.done();
          window.open(src.url, '_blank', 'noopener');
          RT.toast(`已在新分頁開啟檔案。若瀏覽器沒有自動下載，請另存為「${name}」`);
          return true;
        }
        if (handle) {
          const w = await handle.createWritable();
          try { await streamTo(resp, w, pb); await w.close(); }
          catch (e) { try { await w.abort(); } catch (x) { /* 忽略 */ } throw e; }
        } else {
          RT.downloadBlob(await resp.blob(), name);
        }
      } else {
        pb.text('從系統取得檔案中…');
        const blob = await src.get();
        if (pb.signal.aborted) return false;
        if (handle) { const w = await handle.createWritable(); await w.write(blob); await w.close(); }
        else RT.downloadBlob(blob, name);
      }
      RT.toast('已下載：' + name, 'ok');
      return true;
    } catch (e) {
      if (e.name !== 'AbortError') RT.fail(e);
      return false;
    } finally { pb.done(); }
  };

  /* 影片下載：檔名 = 系統上顯示的檔名 */
  RT.downloadVersion = async function (v, project) {
    if (!v.url) {
      RT.toast(`這個版本是本機檔案（${v.fileName || '未記錄檔名'}），系統沒有存放影片，請向上傳的人索取檔案。`, 'bad');
      return;
    }
    const url = RT.normalizeVideoUrl(v.url);
    let name = v.fileName;
    if (!name) { const meta = await RT.driveMeta(v.url).catch(() => null); name = meta && meta.name; }
    name = name || urlBaseName(v.url) || `${project.name}_${v.label}.mp4`;
    return RT.saveAs(name, { url });
  };

  /* Styleframe 下載：系統存的原檔，或雲端連結 */
  function frameSource(f) {
    if (f.fileId) return { get: async () => { const r = await RT.call('getOriginal', { id: f.id }); return dataUrlToBlob(r.dataUrl); } };
    if (f.url) return { url: RT.normalizeVideoUrl(f.url) };
    return null;
  }
  RT.downloadFrame = function (f) {
    const src = frameSource(f);
    if (!src) { RT.toast('找不到這張圖的檔案', 'bad'); return; }
    return RT.saveAs(f.fileName || f.label, src);
  };

  // 一次下載多張（同一天）：Chrome / Edge 可以選資料夾直接寫入，其他瀏覽器逐一下載
  async function downloadMany(frames, folderLabel) {
    if (!frames.length) return;
    let dir = null;
    if (window.showDirectoryPicker) {
      try { dir = await window.showDirectoryPicker({ mode: 'readwrite', id: 'rt-styleframes' }); }
      catch (e) { if (e.name === 'AbortError') return; dir = null; }
    }
    const pb = progressBox(`${folderLabel}（${frames.length} 張）`);
    const used = {};
    let ok = 0;
    const fails = [];
    try {
      for (let i = 0; i < frames.length; i++) {
        if (pb.signal.aborted) break;
        const f = frames[i];
        pb.set(i, frames.length);
        pb.text(`${i + 1} / ${frames.length}　${f.fileName}`);
        let name = safeName(f.fileName || f.label);
        if (used[name.toLowerCase()]) { const k = ++used[name.toLowerCase()]; name = name.replace(/(\.\w+)?$/, ` (${k})$1`); } else used[name.toLowerCase()] = 1;
        try {
          const src = frameSource(f);
          let blob;
          if (src.get) blob = await src.get();
          else { const r = await fetch(src.url, { signal: pb.signal }); if (!r.ok) throw new Error(r.status); blob = await r.blob(); }
          if (dir) { const fh = await dir.getFileHandle(name, { create: true }); const w = await fh.createWritable(); await w.write(blob); await w.close(); }
          else { RT.downloadBlob(blob, name); await new Promise((r) => setTimeout(r, 600)); }
          ok++;
        } catch (e) { if (e.name === 'AbortError') break; fails.push(f.fileName); }
      }
    } finally { pb.done(); }
    if (fails.length) RT.toast(`已下載 ${ok} 張，${fails.length} 張失敗：${fails.slice(0, 3).join('、')}${fails.length > 3 ? '…' : ''}`, 'bad');
    else if (ok) RT.toast(`已下載 ${ok} 張${dir ? '到「' + dir.name + '」' : ''}`, 'ok');
  }

  /* ================= 圖片處理 ================= */
  function readDataUrl(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(new Error('無法讀取檔案'));
      r.readAsDataURL(file);
    });
  }
  function loadImg(src, cors) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      if (cors) img.crossOrigin = 'anonymous';
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('無法載入圖片'));
      img.src = src;
    });
  }
  function scaled(img, maxSide, quality) {
    const s = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(img.naturalWidth * s)); c.height = Math.max(1, Math.round(img.naturalHeight * s));
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', quality || 0.86);
  }
  // 本機圖片 → 原檔、顯示用（長邊 2560 以內的 JPG，小檔直接用原檔）、縮圖
  async function prepareLocal(file) {
    if (!IMG_TYPES.test(file.type)) throw new Error('只支援 JPG / PNG / WebP / GIF 圖片');
    if (file.size > MAX_MB * 1048576) throw new Error(`檔案超過 ${MAX_MB} MB`);
    const original = await readDataUrl(file);
    const img = await loadImg(original);
    const big = Math.max(img.naturalWidth, img.naturalHeight) > 2560 || file.size > 3 * 1048576;
    return {
      originalData: original,
      previewData: big ? scaled(img, 2560, 0.9) : '',
      thumbData: scaled(img, 480, 0.8),
      width: img.naturalWidth, height: img.naturalHeight
    };
  }
  // 雲端連結 → 檔名、縮圖（讀不到就沒有縮圖）
  async function prepareUrl(url) {
    const out = { url, fileName: '' };
    const meta = await RT.driveMeta(url).catch(() => null);
    if (meta) {
      if (meta.mimeType && !/^image\//.test(meta.mimeType)) throw new Error('這個連結不是圖片檔（' + meta.mimeType + '）');
      out.fileName = meta.name;
    }
    out.fileName = out.fileName || urlBaseName(url) || 'styleframe.jpg';
    try {
      const img = await loadImg(RT.normalizeVideoUrl(url), true);
      out.thumbData = scaled(img, 480, 0.8);
      out.width = img.naturalWidth; out.height = img.naturalHeight;
    } catch (e) { /* 沒有縮圖也可以 */ }
    return out;
  }

  /* 顯示用圖片網址 */
  async function frameImageSrc(f) {
    if (f.previewId || f.fileId) {
      const id = f.previewId || f.fileId;
      const files = await RT.getFiles([id]);
      if (files[id]) return { src: files[id], cors: false };
    }
    if (f.url) return { src: RT.normalizeVideoUrl(f.url), cors: true };
    throw new Error('找不到這張圖的檔案');
  }

  /* ================= 新增 / 編輯 Styleframe ================= */
  RT.frameModal = function (data, date, after) {
    let files = [];
    const fmtMB = (n) => (n / 1048576).toFixed(1) + ' MB';
    RT.modal({
      title: '新增 Styleframe', wide: true, noEnter: true,
      body: `<div class="grid2"><label class="field"><span>日期</span><input type="date" name="date" value="${esc(date || RT.todayStr())}"></label><div></div></div>
        <div class="field"><span>圖片來源</span><div class="row wrap" style="gap:16px">
          <label class="chk"><input type="radio" name="src" value="local" checked> 本機圖片（上傳到系統，可多選）</label>
          <label class="chk"><input type="radio" name="src" value="url"> Google Drive 連結</label></div></div>
        <div data-srcpane="local" class="field">
          <div class="drop sf-drop" data-drop>拖曳圖片到這裡，或 <button class="btn sm" type="button" data-pick>選擇檔案</button>
            <input type="file" accept="image/jpeg,image/png,image/webp,image/gif" multiple hidden data-file></div>
          <div class="hint">JPG / PNG / WebP / GIF，每張 ${MAX_MB} MB 以內。原檔會保留給有權限的人下載，審閱時顯示縮小後的版本。</div>
          <div class="sf-picked" data-list></div>
        </div>
        <div data-srcpane="url" class="field hidden">
          <textarea name="urls" rows="5" placeholder="每行貼一個連結，例如&#10;https://drive.google.com/file/d/…/view"></textarea>
          <div class="hint">檔案需設為「知道連結的人都能檢視」。檔名會從 Google Drive 讀取；圖片不會複製到系統。</div>
        </div>
        <div class="dim" data-prog style="font-size:12.5px"></div>`,
      okText: '新增',
      onOpen: (m) => {
        const panes = () => { const s = $('[name=src]:checked', m).value; $$('[data-srcpane]', m).forEach((el) => el.classList.toggle('hidden', el.dataset.srcpane !== s)); };
        $$('[name=src]', m).forEach((r) => r.onchange = panes);
        const list = $('[data-list]', m);
        const render = () => {
          list.innerHTML = files.map((f, i) => `<div class="row sf-pick ${f.size > MAX_MB * 1048576 || !IMG_TYPES.test(f.type) ? 'bad' : ''}"><span class="grow ellipsis">${esc(f.name)}</span>
            <span class="dim">${fmtMB(f.size)}</span><button class="btn sm ghost" type="button" data-rm="${i}">✕</button></div>`).join('') +
            (files.length ? `<div class="dim" style="font-size:12px;margin-top:4px">共 ${files.length} 張</div>` : '');
        };
        list.onclick = (e) => { const b = e.target.closest('[data-rm]'); if (b) { files.splice(Number(b.dataset.rm), 1); render(); } };
        const add = (fl) => { [...fl].forEach((f) => { if (!files.some((x) => x.name === f.name && x.size === f.size)) files.push(f); }); render(); };
        $('[data-pick]', m).onclick = () => $('[data-file]', m).click();
        $('[data-file]', m).onchange = (e) => { add(e.target.files); e.target.value = ''; };
        const drop = $('[data-drop]', m);
        ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
        ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
        drop.addEventListener('drop', (e) => add(e.dataTransfer.files));
      },
      onOk: async (m) => {
        const frameDate = $('[name=date]', m).value;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(frameDate)) throw new Error('請選擇日期');
        const src = $('[name=src]:checked', m).value;
        const items = src === 'local' ? files.slice() : $('[name=urls]', m).value.split(/\s+/).map((s) => s.trim()).filter(Boolean);
        if (!items.length) throw new Error(src === 'local' ? '請選擇圖片' : '請貼上連結');
        if (src === 'url') { const bad = items.find((u) => !/^https:\/\//i.test(u)); if (bad) throw new Error('連結需為 https:// 開頭：' + bad); }
        const prog = $('[data-prog]', m);
        const fails = [];
        let ok = 0;
        for (let i = 0; i < items.length; i++) {
          const it = items[i];
          const label = src === 'local' ? it.name : it;
          prog.textContent = `處理中 ${i + 1} / ${items.length}：${label}`;
          try {
            const prep = src === 'local' ? await prepareLocal(it) : await prepareUrl(it);
            const ver = Object.assign({ kind: 'frame', projectId: data.project.id, frameDate, fileName: src === 'local' ? it.name : prep.fileName, fileSize: src === 'local' ? it.size : '' }, prep);
            await RT.call('saveVersion', { version: ver });
            ok++;
          } catch (e) { fails.push(label + '：' + e.message); }
        }
        prog.textContent = '';
        if (fails.length) {
          if (src === 'local') files = files.filter((f) => fails.some((x) => x.startsWith(f.name + '：')));
          else $('[name=urls]', m).value = fails.map((x) => x.split('：')[0]).join('\n');
          if (ok) after && after(frameDate, true);
          throw new Error(`已新增 ${ok} 張，${fails.length} 張失敗：\n` + fails.join('\n'));
        }
        RT.toast(`已新增 ${ok} 張 Styleframe`, 'ok');
        after && after(frameDate);
      }
    });
  };

  function editFrameModal(data, f, after) {
    RT.modal({
      title: '編輯 Styleframe',
      body: `<p class="mono" style="margin:0 0 12px;word-break:break-all">${esc(f.fileName)}</p>
        <div class="grid2"><label class="field"><span>日期</span><input type="date" name="date" value="${esc(f.frameDate)}"></label>
        <label class="field"><span>狀態</span><select name="status">${RTCore.VERSION_STATUS.map((s) => `<option ${f.status === s ? 'selected' : ''} ${s === '已核准' && !data.canManage && f.status !== s ? 'disabled' : ''}>${s}</option>`).join('')}</select></label></div>
        <label class="field"><span>備註</span><input type="text" name="remark" value="${esc(f.remark || '')}"></label>`,
      okText: '儲存',
      onOk: async (m) => {
        await RT.call('saveVersion', { version: { id: f.id, frameDate: $('[name=date]', m).value, status: $('[name=status]', m).value, remark: $('[name=remark]', m).value } });
        RT.toast('已儲存', 'ok');
        after && after($('[name=date]', m).value);
      }
    });
  }

  /* ================= 專案頁的 Styleframe 分頁 ================= */
  const sortFrames = (a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0);
  RT.renderFrameTab = function (box, data, q, opts) {
    const frames = data.frames || [];
    const canAdd = !RT.isGuest();
    const canManage = !!data.canManage;
    const byDate = {};
    frames.forEach((f) => { (byDate[f.frameDate || ''] = byDate[f.frameDate || ''] || []).push(f); });
    const dates = Object.keys(byDate).sort().reverse();
    let cur = q.date && byDate[q.date] ? q.date : dates[0] || '';
    const reload = (d) => { opts.setQuery({ tab: 'sf', date: d || cur }); RT.route(); };

    function draw() {
      const list = (byDate[cur] || []).slice().sort(sortFrames);
      box.innerHTML = `<div class="sf-tab">
        <div class="sf-dates">${dates.length ? dates.map((d) => {
          const open = byDate[d].reduce((s, f) => s + f.stats.total - f.stats.done, 0);
          return `<button class="sf-date ${d === cur ? 'on' : ''}" data-date="${esc(d)}"><span class="mono">${esc(d)}</span><span class="dim">${byDate[d].length} 張${open ? `・<b class="open-n">${open}</b>` : ''}</span></button>`;
        }).join('') : '<div class="dim" style="padding:10px;font-size:12.5px">還沒有 Styleframe</div>'}</div>
        <div class="sf-day">
          <div class="row wrap"><h3 class="grow" style="margin:0">${cur ? esc(cur) + `<span class="dim" style="font-weight:400;font-size:13px">　${list.length} 張</span>` : ''}</h3>
            ${cur && data.canDownload && list.length ? '<button class="btn sm" data-dlall>⬇ 下載這天全部</button>' : ''}
            ${canAdd ? '<button class="btn sm primary" data-addsf>＋ 新增 Styleframe</button>' : ''}</div>
          ${list.length ? `<div class="sf-grid">${list.map((f) => `<div class="sf-card" data-href="#/f/${esc(f.id)}">
              <div class="sf-thumb">${f.thumbId ? `<img data-file="${esc(f.thumbId)}" alt="">` : f.url ? `<img src="${esc(RT.normalizeVideoUrl(f.url))}" loading="lazy" alt="">` : ''}
                ${f.stats.total ? `<span class="sf-cnt">${f.stats.total - f.stats.done ? `<b>${f.stats.total - f.stats.done}</b> / ` : '✓ '}${f.stats.total}</span>` : ''}</div>
              <div class="sf-name" title="${esc(f.fileName)}">${esc(f.fileName)}</div>
              <div class="row" style="gap:6px">${RT.statusPill(f.status)}${f.url ? '<span class="chip" style="font-size:11px">雲端</span>' : ''}<span class="sp"></span>
                ${canAdd ? `<button class="btn sm ghost" data-editf="${esc(f.id)}" title="編輯日期／狀態">✎</button>` : ''}
                ${data.canDownload ? `<button class="btn sm ghost" data-dlf="${esc(f.id)}" title="下載">⬇</button>` : ''}
                ${canManage ? `<button class="btn sm ghost danger" data-delf="${esc(f.id)}" title="刪除">✕</button>` : ''}</div>
            </div>`).join('')}</div>`
          : `<div class="empty">${canAdd ? '按「新增 Styleframe」選擇本機圖片或貼上 Google Drive 連結。' : '還沒有 Styleframe。'}</div>`}
        </div></div>`;
      const ids = $$('img[data-file]', box).map((i) => i.dataset.file);
      if (ids.length) RT.getFiles(ids).then((fs) => { $$('img[data-file]', box).forEach((img) => { if (fs[img.dataset.file]) img.src = fs[img.dataset.file]; }); });
    }
    box.onclick = async (e) => {
      const t = e.target.closest('button, [data-href]');
      if (!t) return;
      if (t.dataset.date !== undefined && t.classList.contains('sf-date')) { cur = t.dataset.date; opts.setQuery({ tab: 'sf', date: cur }); draw(); return; }
      if ('addsf' in t.dataset) { RT.frameModal(data, cur || RT.todayStr(), (d) => reload(d)); return; }
      if ('dlall' in t.dataset) { downloadMany((byDate[cur] || []).slice().sort(sortFrames), cur); return; }
      const f = (id) => frames.find((x) => x.id === id);
      if (t.dataset.editf) { e.stopPropagation(); editFrameModal(data, f(t.dataset.editf), (d) => reload(d)); return; }
      if (t.dataset.dlf) { e.stopPropagation(); RT.downloadFrame(f(t.dataset.dlf)); return; }
      if (t.dataset.delf) {
        e.stopPropagation();
        const x = f(t.dataset.delf);
        if (await RT.confirm(`刪除 Styleframe「${x.fileName}」？\n這張圖的 ${x.stats.total} 則註記與回覆會一併刪除；系統存放的圖檔會移到雲端硬碟垃圾桶。`, '刪除', true)) {
          try { await RT.call('deleteVersion', { id: x.id }); RT.toast('已刪除'); reload(cur); } catch (er) { RT.fail(er); }
        }
        return;
      }
      if (t.dataset.href && t.tagName !== 'BUTTON') location.hash = t.dataset.href;
    };
    draw();
  };

  /* ================= Styleframe 審閱頁 ================= */
  RT.pageFrame = async function (fid, q) {
    const main = RT.shell('projects', '<div class="dim" style="padding:30px">載入中…</div>');
    let data;
    try { data = await RT.call('getFrame', { id: fid }); }
    catch (e) { RT.fail(e); main.innerHTML = `<div class="page"><div class="empty">${esc(e.message)}</div></div>`; return; }
    const frame = data.frames.find((f) => f.id === fid);
    const project = data.project;
    const user = RT.user();
    const canManage = !!data.canManage, isGuest = RT.isGuest(), isStaff = RT.isStaff();
    const canComment = !isGuest || RT.session.share.canComment;
    const peopleMap = {};
    data.people.forEach((p) => { peopleMap[p.username.toLowerCase()] = p; });
    const sameDay = data.frames.filter((f) => f.frameDate === frame.frameDate).sort(sortFrames);
    const idx = sameDay.findIndex((f) => f.id === fid);
    const dates = [...new Set(data.frames.map((f) => f.frameDate))].sort().reverse();
    document.title = `${frame.fileName} · ${project.name} — ${cfg.SITE_NAME || 'Retake Notes'}`;
    const backHref = `#/p/${esc(project.id)}?tab=sf&date=${esc(frame.frameDate)}`;

    const S = { notes: data.notes, sel: q.note || null, attach: [], drawMode: false, zoom: 'fit', filters: { status: new Set(RTCore.NOTE_STATUS), q: '', assignee: '' }, replyDraft: {}, replyAttach: {}, timers: [], lastSig: '', img: null,
      guide: localStorage.getItem('rt_guide_sf') || '' }; // 安全框／遮罩（和影片頁分開記）

    const statusSel = isGuest ? RT.statusPill(frame.status)
      : `<select id="verStatus" title="這張圖的狀態">${RTCore.VERSION_STATUS.map((s) => `<option ${s === frame.status ? 'selected' : ''} ${s === '已核准' && !canManage ? 'disabled' : ''}>${s}</option>`).join('')}</select>`;
    main.innerHTML = `<div class="review sf-review">
      <div class="rv-top">
        <a class="btn ghost sm" href="${backHref}">‹ 專案</a>
        <span class="title" title="${esc(project.name)}">${esc(project.name)}</span>
        <select id="dateSel" title="切換日期">${dates.map((d) => `<option ${d === frame.frameDate ? 'selected' : ''}>${esc(d)}</option>`).join('')}</select>
        <button class="btn sm icon" id="prevF" title="上一張 (←)" ${idx <= 0 ? 'disabled' : ''}>‹</button>
        <span class="mono dim" style="font-size:12.5px">${idx + 1} / ${sameDay.length}</span>
        <button class="btn sm icon" id="nextF" title="下一張 (→)" ${idx >= sameDay.length - 1 ? 'disabled' : ''}>›</button>
        <span class="fname ellipsis" title="${esc(frame.fileName)}">${esc(frame.fileName)}</span>
        ${statusSel}
        <span class="sp"></span>
        ${data.canDownload ? '<button class="btn sm" id="dlBtn" title="下載原始圖檔（檔名與系統上顯示的相同）">⬇ 下載</button>' : ''}
        <button class="btn sm icon" id="helpBtn" title="快捷鍵">?</button>
      </div>
      <div class="rv-main">
        <div class="rv-left" id="rvLeft">
          <div class="sf-info"><span class="mono">${esc(frame.frameDate)}</span><b class="ellipsis" title="${esc(frame.fileName)}">${esc(frame.fileName)}</b>${frame.remark ? `<span class="dim ellipsis">${esc(frame.remark)}</span>` : ''}<span class="sp"></span><span class="dim mono" id="imgSize"></span></div>
          <div class="stage sf-stage" id="stage">
            <div class="sf-canvas" id="sfCanvas"><img id="sfImg" alt="" draggable="false"><canvas class="guides"></canvas><canvas class="annot"></canvas><div class="wm hidden"></div></div>
            <div class="loader" id="loader"><div class="box"><div class="dim">載入圖片中…</div></div></div>
          </div>
          <div class="drawbar">
            ${canComment ? `<button class="btn sm" id="btnDraw" title="畫記模式 (D)">✎ 畫記</button>
            <span id="drawTools" class="row wrap" style="gap:6px">
              ${[['pen', '畫筆'], ['arrow', '箭頭'], ['rect', '方框'], ['ellipse', '圓圈'], ['pin', '定位點']].map((t) => `<button class="btn sm" data-tool="${t[0]}">${t[1]}</button>`).join('')}
              <span class="vsep"></span>
              ${COLORS.map((c) => `<button class="swatch" data-color="${c}" style="background:${c}" aria-label="顏色 ${c}"></button>`).join('')}
              <span class="vsep"></span>
              <select id="widthSel">${WIDTHS.map((w) => `<option value="${w[0]}" ${w[0] === 0.004 ? 'selected' : ''}>${w[1]}</option>`).join('')}</select>
              <button class="btn sm icon" data-d="undo" title="復原 (Ctrl+Z)">↶</button>
              <button class="btn sm icon" data-d="redo" title="重做 (Ctrl+Shift+Z)">↷</button>
              <button class="btn sm" data-d="clear">清除</button>
            </span>
            <span class="dim" style="font-size:12px" id="drawHint"></span>` : ''}
            <span class="sp"></span>
            <select id="guideSel" title="安全框 / 比例遮罩 (G)" style="height:28px">${RT.GUIDES.map((g) => `<option value="${g.id}" ${g.id === S.guide ? 'selected' : ''}>${g.label}</option>`).join('')}</select>
            <span class="row" style="gap:4px">
              <button class="btn sm" data-z="fit" title="符合視窗 (0)">適合</button>
              <button class="btn sm" data-z="1" title="原始大小 (1)">100%</button>
              <button class="btn sm icon" data-z="-" title="縮小 (-)">−</button>
              <span class="mono dim" id="zoomLbl" style="font-size:12px;min-width:42px;text-align:center"></span>
              <button class="btn sm icon" data-z="+" title="放大 (+)">＋</button>
            </span>
          </div>
        </div>
        <aside class="rv-side">
          ${canComment ? `<div class="composer" id="composer">
            <div class="at"><span>於</span><span class="mono ellipsis" style="max-width:240px">${esc(frame.fileName)}</span><span class="sp"></span><span class="dim" id="cDrawInfo"></span></div>
            <div style="position:relative"><textarea id="cText" placeholder="輸入修改說明…  @提及成員  #標籤（Ctrl+Enter 送出）"></textarea></div>
            <div class="attach-list" id="cAttach"></div>
            <div class="opts">
              <button class="btn sm" id="cAttachBtn" title="附加參考圖片（也可直接貼上）">📎 圖片</button><input type="file" id="cAttachFile" accept="image/*" multiple hidden>
              ${isGuest ? '' : `<select id="cAssignee" title="負責人"><option value="">負責人</option>${data.people.map((p) => `<option value="${esc(p.username.toLowerCase())}">${esc(p.displayName)}</option>`).join('')}</select>
              <input type="date" id="cDue" title="截止日">`}
              ${isStaff ? '<label class="chk" title="內部註記：廠商與訪客看不到" style="font-size:12.5px"><input type="checkbox" id="cInternal"> 內部</label>' : ''}
              <span class="sp"></span>
              <button class="btn primary sm" id="cSend">送出註記</button>
            </div>
          </div>` : '<div class="composer dim" style="font-size:13px">此分享連結僅能檢視。</div>'}
          <div class="filters">
            <div class="row"><input type="search" id="fQ" class="grow" placeholder="搜尋內容、@成員、#標籤"></div>
            <div class="row wrap" style="gap:4px" id="fStatus">${RTCore.NOTE_STATUS.map((s) => `<button class="fchip on" data-st="${s}" style="color:${STATUS_VAR[s]}">${s} <span data-cnt="${s}"></span></button>`).join('')}</div>
            <div class="row"><select id="fAssignee" class="grow"><option value="">所有負責人</option><option value="__me">指派給我</option><option value="__none">未指派</option>${data.people.map((p) => `<option value="${esc(p.username.toLowerCase())}">${esc(p.displayName)}</option>`).join('')}</select></div>
          </div>
          <div class="notes" id="notes"></div>
          <div class="side-foot"><span id="noteCount"></span><span class="sp"></span><button class="btn sm ghost" id="refreshBtn" title="重新整理註記">⟳</button></div>
        </aside>
      </div>
    </div>`;

    /* ---------- 圖片與縮放 ---------- */
    const stage = $('#stage'), cv = $('#sfCanvas'), img = $('#sfImg');
    const annot = new RT.Annotator($('canvas.annot', cv));
    annot.color = localStorage.getItem('rt_color') || COLORS[0];
    if (project.watermark && !isStaff) {
      const txt = `${user.displayName}　${RT.todayStr()}`;
      const w = $('.wm', cv); w.classList.remove('hidden');
      w.innerHTML = '<div>' + Array(80).fill(`<span>${esc(txt)}</span>`).join('') + '</div>';
    }
    if (!data.canDownload) cv.addEventListener('contextmenu', (e) => e.preventDefault());
    let scale = 1;
    function layout() {
      if (!S.img) return;
      const nw = img.naturalWidth, nh = img.naturalHeight;
      const sw = stage.clientWidth - 24, sh = stage.clientHeight - 24;
      if (S.zoom === 'fit') scale = Math.min(sw / nw, sh / nh, 4);
      else scale = S.zoom;
      const w = Math.max(1, Math.round(nw * scale)), h = Math.max(1, Math.round(nh * scale));
      Object.assign(cv.style, { width: w + 'px', height: h + 'px' });
      stage.classList.toggle('scroll', w > sw + 24 || h > sh + 24);
      annot.resize(w, h);
      drawGuides(w, h);
      $('#zoomLbl').textContent = Math.round(scale * 100) + '%';
      updateOverlay();
    }
    // 安全框／遮罩：放大很多時畫布解析度設上限（瀏覽器畫布有尺寸限制）
    function drawGuides(w, h) {
      const g = $('canvas.guides', cv), dpr = window.devicePixelRatio || 1;
      const k = Math.min(dpr, 4096 / Math.max(w, h));
      g.width = Math.max(1, Math.round(w * k)); g.height = Math.max(1, Math.round(h * k));
      RT.drawGuides(g, S.guide);
    }
    function setGuide(id) {
      S.guide = id; $('#guideSel').value = id;
      localStorage.setItem('rt_guide_sf', id);
      if (S.img) drawGuides(cv.offsetWidth, cv.offsetHeight);
    }
    $('#guideSel').onchange = (e) => setGuide(e.target.value);
    function setZoom(z) {
      const cx = stage.scrollLeft + stage.clientWidth / 2, cy = stage.scrollTop + stage.clientHeight / 2;
      const old = scale;
      if (z === '+') S.zoom = Math.min(8, scale * 1.25);
      else if (z === '-') S.zoom = Math.max(0.05, scale / 1.25);
      else S.zoom = z === 'fit' ? 'fit' : Number(z);
      layout();
      if (S.zoom !== 'fit') { stage.scrollLeft = cx * scale / old - stage.clientWidth / 2; stage.scrollTop = cy * scale / old - stage.clientHeight / 2; }
    }
    $('.drawbar').addEventListener('click', (e) => { const z = e.target.closest('[data-z]'); if (z) setZoom(z.dataset.z); });
    stage.addEventListener('wheel', (e) => { if (!e.ctrlKey || !S.img) return; e.preventDefault(); setZoom(e.deltaY < 0 ? '+' : '-'); }, { passive: false });
    const ro = new ResizeObserver(() => { if (S.zoom === 'fit') layout(); });
    ro.observe(stage);

    (async () => {
      try {
        const s = await frameImageSrc(frame);
        if (s.cors) img.crossOrigin = 'anonymous';
        await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = () => reject(new Error('無法載入圖片。雲端連結請確認已設為「知道連結的人都能檢視」。')); img.src = s.src; });
        S.img = true;
        $('#loader').classList.add('hidden');
        $('#imgSize').textContent = img.naturalWidth + '×' + img.naturalHeight;
        layout();
      } catch (e) {
        $('#loader').innerHTML = `<div class="box"><p class="err">${esc(e.message)}</p></div>`;
      }
    })();

    /* ---------- 畫記 ---------- */
    function setDrawMode(on) {
      if (!canComment) return;
      if (on && !S.img) { RT.toast('圖片尚未載入'); return; }
      S.drawMode = on;
      annot.setEnabled(on);
      $('#btnDraw').classList.toggle('on', on);
      $('#drawTools').style.opacity = on ? 1 : 0.45;
      $('#drawHint').textContent = on ? '在圖上畫出需要修改的地方，按 Esc 結束' : '按 D 開始畫記';
      updateToolUI();
    }
    function updateToolUI() {
      if (!canComment) return;
      $$('[data-tool]').forEach((b) => b.classList.toggle('on', S.drawMode && b.dataset.tool === annot.tool));
      $$('.swatch').forEach((b) => b.classList.toggle('on', b.dataset.color === annot.color));
    }
    if (canComment) {
      $('#btnDraw').onclick = () => setDrawMode(!S.drawMode);
      $('.drawbar').addEventListener('click', (e) => {
        const t = e.target.closest('[data-tool]'), c = e.target.closest('[data-color]'), d = e.target.closest('[data-d]');
        if (t) { annot.setTool(t.dataset.tool); if (!S.drawMode) setDrawMode(true); updateToolUI(); }
        if (c) { annot.color = c.dataset.color; localStorage.setItem('rt_color', annot.color); if (!S.drawMode) setDrawMode(true); updateToolUI(); }
        if (d) { if (d.dataset.d === 'undo') annot.undo(); if (d.dataset.d === 'redo') annot.redo(); if (d.dataset.d === 'clear') annot.clear(); }
      });
      $('#widthSel').onchange = (e) => { annot.width = Number(e.target.value); };
      setDrawMode(false);
    }
    annot.on('change', () => {
      const parts = [];
      if (annot.shapes.length) parts.push(`畫記 ${annot.shapes.length} 筆`);
      if (annot.pin) parts.push('定位點 #' + (S.notes.length + 1));
      if ($('#cDrawInfo')) $('#cDrawInfo').textContent = parts.join('・');
    });
    const hasPin = (n) => n.pinX !== null && n.pinX !== undefined && n.pinX !== '';
    function updateOverlay() {
      const n = S.sel && S.notes.find((x) => x.id === S.sel);
      annot.view = n ? n.drawing || [] : [];
      annot.viewPin = n && hasPin(n) ? { x: n.pinX, y: n.pinY, label: numberOf(n), id: n.id } : null;
      annot.pins = filtered().filter(hasPin).map((x) => ({ x: x.pinX, y: x.pinY, label: numberOf(x), id: x.id }));
      annot.pinLabel = S.notes.length + 1;
      annot.render();
    }
    cv.addEventListener('click', (e) => {
      if (S.drawMode) return;
      const p = annot.hitPin(e.clientX, e.clientY);
      if (p) selectNote(p.id);
    });

    /* ---------- 新增註記 ---------- */
    function renderAttach(list, box, onRemove) {
      box.innerHTML = list.map((a, i) => `<div class="a" data-i="${i}"><img src="${a.dataUrl}"><button data-rm="${i}" aria-label="移除">✕</button></div>`).join('');
      box.onclick = (e) => {
        const rm = e.target.closest('[data-rm]');
        if (rm) { list.splice(Number(rm.dataset.rm), 1); onRemove(); return; }
        const a = e.target.closest('[data-i]');
        if (a) RT.lightbox(list[Number(a.dataset.i)].dataUrl);
      };
    }
    async function addImages(files, list, rerender) {
      for (const f of files) {
        if (!/^image\//.test(f.type)) continue;
        if (list.length >= 6) { RT.toast('最多 6 張圖片'); break; }
        try { list.push({ name: f.name || 'image.jpg', dataUrl: await RT.imageToDataUrl(f, 1600) }); } catch (e) { RT.fail(e); }
      }
      rerender();
    }
    if (canComment) {
      const ta = $('#cText');
      const rerenderC = () => renderAttach(S.attach, $('#cAttach'), rerenderC);
      $('#cAttachBtn').onclick = () => $('#cAttachFile').click();
      $('#cAttachFile').onchange = (e) => { addImages([...e.target.files], S.attach, rerenderC); e.target.value = ''; };
      ta.addEventListener('paste', (e) => {
        const files = [...(e.clipboardData || {}).items || []].filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean);
        if (files.length) { e.preventDefault(); addImages(files, S.attach, rerenderC); }
      });
      ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendNote(); } });
      attachMention(ta);
      $('#cSend').onclick = sendNote;
    }
    async function sendNote() {
      const btn = $('#cSend');
      if (btn.disabled) return;
      const text = $('#cText').value.trim();
      if (!text && !annot.hasDraft()) { RT.toast('請輸入註記內容或畫記'); $('#cText').focus(); return; }
      await RT.busy(btn, async () => {
        try {
          const thumb = S.img ? RT.captureFrame(img, annot.shapes, annot.pin, 480) : null;
          const res = await RT.call('saveNote', {
            note: {
              versionId: fid, inFrame: 0, outFrame: 0, text, drawing: annot.shapes.length ? annot.shapes : null,
              pinX: annot.pin ? annot.pin.x : null, pinY: annot.pin ? annot.pin.y : null,
              assignee: $('#cAssignee') ? $('#cAssignee').value : '', dueDate: $('#cDue') ? $('#cDue').value : '',
              internal: $('#cInternal') ? $('#cInternal').checked : false, thumbData: thumb, attachData: S.attach
            }
          });
          if (thumb && res.note.thumbId) RT.putFileCache(res.note.thumbId, thumb);
          S.notes.push(res.note);
          $('#cText').value = ''; S.attach = []; $('#cAttach').innerHTML = '';
          if ($('#cInternal')) $('#cInternal').checked = false;
          annot.clear(); setDrawMode(false);
          renderNotes();
          RT.toast('註記已送出', 'ok');
        } catch (e) { RT.fail(e); }
      });
    }

    function attachMention(ta) {
      const pop = RT.el('<div class="menu mention-pop hidden"></div>');
      ta.parentElement.appendChild(pop);
      let items = [], ix = 0;
      const close = () => { pop.classList.add('hidden'); items = []; };
      const pick = (p) => {
        const pos = ta.selectionStart, before = ta.value.slice(0, pos).replace(/@([\w.-]*)$/, '@' + p.username + ' ');
        ta.value = before + ta.value.slice(pos);
        ta.selectionStart = ta.selectionEnd = before.length;
        close(); ta.focus();
      };
      ta.addEventListener('input', () => {
        const m = ta.value.slice(0, ta.selectionStart).match(/@([\w.-]*)$/);
        if (!m) { close(); return; }
        const qq = m[1].toLowerCase();
        items = data.people.filter((p) => p.username.toLowerCase().includes(qq) || p.displayName.toLowerCase().includes(qq)).slice(0, 6);
        if (!items.length) { close(); return; }
        ix = 0;
        pop.innerHTML = items.map((p, i) => `<button type="button" data-i="${i}">${esc(p.displayName)} <span class="dim">@${esc(p.username)}</span></button>`).join('');
        pop.style.left = '0'; pop.style.top = (ta.offsetHeight + 2) + 'px';
        pop.classList.remove('hidden');
      });
      ta.addEventListener('keydown', (e) => {
        if (!items.length || pop.classList.contains('hidden')) return;
        if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pick(items[ix]); }
        else if (e.key === 'ArrowDown') { e.preventDefault(); ix = (ix + 1) % items.length; }
        else if (e.key === 'ArrowUp') { e.preventDefault(); ix = (ix + items.length - 1) % items.length; }
        else if (e.key === 'Escape') { e.stopPropagation(); close(); }
        $$('button', pop).forEach((b, i) => b.style.background = i === ix ? 'var(--bg4)' : '');
      });
      pop.addEventListener('mousedown', (e) => { e.preventDefault(); const b = e.target.closest('[data-i]'); if (b) pick(items[Number(b.dataset.i)]); });
      ta.addEventListener('blur', () => setTimeout(close, 150));
    }

    /* ---------- 註記列表 ---------- */
    function fmtText(s) {
      return escText(s)
        .replace(/@([A-Za-z0-9_.-]{2,32})/g, (m, u) => peopleMap[u.toLowerCase()] ? `<span class="mention">@${esc(peopleMap[u.toLowerCase()].displayName)}</span>` : m)
        .replace(/#([\w一-鿿぀-ヿ-]{1,30})/g, '<span class="tag">#$1</span>');
    }
    const byCreated = (a, b) => (a.createdAt < b.createdAt ? -1 : 1);
    function filtered() {
      const f = S.filters, me = user.username.toLowerCase();
      const qq = f.q.trim().toLowerCase();
      return S.notes.filter((n) => {
        if (!f.status.has(n.status)) return false;
        if (f.assignee === '__me' && String(n.assignee).toLowerCase() !== me && !(n.mentions || []).includes(me)) return false;
        if (f.assignee === '__none' && n.assignee) return false;
        if (f.assignee && f.assignee[0] !== '_' && String(n.assignee).toLowerCase() !== f.assignee) return false;
        if (qq) {
          const hay = [n.text, n.authorName, (n.tags || []).map((t) => '#' + t).join(' '), (n.mentions || []).map((t) => '@' + t).join(' '), (n.replies || []).map((r) => r.text).join(' '), '#' + numberOf(n)].join(' ').toLowerCase();
          if (!hay.includes(qq)) return false;
        }
        return true;
      }).sort(byCreated);
    }
    function numberOf(n) { return S.notes.slice().sort(byCreated).indexOf(n) + 1; }
    function statusControl(n) {
      if (isGuest) return RT.statusPill(n.status);
      const allowed = isStaff ? RTCore.NOTE_STATUS : RTCore.VENDOR_NOTE_STATUS;
      const opts = RTCore.NOTE_STATUS.filter((s) => allowed.includes(s) || s === n.status);
      return `<select class="pill st-${esc(n.status)}" data-status="${esc(n.id)}" style="height:22px;padding:0 4px;border:1px solid transparent">${opts.map((s) => `<option ${s === n.status ? 'selected' : ''} ${allowed.includes(s) ? '' : 'disabled'}>${s}</option>`).join('')}</select>`;
    }
    function noteHTML(n) {
      const sel = n.id === S.sel;
      const today = RT.todayStr();
      const done = RTCore.NOTE_DONE.includes(n.status);
      const assignee = n.assignee ? (peopleMap[String(n.assignee).toLowerCase()] || {}).displayName || n.assignee : '';
      const canEdit = canManage || n.author === user.username;
      let html = `<div class="note ${sel ? 'sel' : ''}" data-note="${esc(n.id)}">
        <div class="head"><span class="num">#${numberOf(n)}</span>${hasPin(n) ? '<span class="pin-badge" title="圖上有定位點">📍</span>' : ''}
          ${n.internal ? '<span class="internal-badge">內部</span>' : ''}
          <span class="sp"></span>${statusControl(n)}</div>
        <div class="body">
          ${n.thumbId ? `<div class="thumb"><img data-file="${esc(n.thumbId)}" alt=""></div>` : (n.drawing || hasPin(n) ? '<div class="thumb">✎ 畫記</div>' : '')}
          <div class="grow"><div class="txt">${fmtText(n.text) || '<span class="dim">（僅畫記）</span>'}</div></div>
        </div>
        <div class="meta"><span>${esc(n.authorName)}</span><span>${esc(RT.fmtTime(n.createdAt))}</span>
          ${assignee ? `<span>負責 ${esc(assignee)}</span>` : ''}
          ${n.dueDate ? `<span class="${!done && n.dueDate < today ? 'overdue' : ''}">截止 ${esc(n.dueDate)}</span>` : ''}
          ${n.attachIds.length ? `<span>📎 ${n.attachIds.length}</span>` : ''}
          ${n.replies.length ? `<span>💬 ${n.replies.filter((r) => r.text || (r.attachIds && r.attachIds.length)).length}</span>` : ''}</div>`;
      if (sel) {
        html += `<div class="detail">
          ${n.attachIds.length ? `<div class="attach-list" style="margin-bottom:8px">${n.attachIds.map((id) => `<div class="a" data-zoom="${esc(id)}"><img data-file="${esc(id)}"></div>`).join('')}</div>` : ''}
          ${n.replies.map((r) => `<div class="reply">
            <div class="who">${esc(r.authorName)}・${esc(RT.fmtTime(r.createdAt))}${r.internal ? ' <span class="internal-badge">內部</span>' : ''}
              ${(canManage || r.author === user.username) && (r.text || (r.attachIds && r.attachIds.length)) ? `<button class="btn sm ghost" data-delreply="${esc(r.id)}" style="height:18px;padding:0 4px;font-size:11px">刪除</button>` : ''}</div>
            ${r.statusChange ? `<div class="sc">狀態 ${esc(r.statusChange)}</div>` : ''}
            ${r.text ? `<div class="txt">${fmtText(r.text)}</div>` : ''}
            ${r.attachIds && r.attachIds.length ? `<div class="attach-list">${r.attachIds.map((id) => `<div class="a" data-zoom="${esc(id)}"><img data-file="${esc(id)}"></div>`).join('')}</div>` : ''}
          </div>`).join('')}
          ${canComment ? `<div class="reply-box">
            <textarea data-reply="${esc(n.id)}" placeholder="回覆，或回報修改進度…（Ctrl+Enter 送出）">${esc(S.replyDraft[n.id] || '')}</textarea>
            <div class="attach-list" data-rattach="${esc(n.id)}"></div>
            <div class="row wrap" style="margin-top:6px">
              <button class="btn sm" data-rimg="${esc(n.id)}">📎 圖片</button>
              ${isGuest ? '' : `<select data-rstatus="${esc(n.id)}" style="height:26px;font-size:12.5px"><option value="">狀態不變</option>${(isStaff ? RTCore.NOTE_STATUS : RTCore.VENDOR_NOTE_STATUS).filter((s) => s !== n.status).map((s) => `<option>${s}</option>`).join('')}</select>`}
              ${isStaff ? `<label class="chk" style="font-size:12px"><input type="checkbox" data-rinternal="${esc(n.id)}"> 內部</label>` : ''}
              <span class="sp"></span><button class="btn sm primary" data-rsend="${esc(n.id)}">回覆</button>
            </div></div>` : ''}
          <div class="row wrap" style="margin-top:8px">
            ${!isGuest ? `<button class="btn sm ghost" data-assign="${esc(n.id)}">指派／截止日</button>` : ''}
            ${canEdit ? `<button class="btn sm ghost" data-edit="${esc(n.id)}">編輯</button><button class="btn sm ghost danger" data-del="${esc(n.id)}">刪除</button>` : ''}
          </div>
        </div>`;
      }
      return html + '</div>';
    }
    function renderNotes() {
      const list = filtered();
      const box = $('#notes');
      const st = box.scrollTop;
      box.innerHTML = list.length ? list.map(noteHTML).join('')
        : `<div class="empty" style="margin:10px">${S.notes.length ? '沒有符合篩選條件的註記' : (canComment ? '還沒有註記。<br>在上方輸入說明，或按「畫記」在圖上標出位置（定位點會顯示註記編號）。' : '還沒有註記。')}</div>`;
      box.scrollTop = st;
      $('#noteCount').textContent = `共 ${S.notes.length} 則` + (list.length !== S.notes.length ? `・顯示 ${list.length}` : '');
      RTCore.NOTE_STATUS.forEach((s) => { const c = $(`[data-cnt="${s}"]`); if (c) c.textContent = S.notes.filter((n) => n.status === s).length; });
      const ids = $$('img[data-file]', box).map((i) => i.dataset.file);
      if (ids.length) RT.getFiles(ids).then((files) => { $$('img[data-file]', box).forEach((im) => { const d = files[im.dataset.file]; if (d && im.src !== d) im.src = d; }); });
      $$('[data-rattach]', box).forEach((el) => {
        const id = el.dataset.rattach;
        S.replyAttach[id] = S.replyAttach[id] || [];
        const rr = () => renderAttach(S.replyAttach[id], el, rr);
        rr();
      });
      $$('textarea[data-reply]', box).forEach((ta) => attachMention(ta));
      updateOverlay();
    }
    function selectNote(id) {
      S.sel = S.sel === id ? null : id;
      renderNotes();
      const el = S.sel && $(`[data-note="${CSS.escape(id)}"]`);
      if (el) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    function replaceNote(n) { const i = S.notes.findIndex((x) => x.id === n.id); if (i >= 0) S.notes[i] = n; else S.notes.push(n); }

    const notesBox = $('#notes');
    notesBox.addEventListener('change', async (e) => {
      const s = e.target.closest('[data-status]');
      if (!s) return;
      try { const res = await RT.call('saveNote', { note: { id: s.dataset.status, status: s.value } }); replaceNote(res.note); renderNotes(); RT.toast('狀態：' + res.note.status, 'ok'); }
      catch (er) { RT.fail(er); renderNotes(); }
    });
    notesBox.addEventListener('input', (e) => { const t = e.target.closest('[data-reply]'); if (t) S.replyDraft[t.dataset.reply] = t.value; });
    notesBox.addEventListener('keydown', (e) => { const t = e.target.closest('[data-reply]'); if (t && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendReply(t.dataset.reply); } });
    notesBox.addEventListener('paste', (e) => {
      const t = e.target.closest('[data-reply]');
      if (!t) return;
      const files = [...(e.clipboardData || {}).items || []].filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean);
      if (files.length) { e.preventDefault(); addImages(files, S.replyAttach[t.dataset.reply], renderNotes); }
    });
    notesBox.addEventListener('click', async (e) => {
      const t = e.target;
      const b = t.closest('button, [data-zoom], select, textarea, input, label');
      if (b) {
        if (b.dataset.zoom) { const f = await RT.getFiles([b.dataset.zoom]); if (f[b.dataset.zoom]) RT.lightbox(f[b.dataset.zoom]); return; }
        if (b.dataset.rsend) return sendReply(b.dataset.rsend);
        if (b.dataset.rimg) {
          const id = b.dataset.rimg, inp = RT.el('<input type="file" accept="image/*" multiple>');
          inp.onchange = () => addImages([...inp.files], S.replyAttach[id], renderNotes);
          inp.click(); return;
        }
        if (b.dataset.del) {
          if (await RT.confirm('刪除這則註記與所有回覆？無法復原。', '刪除', true)) {
            try { await RT.call('deleteNote', { id: b.dataset.del }); S.notes = S.notes.filter((n) => n.id !== b.dataset.del); S.sel = null; renderNotes(); } catch (er) { RT.fail(er); }
          }
          return;
        }
        if (b.dataset.delreply) {
          if (await RT.confirm('刪除這則回覆？', '刪除', true)) {
            try { await RT.call('deleteReply', { id: b.dataset.delreply }); S.notes.forEach((n) => { n.replies = n.replies.filter((r) => r.id !== b.dataset.delreply); }); renderNotes(); } catch (er) { RT.fail(er); }
          }
          return;
        }
        if (b.dataset.edit) return editNote(S.notes.find((n) => n.id === b.dataset.edit));
        if (b.dataset.assign) return assignNote(S.notes.find((n) => n.id === b.dataset.assign));
        return;
      }
      const card = t.closest('[data-note]');
      if (card && !t.closest('.detail')) selectNote(card.dataset.note);
    });
    async function sendReply(id) {
      const ta = $(`textarea[data-reply="${CSS.escape(id)}"]`);
      const st = $(`[data-rstatus="${CSS.escape(id)}"]`);
      const internal = $(`[data-rinternal="${CSS.escape(id)}"]`);
      const btn = $(`[data-rsend="${CSS.escape(id)}"]`);
      const text = ta.value.trim(), status = st ? st.value : '';
      const attach = S.replyAttach[id] || [];
      if (!text && !status && !attach.length) { RT.toast('請輸入回覆內容'); return; }
      await RT.busy(btn, async () => {
        try {
          const res = await RT.call('addReply', { noteId: id, text, status, internal: internal ? internal.checked : false, attachData: attach });
          replaceNote(res.note);
          S.replyDraft[id] = ''; S.replyAttach[id] = [];
          renderNotes();
          RT.toast('已回覆', 'ok');
        } catch (er) { RT.fail(er); }
      });
    }
    function editNote(n) {
      RT.modal({
        title: '編輯註記 #' + numberOf(n),
        body: `<label class="field"><span>內容</span><textarea name="text" rows="5">${esc(n.text)}</textarea></label>
          ${isStaff ? `<label class="chk"><input type="checkbox" name="internal" ${n.internal ? 'checked' : ''}> 內部註記（廠商與訪客看不到）</label>` : ''}
          ${n.drawing || hasPin(n) ? '<label class="chk" style="margin-top:8px"><input type="checkbox" name="clearDraw"> 移除畫記與定位點</label>' : ''}`,
        okText: '儲存', noEnter: true,
        onOk: async (m) => {
          const patch = { id: n.id, text: $('[name=text]', m).value };
          if ($('[name=internal]', m)) patch.internal = $('[name=internal]', m).checked;
          if ($('[name=clearDraw]', m) && $('[name=clearDraw]', m).checked) { patch.drawing = null; patch.pinX = null; patch.pinY = null; }
          const res = await RT.call('saveNote', { note: patch });
          replaceNote(res.note); renderNotes();
        }
      });
    }
    function assignNote(n) {
      RT.modal({
        title: '指派與截止日',
        body: `<label class="field"><span>負責人</span><select name="a"><option value="">未指派</option>${data.people.map((p) => `<option value="${esc(p.username.toLowerCase())}" ${String(n.assignee).toLowerCase() === p.username.toLowerCase() ? 'selected' : ''}>${esc(p.displayName)}</option>`).join('')}</select></label>
          <label class="field"><span>截止日</span><input type="date" name="d" value="${esc(n.dueDate || '')}"></label>`,
        okText: '儲存',
        onOk: async (m) => {
          const res = await RT.call('saveNote', { note: { id: n.id, assignee: $('[name=a]', m).value, dueDate: $('[name=d]', m).value } });
          replaceNote(res.note); renderNotes();
        }
      });
    }

    /* 篩選 */
    $('#fQ').oninput = (e) => { S.filters.q = e.target.value; renderNotes(); };
    $('#fAssignee').onchange = (e) => { S.filters.assignee = e.target.value; renderNotes(); };
    $('#fStatus').onclick = (e) => {
      const b = e.target.closest('[data-st]');
      if (!b) return;
      const st = b.dataset.st;
      if (e.altKey || e.shiftKey) S.filters.status = new Set([st]);
      else if (S.filters.status.has(st)) S.filters.status.delete(st); else S.filters.status.add(st);
      $$('[data-st]').forEach((x) => x.classList.toggle('on', S.filters.status.has(x.dataset.st)));
      renderNotes();
    };

    /* 自動更新 */
    async function refresh(manual) {
      try {
        const res = await RT.call('listNotes', { versionId: fid });
        const sig = JSON.stringify(res.notes);
        if (sig === S.lastSig && !manual) return;
        S.lastSig = sig;
        const active = document.activeElement;
        if (!manual && active && notesBox.contains(active) && active.tagName === 'TEXTAREA') return;
        S.notes = res.notes;
        renderNotes();
        if (manual) RT.toast('已更新');
      } catch (e) { if (manual || e.code === 'AUTH') RT.fail(e); }
    }
    $('#refreshBtn').onclick = () => refresh(true);
    S.lastSig = JSON.stringify(S.notes);
    if (!RT.isDemo && cfg.REFRESH_SECONDS > 0) S.timers.push(setInterval(() => { if (document.visibilityState === 'visible') refresh(false); }, cfg.REFRESH_SECONDS * 1000));

    /* ---------- 上方工具列 ---------- */
    const go = (f) => { if (f) location.hash = '#/f/' + f.id; };
    $('#prevF').onclick = () => go(sameDay[idx - 1]);
    $('#nextF').onclick = () => go(sameDay[idx + 1]);
    $('#dateSel').onchange = (e) => { const f = data.frames.filter((x) => x.frameDate === e.target.value).sort(sortFrames)[0]; go(f); };
    if ($('#verStatus')) $('#verStatus').onchange = async (e) => {
      try { await RT.call('saveVersion', { version: { id: fid, status: e.target.value } }); frame.status = e.target.value; RT.toast('狀態：' + e.target.value, 'ok'); }
      catch (er) { RT.fail(er); e.target.value = frame.status; }
    };
    if ($('#dlBtn')) $('#dlBtn').onclick = () => RT.downloadFrame(frame);
    function showHelp() {
      const rows = [['← / →', '上一張 / 下一張（同一天）'], ['↑ / ↓', '上一則 / 下一則註記'], ['D', '畫記模式'], ['Ctrl + Z / Ctrl + Shift + Z', '復原 / 重做畫記'],
        ['G', '切換安全框 / 遮罩'], ['0 / 1', '符合視窗 / 原始大小'], ['+ / −（或 Ctrl + 滾輪）', '放大 / 縮小'], ['C', '輸入註記'], ['Ctrl + Enter', '送出註記 / 回覆'], ['Esc', '結束畫記 / 取消選取']];
      RT.modal({ title: '快捷鍵', body: `<table class="table">${rows.map((r) => `<tr><td><span class="kbd">${esc(r[0])}</span></td><td>${esc(r[1])}</td></tr>`).join('')}</table>`, okText: null, cancelText: '關閉', noFocus: true });
    }
    $('#helpBtn').onclick = showHelp;

    function onKey(e) {
      if ($('.modal-back')) return;
      const tag = (e.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable) { if (e.key === 'Escape') e.target.blur(); return; }
      const k = e.key, ctrl = e.ctrlKey || e.metaKey;
      if (ctrl && (k === 'z' || k === 'Z')) { e.preventDefault(); if (e.shiftKey) annot.redo(); else annot.undo(); return; }
      if (ctrl && k === 'y') { e.preventDefault(); annot.redo(); return; }
      if (ctrl) return;
      const list = filtered();
      const i = list.findIndex((n) => n.id === S.sel);
      const handled = () => e.preventDefault();
      switch (k) {
        case 'ArrowLeft': handled(); go(sameDay[idx - 1]); break;
        case 'ArrowRight': handled(); go(sameDay[idx + 1]); break;
        case 'ArrowUp': handled(); if (list.length) { S.sel = null; selectNote(list[Math.max(0, i - 1)].id); } break;
        case 'ArrowDown': handled(); if (list.length) { S.sel = null; selectNote(list[i < 0 ? 0 : Math.min(list.length - 1, i + 1)].id); } break;
        case 'd': case 'D': handled(); setDrawMode(!S.drawMode); break;
        case 'g': case 'G': { handled(); const ids = RT.GUIDES.map((x) => x.id); setGuide(ids[(ids.indexOf(S.guide) + 1) % ids.length]); break; }
        case '0': handled(); setZoom('fit'); break;
        case '1': handled(); setZoom(1); break;
        case '+': case '=': handled(); setZoom('+'); break;
        case '-': case '_': handled(); setZoom('-'); break;
        case 'c': case 'C': if ($('#cText')) { handled(); $('#cText').focus(); } break;
        case '?': handled(); showHelp(); break;
        case 'Escape': if (S.drawMode) setDrawMode(false); else if (S.sel) { S.sel = null; renderNotes(); } break;
      }
    }
    document.addEventListener('keydown', onKey);

    RT.cleanup = () => {
      document.removeEventListener('keydown', onKey);
      ro.disconnect();
      S.timers.forEach(clearInterval);
    };

    renderNotes();
    if (S.sel) setTimeout(() => { const el = $(`[data-note="${CSS.escape(S.sel)}"]`); if (el) el.scrollIntoView({ block: 'nearest' }); }, 50);
  };
})();
