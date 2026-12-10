'use strict';
// Регресс на «показал и резко выключил»: если реальная длительность ролика
// превысила лимит уже во время эфира, трек нельзя обрывать. Лимит проверяется
// до старта; начавшийся трек доигрывает.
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
const playerKeyOf = body => {
  const m = String(body && body.obsPlayerPath || '').match(/[?&]key=([^&]+)/);
  return m ? decodeURIComponent(m[1]) : '';
};

async function boot() {
  const port = await freePort();
  const tmp = name => path.join(os.tmpdir(), `nocut-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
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
    return { status: r.status, cookies: (r.headers.getSetCookie?.() || []).join(';'), body: await r.json().catch(() => null) };
  };
  return { port, api, stop };
}

test('ролик длиннее лимита доигрывает, если лимит выяснился во время эфира', async () => {
  const s = await boot();
  try {
    const reg = await s.api('/api/auth/register', {
      method: 'POST', body: JSON.stringify({ username: 'nocut', password: 'pass12345' })
    });
    const cookie = reg.cookies.match(/sid=[^;]+/)[0];
    await s.api('/api/settings', {
      method: 'POST',
      body: JSON.stringify({ cooldownSec: 0, requireModeration: false, maxDurationSec: 500 })
    }, cookie);
    const key = playerKeyOf((await s.api('/api/queue', {}, cookie)).body);
    assert.ok(key, 'у канала должен быть ключ плеера');

    const add = await s.api('/api/queue', {
      method: 'POST', body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' })
    }, cookie);
    assert.equal(add.status, 200);

    // Ждём, пока трек станет текущим (starting), и подтверждаем старт плеером.
    let id = null;
    for (let i = 0; i < 80; i++) {
      const r = await s.api('/api/queue', {}, cookie);
      if (r.body && r.body.now) { id = r.body.now.id; break; }
      await sleep(200);
    }
    assert.ok(id, 'трек должен дойти до старта');
    const started = await fetch(`http://127.0.0.1:${s.port}/api/player/started?id=${encodeURIComponent(id)}&key=${encodeURIComponent(key)}`, { method: 'POST' });
    assert.equal(started.status, 200);

    // Плеер узнал длительность 900 с при лимите 500 — трек не снимаем.
    const meta = await fetch(`http://127.0.0.1:${s.port}/api/player/meta?id=${encodeURIComponent(id)}&duration=900&key=${encodeURIComponent(key)}`, { method: 'POST' });
    assert.equal(meta.status, 200);
    const mj = await meta.json();
    assert.notEqual(mj.removed, 'too long', 'нельзя резать уже начавшийся трек');

    const q = await s.api('/api/queue', {}, cookie);
    assert.ok(q.body.now && q.body.now.id === id, 'трек должен продолжать играть');
    assert.equal(q.body.now.duration, 900, 'длительность должна обновиться');
  } finally { s.stop(); }
});
