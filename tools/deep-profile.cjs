'use strict';
// Парсер ролика: бот сначала понимает, ЧТО ему принесли, и только потом
// решает, какие проверки имеет смысл запускать. Это дешёвый шаг без сети:
// только метаданные, которые yt-dlp уже отдал.
//
// Зачем: клип с текстом, инструментал, кавер и подкаст проверяются по-разному.
// Инструменталу незачем искать текст песни и слушать вокал, а «Official Audio»
// с одной обложкой незачем смотреть как полноценное видео. Так бот тратит
// время на то, что действительно влияет на эфир.

const MUSIC_KINDS = new Set(['song', 'instrumental', 'karaoke', 'remix', 'cover', 'live', 'amv', 'ost']);

const LOW = s => String(s || '').toLowerCase();

function tokens(meta) {
  const tags = Array.isArray(meta.tags) ? meta.tags : [];
  const cats = Array.isArray(meta.categories) ? meta.categories : (meta.category ? [meta.category] : []);
  return { tags, cats };
}

// Маркеры в названии/описании/тегах. Порядок важен: более точный тип идёт
// раньше, чтобы «instrumental cover» остался инструменталом, а не кавером.
const KIND_RULES = [
  { kind: 'karaoke', re: /(karaoke|караоке|минусовк|минус(?:овка)?\s*(?:трек|версия|песни))/i, music: 0.9, why: 'караоке/минус' },
  { kind: 'instrumental', re: /(instrumental|инструментал|no vocals|без слов|backing track|off[\s-]?vocal|минусовк)/i, music: 0.9, why: 'инструментал' },
  { kind: 'amv', re: /(\bamv\b|\bmad\b|anime music video|аниме клип)/i, music: 0.75, why: 'AMV' },
  { kind: 'remix', re: /(\bremix\b|\bmashup\b|\bedit\b|nightcore|sped up|slowed|phonk|hardstyle|bootleg)/i, music: 0.8, why: 'ремикс/эдит' },
  { kind: 'live', re: /(\blive\b|концерт|выступлен|session|сессия|unplugged|на сцене)/i, music: 0.7, why: 'живое выступление' },
  { kind: 'cover', re: /(\bcover\b|кавер|перепев|performed by)/i, music: 0.75, why: 'кавер' },
  { kind: 'ost', re: /(\bost\b|soundtrack|саундтрек|opening|\bop\d*\b|\bending\b|\bed\d*\b)/i, music: 0.7, why: 'саундтрек/опенинг' },
];

const NON_MUSIC_RULES = [
  { re: /(podcast|подкаст|интервью|interview|ток[\s-]?шоу|talk show)/i, kind: 'podcast', weight: 0.9, why: 'подкаст/интервью' },
  { re: /(gameplay|летсплей|прохожден|walkthrough|стрим|stream highlight|highlights)/i, kind: 'gameplay', weight: 0.85, why: 'геймплей/стрим' },
  { re: /(tutorial|урок|how to|обзор|review|реакция|reaction|unboxing|распаковка)/i, kind: 'talk', weight: 0.8, why: 'обзор/урок/реакция' },
  { re: /(влог|vlog|новости|news|документал|documentary)/i, kind: 'talk', weight: 0.7, why: 'влог/новости' },
];

const MUSIC_TAGS = /(music|song|lyrics?|official audio|official video|single|album|track|remix|phonk|pop|rock|rap|hip[\s-]?hop|metal|jazz|classical|electronic|house|techno|lo[\s-]?fi|anime|soundtrack|ost|cover|кавер|музык|песн|клип|трек|рэп|рок|поп)/i;

function parseTitle(title) {
  const raw = String(title || '').replace(/\s+/g, ' ').trim();
  if (!raw) return { artist: '', track: '' };
  // Сначала убираем скобочные пометки: (Official Video), [Lyrics], (prod. ...).
  const clean = raw.replace(/[\(\[\{][^)\]\}]{0,60}[\)\]\}]/g, ' ').replace(/\s+/g, ' ').trim();
  const m = clean.match(/^(.{1,60}?)\s+[-–—]\s+(.{1,80})$/);
  if (m) return { artist: m[1].trim(), track: m[2].trim() };
  return { artist: '', track: clean || raw };
}

function languageHint(text) {
  const s = String(text || '');
  const cyr = (s.match(/[а-яё]/gi) || []).length;
  const lat = (s.match(/[a-z]/gi) || []).length;
  if (!cyr && !lat) return '';
  if (cyr > lat * 2) return 'ru';
  if (lat > cyr * 2) return 'en';
  return 'mixed';
}

function clamp(n, a, b) { return Math.max(a, Math.min(b, Number(n) || 0)); }

// Основная функция. meta — то, что вернул yt-dlp.
// opts.lyricsText — найденный/вырезанный текст (если уже есть).
function musicProfile(meta = {}, opts = {}) {
  const title = String(meta.title || '');
  const channel = String(meta.channel || meta.uploader || meta.creator || '');
  const desc = String(meta.description || '');
  const { tags, cats } = tokens(meta);
  const hay = [title, desc.slice(0, 1200), channel, tags.join(' '), cats.join(' ')].join(' ');
  const low = LOW(hay);
  const evidence = [];
  let music = 0;
  let non = 0;

  if (cats.some(c => /music/i.test(c))) { music += 0.9; evidence.push('категория Music'); }
  if (/\s-\s*topic$/i.test(channel) || /vevo$/i.test(channel)) {
    music += 0.8; evidence.push('канал Topic/VEVO');
  }
  if (MUSIC_TAGS.test(tags.join(' '))) { music += 0.45; evidence.push('музыкальные теги'); }

  let kind = '';
  let kindWhy = '';
  for (const r of KIND_RULES) {
    if (r.re.test(low)) {
      kind = r.kind; kindWhy = r.why; music += r.music;
      evidence.push(r.why);
      break;
    }
  }

  let nonKind = '';
  for (const r of NON_MUSIC_RULES) {
    if (r.re.test(low)) {
      nonKind = r.kind; non += r.weight;
      evidence.push(r.why);
      break;
    }
  }

  // Название в формате «Артист — Песня» и нормальная длительность — типичный трек.
  const parsed = parseTitle(title);
  if (parsed.artist && parsed.track) { music += 0.15; }
  const dur = Number(meta.duration) || 0;
  if (dur >= 45 && dur <= 15 * 60) { music += 0.2; }
  if (dur > 25 * 60 && !kind) { non += 0.35; evidence.push('слишком длинное для трека'); }

  // Текст песни (из описания или lyrics.ovh) — сильный признак музыки.
  if (opts.lyricsText && String(opts.lyricsText).trim().length > 120) {
    music += 0.5; evidence.push('есть текст песни');
  } else if (/(lyrics?|текст песни)/i.test(desc)) {
    music += 0.25; evidence.push('в описании есть текст');
  }

  // «Official Audio» / «Lyric Video» без видеоряда: глазам хватит превью.
  const staticVisual = /(official audio|аудио|lyric video|lyrics video|visuali[sz]er|art track|auto[\s-]?generated)/i.test(low)
    && !/(official video|клип|music video|short film)/i.test(low);

  let isMusic;
  if (music >= 0.55 && music > non + 0.1) isMusic = true;
  else if (non >= 0.7 && non > music) isMusic = false;
  else if (music > non) isMusic = music >= 0.3;
  else isMusic = false;

  if (!kind) kind = isMusic ? 'song' : (nonKind || 'other');
  if (nonKind && non >= music && !KIND_RULES.some(r => r.re.test(low))) kind = nonKind;

  const confidence = clamp(Math.abs(music - non) / 1.6 + (isMusic ? 0.15 : 0), 0.1, 0.98);
  // Если тип неочевиден, лучше перестраховаться и поискать текст/послушать:
  // пропускаем эти шаги только у уверенного «не музыка» и у инструментала.
  const confidentNonMusic = !isMusic && confidence >= 0.55;
  const needsLyrics = !confidentNonMusic && !['instrumental', 'karaoke'].includes(kind);
  const needsEars = needsLyrics;

  return {
    isMusic,
    kind,
    kindWhy,
    confidence: Number(confidence.toFixed(2)),
    score: { music: Number(music.toFixed(2)), non: Number(non.toFixed(2)) },
    artist: parsed.artist,
    track: parsed.track,
    language: languageHint(title + ' ' + desc.slice(0, 400)),
    duration: dur,
    tags: tags.slice(0, 12),
    evidence: [...new Set(evidence)].slice(0, 8),
    confidentNonMusic,
    needsLyrics,
    needsEars,
    staticVisual,
    musicKinds: [...MUSIC_KINDS]
  };
}

// «Уши»: что услышали. Инструментал и тишина не должны превращаться в мат
// из-за миссхёра Whisper: если слов почти нет, это не текст песни.
function audioProfile(heardText, durationSec, profile = {}) {
  const text = String(heardText || '').trim();
  const words = (text.match(/[\p{L}\p{N}']{2,}/gu) || []).length;
  const heardSec = Math.max(1, Math.min(45, Number(durationSec) || 45));
  const wps = words / heardSec;
  const instrumental = ['instrumental', 'karaoke'].includes(profile.kind) || wps < 0.25;
  const hasVocals = !instrumental && words >= 6 && wps >= 0.3;
  return {
    words,
    wps: Number(wps.toFixed(2)),
    hasVocals,
    instrumental,
    // Если вокала нет, слова из расшифровки нельзя считать содержанием трека.
    trustTranscript: hasVocals,
    reason: instrumental
      ? (profile.kind === 'instrumental' ? 'инструментал по метаданным' : 'в звуке почти нет слов')
      : 'есть вокал'
  };
}

// Какие шаги проверки реально нужны. Возвращает план, который deep-check
// использует, чтобы не тратить минуты на заведомо бесполезные шаги.
function checkPlan(profile = {}, opts = {}) {
  const isMusic = profile.isMusic !== false;
  const confident = profile.confidentNonMusic !== undefined
    ? !!profile.confidentNonMusic
    : !!opts.confidentNonMusic;
  return {
    lyrics: !!profile.needsLyrics,
    ears: !!profile.needsEars,
    // Глаза нужны всегда: именно кадры попадут в эфир.
    eyes: true,
    // Интернет ищем для музыки (скандалы артиста) и для непонятных роликов.
    web: isMusic || !confident,
    staticEyes: !!profile.staticVisual,
    reason: isMusic ? (profile.kind || 'музыка') : 'не музыка — текст песни не ищем'
  };
}

module.exports = { musicProfile, audioProfile, checkPlan, parseTitle, languageHint, MUSIC_KINDS };
