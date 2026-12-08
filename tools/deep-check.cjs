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
const YT_FORMAT = 'bv*[height<=360]+ba/b[height<=360]/b';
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
  profanity: ['хуй', 'хуя', 'хуё', 'хуе', 'пизд', 'ебат', 'ебан', 'ебать', 'заеба', 'ёбан', 'ёбаный', 'бляд', 'блять', 'сука', 'сукин', 'мудак', 'хуесос', 'пидор', 'педик', 'ахрен', 'охрен', 'жоп', 'ляжк', 'ляшечк', 'мелошк', 'лоляшк', 'сас', 'залуп', 'пипец', 'fuck', 'fucking', 'fucker', 'shit', 'bullshit', 'bitch', 'cunt', 'asshole', 'bastard', 'придурок', 'чмо', 'гнида', 'сучк', 'распут', 'идиот', 'дебил', 'тупой', 'урод'],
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

// ---------- кадры и звук ----------
async function prepare(id, duration, progress = () => {}, dir = null) {
  const dst = dir || path.join(WORK, id);
  const work = dst;
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(path.join(work, 'frames'), { recursive: true });
  const src = path.join(work, 'src.mp4');
  progress('download');
  await ytFetch('https://youtu.be/' + id, {
    // 144p есть не у всех роликов — тогда yt-dlp падал и трек висел.
    format: YT_FORMAT,
    mergeOutputFormat: 'mp4',
    output: src,
    ffmpegLocation: path.dirname(ffmpeg()),
    noPlaylist: true,
    noWarnings: true,
    concurrentFragments: 4,
  }, { timeout: 120000, maxBuffer: 32 * 1024 * 1024 }, progress);
  if (!fs.existsSync(src)) {
    const alt = fs.readdirSync(work).find(f => /^src\./.test(f));
    if (!alt) throw new Error('не удалось скачать ролик');
    fs.renameSync(path.join(work, alt), src);
  }
  progress('split');
  const dur = Math.max(0, Number(duration) || 0);
  const audio = path.join(work, 'audio.f32');
  // Раньше слушали только первые 2 минуты — мат в конце ролика не находили.
  // Теперь до 5 минут, дальше всё равно упираемся в лимит ASR.
  const listenSec = Math.min(300, Math.max(1, Math.ceil(dur) || 120));
  await run(['-nostdin', '-y', '-t', String(listenSec), '-i', src, '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', audio], { timeout: 150000 });
  // Для облачного слуха режем звук на минутные куски в WAV.
  const wavs = [];
  if (nv.enabled()) {
    const secs = listenSec;
    for (let at = 0; at < secs; at += 45) {
      const wav = path.join(work, `audio_${at}.wav`);
      await run(['-nostdin', '-y', '-f', 'f32le', '-ar', '16000', '-ac', '1', '-i', audio, '-ss', String(at), '-t', '50', '-c:a', 'pcm_s16le', wav], { timeout: 60000 });
      wavs.push(wav);
    }
  }
  // Чаще кадры = меньше шанса пропустить короткий кадр с кровью/насилием.
  const interval = Math.min(10, Math.max(2.5, dur > 0 ? dur / 80 : 3));
  await run(['-nostdin', '-y', '-i', src, '-vf', `fps=1/${interval},scale=384:-2`, '-q:v', '4', path.join(work, 'frames', 'f_%05d.jpg')], { timeout: 90000 });
  return {
    dir: work, src, audio, wavs, interval,
    audioTruncated: dur > 120,
    frames: fs.readdirSync(path.join(work, 'frames')).sort()
  };
}

// ---------- уши ----------
// Модели грузим один раз на процесс: иначе каждый трек платит 20–40 секунд
// за инициализацию, и проверка выглядит «зависшей».
let _asr = null, _clip = null;

async function transcribe(audioPath, wavFiles) {
  // Слух через ключ NVIDIA; локальный whisper остаётся запасным вариантом.
  if (nv.enabled() && wavFiles && wavFiles.length) {
    try { return await nv.transcribe(wavFiles); } catch {}
  }
  const { pipeline, env, modelPath } = require('./transformers.cjs');
  env.cacheDir = MODELS;
  if (!_asr) _asr = await pipeline('automatic-speech-recognition', modelPath('whisper-tiny'), { quantized: true });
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
async function webSearch(meta, heard) {
  const clean = s => String(s || '').replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ').trim();
  const risky = /(18\s*\+|лолит|лол[ьи]ш|лоли|lolita|hentai|хентай|порно|несовершеннолет|underage|shota|шот[аи]|инцест)/i;
  const queries = [
    `${meta.title || ''} ${meta.channel || ''}`.trim(),
    String(heard || '').split(/[.!?]/).slice(0, 2).join(' ').trim()
  ].filter(q => q.length > 4).slice(0, 2);
  const found = [];
  for (const q of queries) {
    try {
      const r = await fetch('https://www.bing.com/search?q=' + encodeURIComponent(q), {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36' },
        signal: AbortSignal.timeout(8000)
      });
      if (!r.ok) continue;
      let text = clean(await r.text());
      // Bing эхо-повторяет сам запрос в строке поиска — убираем его, иначе
      // слово «18+» из названия ложно сработает как находка.
      const qn = q.toLowerCase().replace(/\s+/g, ' ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      text = text.replace(new RegExp(qn, 'gi'), ' ');
      const m = text.match(risky);
      // Bing повторяет запрос в шапке — это не находка.
      if (m && text.indexOf(m[0]) < 150) continue;
      if (m) {
        const at = text.toLowerCase().indexOf(m[0].toLowerCase());
        found.push({ query: q.slice(0, 90), match: m[0], snippet: text.slice(Math.max(0, at - 90), at + 130).slice(0, 240) });
      }
    } catch {}
  }
  return found;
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

async function check(id, onProgress = () => {}, force = false, workDir = null) {
  const started = Date.now();
  // Уже проверяли этот ролик недавно — отдаём готовый вердикт мгновенно.
  // При явной перепроверке кэш игнорируем.
  try {
    const prev = JSON.parse(fs.readFileSync(path.join(WORK, id, 'result.json'), 'utf8'));
    const age = Date.now() - fs.statSync(path.join(WORK, id, 'result.json')).mtimeMs;
    if (!force && prev && prev.verdict && age < 12 * 3600e3) {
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
  const pre = await timed('download', () => prepare(id, meta.duration, onProgress, workDir));
  // Уши и глаза запускаем одновременно — итог по времени = самое долгое.
  onProgress('verify');
  const [heard, seen] = await Promise.all([
    timed('ears', () => transcribe(pre.audio, pre.wavs)),
    // Глаза: облако NVIDIA (24 кадра за ~10 секунд). Если ключа нет или
    // облако недоступно — локальный CLIP как запасной вариант.
    timed('eyes', async () => {
      try {
        if (!nv.enabled()) throw new Error('нет ключа');
        return await nv.look(path.join(pre.dir, 'frames'), pre.frames, pre.interval,
          (i, total) => onProgress('eyes', i, total));
      } catch (e) {
        return await look(path.join(pre.dir, 'frames'), pre.frames,
          (i, total) => onProgress('eyes', i, total), pre.interval);
      }
    })
  ]);
  onProgress('internet');
  let net = await timed('internet', () => internet(meta));
  // Если канал не говорит, кто поёт, спрашиваем ИИ по тексту песни и ищем
  // уже по найденному исполнителю. Это дополнительная проверка, не блокер.
  if (!net && String(heard.text || '').length > 40) {
    try {
      const guess = await nv.identifyArtist(meta.title, meta.channel, heard.text);
      if (guess) {
        const byArtist = await internet(meta, guess);
        if (byArtist) net = { ...byArtist, guessedArtist: guess };
      }
    } catch {}
  }

  const web = await timed('web', () => webSearch(meta, heard.text));
  const textFlags = scan(`${meta.title} ${meta.description} ${(meta.tags || []).join(' ')}`);
  const audioFlags = scan(heard.text);
  const webFlags = web.length ? { adult: web.slice(0, 3).map(w => `интернет: ${w.match} — «${w.snippet}»`) } : {};
  // Текст тоже прогоняем через ИИ по ключу: локальные словари ловят грубые
  // слова, модель — смысловые нарушения и скандалы в статье об авторе.
  let aiFlags = {};
  try {
    aiFlags = await nv.checkText(
      `${meta.title}. ${meta.channel}. ${meta.description}. ${(meta.tags || []).join(', ')}. Речь: ${heard.text}`,
      net && net.snippet
    );
  } catch {}
  // Раньше блокировали только флаги облачного ИИ. Локальный словарь и
  // transcribed-мат были «информацией» — и пропускали «tupoy/suchka», потому
  // что Whisper пишет русский латиницей. Теперь ЛЮБОЙ сигнал уводит трек на
  // ручную проверку: лучше лишний раз посмотреть, чем пропустить бан.
  const flags = {};
  if (net && net.risky)
    (flags.adult = flags.adult || []).push({ why: `статья Википедии: ${net.title}` });
  for (const src of [textFlags, audioFlags, webFlags, aiFlags, seen.hits]) {
    for (const [cat, v] of Object.entries(src)) {
      flags[cat] = flags[cat] || [];
      flags[cat].push(...(Array.isArray(v) ? v : [v]));
    }
  }
  const reasons = [];
  for (const [cat, list] of Object.entries(flags)) {
    if (!list.length) continue;
    const times = list.filter(x => x && typeof x === 'object' && 't' in x).map(x => `${x.t}s`).slice(0, 5);
    const why = list.filter(x => x && x.why).map(x => x.why).filter(Boolean).slice(0, 2);
    reasons.push(`${cat}${times.length ? ' @ ' + times.join(', ') : ''}${why.length ? ' — ' + why.join(', ') : ''}`);
  }
  const verdict = reasons.length ? 'REVIEW' : 'CLEAN';

  const out = {
    id, title: meta.title, channel: meta.channel, duration: meta.duration,
    ageLimit: meta.age_limit, availability: meta.availability,
    heard: heard.text.slice(0, 600),
    transcriptChunks: heard.chunks.length,
    frames: seen.frames,
    eyes: seen.model || 'clip',
    textFlags, audioFlags, webFlags, aiFlags, frameFlags: seen.hits,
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
  if (!_asr) _asr = await pipeline('automatic-speech-recognition', modelPath('whisper-tiny'), { quantized: true });
}

module.exports = { check, warm, webSearch, scan, translit };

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
