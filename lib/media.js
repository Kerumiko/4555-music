// Прокси медиа из TEST: OBS/браузер получают поток с нашего же адреса,
// поэтому YouTube-ссылки с привязкой к IP и CORS не мешают воспроизведению.
const crypto = require('crypto');
const { Readable } = require('stream');

const store = new Map();
// Загруженные зрителем файлы и проверенный агентом TikTok живут здесь же:
// OBS/плеер получают их по тому же /media/<id>, что и YouTube-поток.
const blobs = new Map();
const TTL = 6 * 60 * 60 * 1000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36';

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

function cleanup() {
  const now = Date.now();
  for (const [id, item] of store) if (now - item.createdAt > TTL) store.delete(id);
  for (const [id, item] of blobs) if (now - item.createdAt > TTL) blobs.delete(id);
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

function releaseMedia(url) {
  const m = String(url || '').match(/^\/media\/([a-f0-9]{16,})/i);
  if (m) { store.delete(m[1]); blobs.delete(m[1]); }
}

/** Сохранить уже проверенный/загруженный файл и отдать публичный путь. */
function registerBlob(buffer, contentType = 'application/octet-stream', name = '') {
  cleanup();
  const id = crypto.randomBytes(12).toString('hex');
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer || ''));
  blobs.set(id, {
    data, contentType: String(contentType || 'application/octet-stream').slice(0, 80),
    name: String(name || '').slice(0, 120), createdAt: Date.now()
  });
  return `/media/${id}`;
}

const blobId = url => {
  const m = String(url || '').match(/^\/media\/([a-f0-9]{16,})/i);
  return m ? m[1] : null;
};
const getBlob = url => {
  const id = blobId(url);
  const b = id && blobs.get(id);
  return b && Date.now() - b.createdAt <= TTL ? b : null;
};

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
    if (Date.now() - blob.createdAt > TTL) { blobs.delete(req.params.id); return res.status(404).json({ error: 'Файл устарел' }); }
    const start = 0, end = blob.data.length - 1;
    let from = 0, to = end;
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (range) {
      if (range[1]) from = Math.min(Number(range[1]), end);
      if (range[2]) to = Math.min(Number(range[2]), end);
      if (from > to) { res.status(416).setHeader('Content-Range', `bytes */${blob.data.length}`); return res.end(); }
    }
    res.status(range ? 206 : 200);
    res.setHeader('Content-Type', blob.contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Length', to - from + 1);
    if (range) res.setHeader('Content-Range', `bytes ${from}-${to}/${blob.data.length}`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'HEAD') return res.end();
    return res.end(blob.data.subarray(from, to + 1));
  }
  const item = store.get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Поток не найден или устарел' });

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

module.exports = { registerMedia, releaseMedia, registerBlob, getBlob, streamMedia };
