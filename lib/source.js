// Типы источников заказа: YouTube, TikTok, файл с устройства и публичные
// площадки с музыкой/клипами (Рутуб, VK, SoundCloud и др.).
// Правила здесь общие для сайта, очереди, Twitch и локального агента проверки.
'use strict';

const TIKTOK_HOSTS = /(^|\.)(tiktok\.com|tiktokv\.com|byteimg\.com|tiktokcdn\.com)$/i;
const YT_HOSTS = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com|music\.youtube\.com)$/i;

// Только публичные площадки из списка: произвольный URL в yt-dlp не отправляем.
// yt-dlp умеет их скачивать; для VK/Дзена при необходимости задаётся
// YT_COOKIES_FILE — файл cookie локального агента.
const PLATFORM_HOSTS = new Map([
  ['rutube', /(^|\.)(rutube\.ru|rutube\.video)$/i],
  ['vk', /(^|\.)(vk\.com|vk\.ru|m\.vk\.com|vkplay\.com|vkplay\.live)$/i],
  ['dzen', /(^|\.)(dzen\.ru)$/i],
  ['soundcloud', /(^|\.)(soundcloud\.com|snd\.sc)$/i],
  ['bandcamp', /(^|\.)(bandcamp\.com)$/i],
  ['dailymotion', /(^|\.)(dailymotion\.com|dai\.ly)$/i],
  ['vimeo', /(^|\.)(vimeo\.com)$/i],
  ['coub', /(^|\.)(coub\.com)$/i],
  ['telegram', /(^|\.)(t\.me)$/i]
]);

const LABELS = {
  youtube: 'YouTube',
  tiktok: 'TikTok',
  file: 'файл с устройства',
  rutube: 'Рутуб',
  vk: 'ВКонтакте',
  dzen: 'Дзен',
  soundcloud: 'SoundCloud',
  bandcamp: 'Bandcamp',
  dailymotion: 'Dailymotion',
  vimeo: 'Vimeo',
  coub: 'Coub',
  telegram: 'Telegram'
};

function label(source) {
  return LABELS[source] || 'YouTube';
}

function parseUrl(raw) {
  try { return new URL(String(raw || '').trim()); } catch { return null; }
}

/** Откуда ссылка: youtube / tiktok / площадка из списка / null. */
function detect(raw) {
  const u = parseUrl(raw);
  if (!u || u.protocol !== 'https:') return null;
  const h = u.hostname.toLowerCase();
  if (YT_HOSTS.test(h)) return 'youtube';
  if (TIKTOK_HOSTS.test(h)) return 'tiktok';
  for (const [name, hosts] of PLATFORM_HOSTS) if (hosts.test(h)) return name;
  return null;
}

/** Каноническая ссылка TikTok: только https и только известные хосты. */
function canonicalTiktok(raw) {
  const u = parseUrl(raw);
  if (!u || u.protocol !== 'https:' || !TIKTOK_HOSTS.test(u.hostname.toLowerCase())) return null;
  if (!u.pathname.replace(/\/+$/, '')) return null;
  return u.toString();
}

/** Каноническая ссылка на площадку: https, известный хост, не пустой путь. */
function canonicalPlatform(raw) {
  const u = parseUrl(raw);
  if (!u || u.protocol !== 'https:') return null;
  const h = u.hostname.toLowerCase();
  let known = false;
  for (const hosts of PLATFORM_HOSTS.values()) if (hosts.test(h)) { known = true; break; }
  if (!known || !u.pathname.replace(/\/+$/, '')) return null;
  return u.toString();
}

/** Всё, что не YouTube и не файл, идёт через локального агента. */
function isUrlSource(source) {
  const s = String(source || '');
  return !!s && s !== 'youtube' && s !== 'file' && PLATFORM_HOSTS.has(s);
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

// Сигнатура важнее расширения: иначе HTML с именем .mp4 не станет треком.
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
  // M4A от SoundCloud часто имеет бренд isom, а не M4A: по одним байтам
  // он неотличим от MP4. Разрешаем его только когда расширение и объявленный
  // тип согласованы — HTML под видом аудио всё равно отпадёт по sniff().
  const audioMp4 = real === 'video/mp4' && (ext === 'm4a' || String(mime || '').toLowerCase() === 'audio/mp4');
  if (FILE_TYPES.get(ext) !== real && !audioMp4) {
    return { error: 'Расширение файла не совпадает с его содержимым' };
  }
  return { mime: audioMp4 ? 'audio/mp4' : real, ext };
}

module.exports = {
  detect, canonicalTiktok, canonicalPlatform, isUrlSource, label, validateFile, sniff,
  MAX_FILE_BYTES, MAX_INLINE_BYTES, TIKTOK_HOSTS, PLATFORM_HOSTS, FILE_TYPES
};
