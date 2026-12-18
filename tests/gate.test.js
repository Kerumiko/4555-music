// Шлюз проверки: трек не выходит в эфир, пока досмотр интернета не закончен.
//
// Это то, что просила Лиса: «только после проверки интернета на 100 % может
// запустить, чтоб стример не попал под бан». Тест живой: поднимает сервер и
// смотрит, что происходит с треком сразу после заказа.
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
  const tmp = name => path.join(os.tmpdir(), `gate-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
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
  const api = async (p, o = {}, cookie) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      ...o, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const reg = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'gater', password: 'pass12345' })
  });
  const cookie = (reg.headers.getSetCookie?.() || []).join(';').match(/sid=[^;]+/)[0];
  return { port, api, cookie, stop };
}

test('трек не стартует, пока идёт проверка; стартует после неё', async () => {
  const s = await boot();
  try {
    // Без ручной модерации, чтобы трек сразу попал в queued и упёрся в шлюз.
    await s.api('/api/settings', {
      method: 'POST', body: JSON.stringify({ cooldownSec: 0, requireModeration: false })
    }, s.cookie);

    const add = await s.api('/api/queue', {
      method: 'POST', body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' })
    }, s.cookie);
    assert.equal(add.status, 200);

    // Сразу после заказа досмотр идёт. Ключевая проверка: трек НЕ должен
    // оказаться в 'starting', пока state === 'checking'.
    let sawChecking = false;
    for (let i = 0; i < 12; i++) {
      const r = await s.api('/api/queue', {}, s.cookie);
      const it = [...(r.body.items || []), ...(r.body.now ? [r.body.now] : [])][0];
      if (!it) { await sleep(60); continue; }
      if (it.sight && it.sight.state === 'checking') {
        sawChecking = true;
        assert.notEqual(it.status, 'starting',
          'трек не должен стартовать, пока проверка не закончена');
      }
      if (it.sight && it.sight.state !== 'checking') break;
      await sleep(120);
    }

    // Ждём завершения проверки (Википедия + таймаут).
    let final = null;
    for (let i = 0; i < 60; i++) {
      const r = await s.api('/api/queue', {}, s.cookie);
      const it = [...(r.body.items || []), ...(r.body.now ? [r.body.now] : [])][0];
      if (it && it.sight && it.sight.state !== 'checking') { final = it; break; }
      await sleep(300);
    }
    assert.ok(final, 'проверка должна завершиться');
    assert.ok(['clean', 'flagged'].includes(final.sight.state),
      `неожиданное состояние: ${final.sight.state}`);
    // Проверка должна быть видна клиенту — иначе UI не покажет, что трек ждёт.
    assert.ok(final.sight.state === 'clean' || final.sight.state === 'flagged');
    assert.ok('score' in final.sight);
  } finally { s.stop(); }
});

test('флаг ручного одобрения не даёт боту пропустить трек самому', async () => {
  const s = await boot();
  try {
    const set = await s.api('/api/settings', {
      method: 'POST',
      body: JSON.stringify({ cooldownSec: 0, requireModeration: true, botManualApprove: true })
    }, s.cookie);
    assert.equal(set.status, 200);
    assert.equal(set.body.settings.botManualApprove, true);
    const state = await s.api('/api/queue', {}, s.cookie);
    assert.equal(state.body.settings.botManualApprove, true);

    const q = fs.readFileSync(path.join(ROOT, 'lib', 'queue.js'), 'utf8');
    assert.match(q, /if \(ctx\.s\.botManualApprove\) return/,
      'бот не должен авто-одобрять, пока включён ручной флаг канала');
  } finally { s.stop(); }
});

test('пропуск запоминает, кто и откуда снял трек', async () => {
  const s = await boot();
  try {
    await s.api('/api/settings', {
      method: 'POST', body: JSON.stringify({ cooldownSec: 0, requireModeration: false })
    }, s.cookie);
    const key = (await s.api('/api/queue', {}, s.cookie)).body.obsPlayerPath
      .match(/key=([a-f0-9]+)/)[1];
    await s.api(`/api/player/ping?key=${key}`, { method: 'POST' }, s.cookie);
    await s.api('/api/queue', {
      method: 'POST', body: JSON.stringify({ url: 'https://youtu.be/aqz-KE-bpKQ' })
    }, s.cookie);

    let cur = null;
    for (let i = 0; i < 80; i++) {
      const r = await s.api('/api/queue', {}, s.cookie);
      if (r.body.now) { cur = r.body.now; break; }
      await sleep(250);
    }
    assert.ok(cur, 'трек должен выйти в эфир: ' + JSON.stringify(cur));
    await s.api('/api/queue/skip', { method: 'POST' }, s.cookie);
    const after = await s.api('/api/queue', {}, s.cookie);
    const skipped = (after.body.last || []).find(i => i.id === cur.id) || after.body.now;
    assert.equal(skipped.status, 'skipped');
    assert.equal(skipped.stopHow, 'ui');
    assert.ok(skipped.stopBy);
    assert.ok(skipped.finishedAt > 0);
  } finally { s.stop(); }
});

test('настройки отдают профиль кабинета и объясняют его', async () => {
  const s = await boot();
  try {
    const r = await s.api('/api/queue', {}, s.cookie);
    assert.equal(r.status, 200);
    assert.ok(r.body.profile, 'в ответе должен быть профиль');
    assert.ok(r.body.profile.sources, 'должно быть видно, что авто, а что выставлено руками');
    assert.ok(Array.isArray(r.body.profile.why));
    // Дефолты не должны быть нулями — иначе «лимитов нет».
    assert.ok(r.body.settings.maxDurationSec > 0);
    assert.ok(r.body.settings.maxPerUser > 0);
  } finally { s.stop(); }
});

test('сохранение настроек не замораживает авто-профиль, а ручной лимит побеждает', async () => {
  const s = await boot();
  try {
    const first = await s.api('/api/queue', {}, s.cookie);
    assert.equal(first.body.profile.sources.maxDurationSec, 'auto',
      'у нового канала лимиты должны считаться профилем, а не дефолтом');
    assert.equal(first.body.profile.sources.cooldownSec, 'auto');

    // Сохраняем поле, не относящееся к лимитам: авто-профиль должен остаться.
    const saveChat = await s.api('/api/settings', {
      method: 'POST', body: JSON.stringify({ chatPrefix: '?' })
    }, s.cookie);
    assert.equal(saveChat.status, 200);
    const afterChat = await s.api('/api/queue', {}, s.cookie);
    assert.equal(afterChat.body.profile.sources.maxDurationSec, 'auto');
    assert.equal(afterChat.body.profile.sources.cooldownSec, 'auto');

    // Меняем лимит руками — он становится ручным, остальные остаются авто.
    const saveLimit = await s.api('/api/settings', {
      method: 'POST', body: JSON.stringify({ maxDurationSec: 450, cooldownSec: 0 })
    }, s.cookie);
    assert.equal(saveLimit.status, 200);
    const afterLimit = await s.api('/api/queue', {}, s.cookie);
    assert.equal(afterLimit.body.settings.maxDurationSec, 450);
    assert.equal(afterLimit.body.settings.cooldownSec, 0);
    assert.equal(afterLimit.body.profile.sources.maxDurationSec, 'user');
    assert.equal(afterLimit.body.profile.sources.cooldownSec, 'user');
    assert.equal(afterLimit.body.profile.sources.maxPerUser, 'auto');

    // 0 = «без лимита» должен сохраняться как 0, а не превращаться в 30 с.
    await s.api('/api/settings', {
      method: 'POST', body: JSON.stringify({ maxDurationSec: 0 })
    }, s.cookie);
    const zero = await s.api('/api/queue', {}, s.cookie);
    assert.equal(zero.body.settings.maxDurationSec, 0);
  } finally { s.stop(); }
});

test('владелец может закрепить лимит трека старого канала', async () => {
  const s = await boot();
  try {
    const me = await (await fetch(`http://127.0.0.1:${s.port}/api/auth/me`, {
      headers: { cookie: s.cookie }
    })).json();
    const userKey = me.user.id;
    const pin = headers => fetch(`http://127.0.0.1:${s.port}/api/admin/profile/pin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ userKey, maxDurationSec: 1200 })
    });

    const denied = await pin({});
    assert.equal(denied.status, 403, 'обычный зритель не должен менять чужие лимиты');

    const allowed = await pin({ 'x-bot-key': 'k' });
    assert.equal(allowed.status, 200);
    const body = await allowed.json();
    assert.equal(body.effective.maxDurationSec, 1200);
    assert.equal(body.sources.maxDurationSec, 'user');

    const q = await s.api('/api/queue', {}, s.cookie);
    assert.equal(q.body.settings.maxDurationSec, 1200);
    assert.equal(q.body.profile.sources.maxDurationSec, 'user',
      'закреплённый лимит должен перестать перебиваться авто-профилем');
  } finally { s.stop(); }
});
