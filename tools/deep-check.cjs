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

function scan(text) {
  const source = String(text || '').toLowerCase();
  const low = source + ' ' + translit(source);
  const out = {};
  for (const [cat, words] of Object.entries(CATS)) {
    const hits = [];
    for (const w of words) {
      // Для мата ищем по основе: «жоп» ловит жопа/жопки/жопкой и т.п.
      const stem = cat === 'profanity' && w.length >= 3;
      const re = new RegExp('(?<![\\p{L}])' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + (stem ? '' : '(?![\\p{L}])'), 'u');
      if (re.test(low)) hits.push(w);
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
    const stem = w.length >= 3;
    const re = new RegExp('(?<![\\p{L}])' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + (stem ? '' : '(?![\\p{L}])'), 'gu');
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

// Собирает итоговый вердикт. Правило простое: всё, что нашли ИИ/глаза/интернет
// или метаданные, остаётся блокирующим. Одиночная брань из расшифровки —
// только информация для отчёта, если её не подтвердил второй независимый
// источник или она не повторяется.
function mergeFlags({ textFlags = {}, audioFlags = {}, webFlags = {}, aiFlags = {}, frameFlags = {}, net = null, heardText = '', disabled = [] } = {}) {
  const flags = {};
  const add = (cat, v) => {
    if (!v || (Array.isArray(v) && !v.length)) return;
    (flags[cat] = flags[cat] || []).push(...(Array.isArray(v) ? v : [v]));
  };
  const addAll = src => {
    for (const [cat, v] of Object.entries(src || {})) add(cat, v);
  };

  if (net && net.risky) add('adult', { why: `статья Википедии: ${net.title}` });
  // Метаданные, интернет, ИИ и кадры — сильные сигналы, оставляем как есть.
  for (const src of [textFlags, webFlags, aiFlags, frameFlags]) addAll(src);
  // Из расшифровки берём всё, кроме брани: брань решаем отдельно ниже.
  for (const [cat, v] of Object.entries(audioFlags || {})) {
    if (cat !== 'profanity') add(cat, v);
  }

  const demoted = [];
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
  if (audioProf.length) {
    const hits = profanityHits(heardText);
    // Считаем уникальные слова, а не количество повторов. Whisper на песнях
    // часто слышит «fuck» вместо «fox» в повторяющемся припеве — один и тот
    // же мисхёр не должен превращаться в «повторяющуюся брань».
    const distinct = new Set(hits).size;
    const confirmed = !!(textFlags.profanity || aiFlags.profanity || aiFlags.hate ||
      webFlags.adult || webFlags.extremism || (net && net.risky));
    // Два разных матерных слова в тексте — уже не случайность. Одно слово,
    // даже повторённое в припеве, без подтверждения не блокирует.
    const repeated = distinct >= 2;
    const severe = audioProf.some(w => SEVERE_PROFANITY.has(w));
    if (confirmed || repeated || severe) add('profanity', audioProf);
    else demoted.push({
      cat: 'profanity', words: audioProf,
      why: 'брань в расшифровке без подтверждения ИИ/интернета/кадров — не нарушение'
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
// Превью-кадры YouTube: обложка + hq1/hq2/hq3 — это разные кадры из ролика
// (0%, 25%, 50%, 75%). Дают картинку без скачивания всего видео.
async function fetchThumbs(id, work) {
  const names = ['hqdefault', 'hq1', 'hq2', 'hq3', 'maxresdefault'];
  const got = [];
  await Promise.all(names.map(async n => {
    try {
      const r = await fetch(`https://i.ytimg.com/vi/${id}/${n}.jpg`, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 3000) return;
      got.push({ n, buf });
    } catch {}
  }));
  got.sort((a, b) => names.indexOf(a.n) - names.indexOf(b.n));
  got.forEach((x, i) => {
    fs.writeFileSync(path.join(work, 'frames', `f_${String(i + 1).padStart(5, '0')}.jpg`), x.buf);
  });
  return got.length;
}

async function prepare(id, meta, progress = () => {}, dir = null, opts = {}) {
  const duration = Number(meta && meta.duration) || 0;
  const dst = dir || path.join(WORK, id);
  const work = dst;
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(path.join(work, 'frames'), { recursive: true });
  const dur = Math.max(0, duration);
  const full = process.env.DEEP_FULL_SCAN === '1';
  // Звук нужен не всегда: если официальный текст песни найден, содержание
  // уже известно и качать аудио незачем. Это главное ускорение проверки.
  const withAudio = full || opts.audio !== false;
  const listenSec = Math.min(full ? 300 : 45, Math.max(1, Math.ceil(dur) || 45));
  const audio = path.join(work, 'audio.f32');
  let src = '';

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
  } else {
    // Быстрый режим: без видео. Звук качаем только если он реально нужен
    // (нет официального текста песни или включён DEEP_AUDIO=1).
    if (withAudio) {
      progress('download');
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
  const wavs = [];
  if (withAudio) {
    await run(['-nostdin', '-y', '-t', String(listenSec), '-i', src, '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', audio], { timeout: 90000 });
    // Для облачного слуха режем звук на куски в WAV.
    if (nv.enabled()) {
      for (let at = 0; at < listenSec; at += 45) {
        const wav = path.join(work, `audio_${at}.wav`);
        await run(['-nostdin', '-y', '-f', 'f32le', '-ar', '16000', '-ac', '1', '-i', audio, '-ss', String(at), '-t', '50', '-c:a', 'pcm_s16le', wav], { timeout: 60000 });
        wavs.push(wav);
      }
    }
  }

  let interval = 0;
  if (full) {
    const maxFrames = 80;
    interval = Math.min(10, Math.max(2.5, dur > 0 ? dur / maxFrames : 3));
    await run(['-nostdin', '-y', '-i', src, '-vf', `fps=1/${interval},scale=384:-2`, '-q:v', '4', path.join(work, 'frames', 'f_%05d.jpg')], { timeout: 90000 });
  } else {
    await fetchThumbs(id, work);
    // hqdefault=0%, hq1=25%, hq2=50%, hq3=75%.
    interval = dur > 0 ? dur / 4 : 0;
  }
  return {
    dir: work, src, audio, wavs, interval,
    audioTruncated: dur > listenSec,
    frames: fs.readdirSync(path.join(work, 'frames')).sort()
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
  const { pipeline, env, modelPath } = require('./transformers.cjs');
  env.cacheDir = MODELS;
  if (!_asr) {
    // Если выбранной модели нет на диске — берём tiny, чтобы не тянуть её
    // с интернета посреди проверки.
    let name = ASR_MODEL;
    if (!fs.existsSync(path.join(MODELS, 'Xenova', name, 'config.json'))) name = 'whisper-tiny';
    _asr = await pipeline('automatic-speech-recognition', modelPath(name), { quantized: true });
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
  const { pipeline, env, modelPath } = require('./transformers.cjs');
  env.cacheDir = MODELS;
  if (!_clip) _clip = await pipeline('zero-shot-image-classification', modelPath('clip-vit-base-patch32'), { quantized: true });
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
    const risky = /controvers|banned|censor|lawsuit|infringement|racist|extremis|nazi|explicit/i.test(p.extract);
    return { title: p.title, risky, snippet: p.extract.slice(0, 240) };
  } catch { return null; }
}

async function check(id, onProgress = () => {}, force = false, workDir = null, options = {}) {
  const started = Date.now();
  // Фильтры владельца канала: что бот не считает нарушением.
  const disabled = modCats.normalizeDisabled(options.disabled);
  // Уже проверяли этот ролик недавно — отдаём готовый вердикт мгновенно.
  // При явной перепроверке кэш игнорируем.
  try {
    const prev = JSON.parse(fs.readFileSync(path.join(WORK, id, 'result.json'), 'utf8'));
    const age = Date.now() - fs.statSync(path.join(WORK, id, 'result.json')).mtimeMs;
    if (!force && prev && prev.verdict && age < 12 * 3600e3) {
      // Правила модерации меняются. Пересчитываем вердикт по свежим правилам
      // из уже сохранённых флагов — без повторной семиминутной проверки.
      const clean = sanitizeWeb(prev.webFlags || {}, prev.web || []);
      const re = mergeFlags({
        textFlags: prev.textFlags || {}, audioFlags: prev.audioFlags || {},
        webFlags: clean.webFlags, aiFlags: prev.aiFlags || {},
        frameFlags: prev.frameFlags || {}, net: prev.internet || null,
        heardText: prev.heard || '', disabled
      });
      if (re.verdict !== prev.verdict ||
          JSON.stringify(re.reasons) !== JSON.stringify(prev.reasons) ||
          JSON.stringify(re.demoted || []) !== JSON.stringify(prev.demoted || []) ||
          JSON.stringify(clean.webFlags) !== JSON.stringify(prev.webFlags || {}) ||
          JSON.stringify(clean.web) !== JSON.stringify(prev.web || [])) {
        Object.assign(prev, {
          verdict: re.verdict, reasons: re.reasons, demoted: re.demoted,
          webFlags: clean.webFlags, web: clean.web, policy: 3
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
  const meta = await ytFetch('https://youtu.be/' + id, {
    dumpSingleJson: true, skipDownload: true, noWarnings: true, noPlaylist: true,
  }, { timeout: 45000, maxBuffer: 32 * 1024 * 1024 }, onProgress);
  // Официальный текст песни — точные слова вместо «на слух». Если он найден,
  // звук можно вообще не качать: содержание песни уже известно.
  const lyrics = await fetchLyrics(meta).catch(() => '');
  const needAudio = process.env.DEEP_FULL_SCAN === '1' || process.env.DEEP_AUDIO === '1' || !lyrics;
  const pre = await timed('download', () => prepare(id, meta, onProgress, workDir, { audio: needAudio }));
  // Уши и глаза запускаем одновременно — итог по времени = самое долгое.
  onProgress('verify');
  let earsReady = !needAudio;
  const [heard, seen] = await Promise.all([
    needAudio
      ? timed('ears', async () => {
          const r = await transcribe(pre.audio, pre.wavs, meta);
          earsReady = true;
          return r;
        })
      : Promise.resolve({ text: '', chunks: [] }),
    // Глаза: облако NVIDIA. Модель иногда отвечает десятки секунд — ставим
    // жёсткий лимит, после которого смотрим локальным CLIP, чтобы заказ не ждал.
    timed('eyes', async () => {
      let seen = null;
      const cap = Math.max(3000, Number(process.env.DEEP_EYES_TIMEOUT || 12) * 1000);
      try {
        if (!nv.enabled()) throw new Error('нет ключа');
        seen = await Promise.race([
          nv.look(path.join(pre.dir, 'frames'), pre.frames, pre.interval,
            (i, total) => onProgress('eyes', i, total), disabled),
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
      if (!earsReady) onProgress('ears');
      return seen;
    })
  ]);
  // Разрешённые владельцем категории выкидываем из кадров в любом случае.
  for (const cat of disabled) if (seen && seen.hits) delete seen.hits[cat];
  onProgress('internet');
  // Раньше смотрели только канал, и то один раз. Теперь параллельно
  // проверяем канал и название, плюс исполнителя, найденного по тексту песни.
  const [netAuthor, netTitle] = await timed('internet', () => Promise.all([
    internet(meta),
    meta.title && meta.title.length > 6 ? internet(meta, meta.title) : Promise.resolve(null)
  ]));
  const textFlags = scan(`${meta.title} ${meta.description} ${(meta.tags || []).join(' ')} ${lyrics}`);
  const audioFlags = scan(heard.text);
  // Есть ли что-то, кроме брани из расшифровки (её мы и так обычно понижаем).
  // Если всё чисто, не тратим 20–30 секунд на смысловую проверку ИИ и поиск
  // исполнителя — именно они делали проверку «долгой».
  const preliminary = {
    ...textFlags, ...(seen.hits || {}),
    ...Object.fromEntries(Object.entries(audioFlags).filter(([c]) => c !== 'profanity')),
  };
  const worthAi = Object.keys(preliminary).length > 0 || !!(netAuthor && netAuthor.risky) || !!(netTitle && netTitle.risky);
  let guessedArtist = '';
  if (worthAi && String(heard.text || '').length > 40) {
    try { guessedArtist = await nv.identifyArtist(meta.title, meta.channel, heard.text) || ''; } catch {}
  }
  const netArtist = guessedArtist
    ? await timed('internetArtist', () => internet(meta, guessedArtist)) : null;
  const checks = [netAuthor, netTitle, netArtist].filter(Boolean);
  let net = checks.length ? {
    ...(netAuthor || netTitle || netArtist),
    risky: checks.some(c => c.risky),
    snippet: (checks.find(c => c.risky) || checks[0]).snippet,
    crossChecks: checks.map(c => ({ title: c.title, risky: c.risky })).slice(0, 3),
    ...(guessedArtist ? { guessedArtist } : {})
  } : null;

  onProgress('web');
  const web = await timed('web', () => webSearch(meta, heard.text, guessedArtist));
  const webFlags = {};
  for (const w of web) {
    const cat = w.cat === 'extremism' ? 'extremism' : 'adult';
    (webFlags[cat] = webFlags[cat] || []).push(`интернет: ${w.match} — «${w.snippet}»`);
  }
  // Текст тоже прогоняем через ИИ по ключу: локальные словари ловят грубые
  // слова, модель — смысловые нарушения и скандалы в статье об авторе.
  // Для заведомо чистого ролика этот дорогой шаг пропускаем.
  let aiFlags = {};
  if (worthAi || Object.keys(webFlags).length) {
    try {
      aiFlags = await nv.checkText(
        `Метаданные: ${meta.title}. ${meta.channel}. ${meta.description}. ${(meta.tags || []).join(', ')}.\n` +
        `Речь из аудио (это может быть песня — одиночная брань в песне не нарушение): ${heard.text}`,
        net && (net.snippet || ''),
        disabled
      );
    } catch {}
  }
  for (const cat of disabled) delete aiFlags[cat];
  onProgress('finish');
  const merged = mergeFlags({
    textFlags, audioFlags, webFlags, aiFlags, frameFlags: seen.hits,
    net, heardText: heard.text, disabled
  });
  const { flags, reasons, verdict, demoted } = merged;

  const out = {
    id, title: meta.title, channel: meta.channel, duration: meta.duration,
    ageLimit: meta.age_limit, availability: meta.availability,
    heard: heard.text.slice(0, 600),
    transcriptChunks: heard.chunks.length,
    lyricsFound: !!lyrics,
    lyricsSample: lyrics ? lyrics.slice(0, 400) : '',
    frames: seen.frames,
    eyes: seen.model || 'clip', fallback: seen.fallback || '', visionError: seen.visionError || '',
    textFlags, audioFlags, webFlags, aiFlags, frameFlags: seen.hits,
    demoted, policy: 3,
    internet: net, web,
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
    for (const w of pre.wavs || []) fs.rmSync(w, { force: true });
  } catch {}
  return out;
}

// Прогрев: заранее поднять модель речи, чтобы первый трек не ждал загрузки.
async function warm() {
  const { pipeline, env, modelPath } = require('./transformers.cjs');
  env.cacheDir = MODELS;
  if (!_asr) {
    let name = ASR_MODEL;
    if (!fs.existsSync(path.join(MODELS, 'Xenova', name, 'config.json'))) name = 'whisper-tiny';
    _asr = await pipeline('automatic-speech-recognition', modelPath(name), { quantized: true });
  }
}

module.exports = { check, warm, webSearch, scan, translit, profanityHits, mergeFlags, sanitizeWeb, fetchLyrics, titleCandidates };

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
