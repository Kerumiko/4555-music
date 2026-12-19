// Прокси медиа: OBS/браузер получают поток с нашего же адреса, поэтому
// YouTube-ссылки с привязкой к IP и CORS не мешают воспроизведению.
// Загруженные файлы (вплоть до 1 ГБ) лежат на диске, а не в памяти:
// Express/Render не должны держать гигабайт в RAM.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

const store = new Map();
const blobs = new Map();
const TTL = 6 * 60 * 60 * 1000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36';
const MEDIA_DIR = path.resolve(process.env.MEDIA_DIR || path.join(__dirname, '..', 'data', 'media'));
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
let totalBytes = 0;

// Проверенные TikTok/файлы переживают рестарт Render: копия лежит в Supabase
// Storage. Render free теряет диск при каждом деплое, а без этого заказ
// становился «проверен», но проиграть его было нечего -> чёрный экран.
const STORAGE_URL = String(process.env.SUPABASE_URL || '').replace(/\/$/, '');
const STORAGE_KEY = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '');
const BUCKET = 'media';
let bucketPromise = null;
function storageHeaders(extra = {}) {
  return { apikey: STORAGE_KEY, authorization: 'Bearer ' + STORAGE_KEY, ...extra };
}
function ensureBucket() {
  if (!STORAGE_URL || !STORAGE_KEY) return Promise.resolve(false);
  if (!bucketPromise) {
    bucketPromise = fetch(`${STORAGE_URL}/storage/v1/bucket`, {
      method: 'POST',
      headers: storageHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ name: BUCKET, public: false, file_size_limit: 52428800, allowed_mime_types: null }),
      signal: AbortSignal.timeout(10000)
    }).then(r => r.ok || r.status === 409).catch(() => false);
  }
  return bucketPromise;
}
async function persistBlob(id, buffer, contentType) {
  if (!await ensureBucket()) return false;
  try {
    const r = await fetch(`${STORAGE_URL}/storage/v1/object/${BUCKET}/${encodeURIComponent(id)}`, {
      method: 'POST',
      headers: storageHeaders({ 'content-type': contentType || 'application/octet-stream', 'x-upsert': 'true' }),
      body: buffer,
      signal: AbortSignal.timeout(30000)
    });
    return r.ok;
  } catch { return false; }
}
async function streamStored(req, res, id) {
  if (!STORAGE_URL || !STORAGE_KEY) return false;
  try {
    const r = await fetch(`${STORAGE_URL}/storage/v1/object/${BUCKET}/${encodeURIComponent(id)}`, {
      headers: storageHeaders(req.headers.range ? { Range: req.headers.range } : {}),
      signal: AbortSignal.timeout(20000)
    });
    if (!r.ok && r.status !== 206) return false;
    res.status(r.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const v = r.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    if (!r.body) { res.end(); return true; }
    Readable.fromWeb(r.body).pipe(res);
    return true;
  } catch { return false; }
}
try {
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  // После рестарта карта пуста, а файлы остались: убираем только старые.
  for (const f of fs.readdirSync(MEDIA_DIR)) {
    try {
      const st = fs.statSync(path.join(MEDIA_DIR, f));
      if (Date.now() - st.mtimeMs > TTL) fs.unlinkSync(path.join(MEDIA_DIR, f));
    } catch {}
  }
} catch {}

// Пускаем только YouTube-домены: /media/:id не должен становиться открытым прокси.
function safeUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (u.protocol !== 'https:') return null;
    const h = u.hostname.toLowerCase();
    if (!/(^|\.)(googlevideo\.com|youtube\.com|ytimg\.com|googleapis\.com|googleusercontent\.com)$/.test(h)) return null;
    return u.toString();
  } catch { return null; }
}

function dropBlob(id, b) {
  if (!b) return;
  blobs.delete(id);
  totalBytes = Math.max(0, totalBytes - (b.size || 0));
  try { fs.unlinkSync(b.file); } catch {}
}

function cleanup() {
  const now = Date.now();
  for (const [id, item] of store) if (now - item.createdAt > TTL) store.delete(id);
  for (const [id, b] of blobs) if (now - b.createdAt > TTL || (b.expected && !b.final && now - b.createdAt > 30 * 60e3)) dropBlob(id, b);
}
setInterval(cleanup, 10 * 60 * 1000).unref();

function registerMedia(url, headers = {}) {
  const safe = safeUrl(url);
  if (!safe) return null;
  cleanup();
  const id = crypto.randomBytes(12).toString('hex');
  store.set(id, { url: safe, headers: { 'User-Agent': UA, ...headers }, createdAt: Date.now() });
  return `/media/${id}`;
}

const blobId = url => {
  const m = String(url || '').match(/^\/media\/([a-f0-9]{16,})$/i);
  return m ? m[1] : null;
};

function releaseMedia(url) {
  const id = blobId(url);
  if (id) { store.delete(id); dropBlob(id, blobs.get(id)); }
}

/** Маленький файл целиком (например, результат досмотра агента). */
function registerBlob(buffer, contentType = 'application/octet-stream', name = '') {
  cleanup();
  const id = crypto.randomBytes(12).toString('hex');
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer || ''));
  const file = path.join(MEDIA_DIR, id);
  fs.writeFileSync(file, data);
  const b = {
    file, size: data.length, expected: data.length, final: true,
    contentType: String(contentType || 'application/octet-stream').slice(0, 80),
    name: String(name || '').slice(0, 120), createdAt: Date.now()
  };
  blobs.set(id, b);
  totalBytes += data.length;
  return `/media/${id}`;
}

/** Большой файл: резервируем место -> принимаем куски -> завершаем. */
function beginBlob({ name = '', contentType = 'application/octet-stream', size = 0 } = {}) {
  cleanup();
  const want = Math.round(Number(size) || 0);
  if (want <= 0 || want > 1024 * 1024 * 1024) throw Object.assign(new Error('Размер файла должен быть от 1 байта до 1 ГБ'), { status: 400 });
  if (totalBytes + want > MAX_TOTAL_BYTES) throw Object.assign(new Error('Временное хранилище заполнено — попробуй позже'), { status: 503 });
  const id = crypto.randomBytes(12).toString('hex');
  const file = path.join(MEDIA_DIR, id);
  fs.writeFileSync(file, Buffer.alloc(0));
  blobs.set(id, {
    file, size: 0, expected: want, final: false,
    contentType: String(contentType || 'application/octet-stream').slice(0, 80),
    name: String(name || '').slice(0, 120), createdAt: Date.now()
  });
  return { id, url: `/media/${id}` };
}

function appendBlob(id, chunk) {
  const b = blobs.get(String(id || ''));
  if (!b || b.final) throw Object.assign(new Error('Загрузка не найдена'), { status: 404 });
  if (!Buffer.isBuffer(chunk) || !chunk.length) throw Object.assign(new Error('Пустой кусок'), { status: 400 });
  if (chunk.length > 16 * 1024 * 1024) throw Object.assign(new Error('Кусок больше 16 МБ'), { status: 413 });
  if (b.size + chunk.length > b.expected) throw Object.assign(new Error('Файл больше объявленного размера'), { status: 413 });
  fs.appendFileSync(b.file, chunk);
  b.size += chunk.length;
  totalBytes += chunk.length;
  return b.size;
}

async function finishBlob(id) {
  const b = blobs.get(String(id || ''));
  if (!b || b.final) throw Object.assign(new Error('Загрузка не найдена'), { status: 404 });
  if (b.size !== b.expected) throw Object.assign(new Error(`Получено ${b.size} из ${b.expected} байт`), { status: 400 });
  const fd = fs.openSync(b.file, 'r');
  const head = Buffer.alloc(12);
  try { fs.readSync(fd, head, 0, 12, 0); } catch {} finally { fs.closeSync(fd); }
  b.final = true;
  // Копируем в облако до ответа агенту: иначе он отправит result со ссылкой,
  // по которой после деплоя уже ничего не лежит.
  await persistBlob(String(id), fs.readFileSync(b.file), b.contentType);
  return { url: `/media/${id}`, head, size: b.size, contentType: b.contentType, name: b.name };
}

const getBlob = url => {
  const id = blobId(url);
  const b = id && blobs.get(id);
  if (!b || Date.now() - b.createdAt > TTL) return null;
  return { ...b, id };
};

function headBlob(url) {
  const b = getBlob(url);
  if (!b || !b.final) return null;
  const fd = fs.openSync(b.file, 'r');
  const head = Buffer.alloc(12);
  try { fs.readSync(fd, head, 0, 12, 0); } catch {} finally { fs.closeSync(fd); }
  return head;
}

async function fetchOnce(target, method, headers, signal) {
  let current = safeUrl(target);
  if (!current) throw Object.assign(new Error('Недопустимый адрес потока'), { status: 502 });
  for (let hop = 0; hop < 5; hop++) {
    const r = await fetch(current, { method, headers, redirect: 'manual', signal });
    if ([301, 302, 303, 307, 308].includes(r.status)) {
      const loc = r.headers.get('location');
      if (!loc) throw Object.assign(new Error('Пустой redirect'), { status: 502 });
      current = safeUrl(new URL(loc, current).toString());
      if (!current) throw Object.assign(new Error('Redirect на чужой домен'), { status: 502 });
      continue;
    }
    return r;
  }
  throw Object.assign(new Error('Слишком много redirect'), { status: 502 });
}

async function fetchUpstream(target, method, headers, signal) {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetchOnce(target, method, headers, signal);
      if (r.ok || r.status === 206) return r;
      last = Object.assign(new Error(`Источник ответил ${r.status}`), { status: r.status });
      if ([400, 401, 403, 404, 410, 416].includes(r.status)) throw last;
    } catch (e) {
      if (e.name === 'AbortError' || e.status) throw e;
      last = e;
    }
    if (i < 2) await new Promise(r => setTimeout(r, 700 * (i + 1)));
  }
  throw last || new Error('Не удалось получить поток');
}

async function streamMedia(req, res) {
  const blob = blobs.get(req.params.id);
  if (blob) {
    if (Date.now() - blob.createdAt > TTL) { dropBlob(req.params.id, blob); return res.status(404).json({ error: 'Файл устарел' }); }
    if (!blob.final) return res.status(404).json({ error: 'Файл ещё загружается' });
    const size = blob.size;
    let from = 0, to = size - 1;
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (range) {
      if (range[1]) from = Math.min(Number(range[1]), Math.max(0, size - 1));
      if (range[2]) to = Math.min(Number(range[2]), Math.max(0, size - 1));
      if (from > to) { res.status(416).setHeader('Content-Range', `bytes */${size}`); return res.end(); }
    }
    res.status(range ? 206 : 200);
    res.setHeader('Content-Type', blob.contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Length', to - from + 1);
    if (range) res.setHeader('Content-Range', `bytes ${from}-${to}/${size}`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'HEAD') return res.end();
    const file = fs.createReadStream(blob.file, { start: from, end: to });
    file.on('error', () => { if (!res.headersSent) res.status(502).json({ error: 'Файл недоступен' }); else res.destroy(); });
    res.on('close', () => { try { file.destroy(); } catch {} });
    return file.pipe(res);
  }
  const item = store.get(req.params.id);
  if (!item) {
    // blobs живут только в памяти процесса: после рестарта Render их нет,
    // но проверенная копия остаётся в Supabase Storage.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    if (await streamStored(req, res, req.params.id)) return;
    return res.status(404).json({ error: 'Поток не найден или устарел' });
  }

  const ac = new AbortController();
  const abort = () => { if (!ac.signal.aborted) ac.abort(); };
  res.on('close', abort);
  res.on('error', abort);

  try {
    const headers = { ...item.headers };
    if (req.headers.range) headers.Range = req.headers.range;
    const r = await fetchUpstream(item.url, req.method === 'HEAD' ? 'HEAD' : 'GET', headers, ac.signal);
    res.status(r.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
      const v = r.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    if (!res.getHeader('accept-ranges')) res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'HEAD' || !r.body) return res.end();

    const body = Readable.fromWeb(r.body);
    body.on('error', err => {
      if (err.name !== 'AbortError') console.error('[media]', err.message);
      if (!res.headersSent) res.status(502).json({ error: 'Поток оборвался' });
      else res.destroy();
    });
    res.on('close', () => { try { body.destroy(); } catch {} });
    body.pipe(res);
  } catch (e) {
    if (e.name === 'AbortError') return;
    if (!res.headersSent) res.status(e.status === 416 ? 416 : 502).json({ error: e.message || 'Ошибка потока' });
    else res.end();
  }
}

module.exports = {
  registerMedia, releaseMedia, registerBlob, beginBlob, appendBlob, finishBlob,
  getBlob, headBlob, streamMedia, MEDIA_DIR
};
