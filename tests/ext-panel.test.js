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
  const stateFile = path.join(os.tmpdir(), `ext-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(stateFile, JSON.stringify({ ...seed, _meta: { savedAt: Date.now() } }));
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), PUBLIC_URL: base,
      STATE_URL: '', STATE_KEY: '', STATE_NS: '', STATE_FILE: stateFile,
      USE_LOCAL_STATE: '1', DISABLE_TWITCH: '1', DISABLE_INSTANCE_GUARD: '1',
      SKIP_YTDLP: '1', OWNER_USERNAME: 'owner_test', BOT_PASSWORD: 'p', BOT_KEY: 'k'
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
  return { base };
}

const SEED = {
  users: { users: [
    { id: 'enot_id', username: 'enenot_', lower: 'enenot_', role: 'user', provider: 'twitch',
      accountType: 'streamer', twitchId: '42', twitchLogin: 'enenot_', createdAt: 1 }
  ], sessions: [] },
  userSettings: { enot_id: { twitch: { login: 'enenot_', broadcasterId: '4242' } } },
  queues: { enot_id: { items: [
    { id: 'a', requester: 'Тётя_Мотя', youtubeId: 'aaaaaaaaaaa', title: 'Трек 1', status: 'done', paid: 0 },
    { id: 'b', requester: 'Тётя_Мотя', youtubeId: 'bbbbbbbbbbb', title: 'Трек 2', status: 'queued', paid: 0 },
    { id: 'c', requester: 'Другой', youtubeId: 'ccccccccccc', title: 'Трек 3', status: 'queued', paid: 0 }
  ] } }
};

test('панель расширения находит канал по broadcasterId', async t => {
  const { base } = await boot(t, SEED);
  const r = await fetch(base + '/api/ext/rating?broadcaster=4242');
  assert.equal(r.status, 200);
  // Запрос идёт с ext-twitch.tv — без этого заголовка расширение не прочитает ответ.
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  const d = await r.json();
  assert.equal(d.channel, 'enenot_');
  assert.equal(d.total, 3);
  assert.equal(d.top[0].name, 'Тётя_Мотя');
  assert.equal(d.top[0].orders, 2);
  // Только ники и счётчики — ничего личного.
  assert.deepEqual(Object.keys(d.top[0]).sort(), ['name', 'orders']);
});

test('панель расширения падает на неизвестный канал, но работает по нику', async t => {
  const { base } = await boot(t, SEED);
  const missing = await fetch(base + '/api/ext/rating?broadcaster=999');
  assert.equal(missing.status, 404);

  const byName = await fetch(base + '/api/ext/rating?channel=enenot_');
  assert.equal(byName.status, 200);
  assert.equal((await byName.json()).channel, 'enenot_');
});

test('файлы панели отдаются и не содержат inline-скриптов', async t => {
  const { base } = await boot(t, SEED);
  const html = await (await fetch(base + '/ext/panel.html')).text();
  assert.match(html, /twitch-ext\.min\.js/, 'хелпер Twitch обязателен в каждом HTML расширения');
  assert.match(html, /panel\.js/);
  assert.match(html, /panel\.css/);
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/.test(html), 'CSP Twitch запрещает inline-скрипты');

  const css = await fetch(base + '/ext/panel.css');
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /css/);

  const js = await (await fetch(base + '/ext/panel.js')).text();
  assert.match(js, /\/api\/ext\/rating/);
  assert.match(js, /onAuthorized/, 'канал берётся из авторизации расширения');
});

test('панель можно встроить в Twitch, а остальной сайт — нет', async t => {
  const { base } = await boot(t, SEED);
  const panel = await fetch(base + '/ext/panel.html');
  const csp = panel.headers.get('content-security-policy') || '';
  // Без этого Twitch не покажет панель: iframe на twitch.tv был бы заблокирован.
  assert.match(csp, /frame-ancestors[^;]*twitch\.tv/);
  assert.match(csp, /script-src[^;]*extension-files\.twitch\.tv/);

  const site = await fetch(base + '/shop');
  const siteCsp = site.headers.get('content-security-policy') || '';
  assert.match(siteCsp, /frame-ancestors 'self'/, 'обычные страницы не должны встраиваться куда угодно');
});
