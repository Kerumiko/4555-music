'use strict';
// Сессии вынесены из документа users в отдельные ключи sess:<hash>.
// Тест живой: вход, рестарт процесса, проверка cookie и выход.
const test = require('node:test');
const assert = require('node:assert/strict');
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

const waitExit = child => new Promise(resolve => {
  if (child.exitCode !== null || child.signalCode !== null) return resolve();
  child.once('exit', () => resolve());
});

async function boot(stateFile, port) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), PUBLIC_URL: `http://127.0.0.1:${port}`,
      STATE_URL: '', STATE_KEY: '', STATE_NS: '', STATE_FILE: stateFile,
      USE_LOCAL_STATE: '1', DISABLE_TWITCH: '1', SKIP_YTDLP: '1',
      DISABLE_INSTANCE_GUARD: '1', TOKEN_KEY: ''
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let err = '';
  child.stderr.on('data', d => { err = (err + d).slice(-2000); });
  // Под общей нагрузкой (полный npm test) старт сервера может занять больше
  // 12 секунд. Ждём до 40 с и падаем с понятной причиной, а не с ECONNREFUSED
  // на случайном порту.
  let ready = false;
  for (let i = 0; i < 200 && !ready; i++) {
    if (child.exitCode !== null) break;
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) ready = true;
    } catch {}
    if (!ready) await sleep(200);
  }
  if (!ready) {
    try { child.kill('SIGKILL'); } catch {}
    throw new Error(`server.js не поднялся на порту ${port} за 40с. stderr: ${err.trim() || '(пусто)'}`);
  }
  return child;
}

test('sessions live in sess:<hash> keys and survive a process restart', async () => {
  const port = await freePort();
  const stateFile = path.join(os.tmpdir(), `sess-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  const sessFile = stateFile + '.sessions.json';
  let child = await boot(stateFile, port);
  try {
    const reg = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'sessionuser', password: 'pass12345' })
    });
    assert.equal(reg.status, 200);
    const cookie = (reg.headers.getSetCookie?.() || []).join(';').match(/sid=[^;]+/)[0];
    assert.ok(cookie, 'login must set sid cookie');

    const local = JSON.parse(fs.readFileSync(sessFile, 'utf8'));
    const keys = Object.keys(local);
    assert.ok(keys.some(k => /^sess:[a-f0-9]{64}$/.test(k)), 'session must be a separate sess: key');
    assert.ok(keys.some(k => /^sessidx:/.test(k)), 'per-user session index must exist');
    const users = JSON.parse(fs.readFileSync(stateFile, 'utf8')).users || {};
    assert.ok(!users.sessions || users.sessions.length === 0,
      'users document must not store the session array');

    child.kill('SIGKILL');
    await waitExit(child);
    child = await boot(stateFile, port);
    const me = await fetch(`http://127.0.0.1:${port}/api/auth/me`, { headers: { cookie } });
    assert.equal(me.status, 200, 'cookie must survive a restart');
    const body = await me.json();
    assert.equal(body.user.username, 'sessionuser');

    const out = await fetch(`http://127.0.0.1:${port}/api/auth/logout`, {
      method: 'POST', headers: { cookie }
    });
    assert.equal(out.status, 200);
    const after = JSON.parse(fs.readFileSync(sessFile, 'utf8'));
    assert.ok(!Object.keys(after).some(k => k.startsWith('sess:')), 'logout must delete the session key');
  } finally {
    try { child.kill('SIGKILL'); } catch {}
    for (const f of [stateFile, sessFile, sessFile + '.tmp']) {
      try { fs.unlinkSync(f); } catch {}
    }
  }
});
