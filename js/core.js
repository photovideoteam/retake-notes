/* =====================================================================
 * Retake Notes — 共用核心邏輯 (core.js)
 * 同一份程式碼同時用在：
 *   1. 瀏覽器「試用模式」(資料存在 localStorage)
 *   2. Google Apps Script 後端 (複製到 Apps Script 的 Core.gs)
 * 儲存、雜湊、快取、檔案、寄信都由 env 提供，這裡只放商業邏輯。
 * ===================================================================== */
var RTCore = (function () {
  'use strict';

  /* ------------------------- 常數 ------------------------- */
  var NOTE_STATUS = ['待修改', '修改中', '已修改', '已確認', '不修改'];
  var NOTE_DONE = ['已確認', '不修改'];
  var VENDOR_NOTE_STATUS = ['待修改', '修改中', '已修改'];
  var VERSION_STATUS = ['審閱中', '需修改', '已核准'];
  var PROJECT_STATUS = ['進行中', '待審閱', '已完成', '暫停'];
  // 角色：admin 管理者（全部專案、最高權限）、lead 專案負責人（只管自己負責的專案）、
  //       acer Acer 同事（內部審閱者）、vendor 廠商；guest 為分享連結訪客
  var ROLES = ['admin', 'lead', 'acer', 'vendor'];
  var ROLE_LABEL = { admin: '管理者', lead: '專案負責人', acer: 'Acer同事', vendor: '廠商', guest: '訪客' };
  var MEMBER_ROLES = ['acer', 'vendor']; // 專案負責人可以建立、加入專案的角色

  var SCHEMA = {
    Users: ['id', 'username', 'displayName', 'role', 'pinHash', 'salt', 'email', 'company', 'active', 'notify', 'createdAt', 'mustChangePin', 'createdBy'],
    Projects: ['id', 'name', 'description', 'members', 'status', 'dueDate', 'watermark', 'createdAt', 'createdBy', 'updatedAt', 'noDownload'],
    // kind：空白＝影片版本、frame＝Styleframe（靜態圖）。Styleframe 用 frameDate 分頁，原檔／顯示用／縮圖存在 Files
    Versions: ['id', 'projectId', 'label', 'sourceType', 'fileName', 'fileSize', 'url', 'fps', 'dropFrame', 'startTC',
      'durationFrames', 'width', 'height', 'status', 'createdAt', 'createdBy', 'remark', 'kind', 'frameDate', 'fileId', 'previewId', 'thumbId', 'mime'],
    Notes: ['id', 'projectId', 'versionId', 'inFrame', 'outFrame', 'text', 'drawing', 'pinX', 'pinY', 'thumbId', 'attachIds',
      'status', 'assignee', 'dueDate', 'internal', 'tags', 'mentions', 'author', 'createdAt', 'updatedAt', 'carriedFrom'],
    Replies: ['id', 'noteId', 'projectId', 'author', 'text', 'attachIds', 'statusChange', 'internal', 'createdAt'],
    Shares: ['id', 'projectId', 'versionId', 'label', 'canComment', 'expires', 'passHash', 'salt', 'createdBy', 'createdAt', 'active'],
    Files: ['id', 'projectId', 'name', 'mime', 'ref', 'createdAt', 'createdBy'],
    // 異動紀錄：每天傍晚彙整成「每日摘要」Email（取代每個動作都寄信）
    Events: ['id', 'at', 'projectId', 'versionId', 'noteId', 'type', 'actor', 'internal', 'data'],
    // 系統設定值（上次寄出摘要的時間、更新通知是否已寄出…）
    Meta: ['id', 'value', 'updatedAt']
  };

  // 每日摘要：每天 18:30（台灣時間）結算，涵蓋上次結算之後的異動
  var DIGEST = { hour: 18, minute: 30, tzOffset: 8, keepDays: 30 };
  var SESSION_SECONDS = 6 * 3600;
  var MAX_FAIL = 5;
  var LOCK_SECONDS = 15 * 60;
  var MAX_CELL = 45000;

  var WRITE_ACTIONS = {
    login: 1, shareLogin: 1, logout: 1, changePin: 1, saveUser: 1, saveProject: 1, deleteProject: 1, saveVersion: 1, deleteVersion: 1,
    saveNote: 1, deleteNote: 1, addReply: 1, deleteReply: 1, uploadFile: 1, saveShare: 1, revokeShare: 1
  };

  /* ------------------------- Timecode ------------------------- */
  var TC = {
    COMMON_FPS: [23.976, 24, 25, 29.97, 30, 47.952, 48, 50, 59.94, 60, 119.88, 120],
    isDFCapable: function (fps) {
      fps = Number(fps);
      return Math.abs(fps - 29.97) < 0.01 || Math.abs(fps - 59.94) < 0.01;
    },
    nominal: function (fps) { return Math.round(Number(fps)) || 24; },
    exact: function (fps) {
      fps = Number(fps);
      var ntsc = [[23.976, 24000 / 1001], [29.97, 30000 / 1001], [47.952, 48000 / 1001], [59.94, 60000 / 1001], [119.88, 120000 / 1001]];
      for (var i = 0; i < ntsc.length; i++) if (Math.abs(fps - ntsc[i][0]) < 0.005) return ntsc[i][1];
      return fps;
    },
    snap: function (fps) {
      for (var i = 0; i < TC.COMMON_FPS.length; i++) {
        if (Math.abs(fps - TC.COMMON_FPS[i]) < 0.02) return TC.COMMON_FPS[i];
      }
      return Math.round(fps * 1000) / 1000;
    },
    pad: function (n) { return (n < 10 ? '0' : '') + n; },
    framesToTC: function (frames, fps, df) {
      frames = Math.max(0, Math.round(Number(frames) || 0));
      var nom = TC.nominal(fps);
      var useDF = df && TC.isDFCapable(fps);
      if (useDF) {
        var d = Math.round(Number(fps) * 0.066666);        // 2 或 4
        var per10 = Math.round(Number(fps) * 600);        // 17982 / 35964
        var perMin = nom * 60 - d;                        // 1798 / 3596
        var tenM = Math.floor(frames / per10), m = frames % per10;
        frames += d * 9 * tenM + (m > d ? d * Math.floor((m - d) / perMin) : 0);
      }
      var ff = frames % nom;
      var s = Math.floor(frames / nom) % 60;
      var mi = Math.floor(frames / (nom * 60)) % 60;
      var h = Math.floor(frames / (nom * 3600)) % 24;
      return TC.pad(h) + ':' + TC.pad(mi) + ':' + TC.pad(s) + (useDF ? ';' : ':') + TC.pad(ff);
    },
    tcToFrames: function (str, fps, df) {
      str = String(str || '').trim();
      var nom = TC.nominal(fps);
      if (/^\d+$/.test(str) && str.length <= 6) return parseInt(str, 10) * 1; // 純數字 = 格數
      var digits = str.replace(/[^\d]/g, '');
      if (!digits) return NaN;
      while (digits.length < 8) digits = '0' + digits;
      digits = digits.slice(-8);
      var h = +digits.slice(0, 2), m = +digits.slice(2, 4), s = +digits.slice(4, 6), f = +digits.slice(6, 8);
      if (m > 59 || s > 59 || f >= nom) return NaN;
      var total = ((h * 3600) + (m * 60) + s) * nom + f;
      if (df && TC.isDFCapable(fps)) {
        var d = Math.round(Number(fps) * 0.066666);
        var tm = h * 60 + m;
        total -= d * (tm - Math.floor(tm / 10));
      }
      return total;
    },
    parseTCLoose: function (str, fps, df) {
      // 接受 01:00:00:00 / 01000000 / 1:02:03 等
      return TC.tcToFrames(str, fps, df);
    }
  };

  /* ------------------------- 工具 ------------------------- */
  function err(msg, code) { var e = new Error(msg); e.code = code || ''; return e; }
  function str(v) { return v === undefined || v === null ? '' : String(v); }
  function bool(v) { return v === true || v === 'TRUE' || v === 'true' || v === '1' || v === 1; }
  function num(v, d) { var n = Number(v); return isFinite(n) && v !== '' && v !== null && v !== undefined ? n : (d === undefined ? 0 : d); }
  function csv(v) { return str(v).split(',').map(function (s) { return s.trim(); }).filter(Boolean); }
  function today() { return new Date().toISOString().slice(0, 10); }
  function parseTags(text) {
    var out = [], m, re = /#([\w一-鿿぀-ヿ-]{1,30})/g;
    while ((m = re.exec(text))) if (out.indexOf(m[1]) < 0) out.push(m[1]);
    return out;
  }
  function parseMentions(text) {
    var out = [], m, re = /@([A-Za-z0-9_.-]{2,32})/g;
    while ((m = re.exec(text))) { var u = m[1].toLowerCase(); if (out.indexOf(u) < 0) out.push(u); }
    return out;
  }

  /* ------------------------- 建立實例 ------------------------- */
  function create(env) {
    var db = env.db;

    function now() { return env.now ? env.now() : new Date().toISOString(); }
    function id(prefix) { return (prefix || '') + env.uuid().replace(/-/g, '').slice(0, 12); }
    function hashPin(pin, salt) { return env.hash(salt + ':' + pin); }

    function findBy(table, key, val) {
      var rows = db.all(table);
      for (var i = 0; i < rows.length; i++) if (rows[i][key] === val) return rows[i];
      return null;
    }
    function get(table, idv) { return findBy(table, 'id', str(idv)); }
    function insert(table, obj) {
      var row = {};
      SCHEMA[table].forEach(function (k) { row[k] = str(obj[k]); });
      db.insert(table, row);
      return row;
    }
    function update(table, idv, patch) {
      var p = {};
      Object.keys(patch).forEach(function (k) { if (SCHEMA[table].indexOf(k) >= 0 && k !== 'id') p[k] = str(patch[k]); });
      db.update(table, str(idv), p);
      return get(table, idv);
    }

    /* ---------- 使用者 / 權限 ---------- */
    function publicUser(u) {
      return {
        username: u.username, displayName: u.displayName || u.username, role: u.role, email: u.email,
        company: u.company, active: bool(u.active), notify: bool(u.notify), createdAt: u.createdAt,
        mustChangePin: bool(u.mustChangePin)
      };
    }
    function userName(username) {
      var u = get('Users', str(username).toLowerCase());
      return u ? (u.displayName || u.username) : str(username);
    }

    function auth(token) {
      if (!token) throw err('請先登入', 'AUTH');
      var raw = env.cache.get('s_' + token);
      if (!raw) throw err('登入已過期，請重新登入', 'AUTH');
      var s = JSON.parse(raw);
      if (s.t === 'guest') {
        var sh = get('Shares', s.share);
        if (!sh || !bool(sh.active) || (sh.expires && sh.expires < today())) throw err('分享連結已失效', 'AUTH');
        return { role: 'guest', username: 'guest:' + s.name, displayName: s.name + '（訪客）', share: sh, token: token };
      }
      var u = get('Users', s.u);
      if (!u || !bool(u.active)) throw err('帳號已停用', 'AUTH');
      return { role: u.role, username: u.username, displayName: u.displayName || u.username, user: u, token: token };
    }
    function requireUserManager(ctx) {
      if (ctx.role !== 'admin' && ctx.role !== 'lead') throw err('只有管理者或專案負責人可以執行此動作', 'PERM');
    }
    function roleOf(username) { return (get('Users', str(username).toLowerCase()) || {}).role || ''; }
    function isMember(ctx, p) {
      return csv(p.members).map(function (s) { return s.toLowerCase(); }).indexOf(ctx.username.toLowerCase()) >= 0;
    }

    function canSeeProject(ctx, p) {
      if (!p) return false;
      if (ctx.role === 'admin') return true;
      if (ctx.role === 'guest') return ctx.share.projectId === p.id;
      return isMember(ctx, p); // 專案負責人、Acer 同事、廠商：只看得到被加入的專案
    }
    // 管理專案（設定、成員、核准版本、刪除、分享連結、修改或刪除任何註記）：管理者，或此專案的專案負責人
    function canManage(ctx, p) {
      if (!p || !ctx) return false;
      if (ctx.role === 'admin') return true;
      return ctx.role === 'lead' && isMember(ctx, p);
    }
    function manageOrThrow(ctx, p) {
      if (!canManage(ctx, p)) throw err('只有管理者或此專案的負責人可以執行此動作', 'PERM');
    }
    function canSeeVersion(ctx, v) {
      if (!v) return false;
      var p = get('Projects', v.projectId);
      if (!canSeeProject(ctx, p)) return false;
      if (ctx.role === 'guest' && ctx.share.versionId && ctx.share.versionId !== v.id) return false;
      return true;
    }
    function isFrame(v) { return !!v && v.kind === 'frame'; }
    // 下載影片／Styleframe：內部人員（管理者、專案負責人、Acer 同事）可以；
    // 廠商要專案允許下載、而且沒有開浮水印（下載的檔案沒有浮水印）；分享連結訪客不行
    function canDownload(ctx, p) {
      if (!ctx || !p) return false;
      if (isStaff(ctx)) return true;
      if (ctx.role === 'vendor') return !bool(p.noDownload) && !bool(p.watermark);
      return false;
    }
    function projectOrThrow(ctx, pid) {
      var p = get('Projects', pid);
      if (!canSeeProject(ctx, p)) throw err('找不到專案或沒有權限', 'PERM');
      return p;
    }
    function versionOrThrow(ctx, vid) {
      var v = get('Versions', vid);
      if (!canSeeVersion(ctx, v)) throw err('找不到版本或沒有權限', 'PERM');
      return v;
    }
    function canComment(ctx) { return ctx.role !== 'guest' || bool(ctx.share.canComment); }
    // 內部人員（管理者、專案負責人、Acer 同事）：看得到、可建立內部註記，可設定所有註記狀態
    function isStaffRole(r) { return r === 'admin' || r === 'lead' || r === 'acer'; }
    function isStaff(ctx) { return isStaffRole(ctx.role); }
    function seesInternal(ctx) { return isStaff(ctx); }
    function isStaffUser(username) { return isStaffRole(roleOf(username)); }
    function leadNames(p) {
      return csv(p.members).map(function (s) { return get('Users', s.toLowerCase()); })
        .filter(function (u) { return u && u.role === 'lead'; })
        .map(function (u) { return u.displayName || u.username; });
    }

    function peopleForProject(p) {
      var members = csv(p.members).map(function (s) { return s.toLowerCase(); });
      return db.all('Users').filter(function (u) {
        return bool(u.active) && (u.role === 'admin' || members.indexOf(u.id) >= 0);
      }).map(function (u) {
        return { username: u.username, displayName: u.displayName || u.username, role: u.role, company: u.company };
      });
    }

    /* ---------- 輸出格式 ---------- */
    function projectOut(p) {
      return {
        id: p.id, name: p.name, description: p.description, members: csv(p.members), status: p.status || '進行中',
        dueDate: p.dueDate, watermark: bool(p.watermark), createdAt: p.createdAt, createdBy: p.createdBy, updatedAt: p.updatedAt,
        leads: leadNames(p), allowDownload: !bool(p.noDownload)
      };
    }
    function versionOut(v) {
      return {
        id: v.id, projectId: v.projectId, label: v.label, sourceType: v.sourceType || 'local', fileName: v.fileName,
        fileSize: num(v.fileSize), url: v.url, fps: num(v.fps, 24), dropFrame: bool(v.dropFrame), startTC: v.startTC || '00:00:00:00',
        durationFrames: num(v.durationFrames), width: num(v.width), height: num(v.height), status: v.status || '審閱中',
        createdAt: v.createdAt, createdBy: v.createdBy, remark: v.remark,
        kind: v.kind || 'video', frameDate: v.frameDate, fileId: v.fileId, previewId: v.previewId, thumbId: v.thumbId, mime: v.mime
      };
    }
    function noteOut(n) {
      var drawing = null;
      if (n.drawing) { try { drawing = JSON.parse(n.drawing); } catch (e) { drawing = null; } }
      return {
        id: n.id, projectId: n.projectId, versionId: n.versionId, inFrame: num(n.inFrame), outFrame: num(n.outFrame, num(n.inFrame)),
        text: n.text, drawing: drawing, pinX: n.pinX === '' ? null : num(n.pinX), pinY: n.pinY === '' ? null : num(n.pinY),
        thumbId: n.thumbId, attachIds: csv(n.attachIds), status: n.status || '待修改', assignee: n.assignee, dueDate: n.dueDate,
        internal: bool(n.internal), tags: csv(n.tags), mentions: csv(n.mentions), author: n.author,
        authorName: authorName(n.author), createdAt: n.createdAt, updatedAt: n.updatedAt, carriedFrom: n.carriedFrom
      };
    }
    function replyOut(r) {
      return {
        id: r.id, noteId: r.noteId, author: r.author, authorName: authorName(r.author), text: r.text,
        attachIds: csv(r.attachIds), statusChange: r.statusChange, internal: bool(r.internal), createdAt: r.createdAt
      };
    }
    function authorName(a) {
      a = str(a);
      if (a.indexOf('guest:') === 0) return a.slice(6) + '（訪客）';
      return userName(a);
    }

    /* ---------- 檔案 ---------- */
    function saveFileData(ctx, projectId, dataUrl, name, maxMB) {
      var m = /^data:([\w\/+.-]+);base64,(.+)$/.exec(str(dataUrl));
      if (!m) throw err('檔案格式錯誤');
      maxMB = maxMB || 6;
      if (m[2].length * 0.75 > maxMB * 1024 * 1024) throw err('檔案太大（上限約 ' + maxMB + 'MB）');
      if (!/^image\//.test(m[1])) throw err('只接受圖片檔');
      var ref = env.files.save(m[1], m[2], str(name) || 'file');
      var f = insert('Files', { id: id('f'), projectId: projectId, name: name, mime: m[1], ref: ref, createdAt: now(), createdBy: ctx.username });
      return f.id;
    }
    function saveAttachments(ctx, projectId, list) {
      var ids = [];
      (list || []).slice(0, 6).forEach(function (a) { ids.push(saveFileData(ctx, projectId, a.dataUrl, a.name)); });
      return ids;
    }

    /* ---------- 異動紀錄（每日摘要用） ----------
     * 動作發生時不寄信，只記一筆 Events；每天 18:30 由 runDigest() 依收件人彙整成一封信。 */
    function snip(s, len) { s = str(s).replace(/\s+/g, ' ').trim(); return s.length > len ? s.slice(0, len) + '…' : s; }
    function logEvent(ctx, type, p, v, n, data, internal) {
      try {
        data = data || {};
        data.by = ctx.displayName;
        if (v) data.vl = v.label;
        if (n && v) data.tc = noteLabel(n, v);
        if (n) data.nt = snip(n.text, 300);
        insert('Events', {
          id: id('e'), at: now(), projectId: p.id, versionId: v ? v.id : '', noteId: n ? n.id : '', type: type,
          actor: ctx.username, internal: internal ? 'TRUE' : '', data: JSON.stringify(data)
        });
      } catch (e) { /* 還沒有 Events 工作表（尚未重新執行 setup）時不影響主要動作 */ }
    }
    function noteLabel(n, v) {
      if (isFrame(v)) return v.frameDate || '';
      return TC.framesToTC(TC.tcToFrames(v.startTC || '0', v.fps, bool(v.dropFrame)) + num(n.inFrame), num(v.fps, 24), bool(v.dropFrame));
    }
    function siteBase() { return env.siteUrl ? env.siteUrl.replace(/#.*$/, '') : ''; }
    function link(v, noteId) { return siteBase() ? siteBase() + (isFrame(v) ? '#/f/' : '#/r/') + v.id + (noteId ? '?note=' + noteId : '') : ''; }

    /* ---------- 系統設定值 ---------- */
    function metaGet(key) { var r = get('Meta', key); return r ? r.value : ''; }
    function metaSet(key, value) {
      if (get('Meta', key)) update('Meta', key, { value: value, updatedAt: now() });
      else insert('Meta', { id: key, value: value, updatedAt: now() });
    }
    function metaJson(key) { try { return JSON.parse(metaGet(key) || 'null'); } catch (e) { return null; } }

    /* ---------- 每日摘要 ---------- */
    function pad2(n) { return (n < 10 ? '0' : '') + n; }
    // 台灣時間的日期字串與「當天 18:30」的 UTC 時間
    function localParts(d) {
      var t = new Date(d.getTime() + DIGEST.tzOffset * 3600000);
      return { y: t.getUTCFullYear(), m: t.getUTCMonth(), d: t.getUTCDate(), h: t.getUTCHours(), mi: t.getUTCMinutes() };
    }
    function localDateStr(d) { var p = localParts(d); return p.y + '-' + pad2(p.m + 1) + '-' + pad2(p.d); }
    function localLabel(iso) {
      if (!iso) return '';
      var p = localParts(new Date(iso));
      return (p.m + 1) + '/' + p.d + ' ' + pad2(p.h) + ':' + pad2(p.mi);
    }
    function cutoffFor(d) {
      var p = localParts(d);
      return new Date(Date.UTC(p.y, p.m, p.d, DIGEST.hour - DIGEST.tzOffset, DIGEST.minute));
    }
    function escH(s) {
      return str(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }
    function digestRecipients(onlyUser) {
      return db.all('Users').filter(function (u) {
        if (onlyUser) return u.id === str(onlyUser).toLowerCase();
        return bool(u.active) && bool(u.notify) && u.email;
      });
    }
    function eventsBetween(fromIso, toIso) {
      var rows;
      try { rows = db.all('Events'); } catch (e) { return []; }
      return rows.filter(function (e) { return e.at > fromIso && e.at <= toIso; })
        .sort(function (a, b) { return a.at < b.at ? -1 : a.at > b.at ? 1 : 0; });
    }

    // 為一位收件人彙整：專案 → 新版本 / 註記（同一則註記的多次變更合併成一列）
    function digestFor(u, events, fromIso, toIso) {
      var un = u.id;
      var ctxU = { role: u.role, username: u.username };
      var staff = isStaffRole(u.role);
      var projects = {}, order = [];
      var counts = { items: 0, assigned: 0, mentioned: 0 };
      events.forEach(function (e) {
        if (e.actor === un) return; // 自己做的事不通知自己
        if (bool(e.internal) && !staff) return;
        var p = get('Projects', e.projectId);
        if (!p || !canSeeProject(ctxU, p)) return;
        var d; try { d = JSON.parse(e.data || '{}'); } catch (x) { d = {}; }
        var P = projects[p.id];
        if (!P) { P = projects[p.id] = { p: p, versions: [], frames: {}, frameDates: [], notes: {}, noteOrder: [] }; order.push(p.id); }
        if (e.type === 'version') {
          var v0 = get('Versions', e.versionId);
          if (!v0) return;
          if (isFrame(v0)) { // Styleframe 依日期合併成一列
            var fd = v0.frameDate || '';
            if (!P.frames[fd]) { P.frames[fd] = { count: 0, by: {}, first: v0 }; P.frameDates.push(fd); }
            P.frames[fd].count++; P.frames[fd].by[d.by || e.actor] = 1;
            return;
          }
          P.versions.push({ v: v0, by: d.by, carried: d.carried });
          return;
        }
        var n = get('Notes', e.noteId);
        var v = n && get('Versions', n.versionId);
        if (!n || !v) return; // 註記已被刪除
        if (bool(n.internal) && !staff) return;
        var N = P.notes[n.id];
        if (!N) { N = P.notes[n.id] = { n: n, v: v, created: false, from: null, to: null, assignedTo: '', assignedYou: false, mentionedYou: false, replies: 0, lastReply: null, by: {} }; P.noteOrder.push(n.id); }
        N.by[d.by || e.actor] = 1;
        if (e.type === 'note') {
          N.created = true;
          if (d.assignee) { N.assignedTo = d.assignee; if (d.assignee === un) N.assignedYou = true; }
          if ((d.mentions || []).indexOf(un) >= 0) N.mentionedYou = true;
        } else if (e.type === 'status') {
          if (N.from === null) N.from = d.from;
          N.to = d.to;
        } else if (e.type === 'assign') {
          N.assignedTo = d.to;
          if (d.to === un) N.assignedYou = true;
        } else if (e.type === 'mention') {
          if ((d.users || []).indexOf(un) >= 0) N.mentionedYou = true;
        } else if (e.type === 'reply') {
          N.replies++;
          N.lastReply = { by: d.by, text: d.text };
          if (d.change) { var sc = String(d.change).split('→'); if (N.from === null) N.from = sc[0]; N.to = sc[1]; }
          if ((d.mentions || []).indexOf(un) >= 0) N.mentionedYou = true;
        }
      });
      var html = [], text = [];
      var site = siteBase();
      var groups = order.map(function (pid) { return projects[pid]; }).filter(function (P) { return P.versions.length || P.frameDates.length || P.noteOrder.length; });
      if (!groups.length) return null;
      groups.forEach(function (P) {
        var p = P.p;
        html.push('<h3 style="margin:22px 0 8px;font-size:16px;color:#111">' + escH(p.name) + '</h3>');
        text.push('■ ' + p.name);
        P.versions.forEach(function (x) {
          counts.items++;
          var l = link(x.v);
          html.push('<div style="margin:0 0 6px;font-size:13px">🎬 新版本 <a href="' + escH(l) + '" style="color:#0a7ea4;font-weight:600">' + escH(x.v.label) + '</a>（' + escH(x.by) + '）' + (x.carried ? '，沿用 ' + x.carried + ' 則未解決註記' : '') + '</div>');
          text.push('  新版本 ' + x.v.label + '（' + x.by + '） ' + l);
        });
        P.frameDates.sort().forEach(function (fd) {
          var F = P.frames[fd];
          counts.items++;
          var l = site ? site + '#/p/' + p.id + '?tab=sf&date=' + fd : '';
          var who = Object.keys(F.by).join('、');
          html.push('<div style="margin:0 0 6px;font-size:13px">🖼 新增 ' + F.count + ' 張 Styleframe（' + escH(fd) + '，' + escH(who) + '）' +
            (l ? '　<a href="' + escH(l) + '" style="color:#0a7ea4;font-weight:600">開啟</a>' : '') + '</div>');
          text.push('  新增 ' + F.count + ' 張 Styleframe（' + fd + '，' + who + '） ' + l);
        });
        var rows = P.noteOrder.map(function (nid) { return P.notes[nid]; });
        rows.forEach(function (N) { N.yours = N.assignedYou || N.mentionedYou || N.n.author === un || N.n.assignee === un; });
        rows.sort(function (a, b) { return (b.yours ? 1 : 0) - (a.yours ? 1 : 0); });
        if (rows.length) html.push('<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;font-size:13px">');
        rows.forEach(function (N) {
          counts.items++;
          if (N.assignedYou) counts.assigned++;
          if (N.mentionedYou) counts.mentioned++;
          var chips = [], tchips = [];
          function chip(t, color) { chips.push('<span style="display:inline-block;margin:0 4px 3px 0;padding:1px 7px;border-radius:9px;background:' + color + ';color:#fff;font-size:11.5px">' + escH(t) + '</span>'); tchips.push(t); }
          if (N.assignedYou) chip('指派給你', '#d9480f');
          if (N.mentionedYou) chip('提到你', '#ae3ec9');
          if (N.created) chip('新註記', '#1c7ed6');
          if (N.to) chip(N.from && N.from !== N.to ? '狀態 ' + N.from + ' → ' + N.to : '狀態：' + N.to, '#2b8a3e');
          if (N.assignedTo && !N.assignedYou) chip('負責人：' + userName(N.assignedTo), '#495057');
          if (N.replies) chip(N.replies + ' 則回覆', '#5f6b7a');
          var l = link(N.v, N.n.id);
          var who = Object.keys(N.by).join('、');
          html.push('<tr><td style="padding:8px 10px;border-top:1px solid #e5e7eb;vertical-align:top;white-space:nowrap;font-family:Consolas,monospace;font-size:12px;color:#555">' +
            (N.yours ? '★ ' : '') + escH(N.v.label) + '<br>' + escH(noteLabel(N.n, N.v)) + '</td>' +
            '<td style="padding:8px 10px;border-top:1px solid #e5e7eb;vertical-align:top">' + chips.join('') +
            '<div style="margin-top:2px;color:#111">' + escH(snip(N.n.text, 160)) + '</div>' +
            (N.lastReply && N.lastReply.text ? '<div style="margin-top:3px;color:#666">↳ ' + escH(N.lastReply.by) + '：' + escH(snip(N.lastReply.text, 120)) + '</div>' : '') +
            '<div style="margin-top:3px;color:#888;font-size:11.5px">' + escH(who) + (l ? '　<a href="' + escH(l) + '" style="color:#0a7ea4">開啟註記</a>' : '') + '</div></td></tr>');
          text.push('  ' + (N.yours ? '★ ' : '') + N.v.label + ' ' + noteLabel(N.n, N.v) + '［' + tchips.join('／') + '］' + snip(N.n.text, 80) + (l ? ' ' + l : ''));
        });
        if (rows.length) html.push('</table>');
        text.push('');
      });
      var range = localLabel(fromIso) + ' – ' + localLabel(toIso);
      var head = '<p style="margin:0 0 4px;font-size:13px;color:#555">期間：' + escH(range) + '（台灣時間）</p>' +
        '<p style="margin:0 0 6px;font-size:14px">' + groups.length + ' 個專案、' + counts.items + ' 項異動' +
        (counts.assigned ? '，<b style="color:#d9480f">' + counts.assigned + ' 則指派給你</b>' : '') +
        (counts.mentioned ? '，' + counts.mentioned + ' 則提到你' : '') + '。★ 表示和你有關。</p>';
      var foot = '<p style="margin:26px 0 0;font-size:11.5px;color:#888;border-top:1px solid #e5e7eb;padding-top:10px">這是 Retake Notes 每天 ' + DIGEST.hour + ':' + pad2(DIGEST.minute) +
        ' 寄出的異動摘要，一天最多一封，當天沒有異動就不寄。不想收到請聯絡管理者關閉「每日摘要 Email」。' + (site ? '<br><a href="' + escH(site) + '" style="color:#0a7ea4">' + escH(site) + '</a>' : '') + '</p>';
      var bodyHtml = '<div style="font-family:\'Microsoft JhengHei\',\'PingFang TC\',Arial,sans-serif;max-width:760px;color:#222">' +
        '<h2 style="margin:0 0 6px;font-size:19px">Retake Notes 每日摘要</h2>' + head + html.join('') + foot + '</div>';
      var lp = localParts(new Date(toIso));
      var subject = '[Retake] 每日摘要 ' + (lp.m + 1) + '/' + lp.d + '：' + groups.length + ' 個專案有異動' + (counts.assigned ? '，' + counts.assigned + ' 則指派給你' : '');
      var bodyText = 'Retake Notes 每日摘要\n期間：' + range + '（台灣時間）\n★ 表示和你有關\n\n' + text.join('\n') + '\n' + site;
      return { subject: subject, html: bodyHtml, text: bodyText, counts: counts, projects: groups.length };
    }

    // 排程呼叫：結算到今天 18:30（若提早執行則結算到現在），每位收件人最多一封
    function runDigest(opt) {
      opt = opt || {};
      var nowD = new Date(now());
      var cut = cutoffFor(nowD);
      if (cut > nowD) cut = nowD;
      var today = localDateStr(nowD);
      if (!opt.force && metaGet('digest.lastDate') === today) return { skipped: '今天已經寄過摘要' };
      var toIso = cut.toISOString();
      var fromIso = metaGet('digest.lastCutoff') || new Date(cut.getTime() - 24 * 3600000).toISOString();
      var events = eventsBetween(fromIso, toIso);
      metaSet('digest.lastCutoff', toIso);
      metaSet('digest.lastDate', today);
      var stat = { at: now(), from: fromIso, to: toIso, events: events.length, mails: 0, failed: 0, names: [] };
      if (events.length && env.mail) {
        digestRecipients().forEach(function (u) {
          var dg = digestFor(u, events, fromIso, toIso);
          if (!dg) return;
          try { env.mail(u.email, dg.subject, dg.text, dg.html); stat.mails++; stat.names.push(u.displayName || u.username); }
          catch (e) { stat.failed++; stat.error = String(e && e.message || e); }
        });
      }
      metaSet('digest.lastRun', JSON.stringify(stat));
      return stat;
    }
    // 清掉太舊的異動紀錄（排程在 runDigest 之後呼叫）
    function pruneEvents() {
      var limit = new Date(new Date(now()).getTime() - DIGEST.keepDays * 86400000).toISOString();
      var old;
      try { old = db.all('Events').filter(function (e) { return e.at < limit; }).map(function (e) { return e.id; }); } catch (e) { return 0; }
      if (!old.length) return 0;
      if (db.removeMany) db.removeMany('Events', old); else old.forEach(function (x) { db.remove('Events', x); });
      return old.length;
    }
    function pendingWindow() {
      var nowIso = now();
      var fromIso = metaGet('digest.lastCutoff') || new Date(new Date(nowIso).getTime() - 24 * 3600000).toISOString();
      return { from: fromIso, to: nowIso };
    }
    function nextDigestAt() {
      var nowD = new Date(now());
      var cut = cutoffFor(nowD);
      if (cut <= nowD || metaGet('digest.lastDate') === localDateStr(nowD)) cut = new Date(cut.getTime() + 86400000);
      return cut.toISOString();
    }
    function requireAdmin(ctx) { if (ctx.role !== 'admin') throw err('只有管理者可以執行此動作', 'PERM'); }

    /* =====================================================
     * Actions
     * ===================================================== */
    var A = {};

    A.ping = function () { return { message: 'Retake Notes API 運作中', time: now() }; };

    A.login = function (req) {
      var un = str(req.username).trim().toLowerCase();
      var pin = str(req.pin).trim();
      if (!un || !pin) throw err('請輸入帳號和 PIN');
      if (env.cache.get('lk_' + un)) throw err('錯誤次數過多，請 15 分鐘後再試');
      var u = get('Users', un);
      if (!u || !bool(u.active) || hashPin(pin, u.salt) !== u.pinHash) {
        var fails = num(env.cache.get('lf_' + un)) + 1;
        if (fails >= MAX_FAIL) {
          env.cache.put('lk_' + un, '1', LOCK_SECONDS);
          env.cache.remove('lf_' + un);
          throw err('錯誤次數過多，請 15 分鐘後再試');
        }
        env.cache.put('lf_' + un, String(fails), LOCK_SECONDS);
        throw err('帳號或 PIN 錯誤（還可以試 ' + (MAX_FAIL - fails) + ' 次）');
      }
      env.cache.remove('lf_' + un);
      var token = env.uuid() + env.uuid().slice(0, 8);
      env.cache.put('s_' + token, JSON.stringify({ t: 'user', u: u.id }), SESSION_SECONDS);
      return { token: token, user: publicUser(u) };
    };

    A.logout = function (req) { if (req.token) env.cache.remove('s_' + req.token); return {}; };

    A.me = function (req, ctx) {
      if (ctx.role === 'guest') {
        return { user: { username: ctx.username, displayName: ctx.displayName, role: 'guest' }, share: shareOut(ctx.share, true) };
      }
      return { user: publicUser(ctx.user) };
    };

    A.changePin = function (req, ctx) {
      if (ctx.role === 'guest') throw err('訪客無法變更 PIN');
      var u = ctx.user;
      if (hashPin(str(req.oldPin), u.salt) !== u.pinHash) throw err('目前的 PIN 不正確');
      validatePin(req.newPin);
      if (str(req.newPin) === str(req.oldPin)) throw err('新的 PIN 不能和目前的一樣');
      var salt = env.uuid().slice(0, 16);
      update('Users', u.id, { pinHash: hashPin(str(req.newPin), salt), salt: salt, mustChangePin: '' });
      return { user: publicUser(get('Users', u.id)) };
    };

    function validatePin(pin) {
      if (!/^\d{4,12}$/.test(str(pin))) throw err('PIN 需為 4–12 位數字');
    }

    /* ---------- 使用者管理 ---------- */
    // 管理者：所有帳號都可編輯。專案負責人：只能編輯自己建立的 Acer 同事／廠商帳號，
    // 其他 Acer 同事／廠商只回傳基本資料（給「專案成員」勾選用）。
    function canEditUser(ctx, u) {
      if (ctx.role === 'admin') return true;
      return ctx.role === 'lead' && MEMBER_ROLES.indexOf(u.role) >= 0 && str(u.createdBy).toLowerCase() === ctx.username.toLowerCase();
    }
    A.listUsers = function (req, ctx) {
      requireUserManager(ctx);
      var users = db.all('Users').filter(function (u) {
        return ctx.role === 'admin' || MEMBER_ROLES.indexOf(u.role) >= 0;
      }).map(function (u) {
        if (canEditUser(ctx, u)) { var o = publicUser(u); o.canEdit = true; return o; }
        if (!bool(u.active)) return null;
        return { username: u.username, displayName: u.displayName || u.username, role: u.role, company: u.company, active: true, canEdit: false };
      }).filter(Boolean);
      return { users: users };
    };

    function randomPin() {
      var hex = (env.uuid() + env.uuid()).replace(/[^0-9a-f]/gi, '');
      var n = parseInt(hex.slice(0, 12), 16) % 1000000;
      return ('000000' + n).slice(-6);
    }
    function mailPin(u, pin, isReset, ctx) {
      var site = env.siteUrl ? env.siteUrl.replace(/#.*$/, '') : '';
      var subject = isReset ? '[Retake Notes] 你的 PIN 已重設' : '[Retake Notes] 你的帳號已建立';
      var body = (u.displayName || u.username) + ' 你好：\n\n' +
        (isReset ? ctx.displayName + ' 已重設你的 Retake Notes 登入 PIN。' :
          ctx.displayName + ' 已為你建立 Retake Notes 帳號（角色：' + (ROLE_LABEL[u.role] || u.role) + '）。') + '\n\n' +
        (site ? '網址：' + site + '\n' : '') +
        '帳號：' + u.username + '\n' +
        (isReset ? '新的 PIN：' : '預設 PIN：') + pin + '\n\n' +
        '第一次登入時，系統會要求你改成自己的 PIN（4–12 位數字）。\n' +
        '請勿轉寄或分享這封信。\n\n' +
        '— Retake Notes（此信由系統自動寄出）';
      env.mail(u.email, subject, body);
    }

    A.saveUser = function (req, ctx) {
      requireUserManager(ctx);
      var d = req.user || {};
      var un = str(d.username).trim();
      if (!/^[A-Za-z0-9_.-]{2,32}$/.test(un)) throw err('帳號需為 2–32 個英數字（可含 _ . -）');
      var key = un.toLowerCase();
      var role = ROLES.indexOf(d.role) >= 0 ? d.role : 'vendor';
      var isLead = ctx.role === 'lead';
      if (isLead && MEMBER_ROLES.indexOf(role) < 0) throw err('專案負責人只能建立 Acer 同事或廠商帳號', 'PERM');
      var existing = get('Users', key);
      if (existing && d.isNew) throw err('帳號「' + un + '」已經有人使用，請換一個');
      if (existing && !canEditUser(ctx, existing)) throw err('你只能編輯自己建立的帳號', 'PERM');
      var email = str(d.email).trim();
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw err('Email 格式不正確');
      var patch = {
        username: existing ? existing.username : un, displayName: str(d.displayName).trim() || un, role: role,
        email: email, company: str(d.company).trim(), active: d.active === false ? '' : 'TRUE',
        notify: d.notify ? 'TRUE' : ''
      };
      var isSelf = existing && existing.id === ctx.user.id;
      if (isSelf && (role !== ctx.role || !patch.active)) throw err('不能停用自己或變更自己的角色');
      // 新帳號一定要設 PIN；舊帳號填了 PIN 或勾選「重設 PIN」才會變更
      var setPin = !existing || !!d.pin || !!d.resetPin;
      var pin = '', generated = false;
      if (setPin) {
        pin = str(d.pin).trim();
        if (!pin) { pin = randomPin(); generated = true; }
        validatePin(pin);
        patch.salt = env.uuid().slice(0, 16); patch.pinHash = hashPin(pin, patch.salt);
        // 別人幫你設的 PIN（新帳號或重設）→ 第一次登入必須先改成自己的 PIN
        if (!isSelf) patch.mustChangePin = 'TRUE';
      }
      var wantMail = setPin && !isSelf && !!d.sendPin;
      if (wantMail && !email) throw err('要用 Email 寄送 PIN，請先填寫對方的 Email');
      if (existing) update('Users', key, patch);
      else {
        patch.id = key; patch.createdAt = now(); patch.createdBy = ctx.username.toLowerCase();
        insert('Users', patch);
      }
      var u = get('Users', key);
      var out = { user: publicUser(u), mailed: false };
      if (wantMail) {
        if (!env.mail) out.mailError = '系統沒有開啟寄信功能';
        else {
          try { mailPin(u, pin, !!existing, ctx); out.mailed = true; }
          catch (e) { out.mailError = String(e && e.message || e); }
        }
      }
      // 沒寄出、而且是系統產生的 PIN → 回傳給建立者自行轉交（只有這一次看得到）
      if (generated && !out.mailed) out.pin = pin;
      out.user.canEdit = true;
      return out;
    };

    /* ---------- 專案 ---------- */
    function stats(ctx, projectId, versionId) {
      var s = { total: 0, done: 0, overdue: 0, byStatus: {} };
      NOTE_STATUS.forEach(function (k) { s.byStatus[k] = 0; });
      var t = today();
      db.all('Notes').forEach(function (n) {
        if (n.projectId !== projectId) return;
        if (versionId && n.versionId !== versionId) return;
        if (bool(n.internal) && !seesInternal(ctx)) return;
        var st = n.status || '待修改';
        s.total++; s.byStatus[st] = (s.byStatus[st] || 0) + 1;
        if (NOTE_DONE.indexOf(st) >= 0) s.done++;
        else if (n.dueDate && n.dueDate < t) s.overdue++;
      });
      return s;
    }

    A.listProjects = function (req, ctx) {
      var versions = db.all('Versions');
      var list = db.all('Projects').filter(function (p) { return canSeeProject(ctx, p); }).map(function (p) {
        var o = projectOut(p);
        var vs = versions.filter(function (v) { return v.projectId === p.id && !isFrame(v) && canSeeVersion(ctx, v); });
        vs.sort(function (a, b) { return a.createdAt < b.createdAt ? -1 : 1; });
        o.versionCount = vs.length;
        o.frameCount = versions.filter(function (v) { return v.projectId === p.id && isFrame(v); }).length;
        o.latest = vs.length ? versionOut(vs[vs.length - 1]) : null;
        o.stats = stats(ctx, p.id);
        return o;
      });
      list.sort(function (a, b) { return (b.updatedAt || b.createdAt) < (a.updatedAt || a.createdAt) ? -1 : 1; });
      return { projects: list };
    };

    A.myTasks = function (req, ctx) {
      if (ctx.role === 'guest') return { tasks: [] };
      var me = ctx.username.toLowerCase();
      var tasks = [];
      db.all('Notes').forEach(function (n) {
        if (NOTE_DONE.indexOf(n.status) >= 0) return;
        if (str(n.assignee).toLowerCase() !== me && csv(n.mentions).indexOf(me) < 0) return;
        if (bool(n.internal) && !seesInternal(ctx)) return;
        var v = get('Versions', n.versionId);
        if (!canSeeVersion(ctx, v)) return;
        var p = get('Projects', n.projectId);
        var o = noteOut(n);
        o.drawing = null;
        o.projectName = p.name; o.versionLabel = v.label; o.tc = noteLabel(n, v); o.kind = v.kind || 'video';
        tasks.push(o);
      });
      tasks.sort(function (a, b) { return (a.dueDate || '9999') < (b.dueDate || '9999') ? -1 : 1; });
      return { tasks: tasks.slice(0, 200) };
    };

    A.getProject = function (req, ctx) {
      var p = projectOrThrow(ctx, str(req.id));
      var all = db.all('Versions').filter(function (v) { return v.projectId === p.id && canSeeVersion(ctx, v); });
      all.sort(function (a, b) { return a.createdAt < b.createdAt ? -1 : 1; });
      var withStats = function (v) { var o = versionOut(v); o.stats = stats(ctx, p.id, v.id); return o; };
      var out = {
        project: projectOut(p),
        versions: all.filter(function (v) { return !isFrame(v); }).map(withStats), // 影片版本
        frames: all.filter(isFrame).map(withStats),                              // Styleframe
        people: peopleForProject(p),
        stats: stats(ctx, p.id),
        canManage: canManage(ctx, p),
        canDownload: canDownload(ctx, p)
      };
      if (out.canManage) {
        out.shares = db.all('Shares').filter(function (s) { return s.projectId === p.id; }).map(function (s) { return shareOut(s); });
      }
      return out;
    };

    A.getReview = function (req, ctx) {
      var v = versionOrThrow(ctx, str(req.versionId));
      var out = A.getProject({ id: v.projectId }, ctx);
      out.versionId = v.id;
      out.notes = A.listNotes({ versionId: v.id }, ctx).notes;
      return out;
    };

    /* Styleframe 審閱頁：這張圖、同專案所有 Styleframe（切換上一張／下一張）、註記 */
    A.getFrame = function (req, ctx) {
      var v = versionOrThrow(ctx, str(req.id));
      if (!isFrame(v)) throw err('這不是 Styleframe');
      var out = A.getProject({ id: v.projectId }, ctx);
      out.frameId = v.id;
      out.notes = A.listNotes({ versionId: v.id }, ctx).notes;
      delete out.shares;
      return out;
    };

    /* 下載 Styleframe 原始檔（存在系統雲端硬碟資料夾裡的） */
    A.getOriginal = function (req, ctx) {
      var v = versionOrThrow(ctx, str(req.id));
      var p = get('Projects', v.projectId);
      if (!canDownload(ctx, p)) throw err('你沒有下載這個專案檔案的權限', 'PERM');
      var f = v.fileId && get('Files', v.fileId);
      if (!f) throw err('系統沒有存放這個檔案的原始檔');
      return { dataUrl: 'data:' + f.mime + ';base64,' + env.files.get(f.ref), name: v.fileName || f.name };
    };

    A.saveProject = function (req, ctx) {
      requireUserManager(ctx);
      var d = req.project || {};
      var name = str(d.name).trim();
      if (!name) throw err('請輸入專案名稱');
      var existing = null;
      if (d.id) {
        existing = get('Projects', str(d.id));
        if (!existing || !canSeeProject(ctx, existing)) throw err('找不到專案');
        manageOrThrow(ctx, existing);
      }
      var members = (Array.isArray(d.members) ? d.members : csv(d.members)).map(function (s) { return str(s).trim().toLowerCase(); }).filter(Boolean);
      if (ctx.role === 'lead') {
        // 專案負責人只能加入 Acer 同事／廠商；管理者指派的其他負責人保留；自己一定在成員裡
        var keep = existing ? csv(existing.members).map(function (s) { return s.toLowerCase(); })
          .filter(function (un) { return MEMBER_ROLES.indexOf(roleOf(un)) < 0; }) : [];
        members = members.filter(function (un) { return MEMBER_ROLES.indexOf(roleOf(un)) >= 0; })
          .concat(keep).concat([ctx.username.toLowerCase()]);
      }
      members = members.filter(function (un, i) { return members.indexOf(un) === i; });
      var patch = {
        name: name, description: str(d.description), members: members.join(','),
        status: PROJECT_STATUS.indexOf(d.status) >= 0 ? d.status : '進行中', dueDate: str(d.dueDate),
        watermark: d.watermark ? 'TRUE' : '', noDownload: d.allowDownload === false ? 'TRUE' : '', updatedAt: now()
      };
      var p;
      if (existing) {
        p = update('Projects', existing.id, patch);
      } else {
        patch.id = id('p'); patch.createdAt = now(); patch.createdBy = ctx.username;
        p = insert('Projects', patch);
      }
      return { project: projectOut(p) };
    };

    /* 刪除整個專案（只有管理者）：版本、註記、回覆、附件、分享連結一起刪除。需輸入專案名稱確認 */
    A.deleteProject = function (req, ctx) {
      if (ctx.role !== 'admin') throw err('只有管理者可以刪除專案', 'PERM');
      var p = get('Projects', str(req.id));
      if (!p) throw err('找不到專案');
      if (str(req.confirmName).trim() !== str(p.name).trim()) throw err('輸入的專案名稱不符，沒有刪除');
      function ids(table) { return db.all(table).filter(function (r) { return r.projectId === p.id; }); }
      function removeAll(table, rows) {
        var list = rows.map(function (r) { return r.id; });
        if (!list.length) return 0;
        if (db.removeMany) db.removeMany(table, list); // 一次重寫整張表，比逐列刪快很多
        else list.forEach(function (x) { db.remove(table, x); });
        return list.length;
      }
      var files = ids('Files');
      files.forEach(function (f) {
        if (env.files && env.files.remove && f.ref) { try { env.files.remove(f.ref); } catch (e) { /* 檔案已不存在 */ } }
      });
      var out = {
        replies: removeAll('Replies', ids('Replies')),
        notes: removeAll('Notes', ids('Notes')),
        versions: removeAll('Versions', ids('Versions')),
        shares: removeAll('Shares', ids('Shares')),
        files: removeAll('Files', files)
      };
      db.remove('Projects', p.id);
      return { deleted: out };
    };

    function touchProject(pid) { if (get('Projects', pid)) update('Projects', pid, { updatedAt: now() }); }

    /* ---------- 版本 ---------- */
    A.saveVersion = function (req, ctx) {
      if (ctx.role === 'guest') throw err('訪客無法新增版本', 'PERM');
      var d = req.version || {};
      var patch = {};
      ['label', 'sourceType', 'fileName', 'fileSize', 'url', 'fps', 'startTC', 'durationFrames', 'width', 'height', 'remark'].forEach(function (k) {
        if (d[k] !== undefined) patch[k] = str(d[k]);
      });
      if (d.dropFrame !== undefined) patch.dropFrame = d.dropFrame ? 'TRUE' : '';
      if (patch.sourceType && ['local', 'url'].indexOf(patch.sourceType) < 0) patch.sourceType = 'local';
      if (d.status !== undefined) {
        if (VERSION_STATUS.indexOf(d.status) < 0) throw err('版本狀態不正確');
        patch.status = d.status;
      }
      if (patch.url && !/^https:\/\//i.test(patch.url) && !/^[\w.\/-]+$/.test(patch.url)) throw err('雲端連結需為 https:// 開頭');
      if (d.frameDate !== undefined) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(str(d.frameDate))) throw err('日期格式應為 YYYY-MM-DD');
        patch.frameDate = str(d.frameDate);
      }
      var APPROVE_ERR = '只有管理者或此專案的負責人可以核准版本';
      var v;
      if (d.id) {
        v = versionOrThrow(ctx, d.id);
        if (patch.status === '已核准' && v.status !== '已核准' && !canManage(ctx, get('Projects', v.projectId))) throw err(APPROVE_ERR, 'PERM');
        v = update('Versions', v.id, patch);
      } else {
        var p = projectOrThrow(ctx, str(d.projectId));
        if (patch.status === '已核准' && !canManage(ctx, p)) throw err(APPROVE_ERR, 'PERM');
        var frame = d.kind === 'frame';
        patch.id = id('v'); patch.projectId = p.id; patch.createdAt = now(); patch.createdBy = ctx.username;
        patch.status = patch.status || '審閱中';
        if (frame) {
          // Styleframe：原檔（下載用）、顯示用（縮小）、縮圖；雲端連結的圖只存縮圖
          patch.kind = 'frame';
          patch.frameDate = patch.frameDate || today();
          patch.fileName = str(d.fileName).trim() || 'styleframe';
          patch.label = patch.label || patch.fileName;
          patch.sourceType = patch.url ? 'url' : 'local';
          if (!patch.url && !d.originalData) throw err('請選擇圖片檔或貼上雲端連結');
          if (d.originalData) {
            patch.fileId = saveFileData(ctx, p.id, d.originalData, patch.fileName, 25);
            patch.mime = (/^data:([\w\/+.-]+);/.exec(str(d.originalData)) || [])[1] || '';
            patch.previewId = d.previewData ? saveFileData(ctx, p.id, d.previewData, 'preview_' + patch.fileName + '.jpg', 8) : patch.fileId;
          }
          if (d.thumbData) patch.thumbId = saveFileData(ctx, p.id, d.thumbData, 'thumb_' + patch.fileName + '.jpg', 2);
          v = insert('Versions', patch);
          touchProject(p.id);
          logEvent(ctx, 'version', p, v, null, { frame: true });
          return { version: versionOut(v) };
        }
        var count = db.all('Versions').filter(function (x) { return x.projectId === p.id && !isFrame(x); }).length;
        patch.label = patch.label || ('v' + (count + 1));
        patch.fps = patch.fps || '24';
        patch.startTC = patch.startTC || '00:00:00:00';
        v = insert('Versions', patch);
        var carried = 0;
        var carryFrom = req.carryFrom || d.carryFrom;
        if (carryFrom) {
          var src = versionOrThrow(ctx, str(carryFrom));
          db.all('Notes').filter(function (n) { return n.versionId === src.id && NOTE_DONE.indexOf(n.status) < 0; }).forEach(function (n) {
            if (bool(n.internal) && !seesInternal(ctx)) return;
            var copy = {};
            SCHEMA.Notes.forEach(function (k) { copy[k] = n[k]; });
            copy.id = id('n'); copy.versionId = v.id; copy.createdAt = now(); copy.updatedAt = now();
            copy.carriedFrom = src.label + ':' + n.id;
            insert('Notes', copy);
            carried++;
          });
        }
        touchProject(p.id);
        logEvent(ctx, 'version', p, v, null, { carried: carried });
        var o = versionOut(v); o.carried = carried;
        return { version: o };
      }
      touchProject(v.projectId);
      return { version: versionOut(v) };
    };

    A.deleteVersion = function (req, ctx) {
      var v = versionOrThrow(ctx, str(req.id));
      manageOrThrow(ctx, get('Projects', v.projectId));
      db.all('Notes').filter(function (n) { return n.versionId === v.id; }).forEach(function (n) { removeNote(n); });
      // Styleframe 的原檔、顯示用圖、縮圖一起移到垃圾桶
      [v.fileId, v.previewId, v.thumbId].filter(function (x, i, a) { return x && a.indexOf(x) === i; }).forEach(function (fid) {
        var f = get('Files', fid);
        if (!f) return;
        if (env.files && env.files.remove && f.ref) { try { env.files.remove(f.ref); } catch (e) { /* 已不存在 */ } }
        db.remove('Files', f.id);
      });
      db.remove('Versions', v.id);
      return {};
    };

    /* ---------- 註記 ---------- */
    A.listNotes = function (req, ctx) {
      var vids = {};
      if (req.versionId) { var v = versionOrThrow(ctx, str(req.versionId)); vids[v.id] = v; }
      else {
        var p = projectOrThrow(ctx, str(req.projectId));
        db.all('Versions').forEach(function (x) { if (x.projectId === p.id && canSeeVersion(ctx, x)) vids[x.id] = x; });
      }
      var notes = db.all('Notes').filter(function (n) { return vids[n.versionId] && (!bool(n.internal) || seesInternal(ctx)); });
      var noteIds = {};
      notes.forEach(function (n) { noteIds[n.id] = 1; });
      var replies = db.all('Replies').filter(function (r) { return noteIds[r.noteId] && (!bool(r.internal) || seesInternal(ctx)); });
      replies.sort(function (a, b) { return a.createdAt < b.createdAt ? -1 : 1; });
      var byNote = {};
      replies.forEach(function (r) { (byNote[r.noteId] = byNote[r.noteId] || []).push(replyOut(r)); });
      var out = notes.map(function (n) { var o = noteOut(n); o.replies = byNote[n.id] || []; return o; });
      out.sort(function (a, b) { return a.inFrame - b.inFrame || (a.createdAt < b.createdAt ? -1 : 1); });
      return { notes: out };
    };

    function cleanDrawing(drawing) {
      if (!drawing) return '';
      var s = typeof drawing === 'string' ? drawing : JSON.stringify(drawing);
      if (s.length > MAX_CELL) throw err('畫記太複雜，請簡化後再送出');
      return s === '[]' ? '' : s;
    }

    A.saveNote = function (req, ctx) {
      var d = req.note || {};
      var n, v, p, statusBefore = null;
      if (d.id) {
        n = get('Notes', str(d.id));
        if (!n) throw err('找不到註記');
        v = versionOrThrow(ctx, n.versionId);
        if (bool(n.internal) && !seesInternal(ctx)) throw err('找不到註記');
        p = get('Projects', v.projectId);
        var prevAssignee = str(n.assignee), prevMentions = csv(n.mentions);
        var isAuthor = n.author === ctx.username;
        var patch = { updatedAt: now() };
        var contentKeys = ['inFrame', 'outFrame', 'text', 'pinX', 'pinY'];
        var touchesContent = contentKeys.some(function (k) { return d[k] !== undefined; }) || d.drawing !== undefined;
        if (touchesContent) {
          if (!(isAuthor || canManage(ctx, p))) throw err('只有作者、管理者或專案負責人可以修改內容', 'PERM');
          contentKeys.forEach(function (k) { if (d[k] !== undefined) patch[k] = d[k] === null ? '' : d[k]; });
          if (d.drawing !== undefined) patch.drawing = cleanDrawing(d.drawing);
          if (d.text !== undefined) {
            patch.tags = parseTags(d.text).join(',');
            patch.mentions = validMentions(parseMentions(d.text), p).join(',');
          }
        }
        if (d.assignee !== undefined || d.dueDate !== undefined) {
          if (ctx.role === 'guest') throw err('訪客無法指派', 'PERM');
          if (d.assignee !== undefined) patch.assignee = str(d.assignee).toLowerCase();
          if (d.dueDate !== undefined) patch.dueDate = str(d.dueDate);
        }
        if (d.internal !== undefined) {
          if (!isStaff(ctx)) throw err('只有內部人員（管理者、專案負責人、Acer 同事）可以設定內部註記', 'PERM');
          patch.internal = d.internal ? 'TRUE' : '';
        }
        if (d.status !== undefined && d.status !== n.status) {
          checkStatus(ctx, d.status);
          statusBefore = n.status || '待修改';
          patch.status = d.status;
        }
        n = update('Notes', n.id, patch);
        if (statusBefore !== null) {
          insert('Replies', {
            id: id('r'), noteId: n.id, projectId: n.projectId, author: ctx.username, text: str(d.statusComment),
            statusChange: statusBefore + '→' + n.status, internal: '', createdAt: now()
          });
          logEvent(ctx, 'status', p, v, n, { from: statusBefore, to: n.status }, bool(n.internal));
        }
        if (patch.assignee && patch.assignee !== prevAssignee) {
          logEvent(ctx, 'assign', p, v, n, { to: patch.assignee }, bool(n.internal));
        }
        if (patch.mentions !== undefined) {
          var added = csv(patch.mentions).filter(function (x) { return prevMentions.indexOf(x) < 0; });
          if (added.length) logEvent(ctx, 'mention', p, v, n, { users: added }, bool(n.internal));
        }
      } else {
        v = versionOrThrow(ctx, str(d.versionId));
        p = get('Projects', v.projectId);
        if (!canComment(ctx)) throw err('此分享連結不能留言', 'PERM');
        var text = str(d.text).trim();
        if (!text && !d.drawing) throw err('請輸入註記內容或畫記');
        if (d.status && d.status !== '待修改') checkStatus(ctx, d.status);
        var internal = d.internal && isStaff(ctx);
        var inF = Math.max(0, Math.round(num(d.inFrame)));
        var outF = Math.max(inF, Math.round(num(d.outFrame, inF)));
        var row = {
          id: id('n'), projectId: v.projectId, versionId: v.id, inFrame: inF, outFrame: outF, text: text,
          drawing: cleanDrawing(d.drawing), pinX: d.pinX === null || d.pinX === undefined ? '' : d.pinX,
          pinY: d.pinY === null || d.pinY === undefined ? '' : d.pinY, status: d.status || '待修改',
          assignee: ctx.role === 'guest' ? '' : str(d.assignee).toLowerCase(), dueDate: ctx.role === 'guest' ? '' : str(d.dueDate),
          internal: internal ? 'TRUE' : '', tags: parseTags(text).join(','),
          mentions: validMentions(parseMentions(text), p).join(','), author: ctx.username, createdAt: now(), updatedAt: now()
        };
        if (d.thumbData) row.thumbId = saveFileData(ctx, v.projectId, d.thumbData, 'thumb.jpg');
        row.attachIds = saveAttachments(ctx, v.projectId, d.attachData).join(',');
        n = insert('Notes', row);
        touchProject(p.id);
        logEvent(ctx, 'note', p, v, n, { assignee: n.assignee, mentions: csv(n.mentions) }, internal);
      }
      var o = noteOut(n);
      o.replies = db.all('Replies').filter(function (r) { return r.noteId === n.id && (!bool(r.internal) || seesInternal(ctx)); })
        .sort(function (a, b) { return a.createdAt < b.createdAt ? -1 : 1; }).map(replyOut);
      return { note: o };
    };

    function checkStatus(ctx, st) {
      if (NOTE_STATUS.indexOf(st) < 0) throw err('狀態不正確');
      if (ctx.role === 'guest') throw err('訪客無法變更狀態', 'PERM');
      if (!isStaff(ctx) && VENDOR_NOTE_STATUS.indexOf(st) < 0) throw err('「' + st + '」只有內部人員（管理者、專案負責人、Acer 同事）可以設定', 'PERM');
    }
    function validMentions(list, p) {
      var people = peopleForProject(p).map(function (x) { return x.username.toLowerCase(); });
      return list.filter(function (u) { return people.indexOf(u) >= 0; });
    }

    function removeNote(n) {
      db.all('Replies').filter(function (r) { return r.noteId === n.id; }).forEach(function (r) { db.remove('Replies', r.id); });
      db.remove('Notes', n.id);
    }

    A.deleteNote = function (req, ctx) {
      var n = get('Notes', str(req.id));
      if (!n) throw err('找不到註記');
      versionOrThrow(ctx, n.versionId);
      if (!(canManage(ctx, get('Projects', n.projectId)) || n.author === ctx.username)) throw err('只有作者、管理者或專案負責人可以刪除', 'PERM');
      removeNote(n);
      return {};
    };

    A.addReply = function (req, ctx) {
      var n = get('Notes', str(req.noteId));
      if (!n) throw err('找不到註記');
      var v = versionOrThrow(ctx, n.versionId);
      if (bool(n.internal) && !seesInternal(ctx)) throw err('找不到註記');
      if (!canComment(ctx)) throw err('此分享連結不能留言', 'PERM');
      var p = get('Projects', v.projectId);
      var text = str(req.text).trim();
      var change = '';
      if (req.status && req.status !== n.status) {
        checkStatus(ctx, req.status);
        change = (n.status || '待修改') + '→' + req.status;
        update('Notes', n.id, { status: req.status, updatedAt: now() });
      }
      var attach = saveAttachments(ctx, n.projectId, req.attachData);
      if (!text && !change && !attach.length) throw err('請輸入回覆內容');
      var internal = req.internal && isStaff(ctx);
      var r = insert('Replies', {
        id: id('r'), noteId: n.id, projectId: n.projectId, author: ctx.username, text: text, attachIds: attach.join(','),
        statusChange: change, internal: internal ? 'TRUE' : '', createdAt: now()
      });
      update('Notes', n.id, { updatedAt: now() });
      touchProject(p.id);
      logEvent(ctx, 'reply', p, v, n, { text: snip(text, 300), change: change, mentions: validMentions(parseMentions(text), p) },
        internal || bool(n.internal));
      var o = noteOut(get('Notes', n.id));
      o.replies = db.all('Replies').filter(function (x) { return x.noteId === n.id && (!bool(x.internal) || seesInternal(ctx)); })
        .sort(function (a, b) { return a.createdAt < b.createdAt ? -1 : 1; }).map(replyOut);
      return { reply: replyOut(r), note: o };
    };

    A.deleteReply = function (req, ctx) {
      var r = get('Replies', str(req.id));
      if (!r) throw err('找不到回覆');
      var n = get('Notes', r.noteId);
      if (n) versionOrThrow(ctx, n.versionId);
      else if (ctx.role !== 'admin') throw err('找不到回覆');
      if (!(canManage(ctx, get('Projects', r.projectId)) || r.author === ctx.username)) throw err('只有作者、管理者或專案負責人可以刪除', 'PERM');
      db.remove('Replies', r.id);
      return {};
    };

    /* ---------- 檔案 ---------- */
    A.uploadFile = function (req, ctx) {
      var p = projectOrThrow(ctx, str(req.projectId));
      if (!canComment(ctx)) throw err('沒有上傳權限', 'PERM');
      return { id: saveFileData(ctx, p.id, req.dataUrl, req.name) };
    };

    A.getFiles = function (req, ctx) {
      var out = {};
      (req.ids || []).slice(0, 40).forEach(function (fid) {
        var f = get('Files', str(fid));
        if (!f) return;
        var p = get('Projects', f.projectId);
        if (!canSeeProject(ctx, p)) return;
        try { out[f.id] = 'data:' + f.mime + ';base64,' + env.files.get(f.ref); } catch (e) { /* 檔案遺失 */ }
      });
      return { files: out };
    };

    /* ---------- 分享連結 ---------- */
    function shareOut(s, forGuest) {
      var o = {
        id: s.id, projectId: s.projectId, versionId: s.versionId, label: s.label, canComment: bool(s.canComment),
        expires: s.expires, hasPass: !!s.passHash, active: bool(s.active)
      };
      if (!forGuest) { o.createdBy = s.createdBy; o.createdAt = s.createdAt; }
      return o;
    }

    A.saveShare = function (req, ctx) {
      var d = req.share || {};
      var p = projectOrThrow(ctx, str(d.projectId));
      manageOrThrow(ctx, p);
      if (d.versionId) { var v = versionOrThrow(ctx, str(d.versionId)); if (v.projectId !== p.id) throw err('版本不屬於此專案'); }
      var row = {
        id: (env.uuid() + env.uuid()).replace(/-/g, '').slice(0, 24), projectId: p.id, versionId: str(d.versionId),
        label: str(d.label) || p.name, canComment: d.canComment ? 'TRUE' : '', expires: str(d.expires),
        createdBy: ctx.username, createdAt: now(), active: 'TRUE'
      };
      if (d.pass) { row.salt = env.uuid().slice(0, 16); row.passHash = hashPin(str(d.pass), row.salt); }
      insert('Shares', row);
      return { share: shareOut(get('Shares', row.id)) };
    };

    A.revokeShare = function (req, ctx) {
      var s = get('Shares', str(req.id));
      if (!s) throw err('找不到分享連結');
      var sp = get('Projects', s.projectId);
      if (!canSeeProject(ctx, sp)) throw err('找不到分享連結');
      manageOrThrow(ctx, sp);
      update('Shares', s.id, { active: '' });
      return {};
    };

    A.shareInfo = function (req) {
      var s = get('Shares', str(req.id));
      if (!s || !bool(s.active) || (s.expires && s.expires < today())) throw err('分享連結無效或已過期');
      var p = get('Projects', s.projectId);
      return { share: shareOut(s, true), projectName: p ? p.name : '' };
    };

    A.shareLogin = function (req) {
      var s = get('Shares', str(req.id));
      if (!s || !bool(s.active) || (s.expires && s.expires < today())) throw err('分享連結無效或已過期');
      var name = str(req.name).trim().slice(0, 30);
      if (!name) throw err('請輸入你的名字');
      var key = 'sh_' + s.id + '_' + (env.clientKey || '');
      if (s.passHash) {
        if (env.cache.get('lk_' + key)) throw err('錯誤次數過多，請 15 分鐘後再試');
        if (hashPin(str(req.pass), s.salt) !== s.passHash) {
          var fails = num(env.cache.get('lf_' + key)) + 1;
          env.cache.put('lf_' + key, String(fails), LOCK_SECONDS);
          if (fails >= MAX_FAIL * 2) env.cache.put('lk_' + key, '1', LOCK_SECONDS);
          throw err('密碼錯誤');
        }
      }
      var token = env.uuid() + env.uuid().slice(0, 8);
      env.cache.put('s_' + token, JSON.stringify({ t: 'guest', share: s.id, name: name }), SESSION_SECONDS);
      return { token: token, user: { username: 'guest:' + name, displayName: name + '（訪客）', role: 'guest' }, share: shareOut(s, true) };
    };

    /* ---------- 每日摘要（管理者查看狀態、預覽、寄測試信） ---------- */
    A.digestStatus = function (req, ctx) {
      requireAdmin(ctx);
      var w = pendingWindow();
      var recips = digestRecipients();
      var out = {
        schedule: pad2(DIGEST.hour) + ':' + pad2(DIGEST.minute), nextAt: nextDigestAt(), lastRun: metaJson('digest.lastRun'),
        pending: { from: w.from, to: w.to, events: eventsBetween(w.from, w.to).length },
        recipients: recips.map(function (u) { return { username: u.username, displayName: u.displayName || u.username }; }),
        quota: env.mailQuota ? env.mailQuota() : null,
        trigger: env.digestTrigger ? env.digestTrigger() : null,
        mailEnabled: !!env.mail
      };
      try { db.all('Events'); out.ready = true; } catch (e) { out.ready = false; }
      return out;
    };
    // 預覽某位使用者「目前累積、下次會收到」的摘要（不會寄出）
    A.previewDigest = function (req, ctx) {
      requireAdmin(ctx);
      var u = get('Users', str(req.username || ctx.username).toLowerCase());
      if (!u) throw err('找不到帳號');
      var w = pendingWindow();
      var dg = digestFor(u, eventsBetween(w.from, w.to), w.from, w.to);
      return { digest: dg, window: w, user: publicUser(u) };
    };
    A.sendTestDigest = function (req, ctx) {
      requireAdmin(ctx);
      if (!env.mail) throw err('系統沒有開啟寄信功能');
      var u = ctx.user;
      if (!u.email) throw err('你的帳號沒有填 Email');
      var w = pendingWindow();
      var dg = digestFor(u, eventsBetween(w.from, w.to), w.from, w.to);
      if (!dg) throw err('目前沒有需要通知你的異動，沒有寄出');
      env.mail(u.email, '[測試] ' + dg.subject, dg.text, dg.html);
      return { email: u.email };
    };

    /* ---------- 更新通知（管理者決定是否寄給所有帳號） ---------- */
    function changelogRecipients() {
      return db.all('Users').filter(function (u) { return bool(u.active) && u.email; });
    }
    function changelogKey(ver) {
      ver = str(ver).trim();
      if (!/^[\w.-]{1,20}$/.test(ver)) throw err('版本號不正確');
      return 'changelog:' + ver;
    }
    A.changelogStatus = function (req, ctx) {
      requireAdmin(ctx);
      var out = {};
      db.all('Meta').forEach(function (m) {
        if (m.id.indexOf('changelog:') === 0) { try { out[m.id.slice(10)] = JSON.parse(m.value); } catch (e) { /* 略過 */ } }
      });
      return { status: out, recipients: changelogRecipients().length, quota: env.mailQuota ? env.mailQuota() : null };
    };
    A.sendChangelog = function (req, ctx) {
      requireAdmin(ctx);
      if (!env.mail) throw err('系統沒有開啟寄信功能');
      var key = changelogKey(req.version);
      var prev = metaJson(key);
      if (prev && prev.status === 'sent' && !req.again) throw err('這個版本的更新通知已經寄過了');
      var subject = str(req.subject).trim().slice(0, 200);
      var body = str(req.body).trim().slice(0, 20000);
      if (!subject || !body) throw err('請輸入主旨與內容');
      var list = changelogRecipients();
      if (!list.length) throw err('帳號管理裡沒有填 Email 的帳號');
      if (env.mailQuota) {
        var q = env.mailQuota();
        if (q !== null && q < list.length) throw err('今天的寄信額度只剩 ' + q + ' 封，不夠寄給 ' + list.length + ' 位，請明天再寄');
      }
      var site = siteBase();
      var html = '<div style="font-family:\'Microsoft JhengHei\',\'PingFang TC\',Arial,sans-serif;max-width:720px;color:#222;font-size:14px;line-height:1.7">' +
        escH(body).replace(/\n/g, '<br>') +
        (site ? '<p style="margin:22px 0 0;font-size:12px;color:#888;border-top:1px solid #e5e7eb;padding-top:10px">完整更新紀錄：<a href="' + escH(site + '#/changelog') + '" style="color:#0a7ea4">' + escH(site + '#/changelog') + '</a></p>' : '') +
        '</div>';
      var text = body + (site ? '\n\n完整更新紀錄：' + site + '#/changelog' : '');
      var sent = 0, failed = [];
      list.forEach(function (u) {
        try { env.mail(u.email, subject, text, html); sent++; }
        catch (e) { failed.push(u.displayName || u.username); }
      });
      metaSet(key, JSON.stringify({ status: 'sent', by: ctx.displayName, at: now(), sent: sent, failed: failed.length }));
      return { sent: sent, failed: failed };
    };
    A.skipChangelog = function (req, ctx) {
      requireAdmin(ctx);
      var key = changelogKey(req.version);
      var prev = metaJson(key);
      if (prev && prev.status === 'sent') return {};
      metaSet(key, JSON.stringify({ status: 'skipped', by: ctx.displayName, at: now() }));
      return {};
    };

    /* ---------- 入口 ---------- */
    var PUBLIC ={ ping: 1, login: 1, shareInfo: 1, shareLogin: 1, logout: 1 };
    var ALLOWED_BEFORE_PIN_CHANGE = { me: 1, changePin: 1 };

    function handle(req) {
      req = req || {};
      var fn = A[req.action];
      if (!fn) throw err('未知的動作：' + req.action);
      var run = function () {
        if (PUBLIC[req.action]) return fn(req, null);
        var ctx = auth(req.token);
        if (ctx.user && bool(ctx.user.mustChangePin) && !ALLOWED_BEFORE_PIN_CHANGE[req.action]) {
          throw err('請先變更 PIN 才能繼續使用', 'PINCHANGE');
        }
        return fn(req, ctx);
      };
      if (WRITE_ACTIONS[req.action] && env.withLock) return env.withLock(run);
      return run();
    }

    function bootstrap(username, pin, displayName) {
      if (db.all('Users').some(function (u) { return u.role === 'admin'; })) return false;
      var salt = env.uuid().slice(0, 16);
      insert('Users', {
        id: username.toLowerCase(), username: username, displayName: displayName || username, role: 'admin',
        pinHash: hashPin(pin, salt), salt: salt, active: 'TRUE', notify: '', createdAt: now(), mustChangePin: 'TRUE'
      });
      return true;
    }

    return { handle: handle, bootstrap: bootstrap, runDigest: runDigest, pruneEvents: pruneEvents };
  }

  return {
    create: create, SCHEMA: SCHEMA, TC: TC, DIGEST: DIGEST, NOTE_STATUS: NOTE_STATUS, NOTE_DONE: NOTE_DONE,
    VENDOR_NOTE_STATUS: VENDOR_NOTE_STATUS, VERSION_STATUS: VERSION_STATUS, PROJECT_STATUS: PROJECT_STATUS,
    ROLES: ROLES, ROLE_LABEL: ROLE_LABEL, MEMBER_ROLES: MEMBER_ROLES
  };
})();
