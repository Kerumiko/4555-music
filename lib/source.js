// Типы источников заказа: YouTube, TikTok и файл с устройства.
// Правила здесь общие для сайта, очереди и локального агента проверки.
'use strict';

const TIKTOK_HOSTS = /(^|\.)(tiktok\.com|tiktokv\.com|byteimg\.com|tiktokcdn\.com)$/i;
const YT_HOSTS = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com|music\.youtube\.com)$/i;

const LABELS = {
  youtube: 'YouTube',
  tiktok: 'TikTok',
  file: 'файл с устройства'
};

function label(source) {
  return LABELS[source] || 'YouTube';
}

function parseUrl(raw) {
  try { return new URL(String(raw || '').trim()); } catch { return null; }
}

/** Откуда ссылка: youtube / tiktok / null. Файл приходит отдельным endpoint'ом. */
function detect(raw) {
  const u = parseUrl(raw);
  if (!u || u.protocol !== 'https:') return null;
  const h = u.hostname.toLowerCase();
  if (YT_HOSTS.test(h)) return 'youtube';
  if (TIKTOK_HOSTS.test(h)) return 'tiktok';
  return null;
}

/** Каноническая ссылка TikTok: только https и только известные хосты. */
function canonicalTiktok(raw) {
  const u = parseUrl(raw);
  if (!u || u.protocol !== 'https:' || !TIKTOK_HOSTS.test(u.hostname.toLowerCase())) return null;
  if (!u.pathname.replace(/\/+$/, '')) return null;
  return u.toString();
}

// Полный файл до 1 ГБ грузится кусками на диск. Inline-base64 endpoint
// оставляем только для маленьких файлов — JSON с гигабайтом не вариант.
const MAX_FILE_BYTES = 1024 * 1024 * 1024;
const MAX_INLINE_BYTES = 16 * 1024 * 1024;
const FILE_TYPES = new Map([
  ['mp4', 'video/mp4'],
  ['webm', 'video/webm'],
  ['mov', 'video/quicktime'],
  ['mp3', 'audio/mpeg'],
  ['m4a', 'audio/mp4'],
  ['wav', 'audio/wav'],
  ['ogg', 'audio/ogg']
]);

// Сигнатура важнее расширения:Otherwise HTML с именем .mp4 не станет треком.
function sniff(buffer) {
  const b = Buffer.isBuffer(buffer) ? buffer : Buffer.alloc(0);
  if (b.length < 12) return null;
  const hex = b.subarray(0, 12).toString('hex');
  if (hex.startsWith('89504e470d0a1a0a')) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (hex.startsWith('474946383761') || hex.startsWith('474946383961')) return 'image/gif';
  if (b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (b.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = b.subarray(8, 12).toString('ascii');
    return /M4A/i.test(brand) ? 'audio/mp4' : 'video/mp4';
  }
  if (hex.startsWith('1a45dfa3')) return 'video/webm';
  if (b.subarray(0, 3).toString('ascii') === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
  if (b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WAVE') return 'audio/wav';
  if (b.subarray(0, 4).toString('ascii') === 'OggS') return 'audio/ogg';
  return null;
}

/** Проверка загруженного файла: размер, сигнатура и расширение. */
function validateFile({ buffer, head, name, mime, maxBytes = MAX_FILE_BYTES } = {}) {
  const b = Buffer.isBuffer(buffer) ? buffer : (Buffer.isBuffer(head) ? head : Buffer.alloc(0));
  if (!b.length) return { error: 'Файл пустой' };
  if (Buffer.isBuffer(buffer) && buffer.length > maxBytes)
    return { error: `Файл больше ${maxBytes >= 1024 * 1024 * 1024 ? Math.round(maxBytes / 1024 / 1024 / 1024) + ' ГБ' : Math.round(maxBytes / 1024 / 1024) + ' МБ'}` };
  const real = sniff(b);
  if (!real || ![...FILE_TYPES.values()].includes(real)) return { error: 'Разрешены только аудио и видео (mp4, webm, mov, mp3, m4a, wav, ogg)' };
  const ext = String(name || '').toLowerCase().split('.').pop();
  if (!FILE_TYPES.has(ext)) return { error: 'Неизвестное расширение файла' };
  if (FILE_TYPES.get(ext) !== real && !(real === 'video/mp4' && ext === 'm4a')) {
    return { error: 'Расширение файла не совпадает с его содержимым' };
  }
  return { mime: real, ext };
}

module.exports = { detect, canonicalTiktok, label, validateFile, sniff, MAX_FILE_BYTES, MAX_INLINE_BYTES, TIKTOK_HOSTS, FILE_TYPES };
