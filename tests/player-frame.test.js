'use strict';
// Рамка плеера: безопасная ссылка, свои настройки у каждого канала и только
// адрес картинки в состоянии плеера.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { BUILTIN, normalizeFrame, frameUrl } = require('../lib/player-frame.cjs');

const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); });
});

test('normalizeFrame keeps built-ins and direct HTTPS images only', () => {
  assert.equal(normalizeFrame(''), '');
  assert.equal(normalizeFrame('raccoon'), '');
  assert.equal(normalizeFrame('none'), 'none');
  assert.equal(normalizeFrame('neon'), 'neon');
  assert.equal(normalizeFrame('gold'), 'gold');
  assert.equal(normalizeFrame('ice'), 'ice');
  assert.equal(normalizeFrame('fantasy'), 'fantasy');
  assert.equal(normalizeFrame('enot'), 'enot');
  assert.equal(normalizeFrame('enotNewYear'), 'enotNewYear');
  assert.equal(normalizeFrame(' https://cdn.example.com/frames/my.webp?x=1 '), 'https://cdn.example.com/frames/my.webp?x=1');

  for (const bad of [
    'http://cdn.example.com/frame.png',
    'javascript:alert(1)',
    'data:image/svg+xml,<svg></svg>',
    '//cdn.example.com/frame.png',
    'https://user:pass@cdn.example.com/frame.png',
    'https://cdn.example.com/frame.png.html',
    'https://cdn.example.com/page',
    'https://cdn.example.com/frame.png\njavascript:alert(1)',
    'https://cdn.example.com/' + 'a'.repeat(600) + '.png'
  ]) assert.equal(normalizeFrame(bad), null, 'должна отклоняться: ' + bad.slice(0, 40));

  assert.equal(frameUrl(''), BUILTIN.neon);
  assert.equal(frameUrl('enot'), BUILTIN.enot);
  assert.equal(frameUrl('none'), '');
  assert.equal(frameUrl('neon'), BUILTIN.neon);
  assert.equal(frameUrl('https://cdn.example.com/frame.png'), 'https://cdn.example.com/frame.png');
});

test('frame setting is per channel and player sees only its own frame URL', async () => {
  const stateFile = path.join(os.tmpdir(), `frame-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  const brainDb = path.join(os.tmpdir(), `frame-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), PUBLIC_URL: base,
      STATE_URL: '', STATE_KEY: '', STATE_NS: '', STATE_FILE: stateFile,
      USE_LOCAL_STATE: '1', DISABLE_TWITCH: '1', SKIP_YTDLP: '1', BRAIN_DB: brainDb,
      OWNER_USERNAME: 'owner_test', BOT_PASSWORD: 'p', BOT_KEY: 'k',
      DISABLE_INSTANCE_GUARD: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const stop = () => { try { child.kill('SIGKILL'); } catch {} };

  try {
    for (let i = 0; i < 100; i++) {
      try { const r = await fetch(base + '/api/health'); if (r.ok) break; } catch {}
      await sleep(150);
    }
    const api = async (p, o = {}, cookie) => {
      const headers = { 'content-type': 'application/json' };
      if (cookie) headers.cookie = cookie;
      const r = await fetch(base + p, { ...o, headers });
      return { status: r.status, cookies: (r.headers.getSetCookie?.() || []).join(';'), body: await r.json().catch(() => null) };
    };
    const playerKeyOf = body => {
      const m = String(body?.obsPlayerPath || '').match(/[?&]key=([^&]+)/);
      return m ? decodeURIComponent(m[1]) : '';
    };
    const cookieOf = r => r.cookies.match(/sid=[^;]+/)[0];
    const playerState = async key => {
      const r = await fetch(`${base}/api/player/state?key=${encodeURIComponent(key)}`);
      assert.equal(r.status, 200);
      return r.json();
    };

    const a = cookieOf(await api('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: 'frame_a', password: 'pass12345' }) }));
    const b = cookieOf(await api('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: 'frame_b', password: 'pass12345' }) }));
    const keyA = playerKeyOf((await api('/api/queue', {}, a)).body);
    const keyB = playerKeyOf((await api('/api/queue', {}, b)).body);
    assert.ok(keyA && keyB && keyA !== keyB);

    assert.equal((await playerState(keyA)).settings.frameUrl, BUILTIN.neon);

    const denied = await api('/api/settings', { method: 'POST', body: JSON.stringify({ playerFrame: 'enot' }) }, a);
    assert.equal(denied.status, 403, 'рамка Енота не должна доставаться чужому каналу');
    const enot = cookieOf(await api('/api/auth/register', { method: 'POST', body: JSON.stringify({ username: 'enenot_', password: 'pass12345' }) }));
    const allowed = await api('/api/settings', { method: 'POST', body: JSON.stringify({ playerFrame: 'enot' }) }, enot);
    assert.equal(allowed.status, 200);
    assert.equal(allowed.body.settings.playerFrameUrl, BUILTIN.enot);

    const deniedXmas = await api('/api/settings', { method: 'POST', body: JSON.stringify({ playerFrame: 'enotNewYear' }) }, a);
    assert.equal(deniedXmas.status, 403, 'новогодняя рамка енота тоже эксклюзивна');
    const allowedXmas = await api('/api/settings', { method: 'POST', body: JSON.stringify({ playerFrame: 'enotNewYear' }) }, enot);
    assert.equal(allowedXmas.status, 200);
    assert.equal(allowedXmas.body.settings.playerFrameUrl, BUILTIN.enotNewYear);

    const setA = await api('/api/settings', { method: 'POST', body: JSON.stringify({ playerFrame: 'neon' }) }, a);
    assert.equal(setA.status, 200);
    assert.equal(setA.body.settings.playerFrame, 'neon');
    assert.equal(setA.body.settings.playerFrameUrl, BUILTIN.neon);

    const custom = 'https://cdn.example.com/frames/gold.webp?sig=1';
    const setB = await api('/api/settings', { method: 'POST', body: JSON.stringify({ playerFrame: custom }) }, b);
    assert.equal(setB.status, 200);
    assert.equal(setB.body.settings.playerFrameUrl, custom);

    const stA = await playerState(keyA);
    assert.deepEqual(Object.keys(stA.settings), ['frameUrl'], 'плееру не нужны другие настройки');
    assert.equal(stA.settings.frameUrl, BUILTIN.neon);
    const stB = await playerState(keyB);
    assert.equal(stB.settings.frameUrl, custom);

    const qA = await api('/api/queue', {}, a);
    assert.equal(qA.body.settings.playerFrame, 'neon');
    const qB = await api('/api/queue', {}, b);
    assert.equal(qB.body.settings.playerFrame, custom);

    const bad = await api('/api/settings', { method: 'POST', body: JSON.stringify({ playerFrame: 'http://cdn.example.com/frame.png' }) }, a);
    assert.equal(bad.status, 400);
    assert.equal((await api('/api/queue', {}, a)).body.settings.playerFrame, 'neon', 'плохая ссылка не затирает рамку');
    assert.equal((await playerState(keyB)).settings.frameUrl, custom, 'соседний канал не задет');

    for (const name of ['frame-neon.svg', 'frame-gold.svg', 'frame-ice.svg', 'frame-fantasy.png', 'frame-enot-newyear.png', 'raccoon_player_frame_1920x1080.png']) {
      const r = await fetch(`${base}/frames/${name}`);
      assert.equal(r.status, 200, name + ' должен отдаваться статикой');
    }
  } finally {
    stop();
    for (const f of [stateFile, brainDb, brainDb + '-wal', brainDb + '-shm']) {
      try { fs.unlinkSync(f); } catch {}
    }
  }
});

test('плеер не подменяет настроенную рамку старой «енотом» при сбое загрузки', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'player.html'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'public', 'js', 'player.js'), 'utf8');
  assert.doesNotMatch(html, /id="raccoon"[^>]*src=/, 'в HTML не должно быть старой рамки по умолчанию');
  assert.doesNotMatch(js, /DEFAULT_FRAME|raccoon_player_frame/, 'при сбое плеер не откатывается на енота навсегда');
  assert.match(js, /frameRetryTimer/, 'загрузка рамки повторяется');
});
