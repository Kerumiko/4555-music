// Локальный агент глубокого досмотра. Опрашивает сервер, забирает заказ,
// качает ролик, смотрит кадры и слушает звук, возвращает вердикт.
//
//   node tools/deep-agent.cjs
const fs = require('fs');
const path = require('path');
const { check, warm } = require('./deep-check.cjs');

const ROOT = path.join(__dirname, '..');
const LOG = path.join(ROOT, 'data', 'deep-agent.log');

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
// Если Cloudflare с этого ПК не виден (бывало и так), работаем напрямую
// с.origin Render — он отвечает и хранит то же состояние через KV.
const FALLBACK = 'https://four555-music.onrender.com';
const BASES = [...new Set([BASE, FALLBACK])];
const KEY = E.BOT_KEY || '';

// Один агент на машину: второй экземпляр только жрёт память.
const PID = path.join(ROOT, 'data', 'deep-agent.pid');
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

(async () => {
  if (!KEY) { log('BOT_KEY не найден в .env'); process.exit(1); }
  log('агент запущен');
  // Подобрать то, что осталось «в работе» от прошлого запуска.
  try {
    const r = await api('/api/deep/reset', { method: 'POST', body: '{}' });
    if (r.requeued) log(`вернул в очередь ${r.requeued} трек(ов)`);
  } catch (e) { log('reset не удался: ' + e.message); }
  // Модель речи поднимаем сразу, а не на первом заказе.
  warm().then(() => log('модель речи прогрета')).catch(e => log('прогрев не удался: ' + e.message));
  for (;;) {
    let job = null;
    try {
      const r = await api('/api/deep/next');
      job = r.item;
    } catch (e) {
      log('очередь недоступна: ' + e.message);
      await sleep(10000);
      continue;
    }
    if (!job) { await sleep(5000); continue; }
    log(`взял ${job.youtubeId} «${job.title}»`);
    // Этапы пишем на сервер, чтобы в панели было видно «слушаю/смотрю» и время.
    let lastPost = 0;
    const onProgress = (stage, done = 0, total = 0) => {
      const now = Date.now();
      if (stage === 'eyes' && now - lastPost < 3000) return;
      lastPost = now;
      api('/api/deep/progress', {
        method: 'POST',
        body: JSON.stringify({ id: job.id, stage, done, total })
      }).catch(() => {});
    };
    // Пока идёт проверка, раз в 10 секунд говорим серверу «я жив».
    const beat = setInterval(() => {
      api('/api/deep/heartbeat', {
        method: 'POST',
        body: JSON.stringify({ id: job.id })
      }).catch(() => {});
    }, 10000);
    try {
      // Жёсткий потолок: лучше отправить на ручную проверку, чем держать
      // очередь 10 минут, как было с LUCoHNK16ww.
      let timer;
      const res = await Promise.race([
        check(job.youtubeId, onProgress, !!job.force),
        new Promise((_, rej) => {
          timer = setTimeout(() => rej(new Error('досмотр занял больше 3 минут')), 200000);
        })
      ]).finally(() => clearTimeout(timer));
      clearInterval(beat);
      if (res.error) throw new Error(res.error);
      log(`итог ${job.youtubeId}: ${res.verdict} ${res.reasons && res.reasons.length ? '— ' + res.reasons.join(', ') : ''}`);
      await api('/api/deep/result', {
        method: 'POST',
        body: JSON.stringify({
          id: job.id,
          verdict: res.verdict,
          reasons: res.reasons || [],
          frames: res.frames || 0,
          heard: res.heard || '',
          tookSec: res.tookSec || 0
        })
      });
    } catch (e) {
      clearInterval(beat);
      const raw = String(e.message || '');
      const msg = /yt-dlp|Command failed|ffmpeg|ENOTFOUND|timeout/i.test(raw)
        ? 'не удалось получить ролик — проверка не удалась, пробую ещё раз'
        : raw.slice(0, 180);
      log(`ошибка ${job.youtubeId}: ${msg}`);
      try {
        await api('/api/deep/error', { method: 'POST', body: JSON.stringify({ id: job.id, error: msg }) });
      } catch {}
    }
  }
})();
