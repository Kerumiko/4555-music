// Профиль кабинета — то, что делает бота универсальным.
//
// Проблема: у каждого стримера свой кабинет, и «разумные дефолты» у всех
// разные. У кого-то музыкальный канал и 5 минут — норма, у кого-то реакции и
// 40 минут — норма. У кого-то чат живой и 50 человек онлайн, у кого-то трое.
// Один общий набор настроек физически не может быть правильным для всех.
//
// Решение: бот НЕ требует, чтобы стример что-то настроил. Он смотрит на то,
// что кабинет уже сообщает сам (Twitch: категория, язык, число зрителей,
// подписки; история заказов), и выводит из этого рабочий профиль. Стример
// может переопределить любой пункт руками — тогда побеждает его значение.
//
// Ключевой принцип: профиль НИКОГДА не ослабляет защиту от бана. Он может
// только ужесточить её. Ослаблять может лишь явная настройка стримера,
// и это видно в отчёте (`source: 'user'`).
// Категории Twitch, где музыка — ожидаемый контент.
// \bdj без закрывающей границы: иначе «DJs» не распознавался.
const MUSIC_CATS = /music|музык|\bdj|\bradio\b|радио/i;
// Явные «не-игровые» категории-разговоры (оставлено для совместимости и
// подсказок): на практике любая известная категория, кроме музыкальной, —
// это игра/IRL/разговор, где длинный трек мешает. Названия игр («Fortnite»,
// «Dota 2», «Minecraft») слова «game» не содержат, поэтому одного регекса
// GAME_CATS было мало — он не срабатывал почти никогда.
const GAME_CATS = /game|игр|just\s+chatting|irl|talk\s+show|разговор/i;

// Языки с более строгими нормами по «взрослому» контенту и ругани.
const STRICT_LANGS = new Set(['ru', 'de', 'pl', 'tr', 'ar', 'ko', 'ja']);

function clamp(n, lo, hi, fallback) {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.max(lo, Math.min(hi, v));
}

// Собирает профиль из того, что известно о кабинете.
//   info = { category, language, viewers, followers, isPartner }
//   explicit = какие ключи стример реально выставил руками (объект/Set/массив).
//              Если не передан — ручным считается любой ключ, который есть в
//              settings (так профиль работает в тестах и при прямом вызове).
//              Нужен потому, что settingsFor() доливает дефолты в usettings:
//              без явного списка они выглядели бы выбором стримера и авто-
//              профиль никогда бы не применялся.
// Возвращает { maxDurationSec, maxPerUser, cooldownSec, chatMinRole,
//              voteSkipNeed, requireModeration, strictness, ... , why: [] }
function isExplicit(explicit, key) {
  if (!explicit) return true;
  if (typeof explicit.has === 'function') return explicit.has(key);
  if (Array.isArray(explicit)) return explicit.includes(key);
  return !!explicit[key];
}

function build(userKey, settings, info = {}, explicit = null) {
  const s = settings || {};
  const why = [];
  const cat = String(info.category || '').trim();
  const lang = String(info.language || '').toLowerCase();
  const viewers = clamp(info.viewers, 0, 1e9, 0);
  const musicCat = MUSIC_CATS.test(cat);
  // Любая известная категория, кроме музыкальной, — игра/IRL/разговор.
  const gameCat = !!cat && !musicCat;

  // --- длительность ---
  // Музыкальный канал: люди приходят слушать, трек на 8 минут — норма.
  // Игровой/IRL: длинный трек выключает зрителя, который пришёл на игру.
  let maxDurationSec = 900;
  if (musicCat) {
    maxDurationSec = 1200;
    why.push('категория музыкальная → лимит трека 20 мин');
  } else if (gameCat) {
    maxDurationSec = 600;
    why.push(`категория «${cat}» → лимит трека 10 мин`);
  }
  // Большой канал: очередь идёт быстрее, длинные треки блокируют её дольше.
  if (viewers >= 200) {
    maxDurationSec = Math.min(maxDurationSec, 600);
    why.push(`онлайн ${viewers}+ → лимит не выше 10 мин`);
  }

  // --- лимит заказов на зрителя ---
  // Маленький канал: зрителей мало, пусть заказывают больше — иначе очередь
  // пустая. Большой: один активный зритель не должен забивать эфир.
  let maxPerUser = 3;
  if (viewers > 0 && viewers < 20) {
    maxPerUser = 5;
    why.push('мало зрителей → 5 заказов на человека');
  } else if (viewers >= 200) {
    maxPerUser = 2;
    why.push('много зрителей → 2 заказа на человека');
  }

  // --- кулдаун ---
  // Пропорционален нагрузке: на пустом канале 10 с — это «не заказывай»,
  // на переполненном 10 с — это спам.
  let cooldownSec = 10;
  if (viewers >= 500) { cooldownSec = 30; why.push('онлайн 500+ → кулдаун 30 с'); }
  else if (viewers >= 100) { cooldownSec = 20; why.push('онлайн 100+ → кулдаун 20 с'); }
  else if (viewers > 0 && viewers < 10) { cooldownSec = 5; why.push('мало зрителей → кулдаун 5 с'); }

  // --- голосование за скип ---
  // Порог должен быть достижим: на канале с 5 зрителями «5 голосов» —
  // это 100 % чата, то есть скип невозможен.
  let voteSkipNeed = 5;
  if (viewers > 0) {
    voteSkipNeed = Math.max(2, Math.min(20, Math.round(viewers * 0.15)));
    why.push(`порог скипа ${voteSkipNeed} (15 % от ${viewers})`);
  }

  // --- строгость модерации ---
  // Строгие языки + игровые категории = выше шанс, что прилетит жалоба.
  let strictness = 'normal';
  if (STRICT_LANGS.has(lang) || gameCat) {
    strictness = 'strict';
    why.push(`язык «${lang || '—'}» / категория «${cat || '—'}» → строгая модерация`);
  }
  if (info.isPartner) {
    strictness = 'strict';
    why.push('партнёр Twitch → строже, у партнёров больше требований');
  }

  // --- итог с наложениями от стримера ---
  // Всё, что стример выставил руками, побеждает расчёт. Но защитные поля
  // (requireModeration) профиль может только включить, а не выключить.
  const pick = (key, auto) => {
    const v = s[key];
    if (v === undefined || v === null) return { value: auto, source: 'auto' };
    if (!isExplicit(explicit, key)) return { value: auto, source: 'auto' };
    return { value: v, source: 'user' };
  };
  const dur = pick('maxDurationSec', maxDurationSec);
  const per = pick('maxPerUser', maxPerUser);
  const cd = pick('cooldownSec', cooldownSec);
  const vote = pick('voteSkipNeed', voteSkipNeed);

  return {
    // 0 = «без лимита» (так написано в UI). Раньше нижняя граница 30
    // превращала осознанный 0 в 30 секунд и резала каждый трек.
    maxDurationSec: clamp(dur.value, 0, 4 * 3600, maxDurationSec),
    maxPerUser: clamp(per.value, 0, 50, maxPerUser),
    cooldownSec: clamp(cd.value, 0, 3600, cooldownSec),
    voteSkipNeed: clamp(vote.value, 0, 100, voteSkipNeed),
    // Модерация: профиль может только ВКЛЮЧИТЬ.
    requireModeration: s.requireModeration === false ? false : true,
    strictness,
    sources: {
      maxDurationSec: dur.source, maxPerUser: per.source,
      cooldownSec: cd.source, voteSkipNeed: vote.source
    },
    why
  };
}

module.exports = { build, MUSIC_CATS, GAME_CATS, STRICT_LANGS };
