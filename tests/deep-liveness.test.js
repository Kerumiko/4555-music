'use strict';
// Регресс на «живость» локального агента.
//
// Раньше сервер считал агента живым только по опросам /api/deep/next. Когда
// все воркеры заняты, опросов нет — сервер решил, что агент мёртв, снял шлюз
// глубокого досмотра и выпустил в OBS ролик, который ещё проверялся.
// Теперь агент отдельным пингом подтверждает «я жив» (/api/deep/alive), а
// шлюз держится, пока агент отвечает.
//
// Окно «живости» укорочено через DEEP_ALIVE_MS, иначе пришлось бы ждать
// несколько минут, чтобы повторить баг.
const { test } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

const ROOT = path.join(__dirname, '..');
const BOT_KEY = 'liveness-test-key';
const ALIVE_MS = 15000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); });
});

async function boot(extraEnv = {}) {
  const port = await freePort();
  const tmp = name => path.join(os.tmpdir(), `deepalive-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const stateFile = tmp('state') + '.json';
  const brainDb = tmp('db') + '.db';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port), PUBLIC_URL: `http://127.0.0.1:${port}`,
      STATE_URL: '', STATE_KEY: '', STATE_NS: '', STATE_FILE: stateFile,
      USE_LOCAL_STATE: '1', DISABLE_TWITCH: '1', SKIP_YTDLP: '1', BRAIN_DB: brainDb,
      OWNER_USERNAME: 'owner_test', BOT_PASSWORD: 'p', BOT_KEY,
      DEEP_ALIVE_MS: String(ALIVE_MS),
      DISABLE_INSTANCE_GUARD: '1',
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const stop = () => {
    try { child.kill('SIGKILL'); } catch {}
    for (const f of [stateFile, brainDb, brainDb + '-wal', brainDb + '-shm']) {
      try { fs.unlinkSync(f); } catch {}
    }
  };
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/api/health`); if (r.ok) break; } catch {}
    await sleep(150);
  }
  const call = async (p, o = {}, cookie, bot) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      ...o,
      headers: {
        'content-type': 'application/json',
        ...(cookie ? { cookie } : {}),
        ...(bot ? { 'x-bot-key': BOT_KEY } : {})
      }
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const api = (p, o = {}, cookie) => call(p, o, cookie, false);
  // Обращения агента: ключ вместо сессии.
  const botGet = p => call(p, { method: 'GET' }, null, true);
  const botPost = (p, body) => call(p, { method: 'POST', body: JSON.stringify(body || {}) }, null, true);
  const reg = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'liva', password: 'pass12345' })
  });
  const cookie = (reg.headers.getSetCookie?.() || []).join(';').match(/sid=[^;]+/)[0];
  return { port, api, botGet, botPost, cookie, stop };
}

test('агент подтверждает живость отдельным пингом', async () => {
  const s = await boot();
  try {
    const r = await s.botPost('/api/deep/alive');
    assert.equal(r.status, 200, 'эндпоинт живости должен отвечать агенту');
    assert.equal(r.body.ok, true);
  } finally { s.stop(); }
});

test('пока агент жив, ролик под досмотром не уходит в эфир', async () => {
  const s = await boot();
  // Живой агент: пингует сервер, но очередь не опрашивает (все воркеры заняты).
  const ping = setInterval(() => { s.botPost('/api/deep/alive').catch(() => {}); }, 3000);
  try {
    await s.api('/api/settings', {
      method: 'POST', body: JSON.stringify({ cooldownSec: 0, requireModeration: false })
    }, s.cookie);

    const add = await s.api('/api/queue', {
      method: 'POST', body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' })
    }, s.cookie);
    assert.equal(add.status, 200);

    // Агент забирает ролик: с этого момента deep.state === 'running'.
    let job = null;
    for (let i = 0; i < 40; i++) {
      const r = await s.botGet('/api/deep/next');
      if (r.body && r.body.item) { job = r.body.item; break; }
      await sleep(250);
    }
    assert.ok(job, 'агент должен получить работу');

    // Ждём дольше окна живости: агент всё это время только пингует и молчит.
    // Если бы «живость» считалась по опросам очереди, сервер решил бы, что
    // агент мёртв, и выпустил бы проверяемый ролик в эфир.
    const deadline = Date.now() + ALIVE_MS + 8000;
    let item = null;
    let nowId = null;
    while (Date.now() < deadline) {
      const r = await s.api('/api/queue', {}, s.cookie);
      const all = [...(r.body.queue || []), ...(r.body.pending || []),
        ...(r.body.now ? [r.body.now] : [])];
      item = all.find(x => x.id === job.id) || null;
      nowId = r.body.now ? r.body.now.id : null;
      assert.notEqual(nowId, job.id, 'проверяемый ролик не должен уйти в эфир');
      if (item && item.sight && item.sight.state !== 'checking') break;
      await sleep(400);
    }
    assert.ok(item, 'трек должен быть в очереди');
    assert.equal(item.deep.state, 'running', 'глубокий досмотр должен идти');

    // Вердикт приходит — и только тогда трек выходит в эфир.
    await s.botPost('/api/deep/result', {
      id: job.id, token: job.token, youtubeId: job.youtubeId,
      verdict: 'CLEAN', reasons: [], frames: 0, heard: '', tookSec: 1
    });
    let playing = false;
    for (let i = 0; i < 80; i++) {
      const r = await s.api('/api/queue', {}, s.cookie);
      if (r.body.now && r.body.now.id === job.id) { playing = true; break; }
      await sleep(300);
    }
    assert.ok(playing, 'после вердикта трек должен выйти в эфир');
  } finally {
    clearInterval(ping);
    s.stop();
  }
});

test('без живого агента очередь не встаёт: трек уходит в эфир сам', async () => {
  const s = await boot();
  try {
    await s.api('/api/settings', {
      method: 'POST', body: JSON.stringify({ cooldownSec: 0, requireModeration: false })
    }, s.cookie);
    await s.api('/api/queue', {
      method: 'POST', body: JSON.stringify({ url: 'https://youtu.be/aqz-KE-bpKQ' })
    }, s.cookie);
    let playing = false;
    for (let i = 0; i < 160; i++) {
      const r = await s.api('/api/queue', {}, s.cookie);
      if (r.body.now) { playing = true; break; }
      await sleep(250);
    }
    assert.ok(playing, 'без агента очередь не должна стоять');
  } finally { s.stop(); }
});

test('проверка, брошенная агентом, не включается в эфир сама', async () => {
  // Короткие окна: агент «умирает» через 3 с, право на возвращение — 6 с,
  // сторож просыпается раз в секунду.
  const s = await boot({
    DEEP_ALIVE_MS: '3000', DEEP_JOB_MAX_MS: '6000', DEEP_WATCH_MS: '1000'
  });
  try {
    await s.api('/api/settings', {
      method: 'POST', body: JSON.stringify({ cooldownSec: 0, requireModeration: false })
    }, s.cookie);
    await s.api('/api/queue', {
      method: 'POST', body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' })
    }, s.cookie);
    // Агент забирает ролик и пропадает (пингов больше нет).
    let job = null;
    for (let i = 0; i < 40; i++) {
      const r = await s.botGet('/api/deep/next');
      if (r.body && r.body.item) { job = r.body.item; break; }
      await sleep(250);
    }
    assert.ok(job, 'агент должен получить работу');

    // Ждём дольше окна живости и права на возвращение.
    const deadline = Date.now() + 12000;
    let item = null;
    while (Date.now() < deadline) {
      const r = await s.api('/api/queue', {}, s.cookie);
      assert.notEqual(r.body.now && r.body.now.id, job.id,
        'брошенный на проверке ролик не должен сам включиться');
      const all = [...(r.body.queue || []), ...(r.body.pending || [])];
      item = all.find(x => x.id === job.id) || null;
      if (item && item.needsReview === 'deep') break;
      await sleep(300);
    }
    assert.ok(item, 'трек должен остаться в очереди');
    assert.equal(item.needsReview, 'deep',
      'после истечения срока проверка должна уйти владельцу на ручное решение');
    assert.notEqual(item.status, 'playing');
  } finally { s.stop(); }
});
