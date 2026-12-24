// Рамка плеера — своя у каждого канала.
//
// В KV хранится идентификатор встроенной рамки, прямая HTTPS-ссылка или
// или относительный адрес загруженной рамки /frames/custom/<hash>.<ext>. Файл лежит
// в отдельном KV-namespace, а отдаёт его Render со своего домена.
const BUILTIN = Object.freeze({
  // Енот — уникальная рамка канала enenot_. Раньше она была рамкой по
  // умолчанию у всех, поэтому 'raccoon' оставляем как совместимый alias.
  enot: '/frames/raccoon_player_frame_1920x1080.png',
  raccoon: '/frames/raccoon_player_frame_1920x1080.png',
  enotNewYear: '/frames/frame-enot-newyear.png',
  neon: '/frames/frame-neon.svg',
  gold: '/frames/frame-gold.svg',
  ice: '/frames/frame-ice.svg',
  fantasy: '/frames/frame-fantasy.png',
  spring: '/frames/frame-spring.svg',
  summer: '/frames/frame-summer.svg',
  autumn: '/frames/frame-autumn.svg',
  winter: '/frames/frame-winter.svg',
  halloween: '/frames/frame-halloween.svg',
  birthday: '/frames/frame-birthday.svg',
  none: ''
});

const MAX_URL = 600;
const IMAGE_EXT = /\.(png|jpe?g|webp|gif|svg|avif)$/i;
// Загруженные через панель рамки отдаёт сам Render со своего домена.
const UPLOADED = /^\/frames\/custom\/[a-f0-9]{64}\.(png|jpe?g|webp|gif|svg|avif)$/i;

// Возвращает то, что безопасно хранить в настройках, или null при ошибке.
function normalizeFrame(raw) {
  const s = String(raw || '').trim();
  if (!s || s === 'raccoon') return '';
  if (s === 'none') return 'none';
  if (Object.prototype.hasOwnProperty.call(BUILTIN, s)) return s;
  if (UPLOADED.test(s)) return s;
  if (s.length > MAX_URL || /[\u0000-\u001f\u007f]/.test(s)) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    if (!IMAGE_EXT.test(u.pathname)) return null;
    return s;
  } catch {
    return null;
  }
}

// Значение из KV -> адрес картинки для <img>. Пустая строка = рамки нет.
function frameUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return BUILTIN.neon;      // енот теперь только у enenot_
  if (s === 'none') return '';
  if (Object.prototype.hasOwnProperty.call(BUILTIN, s)) return BUILTIN[s];
  return s;                         // ссылка уже проверена при сохранении
}

module.exports = { BUILTIN, normalizeFrame, frameUrl };
