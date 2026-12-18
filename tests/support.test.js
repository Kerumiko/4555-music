'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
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

async function boot() {
  const port = await freePort();
  const stateFile = path.join(os.tmpdir(), `support-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), PUBLIC_URL: base,
      STATE_URL: '', STATE_KEY: '', STATE_NS: '', STATE_FILE: stateFile,
      USE_LOCAL_STATE: '1', DISABLE_TWITCH: '1', SKIP_YTDLP: '1',
      OWNER_USERNAME: 'owner_test', BOT_PASSWORD: 'p', BOT_KEY: 'k'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  const stop = () => {
    try { child.kill('SIGKILL'); } catch {}
    try { fs.unlinkSync(stateFile); } catch {}
    try { fs.unlinkSync(stateFile + '.sessions.json'); } catch {}
  };
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/api/health')).ok) return { base, stop }; } catch {}
    await sleep(150);
  }
  stop();
  throw new Error('сервер не поднялся: ' + log.slice(-500));
}

async function post(base, url, body, headers = {}) {
  const r = await fetch(base + url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}

test('публичный чат поддержки и ответ владельца связаны', async t => {
  const { base, stop } = await boot();
  t.after(stop);

  const first = await post(base, '/api/support/thread', { name: 'Лис', text: 'Не работает заказ' });
  assert.equal(first.status, 200);
  assert.ok(first.body.threadId && first.body.token, 'должны быть id и секретный токен');
  assert.equal(first.body.messages.length, 1);
  const threadId = first.body.threadId;
  const token = first.body.token;

  const denied = await post(base, '/api/support/thread', { text: 'чужой' },
    { 'x-support-token': 'wrong-token' });
  assert.equal(denied.status, 403);

  const mine = await (await fetch(base + '/api/support/thread?thread=' + threadId, {
    headers: { 'x-support-token': token }
  })).json();
  assert.equal(mine.messages.length, 1);

  const adminDenied = await fetch(base + '/api/admin/support');
  assert.equal(adminDenied.status, 403);

  const adminHeaders = { 'x-bot-key': 'k' };
  const list = await (await fetch(base + '/api/admin/support', { headers: adminHeaders })).json();
  assert.equal(list.unread, 1);
  assert.equal(list.threads[0].name, 'Лис');

  const reply = await post(base, `/api/admin/support/${threadId}/reply`,
    { text: 'Проверяем заказ' }, adminHeaders);
  assert.equal(reply.status, 200);
  assert.equal(reply.body.messages.length, 2);
  assert.equal(reply.body.unread, 0);

  const after = await (await fetch(base + '/api/support/thread?thread=' + threadId, {
    headers: { 'x-support-token': token }
  })).json();
  assert.equal(after.messages.length, 2);
  assert.equal(after.messages[1].from, 'admin');
  assert.equal(after.messages[1].text, 'Проверяем заказ');

  const closed = await post(base, `/api/admin/support/${threadId}/status`,
    { status: 'closed' }, adminHeaders);
  assert.equal(closed.status, 200);
  assert.equal(closed.body.status, 'closed');
});
