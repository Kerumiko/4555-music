'use strict';
// Отзыв скомпрометированного ключа агента: ключ, попавший в репозиторий,
// больше не принимается, вместо него выдаётся новый.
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

async function boot(extraEnv = {}) {
  const port = await freePort();
  const tmp = n => path.join(os.tmpdir(), `botkey-${n}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const stateFile = tmp('state') + '.json';
  const brainDb = tmp('brain') + '.db';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), PUBLIC_URL: `http://127.0.0.1:${port}`,
      STATE_URL: '', STATE_KEY: '', STATE_NS: '', STATE_FILE: stateFile,
      USE_LOCAL_STATE: '1', DISABLE_TWITCH: '1', SKIP_YTDLP: '1', BRAIN_DB: brainDb,
      OWNER_USERNAME: 'owner_test', BOT_PASSWORD: 'p',
      DISABLE_INSTANCE_GUARD: '1',
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let out = '';
  child.stdout.on('data', b => { out += b.toString(); });
  child.stderr.on('data', b => { out += b.toString(); });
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
  const heartbeat = async key => {
    const r = await fetch(`http://127.0.0.1:${port}/api/deep/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bot-key': key },
      body: JSON.stringify({ id: 'no-such-track' })
    });
    return r.status;
  };
  return { port, out: () => out, stop, heartbeat };
}

test('revoked bot key from env is replaced with a fresh one', async () => {
  const leaked = 'leaked-key-for-test';
  const s = await boot({ BOT_KEY: leaked, BOT_KEY_REVOKED: print(leaked) });
  try {
    // Старый ключ больше не пускает: без входа 401, а не «трек не найден» (404).
    assert.equal(await s.heartbeat(leaked), 401);

    const m = s.out().match(/\[bot\] (?:использую ключ агента из KV|новый ключ агента): (\S+)/);
    assert.ok(m, 'сервер должен сообщить действующий ключ');
    const fresh = m[1];
    assert.notEqual(fresh, leaked);

    // Новый ключ авторизуется: маршрут отвечает 404 «трек не найден», а не 401.
    assert.equal(await s.heartbeat(fresh), 404);
  } finally { s.stop(); }
});

test('public test bot key is revoked even from KV', async () => {
  const key = 'test-bot-key';
  const s = await boot({ BOT_KEY: key });
  try {
    assert.equal(await s.heartbeat(key), 401);
    const m = s.out().match(/\[bot\] (?:новый ключ агента|использую ключ агента из KV): (\S+)/);
    assert.ok(m, 'сервер должен выдать действующий ключ');
    assert.notEqual(m[1], key);
    assert.equal(await s.heartbeat(m[1]), 404);
  } finally { s.stop(); }
});

test('env bot key still wins when it is not revoked', async () => {
  const key = 'good-key-for-test';
  const s = await boot({ BOT_KEY: key, BOT_KEY_REVOKED: '' });
  try {
    assert.equal(await s.heartbeat(key), 404);
    assert.equal(await s.heartbeat('nope'), 401);
    assert.equal(/\[bot\] новый ключ агента/.test(s.out()), false);
  } finally { s.stop(); }
});
