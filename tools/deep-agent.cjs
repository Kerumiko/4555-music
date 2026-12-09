// Локальный агент глубокого досмотра. Несколько воркеров проверяют
// разные заказы одновременно (сервер сам помечает заказ «в работе»).
//
//   node tools/deep-agent.cjs
const fs = require('fs');
const path = require('path');
const { check, warm } = require('./deep-check.cjs');

const ROOT = path.join(__dirname, '..');
const LOG = path.join(ROOT, 'data', 'deep-agent.log');
const PARALLEL = Math.max(1, Math.min(4, Number(process.env.DEEP_PARALLEL) || 3));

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
const BASES = [...new Set([BASE, RENDER, WORKER])];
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

async function worker(n) {
  const tag = `#${n}`;
  for (;;) {
    let job = null;
    try {
      const r = await api('/api/deep/next');
      job = r.item;
    } catch (e) {
      log(`${tag} очередь недоступна: ${e.message}`);
      await sleep(10000);
      continue;
    }
    if (!job) { await sleep(3000 + n * 700); continue; }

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
    try {
      let timer;
      const res = await Promise.race([
        check(job.youtubeId, onProgress, !!job.force, path.join(ROOT, 'data', 'deep', `${job.id}-${n}`),
          { disabled: job.modDisabled || [] }),
        new Promise((_, rej) => {
          timer = setTimeout(() => rej(new Error('досмотр занял больше 5 минут')), 300000);
        })
      ]).finally(() => clearTimeout(timer));
      clearInterval(beat);
      if (res.error) throw new Error(res.error);
      log(`${tag} итог ${job.youtubeId}: ${res.verdict} ${res.reasons && res.reasons.length ? '— ' + res.reasons.join(', ') : ''}`);
      await api('/api/deep/result', {
        method: 'POST',
        body: JSON.stringify({
          id: job.id, token: job.token, verdict: res.verdict, reasons: res.reasons || [],
          frames: res.frames || 0, heard: res.heard || '', tookSec: res.tookSec || 0
        })
      });
    } catch (e) {
      clearInterval(beat);
      const raw = String(e.message || '');
      const msg = /yt-dlp|Command failed|ffmpeg|ENOTFOUND|timeout/i.test(raw)
        ? `не удалось получить ролик: ${raw.slice(0, 180)}`
        : raw.slice(0, 180);
      log(`${tag} ошибка ${job.youtubeId}: ${msg}`);
      try {
        await api('/api/deep/error', { method: 'POST', body: JSON.stringify({ id: job.id, token: job.token, error: msg }) });
      } catch {}
    }
  }
}

(async () => {
  if (!KEY) { log('BOT_KEY не найден в .env'); process.exit(1); }
  log(`агент запущен, воркеров: ${PARALLEL}`);
  try {
    const r = await api('/api/deep/reset', { method: 'POST', body: '{}' });
    if (r.requeued) log(`вернул в очередь ${r.requeued} трек(ов)`);
  } catch (e) { log('reset не удался: ' + e.message); }
  // Речь распознаёт NVIDIA, когда есть ключ. Тогда локальный whisper (500 МБ
  // моделей и ~200 МБ RAM) не нужен вовсе — это и есть путь для VPS/сервера.
  if (require('./nvidia.cjs').enabled()) log('слух через NVIDIA — локальная модель не грузится');
  else warm().then(() => log('модель речи прогрета')).catch(e => log('прогрев не удался: ' + e.message));
  await Promise.all(Array.from({ length: PARALLEL }, (_, i) => worker(i + 1)));
})();
