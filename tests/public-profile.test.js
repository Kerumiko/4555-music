'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function freePort() {
  const net = require('node:net');
  return new Promise(resolve => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function boot(t, seed) {
  const port = await freePort();
  const stateFile = path.join(os.tmpdir(), `prof-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  if (seed) fs.writeFileSync(stateFile, JSON.stringify({ ...seed, _meta: { savedAt: Date.now() } }));
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), PUBLIC_URL: base,
      STATE_URL: '', STATE_KEY: '', STATE_NS: '', STATE_FILE: stateFile,
      USE_LOCAL_STATE: '1', DISABLE_TWITCH: '1', DISABLE_INSTANCE_GUARD: '1',
      SKIP_YTDLP: '1', OWNER_USERNAME: 'owner_test',
      BOT_PASSWORD: 'p', BOT_KEY: 'k'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  t.after(() => {
    try { child.kill('SIGKILL'); } catch {}
    try { fs.unlinkSync(stateFile); } catch {}
    try { fs.unlinkSync(stateFile + '.sessions.json'); } catch {}
  });

  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/api/health')).ok) { ready = true; break; } } catch {}
    await sleep(150);
  }
  assert.equal(ready, true, 'сервер должен подняться: ' + log.slice(-500));
  return { base, stateFile, child };
}

test('роль при регистрации и публичный профиль работают без публичных заказов', async t => {
  const { base } = await boot(t);
  const register = async (username, accountType) => {
    const r = await fetch(base + '/api/auth/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password: 'pass12345', accountType })
    });
    assert.equal(r.status, 200);
    const cookie = (r.headers.getSetCookie?.() || []).join(';').match(/sid=[^;]+/)[0];
    const me = await (await fetch(base + '/api/auth/me', { headers: { cookie } })).json();
    return { cookie, user: me.user };
  };

  const s = await register('prof_streamer', 'streamer');
  assert.equal(s.user.accountType, 'streamer');
  const v = await register('prof_viewer', 'viewer');
  assert.equal(v.user.accountType, 'viewer');

  const page = await fetch(base + '/p/prof_streamer');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /profile\.js/);
  assert.ok(!html.includes('__ASSET_VERSION__'), 'версия ассетов должна быть подставлена');

  const pubProf = await (await fetch(base + '/api/public/profile/prof_viewer')).json();
  assert.equal(pubProf.username, 'prof_viewer');
  assert.equal(pubProf.accountType, 'viewer');
  assert.ok(Array.isArray(pubProf.requesters));
  assert.ok(Array.isArray(pubProf.tracks));
  assert.ok(Array.isArray(pubProf.spenders));

  // Публичные заказы у нового пользователя выключены по умолчанию, но
  // рейтинг и профиль всё равно должны быть доступны.
  const board = await fetch(base + '/api/public/leaderboard/prof_streamer');
  assert.equal(board.status, 200);
  const b = await board.json();
  assert.ok(Array.isArray(b.tracks));

  // Из рейтинга должен быть переход на публичный профиль.
  const orderJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'order.js'), 'utf8');
  assert.match(orderJs, /href="\/p\/\$\{encodeURIComponent\(name\)\}"/,
    'leaderboard rows must link to public profiles');
});

test('старые аккаунты получают роль по подключённому каналу', async t => {
  const seed = {
    users: {
      users: [
        { id: 'old_streamer', username: 'old_streamer', lower: 'old_streamer', role: 'user', provider: 'twitch', createdAt: 1 },
        { id: 'old_viewer', username: 'old_viewer', lower: 'old_viewer', role: 'user', provider: 'local', createdAt: 1 }
      ],
      sessions: []
    },
    userSettings: { old_streamer: { twitch: { broadcasterId: '42', login: 'old_streamer' } } }
  };
  const { base, stateFile } = await boot(t, seed);
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const byId = Object.fromEntries((saved.users.users || []).map(u => [u.id, u]));
  assert.equal(byId.old_streamer.accountType, 'streamer');
  assert.equal(byId.old_viewer.accountType, 'viewer');

  const p = await (await fetch(base + '/api/public/profile/old_streamer')).json();
  assert.equal(p.accountType, 'streamer');
  assert.equal(p.channel, 'old_streamer');
});

test('зритель без аккаунта находится по Twitch-нику из заказов', async t => {
  const seed = {
    queues: {
      owner: { items: [
        { id: 'a', requester: 'Тётя_Мотя', youtubeId: 'aaaaaaaaaaa', title: 'Трек 1', status: 'done', via: 'twitch', paid: 0 }
      ] }
    }
  };
  const { base } = await boot(t, seed);
  const r = await fetch(base + '/api/public/profile/' + encodeURIComponent('тётя_мотя'));
  assert.equal(r.status, 200);
  const p = await r.json();
  assert.equal(p.accountType, 'viewer');
  assert.equal(p.username, 'Тётя_Мотя');
  assert.equal(p.total, 1);
  assert.equal(p.tracks[0].title, 'Трек 1');

  const missing = await fetch(base + '/api/public/profile/nobody_here');
  assert.equal(missing.status, 404);
});
