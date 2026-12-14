'use strict';
// Заказы из всех источников: YouTube, TikTok и файл со устройства.
// Главное — бот-шлюз: новые источники не уходят в эфир без вердикта агента.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sources = require('../lib/source');
const media = require('../lib/media');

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

async function boot(t) {
  const port = await freePort();
  const stateFile = path.join(os.tmpdir(), `src-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), PUBLIC_URL: base,
      STATE_URL: '', STATE_KEY: '', STATE_NS: '', STATE_FILE: stateFile,
      USE_LOCAL_STATE: '1', DISABLE_TWITCH: '1', DISABLE_INSTANCE_GUARD: '1',
      SKIP_YTDLP: '1', OWNER_USERNAME: 'owner_test', BOT_PASSWORD: 'p', BOT_KEY: 'k',
      DEEP_ALIVE_MS: '3600000'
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

async function register(base, username, accountType) {
  const r = await fetch(base + '/api/auth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: 'pass12345', accountType })
  });
  assert.equal(r.status, 200, await r.text());
  const cookie = (r.headers.getSetCookie?.() || []).join(';').match(/sid=[^;]+/)[0];
  return { cookie };
}

const mp4 = () => Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(24, 7)
]);

test('source detection accepts only known hosts and validates uploaded files by signature', () => {
  assert.equal(sources.detect('https://youtu.be/dQw4w9WgXcQ'), 'youtube');
  assert.equal(sources.detect('https://www.tiktok.com/@user/video/1234567890'), 'tiktok');
  assert.equal(sources.detect('https://vm.tiktok.com/ZSxxxxxxx/'), 'tiktok');
  assert.equal(sources.detect('https://evil.example/tiktok'), null);
  assert.equal(sources.detect('javascript:alert(1)'), null);
  assert.equal(sources.canonicalTiktok('https://www.tiktok.com/@u/video/1?x=2'), 'https://www.tiktok.com/@u/video/1?x=2');
  assert.equal(sources.canonicalTiktok('http://www.tiktok.com/@u/video/1'), null);
  assert.equal(sources.label('tiktok'), 'TikTok');
  assert.equal(sources.label('file'), 'файл с устройства');
  assert.ok(sources.validateFile({ buffer: mp4(), name: 'clip.mp4' }).mime);
  assert.ok(sources.validateFile({ buffer: mp4(), name: 'clip.mp4' }).error === undefined);
  assert.ok(sources.validateFile({ buffer: Buffer.from('<script>'), name: 'clip.mp4' }).error);
  assert.ok(sources.validateFile({ buffer: mp4(), name: 'clip.html' }).error);
  assert.ok(sources.validateFile({ buffer: Buffer.alloc(sources.MAX_FILE_BYTES + 1), name: 'clip.mp4' }).error);
});

test('blob storage serves uploaded bytes with range support', async () => {
  const buf = mp4();
  const url = media.registerBlob(buf, 'video/mp4', 'clip.mp4');
  assert.match(url, /^\/media\/[a-f0-9]{24}$/);
  assert.equal(media.getBlob(url).name, 'clip.mp4');
  const req = { params: { id: url.split('/').pop() }, headers: { range: 'bytes=0-7' }, method: 'GET' };
  const headers = {};
  const res = { status: () => res, setHeader: (k, v) => { headers[k] = v; }, end: b => { res.body = b; } };
  await media.streamMedia(req, res);
  assert.equal(headers['Content-Range'], `bytes 0-7/${buf.length}`);
  assert.deepEqual(res.body, buf.subarray(0, 8));
  media.releaseMedia(url);
  assert.equal(media.getBlob(url), null);
});

test('TikTok and file orders wait for the bot verdict, then become playable', async t => {
  const { base } = await boot(t);
  const streamer = await register(base, 'src_streamer', 'streamer');
  const viewer = await register(base, 'src_viewer', 'viewer');
  const set = await fetch(base + '/api/settings', {
    method: 'POST', headers: { cookie: streamer.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ publicOrders: true, orderPrice: 0, cooldownSec: 0 })
  });
  assert.equal(set.status, 200);

  const tt = await fetch(base + '/api/viewer/order', {
    method: 'POST', headers: { cookie: viewer.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ channel: 'src_streamer', url: 'https://www.tiktok.com/@u/video/1234567890', source: 'tiktok' })
  });
  assert.equal(tt.status, 200);
  const ttRes = await tt.json();
  assert.equal(ttRes.item.source, 'tiktok');
  assert.equal(ttRes.item.sourceLabel, 'TikTok');
  assert.equal(ttRes.item.status, 'pending', 'TikTok не должен уходить в эфир без агента');

  const job = await (await fetch(base + '/api/deep/next', { headers: { 'x-bot-key': 'k' } })).json();
  assert.equal(job.item && job.item.source, 'tiktok');
  assert.match(job.item.sourceUrl, /tiktok\.com/);
  const done = await fetch(base + '/api/deep/result', {
    method: 'POST', headers: { 'x-bot-key': 'k', 'content-type': 'application/json' },
    body: JSON.stringify({ id: job.item.id, token: job.item.token, youtubeId: job.item.youtubeId,
      verdict: 'CLEAN', reasons: [], title: 'Cool TikTok', duration: 42,
      playUrl: '/media/' + 'a'.repeat(24) })
  });
  assert.equal(done.status, 200, await done.text());
  let mine = await (await fetch(base + '/api/my/orders', { headers: { cookie: viewer.cookie } })).json();
  const after = mine.orders.find(o => o.id === ttRes.item.id);
  assert.equal(after.status, 'queued', 'чистый вердикт ботом выпускает трек в очередь');
  assert.equal(after.playUrl, '/media/' + 'a'.repeat(24));
  assert.equal(after.title, 'Cool TikTok');

  // Файл со устройства: сигнатура проверяется, файл доступен по /media/<id>.
  const bad = await fetch(base + '/api/viewer/order/file', {
    method: 'POST', headers: { cookie: viewer.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ channel: 'src_streamer', name: 'x.mp4',
      data: 'data:video/mp4;base64,' + Buffer.from('<script>').toString('base64') })
  });
  assert.equal(bad.status, 400);

  const file = await fetch(base + '/api/viewer/order/file', {
    method: 'POST', headers: { cookie: viewer.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ channel: 'src_streamer', name: 'clip.mp4',
      data: 'data:video/mp4;base64,' + mp4().toString('base64') })
  });
  assert.equal(file.status, 200);
  const fileRes = await file.json();
  assert.equal(fileRes.item.source, 'file');
  assert.equal(fileRes.item.sourceLabel, 'файл с устройства');
  assert.equal(fileRes.item.status, 'pending');
  const served = await fetch(base + fileRes.item.playUrl);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('content-type'), 'video/mp4');

  const job2 = await (await fetch(base + '/api/deep/next', { headers: { 'x-bot-key': 'k' } })).json();
  assert.equal(job2.item && job2.item.source, 'file');
  assert.ok(job2.item.mediaUrl.startsWith('/media/'));
  const done2 = await fetch(base + '/api/deep/result', {
    method: 'POST', headers: { 'x-bot-key': 'k', 'content-type': 'application/json' },
    body: JSON.stringify({ id: job2.item.id, token: job2.item.token, youtubeId: job2.item.youtubeId,
      verdict: 'CLEAN', reasons: [], duration: 12 })
  });
  assert.equal(done2.status, 200, await done2.text());
  mine = await (await fetch(base + '/api/my/orders', { headers: { cookie: viewer.cookie } })).json();
  assert.equal(mine.orders.find(o => o.id === fileRes.item.id).status, 'queued');
});

test('public /u/ page accepts TikTok links and files', async t => {
  const { base } = await boot(t);
  const streamer = await register(base, 'pub_streamer', 'streamer');
  await fetch(base + '/api/settings', {
    method: 'POST', headers: { cookie: streamer.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ publicOrders: true })
  });
  const tt = await fetch(base + '/api/public/order', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user: 'pub_streamer', name: 'гость', url: 'https://vm.tiktok.com/ABC123/' })
  });
  assert.equal(tt.status, 200);
  const ttBody = await tt.json();
  assert.equal(ttBody.item.source, 'tiktok');
  const file = await fetch(base + '/api/public/order/file', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user: 'pub_streamer', name: 'гость', fileName: 'clip.mp4',
      data: 'data:video/mp4;base64,' + mp4().toString('base64') })
  });
  assert.equal(file.status, 200);
  const fileBody = await file.json();
  assert.equal(fileBody.item.source, 'file');
});
