// Загрузка рамок в Supabase Storage. Render free не имеет постоянного диска,
// а Cloudflare Worker сейчас не используется как публичный адрес (workers.dev
// блокируется провайдерами в РФ), поэтому картинка должна жить по прямой
// https-ссылке вне нашего сервера. Supabase free даёт 1 ГБ файлов.
//
// Нужны env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (или SUPABASE_ANON_KEY),
// при желании SUPABASE_FRAME_BUCKET (по умолчанию frames). Бакет должен быть
// public: тогда плеер получает прямую ссылку без подписи и без ключа.
'use strict';

const MAX_BYTES = 2 * 1024 * 1024;
const MIME_EXT = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'image/avif': 'avif'
});

function clean(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}
function config() {
  return {
    url: clean(process.env.SUPABASE_URL),
    key: clean(process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY),
    bucket: clean(process.env.SUPABASE_FRAME_BUCKET) || 'frames'
  };
}
function enabled() {
  const c = config();
  return /^https:\/\//.test(c.url) && !!c.key && /^[a-z0-9._-]{1,60}$/i.test(c.bucket);
}

function validateImage(buffer, mime) {
  const type = String(mime || '').toLowerCase().split(';')[0].trim();
  if (!MIME_EXT[type]) return { error: 'Подойдут PNG, JPG, WebP, GIF, AVIF или SVG' };
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.alloc(0);
  if (!buf.length) return { error: 'Файл пустой' };
  if (buf.length > MAX_BYTES) return { error: 'Файл больше 2 МБ — уменьши картинку' };
  // Проверяем не только расширение: HTML/JS под видом png не должен попасть в бакет.
  const magic = [
    [[0x89, 0x50, 0x4e, 0x47], 'image/png'],
    [[0xff, 0xd8, 0xff], 'image/jpeg'],
    [[0x47, 0x49, 0x46, 0x38], 'image/gif']
  ];
  if (type === 'image/webp' &&
      (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP'))
    return { error: 'Это не WebP' };
  if (type === 'image/svg+xml') {
    const head = buf.toString('utf8', 0, 1024).replace(/^\uFEFF/, '').trimStart().toLowerCase();
    if (!head.includes('<svg')) return { error: 'Это не SVG' };
  } else if (type === 'image/avif') {
    if (buf.toString('ascii', 4, 8) !== 'ftyp') return { error: 'Это не AVIF' };
  } else {
    const known = magic.find(([sig]) => sig.every((b, i) => buf[i] === b));
    if (known && known[1] !== type) return { error: 'Расширение не совпадает с содержимым файла' };
    if (!known && type !== 'image/avif' && type !== 'image/webp')
      return { error: 'Не удалось распознать картинку' };
  }
  return { ext: MIME_EXT[type], type };
}

function objectPath(userId, ext) {
  const id = String(userId || 'anon').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'anon';
  const stamp = Date.now().toString(36);
  const rand = require('crypto').randomBytes(6).toString('hex');
  return `${id}/${stamp}-${rand}.${ext}`;
}
function encodePath(p) {
  return String(p).split('/').map(encodeURIComponent).join('/');
}
function publicUrl(path) {
  const c = config();
  return `${c.url}/storage/v1/object/public/${c.bucket}/${encodePath(path)}`;
}

async function uploadFrame({ userId, buffer, mime }) {
  if (!enabled()) throw new Error('Загрузка не настроена: задай SUPABASE_URL и SUPABASE_SERVICE_ROLE_KEY на сервере');
  const v = validateImage(buffer, mime);
  if (v.error) throw new Error(v.error);
  const c = config();
  const path = objectPath(userId, v.ext);
  const r = await fetch(`${c.url}/storage/v1/object/${c.bucket}/${encodePath(path)}`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + c.key,
      apikey: c.key,
      'Content-Type': v.type,
      'x-upsert': 'false'
    },
    body: buffer,
    signal: AbortSignal.timeout(20000)
  });
  if (!r.ok) {
    const text = (await r.text().catch(() => '')).slice(0, 200);
    throw new Error(`Storage ${r.status}: ${text}`);
  }
  return { url: publicUrl(path), path, bytes: buffer.length };
}

function diagnostics() {
  const c = config();
  return { enabled: enabled(), bucket: c.bucket, urlSet: !!c.url, keySet: !!c.key, maxBytes: MAX_BYTES };
}

module.exports = { enabled, validateImage, uploadFrame, publicUrl, diagnostics, MAX_BYTES, MIME_EXT };
