// Рестарт сервера не должен включать уже играющий трек заново.
// Раньше при старте статус 'playing' сбрасывался в 'queued', и после каждого
// деплоя тот же трек начинался с начала. Теперь он остаётся 'playing',
// а завершение/пропажу плеера добивает watchdog.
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

async function waitHealth(port, timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return; } catch {}
    await sleep(200);
  }
  throw new Error('сервер не поднялся');
}

function startServer(port, stateFile) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      PUBLIC_URL: `http://127.0.0.1:${port}`,
      STATE_URL: '', STATE_KEY: '', STATE_NS: '',
      STATE_FILE: stateFile,
      USE_LOCAL_STATE: '1',
      DISABLE_TWITCH: '1',
      DISABLE_INSTANCE_GUARD: '1',
      SKIP_YTDLP: '1',
      OWNER_USERNAME: 'owner_test',
      BOT_PASSWORD: 'test-bot-password',
      BOT_KEY: 'test-bot-key'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});
  return child;
}

test('после рестарта играющий трек не начинается заново', async t => {
  const stateFile = path.join(os.tmpdir(), `4555-restart-${process.pid}-${Date.now()}.json`);
  const p1 = await freePort();
  let child = startServer(p1, stateFile);

  t.after(() => {
    try { child.kill('SIGKILL'); } catch {}
    try { fs.unlinkSync(stateFile); } catch {}
  });

  await waitHealth(p1);
  const reg = await fetch(`http://127.0.0.1:${p1}/api/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'restartuser', password: 'pass12345' })
  });
  assert.equal(reg.status, 200);
  const cookie = (reg.headers.getSetCookie?.() || []).join(';').match(/sid=[^;]+/)[0];
  const api = (p, opts = {}) => fetch(`http://127.0.0.1:${p1}${p}`, {
    ...opts, headers: { 'content-type': 'application/json', cookie }
  }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));

  await api('/api/settings', { method: 'POST', body: JSON.stringify({
    requireModeration: false, cooldownSec: 0, maxPerUser: 0
  }) });
  const q0 = await api('/api/queue');
  const key = new URL('http://x' + q0.body.obsPlayerPath).searchParams.get('key');

  const add = await api('/api/queue', { method: 'POST', body: JSON.stringify({ url: 'https://youtu.be/dQw4w9WgXcQ' }) });
  assert.equal(add.status, 200);
  const itemId = add.body.item.id;

  // Ждём, пока трек встанет в статус starting (метаданные/проверки прошли).
  let status = '';
  for (let i = 0; i < 50; i++) {
    await sleep(300);
    const q = await api('/api/queue');
    const cur = q.body.now;
    if (cur && cur.id === itemId) { status = cur.status; if (status === 'starting') break; }
  }
  assert.equal(status, 'starting', 'трек должен быть готов к старту');

  // Плеер подтверждает старт — трек играет.
  const st = await fetch(`http://127.0.0.1:${p1}/api/player/started?key=${key}&id=${itemId}`, { method: 'POST' });
  assert.equal((await st.json()).ok, true);
  const before = await (await fetch(`http://127.0.0.1:${p1}/api/player/state?key=${key}`)).json();
  assert.equal(before.current.status, 'playing');
  const startedAt = before.current.startedAt;
  assert.ok(startedAt > 0);

  // Жёсткий рестарт: состояние уже записано на диск синхронно.
  child.kill('SIGKILL');
  await new Promise(r => child.once('exit', r));

  const p2 = await freePort();
  child = startServer(p2, stateFile);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  await waitHealth(p2);

  const after = await (await fetch(`http://127.0.0.1:${p2}/api/player/state?key=${key}`)).json();
  assert.ok(after.current, 'после рестарта текущий трек должен остаться');
  assert.equal(after.current.id, itemId, 'тот же трек остаётся в эфире');
  assert.equal(after.current.status, 'playing', 'статус playing не сбрасывается в queued/starting');
  assert.equal(after.current.startedAt, startedAt, 'время старта сохраняется — плеер продолжит с той же секунды');
});
