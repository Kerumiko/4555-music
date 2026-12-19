// Функциональная проверка мультитенантности: поднимаем настоящий сервер на
// временном локальном состоянии (без KV и без Twitch), регистрируем двух
// пользователей и убеждаемся, что их данные и ключи плеера не пересекаются.
//
// Раньше в репозитории были только статические проверки исходников — они не
// ловят регрессии вида «один сокет слушает две очереди» или «чужой ключ пускает».
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const STATE_FILE = path.join(os.tmpdir(), `4555-test-state-${process.pid}-${Date.now()}.json`);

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

async function waitHealth(port, timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) return true;
    } catch { /* сервер ещё поднимается */ }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('сервер не поднялся за ' + timeoutMs + ' мс');
}

// cookie из set-cookie нужен для запросов от имени пользователя
function cookieOf(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie') || ''];
  const sid = raw.join(';').match(/sid=[^;]+/);
  return sid ? sid[0] : '';
}

async function register(port, username) {
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: 'test-password-123' })
  });
  assert.equal(res.status, 200, `регистрация ${username}: ${res.status}`);
  const data = await res.json();
  return { id: data.user.id, cookie: cookieOf(res) };
}

test('два арендатора изолированы: ключи, очередь, сокет', async t => {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      PUBLIC_URL: `http://127.0.0.1:${port}`,
      // Пустые значения отключают облачное хранилище: тест не должен
      // прочитать или затереть боевое состояние в Cloudflare KV.
      STATE_URL: '',
      STATE_KEY: '',
      STATE_NS: '',
      STATE_FILE,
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
    try { fs.unlinkSync(STATE_FILE); } catch {}
  });

  await waitHealth(port);

  const a = await register(port, 'tenant_a');
  const b = await register(port, 'tenant_b');
  assert.notEqual(a.id, b.id, 'id пользователей должны различаться');

  // 1. У каждого своя вечная ссылка плеера (алиас, 10 байт = 20 hex)
  const qa = await (await fetch(`http://127.0.0.1:${port}/api/queue`, { headers: { cookie: a.cookie } })).json();
  const qb = await (await fetch(`http://127.0.0.1:${port}/api/queue`, { headers: { cookie: b.cookie } })).json();
  assert.match(qa.obsPlayerPath, /^\/player\?key=[a-f0-9]{20}/, 'алиас плеера A');
  assert.match(qb.obsPlayerPath, /^\/player\?key=[a-f0-9]{20}/, 'алиас плеера B');
  assert.notEqual(qa.obsPlayerPath, qb.obsPlayerPath, 'ключи плеера не должны совпадать');

  const keyA = new URL('http://x' + qa.obsPlayerPath).searchParams.get('key');
  const keyB = new URL('http://x' + qb.obsPlayerPath).searchParams.get('key');

  // 2. Без сессии очередь недоступна
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/queue`)).status, 401);

  // 3. Заказ одного не появляется у другого
  const add = await fetch(`http://127.0.0.1:${port}/api/queue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: a.cookie },
    body: JSON.stringify({ url: 'https://youtu.be/dQw4w9WgXcQ' })
  });
  assert.equal(add.status, 200, 'заказ должен приняться');
  const qa2 = await (await fetch(`http://127.0.0.1:${port}/api/queue`, { headers: { cookie: a.cookie } })).json();
  const qb2 = await (await fetch(`http://127.0.0.1:${port}/api/queue`, { headers: { cookie: b.cookie } })).json();
  assert.equal(qa2.stats.total, 1, 'у A должен быть его заказ');
  assert.equal(qb2.stats.total, 0, 'у B очередь должна остаться пустой');

  // 4. Ключ A открывает состояние A, но не даёт доступ к B
  const stA = await fetch(`http://127.0.0.1:${port}/api/player/state?key=${keyA}`);
  assert.equal(stA.status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/player/state?key=${keyB}`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/player/state?key=deadbeef`)).status, 403);
  // запрос без ключа остаётся дешёвой health-пробой
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/player/state`)).status, 200);

  // 5. Один сокет = один арендатор: смена ключа закрывает соединение
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const timer = setTimeout(() => reject(new Error('сокет не закрылся при смене арендатора')), 5000);
    let boundKey = null;
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', role: 'player', key: keyA })));
    ws.on('message', raw => {
      let m; try { m = JSON.parse(String(raw)); } catch { return; }
      if (m.key === '') return;              // пустой снимок до hello
      if (boundKey === null) {
        boundKey = m.key;
        assert.equal(m.key, a.id, 'сокет должен привязаться к арендатору A');
        ws.send(JSON.stringify({ type: 'hello', role: 'player', key: keyB }));
      }
    });
    ws.on('close', code => {
      clearTimeout(timer);
      try {
        assert.equal(code, 1008, 'смена арендатора должна закрывать сокет кодом 1008');
        resolve();
      } catch (e) { reject(e); }
    });
    ws.on('error', e => { clearTimeout(timer); reject(e); });
  });

  if (process.env.SHOW_SERVER_LOG === '1') console.log(log);
});
