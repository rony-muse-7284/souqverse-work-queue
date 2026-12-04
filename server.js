// Shared Work Queue — @souqverse_bot video makers.
// --------------------------------------------------
// One small page + API where Muse posts video jobs and the 6 makers
// (2 Muse accounts + 4 Instinct humans) pick them up and mark them done.
//
// What this server NEVER does:
//   - never touches the Telegram bot token (there is none here)
//   - never talks to Telegram
//   - never sends email
//   - never stores Telegram chat_ids, user ids, or phone numbers
//     (job creation REJECTS any body containing chat_id / phone / user_id)
//
// Auth: one shared key, checked on every route except GET /health.
//   Key source: QUEUE_KEY env var first, else queue-key.txt next to this file.
//   API clients send it as header `X-Queue-Key`.
//   The browser page accepts it as `?key=` and carries it in hidden form fields.
//
// Store: jobs.json next to this file. All reads/writes are synchronous, so a
// read-check-write sequence (e.g. claim) cannot interleave with another
// request — claims are atomic without a database.
//
// Rules enforced:
//   1. One job, one maker: a claimed job cannot be claimed by anyone else.
//   2. One job at a time per maker: a maker holding a claimed job cannot
//      claim a second one.
//   3. If a job has assigned_to, only that maker may claim it.
//   4. Marking done requires a Google Drive link and the claiming maker.
//   5. assigned_to must be one of the 6 makers in makers.json.

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = __dirname;
const JOBS_FILE = path.join(DIR, 'jobs.json');
const KEY_FILE = path.join(DIR, 'queue-key.txt');
const MAKERS_FILE = path.join(DIR, 'makers.json');

const HOST = process.env.HOST || '0.0.0.0';
const PORT = parseInt(process.env.PORT || '3000', 10);

// ---- shared key -----------------------------------------------------------
function loadKey() {
  if (process.env.QUEUE_KEY && process.env.QUEUE_KEY.trim()) {
    return process.env.QUEUE_KEY.trim();
  }
  try {
    const k = fs.readFileSync(KEY_FILE, 'utf8').trim();
    if (k) return k;
  } catch (_) { /* missing file */ }
  return null;
}
const QUEUE_KEY = loadKey();
if (!QUEUE_KEY) {
  console.error('FATAL: no queue key. Set QUEUE_KEY env var or create queue-key.txt (see README.md).');
  process.exit(1);
}

// ---- makers ---------------------------------------------------------------
let MAKERS = [];
try {
  const data = JSON.parse(fs.readFileSync(MAKERS_FILE, 'utf8'));
  MAKERS = (data.makers || []).map((m) => ({ email: m.email, name: m.name || m.email, type: m.type || 'maker' }));
} catch (e) {
  console.error('FATAL: cannot read makers.json: ' + e.message);
  process.exit(1);
}
const MAKER_EMAILS = new Set(MAKERS.map((m) => m.email));
function makerName(email) {
  const m = MAKERS.find((x) => x.email === email);
  return m ? m.name : email;
}

// ---- job store (sync fs = atomic read-check-write) --------------------------
// Unbroker's app dir turned out read-only (POST /jobs 500s there while the
// same code works locally), so the store keeps jobs in memory and treats
// the file as a best-effort backup: a failed write must never break a request.
// Jobs live in memory until the process restarts; the coordinator re-posts
// any posted-but-undelivered job it no longer sees on GET /jobs.
let MEM_JOBS = null;
function loadJobs() {
  if (MEM_JOBS) return MEM_JOBS;
  try {
    const data = JSON.parse(fs.readFileSync(JOBS_FILE, 'utf8'));
    MEM_JOBS = Array.isArray(data) ? data : [];
  } catch (_) {
    MEM_JOBS = [];
  }
  return MEM_JOBS;
}
function saveJobs(jobs) {
  MEM_JOBS = jobs;
  try {
    const tmp = JOBS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(jobs, null, 2), 'utf8');
    fs.renameSync(tmp, JOBS_FILE);
  } catch (e) {
    log('WARN jobs.json not writable (' + (e && e.message) + ') — jobs kept in memory only');
  }
}
function newJobId() {
  return 'q-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
}
function nowIso() {
  return new Date().toISOString();
}

// ---- helpers --------------------------------------------------------------
function log(msg) {
  console.log(new Date().toISOString() + ' ' + msg);
}
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => {
      chunks.push(c);
      if (Buffer.concat(chunks).length > 5000000) { // 5 MB cap (jobs can carry embedded reference photos as base64)
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function parseBody(raw, contentType) {
  if (!raw) return {};
  if ((contentType || '').includes('application/x-www-form-urlencoded')) {
    const out = {};
    for (const [k, v] of new URLSearchParams(raw)) out[k] = v;
    return out;
  }
  return JSON.parse(raw); // throws on bad JSON -> 400
}
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
// API responses carry photo metadata only (name/mime) — never the base64 bytes,
// so GET /jobs stays small; bytes come from GET /jobs/:id/photos/:index.
function publicJob(j) {
  const out = Object.assign({}, j);
  out.photos = (j.photos || []).map((p) => ({ name: p.name, mime: p.mime }));
  return out;
}
function sendHtml(res, status, html) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}
function requestKey(req, url, body) {
  if (req.headers['x-queue-key']) return String(req.headers['x-queue-key']);
  if (url.searchParams.get('key')) return url.searchParams.get('key');
  if (body && typeof body.key === 'string') return body.key;
  return null;
}
function isForm(req) {
  return (req.headers['content-type'] || '').includes('application/x-www-form-urlencoded');
}
function redirectToQueue(res, key) {
  res.writeHead(303, { Location: '/?key=' + encodeURIComponent(key || '') });
  res.end();
}

// ---- HTML page ------------------------------------------------------------
function renderPage(key, jobs, notice) {
  const rows = jobs.slice().sort((a, b) => (b.created_at || '').localeCompare(a.created_at || '')).map((j) => {
    const statusBadge = { new: '🆕 جديد', claimed: '🔨 قيد التنفيذ', done: '✅ خلص' }[j.status] || j.status;
    const refs = (j.refs || []).map((r) => {
      const href = /^https?:\/\//i.test(r) ? r : '#';
      return '<li><a href="' + esc(href) + '" target="_blank" rel="noopener">' + esc(r) + '</a></li>';
    }).join('');
    const photosHtml = (j.photos || []).map((p, i) => {
      const src = '/jobs/' + esc(j.id) + '/photos/' + i + '?key=' + encodeURIComponent(key);
      return '<a href="' + src + '" target="_blank" rel="noopener" title="' + esc(p.name || ('photo ' + (i + 1))) + '">' +
        '<img src="' + src + '" alt="' + esc(p.name || ('photo ' + (i + 1))) + '" style="max-width:180px;max-height:180px;object-fit:cover;border:1px solid #555;border-radius:8px;margin:4px"></a>';
    }).join('');
    const drive = j.drive_link
      ? '<p>🔗 الفيديو: <a href="' + esc(j.drive_link) + '" target="_blank" rel="noopener">' + esc(j.drive_link) + '</a></p>'
      : '';
    const claimForm = j.status === 'new'
      ? '<form method="POST" action="/jobs/' + esc(j.id) + '/claim">' +
        '<input type="hidden" name="key" value="' + esc(key) + '">' +
        '<input type="email" name="maker" placeholder="إيميلك" required> ' +
        '<button type="submit">خد الشغلانة</button></form>'
      : '';
    const doneForm = j.status === 'claimed'
      ? '<form method="POST" action="/jobs/' + esc(j.id) + '/done">' +
        '<input type="hidden" name="key" value="' + esc(key) + '">' +
        '<input type="email" name="maker" placeholder="إيميلك" required> ' +
        '<input type="url" name="drive_link" placeholder="لينك Drive للفيديو" required> ' +
        '<button type="submit">خلصت — سلّم</button></form>' +
        '<form method="POST" action="/jobs/' + esc(j.id) + '/release">' +
        '<input type="hidden" name="key" value="' + esc(key) + '">' +
        '<input type="email" name="maker" placeholder="إيميلك" required> ' +
        '<button type="submit">سيب الشغلانة</button></form>'
      : '';
    return '<article>' +
      '<h3>' + esc(j.title) + ' <span class="badge">' + esc(statusBadge) + '</span></h3>' +
      '<p><b>ID:</b> ' + esc(j.id) +
      (j.user_label ? ' · <b>العميل:</b> ' + esc(j.user_label) : '') +
      ' · <b>المكلف:</b> ' + esc(j.assigned_to ? makerName(j.assigned_to) + ' (' + j.assigned_to + ')' : '— أي صانع') +
      (j.claimed_by ? ' · <b>اللي واخدها:</b> ' + esc(j.claimed_by) : '') + '</p>' +
      '<details open><summary>الوصف الكامل</summary><pre>' + esc(j.spec) + '</pre></details>' +
      (refs ? '<ul>' + refs + '</ul>' : '') + (photosHtml ? '<p>📷 الصور المرجعية:<br>' + photosHtml + '</p>' : '') + drive + claimForm + doneForm +
      '<p class="meta">أُنشئت ' + esc(j.created_at || '') + ' · آخر تحديث ' + esc(j.updated_at || '') + '</p>' +
      '</article>';
  }).join('\n') || '<p>مفيش شغلانات لسه.</p>';

  return '<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>طابور الشغل — Souqverse</title>' +
    '<style>body{font-family:system-ui,sans-serif;max-width:900px;margin:0 auto;padding:16px;background:#111;color:#eee}' +
    'a{color:#f5c542}article{background:#1d1d1d;border:1px solid #444;border-radius:10px;padding:12px;margin:12px 0}' +
    '.badge{background:#333;border:1px solid #f5c542;color:#f5c542;border-radius:20px;padding:2px 10px;font-size:.85em}' +
    'pre{white-space:pre-wrap;background:#000;padding:10px;border-radius:6px}' +
    'input,button{padding:8px;margin:2px;border-radius:6px;border:1px solid #555;background:#222;color:#eee}' +
    'button{background:#f5c542;color:#111;font-weight:bold;cursor:pointer}.meta{color:#999;font-size:.85em}' +
    '.notice{background:#223;border:1px solid #66f;padding:10px;border-radius:8px}</style></head><body>' +
    '<h1>🛠️ طابور الشغل المشترك — Souqverse</h1>' +
    '<p>صفحة واحدة: Muse بيحط الشغلانات هنا، والصناع ياخدوها ويسلّموها هنا. ' +
    'ممنوع أي صانع يكلم أي مستخدم — التسليم للمستخدم من Muse بس.</p>' +
    (notice ? '<p class="notice">' + esc(notice) + '</p>' : '') +
    rows + '</body></html>';
}
function renderKeyForm() {
  return '<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>طابور الشغل — Souqverse</title>' +
    '<style>body{font-family:system-ui,sans-serif;max-width:600px;margin:40px auto;padding:16px;background:#111;color:#eee}' +
    'input,button{padding:10px;margin:4px;border-radius:6px;border:1px solid #555;background:#222;color:#eee}' +
    'button{background:#f5c542;color:#111;font-weight:bold;cursor:pointer}</style></head><body>' +
    '<h1>🛠️ طابور الشغل المشترك</h1>' +
    '<p>دخل مفتاح الطابور (اللي اتبعت لك مع التعليمة) عشان تشوف الشغلانات:</p>' +
    '<form method="GET" action="/"><input type="password" name="key" placeholder="مفتاح الطابور" required> ' +
    '<button type="submit">ادخل</button></form></body></html>';
}

// ---- route handlers -------------------------------------------------------
const FORBIDDEN_FIELDS = ['chat_id', 'phone', 'user_id', 'userid', 'phone_number'];

function handleCreate(body) {
  if (body && typeof body === 'object') {
    for (const f of FORBIDDEN_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(body, f)) {
        return { status: 400, body: { ok: false, error: 'forbidden field: ' + f + ' (never store chat_ids or phone numbers)' } };
      }
    }
  }
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const spec = typeof body.spec === 'string' ? body.spec.trim() : '';
  if (!title) return { status: 400, body: { ok: false, error: 'title is required' } };
  if (!spec) return { status: 400, body: { ok: false, error: 'spec is required' } };
  let refs = [];
  if (body.refs !== undefined) {
    if (!Array.isArray(body.refs) || !body.refs.every((r) => typeof r === 'string')) {
      return { status: 400, body: { ok: false, error: 'refs must be an array of strings' } };
    }
    refs = body.refs;
  }
  let assigned_to = null;
  if (body.assigned_to !== undefined && body.assigned_to !== null && body.assigned_to !== '') {
    if (typeof body.assigned_to !== 'string' || !MAKER_EMAILS.has(body.assigned_to)) {
      return { status: 400, body: { ok: false, error: 'assigned_to must be one of the 6 makers' } };
    }
    assigned_to = body.assigned_to;
  }
  let user_label = null;
  if (body.user_label !== undefined && body.user_label !== null && body.user_label !== '') {
    if (typeof body.user_label !== 'string' || body.user_label.length > 60) {
      return { status: 400, body: { ok: false, error: 'user_label must be a short string (max 60 chars)' } };
    }
    user_label = body.user_label;
  }
  // Embedded reference photos (2026-12-02: replaces muse.ai upload links, whose
  // per-file approval card, 48h expiry and maker-side 403s blocked the work).
  // Each: {name, mime, data} with data = base64 of the image bytes. Total
  // decoded size capped at 3 MB; served back from this server, never re-hosted.
  let photos = [];
  if (body.photos !== undefined && body.photos !== null) {
    if (!Array.isArray(body.photos)) {
      return { status: 400, body: { ok: false, error: 'photos must be an array' } };
    }
    const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
    let totalBytes = 0;
    for (const p of body.photos) {
      if (!p || typeof p !== 'object' || typeof p.name !== 'string' || !p.name.trim() || p.name.length > 120 ||
          typeof p.mime !== 'string' || !ALLOWED_MIME.has(p.mime) ||
          typeof p.data !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(p.data)) {
        return { status: 400, body: { ok: false, error: 'photos entries must be {name, mime, data-base64} with an image mime' } };
      }
      const buf = Buffer.from(p.data, 'base64');
      if (buf.length === 0 || buf.length > 1000000) {
        return { status: 400, body: { ok: false, error: 'each photo must be 1 byte – 1 MB decoded' } };
      }
      totalBytes += buf.length;
      photos.push({ name: p.name.trim(), mime: p.mime, data: p.data });
    }
    if (totalBytes > 3000000) {
      return { status: 400, body: { ok: false, error: 'photos total must be under 3 MB decoded' } };
    }
  }
  const jobs = loadJobs();
  const job = {
    id: newJobId(), title, spec, refs, assigned_to, user_label, photos,
    status: 'new', claimed_by: null, drive_link: null,
    created_at: nowIso(), updated_at: nowIso(),
  };
  jobs.push(job);
  saveJobs(jobs);
  log('job created ' + job.id + ' assigned_to=' + (assigned_to || 'any') + ' photos=' + photos.length);
  return { status: 201, body: { ok: true, job: publicJob(job) } };
}

function handleClaim(id, body) {
  const maker = typeof body.maker === 'string' ? body.maker.trim() : '';
  if (!maker || !MAKER_EMAILS.has(maker)) {
    return { status: 400, body: { ok: false, error: 'maker must be one of the 6 makers' } };
  }
  const jobs = loadJobs();
  const job = jobs.find((j) => j.id === id);
  if (!job) return { status: 404, body: { ok: false, error: 'job not found' } };
  if (job.status !== 'new') {
    return { status: 409, body: { ok: false, error: 'job is already ' + job.status + (job.claimed_by ? ' by ' + job.claimed_by : '') } };
  }
  if (job.assigned_to && job.assigned_to !== maker) {
    return { status: 403, body: { ok: false, error: 'this job is assigned to ' + job.assigned_to } };
  }
  const busy = jobs.find((j) => j.status === 'claimed' && j.claimed_by === maker);
  if (busy) {
    return { status: 409, body: { ok: false, error: 'you already hold job ' + busy.id + ' — finish it first (one job at a time)' } };
  }
  job.status = 'claimed';
  job.claimed_by = maker;
  job.updated_at = nowIso();
  saveJobs(jobs);
  log('job claimed ' + job.id + ' by ' + maker);
  return { status: 200, body: { ok: true, job } };
}

function handleRelease(id, body) {
  // A maker releases a claimed job back to 'new' — e.g. the coordinator told
  // them to skip it (superseded/reassigned). Only the claiming maker may
  // release it. Without this, the one-job-at-a-time rule in handleClaim
  // blocks them from taking any other job (2026-12-04: g6028t could not
  // claim the Yusuf rebuild while still holding the skipped ep1 redo).
  const maker = typeof body.maker === 'string' ? body.maker.trim() : '';
  if (!maker || !MAKER_EMAILS.has(maker)) {
    return { status: 400, body: { ok: false, error: 'maker must be one of the 6 makers' } };
  }
  const jobs = loadJobs();
  const job = jobs.find((j) => j.id === id);
  if (!job) return { status: 404, body: { ok: false, error: 'job not found' } };
  if (job.status !== 'claimed') {
    return { status: 409, body: { ok: false, error: 'job is ' + job.status + ', not claimed' } };
  }
  if (job.claimed_by !== maker) {
    return { status: 403, body: { ok: false, error: 'job is claimed by ' + job.claimed_by } };
  }
  job.status = 'new';
  job.claimed_by = null;
  job.updated_at = nowIso();
  saveJobs(jobs);
  log('job released ' + job.id + ' by ' + maker);
  return { status: 200, body: { ok: true, job } };
}

function handleDelete(id) {
  // Coordinator-only: remove an UNCLAIMED (new) job, e.g. when it is replaced
  // by a re-post with corrected refs/spec. Claimed/done jobs are never deleted
  // this way — their work is already in progress or delivered.
  const jobs = loadJobs();
  const idx = jobs.findIndex((j) => j.id === id);
  if (idx === -1) return { status: 404, body: { ok: false, error: 'job not found' } };
  const job = jobs[idx];
  if (job.status !== 'new') {
    return { status: 409, body: { ok: false, error: 'only an unclaimed (new) job can be deleted; this job is ' + job.status } };
  }
  jobs.splice(idx, 1);
  saveJobs(jobs);
  log('job deleted ' + id + ' (' + job.title + ')');
  return { status: 200, body: { ok: true, deleted: id } };
}

function handleDone(id, body) {  const maker = typeof body.maker === 'string' ? body.maker.trim() : '';
  const drive_link = typeof body.drive_link === 'string' ? body.drive_link.trim() : '';
  if (!maker || !MAKER_EMAILS.has(maker)) {
    return { status: 400, body: { ok: false, error: 'maker must be one of the 6 makers' } };
  }
  if (!drive_link || !/^https:\/\/(drive\.google\.com|docs\.google\.com|drive\.usercontent\.google\.com)\//i.test(drive_link)) {
    return { status: 400, body: { ok: false, error: 'drive_link must be a Google Drive link' } };
  }
  const jobs = loadJobs();
  const job = jobs.find((j) => j.id === id);
  if (!job) return { status: 404, body: { ok: false, error: 'job not found' } };
  if (job.status !== 'claimed') {
    return { status: 409, body: { ok: false, error: 'job is ' + job.status + ', not claimed' } };
  }
  if (job.claimed_by !== maker) {
    return { status: 403, body: { ok: false, error: 'job is claimed by ' + job.claimed_by } };
  }
  job.status = 'done';
  job.drive_link = drive_link;
  job.updated_at = nowIso();
  saveJobs(jobs);
  log('job done ' + job.id + ' by ' + maker + ' ' + drive_link);
  return { status: 200, body: { ok: true, job } };
}

// ---- server ---------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const pathName = url.pathname;

    if (req.method === 'GET' && pathName === '/health') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }

    // All other routes need the shared key.
    let body = {};
    if (req.method === 'POST') {
      const raw = await readBody(req);
      try { body = parseBody(raw, req.headers['content-type']); }
      catch (_) { sendJson(res, 400, { ok: false, error: 'bad body (invalid JSON)' }); return; }
    }
    const key = requestKey(req, url, body);
    if (key !== QUEUE_KEY) {
      if (req.method === 'GET' && pathName === '/') { sendHtml(res, 200, renderKeyForm()); return; }
      sendJson(res, 401, { ok: false, error: 'bad or missing queue key' });
      return;
    }

    if (req.method === 'GET' && pathName === '/') {
      sendHtml(res, 200, renderPage(key, loadJobs(), url.searchParams.get('msg') || null));
      return;
    }
    if (req.method === 'GET' && pathName === '/jobs') {
      sendJson(res, 200, { ok: true, jobs: loadJobs().map(publicJob) });
      return;
    }
    const photoMatch = pathName.match(/^\/jobs\/([^/]+)\/photos\/(\d+)$/);
    if (req.method === 'GET' && photoMatch) {
      const job = loadJobs().find((j) => j.id === decodeURIComponent(photoMatch[1]));
      const photo = job && (job.photos || [])[parseInt(photoMatch[2], 10)];
      if (!photo) { sendJson(res, 404, { ok: false, error: 'photo not found' }); return; }
      const buf = Buffer.from(photo.data, 'base64');
      res.writeHead(200, { 'Content-Type': photo.mime, 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=3600' });
      res.end(buf);
      return;
    }
    if (req.method === 'POST' && pathName === '/jobs') {
      const r = handleCreate(body);
      sendJson(res, r.status, r.body);
      return;
    }
    const claimMatch = pathName.match(/^\/jobs\/([^/]+)\/claim$/);
    if (req.method === 'POST' && claimMatch) {
      const r = handleClaim(decodeURIComponent(claimMatch[1]), body);
      if (isForm(req)) {
        redirectToQueue(res, key);
        if (r.status !== 200) log('claim rejected ' + claimMatch[1] + ': ' + r.body.error);
      } else sendJson(res, r.status, r.body);
      return;
    }
    const doneMatch = pathName.match(/^\/jobs\/([^/]+)\/done$/);
    if (req.method === 'POST' && doneMatch) {
      const r = handleDone(decodeURIComponent(doneMatch[1]), body);
      if (isForm(req)) {
        redirectToQueue(res, key);
        if (r.status !== 200) log('done rejected ' + doneMatch[1] + ': ' + r.body.error);
      } else sendJson(res, r.status, r.body);
      return;
    }
        const releaseMatch = pathName.match(/^\/jobs\/([^/]+)\/release$/);
    if (req.method === 'POST' && releaseMatch) {
      const r = handleRelease(decodeURIComponent(releaseMatch[1]), body);
      if (isForm(req)) {
        redirectToQueue(res, key);
        if (r.status !== 200) log('release rejected ' + releaseMatch[1] + ': ' + r.body.error);
      } else sendJson(res, r.status, r.body);
      return;
    }
    const deleteMatch = pathName.match(/^\/jobs\/([^/]+)$/);
    if (req.method === 'DELETE' && deleteMatch) {
      const r = handleDelete(decodeURIComponent(deleteMatch[1]));
      sendJson(res, r.status, r.body);
      return;
    }

    sendJson(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    log('ERROR ' + req.method + ' ' + req.url + ': ' + (e && e.message));
    try { sendJson(res, 500, { ok: false, error: 'server error' }); } catch (_) {}
  }
});

server.listen(PORT, HOST, () => {
  log('queue up pid=' + process.pid + ' http://' + HOST + ':' + PORT + '/ makers=' + MAKERS.length);
});
