'use strict';
// Отзыв ключа плеера: утёкший ключ перестаёт пускать и перегенерируется
// только у своего канала — остальные стримеры OBS не перенастраивают.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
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
const print = s => crypto.createHash('sha256').update(String(s)).digest('hex');

const stateFile = path.join(os.tmpdir(), `playerkey-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
const brainDb = path.join(os.tmpdir(), `playerkey-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);

async function boot(extraEnv = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), PUBLIC_URL: `http://127.0.0.1:${port}`,
      STATE_URL: '', STATE_KEY: '', STATE_NS: '', STATE_FILE: stateFile,
      USE_LOCAL_STATE: '1', DISABLE_TWITCH: '1', SKIP_YTDLP: '1', BRAIN_DB: brainDb,
      OWNER_USERNAME: 'owner_test', BOT_PASSWORD: 'p', BOT_KEY: 'k',
      DISABLE_INSTANCE_GUARD: '1',
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const stop = () => { try { child.kill('SIGKILL'); } catch {} };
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

const playerKeyOf = body => {
  const m = String(body?.obsPlayerPath || '').match(/[?&]key=([^&]+)/);
  return m ? decodeURIComponent(m[1]) : '';
};

test('leaked player key is rejected and rotated for its own channel only', async () => {
  let a;
  try {
    // Первый запуск: два канала, у каждого свой ключ.
    let s = await boot();
    let keyA, keyB;
    try {
      const reg = await s.api('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: 'chan_a', password: 'pass12345' }) });
      a = reg.cookies.match(/sid=[^;]+/)[0];
      const reg2 = await s.api('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: 'chan_b', password: 'pass12345' }) });
      const b = reg2.cookies.match(/sid=[^;]+/)[0];
      keyA = playerKeyOf((await s.api('/api/queue', {}, a)).body);
      keyB = playerKeyOf((await s.api('/api/queue', {}, b)).body);
    } finally { s.stop(); }
    await sleep(400);

    assert.ok(keyA, 'у канала должен быть ключ плеера');
    assert.ok(keyB && keyB !== keyA, 'второй канал должен получить другой ключ');

    // Второй запуск с отзывом ключа первого канала.
    s = await boot({ PLAYER_KEY_REVOKED: print(keyA) });
    try {
      const denied = await fetch(`http://127.0.0.1:${s.port}/api/player/state?key=${encodeURIComponent(keyA)}`);
      assert.equal(denied.status, 403, 'утёкший ключ не должен пускать');

      const okB = await fetch(`http://127.0.0.1:${s.port}/api/player/state?key=${encodeURIComponent(keyB)}`);
      assert.equal(okB.status, 200, 'ключ другого канала не трогаем');

      const q = await s.api('/api/queue', {}, a);
      const freshA = playerKeyOf(q.body);
      assert.ok(freshA && freshA !== keyA, 'каналу выдан новый ключ');

      const okFresh = await fetch(`http://127.0.0.1:${s.port}/api/player/state?key=${encodeURIComponent(freshA)}`);
      assert.equal(okFresh.status, 200, 'новый ключ работает');
    } finally { s.stop(); }
  } finally {
    for (const f of [stateFile, brainDb, brainDb + '-wal', brainDb + '-shm']) {
      try { fs.unlinkSync(f); } catch {}
    }
  }
});
