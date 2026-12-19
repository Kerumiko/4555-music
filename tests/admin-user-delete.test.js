// Полное удаление аккаунта владельцем: вместе с пользователем уходят
// очередь, настройки, баланс и прочие данные — «ботовские» акки не воскресают.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(resolve => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => {
    const port = s.address().port;
    s.close(() => resolve(port));
  });
});

const SALT = '0123456789abcdef0123456789abcdef';
const passHash = 'scrypt$' + SALT + '$' + crypto.scryptSync('pass12345', SALT, 64).toString('hex');
const OWNER_TOKEN = 'owner-session-token';
const OWNER_HASH = crypto.createHash('sha256').update(OWNER_TOKEN).digest('hex');

async function boot() {
  const port = await freePort();
  const stateFile = path.join(os.tmpdir(), `user-del-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  const seed = {
    users: {
      users: [
        { id: 'own1', username: 'owner1', lower: 'owner1', role: 'owner', provider: 'local', passHash, createdAt: 1 },
        { id: 'junk1', username: 'junk1', lower: 'junk1', role: 'user', provider: 'local', passHash, createdAt: 1 },
        { id: 'keep1', username: 'keep1', lower: 'keep1', role: 'user', provider: 'local', passHash, createdAt: 1 }
      ],
      sessions: [{ hash: OWNER_HASH, userId: 'own1', exp: Date.now() + 3600e3 }]
    },
    userSettings: { junk1: { playerKey: 'oldkey', twitch: { login: 'junk1' } }, keep1: { twitch: { login: 'keep1' } } },
    queues: { junk1: { items: [{ id: 'a', status: 'done' }] }, keep1: { items: [] } },
    balances: { junk1: { balance: 5 }, keep1: { balance: 1 } },
    secrets: { junk1: { accessToken: 'x' } }
  };
  fs.writeFileSync(stateFile, JSON.stringify({ ...seed, _meta: { savedAt: Date.now() } }));
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), PUBLIC_URL: base,
      STATE_URL: '', STATE_KEY: '', STATE_NS: '', STATE_FILE: stateFile,
      USE_LOCAL_STATE: '1', DISABLE_TWITCH: '1', SKIP_YTDLP: '1',
      OWNER_USERNAME: 'owner1', BOT_PASSWORD: 'p', BOT_KEY: 'k'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  const stop = () => {
    try { child.kill('SIGKILL'); } catch {}
    for (const f of [stateFile, stateFile + '.sessions.json']) {
      try { fs.unlinkSync(f); } catch {}
    }
  };
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/api/health')).ok) return { base, stop, stateFile }; } catch {}
    await sleep(150);
  }
  stop();
  throw new Error('сервер не поднялся: ' + log.slice(-500));
}

test('владелец удаляет аккаунт целиком, а сервисный бот защищён', async t => {
  const { base, stop, stateFile } = await boot();
  t.after(stop);
  const cookie = 'sid=' + OWNER_TOKEN;
  const del = async username => {
    const r = await fetch(base + '/api/admin/user/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ username })
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  const anon = await fetch(base + '/api/admin/user/delete', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'junk1' })
  });
  assert.equal(anon.status, 401, 'без сессии удалять нельзя');

  const del1 = await del('junk1');
  assert.equal(del1.status, 200, 'владелец удаляет аккаунт');
  assert.equal(del1.body.purged.settings, true, 'настройки канала удалены');
  assert.equal(del1.body.purged.queues, true, 'очередь удалена');
  assert.equal(del1.body.purged.balance, true, 'баланс удалён');
  assert.equal(del1.body.hadSecrets, true, 'токены удалены');

  const bot = await del('4555_bot');
  assert.equal(bot.status, 403, 'сервисный аккаунт бота удалять нельзя');
  const self = await del('owner1');
  assert.equal(self.status, 403, 'владельца удалить нельзя');

  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const names = (saved.users.users || []).map(u => u.username);
  assert.ok(!names.includes('junk1'), 'пользователь удалён из users');
  assert.ok(names.includes('keep1'), 'другие пользователи не тронуты');
  assert.ok(!saved.userSettings.junk1, 'настройки не воскресают из KV');
  assert.ok(!saved.queues.junk1, 'очередь не воскресает из KV');
  assert.ok(!saved.secrets.junk1, 'токены не воскресают из KV');

  const prof = await fetch(base + '/api/public/profile/junk1');
  assert.equal(prof.status, 404, 'публичный профиль удалён');
  const kept = await fetch(base + '/api/public/profile/keep1');
  assert.equal(kept.status, 200, 'живой аккаунт остался');
});
