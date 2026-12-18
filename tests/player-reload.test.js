// Кнопка «Обновить плеер»: панель шлёт команду, плеер видит новое число в
// состоянии и перезагружается сам — OBS и вкладку стрима не трогаем руками.
const { test } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

const ROOT = path.join(__dirname, '..');
const freePort = () => new Promise(r => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); });
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function boot() {
  const port = await freePort();
  const tmp = name => path.join(os.tmpdir(), `reload-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const stateFile = tmp('state') + '.json';
  const brainDb = tmp('db') + '.db';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port), PUBLIC_URL: `http://127.0.0.1:${port}`,
      STATE_URL: '', STATE_KEY: '', STATE_NS: '', STATE_FILE: stateFile,
      USE_LOCAL_STATE: '1', DISABLE_TWITCH: '1', SKIP_YTDLP: '1', BRAIN_DB: brainDb,
      OWNER_USERNAME: 'owner_test', BOT_PASSWORD: 'p', BOT_KEY: 'k'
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
  const post = async (p, body, cookie) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body || {})
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const reg = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'reloader', password: 'pass12345' })
  });
  const cookie = (reg.headers.getSetCookie?.() || []).join(';').match(/sid=[^;]+/)[0];
  return { port, post, cookie, stop };
}

test('owner command makes the player reload', async () => {
  const b = await boot();
  try {
    const st = await fetch(`http://127.0.0.1:${b.port}/api/queue`, { headers: { cookie: b.cookie } });
    const state = await st.json();
    const key = new URL('http://x' + state.obsPlayerPath).searchParams.get('key');
    assert.ok(key, 'player key is present in state');
    // Ссылка для OBS должна быть вечной: повторный запрос не меняет ключ.
    const again0 = await (await fetch(`http://127.0.0.1:${b.port}/api/queue`, { headers: { cookie: b.cookie } })).json();
    const key2 = new URL('http://x' + again0.obsPlayerPath).searchParams.get('key');
    assert.equal(key2, key, 'OBS link must be stable across requests');

    const anon = await b.post('/api/player/reload', {});
    assert.equal(anon.status, 401);

    const first = await b.post('/api/player/reload', {}, b.cookie);
    assert.equal(first.status, 200);
    assert.equal(first.body.reload, 1);

    const seen = await (await fetch(`http://127.0.0.1:${b.port}/api/player/state?key=${encodeURIComponent(key)}`)).json();
    assert.equal(seen.reload, 1, 'player receives the reload counter');
    // После деплоя сервер стартует заново: плеер по смене boot понимает, что
    // ссылки /media/<id> умерли, и переподнимает текущий трек с той же секунды.
    assert.ok(typeof seen.boot === 'string' && seen.boot.length >= 8, 'player state carries a boot id');
    const again = await (await fetch(`http://127.0.0.1:${b.port}/api/player/state?key=${encodeURIComponent(key)}`)).json();
    assert.equal(again.boot, seen.boot, 'boot id is stable within one server run');
    const player = fs.readFileSync(path.join(ROOT, 'public', 'js', 'player.js'), 'utf8');
    assert.match(player, /stateSignature\(s\.boot, now, next\)/, 'player compares the boot id');
    assert.match(player, /engine === 'media' && direct && !media\.error/, 'a broken media stream must be restarted, not ignored');

    const second = await b.post('/api/player/reload', {}, b.cookie);
    assert.equal(second.body.reload, 2);
  } finally {
    b.stop();
  }
});

test('owner agent can fetch the current player link for OBS', async () => {
  const b = await boot();
  try {
    const anon = await fetch(`http://127.0.0.1:${b.port}/api/admin/player-links`);
    assert.equal(anon.status, 403);

    const r = await fetch(`http://127.0.0.1:${b.port}/api/admin/player-links`, {
      headers: { 'x-bot-key': 'k' }
    });
    assert.equal(r.status, 200);
    const d = await r.json();
    const link = d.links.find(x => x.username === 'reloader');
    assert.ok(link, 'registered channel must have a player link');
    const st = await (await fetch(`http://127.0.0.1:${b.port}/api/queue`, { headers: { cookie: b.cookie } })).json();
    const alias = new URL('http://x' + st.obsPlayerPath).searchParams.get('key');
    assert.equal(new URL(link.url).searchParams.get('key'), alias,
      'admin link must use the same eternal alias as the cabinet');
    assert.match(link.url, /\/player\?key=[a-f0-9]+&obs=1&transparent=1&mode=video$/);
  } finally {
    b.stop();
  }
});
