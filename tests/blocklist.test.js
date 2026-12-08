'use strict';
// Общий бан-лист владельца: применяется ко всем каналам и не снимается
// настройками отдельного стримера.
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

// Готовим состояние заранее: список владельца уже лежит в документе.
// _meta.savedAt обязателен — без него локальный файл считается старее KV.
const stateFile = path.join(os.tmpdir(), `bans-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
const brainDb = path.join(os.tmpdir(), `bans-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
fs.writeFileSync(stateFile, JSON.stringify({
  _meta: { savedAt: Date.now() },
  blocklist: { bannedWords: [], bannedDomains: ['youtu.be'], bannedUsers: [], bannedArtists: ['forbidden-artist'] }
}));

async function boot() {
  const port = await freePort();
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
  const stop = () => { try { child.kill('SIGKILL'); } catch {} };
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/api/health`); if (r.ok) break; } catch {}
    await sleep(150);
  }
  const api = async (p, o = {}, cookie) => {
    const headers = { 'content-type': 'application/json' };
    if (cookie) headers.cookie = cookie;
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { ...o, headers });
    return { status: r.status, cookies: (r.headers.getSetCookie?.() || []).join(';'), body: await r.json().catch(() => null) };
  };
  return { api, stop };
}

test('owner blocklist blocks a track for every channel and cannot be lifted', async () => {
  const s = await boot();
  try {
    const reg = await s.api('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: 'chan_x', password: 'pass12345' }) });
    const cookie = reg.cookies.match(/sid=[^;]+/)[0];

    // Домен из общего списка — заказ не проходит.
    const shortLink = await s.api('/api/queue', { method: 'POST', body: JSON.stringify({ url: 'https://youtu.be/dQw4w9WgXcQ' }) }, cookie);
    assert.equal(shortLink.status, 400);
    assert.match(String(shortLink.body.error), /запрещённый домен/);

    // Тот же ролик обычным адресом проходит: блокируется именно домен из списка.
    const normal = await s.api('/api/queue', { method: 'POST', body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }) }, cookie);
    assert.equal(normal.status, 200);

    // Артист из общего списка режется, хотя свои списки у канала пустые.
    // Второй канал — чтобы не упираться в кулдаун между заказами.
    const reg2 = await s.api('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: 'chan_y', password: 'pass12345' }) });
    const cookie2 = reg2.cookies.match(/sid=[^;]+/)[0];
    const artist = await s.api('/api/queue', { method: 'POST', body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=9bZkp7q19f0&artist=forbidden-artist' }) }, cookie2);
    assert.equal(artist.status, 400);
    assert.match(String(artist.body.error), /запрещённый артист/);

    // Стример очищает свои списки — общий остаётся в силе.
    const cleared = await s.api('/api/settings', { method: 'POST', body: JSON.stringify({ bannedWords: [], bannedDomains: [], bannedUsers: [], bannedArtists: [] }) }, cookie2);
    assert.equal(cleared.status, 200);
    const again = await s.api('/api/queue', { method: 'POST', body: JSON.stringify({ url: 'https://youtu.be/dQw4w9WgXcQ' }) }, cookie2);
    assert.equal(again.status, 400);

    // Править и даже читать общий список может только владелец.
    const denied = await s.api('/api/admin/blocklist', { method: 'PUT', body: JSON.stringify({ bannedDomains: [] }) }, cookie);
    assert.equal(denied.status, 403);
    const readDenied = await s.api('/api/admin/blocklist', {}, cookie);
    assert.equal(readDenied.status, 403);
  } finally {
    s.stop();
    for (const f of [stateFile, brainDb, brainDb + '-wal', brainDb + '-shm']) {
      try { fs.unlinkSync(f); } catch {}
    }
  }
});
