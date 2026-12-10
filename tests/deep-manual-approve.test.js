'use strict';
// Регресс на «всё приходит на ручное одобрение»: если хозяин одобрил заказ,
// пока агент ещё проверял, результат досмотра должен приниматься, а не
// отбрасываться как «Трек не найден». Иначе вердикт теряется, и каждый заказ
// приходится одобрять руками.
const { test } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); });
});

async function boot() {
  const port = await freePort();
  const tmp = name => path.join(os.tmpdir(), `deepman-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const stateFile = tmp('state') + '.json';
  const brainDb = tmp('db') + '.db';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), PUBLIC_URL: `http://127.0.0.1:${port}`,
      STATE_URL: '', STATE_KEY: '', STATE_NS: '', STATE_FILE: stateFile,
      USE_LOCAL_STATE: '1', DISABLE_TWITCH: '1', SKIP_YTDLP: '1', BRAIN_DB: brainDb,
      OWNER_USERNAME: 'owner_test', BOT_PASSWORD: 'p', BOT_KEY: 'k',
      DISABLE_INSTANCE_GUARD: '1'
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
  const api = async (p, o = {}, cookie) => {
    const headers = { 'content-type': 'application/json' };
    if (cookie) headers.cookie = cookie;
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { ...o, headers });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const bot = async (p, o = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      ...o, headers: { 'content-type': 'application/json', 'x-bot-key': 'k' }
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const reg = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'deepman', password: 'pass12345' })
  });
  const cookie = (reg.headers.getSetCookie?.() || []).join(';').match(/sid=[^;]+/)[0];
  return { port, api, bot, cookie, stop };
}

async function addPending(s) {
  await s.api('/api/settings', {
    method: 'POST', body: JSON.stringify({ cooldownSec: 0, requireModeration: true })
  }, s.cookie);
  const add = await s.api('/api/queue', {
    method: 'POST', body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' })
  }, s.cookie);
  assert.equal(add.status, 200, JSON.stringify(add.body));
  // Ждём, пока заказ появится как pending.
  for (let i = 0; i < 60; i++) {
    const q = await s.api('/api/queue', {}, s.cookie);
    const p = (q.body.pending || []).find(it => it.youtubeId === 'dQw4w9WgXcQ');
    if (p) return p;
    await sleep(150);
  }
  throw new Error('заказ не попал в pending');
}

test('результат досмотра принимается, если хозяин успел одобрить трек вручную', async () => {
  const s = await boot();
  try {
    const pending = await addPending(s);
    // Агент забирает заказ в работу (появляется токен).
    const next = await s.bot('/api/deep/next');
    assert.equal(next.status, 200);
    assert.ok(next.body.item, 'агент должен получить заказ');
    const job = next.body.item;
    assert.equal(job.youtubeId, 'dQw4w9WgXcQ');
    assert.ok(job.token, 'у заказа должен быть токен проверки');

    // Хозяин одобряет вручную, пока проверка ещё идёт.
    const approve = await s.api(`/api/queue/${encodeURIComponent(pending.id)}/approve`, { method: 'POST' }, s.cookie);
    assert.equal(approve.status, 200, JSON.stringify(approve.body));

    // Агент присылает результат со старым токеном — должен быть принят.
    const result = await s.bot('/api/deep/result', {
      method: 'POST',
      body: JSON.stringify({
        id: job.id, token: job.token, youtubeId: job.youtubeId,
        verdict: 'CLEAN', reasons: [], frames: 3, heard: '', tookSec: 12
      })
    });
    assert.equal(result.status, 200, 'результат досмотра не должен теряться: ' + JSON.stringify(result.body));
    assert.equal(result.body.ok, true);

    // Трек не снят — ручное одобрение в силе.
    const q = await s.api('/api/queue', {}, s.cookie);
    const item = [...(q.body.queue || []), ...(q.body.now ? [q.body.now] : []), ...(q.body.last || [])]
      .find(it => it.id === pending.id);
    assert.ok(item, 'заказ должен остаться в очереди');
    assert.notEqual(item.status, 'removed', 'одобренный вручную трек нельзя снимать');
    assert.notEqual(item.status, 'rejected');
  } finally { s.stop(); }
});

test('вердикт с риском не снимает трек, одобренный вручную', async () => {
  const s = await boot();
  try {
    const pending = await addPending(s);
    const next = await s.bot('/api/deep/next');
    assert.ok(next.body.item, 'агент должен получить заказ');
    const job = next.body.item;

    await s.api(`/api/queue/${encodeURIComponent(pending.id)}/approve`, { method: 'POST' }, s.cookie);

    const result = await s.bot('/api/deep/result', {
      method: 'POST',
      body: JSON.stringify({
        id: job.id, token: job.token, youtubeId: job.youtubeId,
        verdict: 'REVIEW', reasons: ['profanity'], frames: 2, heard: '', tookSec: 9
      })
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));

    const q = await s.api('/api/queue', {}, s.cookie);
    const item = [...(q.body.queue || []), ...(q.body.now ? [q.body.now] : []), ...(q.body.last || [])]
      .find(it => it.id === pending.id);
    assert.ok(item, 'заказ должен остаться');
    assert.notEqual(item.status, 'removed', 'ручное одобрение сильнее вердикта');
    assert.notEqual(item.status, 'rejected');
  } finally { s.stop(); }
});
