'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const mfa = require('../lib/mfa.cjs');

const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); });
});

async function boot(seed) {
  const port = await freePort();
  const tmp = n => path.join(os.tmpdir(), `mfa-${n}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const stateFile = tmp('state') + '.json';
  const brainDb = tmp('brain') + '.db';
  // Стартовое состояние: тесту нужен готовый owner, а повышать роль через
  // API больше нельзя — бот не должен иметь админ-прав.
  if (seed) fs.writeFileSync(stateFile, JSON.stringify(seed));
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
  const salt = crypto.randomBytes(16).toString('hex');
  const passHash = 'scrypt$' + salt + '$' + crypto.scryptSync('pass12345', salt, 64).toString('hex');
  const s = await boot({
    users: {
      users: [{
        id: 'ownermfa', username: 'mfauser', lower: 'mfauser', role: 'owner',
        provider: 'local', passHash, createdAt: Date.now()
      }],
      sessions: []
    },
    _meta: { savedAt: Date.now() }
  });
  try {
    const reg = await s.api('/api/auth/login', {
      method: 'POST', body: JSON.stringify({ username: 'mfauser', password: 'pass12345' })
    });
    assert.equal(reg.status, 200);
    const cookie = reg.cookies.match(/sid=[^;]+/)[0];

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

test('bot key has no owner powers and cannot log in with a password', async () => {
  const s = await boot();
  try {
    await s.api('/api/auth/register', {
      method: 'POST', body: JSON.stringify({ username: 'victim', password: 'pass12345' })
    });
    const asBot = (p, body) => s.api(p, {
      method: 'POST', body: JSON.stringify(body || {})
    }, null, 'k');

    assert.equal((await asBot('/api/admin/user', { username: 'victim', banned: true })).status, 403,
      'бот не должен банить');
    assert.equal((await asBot('/api/admin/coins', { username: 'victim', amount: 1000 })).status, 403,
      'бот не должен начислять монеты');
    assert.equal((await s.api('/api/twitch/debug', {}, null, 'k')).status, 403,
      'диагностика каналов — только владелец');
    assert.equal((await s.api('/api/mfa/status', {}, null, 'k')).status, 401,
      '2FA боту недоступна');
    assert.equal((await asBot('/api/mfa/setup')).status, 403,
      'бот не может менять 2FA владельца');
    assert.equal((await s.api('/api/obs/tunnel', {}, null, 'k')).status, 403,
      'адрес OBS — только владелец');
    assert.equal((await s.api('/api/obs/tunnel', {
      method: 'PUT', body: JSON.stringify({ url: 'wss://evil.test' })
    }, null, 'k')).status, 403, 'бот не может менять адрес OBS через админ-маршрут');
    assert.equal((await s.api('/api/store/status', {}, null, 'k')).status, 403,
      'диагностика хранилища — только владелец');

    // При этом свои служебные маршруты бот сохраняет.
    assert.equal((await s.api('/api/deep/next', {}, null, 'k')).status, 200);
    assert.equal((await s.api('/api/obs/tunnel/publish', {
      method: 'PUT', body: JSON.stringify({ url: 'wss://tunnel.test' })
    }, null, 'k')).status, 200, 'агент должен публиковать адрес своего туннеля');

    // Пароль сервисного аккаунта не должен пускать в панель.
    const login = await s.api('/api/auth/login', {
      method: 'POST', body: JSON.stringify({ username: '4555_bot', password: 'p' })
    });
    assert.equal(login.status, 403);
  } finally { s.stop(); }
});

test('owner can grant coins: admin log must not reference an undefined user', async () => {
  const salt = crypto.randomBytes(16).toString('hex');
  const passHash = 'scrypt$' + salt + '$' + crypto.scryptSync('pass12345', salt, 64).toString('hex');
  const s = await boot({
    users: {
      users: [{
        id: 'ownercoins', username: 'coinowner', lower: 'coinowner', role: 'owner',
        provider: 'local', passHash, createdAt: Date.now()
      }],
      sessions: []
    },
    _meta: { savedAt: Date.now() }
  });
  try {
    const login = await s.api('/api/auth/login', {
      method: 'POST', body: JSON.stringify({ username: 'coinowner', password: 'pass12345' })
    });
    assert.equal(login.status, 200);
    const cookie = login.cookies.match(/sid=[^;]+/)[0];
    const reg = await s.api('/api/auth/register', {
      method: 'POST', body: JSON.stringify({ username: 'victim', password: 'pass12345' })
    });
    assert.equal(reg.status, 200);

    const grant = await s.api('/api/admin/coins', {
      method: 'POST', body: JSON.stringify({ username: 'victim', amount: 100 })
    }, cookie);
    assert.equal(grant.status, 200);
    assert.equal(grant.body.after, 100);
  } finally { s.stop(); }
});
