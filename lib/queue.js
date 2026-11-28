const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { registerMedia, releaseMedia, streamMedia } = require('./media');
const { resolveYoutube } = require('./resolve');

const FILE = path.join(__dirname, '..', 'data', 'queue.json');
const SET_FILE = path.join(__dirname, '..', 'data', 'settings.json');
const COOLDOWN_MS = 10 * 1000;
const MAX_QUEUE = 50;
const ALLOW_DUPLICATES = true;

// настройки, которые реально влияют на очередь
let settings = {
  requireModeration: true, rewardName: 'Заказать музыку', rewardCost: 1,
  cooldownSec: 10, maxQueue: 50, allowDuplicates: true,
  bannedWords: [], bannedDomains: [], bannedUsers: [], bannedArtists: []
};
try {
  if (fs.existsSync(SET_FILE)) settings = { ...settings, ...JSON.parse(fs.readFileSync(SET_FILE, 'utf8')) };
} catch {}
function saveSettings() {
  fs.mkdirSync(path.dirname(SET_FILE), { recursive: true });
  fs.writeFileSync(SET_FILE, JSON.stringify(settings, null, 2));
}
const START_TIMEOUT_MS = 60 * 1000;      // плеер должен подтвердить старт за 60 с
const PLAYER_GRACE_MS = 60 * 1000;       // пауза перед реакцией на пропажу плеера
const WATCHDOG_MS = 3 * 60 * 60 * 1000;
const PLAYER_KEY = process.env.PLAYER_KEY || '';

if (!PLAYER_KEY) console.warn('[queue] PLAYER_KEY не задан в .env: плеер не сможет подтверждать треки');

const lastOrderAt = new Map();
let startTimer = null;
let watchdog = null;
let offlineTimer = null;
let wss = null;
let lastPlayerPing = 0;
let trackHooks = {};

function load() {
  if (!fs.existsSync(FILE)) return { items: [] };
  const d = JSON.parse(fs.readFileSync(FILE, 'utf8')); // битый файл: падаем, не затираем
  d.items.forEach(i => {
    if (i.status === 'starting' || i.status === 'playing') i.status = 'queued';
    // /media/<id> живёт только в памяти процесса: после рестарта ссылки мертвы.
    delete i.audioUrl;
    delete i.videoUrl;
  });
  return d;
}
const data = load();

function save() {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE + '.tmp', JSON.stringify(data, null, 2));
  fs.renameSync(FILE + '.tmp', FILE);
}

function ytId(url) {
  const m = String(url).match(/(?:youtu\.be\/|[?&]v=|\/shorts\/|\/embed\/|music\.youtube\.com\/watch\?v=)([\w-]{11})/);
  return m ? m[1] : null;
}

const newId = () => crypto.randomBytes(8).toString('hex');
const thumbOf = id => `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
const pubItem = i => ({
  id: i.id, youtubeId: i.youtubeId, requester: i.requester, status: i.status,
  title: i.title || i.youtubeId, thumb: i.thumb || thumbOf(i.youtubeId),
  duration: i.duration || 0, startedAt: i.startedAt || 0, kind: i.kind || 'video',
  playUrl: i.audioUrl || null, videoUrl: i.videoUrl || null
});
const activeItem = () => data.items.find(i => i.status === 'starting' || i.status === 'playing') || null;
const nextQueued = () =>
  data.items.filter(i => i.status === 'queued').sort((a, b) => a.queuedAt - b.queuedAt)[0] || null;

function playersOnline() {
  let n = 0;
  if (wss) wss.clients.forEach(c => { if (c.readyState === 1 && c.role === 'player') n++; });
  // Через Cloudflare Worker WebSocket может не проходить — считаем плеер
  // онлайн и по свежему HTTP-пингу от страницы плеера.
  if (n === 0 && Date.now() - lastPlayerPing < 45 * 1000) n = 1;
  return n;
}

function state() {
  const cur = activeItem();
  return {
    serverNow: Date.now(),
    players: playersOnline(),
    now: cur ? pubItem(cur) : null,
    queue: data.items
      .filter(i => i.status === 'queued')
      .sort((a, b) => a.queuedAt - b.queuedAt)
      .map(pubItem)
  };
}

function broadcast() {
  if (!wss) return;
  const msg = JSON.stringify({ type: 'state', state: state() });
  wss.clients.forEach(c => { if (c.readyState === 1) c.send(msg); });
}

function changed() {
  save();
  broadcast();
}

// запускает следующий трек в статусе starting и ждёт подтверждения от плеера
function startNext() {
  if (activeItem()) return;
  const next = nextQueued();
  if (!next) return;
  next.status = 'starting';
  const id = next.id;
  console.log(`[queue] запуск ${next.youtubeId}, жду плеер ${START_TIMEOUT_MS / 1000} с`);
  clearTimeout(startTimer);
  startTimer = setTimeout(() => {
    const cur = activeItem();
    if (cur && cur.id === id && cur.status === 'starting') {
      console.log(`[queue] плеер не стартовал ${cur.youtubeId}, пропускаю`);
      finish(id, 'skipped');
    }
  }, START_TIMEOUT_MS);
}

// трек завершён, пропущен или ошибка: переходим к следующему
function finish(id, status) {
  const cur = activeItem();
  if (!cur || cur.id !== id) return false;
  cur.status = status;
  clearTimeout(startTimer);
  clearTimeout(watchdog);
  releaseMedia(cur.audioUrl);
  releaseMedia(cur.videoUrl);
  console.log(`[queue] ${cur.youtubeId} -> ${status}`);
  if (trackHooks.onTrackFailed && (status === 'failed' || status === 'interrupted')) trackHooks.onTrackFailed(cur.id);
  startNext();
  changed();
  return true;
}

// Трек обязан закончиться сам, даже если браузер не прислал ended
// (в OBS события IFrame API часто теряются). Таймер считается от реального
// старта плюс длительность ролика + небольшой запас на буферизацию.
function armWatchdog(cur) {
  clearTimeout(watchdog);
  const dur = Number(cur.duration) || 0;
  const left = dur > 0 ? (cur.startedAt + dur * 1000 + 15000) - Date.now() : WATCHDOG_MS;
  watchdog = setTimeout(() => {
    const now = activeItem();
    if (now && now.id === cur.id) finish(cur.id, 'done');
  }, Math.max(5000, left));
}

// плеер подтвердил, что видео реально играет
function markStarted(id) {
  const cur = activeItem();
  if (!cur || cur.id !== id || cur.status !== 'starting') return false;
  cur.status = 'playing';
  cur.startedAt = Date.now();
  clearTimeout(startTimer);
  armWatchdog(cur);
  if (trackHooks.onTrackStarted) trackHooks.onTrackStarted(cur.id);
  console.log(`[player] играет ${cur.youtubeId}`);
  changed();
  return true;
}

// название ролика без API-ключа (oEmbed), чтобы в плеере и панели был нормальный текст
const metaCache = new Map();
function lookupMeta(vid) {
  if (metaCache.has(vid)) return metaCache.get(vid);
  const p = (async () => {
    const r = await fetch(
      'https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://youtu.be/' + vid),
      { signal: AbortSignal.timeout(4000) }
    );
    if (!r.ok) return { title: vid };
    const d = await r.json();
    return { title: d.title || vid, author: d.author_name || '' };
  })().catch(() => ({ title: vid }));
  metaCache.set(vid, p);
  return p;
}

// Плеер пропал (закрыли вкладку/OBS свернулся). Видео НЕ обрываем:
// короткий обрыв связи — не повод резать трек. Останавливаем только если
// плеер не вернулся за минуту и трек всё ещё в статусе starting.
function checkPlayer() {
  clearTimeout(offlineTimer);
  if (playersOnline() > 0) return;
  offlineTimer = setTimeout(() => {
    const cur = activeItem();
    if (cur && cur.status === 'starting' && playersOnline() === 0) finish(cur.id, 'interrupted');
  }, PLAYER_GRACE_MS);
}

// Простая цензура из старого проекта: слова/домены/пользователи/артисты.
function checkBan({ url, title, requester }) {
  const list = (key) => (Array.isArray(settings[key]) ? settings[key] : [])
    .map(x => String(x || '').trim().toLowerCase()).filter(Boolean);
  const hay = `${title || ''} ${url || ''}`.toLowerCase();
  const who = String(requester || '').toLowerCase();
  let host = '';
  try { host = new URL(String(url || '')).hostname.toLowerCase().replace(/^www\./, ''); } catch {}
  for (const w of list('bannedWords')) if (hay.includes(w)) return `запрещённое слово: ${w}`;
  for (const d of list('bannedDomains')) if (host === d || host.endsWith('.' + d) || hay.includes(d)) return `запрещённый домен: ${d}`;
  for (const u of list('bannedUsers')) if (who === u) return `пользователь в бане: ${u}`;
  for (const a of list('bannedArtists')) if (hay.includes(a)) return `запрещённый артист: ${a}`;
  return null;
}

// Общая точка добавления трека: и из /api/queue, и из выкупов Twitch.
function addTrack({ url, requester, userId, via = 'site', trusted = false } = {}) {
  const clean = String(url || '').trim();
  const vid = ytId(clean);
  if (!vid) return { ok: false, error: 'Нужна ссылка на YouTube' };

  const key = userId || `guest:${requester || 'unknown'}`;
  const ban = checkBan({ url: clean, title: vid, requester });
  if (ban) return { ok: false, error: ban };
  const cooldown = Math.max(0, Number(settings.cooldownSec) || 0) * 1000;
  if (!trusted && cooldown) {
    const wait = cooldown - (Date.now() - (lastOrderAt.get(key) || 0));
    if (wait > 0) return { ok: false, error: `Подожди ${Math.ceil(wait / 1000)} с` };
  }

  const active = data.items.filter(i => ['pending', 'queued', 'starting', 'playing'].includes(i.status));
  if (active.length >= (Number(settings.maxQueue) || MAX_QUEUE)) return { ok: false, error: 'Очередь заполнена' };
  if (!settings.allowDuplicates && active.some(i => i.youtubeId === vid))
    return { ok: false, error: 'Это видео уже в очереди' };

  // Ручная проверка одинаково действует на все заказы — даже на владельца.
  // Так выкуп за баллы и заказ из панели не могут сразу уйти в эфир.
  const status = settings.requireModeration ? 'pending' : 'queued';
  const item = {
    id: newId(), youtubeId: vid, url: clean, requester: requester || 'гость',
    userId: userId || null, via,
    status, createdAt: Date.now(), queuedAt: status === 'queued' ? Date.now() : null,
    title: vid, thumb: thumbOf(vid), duration: 0,
    kind: /music\.youtube\.com/.test(clean) ? 'audio' : 'video'
  };
  data.items.push(item);
  lastOrderAt.set(key, Date.now());
  lookupMeta(vid).then(m => {
    item.title = m.title;
    if (m.author && !item.author) item.author = m.author;
    changed();
  });
  // Прямые потоки, чтобы OBS не зависел от YouTube IFrame API.
  resolveYoutube(clean).then(m => {
    if (m.title) item.title = m.title;
    if (m.author) item.author = m.author;
    if (m.duration > 0) item.duration = m.duration;
    item.audioUrl = m.audioUrl;
    item.videoUrl = m.videoUrl;
    // Название приходит позже — проверяем ban-листы и по нему тоже.
    const lateBan = checkBan({ url: item.url, title: item.title, requester: item.requester });
    if (lateBan && ['queued', 'pending'].includes(item.status)) {
      item.status = 'rejected';
      releaseMedia(item.audioUrl);
      releaseMedia(item.videoUrl);
      console.log(`[ moderation ] ${item.youtubeId}: ${lateBan}`);
    }
    const activeNow = activeItem();
    if (activeNow && activeNow.id === item.id && activeNow.status === 'playing') armWatchdog(activeNow);
    changed();
  }).catch(e => console.warn(`[resolve] ${vid}: ${e.message}`));
  if (status === 'queued') startNext();
  changed();
  return { ok: true, item: pubItem(item) };
}

function mountQueue(app, server, { currentUser, onSettingsChanged, rewardStatus, onTrackStarted, onTrackFailed }) {
  trackHooks = { onTrackStarted, onTrackFailed };
  // Потоки от yt-dlp: same-origin, с поддержкой Range и без CORS-проблем.
  app.get('/media/:id', streamMedia);

  wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', ws => {
    ws.role = 'app';
    ws.on('message', raw => {
      let m = {};
      try { m = JSON.parse(String(raw)); } catch {}
      if (m.type === 'hello') {
        ws.role = m.role === 'player' ? 'player' : 'app';
        clearTimeout(offlineTimer);
        broadcast();
      }
    });
    ws.on('close', () => setTimeout(() => { broadcast(); checkPlayer(); }, 50));
    ws.send(JSON.stringify({ type: 'state', state: state() }));
  });

  startNext();
  save();

  const need = (req, res, needOwner) => {
    const u = currentUser(req);
    if (!u) { res.status(401).json({ error: 'Нужен вход' }); return null; }
    if (needOwner && u.role !== 'owner') { res.status(403).json({ error: 'Только владелец' }); return null; }
    return u;
  };

  app.get('/api/queue', (req, res) => {
    const u = currentUser(req);
    const out = state();
    out.settings = {
      requireModeration: !!settings.requireModeration,
      rewardName: settings.rewardName || 'Заказ трека',
      rewardCost: settings.rewardCost || 100,
      cooldownSec: settings.cooldownSec,
      maxQueue: settings.maxQueue,
      allowDuplicates: !!settings.allowDuplicates,
      bannedWords: settings.bannedWords,
      bannedDomains: settings.bannedDomains,
      bannedUsers: settings.bannedUsers,
      bannedArtists: settings.bannedArtists
    };
    if (rewardStatus) out.twitchReward = rewardStatus();
    if (u && u.role === 'owner') {
      out.pending = data.items.filter(i => i.status === 'pending').map(pubItem);
    }
    if (u) {
      const mine = data.items.filter(i => i.userId === u.id);
      out.stats = { total: mine.length, played: mine.filter(i => i.status === 'done').length };
    }
    res.json(out);
  });

  // переключатель ручной проверки заказов + награда за баллы (только владелец)
  app.post('/api/settings', (req, res) => {
    if (!need(req, res, true)) return;
    const b = req.body || {};
    let rewardChanged = false;
    if (typeof b.requireModeration === 'boolean') settings.requireModeration = b.requireModeration;
    if (typeof b.rewardName === 'string') {
      const name = b.rewardName.trim().slice(0, 50);
      if (name && name !== settings.rewardName) { settings.rewardName = name; rewardChanged = true; }
    }
    if (b.rewardCost !== undefined) {
      const cost = Math.max(1, Math.min(100000, Math.round(Number(b.rewardCost) || 0)));
      if (cost && cost !== settings.rewardCost) { settings.rewardCost = cost; rewardChanged = true; }
    }
    if (b.cooldownSec !== undefined) settings.cooldownSec = Math.max(0, Math.min(3600, Math.round(Number(b.cooldownSec) || 0)));
    if (b.maxQueue !== undefined) settings.maxQueue = Math.max(1, Math.min(500, Math.round(Number(b.maxQueue) || 50)));
    if (typeof b.allowDuplicates === 'boolean') settings.allowDuplicates = b.allowDuplicates;
    for (const key of ['bannedWords', 'bannedDomains', 'bannedUsers', 'bannedArtists']) {
      if (Array.isArray(b[key]) || typeof b[key] === 'string') {
        const raw = Array.isArray(b[key]) ? b[key] : String(b[key]).split('\n');
        settings[key] = raw.map(x => String(x || '').trim().slice(0, 120)).filter(Boolean).slice(0, 100);
      }
    }
    saveSettings();
    changed();
    if (rewardChanged && onSettingsChanged) onSettingsChanged();
    res.json({
      ok: true,
      settings: {
        requireModeration: !!settings.requireModeration,
        rewardName: settings.rewardName, rewardCost: settings.rewardCost,
        cooldownSec: settings.cooldownSec, maxQueue: settings.maxQueue,
        allowDuplicates: !!settings.allowDuplicates,
        bannedWords: settings.bannedWords, bannedDomains: settings.bannedDomains,
        bannedUsers: settings.bannedUsers, bannedArtists: settings.bannedArtists
      }
    });
  });

  app.post('/api/queue', (req, res) => {
    const u = need(req, res, false);
    if (!u) return;
    const result = addTrack({
      url: req.body.url,
      requester: u.username,
      userId: u.id,
      via: 'site',
      trusted: u.role === 'owner'
    });
    if (!result.ok) {
      const code = /Подожди/.test(result.error) ? 429 : /заполнена|уже в очереди/.test(result.error) ? 409 : 400;
      return res.status(code).json({ error: result.error });
    }
    res.json({ item: result.item });
  });

  app.post('/api/queue/:id/approve', (req, res) => {
    if (!need(req, res, true)) return;
    const item = data.items.find(i => i.id === req.params.id && i.status === 'pending');
    if (!item) return res.status(404).json({ error: 'Не найдено' });
    item.status = 'queued';
    item.queuedAt = Date.now();
    startNext();
    changed();
    res.json({ ok: true });
  });

  app.post('/api/queue/:id/reject', (req, res) => {
    if (!need(req, res, true)) return;
    const item = data.items.find(i => i.id === req.params.id && i.status === 'pending');
    if (!item) return res.status(404).json({ error: 'Не найдено' });
    item.status = 'rejected';
    releaseMedia(item.audioUrl);
    releaseMedia(item.videoUrl);
    changed();
    res.json({ ok: true });
  });

  // audio/video для одного трека (для плеера и OBS-источника)
  app.post('/api/queue/:id/kind', (req, res) => {
    if (!need(req, res, true)) return;
    const item = data.items.find(i => i.id === req.params.id &&
      ['pending', 'queued', 'starting', 'playing'].includes(i.status));
    if (!item) return res.status(404).json({ error: 'Не найдено' });
    const kind = String(req.body.kind || '') === 'audio' ? 'audio'
      : String(req.body.kind || '') === 'video' ? 'video' : null;
    if (!kind) return res.status(400).json({ error: 'Нужен kind: audio или video' });
    item.kind = kind;
    changed();
    res.json({ ok: true, kind });
  });

  app.post('/api/queue/:id/remove', (req, res) => {
    if (!need(req, res, true)) return;
    const item = data.items.find(i => i.id === req.params.id && ['pending', 'queued', 'starting', 'playing'].includes(i.status));
    if (!item) return res.status(404).json({ error: 'Не найдено' });
    if (item.status === 'starting' || item.status === 'playing') {
      finish(item.id, 'removed');
    } else {
      item.status = 'removed';
      releaseMedia(item.audioUrl);
      releaseMedia(item.videoUrl);
      changed();
    }
    res.json({ ok: true });
  });

  // пропуск текущего трека кнопкой в кабинете
  app.post('/api/queue/skip', (req, res) => {
    if (!need(req, res, false)) return;
    const cur = activeItem();
    res.json({ ok: cur ? finish(cur.id, 'skipped') : false });
  });

  // состояние для плеера (публично: страница плеера в OBS без логина)
  app.get('/api/player/state', (req, res) => {
    const s = state();
    res.json({ serverNow: s.serverNow, current: s.now, next: s.queue, players: s.players, settings: {} });
  });

  // плеер сообщает реальную длительность ролика — для прогресса и защиты от обрыва
  app.post('/api/player/meta', (req, res) => {
    if (!playerAuth(req, res)) return;
    const item = data.items.find(i => i.id === String(req.query.id || ''));
    const dur = Number(req.query.duration);
    if (item && Number.isFinite(dur) && dur > 0) {
      item.duration = Math.round(dur);
      const active = activeItem();
      if (active && active.id === item.id && active.status === 'playing') armWatchdog(active);
      changed();
    }
    res.json({ ok: true });
  });

  const playerAuth = (req, res) => {
    if (!PLAYER_KEY) return true; // ключ отключён в .env
    if (req.query.key === PLAYER_KEY) return true;
    // владелец может пользоваться плеером в браузере по своей сессии
    const u = currentUser(req);
    if (u && u.role === 'owner') return true;
    res.status(403).json({ error: 'bad key' });
    return false;
  };

  app.post('/api/player/started', (req, res) => {
    if (!playerAuth(req, res)) return;
    lastPlayerPing = Date.now();
    res.json({ ok: markStarted(String(req.query.id || '')) });
  });

  // плеер жив: обновляем отметку и отдаём актуальное состояние
  app.post('/api/player/ping', (req, res) => {
    if (!playerAuth(req, res)) return;
    lastPlayerPing = Date.now();
    res.json({ ok: true, state: state() });
  });

  app.post('/api/player/next', (req, res) => {
    if (!playerAuth(req, res)) return;
    res.json({ ok: finish(String(req.query.id || ''), 'done') });
  });

  app.post('/api/player/failed', (req, res) => {
    if (!playerAuth(req, res)) return;
    res.json({ ok: finish(String(req.query.id || ''), 'failed') });
  });
}

module.exports = { mountQueue, ytId, addTrack };
