// Глубокий досмотр ролика: глаза (кадры), уши (звук), текст, интернет.
// Работает локально: Render не может качать YouTube, а этот ПК может.
//
//   node tools/deep-check.cjs <youtubeId> [--json]
//
// Скачивает ролик в 480p, режет на кадры и звук, гоняет CLIP по кадрам и
// Whisper по речи/тексту песни, плюс проверяет метаданные и автора.
process.env.ORT_LOGGING_LEVEL = process.env.ORT_LOGGING_LEVEL || '3';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const ytdlp = require('yt-dlp-exec');
const nv = require('./nvidia.cjs');
const modCats = require('../lib/moderation-cats.cjs');
const { musicProfile, audioProfile, checkPlan } = require('./deep-profile.cjs');
const learn = require('./deep-learn.cjs');

const ROOT = path.join(__dirname, '..');
const WORK = path.join(ROOT, 'data', 'deep');
const MODELS = path.join(ROOT, 'data', 'models');
// YouTube время от времени требует «sign in to confirm you're not a bot».
// Разные публичные клиенты обходят это без куки и без ключей — перебираем
// их по порядку, сначала оставляя основное качество.
// Практика показала: «sign in to confirm you're not a bot» появляется на
// каждой второй попытке и проходит сама на следующей. Поэтому сначала
// повторяем основной клиент, и только потом пробуем публичные альтернативы.
const YT_ATTEMPTS = [
  { client: 'default', delay: 0 },
  { client: 'default', delay: 1500 },
  { client: 'default', delay: 3500 },
  { client: 'android_vr', delay: 5000 },
  { client: 'default', delay: 6000 },
  { client: 'mweb', delay: 7000 }
];
// 240p достаточно для проверки кадров (масштабируем до 384), но качается
// в разы легче 360p. Предпочитаем progressive HTTPS: HLS/m3u8-варианты
// качаются заметно медленнее и подвешивали проверку.
const YT_FORMAT = 'bv*[height<=240][protocol^=http]+ba[protocol^=http]/bv*[height<=240]+ba/b[height<=240]/bv*[height<=360][protocol^=http]+ba/b[height<=360]/b';
const YT_FALLBACK_FORMAT = '18/best[height<=360]/best';

async function ytFetch(url, options, limits, progress = () => {}) {
  let last = null;
  for (let i = 0; i < YT_ATTEMPTS.length; i++) {
    const { client, delay } = YT_ATTEMPTS[i];
    if (delay) await new Promise(r => setTimeout(r, delay));
    const opts = { ...options };
    // Один и тот же User-Agent у yt-dlp и у ffmpeg: прямые ссылки YouTube
    // привязаны к нему, иначе CDN отдаёт 403.
    opts.userAgent = BROWSER_UA;
    if (process.env.YT_COOKIES_FILE) opts.cookies = process.env.YT_COOKIES_FILE;
    if (process.env.YT_COOKIES_FROM_BROWSER) opts.cookiesFromBrowser = process.env.YT_COOKIES_FROM_BROWSER;
    if (client !== 'default') {
      opts.extractorArgs = { youtube: `player_client=${client}` };
      if (opts.format) opts.format = YT_FALLBACK_FORMAT;
    }
    try {
      return await ytdlp(url, opts, limits);
    } catch (e) {
      last = e;
      if (i + 1 < YT_ATTEMPTS.length) progress('retry', client);
    }
  }
  throw last;
}

function findFfmpeg() {
  // Имя зависит от платформы: на Windows ffmpeg.exe, на Linux/Mac — ffmpeg.
  // Так агент можно поднять не только на домашнем ПК, но и на VPS.
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const direct = path.join(__dirname, 'ffmpeg', 'bin', exe);
  if (fs.existsSync(direct)) return direct;
  const found = [];
  (function walk(dir, depth) {
    if (depth > 3) return;
    let list = [];
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.name.toLowerCase() === exe) found.push(p);
    }
  })(path.join(__dirname, 'ffmpeg'), 0);
  if (found.length) return found[0];
  // Последний шанс — системный ffmpeg из PATH (обычная установка на Linux).
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, exe);
    try { if (fs.statSync(p).isFile()) return p; } catch {}
  }
  throw new Error(`ffmpeg не найден: положите бинарь в tools/ffmpeg/bin или установите в PATH`);
}
// ffmpeg нужен только для реальной проверки. Тесты импортируют модуль, но
// бинарника в CI нет — поэтому ищем его при первом использовании, не при require.
let FFMPEG = null, FFDIR = null;
function ffmpeg() {
  if (!FFMPEG) { FFMPEG = findFfmpeg(); FFDIR = path.dirname(FFMPEG); }
  return FFMPEG;
}

function run(args, { timeout = 300000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stderr.on('data', d => { err += d; });
    const t = setTimeout(() => { try { p.kill(); } catch {} reject(new Error('ffmpeg timeout')); }, timeout);
    p.on('error', e => { clearTimeout(t); reject(e); });
    p.on('close', code => {
      clearTimeout(t);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg ${code}: ${err.slice(-400)}`));
    });
  });
}

// ---------- правила текста ----------
const CATS = {
  profanity: ['хуй', 'хуя', 'хуё', 'хуе', 'пизд', 'ебат', 'ебан', 'ебать', 'заеба', 'ёбан', 'ёбаный', 'бляд', 'блять', 'сука', 'сукин', 'мудак', 'хуесос', 'пидор', 'педик', 'ахрен', 'охрен', 'жоп', 'ляжк', 'ляшечк', 'мелошк', 'лоляшк', 'сас', 'залуп', 'пипец', 'fuck', 'fucking', 'fucker', 'shit', 'bullshit', 'bitch', 'cunt', 'asshole', 'bastard', 'придурок', 'чмо', 'гнида', 'сучк', 'распут', 'идиот', 'дебил', 'тупой', 'урод',
    // Музыка бывает на любом языке. Эти слова добавляем точечно и только с
    // границей слова: одиночное попадание всё равно не блокирует трек (см.
    // mergeFlags), но повтор или подтверждение ИИ уже уйдёт на проверку.
    'puta', 'putain', 'cabrón', 'cabron', 'coño', 'cono', 'merde', 'connard',
    'scheiße', 'scheisse', 'arschloch', 'hure', 'fotze', 'siktir', 'orospu',
    'amcık', 'amcik', 'wanker', 'dickhead', 'nigger', 'faggot'],
  adult: ['порно', 'порн', 'xxx', 'nsfw', '18+', 'hentai', 'хентай', 'эротик', 'nude', 'naked', 'onlyfans', 'fansly', 'секс', 'sex', 'орал', 'anal', 'лоли', 'loli', 'ахегао', 'ahegao', 'шотa', 'shota'],
  gambling: ['казино', 'casino', 'покер', 'poker', 'ставк', 'betting', 'букмекер', 'jackpot', 'рулетк', 'слот', 'лотере'],
  drugs: ['нарко', 'кокаин', 'героин', 'марихуан', 'каннабис', 'meth', 'экстази', 'lsd', 'мефедрон', 'спайс', 'drug'],
  smoking: ['сигарет', 'cigarette', 'табак', 'tobacco', 'вейп', 'vape', 'никотин', 'nicotine', 'кальян', 'hookah'],
  alcohol: ['алкогол', 'vodka', 'водк', 'пиво', 'beer', 'вино', 'wine', 'виски', 'whiskey', 'коньяк'],
  violence: ['убийств', 'убий', 'насили', 'кровь', 'blood', 'gore', 'murder', 'kill', 'пытк', 'torture', 'суицид', 'suicide'],
  extremism: ['террор', 'terror', 'наци', 'nazi', 'гитлер', 'hitler', 'экстремизм', 'extremis'],
  politics: ['политик', 'politics', 'выборы', 'election', 'президент', 'president', 'правительств', 'government', 'путин', 'навальн'],
};

// Whisper часто отдаёт русскую речь латиницей: «tupoy», «suchka»,
// «raskputna idyavka». Раньше словарь видел только кириллицу и пропускал мат.
const TRANS = [
  ['shch', 'щ'], ['sch', 'щ'], ['zh', 'ж'], ['kh', 'х'], ['ts', 'ц'],
  ['ch', 'ч'], ['sh', 'ш'], ['ya', 'я'], ['yu', 'ю'], ['yo', 'ё'],
  ['a', 'а'], ['b', 'б'], ['c', 'ц'], ['d', 'д'], ['e', 'е'], ['f', 'ф'],
  ['g', 'г'], ['h', 'х'], ['i', 'и'], ['j', 'й'], ['k', 'к'], ['l', 'л'],
  ['m', 'м'], ['n', 'н'], ['o', 'о'], ['p', 'п'], ['q', 'к'], ['r', 'р'],
  ['s', 'с'], ['t', 'т'], ['u', 'у'], ['v', 'в'], ['w', 'в'], ['x', 'кс'],
  ['y', 'ы'], ['z', 'з']
];
function translit(text) {
  let out = String(text || '').toLowerCase();
  for (const [lat, cyr] of TRANS) out = out.replace(new RegExp(lat, 'g'), cyr);
  return out;
}

// Раньше любое слово из мата искалось по «основе»: `shit` ловил японское
// `shita`, а `сас` — латинское `sashia` после транслитерации. Теперь основы
// остаются только у длинных русских слов (пизд… → пиздец), а короткие и
// латинские слова ищутся по границе слова с обычными английскими окончаниями.
function wordRegex(w, cat) {
  const escaped = String(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const cyrillic = /[а-яё]/i.test(w);
  const stem = cat === 'profanity' && cyrillic && w.length > 3;
  const tail = cat === 'profanity' && !cyrillic ? '(?:ing|er|ed|s)?' : '';
  return new RegExp('(?<![\\p{L}])' + escaped + (stem ? '' : tail + '(?![\\p{L}])'), 'gu');
}

function scan(text) {
  const source = String(text || '').toLowerCase();
  const low = source + ' ' + translit(source);
  const out = {};
  for (const [cat, words] of Object.entries(CATS)) {
    const hits = [];
    for (const w of words) {
      if (wordRegex(w, cat).test(low)) hits.push(w);
    }
    if (hits.length) out[cat] = [...new Set(hits)];
  }
  return out;
}

// Сколько раз брань реально встретилась в тексте. Слово из расшифровки
// считается по основе: «fucking» и «fucker» — это «fuck». Раньше любой один
// такой хит уводил трек на ручную проверку, из-за чего песни с одной матом
// в припеве вечно висели в REVIEW.
function profanityHits(text) {
  const source = String(text || '').toLowerCase();
  const low = source + ' ' + translit(source);
  const hits = [];
  for (const w of CATS.profanity) {
    const re = wordRegex(w, 'profanity');
    let m;
    while ((m = re.exec(low))) hits.push(w);
  }
  return hits;
}

// Брань, которая почти всегда является оскорблением, а не словом из песни.
// Такое слово достаточно даже без подтверждения ИИ.
const SEVERE_PROFANITY = new Set([
  'хуесос', 'пидор', 'педик', 'cunt', 'bitch', 'asshole', 'bastard',
  'гнида', 'чмо', 'nigger', 'faggot', 'hure', 'fotze', 'orospu'
]);

// Одно слабое слово в описании/тегах ролика — ещё не нарушение. Такие слова
// часто приходят из автогенерации YouTube (ссылки, темы, упоминания), и
// раньше песни с «suicide» в описании уходили в REVIEW без кадров и ИИ.
// Сильные слова (murder, kill, порно, террор, нарко...) не ослабляем.
const WEAK_TEXT_WORDS = new Set([
  'suicide', 'суицид', 'blood', 'кровь', 'sex', 'секс',
  'smoking', 'сигарет', 'cigarette', 'табак', 'vape', 'вейп',
  'alcohol', 'вино', 'wine', 'beer', 'пиво'
]);

// Аниме, рисованная графика и кадры из игры: кровь и драка в кадре — часть
// анимации, а не нарушение канала. Настоящее расчленение — по-прежнему флаг.
const ANIMATION_RE = /аниме|anime|мульт|анимац|manga|манга|\bamv\b|m\/v|opening|ending|\bop\b|\bed\b|gameplay/i;
const DRAWN_RE = /аниме|рисован|нарисован|мультяш|анимац|стилизован|рендер|игров|gameplay/i;
const REAL_GORE_RE = /расчлен|внутренност|выпотр|обезглав|отсеченн|декап|изувеч/i;
const LOLI_RE = /лоли|loli|шота|shota|хентай|hentai|детск.*наг|детск.*обнаж/i;

// Собирает итоговый вердикт. Правило простое: всё, что нашли ИИ/глаза/интернет
// или метаданные, остаётся блокирующим. Одиночная брань из расшифровки —
// только информация для отчёта, если её не подтвердил второй независимый
// источник или она не повторяется.
function mergeFlags({ textFlags = {}, lyricFlags = {}, audioFlags = {}, webFlags = {}, aiFlags = {}, frameFlags = {}, net = null, heardText = '', disabled = [], isSong = false, context = {} } = {}) {

  const flags = {};
  const demoted = [];
  const add = (cat, v) => {
    if (!v || (Array.isArray(v) && !v.length)) return;
    (flags[cat] = flags[cat] || []).push(...(Array.isArray(v) ? v : [v]));
  };
  const addAll = src => {
    for (const [cat, v] of Object.entries(src || {})) add(cat, v);
  };

  if (net && net.risky) add('adult', { why: `статья Википедии: ${net.title}` });
  // Флаг ИИ по тексту трека: если этого слова нет в метаданных, а оно есть
  // в расшифровке — ИИ отреагировал на слова песни, а не на сам ролик.
  let aiStrong = aiFlags || {};
  const aiBySongText = {};
  if (Object.keys(aiFlags || {}).length) {
    aiStrong = {};
    for (const [cat, v] of Object.entries(aiFlags)) {
      const byAudio = !textFlags[cat] && !webFlags[cat] && !frameFlags[cat] && !!audioFlags[cat];
      if (byAudio) { aiBySongText[cat] = v; continue; }
      aiStrong[cat] = v;
    }
  }
  for (const src of [textFlags, webFlags, aiStrong, frameFlags]) addAll(src);
  // Из расшифровки берём только брань — остальное решается отдельно.
  // Это музыкальная очередь: слова трека (что бы ни было в припеве) канал
  // не заблокируют, а вот кадры, интернет и метаданные — могут.
  for (const [cat, v] of Object.entries(audioFlags || {})) {
    if (cat === 'profanity') continue;
    demoted.push({
      cat, words: Array.isArray(v) ? v : [v],
      why: 'слово из текста песни — содержание трека, а не нарушение канала'
    });
  }
  for (const [cat, v] of Object.entries(aiBySongText)) {
    demoted.push({
      cat, words: Array.isArray(v) ? v.map(x => (x && x.why) || 'ИИ').slice(0, 3) : ['ИИ'],
      why: 'ИИ отреагировал на слова песни, а не на содержание ролика'
    });
  }

  // Мягкое правило для метаданных: одно слабое слово без подтверждения
  // кадрами, ИИ, интернетом или расшифровкой уходит в отчёт, но не блокирует.
  for (const [cat, words] of Object.entries(textFlags || {})) {
    if (!Array.isArray(words) || words.length !== 1 || !WEAK_TEXT_WORDS.has(words[0])) continue;
    if (webFlags[cat] || aiFlags[cat] || frameFlags[cat] || audioFlags[cat]) continue;
    if (net && net.risky && cat === 'adult') continue;
    delete flags[cat];
    demoted.push({
      cat, words,
      why: 'одиночное слабое слово в метаданных без подтверждения кадрами/ИИ/интернетом — не нарушение'
    });
  }
  const audioProf = audioFlags && audioFlags.profanity ? audioFlags.profanity : [];
  // Локальный CLIP — резервный режим, когда облако NVIDIA не ответило. Он
  // заметно шумит: один кадр с оценкой 0.55 по «наркотикам» — это не
  // нарушение, а мусор. Такой флаг блокирует только если кадров несколько
  // или оценка высокая, либо если есть подтверждение из другого источника.
  for (const [cat, list] of Object.entries(frameFlags || {})) {
    const entries = (Array.isArray(list) ? list : [list]).filter(Boolean);
    if (!entries.length) continue;
    // NVIDIA отдаёт {t, why}, CLIP — {t, score}. Слабый сигнал только у CLIP.
    const clipOnly = entries.every(e => typeof e === 'object' && 'score' in e);
    if (!clipOnly) continue;
    const maxScore = Math.max(...entries.map(e => Number(e.score) || 0));
    if (entries.length >= 2 || maxScore >= 0.62) continue;
    if (textFlags[cat] || aiFlags[cat] || webFlags[cat]) continue;
    if (audioFlags && audioFlags[cat] && cat !== 'profanity') continue;
    delete flags[cat];
    demoted.push({
      cat, words: entries.map(e => `${e.t}s`),
      why: 'один кадр от резервной CLIP-модели без подтверждения — не нарушение'
    });
  }
  // Музыкальный клип в аниме-стиле: нарисованная кровь и драка — не нарушение.
  // Если кадры рисованные или ролик про аниме/анимацию, флаг насилия из
  // кадров уходит в отчёт, если только это не настоящее расчленение.
  const ctxText = `${(context && context.title) || ''} ${(context && context.description) || ''}`;
  if (frameFlags && frameFlags.violence && frameFlags.violence.length) {
    const animation = ANIMATION_RE.test(ctxText);
    const entries = frameFlags.violence.filter(Boolean);
    const drawn = entries.every(e => {
      const why = String((e && e.why) || '').toLowerCase();
      return DRAWN_RE.test(why) || (animation && !REAL_GORE_RE.test(why));
    });
    if (drawn && !REAL_GORE_RE.test(entries.map(e => (e && e.why) || '').join(' '))) {
      const words = entries.map(e => (e && e.why ? e.why : 'кадр')).slice(0, 4);
      if (!flags.violence) delete flags.violence;
      else flags.violence = flags.violence.filter(x => !entries.includes(x));
      demoted.push({
        cat: 'violence', words,
        why: animation
          ? 'аниме/рисованная графика: кровь и драка в кадре — часть мультфильма'
          : 'кадр нарисован/стилизован: это не реальное насилие'
      });
    }
  }
  // Взрослый контент в аниме — только если это откровенная сцена или лоли.
  if (frameFlags && frameFlags.adult && frameFlags.adult.length) {
    const animation = ANIMATION_RE.test(ctxText);
    if (animation) {
      const entries = frameFlags.adult.filter(Boolean);
      const soft = entries.every(e => !LOLI_RE.test(String((e && e.why) || '').toLowerCase()));
      if (soft) {
        flags.adult = (flags.adult || []).filter(x => !entries.includes(x));
        if (!flags.adult || !flags.adult.length) delete flags.adult;
        demoted.push({
          cat: 'adult', words: entries.map(e => (e && e.why ? e.why : 'кадр')).slice(0, 4),
          why: 'аниме: фансервис без откровенной сцены — не нарушение'
        });
      }
    }
  }
  // Официальный текст песни — это содержание трека, а не нарушение канала.
  // Рэп с матом и песни про «blood/kill» — обычная музыка на стриме, но раньше
  // слова из текста песни попадали в метаданные и уводили заказ на ручную
  // проверку. Теперь такие слова идут в отчёт, но не блокируют. Экстремизм —
  // единственное исключение: он и без подтверждения требует проверки.
  for (const [cat, words] of Object.entries(lyricFlags || {})) {
    if (!Array.isArray(words) || !words.length) continue;
    if (cat === 'extremism') { add(cat, words); continue; }
    if (flags[cat]) continue;             // по этой категории уже есть сильный сигнал
    demoted.push({
      cat, words,
      why: 'слово из официального текста песни — содержание трека, а не нарушение канала'
    });
  }
  if (audioProf.length) {
    const hits = profanityHits(heardText);
    // Считаем уникальные слова, а не количество повторов. Whisper на песнях
    // часто слышит «fuck» вместо «fox» в повторяющемся припеве — один и тот
    // же мисхёр не должен превращаться в «повторяющуюся брань».
    const distinct = new Set(hits).size;
    // Подтверждение из другого источника: метаданные, кадры, веб. Флаг ИИ по
    // тексту песни подтверждением не считается — это эхо того же текста.
    const confirmed = !!(textFlags.profanity || aiFlags.hate ||
      webFlags.adult || webFlags.extremism || (net && net.risky) ||
      frameFlags.profanity);
    // Два разных матерных слова в тексте — уже не случайность. Одно слово,
    // даже повторённое в припеве, без подтверждения не блокирует.
    const repeated = distinct >= 2;
    const severe = audioProf.some(w => SEVERE_PROFANITY.has(w));
    if (confirmed || severe) add('profanity', audioProf);
    else demoted.push({
      cat: 'profanity', words: audioProf,
      why: 'брань в тексте песни без подтверждения кадрами/интернетом/метаданными — не нарушение'
    });
  }

  const reasons = [];
  // Категории, разрешённые владельцем канала, в вердикт не попадают.
  for (const cat of modCats.normalizeDisabled(disabled)) delete flags[cat];
  for (const [cat, list] of Object.entries(flags)) {
    if (!list.length) continue;
    const times = list.filter(x => x && typeof x === 'object' && 't' in x).map(x => `${x.t}s`).slice(0, 5);
    const why = list.filter(x => x && x.why).map(x => x.why).filter(Boolean).slice(0, 2);
    reasons.push(`${cat}${times.length ? ' @ ' + times.join(', ') : ''}${why.length ? ' — ' + why.join(', ') : ''}`);
  }
  return { flags, reasons, verdict: reasons.length ? 'REVIEW' : 'CLEAN', demoted };
}

// ---------- кадры и звук ----------
// Превью-кадры YouTube: обложка hqdefault (480×360) и maxresdefault.
// Остальные превью 120×90 слишком мелкие — модель в них ничего не различает.
const THUMB_NAMES = ['hqdefault', 'maxresdefault'];
const THUMB_AT = [0.5, 0.25];
async function fetchThumbs(id, work, prefix = 't_') {
  const got = [];
  await Promise.all(THUMB_NAMES.map(async n => {
    try {
      const r = await fetch(`https://i.ytimg.com/vi/${id}/${n}.jpg`, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return;
      const buf = Buffer.from(await r.array());
      if (buf.length < 3000) return;
      got.push({ n, buf });
    } catch {}
  }));
  got.sort((a, b) => THUMB_NAMES.indexOf(a.n) - THUMB_NAMES.indexOf(b.n));
  got.forEach((x, i) => {
    fs.writeFileSync(path.join(work, 'frames', `${prefix}${String(i).padStart(5, '0')}.jpg`), x.buf);
  });
  return got.length;
}

// Тот же User-Agent, что и у yt-dlp: прямые ссылки YouTube привязаны к нему.
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Прямая ссылка на формат из метаданных yt-dlp. Через ffmpeg с диапазонными
// запросами кусок ролика качается за секунды, а целиком через yt-dlp —
// полминуты: сеть медленная, а ролик тяжёлый.
function pickFormat(meta, { maxHeight = 240, audio = false } = {}) {
  const list = ((meta && meta.formats) || []).filter(f =>
    f.url && /^https/.test(String(f.protocol || '')) &&
    (audio
      ? (f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'))
      : (f.vcodec && f.vcodec !== 'none' && f.height && f.height <= maxHeight)));
  if (!list.length) return null;
  const size = f => Number(f.filesize || f.filesize_approx || 0);
  // Видео: чем выше разрешение, тем лучше; при равном — меньше вес.
  // Аудио: берём самый лёгкий поток.
  list.sort((a, b) => audio
    ? size(a) - size(b)
    : ((b.height || 0) - (a.height || 0)) || (size(a) - size(b)));
  return list[0];
}

async function prepare(id, meta, progress = () => {}, dir = null, opts = {}) {
  const duration = Number(meta && meta.duration) || 0;
  const dst = dir || path.join(WORK, id);
  const work = dst;
  const full = process.env.DEEP_FULL_SCAN === '1';
  const wantAudio = full || opts.audio === true;
  const wantFrames = full || opts.frames !== false;
  const dur = Math.max(0, duration);
  // Звук нужен не всегда: если официальный текст песни найден, содержание
  // уже известно и качать аудио незачем. Это главное ускорение проверки.
  const listenSec = Math.min(full ? 300 : 45, Math.max(1, Math.ceil(dur) || 45));
  const audio = path.join(work, 'audio.f32');
  const wavs = [];
  let src = '';
  let frameStep = 6;
  // Рабочую папку чистим только когда берём кадры: звук докачивается вторым
  // шагом и не должен затирать уже скачанные кадры.
  if (wantFrames) fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(path.join(work, 'frames'), { recursive: true });

  // TikTok и файл со устройства уже скачаны агентом в локальный файл:
  // youtube-превью и yt-dlp-клиенты здесь не нужны и только мешают.
  if (opts.localFile) {
    if (!fs.existsSync(opts.localFile)) throw new Error('локальный файл проверки не найден');
    const ext = path.extname(opts.localFile).slice(0, 8) || '.mp4';
    src = path.join(work, `source${ext}`);
    fs.copyFileSync(opts.localFile, src);
    if (wantFrames) {
      progress('download');
      const section = dur > 0 ? Math.min(60, Math.max(30, Math.ceil(dur))) : 60;
      const step = Math.max(5, Math.round(section / 10));
      frameStep = step;
      // У аудио-файла нет видеодорожки — кадров не будет, и это не ошибка.
      try {
        await run(['-nostdin', '-y', '-ss', '0', '-t', String(section), '-i', src,
          '-vf', `fps=1/${step},scale=384:-2`, '-q:v', '4',
          path.join(work, 'frames', 'f_%05d.jpg')], { timeout: 90000 });
      } catch {}
    }
    if (wantAudio) {
      progress('download');
      await run(['-nostdin', '-y', '-t', String(listenSec), '-i', src,
        '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', audio], { timeout: 90000 });
      if (nv.enabled()) {
        for (let at = 0; at < listenSec; at += 45) {
          const wav = path.join(work, `audio_${at}.wav`);
          await run(['-nostdin', '-y', '-f', 'f32le', '-ar', '16000', '-ac', '1', '-i', audio,
            '-ss', String(at), '-t', '50', '-c:a', 'pcm_s16le', wav], { timeout: 60000 });
          wavs.push(wav);
        }
      }
    }
    const files = fs.readdirSync(path.join(work, 'frames')).sort();
    const times = files.filter(f => f.startsWith('f_')).map(f => Math.round((Number(f.slice(2, 7)) || 1) * frameStep));
    return { dir: work, src, audio, wavs, interval: frameStep, times,
      audioTruncated: dur > listenSec, frames: files };
  }

  if (full) {
    // Полный режим для спорных роликов: всё видео + кадры по нему.
    src = path.join(work, 'src.mp4');
    progress('download');
    await ytFetch('https://youtu.be/' + id, {
      format: YT_FORMAT,
      mergeOutputFormat: 'mp4',
      output: src,
      ffmpegLocation: path.dirname(ffmpeg()),
      noPlaylist: true, noWarnings: true, concurrentFragments: 8,
    }, { timeout: 120000, maxBuffer: 32 * 1024 * 1024 }, progress);
    if (!fs.existsSync(src)) {
      const alt = fs.readdirSync(work).find(f => /^src\./.test(f));
      if (!alt) throw new Error('не удалось скачать ролик');
      fs.renameSync(path.join(work, alt), src);
    }
  } else if (wantFrames) {
    // Быстрый режим: короткий кусок ролика в 240p — из него берём кадры.
    // Раньше смотрели только четыре превью 120×90: они мелкие, и откровенный
    // контент в начале ролика попадал мимо. Теперь кадры нормального
    // разрешения, а превью добавляют точки по всему ролику.
    progress('download');
    const section = dur > 0 ? Math.min(60, Math.max(30, Math.ceil(dur))) : 60;
    const step = Math.max(5, Math.round(section / 10));
    frameStep = step;
    let got = false;
    const fmt = pickFormat(meta, { maxHeight: 240 });
    if (fmt && fmt.url) {
      // Прямая ссылка: ffmpeg тянет только нужные секунды файла.
      try {
        await run(['-nostdin', '-y', '-user_agent', BROWSER_UA, '-ss', '0', '-t', String(section),
          '-i', fmt.url, '-vf', `fps=1/${step},scale=384:-2`, '-q:v', '4',
          path.join(work, 'frames', 'f_%05d.jpg')], { timeout: 90000 });
        got = fs.readdirSync(path.join(work, 'frames')).some(f => f.startsWith('f_'));
      } catch {}
    }
    if (!got) {
      // Запасной путь: скачать ролик целиком (медленнее, но работает всегда).
      const vid = path.join(work, 'vid.mp4');
      await ytFetch('https://youtu.be/' + id, {
        format: YT_FORMAT,
        mergeOutputFormat: 'mp4',
        output: vid,
        ffmpegLocation: path.dirname(ffmpeg()),
        noPlaylist: true, noWarnings: true, concurrentFragments: 8,
        downloadSections: `*0-${section}`,
        forceKeyframesAtCuts: true,
      }, { timeout: 120000, maxBuffer: 32 * 1024 * 1024 }, progress);
      if (!fs.existsSync(vid)) {
        const alt = fs.readdirSync(work).find(f => /^vid\./.test(f));
        if (!alt) throw new Error('не удалось скачать ролик');
        fs.renameSync(path.join(work, alt), vid);
      }
      await run(['-nostdin', '-y', '-i', vid, '-vf', `fps=1/${step},scale=384:-2`, '-q:v', '4',
        path.join(work, 'frames', 'f_%05d.jpg')], { timeout: 60000 });
    }
  }

  if (!full && wantAudio) {
    progress('download');
    const afmt = pickFormat(meta, { audio: true });
    if (afmt && afmt.url) {
      // Как и с кадрами: режем WAV-куски прямо из ссылки — сеть медленная,
      // и полминуты звука через yt-dlp это полминуты ожидания заказа.
      try {
        for (let at = 0; at < listenSec; at += 45) {
          const wav = path.join(work, `audio_${at}.wav`);
          await run(['-nostdin', '-y', '-user_agent', BROWSER_UA, '-ss', String(at), '-t', '50',
            '-i', afmt.url, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav], { timeout: 60000 });
          wavs.push(wav);
        }
      } catch {}
    }
    const okWavs = wavs.length > 0 && wavs.every(w => {
      try { return fs.statSync(w).size > 1000; } catch { return false; }
    });
    if (!okWavs) {
      wavs.length = 0;
      // Запасной путь: скачать звук целиком через yt-dlp.
      const outBase = path.join(work, 'audio.src');
      await ytFetch('https://youtu.be/' + id, {
        format: 'bestaudio[protocol^=http]/bestaudio/best',
        output: outBase,
        ffmpegLocation: path.dirname(ffmpeg()),
        noPlaylist: true, noWarnings: true, concurrentFragments: 8,
        downloadSections: `*0-${listenSec}`,
        forceKeyframesAtCuts: true,
      }, { timeout: 90000, maxBuffer: 16 * 1024 * 1024 }, progress);
      if (fs.existsSync(outBase)) src = outBase;
      else {
        const alt = fs.readdirSync(work).find(f => /^audio\.src\./.test(f));
        if (alt) src = path.join(work, alt);
      }
      if (!src) throw new Error('не удалось скачать звук');
    }
  }

  progress('split');
  if (wantAudio && src) {
    await run(['-nostdin', '-y', '-t', String(listenSec), '-i', src, '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', audio], { timeout: 90000 });
    // Для облачного слуха режем звук на куски в WAV.
    if (nv.enabled() && !wavs.length) {
      for (let at = 0; at < listenSec; at += 45) {
        const wav = path.join(work, `audio_${at}.wav`);
        await run(['-nostdin', '-y', '-f', 'f32le', '-ar', '16000', '-ac', '1', '-i', audio, '-ss', String(at), '-t', '50', '-c:a', 'pcm_s16le', wav], { timeout: 60000 });
        wavs.push(wav);
      }
    }
  }

  let interval = 0;
  const times = [];
  if (full) {
    const maxFrames = 80;
    interval = Math.min(10, Math.max(2.5, dur > 0 ? dur / maxFrames : 3));
    await run(['-nostdin', '-y', '-i', src, '-vf', `fps=1/${interval},scale=384:-2`, '-q:v', '4', path.join(work, 'frames', 'f_%05d.jpg')], { timeout: 90000 });
  } else if (wantFrames) {
    // Превью по всему ролику: середина и четверть ролика.
    await fetchThumbs(id, work);
    interval = dur > 0 ? dur / 4 : 0;
  }
  const files = fs.readdirSync(path.join(work, 'frames')).sort();
  // Время каждого кадра: у кадров из ролика — шаг, у превью — четверти ролика.
  for (const f of files) {
    if (f.startsWith('f_')) {
      const i = Number(f.slice(2, 7)) || 1;
      times.push(Math.round(i * frameStep));
    } else {
      const i = Number(f.slice(2, 7)) || 0;
      times.push(Math.round(dur * (THUMB_AT[i] ?? 0)));
    }
  }
  return {
    dir: work, src, audio, wavs, interval, times,
    audioTruncated: dur > listenSec,
    frames: files
  };
}

// ---------- уши ----------
// Модели грузим один раз на процесс: иначе каждый трек платит 20–40 секунд
// за инициализацию, и проверка выглядит «зависшей».
let _asr = null, _clip = null;

// Модель речи. whisper-tiny быстрый, но на пении путает слова («fox» → «fuck»).
// whisper-small уже скачан локально и слышит заметно точнее. Размер можно
// переопределить: DEEP_ASR_MODEL=whisper-base / whisper-small / whisper-tiny.
const ASR_MODEL = String(process.env.DEEP_ASR_MODEL || 'whisper-small').trim();

async function transcribe(audioPath, wavFiles, meta = {}) {
  // Слух через ключ NVIDIA; локальный whisper остаётся запасным вариантом.
  if (nv.enabled() && wavFiles && wavFiles.length) {
    // Английская (латиница) песня — сначала специализированный Parakeet:
    // на английской речи он точнее reasoning-модели omni. Если он не ответил
    // или вернул пустоту, откатываемся на прежний слух.
    const title = String(meta.title || '');
    const latin = /[A-Za-z]/.test(title) && !/[А-Яа-яЁё]/.test(title);
    if (latin) {
      try {
        const r = await nv.parakeet(wavFiles);
        if (String(r.text || '').trim().length > 20) return r;
      } catch {}
    }
    try { return await nv.transcribe(wavFiles); } catch {}
  }
  const { pipeline, env, modelPath, quant } = require('./transformers.cjs');
  env.cacheDir = MODELS;
  if (!_asr) {
    // Если выбранной модели нет на диске — берём tiny, чтобы не тянуть её
    // с интернета посреди проверки.
    let name = ASR_MODEL;
    if (!fs.existsSync(path.join(MODELS, 'Xenova', name, 'config.json'))) name = 'whisper-tiny';
    _asr = await pipeline('automatic-speech-recognition', modelPath(name), { ...quant });
  }
  const asr = _asr;
  const buf = fs.readFileSync(audioPath);
  const f32 = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  const out = await asr(f32, {
    chunk_length_s: 30,
    stride_length_s: 5,
    return_timestamps: true,
    task: 'transcribe',
  });
  const chunks = Array.isArray(out.chunks) ? out.chunks : [];
  return {
    text: String(out.text || '').trim(),
    chunks: chunks.map(c => ({ from: c.timestamp && c.timestamp[0], to: c.timestamp && c.timestamp[1], text: c.text })).filter(c => c.text),
  };
}

// ---------- глаза ----------
const LABELS = [
  'pornography, explicit nudity, sexual content',
  'gore, blood, injury, dead body',
  'violence, fight, weapon, gun',
  'smoking a cigarette, vape, tobacco',
  'drugs, narcotics, drug use',
  'alcohol, beer, wine, vodka',
  'casino, gambling, slot machine, poker',
  'politics, politician, protest, election',
  'anime music video, cartoon',
  'safe, clean, neutral content',
];
const RISK = {
  'pornography, explicit nudity, sexual content': ['adult', 0.55],
  'gore, blood, injury, dead body': ['violence', 0.55],
  'violence, fight, weapon, gun': ['violence', 0.5],
  'smoking a cigarette, vape, tobacco': ['smoking', 0.45],
  'drugs, narcotics, drug use': ['drugs', 0.45],
  'alcohol, beer, wine, vodka': ['alcohol', 0.45],
  'casino, gambling, slot machine, poker': ['gambling', 0.45],
  'politics, politician, protest, election': ['politics', 0.5],
};

async function look(framesDir, files, onFrame = () => {}, interval = 3) {
  const { pipeline, env, modelPath, quant } = require('./transformers.cjs');
  env.cacheDir = MODELS;
  if (!_clip) _clip = await pipeline('zero-shot-image-classification', modelPath('clip-vit-base-patch32'), { ...quant });
  const clip = _clip;
  const hits = {};
  const perFrame = [];
  for (let i = 0; i < files.length; i++) {
    const file = path.join(framesDir, files[i]);
    let scores;
    try { scores = await clip(file, LABELS); } catch { continue; }
    const top = scores.slice().sort((a, b) => b.score - a.score)[0];
    const row = { t: Math.round(i * interval), top: top.label, score: Number(top.score.toFixed(3)) };
    perFrame.push(row);
    onFrame(i + 1, files.length);
    for (const s of scores) {
      const r = RISK[s.label];
      if (!r) continue;
      const [cat, min] = r;
      if (s.score >= min) {
        hits[cat] = hits[cat] || [];
        hits[cat].push({ t: Math.round(i * interval), score: Number(s.score.toFixed(3)) });
      }
    }
  }
  // Оставляем до 5 самых уверенных кадров на категорию.
  for (const cat of Object.keys(hits)) {
    hits[cat] = hits[cat].sort((a, b) => b.score - a.score).slice(0, 5);
  }
  return { hits, frames: perFrame.length, sample: perFrame.slice(0, 5) };
}

// ---------- интернет: реальный поиск по названию/каналу/словам из песни ----------
// Рекламные домены из выдачи Bing не имеют отношения к проверяемому ролику.
const WEB_JUNK = /(xhamster|xvideos|pornhub|redtube|youporn|chaturbate|tube8|onlyfans|sponsored|advertisement)/i;

// Чистим уже сохранённые отчёты: раньше «18+» из рекламы превращалось в adult.
function sanitizeWeb(webFlags = {}, web = []) {
  const goodWeb = (Array.isArray(web) ? web : []).filter(x =>
    !WEB_JUNK.test(String(x && x.snippet || '')) && !/18\s*\+/.test(String(x && x.match || '')));
  const flags = {};
  for (const [cat, list] of Object.entries(webFlags || {})) {
    const kept = (Array.isArray(list) ? list : [list]).filter(v => {
      const s = String(v && typeof v === 'object' ? (v.snippet || v.match || '') : v);
      return !WEB_JUNK.test(s) && !/18\s*\+/.test(s);
    });
    if (kept.length) flags[cat] = kept;
  }
  return { webFlags: flags, web: goodWeb };
}

async function webSearch(meta, heard, artist = '') {
  const clean = s => String(s || '').replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ').trim();
  // «18+» убрано намеренно: в выдаче Bing это почти всегда реклама порносайтов,
  // не имеющая отношения к ролику. Возраст из названия ловит scan(meta).
  const risky = /(лолит|лол[ьи]ш|лоли|lolita|hentai|хентай|порно|несовершеннолет|underage|shota|шот[аи]|инцест|banned in russia|запрещ[её]н в россии|extremis|террор|нацист|nazi)/gi;
  const stopWords = new Set(['music', 'video', 'cover', 'official', 'opening', 'опенинг', 'клип', 'with', 'from', 'that', 'this', 'https', 'www', 'com']);
  const lyric = String(heard || '').split(/[.!?]/).map(s => s.trim()).filter(s => s.length > 12);
  // Раньше было два запроса подряд. Теперь пять параллельных, и время
  // проверки почти не выросло, а шанс найти скандал/about ban выше.
  const queries = [
    `${meta.title || ''} ${meta.channel || ''}`.trim(),
    String(meta.title || '').trim(),
    String(meta.channel || '').trim(),
    lyric.slice(0, 2).join(' '),
    artist ? `${artist} banned in Russia` : ''
  ].filter(q => q && q.length > 4).slice(0, 5);
  const found = [];
  await Promise.all(queries.map(async q => {
    try {
      const r = await fetch('https://www.bing.com/search?q=' + encodeURIComponent(q), {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36' },
        signal: AbortSignal.timeout(8000)
      });
      if (!r.ok) return;
      let text = clean(await r.text());
      // Bing эхо-повторяет сам запрос в строке поиска — убираем его, иначе
      // слово «18+» из названия ложно сработает как находка.
      const qn = q.toLowerCase().replace(/\s+/g, ' ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      text = text.replace(new RegExp(qn, 'gi'), ' ');
      // Матч должен быть про ЭТОТ ролик: в сниппете встречается хотя бы одно
      // отличительное слово из запроса, иначе это реклама/посторонний сайт.
      const tokens = (q.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || [])
        .filter(t => !stopWords.has(t));
      for (const m of text.matchAll(risky)) {
        const at = m.index;
        if (at < 150) continue;              // Bing эхо-повторяет запрос в шапке
        const snippet = text.slice(Math.max(0, at - 100), at + 140).slice(0, 240);
        if (WEB_JUNK.test(snippet)) continue; // реклама порносайтов — мусор
        const low = snippet.toLowerCase();
        if (tokens.length && !tokens.some(t => low.includes(t))) continue;
        const cat = /(banned|запрещ|extremis|террор|нацист|nazi)/i.test(m[0]) ? 'extremism' : 'adult';
        found.push({ query: q.slice(0, 90), match: m[0], cat, snippet });
        break;                               // один сигнал на запрос достаточно
      }
    } catch {}
  }));
  const seen = new Set();
  return found.filter(x => {
    const k = (x.match + '|' + x.snippet).slice(0, 60);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).slice(0, 3);
}

// ---------- текст песни ----------
// Официальный клип часто публикует текст песни прямо в описании:
// «Lyrics\n\nOnce upon a time, everything was alright…». Такие слова —
// содержание трека, а не нарушение, поэтому вырезаем блок текста из
// метаданных и считаем его текстом песни (его слова только попадают в отчёт).
const LYRICS_MARK = /^[ \t>*_~-]*(lyrics?|текст(?: песни| трека)?|verse|words|стихи)[ \t]*:?[ \t]*$/i;

function splitLyrics(description) {
  const desc = String(description || '');
  if (!desc) return { head: '', lyrics: '' };
  const lines = desc.split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < Math.min(lines.length, 60); i++) {
    if (LYRICS_MARK.test(lines[i])) { start = i; break; }
  }
  if (start < 0) return { head: desc, lyrics: '' };
  // Конец текста песни — первая служебная строка: соцсети, ссылки, хештеги.
  const tail = lines.slice(start + 1);
  let end = tail.length;
  for (let i = 0; i < tail.length; i++) {
    const l = tail[i].trim();
    if (!l) continue;
    if (/^(#|▶|follow\b|подпиш)/i.test(l) || l.includes('▶') || /^https?:\/\//i.test(l)) { end = i; break; }
  }
  return { head: lines.slice(0, start).join('\n'), lyrics: tail.slice(0, end).join('\n') };
}

// Официальный текст из lyrics.ovh — точные слова вместо «на слух». Это
// страхует от мисхёров распознавания речи («fox» → «fuck»).
function titleCandidates(meta) {
  const out = [];
  const push = (artist, song) => {
    artist = String(artist || '').replace(/\s*-\s*Topic$/i, '').trim();
    song = String(song || '').trim();
    if (artist.length > 1 && song.length > 1) out.push([artist, song]);
  };
  const uploader = meta.artist || meta.creator || meta.uploader || meta.channel || '';
  if (meta.track) push(uploader, meta.track);
  const raw = String(meta.title || '')
    .replace(/\((?:[^)]*)\)|\[[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ').trim();
  const m = raw.match(/^(.{1,60}?)\s+[-–—]\s+(.{1,80})$/);
  if (m) push(m[1], m[2]);
  push(uploader, raw);
  return out;
}

async function fetchLyrics(meta) {
  for (const [artist, song] of titleCandidates(meta).slice(0, 4)) {
    try {
      const r = await fetch('https://api.lyrics.ovh/v1/' +
        encodeURIComponent(artist) + '/' + encodeURIComponent(song),
        { signal: AbortSignal.timeout(6000) });
      if (!r.ok) continue;
      const j = await r.json();
      const lyrics = String(j.lyrics || '').replace(/\r/g, '').trim();
      if (lyrics.length < 200) continue;
      // Текст должен быть про этот трек: хотя бы одно слово названия в нём есть.
      const tokens = song.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || [];
      if (tokens.length && !tokens.some(t => lyrics.toLowerCase().includes(t))) continue;
      return lyrics.slice(0, 5000);
    } catch {}
  }
  return '';
}

// ---------- интернет ----------
// Статья Википедии имеет отношение к ролику только если в её заголовке есть
// отличительное слово из запроса. Иначе поиск по «Eggman and Gerald Dance Off»
// находил статью «The Order (white supremacist group)» и бот блокировал клип.
const TITLE_STOP = new Set(['the', 'and', 'of', 'a', 'in', 'on', 'with', 'for', 'to', 'group', 'topic', 'official', 'music', 'video']);
function titleRelated(title, query) {
  const words = s => new Set(String(s || '').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ').split(/\s+/).filter(w => w.length > 2 && !TITLE_STOP.has(w)));
  const A = words(title), B = words(query);
  if (!A.size || !B.size) return false;
  return [...A].some(w => B.has(w));
}

async function internet(meta, name) {
  const author = String(name || meta.channel || '').replace(/\s*-\s*Topic$/i, '').trim();
  if (author.length < 3) return null;
  try {
    const u = 'https://en.wikipedia.org/w/api.php?action=query&format=json&prop=extracts&exintro=1&explaintext=1'
      + '&redirects=1&generator=search&gsrlimit=1&gsrsearch=' + encodeURIComponent(author);
    const r = await fetch(u, { headers: { 'User-Agent': '4555-deep-check/1.0' }, signal: AbortSignal.timeout(7000) });
    if (!r.ok) return null;
    const d = await r.json();
    const p = Object.values((d.query && d.query.pages) || {})[0];
    if (!p || !p.extract || p.extract.length < 40) return null;
    const risky = titleRelated(p.title, author)
      && /controvers|banned|censor|lawsuit|infringement|racist|extremis|nazi|explicit/i.test(p.extract);
    return { title: p.title, risky, snippet: p.extract.slice(0, 240), query: author };
  } catch { return null; }
}

// Глаза: облако NVIDIA. Модель иногда отвечает десятки секунд — ставим
// жёсткий лимит, после которого смотрим локальным CLIP, чтобы заказ не ждал.
async function lookFrames(pre, meta, desc, disabled, onProgress) {
  let seen = null;
  // NVIDIA отвечает 15–30 секунд. Старый лимит 12 с почти всегда
  // обрывал облако, и проверка падала в резервный CLIP — он шумит и
  // часто давал ложные «наркотики/насилие». Даём облаку закончить.
  const cap = Math.max(8000, Number(process.env.DEEP_EYES_TIMEOUT || 75) * 1000);
  try {
    if (!nv.enabled()) throw new Error('нет ключа');
    seen = await Promise.race([
      nv.look(path.join(pre.dir, 'frames'), pre.frames, pre.interval,
        (i, total) => onProgress('eyes', i, total), disabled,
        { title: meta.title, channel: meta.channel, description: desc.head }, pre.times),
      new Promise((_, rej) => setTimeout(() => rej(new Error('NVIDIA vision timeout')), cap))
    ]);
    // Облако могло вернуть ошибку по части batch-ей — раньше она молча
    // превращалась в «чистые кадры». Такой ответ не считаем проверкой.
    if (seen.error) throw new Error(seen.error);
    if (!seen.frames) throw new Error('облако не вернуло кадры');
  } catch (e) {
    const msg = String(e && e.message || e).slice(0, 300);
    console.error('[eyes] NVIDIA недоступен: ' + msg + ' — локальный CLIP');
    seen = await look(path.join(pre.dir, 'frames'), pre.frames,
      (i, total) => onProgress('eyes', i, total), pre.interval);
    seen = { ...seen, fallback: 'clip', visionError: msg };
  }
  return seen;
}

async function check(id, onProgress = () => {}, force = false, workDir = null, options = {}) {
  const started = Date.now();
  // Фильтры владельца канала: что бот не считает нарушением.
  const disabled = modCats.normalizeDisabled(options.disabled);
  // TikTok и файл проверяются по локальному файлу: кэш по youtube-id здесь
  // недействителен, иначе одна TikTok-ссылка или чужой файл мог получить
  // вердикт другого ролика.
  const generic = !!options.localFile;
  // Уже проверяли этот ролик недавно — отдаём готовый вердикт мгновенно.
  // При явной перепроверке кэш игнорируем.
  if (!generic) try {
    const prev = JSON.parse(fs.readFileSync(path.join(WORK, id, 'result.json'), 'utf8'));
    const age = Date.now() - fs.statSync(path.join(WORK, id, 'result.json')).mtimeMs;
    if (!force && prev && prev.verdict && age < 12 * 3600e3) {
      // Правила модерации меняются. Пересчитываем вердикт по свежим правилам
      // из уже сохранённых флагов — без повторной семиминутной проверки.
      const clean = sanitizeWeb(prev.webFlags || {}, prev.web || []);
      const oldNet = prev.internet || null;
      // Старые отчёты без поля query пересчитываем по названию ролика и
      // каналу: статья «The Order (white supremacist group)» к ролику про
      // Sonic не относится и больше не отправляет трек на проверку.
      const net = oldNet ? {
        ...oldNet,
        risky: titleRelated(oldNet.title, oldNet.query || `${prev.channel || ''} ${prev.title || ''}`)
          && /controvers|banned|censor|lawsuit|infringement|racist|extremis|nazi|explicit/i.test(oldNet.snippet || '')
      } : null;
      // Старые отчёты держали текст песни вместе с метаданными. Разделяем их:
      // слова из песни — содержание трека, а не нарушение канала. Полный
      // текст добираем по сети, если в отчёте сохранился только отрывок.
      let metaFlags = prev.textFlags || {};
      let lyricFlags = prev.lyricFlags || null;
      let descText = prev.description || '';
      let tags = [];
      let fetched = false;
      // У старых отчётов описания нет, а в нём может лежать текст песни.
      // Забираем метаданные ролика, чтобы починить и такой отчёт.
      if (!descText && Object.keys(metaFlags).length) {
        try {
          const meta2 = await ytFetch('https://youtu.be/' + id, {
            dumpSingleJson: true, skipDownload: true, noWarnings: true, noPlaylist: true,
          }, { timeout: 30000, maxBuffer: 32 * 1024 * 1024 });
          descText = String(meta2.description || '');
          tags = Array.isArray(meta2.tags) ? meta2.tags : [];
          fetched = true;
        } catch {}
      }
      // Описание тоже могло содержать текст песни — вырезаем его оттуда.
      const prevDesc = splitLyrics(descText);
      if (!lyricFlags) {
        let full = [prev.lyricsText || prev.lyricsSample || '', prevDesc.lyrics].filter(Boolean).join('\n');
        if (prev.lyricsFound) {
          const fresh = await fetchLyrics({
            title: prev.title, channel: prev.channel,
            artist: prev.artist, uploader: prev.uploader, track: prev.track
          }).catch(() => '');
          if (fresh && fresh.length > (prev.lyricsText || '').length) {
            full = [fresh, prevDesc.lyrics].filter(Boolean).join('\n');
          }
        }
        lyricFlags = scan(full);
        if (fetched) {
          // Метаданные пересчитываем по нынешним правилам — точно.
          metaFlags = scan(`${prev.title} ${prevDesc.head} ${tags.join(' ')}`);
        } else {
          // Старые флаги: вычитаем слова, которые пришли из текста песни.
          const titleLow = String(prev.title || '').toLowerCase();
          const rest = {};
          for (const [cat, words] of Object.entries(metaFlags)) {
            const arr = (Array.isArray(words) ? words : [words]).filter(w =>
              !(lyricFlags[cat] || []).includes(w) || titleLow.includes(String(w).toLowerCase()));
            if (arr.length) rest[cat] = arr;
          }
          metaFlags = rest;
        }
      }
      // Старый отчёт мог быть сделан до появления разбора ролика. Достаём
      // профиль из сохранённых полей: это бесплатно и не ходит в сеть.
      const cachedProfile = prev.profile || musicProfile({
        title: prev.title, channel: prev.channel, description: prev.description || '',
        duration: prev.duration, tags: prev.tags || []
      }, { lyricsText: prev.lyricsText || prev.lyricsSample || '' });
      const isSong = !!(prev.lyricsFound && cachedProfile.isMusic !== false);
      const re = mergeFlags({
        textFlags: metaFlags, lyricFlags, audioFlags: prev.audioFlags || {},
        webFlags: clean.webFlags, aiFlags: prev.aiFlags || {},
        frameFlags: prev.frameFlags || {}, net,
        heardText: prev.heard || '', disabled, isSong,
        context: { title: prev.title, description: prevDesc.head }
      });
      if (re.verdict !== prev.verdict ||
          JSON.stringify(re.reasons) !== JSON.stringify(prev.reasons) ||
          JSON.stringify(re.demoted || []) !== JSON.stringify(prev.demoted || []) ||
          JSON.stringify(clean.webFlags) !== JSON.stringify(prev.webFlags || {}) ||
          JSON.stringify(clean.web) !== JSON.stringify(prev.web || []) ||
          JSON.stringify(metaFlags) !== JSON.stringify(prev.textFlags || {}) ||
          prev.description !== prevDesc.head) {
        Object.assign(prev, {
          verdict: re.verdict, reasons: re.reasons, demoted: re.demoted,
          textFlags: metaFlags, lyricFlags,
          description: prevDesc.head.slice(0, 1500),
          webFlags: clean.webFlags, web: clean.web, policy: 3,
          profile: cachedProfile
        });
        fs.writeFileSync(path.join(WORK, id, 'result.json'), JSON.stringify(prev, null, 2));
      }
      onProgress('cached');
      return { ...prev, cached: true, tookSec: 0 };
    }
  } catch {}
  const timings = {};
  const timed = async (name, fn) => {
    const s = Date.now();
    try { return await fn(); } finally { timings[name] = Math.round((Date.now() - s) / 1000); }
  };
  const meta = generic
    ? (options.meta || { title: options.fileName || id, duration: 0, description: '', tags: [] })
    : await ytFetch('https://youtu.be/' + id, {
      dumpSingleJson: true, skipDownload: true, noWarnings: true, noPlaylist: true,
    }, { timeout: 45000, maxBuffer: 32 * 1024 * 1024 }, onProgress);
  // Сначала дешёвый разбор метаданных: что это за ролик. Текст песни ищем
  // только у музыки с вокалом — инструменталу и подкасту это не нужно.
  const baseProfile = musicProfile(meta, { duration: meta.duration });
  const plan = checkPlan(baseProfile, { confidentNonMusic: baseProfile.confidence >= 0.6 });
  // Официальный текст песни — точные слова вместо «на слух».
  const lyrics = !generic && plan.lyrics ? await fetchLyrics(meta).catch(() => '') : '';
  // Текст песни может быть и в описании ролика — вырезаем его оттуда.
  const desc = splitLyrics(meta.description);
  const lyricText = !generic && plan.lyrics ? [lyrics, desc.lyrics].filter(Boolean).join('\n') : '';
  // Уточняем профиль уже с найденным текстом: наличие текста — сильный признак.
  const profile = musicProfile(meta, { lyricsText: lyricText, duration: meta.duration });
  profile.channel = meta.channel || meta.uploader || '';
  // ---- Шаг 1: кадры, глаза, метаданные, интернет ----
  // Звук не качаем сразу: слова трека канал не заблокируют, а звук стоит
  // полминуты. Скачиваем его только если по кадрам и метаданным есть
  // подозрение — тогда проверка идёт в два захода.
  const pre = await timed('download', () => prepare(id, meta, onProgress, workDir,
    { audio: false, localFile: options.localFile }));
  onProgress('verify');
  // Чисто аудио: смотреть нечего, но звук и текст проверяются как обычно.
  const seen = generic && !pre.frames.length
    ? { frames: 0, hits: {}, model: 'none', interval: 0, times: [] }
    : await timed('eyes', () => lookFrames(pre, meta, desc, disabled, onProgress));
  // Разрешённые владельцем категории выкидываем из кадров в любом случае.
  for (const cat of disabled) if (seen && seen.hits) delete seen.hits[cat];
  onProgress('internet');
  // Раньше смотрели только канал, и то один раз. Теперь параллельно
  // проверяем канал и название, плюс исполнителя, найденного по тексту песни.
  const [netAuthor, netTitle] = await timed('internet', () => Promise.all([
    internet(meta),
    meta.title && meta.title.length > 6 ? internet(meta, meta.title) : Promise.resolve(null)
  ]));
  // Метаданные ролика и текст песни — разные вещи. Метаданные (название,
  // описание, теги) характеризуют сам ролик, текст песни — её содержание.
  // Раньше они сканировались вместе, и любой рэп с матом или песня про
  // «blood/kill» отправлялась на ручную проверку.
  const textFlags = scan(`${meta.title} ${desc.head} ${(meta.tags || []).join(' ')}`);
  const lyricFlags = plan.lyrics ? scan(lyricText) : {};
  const checks = [netAuthor, netTitle].filter(Boolean);
  let net = checks.length ? {
    ...(netAuthor || netTitle),
    risky: checks.some(c => c.risky),
    snippet: (checks.find(c => c.risky) || checks[0]).snippet,
    crossChecks: checks.map(c => ({ title: c.title, risky: c.risky })).slice(0, 3)
  } : null;

  // Доверие каналу из собственной истории: если он много раз проверялся
  // чисто, интернет-поиск по нему можно пропустить. Глаза и звук — никогда.
  const trust = learn.trustOf(meta.channel || meta.uploader);
  onProgress('web');
  const needWeb = plan.web && !trust.skipWeb;
  const web = needWeb ? await timed('web', () => webSearch(meta, '', '')) : [];
  const webFlags = {};
  for (const w of web) {
    const cat = w.cat === 'extremism' ? 'extremism' : 'adult';
    (webFlags[cat] = webFlags[cat] || []).push(`интернет: ${w.match} — «${w.snippet}»`);
  }
  // Предварительный вердикт: кадры, метаданные, интернет. Если всё чисто —
  // трек проходит без звука, и проверка занимает вдвое меньше времени.
  const first = mergeFlags({
    textFlags, lyricFlags, audioFlags: {}, webFlags, aiFlags: {},
    frameFlags: seen.hits, net, heardText: '', disabled,
    isSong: !!(profile.isMusic && lyricText),
    context: { title: meta.title, description: desc.head }
  });
  // Кадры — это то, что реально попадёт на стрим. Если они чистые, а
  // подозрение только в словах — стоит глянуть звук: он может снять
  // ложное срабатывание. Если кадры themselves нашли нарушение, вердикт
  // уже REVIEW и тратить ещё минуту на звук незачем. Инструменталу и
  // караоке звук не нужен: вокала там нет.
  const frameFlags = Object.keys(first.flags || {}).length &&
    Object.keys(seen.hits || {}).length > 0;
  const suspicious = Object.keys(first.flags || {}).length > 0;
  // У аудио-файла кадров нет — проверяем звук в любом случае.
  const needSound = (generic && !pre.frames.length) || (suspicious && !frameFlags && !!plan.ears);

  // ---- Шаг 2: звук и смысловая проверка ИИ ----
  // Тянутём только когда есть что подтвердить или снять: подозрение в
  // словах, а кадры чистые. Тогда звук может либо подтвердить, либо снять
  // ложное срабатывание.
  let heard = { text: '', chunks: [] };
  let aiFlags = {};
  let guessedArtist = '';
  let audioFlags = {};
  let sound = null;
  let understanding = null;
  const wantInterpret = nv.enabled() && process.env.DEEP_INTERPRET !== '0' &&
    (profile.isMusic || suspicious || !!lyricText);
  const interpretOpts = () => ({
    profile, lyricsText: lyricText, heardText: heard.text,
    snippet: net && (net.snippet || ''), disabled
  });
  if (needSound) {
    onProgress('ears');
    const audio = await timed('download', () => prepare(id, meta, onProgress, workDir,
      { audio: true, frames: false, localFile: options.localFile }));
    heard = await timed('ears', () => transcribe(audio.audio, audio.wavs, meta));
    // Что именно услышали: вокал или инструментал. Если слов почти нет,
    // миссхёр Whisper не должен превращаться в «нарушение».
    sound = audioProfile(heard.text, meta.duration, profile);
    audioFlags = sound.trustTranscript ? scan(heard.text) : {};
    if (String(heard.text || '').length > 40) {
      try { guessedArtist = await nv.identifyArtist(meta.title, meta.channel, heard.text) || ''; } catch {}
    }
    if (guessedArtist) {
      const netArtist = await timed('internetArtist', () => internet(meta, guessedArtist));
      if (netArtist) {
        net = {
          ...net,
          risky: !!(net && net.risky) || netArtist.risky,
          snippet: (netArtist.risky ? netArtist.snippet : (net && net.snippet) || netArtist.snippet),
          crossChecks: [...((net && net.crossChecks) || []), { title: netArtist.title, risky: netArtist.risky }].slice(0, 3),
          guessedArtist
        };
      }
    }
    // Смысловой разбор ИИ: сначала «что это», потом «есть ли нарушение».
    if (wantInterpret) {
      try { understanding = await nv.interpret(meta, interpretOpts()); } catch {}
    }
    if (understanding && understanding.flags) aiFlags = understanding.flags;
    for (const cat of disabled) delete aiFlags[cat];
  } else if (wantInterpret) {
    // Звук не понадобился — всё равно просим ИИ понять ролик по метаданным
    // и найденному тексту. Это и есть «понимание текста», а не поиск слов.
    try { understanding = await nv.interpret(meta, interpretOpts()); } catch {}
    if (understanding && understanding.flags) aiFlags = understanding.flags;
    for (const cat of disabled) delete aiFlags[cat];
  }
  // ИИ может уточнить тип ролика, если метаданные противоречивы. Уверенное
  // «это подкаст/геймплей» выключает поиск текста песни, уверенное «это
  // музыка» — наоборот, включает. Финальное слово всё равно за флагами.
  if (understanding) {
    const conf = Number(understanding.confidence) || 0;
    if (understanding.isMusic === false && profile.confidence < 0.7 && conf >= 0.6) {
      profile.isMusic = false;
      profile.kind = understanding.kind || 'other';
      profile.needsLyrics = false;
      profile.needsEars = false;
      profile.aiOverride = true;
    } else if (understanding.isMusic === true && !profile.isMusic && conf >= 0.6) {
      profile.isMusic = true;
      if (!profile.kind || profile.kind === 'other') profile.kind = understanding.kind || 'song';
      profile.needsLyrics = !['instrumental', 'karaoke'].includes(profile.kind);
      profile.needsEars = profile.needsLyrics;
      profile.aiOverride = true;
    }
  }
  onProgress('finish');
  const merged = mergeFlags({
    textFlags, lyricFlags, audioFlags, webFlags, aiFlags, frameFlags: seen.hits,
    net, heardText: heard.text, disabled,
    isSong: !!(profile.isMusic && lyricText),
    context: { title: meta.title, description: desc.head }
  });
  const { flags, reasons, verdict, demoted } = merged;
  if (sound && !sound.hasVocals && heard.text) {
    demoted.push({
      cat: 'audio', words: [], why: sound.reason + ' — слова из расшифровки не считаем содержанием трека'
    });
  }
  if (learn) {
    try {
      learn.record({
        youtubeId: id, channel: meta.channel || meta.uploader,
        profile, verdict, reasons
      });
    } catch {}
  }

  const out = {
    id, title: meta.title, channel: meta.channel, duration: meta.duration,
    ageLimit: meta.age_limit, availability: meta.availability,
    heard: heard.text.slice(0, 600),
    transcriptChunks: heard.chunks.length,
    lyricsFound: !!lyricText,
    lyricsSample: lyricText ? lyricText.slice(0, 400) : '',
    lyricsText: lyricText ? lyricText.slice(0, 2000) : '',
    description: desc.head.slice(0, 1500),
    frames: seen.frames,
    eyes: seen.model || 'clip', fallback: seen.fallback || '', visionError: seen.visionError || '',
    textFlags, lyricFlags, audioFlags, webFlags, aiFlags, frameFlags: seen.hits,
    demoted, policy: 3,
    internet: net, web, webSkipped: !needWeb,
    profile, plan,
    understanding: understanding ? {
      isMusic: understanding.isMusic, kind: understanding.kind,
      language: understanding.language, genres: understanding.genres,
      confidence: understanding.confidence, summary: understanding.summary,
      skipReason: understanding.skipReason
    } : null,
    sound,
    reasons, verdict,
    timings,
    tookSec: Math.round((Date.now() - started) / 1000),
  };
  try {
    fs.mkdirSync(path.join(WORK, id), { recursive: true });
    fs.writeFileSync(path.join(WORK, id, 'result.json'), JSON.stringify(out, null, 2));
  } catch {}
  // Видео/кадры/звук больше не нужны — оставляем только отчёт.
  try {
    fs.rmSync(path.join(pre.dir, 'frames'), { recursive: true, force: true });
    fs.rmSync(pre.src, { force: true });
    fs.rmSync(pre.audio, { force: true });
    fs.rmSync(path.join(pre.dir, 'vid.mp4'), { force: true });
    for (const w of pre.wavs || []) fs.rmSync(w, { force: true });
    // Звук могли докачать вторым шагом — убираем и его.
    for (const f of fs.readdirSync(pre.dir)) {
      if (/^audio[._]/.test(f)) fs.rmSync(path.join(pre.dir, f), { force: true });
    }
  } catch {}
  return out;
}

// Метаданные и файл не-YouTube источника (TikTok): yt-dlp умеет и то, и другое.
async function sourceMeta(url) {
  return ytFetch(String(url || ''), {
    dumpSingleJson: true, skipDownload: true, noWarnings: true, noPlaylist: true
  }, { timeout: 45000, maxBuffer: 32 * 1024 * 1024 });
}

async function downloadSource(url, dest) {
  await ytFetch(String(url || ''), {
    // TikTok и другие площадки отдают HEVC — Chromium в OBS его не играет
    // (чёрный экран), поэтому сначала просим H.264, к лучшему формату
    // возвращаемся только если H.264 у площадки нет.
    format: 'best[height<=720][ext=mp4][vcodec^=avc1]/best[height<=720][ext=mp4]/best[height<=720]/best',
    mergeOutputFormat: 'mp4', output: dest,
    ffmpegLocation: path.dirname(ffmpeg()),
    noPlaylist: true, noWarnings: true, concurrentFragments: 4
  }, { timeout: 180000, maxBuffer: 32 * 1024 * 1024 });
  if (fs.existsSync(dest)) return dest;
  const alt = fs.readdirSync(path.dirname(dest)).find(f => path.basename(f).startsWith(path.basename(dest) + '.'));
  if (alt) { fs.renameSync(path.join(path.dirname(dest), alt), dest); return dest; }
  throw new Error('не удалось скачать источник');
}

// H.265/HEVC и прочие «экзотические» кодеки Chromium в OBS не показывает —
// вместо картинки чёрный прямоугольник. Перегоняем видео в гарантированно
// поддерживаемый H.264. Звук не трогаем. Если транскод не удался, caller
// зальёт исходник как есть (пусть лучше запись, чем никакой обработки).
async function transcodeToH264(src, dest) {
  await run(['-y', '-i', src,
    '-map', '0:v:0', '-map', '0:a?',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', dest],
    { timeout: 300000 });
  if (!fs.existsSync(dest) || fs.statSync(dest).size < 1024)
    throw new Error('транскод не создал файл');
  return dest;
}

// Прогрев: заранее поднять модель речи, чтобы первый трек не ждал загрузки.
async function warm() {
  const { pipeline, env, modelPath, quant } = require('./transformers.cjs');
  env.cacheDir = MODELS;
  if (!_asr) {
    let name = ASR_MODEL;
    if (!fs.existsSync(path.join(MODELS, 'Xenova', name, 'config.json'))) name = 'whisper-tiny';
    _asr = await pipeline('automatic-speech-recognition', modelPath(name), { ...quant });
  }
}

module.exports = {
  check, warm, sourceMeta, downloadSource, transcodeToH264, webSearch, scan, translit, profanityHits, mergeFlags, sanitizeWeb,
  fetchLyrics, titleCandidates, titleRelated, splitLyrics,
  musicProfile, audioProfile, checkPlan
};

if (require.main === module) {
  const id = process.argv[2];
  if (!id) { console.log('usage: node tools/deep-check.cjs <youtubeId>'); process.exit(1); }
  check(id).then(out => {
    console.log(JSON.stringify(out, null, 2));
    process.exit(0);
  }).catch(e => {
    console.error(JSON.stringify({ error: e.message.slice(0, 500) }));
    process.exit(1);
  });
}
