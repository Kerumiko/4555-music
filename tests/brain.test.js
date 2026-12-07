// «Мозг» без LLM: журнал, правила, обучение на своих исходах.
// Тест живой — поднимает настоящий сервер и прогоняет заказы через API.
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
  const tmp = name => path.join(os.tmpdir(), `brain-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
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
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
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
    body: JSON.stringify({ username: 'brainer', password: 'pass12345' })
  });
  const cookie = (reg.headers.getSetCookie?.() || []).join(';').match(/sid=[^;]+/)[0];
  return { port, api, cookie, stop, getLog: () => log };
}

test('«мозг» считает вердикт, пишет его в очередь и учится на исходах', async () => {
  const s = await boot();
  try {
    // Модерация ВКЛЮЧЕНА, бот выключен: заказ висит в pending до проверки.
    // Теневой «мозг» должен успеть вынести вердикт ДО модерации — по банам
    // он видит и без метаданных, а какую именно причину назвал, покажем ниже.
    // Поэтому берём слово, которое в ссылке не встречается, и ждём oEmbed.
    await s.api('/api/settings', {
      method: 'POST', body: JSON.stringify({
        requireModeration: true, bannedWords: ['never gonna'], bannedArtists: [], cooldownSec: 0
      })
    }, s.cookie);

    const state = async () => {
      const q = await s.api('/api/queue', {}, s.cookie);
      const all = [...(q.body.queue || []), ...(q.body.pending || []), ...(q.body.myPending || [])];
      return { q, all };
    };

    // 1) Трек, который бан-лист снимает сразу: вердикта не будет (он считается
    //    только после метаданных), и это правильно — трек уже отменён.
    const banned = await s.api('/api/queue', {
      method: 'POST', body: JSON.stringify({ url: 'https://youtu.be/dQw4w9WgXcQ' })
    }, s.cookie);
    assert.equal(banned.status, 200, 'заказ должен приниматься: ' + JSON.stringify(banned.body));
    // Ждём не фиксированные 1.5 с (oEmbed под нагрузкой полного прогона
    // иногда не успевает), а исчезновения трека из очереди.
    let afterBan = [];
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      const st = await state();
      afterBan = st.all;
      if (!afterBan.find(x => x.youtubeId === 'dQw4w9WgXcQ')) break;
    }
    assert.equal(afterBan.find(x => x.youtubeId === 'dQw4w9WgXcQ'), undefined,
      'жёсткий бан-лист снимает трек до появления вердикта');

    // Плеер «онлайн» — иначе очередь намеренно ждёт и трек не стартует.
    const playerKey = (await s.api('/api/queue', {}, s.cookie)).body.obsPlayerPath
      .match(/key=([a-f0-9]+)/)[1];
    assert.ok(playerKey, 'канал должен отдавать персональный ключ плеера');
    await s.api(`/api/player/ping?key=${playerKey}`, { method: 'POST' }, s.cookie);

    // 2) Трек, который бан-лист НЕ ловит, но «мозг» считает подозрительным:
    //    он должен получить вердикт и уйти модератору, а не в эфир.
    //    Ссылка на «малоизвестный» ролик с бан-словом в названии мы взять не
    //    можем (oEmbed живёт в интернете), поэтому проверяем на повторе:
    //    тот же трек второй раз — правило repeat.recent даёт review.
    const first = await s.api('/api/queue', {
      method: 'POST', body: JSON.stringify({ url: 'https://youtu.be/aqz-KE-bpKQ' })
    }, s.cookie);
    assert.equal(first.status, 200, 'чистый трек должен приниматься: ' + JSON.stringify(first.body));

    let playing = null;
    // Трек сначала проходит шлюз проверки интернета (до 9 с таймаута),
    // поэтому ждём дольше, чем раньше.
    for (let i = 0; i < 120; i++) {
      const q = await s.api('/api/queue', {}, s.cookie);
      if (q.body.now && q.body.now.youtubeId === 'aqz-KE-bpKQ') { playing = q.body.now; break; }
      await sleep(250);
    }
    assert.ok(playing, 'чистый трек должен уйти в эфир, а не висеть на проверке');
    assert.ok(playing.brain, 'вердикт считается и для хорошего трека: ' + JSON.stringify(playing).slice(0, 300));
    assert.equal(playing.brain.action, 'allow', 'чистый трек должен получать allow');

    // Доводим трек до конца — «мозг» должен записать play.
    await s.api(`/api/player/next?key=${playerKey}&id=${playing.id}`, { method: 'POST' }, s.cookie);
    await sleep(800);

    // Статистика своего канала — только свои события.
    const st = await s.api('/api/brain/stats', {}, s.cookie);
    assert.equal(st.status, 200);
    assert.equal(st.body.enabled, true, 'node:sqlite должен быть доступен');
    assert.ok(st.body.events >= 2, 'журнал должен получить события');
    assert.ok(st.body.weights.some(w => w.key === 'ban.word'), 'веса правил на месте');
    assert.equal(st.body.mode, 'shadow');

    // Обучение на своих исходах: тот же ролик второй раз — «мозг» видит повтор.
    const dup = await s.api('/api/queue', {
      method: 'POST', body: JSON.stringify({ url: 'https://youtu.be/aqz-KE-bpKQ' })
    }, s.cookie);
    // Дубликаты в очереди разрешены по умолчанию, но трек уже доиграл —
    // значит это обычный повтор, и он должен получить review.
    assert.equal(dup.status, 200, 'повтор должен приниматься: ' + JSON.stringify(dup.body));
    let repeat = null;
    for (let i = 0; i < 30; i++) {
      const q = await s.api('/api/queue', {}, s.cookie);
      const all = [...(q.body.now ? [q.body.now] : []), ...(q.body.queue || []), ...(q.body.pending || [])];
      repeat = all.find(x => x.youtubeId === 'aqz-KE-bpKQ' && x.id !== playing.id);
      if (repeat && repeat.brain) break;
      await sleep(250);
    }
    assert.ok(repeat && repeat.brain, 'повтор должен получить вердикт: ' + JSON.stringify(repeat).slice(0, 300));
    assert.notEqual(repeat.brain.action, 'allow', 'повтор — повод посмотреть внимательнее');
    assert.ok(repeat.brain.reasons.some(r => r.rule === 'repeat.recent'), 'причина — недавний повтор');

    const st2 = await s.api('/api/brain/stats', {}, s.cookie);
    assert.ok(st2.body.plays >= 1, 'доигранный трек должен попасть в журнал как play');
    assert.ok(st2.body.weights.find(w => w.key === 'repeat.recent').value <=
      st.body.weights.find(w => w.key === 'repeat.recent').value, 'вес повтора не растёт от хорошего исхода');

    // Без сессии статистика недоступна — это данные канала.
    const anon = await fetch(`http://127.0.0.1:${s.port}/api/brain/stats`);
    assert.equal(anon.status, 401);
  } finally {
    s.stop();
  }
});

test('«мозг» не пропускает секреты Twitch в своё хранилище', () => {
  const brain = fs.readFileSync(path.join(ROOT, 'lib', 'brain.js'), 'utf8');
  const snap = brain.slice(brain.indexOf('function snapshot'));
  assert.ok(!/twitch|token|accessToken|refreshToken/i.test(snap.slice(0, 700)),
    'в снимок для KV должны попадать только веса, без токенов канала');
});
