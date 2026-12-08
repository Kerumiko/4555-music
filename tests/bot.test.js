'use strict';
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

async function boot() {
  const port = await freePort();
  const tmp = n => path.join(os.tmpdir(), `bot-${n}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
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
  const api = async (p, o = {}, cookie) => {
    const headers = { 'content-type': 'application/json' };
    if (cookie) headers.cookie = cookie;
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { ...o, headers });
    return { status: r.status, cookies: (r.headers.getSetCookie?.() || []).join(';'), body: await r.json().catch(() => null) };
  };
  return { port, api, stop };
}

test('bot is a per-channel switch, global switch is owner-only', async () => {
  const s = await boot();
  try {
    const reg = await s.api('/api/auth/register', {
      method: 'POST', body: JSON.stringify({ username: 'streamer1', password: 'pass12345' })
    });
    const cookie = reg.cookies.match(/sid=[^;]+/)[0];

    const before = await s.api('/api/bot/status', {}, cookie);
    assert.equal(before.status, 200);
    assert.equal(before.body.globalEnabled, true);
    assert.equal(before.body.channelEnabled, true);
    assert.equal(before.body.enabled, true, 'новый канал получает включённого бота');

    const off = await s.api('/api/bot/toggle', {
      method: 'POST', body: JSON.stringify({ enabled: false })
    }, cookie);
    assert.equal(off.status, 200);
    assert.equal(off.body.channelEnabled, false);

    const after = await s.api('/api/bot/status', {}, cookie);
    assert.equal(after.body.channelEnabled, false);
    assert.equal(after.body.enabled, false);
    assert.equal(after.body.globalEnabled, true, 'глобальный флаг не тронут');

    const q = await s.api('/api/queue', {}, cookie);
    assert.equal(q.status, 200);
    assert.equal(q.body.bot.enabled, false);
    assert.equal(q.body.bot.channelEnabled, false);

    // Стример не может выключить бота всем каналам.
    const global = await s.api('/api/bot/global-toggle', {
      method: 'POST', body: JSON.stringify({ enabled: false })
    }, cookie);
    assert.equal(global.status, 403);

    // Второй стример не затронут выключением у первого.
    const reg2 = await s.api('/api/auth/register', {
      method: 'POST', body: JSON.stringify({ username: 'streamer2', password: 'pass12345' })
    });
    const cookie2 = reg2.cookies.match(/sid=[^;]+/)[0];
    const other = await s.api('/api/bot/status', {}, cookie2);
    assert.equal(other.body.enabled, true);
  } finally { s.stop(); }
});
