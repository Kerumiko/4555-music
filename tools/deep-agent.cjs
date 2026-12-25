// Локальный агент глубокого досмотра. Несколько воркеров проверяют
// разные заказы одновременно (сервер сам помечает заказ «в работе»).
//
//   node tools/deep-agent.cjs
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { check, warm, sourceMeta, downloadSource, transcodeToH264 } = require('./deep-check.cjs');
const learn = require('./deep-learn.cjs');

const ROOT = path.join(__dirname, '..');
// Папка для служебных файлов агента. Меняется в тестах, чтобы агент не
// трогал рабочий лог и pid-файл настоящего агента на этой машине.
const RUNTIME = process.env.DEEP_RUNTIME_DIR || path.join(ROOT, 'data');
try { fs.mkdirSync(RUNTIME, { recursive: true }); } catch {}
const LOG = path.join(RUNTIME, 'deep-agent.log');
const PID = path.join(RUNTIME, 'deep-agent.pid');
const PARALLEL = Math.max(1, Math.min(4, Number(process.env.DEEP_PARALLEL) || 3));
// Как часто агент подтверждает серверу, что он жив. Пинг идёт отдельным
// таймером: пока все воркеры заняты, очередь не опрашивается, и без пинга
// сервер решил бы, что агент умер, и выпустил проверяемый ролик в эфир.
const ALIVE_PING_MS = Math.max(1000, Number(process.env.DEEP_ALIVE_PING_MS) || 20000);
// Одна проверка может длиться долго (медленный YouTube, длинный ролик).
// 20 минут — верхняя граница; после неё заказ уходит на ручную проверку, а не
// обрывается молча на 10-й минуте.
const JOB_TIMEOUT_MS = Math.max(60e3, Number(process.env.DEEP_JOB_TIMEOUT_MS) || 20 * 60e3);

function env() {
  try {
    const t = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
    const out = {};
    for (const line of t.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
    return out;
  } catch { return {}; }
}
const E = env();
const BASE = (E.PUBLIC_URL || 'https://my-site.erikassov00.workers.dev').replace(/\/+$/, '');
// Два независимых входа в одну очередь: Render напрямую и Worker через
// Cloudflare. Один из них периодически недоступен с домашнего VPN, поэтому
// агент пробует оба, а не только PUBLIC_URL из .env.
const RENDER = 'https://four555-music.onrender.com';
const WORKER = 'https://my-site.erikassov00.workers.dev';
// DEEP_BASES переопределяет список адресов (нужно в тестах, чтобы агент не
// дёргал живой сервер).
const BASES = process.env.DEEP_BASES
  ? [...new Set(process.env.DEEP_BASES.split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean))]
  : [...new Set([BASE, RENDER, WORKER])];
const KEY = E.BOT_KEY || process.env.BOT_KEY || '';

// Один агент на машину: второй экземпляр только жрёт память.
try {
  const old = Number(fs.readFileSync(PID, 'utf8'));
  if (old) { process.kill(old, 0); process.exit(0); }
} catch {}
try { fs.writeFileSync(PID, String(process.pid)); } catch {}

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}\n`;
  try { fs.appendFileSync(LOG, line); } catch {}
  process.stdout.write(line);
}

async function api(p, opts = {}) {
  let last = null;
  for (const base of BASES) {
    try {
      const r = await fetch(base + p, {
        ...opts,
        headers: { 'x-bot-key': KEY, 'content-type': 'application/json', ...(opts.headers || {}) },
        signal: AbortSignal.timeout(12000)
      });
      const t = await r.text();
      if (!r.ok) throw new Error(`HTTP ${r.status} ${t.slice(0, 120)}`);
      let j; try { j = JSON.parse(t); } catch { j = { raw: t }; }
      return j;
    } catch (e) { last = e; }
  }
  throw last || new Error('нет доступа к серверу');
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
// Заказы, которые агент уже смотрит: ключ по id заказа, а не по youtubeId —
// один и тот же TikTok/файл могут заказать разные зрители одновременно.
const inFlight = new Set();

async function downloadBlob(mediaUrl) {
  let last = null;
  for (const base of BASES) {
    try {
      const r = await fetch(base + mediaUrl, {
        headers: { 'x-bot-key': KEY }, signal: AbortSignal.timeout(120000)
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) { last = e; }
  }
  throw last || new Error('не удалось скачать файл заказа');
}

function mimeOf(name) {
  const ext = String(name || '').toLowerCase().split('.').pop();
  return ({ mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
    mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg' })[ext] || 'video/mp4';
}

// Проверенный ролик заливаем обратно тоже кусками: 1 ГБ base64 в JSON
// не пройдёт ни через Worker, ни через лимиты Express.
async function putRaw(path, data) {
  let last = null;
  for (const base of BASES) {
    try {
      const r = await fetch(base + path, {
        method: 'PUT', headers: { 'x-bot-key': KEY, 'content-type': 'application/octet-stream' },
        body: data, signal: AbortSignal.timeout(120000)
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) { last = e; }
  }
  throw last || new Error('не удалось загрузить кусок');
}

async function uploadCheckedFile(file, name) {
  const buf = fs.readFileSync(file);
  // Supabase Storage — постоянное хранилище: Render free теряет диск при
  // каждом деплое, и /media/<id> из памяти становился мёртвой ссылкой.
  const supaUrl = String(E.SUPABASE_URL || '').replace(/\/$/, '');
  const supaKey = E.SUPABASE_SERVICE_ROLE_KEY || '';
  if (supaUrl && supaKey && buf.length <= 45 * 1024 * 1024) {
    const ext = path.extname(name).slice(1).toLowerCase() || 'mp4';
    const object = `${crypto.randomBytes(12).toString('hex')}.${/^[a-z0-9]{2,4}$/.test(ext) ? ext : 'mp4'}`;
    try {
      const r = await fetch(`${supaUrl}/storage/v1/object/media/${object}`, {
        method: 'POST',
        headers: { apikey: supaKey, authorization: 'Bearer ' + supaKey,
          'content-type': mimeOf(name), 'x-upsert': 'true' },
        body: buf, signal: AbortSignal.timeout(60000)
      });
      if (r.ok) return `${supaUrl}/storage/v1/object/public/media/${object}`;
      log(`storage upload ${r.status}, fallback to chunked upload`);
    } catch (e) { log('storage upload failed: ' + e.message + ', fallback to chunked upload'); }
  }
  const start = await api('/api/upload/start', { method: 'POST', body: JSON.stringify({
    name, mime: mimeOf(name), size: buf.length
  }) });
  const chunk = Number(start.chunkSize) || 16 * 1024 * 1024;
  for (let index = 0, offset = 0; offset < buf.length; index++, offset += chunk) {
    await putRaw(`/api/upload/chunk?id=${encodeURIComponent(start.id)}&index=${index}`,
      buf.subarray(offset, Math.min(buf.length, offset + chunk)));
  }
  const fin = await api('/api/upload/finish', { method: 'POST', body: JSON.stringify({ id: start.id }) });
  return fin.url;
}

async function worker(n) {
  const tag = `#${n}`;
  for (;;) {
    let job = null;
    try {
      const r = await api('/api/deep/next');
      job = r.item;
      // Решения человека, принятые с прошлого раза, — это и есть обучение.
      const learned = learn.applyFeedback(r.feedback || []);
      if (learned) log(`${tag} учёл ${learned} решени(й) человека`);
    } catch (e) {
      log(`${tag} очередь недоступна: ${e.message}`);
      await sleep(10000);
      continue;
    }
    if (!job) { await sleep(3000 + n * 700); continue; }

    // Тот же ролик уже проверяется другим воркером — вернём его в очередь.
    if (inFlight.has(job.id || job.youtubeId)) {
      await api('/api/deep/error', {
        method: 'POST',
        body: JSON.stringify({ id: job.id, token: job.token, error: 'ролик уже проверяется' })
      }).catch(() => {});
      await sleep(1500);
      continue;
    }
    inFlight.add(job.id || job.youtubeId);

    log(`${tag} взял ${job.youtubeId} «${job.title}»`);
    let lastPost = 0;
    const onProgress = (stage, done = 0, total = 0) => {
      const now = Date.now();
      if (stage === 'eyes' && now - lastPost < 3000) return;
      lastPost = now;
      api('/api/deep/progress', {
        method: 'POST',
        body: JSON.stringify({ id: job.id, token: job.token, stage, done, total })
      }).catch(() => {});
    };
    const beat = setInterval(() => {
      api('/api/deep/heartbeat', {
        method: 'POST', body: JSON.stringify({ id: job.id, token: job.token })
      }).catch(() => {});
    }, 10000);
    // TikTok, файл и ссылки с площадок: сначала получаем локальный файл,
    // иначе проверять нечего. Источник скачивается/поднимается с сервера
    // только агентом — зритель не может подменить уже проверенное медиа.
    let localFile = null, sourceInfo = null, srcDir = null;
    const generic = job.source && job.source !== 'youtube';
    try {
      if (generic) {
        srcDir = path.join(RUNTIME, 'sources', job.id);
        fs.mkdirSync(srcDir, { recursive: true });
        if (job.source === 'file') {
          const ext = String(job.fileName || '').toLowerCase().split('.').pop();
          localFile = path.join(srcDir, `src.${/^[a-z0-9]{2,4}$/.test(ext) ? ext : 'mp4'}`);
          fs.writeFileSync(localFile, await downloadBlob(job.mediaUrl));
          sourceInfo = { title: job.fileName || job.title || job.id, duration: 0 };
        } else {
          // TikTok, Рутуб, VK, SoundCloud и др. — yt-dlp качает сам.
          sourceInfo = await sourceMeta(job.sourceUrl);
          const ext = /^[a-z0-9]{2,4}$/.test(String(sourceInfo.ext || '')) ? sourceInfo.ext : 'mp4';
          localFile = await downloadSource(job.sourceUrl, path.join(srcDir, `src.${ext}`));
          // HEVC/H.265 Chromium в OBS не показывает — перегоняем в H.264.
          if (/hevc|265/i.test(String(sourceInfo.vcodec || ''))) {
            const h264 = path.join(srcDir, 'src.h264.mp4');
            try {
              await transcodeToH264(localFile, h264);
              localFile = h264;
              sourceInfo.vcodec = 'h264';
              log(`${tag} ${job.youtubeId}: HEVC -> H.264 (${(fs.statSync(h264).size / 1024 / 1024).toFixed(1)} МБ)`);
            } catch (e) {
              log(`${tag} ${job.youtubeId}: транскод не удался (${String(e.message).slice(0, 120)}), заливаю как есть`);
            }
          }
        }
      }
      let timer;
      const res = await Promise.race([
        check(job.youtubeId, onProgress, !!job.force, path.join(ROOT, 'data', 'deep', `${job.id}-${n}`),
          { disabled: job.modDisabled || [], localFile, meta: sourceInfo || undefined,
            fileName: job.fileName || '' }),
        new Promise((_, rej) => {
          timer = setTimeout(() => rej(new Error(`досмотр занял больше ${Math.round(JOB_TIMEOUT_MS / 60000)} минут`)), JOB_TIMEOUT_MS);
        })
      ]).finally(() => clearTimeout(timer));
      clearInterval(beat);
      if (res.error) throw new Error(res.error);
      const kind = res.profile && res.profile.kind ? ` [${res.profile.kind}]` : '';
      const ai = res.understanding && res.understanding.summary ? ` — ${res.understanding.summary}` : '';
      log(`${tag} итог ${job.youtubeId}${kind}: ${res.verdict} ${res.reasons && res.reasons.length ? '— ' + res.reasons.join(', ') : ''}${ai}`);
      // SoundCloud/Bandcamp часто отдают только аудио: плеер должен показать
      // карточку и не пытаться строить видео-картинку из пустой дорожки.
      const audioOnly = generic && sourceInfo && (!sourceInfo.vcodec || sourceInfo.vcodec === 'none');
      // Проверенное медиа заливаем на сервер только после вердикта: до этого
      // зритель не может получить прямой /media/<id> для чужой ссылки.
      let playUrl = '';
      if (generic) {
        // Файл зрителя уже лежит на сервере — повторно гонять его не нужно.
        // Ссылку скачал агент: заливаем проверенную копию обратно кусками.
        if (job.source === 'file') playUrl = job.mediaUrl;
        else {
          const ext = path.extname(localFile).slice(1) || 'mp4';
          playUrl = await uploadCheckedFile(localFile, `${job.source}.${ext}`);
        }
      }
      // Заказ могли одобрить/снять вручную, пока шла проверка. Тогда сервер
      // ответит 404 — это НЕ сбой проверки, повторять досмотр не нужно.
      try {
        await api('/api/deep/result', {
          method: 'POST',
          body: JSON.stringify({
            id: job.id, token: job.token, youtubeId: job.youtubeId,
            verdict: res.verdict, reasons: res.reasons || [],
            frames: res.frames || 0, heard: res.heard || '', tookSec: res.tookSec || 0,
            profile: res.profile || null, understanding: res.understanding || null,
            playUrl, title: generic ? String(sourceInfo && sourceInfo.title || job.title || '') : '',
            duration: generic ? Number(sourceInfo && sourceInfo.duration) || 0 : 0,
            kind: generic && job.source !== 'file' ? (audioOnly ? 'audio' : 'video') : '',
            author: generic && sourceInfo
              ? String(sourceInfo.channel || sourceInfo.uploader || sourceInfo.artist || '').slice(0, 120) : ''
          })
        });
      } catch (e) {
        if (!/HTTP 404/.test(String(e && e.message || ''))) throw e;
        log(`${tag} ${job.youtubeId}: заказ уже обработан вручную, результат не нужен`);
      }
    } catch (e) {
      clearInterval(beat);
      const raw = String(e.message || '');
      // Возрастное ограничение — не технический сбой: повторные попытки
      // yt-dlp ничего не изменят, трек сразу уходит к владельцу канала.
      const age = /confirm your age|age.?restrict|inappropriate for some users/i.test(raw);
      const msg = age
        ? '18+: YouTube требует подтверждения возраста — проверь вручную'
        : /yt-dlp|Command failed|ffmpeg|ENOTFOUND|timeout/i.test(raw)
          ? `не удалось получить ролик: ${raw.slice(0, 180)}`
          : raw.slice(0, 180);
      log(`${tag} ошибка ${job.youtubeId}: ${msg}`);
      try {
        await api('/api/deep/error', { method: 'POST', body: JSON.stringify({
          id: job.id, token: job.token, error: msg, kind: age ? 'age' : 'error'
        }) });
      } catch {}
    }
    if (srcDir) { try { fs.rmSync(srcDir, { recursive: true, force: true }); } catch {} }
    inFlight.delete(job.id || job.youtubeId);
  }
}

(async () => {
  if (!KEY) { log('BOT_KEY не найден в .env'); process.exit(1); }
  log(`агент запущен, воркеров: ${PARALLEL}`);
  try {
    const r = await api('/api/deep/reset', { method: 'POST', body: '{}' });
    if (r.requeued) log(`вернул в очередь ${r.requeued} трек(ов)`);
  } catch (e) { log('reset не удался: ' + e.message); }
  // Пока воркеры заняты проверкой, они не опрашивают очередь — а сервер по
  // этим опросам понимает, что агент жив. Без отдельного пинга агент казался
  // серверу мёртвым, и трек, который ещё проверялся, уходил в эфир.
  const alive = setInterval(() => {
    api('/api/deep/alive', { method: 'POST', body: '{}' }).catch(() => {});
  }, ALIVE_PING_MS);
  alive.unref && alive.unref();
  // Речь распознаёт NVIDIA, когда есть ключ. Тогда локальный whisper (500 МБ
  // моделей и ~200 МБ RAM) не нужен вовсе — это и есть путь для VPS/сервера.
  if (require('./nvidia.cjs').enabled()) log('слух через NVIDIA — локальная модель не грузится');
  else warm().then(() => log('модель речи прогрета')).catch(e => log('прогрев не удался: ' + e.message));
  await Promise.all(Array.from({ length: PARALLEL }, (_, i) => worker(i + 1)));
})();
