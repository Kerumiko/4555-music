'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const mfa = require('../lib/mfa.cjs');

const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); });
});

async function boot() {
  const port = await freePort();
  const tmp = n => path.join(os.tmpdir(), `mfa-${n}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const stateFile = tmp('state') + '.json';
  const brainDb = tmp('brain') + '.db';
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
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/api/health`); if (r.ok) break; } catch {}
    await sleep(150);
  }
  const api = async (p, o = {}, cookie, botKey) => {
    const headers = { 'content-type': 'application/json' };
    if (cookie) headers.cookie = cookie;
    if (botKey) headers['x-bot-key'] = botKey;
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { ...o, headers });
    return {
      status: r.status,
      cookies: (r.headers.getSetCookie?.() || []).join(';'),
      body: await r.json().catch(() => null)
    };
  };
  return { port, api, stop };
}

test('owner password login requires TOTP and recovery codes work once', async () => {
  const s = await boot();
  try {
    const reg = await s.api('/api/auth/register', {
      method: 'POST', body: JSON.stringify({ username: 'mfauser', password: 'pass12345' })
    });
    const cookie = reg.cookies.match(/sid=[^;]+/)[0];
    assert.equal((await s.api('/api/admin/user', {
      method: 'POST', body: JSON.stringify({ username: 'mfauser', role: 'owner' })
    }, cookie, 'k')).status, 200);

    const setup = await s.api('/api/mfa/setup', { method: 'POST' }, cookie);
    assert.equal(setup.status, 200);
    assert.match(setup.body.secret, /^[A-Z2-7]{32}$/);
    assert.ok(setup.body.url.startsWith('otpauth://totp/'));

    const code = () => mfa.codeAt(setup.body.secret, Math.floor(Date.now() / 30000));
    const enabled = await s.api('/api/mfa/enable', {
      method: 'POST', body: JSON.stringify({ code: code() })
    }, cookie);
    assert.equal(enabled.status, 200);
    assert.equal(enabled.body.recovery.length, 8);

    const login = (extra = {}) => s.api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'mfauser', password: 'pass12345', ...extra })
    });

    const noCode = await login();
    assert.equal(noCode.status, 403);
    assert.equal(noCode.body.mfa, true);

    const withCode = await login({ code: code() });
    assert.equal(withCode.status, 200);

    const recovery = enabled.body.recovery[0];
    assert.equal((await login({ code: recovery })).status, 200);
    const reused = await login({ code: recovery });
    assert.equal(reused.status, 403, 'резервный ключ одноразовый');
  } finally { s.stop(); }
});
