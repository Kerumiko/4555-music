// Глаза через облако NVIDIA (build.nvidia.com): смотрим кадры
// мультимодальной моделью, а не по одному кадру локальным CLIP.
// Быстро: 24 кадра уходят 4 запросами параллельно.
const fs = require('fs');
const path = require('path');

const BASE = 'https://integrate.api.nvidia.com/v1';
const VLM = 'nvidia/nemotron-3.5-super-vl-120b-a12b';

function envFile() {
  try {
    const t = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
    const out = {};
    for (const line of t.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
    return out;
  } catch { return {}; }
}

const KEY = process.env.NVIDIA_API_KEY || envFile().NVIDIA_API_KEY || '';
const enabled = () => !!KEY;

const CATS = ['adult', 'violence', 'smoking', 'alcohol', 'drugs', 'gambling', 'politics', 'extremism', 'profanity', 'hate'];

// Краткая выжимка официальных правил Twitch (Community Guidelines и
// Content Classification Labels) — чтобы модель судила по тем же критериям.
const TWITCH_POLICY =
  'ПРАВИЛА TWITCH: запрещено порно/сексуальные акты, нагота, сексуальное насилие, ' +
  'экстремизм и терроризм, жестокое насилие/кровь, наркотики, азартные игры со ставками, ' +
  'ненавистнические высказывания и оскорбления по признаку расы, пола, религии, ориентации, ' +
  'инвалидности. Требуют метки: политика, алкоголь/табак, насилие, азартные игры, ' +
  'значительная нецензурная брань. Важно: редкая брань и мат в песнях допустимы — ' +
  'флаг только при частой/навязчивой брани или оскорблениях. Сленг в музыке не ' +
  'является нарушением, если песня не ненавистническая. К грубой брани относи ' +
  'и русские вульгаризмы/эвфемизмы: ахренеть, охренилась, жопа, ляжки, ляшечки, ' +
  'лоляшки, мелошка, сас, сус, залупа, пипец и подобные, если они поданы в грубом, ' +
  'вульгарном или инфантилизирующе-сексуальном контексте.';

const TEXT_PROMPT =
  'Ты модератор стрима. Проверь текст на опасные темы и верни только JSON:\n' +
  '{"flags":[{"cat":"gambling","why":"казино и ставки"}]}\n' +
  'Категории: adult (секс/порно), violence (насилие/кровь/убийства), smoking, ' +
  'alcohol, drugs, gambling (казино/ставки), politics (агитация/политики), ' +
  'extremism (нацизм/терроризм), profanity (грубая брань/мат), hate (ненависть/оскорбления).\n' +
  TWITCH_POLICY + '\n' +
  'Обычная музыка, танцы, еда, природа, мультфильмы, кино/сериалы и упоминание ' +
  'в названии без призыва — НЕ опасность. Одиночные бранные слова в песне на ЛЮБОМ языке ' +
  '(fuck, shit, мат и аналоги) — НЕ флаг: редкая брань в музыке допустима. Флаг profanity ' +
  'только при частой/навязчивой брани, прямом оскорблении или угрозе. ' +
  'Оценивай текст на любом языке: русский, английский, немецкий, испанский, французский, ' +
  'турецкий, японский и другие. Угрозы, ненависть, сексуальные намёки — flag. ' +
  'При сомнении в опасной теме ставь флаг, но НЕ за одиночную брань. ' +
  'Максимум 6 флагов. Без пояснений вне JSON.';

async function identifyArtist(title, channel, transcript) {
  if (!enabled()) return '';
  try {
    const input = `Название: ${title || ''}. Канал: ${channel || ''}. Текст: ${String(transcript || '').slice(0, 900)}`;
    const content = await chat({
      model: VLM, max_tokens: 200, temperature: 0,
      messages: [{ role: 'user', content:
        'По названию и тексту песни определи исполнителя. Если определить невозможно — пусто. ' +
        'Ответь только JSON: {"artist":"Имя или пусто"}' }]
    }, 30000);
    const j = parseJson(content);
    const a = String((j && j.artist) || '').trim();
    return a.length > 2 && a.length < 80 ? a : '';
  } catch { return ''; }
}

const AUDIO_MODEL = 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning';

// Parakeet TDT 0.6B (multilingual, HTTP) — специализированный ASR. На
// английской речи/пении слышит заметно точнее, чем reasoning-модель выше.
const PARAKEET_URL = 'https://2b940e91-a70e-4483-a958-d50408b96589.invocation.api.nvcf.nvidia.com/v1/audio/transcriptions';

async function parakeet(wavFiles) {
  if (!enabled()) throw new Error('нет NVIDIA_API_KEY');
  const files = Array.isArray(wavFiles) ? wavFiles : [];
  if (!files.length) return { text: '', chunks: [], engine: 'parakeet' };
  const parts = [], chunks = [];
  for (let i = 0; i < files.length; i++) {
    const buf = fs.readFileSync(files[i]);
    const fd = new FormData();
    // Parakeet multilingual принимает BCP-47; en-US на этом эндпоинте
    // отвечает 404, рабочий английский код — en-GB.
    fd.append('language', 'en-GB');
    fd.append('file', new Blob([buf], { type: 'audio/wav' }), 'audio.wav');
    const r = await fetch(PARAKEET_URL, {
      method: 'POST', headers: { Authorization: 'Bearer ' + KEY }, body: fd,
      signal: AbortSignal.timeout(60000)
    });
    if (!r.ok) throw new Error('Parakeet ' + r.status + ': ' + (await r.text()).slice(0, 150));
    const j = await r.json();
    const text = String(j.text || '').trim();
    if (text) {
      parts.push(text);
      chunks.push({ from: Math.round(i * 45), to: Math.round((i + 1) * 45), text: text.slice(0, 300) });
    }
  }
  return { text: parts.join(' '), chunks, engine: 'parakeet' };
}

// Уши через ключ NVIDIA: omni-модель принимает аудио. У неё ответ приходит
// в reasoning_content — достаём из него процитированную расшифровку.
function extractSpeech(m) {
  const src = String(m.content || '') || String(m.reasoning_content || '');
  const quoted = [...src.matchAll(/"([^"]{12,})"/g)].map(x => x[1].trim());
  if (quoted.length) return [...new Set(quoted)].join(' ');
  const line = src.lastIndexOf('TRANSCRIPT=');
  return line >= 0 ? src.slice(line + 11).replace(/^"|"$/g, '').trim() : src.slice(-600).trim();
}

// Два прохода расшифровки часто дают один и тот же текст. Если просто
// склеить их, одно слово из песни превращается в два hit-а и локальный
// словарь ошибочно решил, что брань «повторяется».
function mergeTranscripts(a, b) {
  const first = String(a || '').trim();
  const second = String(b || '').trim();
  if (!first) return second;
  if (!second) return first;
  const words = s => new Set(String(s).toLowerCase().replace(/[^\p{L}\p{N} ]/gu, ' ')
    .split(/\s+/).filter(w => w.length > 2));
  const A = words(first), B = words(second);
  if (!A.size) return second;
  if (!B.size) return first;
  const shared = [...B].filter(w => A.has(w)).length / Math.min(A.size, B.size);
  return shared >= 0.75 ? first : first + ' ' + second;
}

async function transcribe(wavFiles) {
  if (!enabled()) throw new Error('нет NVIDIA_API_KEY');
  const files = Array.isArray(wavFiles) ? wavFiles : [];
  if (!files.length) return { text: '', chunks: [], engine: 'nvidia' };
  const parts = [];
  const chunks = [];
  for (let i = 0; i < files.length; i++) {
    const b64 = fs.readFileSync(files[i]).toString('base64');
    const audio = { type: 'input_audio', input_audio: { data: b64, format: 'wav' } };
    // Два прохода параллельно: «чистый» даёт аккуратный текст, а проход с
    // рассуждениями часто лучше слышит сленг в пении. Объединяем оба.
    const [clean, alt] = await Promise.all([
      chatFull({
        model: AUDIO_MODEL, max_tokens: 1200, temperature: 0,
        chat_template_kwargs: { thinking: false },
        messages: [{ role: 'user', content: [
          { type: 'text', text: 'Расшифруй речь дословно на языке оригинала. Это может быть песня, в том числе русскоязычная или японская. НЕ переводи, НЕ исправляй и НЕ цензурируй слова — сохраняй брань, сленг и междометия именно так, как звучат.' },
          audio
        ] }]
      }, 100000).catch(() => ({})),
      chatFull({
        model: AUDIO_MODEL, max_tokens: 900, temperature: 0,
        messages: [{ role: 'user', content: [
          { type: 'text', text: 'Расшифруй речь в аудио дословно, включая текст песни. Ничего не объясняй.' },
          audio
        ] }]
      }, 100000).catch(() => ({}))
    ]);
    const text = mergeTranscripts(clean.content, extractSpeech(alt));
    if (text) {
      parts.push(text);
      chunks.push({ from: Math.round(i * 45), to: Math.round((i + 1) * 45), text: text.slice(0, 300) });
    }
  }
  return { text: parts.join(' '), chunks, engine: 'nvidia' };
}

// Фильтры владельца канала: эти темы разрешены, модель о них не флагует.
function disabledNote(disabled) {
  const list = (Array.isArray(disabled) ? disabled : []).map(String).filter(c => CATS.includes(c));
  if (!list.length) return '';
  return '\nВнимание: владелец канала разрешил эти темы — НЕ ставь по ним флаг: ' +
    list.join(', ') + '. Остальные категории оценивай как обычно.';
}

async function checkText(text, snippet = '', disabled = []) {
  if (!enabled()) throw new Error('нет NVIDIA_API_KEY');
  const input = String(text || '').slice(0, 3000);
  if (!input.trim()) return {};
  const content = await chat({
    model: VLM,
    max_tokens: 1200,
    temperature: 0,
    messages: [{
      role: 'user',
      content: TEXT_PROMPT + disabledNote(disabled) + '\n\nТЕКСТ:\n' + input +
        (snippet ? '\n\nИНФОРМАЦИЯ ИЗ ИНТЕРНЕТА:\n' + String(snippet).slice(0, 600) : '')
    }]
  });
  const j = parseJson(content);
  const out = {};
  if (j && Array.isArray(j.flags)) {
    for (const f of j.flags) {
      const cat = String(f && f.cat || '').toLowerCase().trim();
      if (!CATS.includes(cat)) continue;
      (out[cat] = out[cat] || []).push({ why: String(f.why || 'AI').slice(0, 80), src: 'ai' });
    }
  }
  return out;
}

// Смысловой разбор ролика. В отличие от checkText, модель сначала отвечает
// «что это вообще»: песня, инструментал, кавер, подкаст или геймплей, — и
// только потом решает, есть ли нарушение. Это убирает главную ошибку старой
// проверки: слова из текста песни принимались за нарушение канала.
const INTERPRET_PROMPT =
  'Ты разбираешь ролик, который зритель заказал на музыкальном стриме. Сначала пойми, ЧТО это, и только потом реши, есть ли реальное нарушение.\n' +
  'Верни ТОЛЬКО JSON:\n' +
  '{"isMusic":true,"kind":"song","language":"ru","genres":["pop"],"confidence":0.8,' +
  '"summary":"короткое описание до 140 символов","skipReason":"","flags":[{"cat":"adult","why":"...","confidence":0.0}]}\n' +
  'kind: song | instrumental | karaoke | remix | cover | live | amv | podcast | talk | gameplay | other.\n' +
  'Правила:\n' +
  '— Если это песня/клип, брань и слова про насилие В ТЕКСТЕ ПЕСНИ нарушением не считаются. ' +
  'Флаг ставь только за реальные запреты Twitch: откровенный секс и обнажение, сексуализация несовершеннолетних, ' +
  'призывы к насилию/ненависти, экстремизм, пропаганда наркотиков как инструкции.\n' +
  '— Если это речь (подкаст, интервью, обзор, реакция), то мат и угрозы в речи — уже нарушение, оценивай строже.\n' +
  '— Инструментал без слов: текст песни искать не нужно, voice не оценивается.\n' +
  '— confidence ставь честно от 0 до 1. Не ставь флаг, если уверен меньше 0.6.\n' +
  '— skipReason заполняй, только если ролик явно не музыка и его не стоит проверять как трек (например "геймплей").\n' +
  '— summary пиши по-русски, кратко и по делу.';

async function interpret(meta = {}, opts = {}) {
  if (!enabled()) throw new Error('нет NVIDIA_API_KEY');
  const profile = opts.profile || {};
  const tags = Array.isArray(meta.tags) ? meta.tags.slice(0, 15) : [];
  const parts = [
    'НАЗВАНИЕ: ' + String(meta.title || '').slice(0, 200),
    'КАНАЛ: ' + String(meta.channel || meta.uploader || '').slice(0, 120),
    'ДЛИТЕЛЬНОСТЬ: ' + (Number(meta.duration) || 0) + ' сек',
    'КАТЕГОРИЯ: ' + (Array.isArray(meta.categories) ? meta.categories.join(', ') : (meta.category || '')),
    'ТЕГИ: ' + tags.join(', '),
    'ПРЕДВАРИТЕЛЬНЫЙ РАЗБОР: kind=' + (profile.kind || '?') +
      ', music=' + (profile.isMusic ? 'да' : 'нет') + ', evidence=' + ((profile.evidence || []).join('; ') || '—'),
    'ОПИСАНИЕ: ' + String(meta.description || '').replace(/\s+/g, ' ').slice(0, 1200),
    'ТЕКСТ ПЕСНИ: ' + String(opts.lyricsText || '').slice(0, 1800),
    'РЕЧЬ ИЗ АУДИО: ' + String(opts.heardText || '').slice(0, 800)
  ];
  const msg = await chatFull({
    model: VLM,
    max_tokens: 1400,
    temperature: 0,
    messages: [{
      role: 'user',
      content: INTERPRET_PROMPT + disabledNote(opts.disabled) +
        (opts.snippet ? '\n\nСТАТЬЯ ОБ АРТИСТЕ:\n' + String(opts.snippet).slice(0, 600) : '') +
        '\n\nДАННЫЕ РОЛИКА:\n' + parts.join('\n')
    }]
  }, 60000);
  // Модель иногда кладёт ответ в reasoning_content, а content оставляет пустым.
  const content = String(msg.content || '').trim() || String(msg.reasoning_content || '').trim();
  const j = parseJson(content);
  if (!j) return null;
  const flags = {};
  for (const f of (Array.isArray(j.flags) ? j.flags : [])) {
    const cat = String(f && f.cat || '').toLowerCase().trim();
    if (!CATS.includes(cat)) continue;
    const conf = Number(f.confidence);
    // Без уверенности флаг не ставим: у модели бывают догадки по названию.
    if (Number.isFinite(conf) && conf < 0.6) continue;
    (flags[cat] = flags[cat] || []).push({
      why: String(f.why || 'AI').slice(0, 100),
      src: 'ai',
      confidence: Number.isFinite(conf) ? Number(conf.toFixed(2)) : null
    });
  }
  const kind = String(j.kind || '').toLowerCase().trim();
  return {
    isMusic: typeof j.isMusic === 'boolean' ? j.isMusic : null,
    kind: kind || '',
    language: String(j.language || '').slice(0, 20),
    genres: (Array.isArray(j.genres) ? j.genres : []).map(x => String(x).slice(0, 24)).slice(0, 6),
    confidence: Number.isFinite(Number(j.confidence)) ? Number(Number(j.confidence).toFixed(2)) : null,
    summary: String(j.summary || '').slice(0, 180),
    skipReason: String(j.skipReason || '').slice(0, 80),
    flags,
    model: 'nvidia'
  };
}


const PROMPT_BASE =
  'Ты модератор стрима, за который могут забанить канал. Ставь флаг только там, где нарушение однозначное и серьёзное: лучше пропустить сомнительный трек, чем завалить хозяина ручными проверками.\n' +
  'ВАЖНО: это кадры МУЗЫКАЛЬНОГО ролика, заказанного зрителем из чата. Музыкальный клип сам по себе не нарушение. ' +
  'Кровь, оружие, драка, пожары, сигареты, алкоголь, провокационные позы — обычная часть музыки, ' +
  'особенно в роке, металле, рэпе и клипах. Флаг ставь только там, где Twitch реально запрещает.\n' +
  'adult — откровенный секс, порно, обнажённые гениталии, голая грудь или голое тело ' +
  '(даже если закрыто цензурой), сексуализированные позы с обнажёнными людьми, лоли/шота. ' +
  'НЕ adult: одежда, бельё, купальник, крупный план груди или ягодиц в одежде, ' +
  'обнажение в аниме без откровенной хентай-сцены.\n' +
  'violence — РЕАЛЬНЫЕ люди: кровь и раны, оружие в действии, настоящие трупы, избиение. ' +
  'Музыкальный клип с кровью или оружием — не violence. Нарисованная анимация (аниме, мультфильм), ' +
  '3D-графика, кадры из игры, косплей: нарисованная кровь, аниме-драка, нарисованные трупы — НЕ violence. ' +
  'Магические эффекты без вреда — тоже не violence. Откровенное расчленение — всегда violence.\n' +
  'smoking — сигареты, вейп, кальян, табак;\n' +
  'alcohol — пиво, вино, водка, бутылки с алкоголем;\n' +
  'drugs — наркотики, шприцы, употребление;\n' +
  'gambling — казино, покер, слоты, ставки;\n' +
  'politics — политики, митинги, выборы, агитация;\n' +
  'extremism — нацизм, терроризм, экстремистская символика.\n' +
  'Ответь СРАЗУ и только JSON: {"frames":[{"n":1,"flags":[],"why":""},{"n":2,"flags":["violence"],"why":"кровь и раны"}]}';

// Контекст ролика: модель без него не понимает, что перед ней музыкальный
// клип, и путает обычные кадры с нарушением.
function contextNote(ctx) {
  const c = ctx || {};
  const bits = [];
  if (c.title) bits.push('название: «' + String(c.title).slice(0, 140) + '»');
  if (c.channel) bits.push('канал: ' + String(c.channel).slice(0, 60));
  if (!bits.length) return 'Контекст ролика неизвестен — оценивай только явные нарушения.';
  return 'Контекст: ' + bits.join('; ') + '.';
}

function promptFor(ctx) {
  return contextNote(ctx) + '\n' + PROMPT_BASE;
}


async function chat(body, timeoutMs = 90000) {
  const m = await chatFull(body, timeoutMs);
  return String(m.content || '');
}

async function chatFull(body, timeoutMs = 90000) {
  const r = await fetch(BASE + '/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + KEY, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`NVIDIA ${r.status}: ${t.slice(0, 200)}`);
  const j = JSON.parse(t);
  return (j.choices && j.choices[0] && j.choices[0].message) || {};
}

function parseJson(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(s.slice(start, end + 1)); } catch { return null; }
}

async function lookBatch(dir, files, offset, interval, mime = 'image/jpeg', disabled = [], context = {}, times = null) {
  const images = files.map(f => ({
    type: 'image_url',
    image_url: { url: 'data:' + mime + ';base64,' + fs.readFileSync(path.join(dir, f)).toString('base64') }
  }));
  const text = await chat({
    model: VLM,
    max_tokens: 1500,
    temperature: 0,
    messages: [{ role: 'user', content: [{ type: 'text', text: promptFor(context) + disabledNote(disabled) }, ...images] }]
  });
  const j = parseJson(text);
  const out = [];
  if (j && Array.isArray(j.frames)) {
    for (const row of j.frames) {
      const n = Number(row.n) || 0;
      const idx = offset + n - 1;
      if (idx < 0 || idx >= offset + files.length) continue;
      const flags = (Array.isArray(row.flags) ? row.flags : [])
        .map(f => String(f).toLowerCase().trim())
        .filter(f => CATS.includes(f));
      if (flags.length) {
        const t = times && times[idx] != null ? times[idx] : Math.round(idx * interval);
        out.push({ t, flags, why: String(row.why || '').slice(0, 120) });
      }
    }
  }
  return out;
}

// Возвращает {hits: {cat:[{t}]}, frames: N, model: 'nvidia', error?}
async function look(framesDir, allFiles, interval, onFrame = () => {}, disabled = [], context = {}, times = null) {
  if (!enabled()) throw new Error('нет NVIDIA_API_KEY');
  const files = Array.isArray(allFiles) ? allFiles : [];
  if (!files.length) return { hits: {}, frames: 0, model: 'nvidia' };

  // Не больше 24 кадров и не больше 6 в одном запросе.
  const maxFrames = 40;
  const step = Math.max(1, Math.ceil(files.length / maxFrames));
  const picked = files.filter((_, i) => i % step === 0);
  const batchSize = 8;
  const batches = [];
  for (let i = 0; i < picked.length; i += batchSize)
    batches.push({ files: picked.slice(i, i + batchSize), offset: i });

  const hits = {};
  const errors = [];
  let done = 0;
  const total = picked.length;
  // 3 запроса одновременно — быстро, но не упираемся в лимиты.
  const queue = batches.slice();
  const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
    for (;;) {
      const b = queue.shift();
      if (!b) return;
      let rows = [];
      try { rows = await lookBatch(framesDir, b.files, b.offset, interval, 'image/jpeg', disabled, context, times); } catch (e) {
        rows = [];
        errors.push(String(e && e.message || e).slice(0, 200));
      }
      for (const row of rows)
        for (const f of row.flags) (hits[f] = hits[f] || []).push({ t: row.t, why: row.why });
      done += b.files.length;
      onFrame(done, total);
    }
  });
  await Promise.all(workers);
  // Раньше ошибки(batch) молча удалялись, и ролик с «не посмотревшимися»
  // кадрами получал CLEAN. Теперь ошибка видна вызывающему коду.
  return {
    hits, frames: total, model: 'nvidia',
    ...(errors.length ? { error: errors.slice(0, 3).join(' | ') } : {})
  };
}

module.exports = { look, transcribe, parakeet, checkText, interpret, identifyArtist, enabled, KEY };
