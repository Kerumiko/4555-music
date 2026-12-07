// Проверки фильтров и «проверок» бота. Все сценарии детерминированные:
// не зависят от YouTube, oEmbed и сети.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Важно: require('./lib/queue') в этом процессе не должен писать боевой
// data/state.json — уводим локальный файл состояния во временный каталог.
const STATE_FILE = path.join(os.tmpdir(), `4555-filters-${process.pid}-${Date.now()}.json`);
process.env.STATE_FILE = STATE_FILE;
process.env.USE_LOCAL_STATE = '1';
process.env.STATE_URL = '';
process.env.STATE_KEY = '';

const queueLib = require('../lib/queue');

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
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitHealth(port, timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return; } catch {}
    await sleep(200);
  }
  throw new Error('сервер не поднялся');
}

test('настройки старых арендаторов получают дефолты', () => {
  // Владелец в проде держал объект без 16 ключей из 17 — из-за этого
  // requireModeration читался как undefined, то есть модерация была выключена.
  const key = 'legacy-tenant-' + Date.now();
  const s = queueLib.settingsFor(key);
  for (const field of ['requireModeration', 'cooldownSec', 'maxQueue', 'maxPerUser',
    'maxDurationSec', 'voteSkipNeed', 'chatEnabled', 'earnPerTrack']) {
    assert.notEqual(s[field], undefined, `поле ${field} должно получить дефолт`);
  }
  assert.equal(s.requireModeration, true, 'модерация по умолчанию включена');
  assert.equal(s.maxPerUser, 3);
  assert.ok(Array.isArray(s.bannedWords));
});

test('кошелёк зрителя привязан к каналу, а не к Twitch-аккаунту', () => {
  const a = queueLib.viewerKey('channel_a', '4242');
  const b = queueLib.viewerKey('channel_b', '4242');
  assert.notEqual(a, b, 'один зритель — разные кошельки в разных каналах');
  assert.equal(a, queueLib.viewerKey('channel_a', '4242'), 'ключ стабилен внутри канала');
  assert.match(a, /^ch:channel_a:twitch:4242$/);
});

test('фильтры применяются до старта трека', async t => {
  const port = await freePort();
  const stateFile = path.join(os.tmpdir(), `4555-filters-srv-${Date.now()}.json`);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      PUBLIC_URL: `http://127.0.0.1:${port}`,
      STATE_URL: '', STATE_KEY: '', STATE_NS: '',
      STATE_FILE: stateFile,
      USE_LOCAL_STATE: '1',
      DISABLE_TWITCH: '1',
      SKIP_YTDLP: '1',
      OWNER_USERNAME: 'owner_test',
      BOT_PASSWORD: 'test-bot-password',
      BOT_KEY: 'test-bot-key'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  child.stdout.on('data', d => { log += d.toString(); });
  child.stderr.on('data', d => { log += d.toString(); });
  t.after(() => {
    try { child.kill('SIGKILL'); } catch {}
    try { fs.unlinkSync(stateFile); } catch {}
  });

  await waitHealth(port);
  const reg = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'filteruser', password: 'pass12345' })
  });
  assert.equal(reg.status, 200);
  const cookie = (reg.headers.getSetCookie?.() || []).join(';').match(/sid=[^;]+/)[0];
  const api = (p, opts = {}) => fetch(`http://127.0.0.1:${port}${p}`, {
    ...opts, headers: { 'content-type': 'application/json', cookie }
  }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));

  // 1. Запрещённое слово, которое видно уже в ссылке (id ролика), — отказ сразу.
  await api('/api/settings', { method: 'POST', body: JSON.stringify({ bannedWords: ['dqw4w9wgxcq'] }) });
  const banned = await api('/api/queue', { method: 'POST', body: JSON.stringify({ url: 'https://youtu.be/dQw4w9WgXcQ' }) });
  assert.equal(banned.status, 400, 'заказ с запрещённым словом должен отклоняться');
  assert.match(String(banned.body.error), /запрещённое слово/i);

  // 2. Бан зрителя по имени.
  await api('/api/settings', { method: 'POST', body: JSON.stringify({ bannedWords: [], bannedUsers: ['filteruser'] }) });
  const bannedUser = await api('/api/queue', { method: 'POST', body: JSON.stringify({ url: 'https://youtu.be/aqz-KE-bpKQ' }) });
  assert.equal(bannedUser.status, 400, 'заказ от забаненного зрителя должен отклоняться');
  assert.match(String(bannedUser.body.error), /пользователь в бане/i);

  // 3. Трек не уходит в эфир до того, как отработали проверки по метаданным.
  await api('/api/settings', { method: 'POST', body: JSON.stringify({
    bannedUsers: [], requireModeration: false, cooldownSec: 0, maxPerUser: 0
  }) });
  const ok = await api('/api/queue', { method: 'POST', body: JSON.stringify({ url: 'https://youtu.be/aqz-KE-bpKQ' }) });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.item.status, 'queued',
    'трек должен ждать метаданные, а не стартовать мгновенно (иначе поздний бан не сработает)');

  // 4. И после проверок очередь обязана поехать дальше — иначе ожидание
  // метаданных превращается в вечное «queued» и эфир молчит.
  let moved = false;
  for (let i = 0; i < 30; i++) {
    await sleep(300);
    const q = await api('/api/queue');
    if (q.body.queue.length === 0 && q.body.pending.length === 0) { moved = true; break; }
  }
  assert.ok(moved, 'трек должен уйти из queued после проверки метаданных, а не зависнуть');
});
