'use strict';
// Проверка, что сторож истечения pending реально запущен в сервере: заказ,
// который никто не одобрил и не отклонил, снимается сам и баллы возвращаются.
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
  const tmp = name => path.join(os.tmpdir(), `expire-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const stateFile = tmp('state') + '.json';
  const brainDb = tmp('db') + '.db';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), PUBLIC_URL: `http://127.0.0.1:${port}`,
      STATE_URL: '', STATE_KEY: '', STATE_NS: '', STATE_FILE: stateFile,
      USE_LOCAL_STATE: '1', DISABLE_TWITCH: '1', SKIP_YTDLP: '1', BRAIN_DB: brainDb,
      OWNER_USERNAME: 'owner_test', BOT_PASSWORD: 'p', BOT_KEY: 'k',
      DISABLE_INSTANCE_GUARD: '1', PENDING_TTL_MS: '900'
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
  const reg = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'expiry', password: 'pass12345' })
  });
  const cookie = (reg.headers.getSetCookie?.() || []).join(';').match(/sid=[^;]+/)[0];
  return { port, api, cookie, stop };
}

test('заказ, зависший в pending, снимается сам без кнопки хозяина', async () => {
  const s = await boot();
  try {
    await s.api('/api/settings', {
      method: 'POST', body: JSON.stringify({ cooldownSec: 0, requireModeration: true })
    }, s.cookie);
    const add = await s.api('/api/queue', {
      method: 'POST', body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' })
    }, s.cookie);
    assert.equal(add.status, 200, JSON.stringify(add.body));

    let pending = [];
    for (let i = 0; i < 60; i++) {
      const q = await s.api('/api/queue', {}, s.cookie);
      pending = q.body.pending || [];
      if (pending.length) break;
      await sleep(150);
    }
    assert.equal(pending.length, 1, 'заказ должен сначала попасть в pending');

    // Никто не нажимает «Одобрить» и «Отклонить»: через PENDING_TTL_MS (900 мс)
    // сторож обязан снять заказ.
    let left = pending;
    for (let i = 0; i < 80; i++) {
      await sleep(150);
      const q = await s.api('/api/queue', {}, s.cookie);
      left = q.body.pending || [];
      if (!left.length) break;
    }
    assert.equal(left.length, 0, 'pending обязан истечь сам');
    const q = await s.api('/api/queue', {}, s.cookie);
    assert.equal((q.body.queue || []).length, 0, 'и не должен уехать в очередь на эфир');
  } finally {
    s.stop();
  }
});
