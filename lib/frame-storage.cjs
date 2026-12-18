// Хранилище загруженных рамок. Render free не имеет постоянного диска, поэтому
// файл живёт в уже настроенном Cloudflare KV, а отдаёт его сам Render с адреса
// /frames/custom/<hash>.<ext> — зрителям не нужен workers.dev (его режут в РФ).
//
// Supabase Storage остаётся необязательным альтернативным провайдером: если
// заданы SUPABASE_URL и ключ, файл уходит сразу туда. Без них всё работает
// через STATE_URL/STATE_KEY — новые аккаунты и регистрация не нужны.
'use strict';

const crypto = require('crypto');
const { resolvePublicUrl } = require('./public-url.cjs');

const MAX_BYTES = 2 * 1024 * 1024;
// Ассеты рандом-наград: картинки до 2 МБ (как рамки), звук/видео до 8 МБ.
// 8 МБ в base64 — ~11 МБ, это укладывается и в лимит Worker KV, и в тело
// запроса панели. Большие ролики пока не поддерживаем — это тестовая идея.
const MAX_ASSET_BYTES = 8 * 1024 * 1024;
const MIME_EXT = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'image/avif': 'avif'
});
const ASSET_MIME_EXT = Object.freeze({
  ...MIME_EXT,
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'audio/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav'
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
function kvConfig() {
  return { url: clean(process.env.STATE_URL), key: clean(process.env.STATE_KEY) };
}
function kvEnabled() {
  const k = kvConfig();
  return /^https:\/\//.test(k.url) && !!k.key;
}
function supabaseEnabled() {
  const c = config();
  return /^https:\/\//.test(c.url) && !!c.key && /^[a-z0-9._-]{1,60}$/i.test(c.bucket);
}
function provider() {
  if (supabaseEnabled()) return 'supabase';
  if (kvEnabled()) return 'kv';
  return '';
}
function enabled() { return !!provider(); }

// Отдельный namespace state-документа: `app:f<30 hex>` вместо основного `app`.
// Worker /state уже умеет такие ключи через x-state-ns — менять Worker не нужно.
function frameNs(hash) { return 'f' + String(hash).slice(0, 30); }
async function kvRequest(method, ns, body) {
  const k = kvConfig();
  const r = await fetch(k.url, {
    method,
    headers: { 'x-state-key': k.key, 'x-state-ns': ns, 'content-type': 'text/plain' },
    body,
    signal: AbortSignal.timeout(15000)
  });
  if (!r.ok) {
    const text = (await r.text().catch(() => '')).slice(0, 120);
    throw new Error(`KV ${r.status}: ${text}`);
  }
  return r.text();
}
function mimeForExt(ext) {
  const e = String(ext || '').toLowerCase().replace(/^\./, '');
  const entry = Object.entries(ASSET_MIME_EXT).find(([, v]) => v === e || (v === 'jpg' && e === 'jpeg'));
  return entry ? entry[0] : 'application/octet-stream';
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

// Ассеты пачек: те же провайдеры, что и рамки, но отдельный namespace и
// отдельный префикс пути. SVG сюда не пускаем: активный XML в эфире не нужен.
function validateAsset(buffer, mime) {
  const type = String(mime || '').toLowerCase().split(';')[0].trim();
  if (!ASSET_MIME_EXT[type]) return { error: 'Нужен PNG/JPG/WebP/GIF/AVIF, MP4/WebM или MP3/M4A/OGG/WAV' };
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.alloc(0);
  if (!buf.length) return { error: 'Файл пустой' };
  const limit = type.startsWith('image/') ? MAX_BYTES : MAX_ASSET_BYTES;
  if (buf.length > limit)
    return { error: type.startsWith('image/') ? 'Картинка больше 2 МБ' : 'Файл больше 8 МБ' };
  if (type.startsWith('image/')) return validateImage(buf, type);
  const ascii = (a, b) => buf.toString('ascii', a, b);
  const ok =
    (type === 'video/mp4' || type === 'audio/mp4') && ascii(4, 8) === 'ftyp' ||
    (type === 'video/webm' || type === 'audio/webm') &&
      buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3 ||
    type === 'audio/ogg' && ascii(0, 4) === 'OggS' ||
    type === 'audio/wav' && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE' ||
    type === 'audio/mpeg' && (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 || ascii(0, 3) === 'ID3');
  if (!ok) return { error: 'Содержимое файла не совпадает с его типом' };
  return { ext: ASSET_MIME_EXT[type], type };
}

function assetNs(hash) { return 'p' + String(hash).slice(0, 30); }

async function uploadAsset({ userId, buffer, mime }) {
  const which = provider();
  if (!which) throw new Error('Загрузка не настроена: задай STATE_URL и STATE_KEY на сервере');
  const v = validateAsset(buffer, mime);
  if (v.error) throw new Error(v.error);

  if (which === 'supabase') {
    const c = config();
    const path = `packs/${objectPath(userId, v.ext)}`;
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
    return { url: publicUrl(path), path, bytes: buffer.length, provider: 'supabase' };
  }

  const hash = crypto.createHash('sha256').update(buffer).digest('hex');
  await kvRequest('PUT', assetNs(hash), buffer.toString('base64'));
  const base = resolvePublicUrl(process.env, Number(process.env.PORT) || 3000);
  return {
    url: `/packs/custom/${hash}.${v.ext}`,
    absoluteUrl: `${base}/packs/custom/${hash}.${v.ext}`,
    path: `${hash}.${v.ext}`, bytes: buffer.length, provider: 'kv'
  };
}

async function fetchAsset(hash, ext) {
  if (!/^[a-f0-9]{64}$/.test(String(hash || '')) ||
      !/^(png|jpe?g|webp|gif|avif|mp4|webm|mp3|m4a|ogg|wav)$/i.test(String(ext || '')) ||
      !kvEnabled()) return null;
  const raw = await kvRequest('GET', assetNs(hash));
  if (!raw || raw === '{}') return null;
  const buf = Buffer.from(raw, 'base64');
  return buf.length ? buf : null;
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
  const which = provider();
  if (!which) throw new Error('Загрузка не настроена: задай STATE_URL и STATE_KEY на сервере');
  const v = validateImage(buffer, mime);
  if (v.error) throw new Error(v.error);

  if (which === 'supabase') {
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
    return { url: publicUrl(path), path, bytes: buffer.length, provider: 'supabase' };
  }

  // KV: файл лежит в отдельном namespace, а отдаёт его сам Render.
  const hash = crypto.createHash('sha256').update(buffer).digest('hex');
  const path = `${hash}.${v.ext}`;
  await kvRequest('PUT', frameNs(hash), buffer.toString('base64'));
  // Относительный адрес не привязан к домену: сработает и на localhost, и на
  // Render, и на будущем своём домене без миграции ссылок.
  const base = resolvePublicUrl(process.env, Number(process.env.PORT) || 3000);
  return {
    url: `/frames/custom/${path}`,
    absoluteUrl: `${base}/frames/custom/${path}`,
    path, bytes: buffer.length, provider: 'kv'
  };
}

async function fetchFrame(hash, ext) {
  if (!/^[a-f0-9]{64}$/.test(String(hash || '')) ||
      !/^(png|jpe?g|webp|gif|svg|avif)$/i.test(String(ext || '')) || !kvEnabled()) return null;
  const raw = await kvRequest('GET', frameNs(hash));
  if (!raw || raw === '{}') return null;
  const buf = Buffer.from(raw, 'base64');
  return buf.length ? buf : null;
}

function diagnostics() {
  const c = config();
  return {
    enabled: enabled(), provider: provider() || 'none', bucket: c.bucket,
    urlSet: !!c.url, keySet: !!c.key, kvSet: kvEnabled(), maxBytes: MAX_BYTES
  };
}

module.exports = {
  enabled, validateImage, uploadFrame, fetchFrame, mimeForExt,
  validateAsset, uploadAsset, fetchAsset,
  publicUrl, diagnostics, MAX_BYTES, MAX_ASSET_BYTES, MIME_EXT, ASSET_MIME_EXT
};
