const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const FILE = path.join(__dirname, '..', 'data', 'queue.json');
const COOLDOWN_MS = 60 * 1000;
const MAX_QUEUE = 50;
const ALLOW_DUPLICATES = false;
const REQUIRE_MODERATION = true;
const START_TIMEOUT_MS = 20 * 1000;      // плеер должен подтвердить старт за 20 с
const PLAYER_GRACE_MS = 15 * 1000;       // плеер пропал во время трека: ждём 15 с на переподключение
const WATCHDOG_MS = 3 * 60 * 60 * 1000;
const PLAYER_KEY = process.env.PLAYER_KEY || '';

if (!PLAYER_KEY) console.warn('[queue] PLAYER_KEY не задан в .env: плеер не сможет подтверждать треки');

const lastOrderAt = new Map();
let startTimer = null;
let watchdog = null;
let offlineTimer = null;
let wss = null;

function load() {
  if (!fs.existsSync(FILE)) return { items: [] };
  const d = JSON.parse(fs.readFileSync(FILE, 'utf8')); // битый файл: падаем, не затираем
  d.items.forEach(i => {
    if (i.status === 'starting' || i.status === 'playing') i.status = 'queued';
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
const pubItem = i => ({ id: i.id, youtubeId: i.youtubeId, requester: i.requester, status: i.status });
const activeItem = () => data.items.find(i => i.status === 'starting' || i.status === 'playing') || null;
const nextQueued = () =>
  data.items.filter(i => i.status === 'queued').sort((a, b) => a.queuedAt - b.queuedAt)[0] || null;

function playersOnline() {
  let n = 0;
  if (wss) wss.clients.forEach(c => { if (c.readyState === 1 && c.role === 'player') n++; });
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
  console.log(`[queue] ${cur.youtubeId} -> ${status}`);
  startNext();
  changed();
  return true;
}

// плеер подтвердил, что видео реально играет
function markStarted(id) {
  const cur = activeItem();
  if (!cur || cur.id !== id || cur.status !== 'starting') return false;
  cur.status = 'playing';
  clearTimeout(startTimer);
  clearTimeout(watchdog);
  watchdog = setTimeout(() => finish(id, 'done'), WATCHDOG_MS);
  console.log(`[player] играет ${cur.youtubeId}`);
  changed();
  return true;
}

// если плеер закрыли во время трека, через 15 с снимаем трек
function checkPlayer() {
  clearTimeout(offlineTimer);
  if (playersOnline() > 0) return;
  offlineTimer = setTimeout(() => {
    const cur = activeItem();
    if (cur && cur.status === 'playing' && playersOnline() === 0) finish(cur.id, 'interrupted');
  }, PLAYER_GRACE_MS);
}

function mountQueue(app, server, { currentUser }) {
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
    if (u && u.role === 'owner') {
      out.pending = data.items.filter(i => i.status === 'pending').map(pubItem);
    }
    res.json(out);
  });

  app.post('/api/queue', (req, res) => {
    const u = need(req, res, false);
    if (!u) return;
    const url = String(req.body.url || '').trim();
    const vid = ytId(url);
    if (!vid) return res.status(400).json({ error: 'Нужна ссылка на YouTube' });

    const isOwner = u.role === 'owner';
    if (!isOwner) {
      const wait = COOLDOWN_MS - (Date.now() - (lastOrderAt.get(u.id) || 0));
      if (wait > 0) return res.status(429).json({ error: `Подожди ${Math.ceil(wait / 1000)} с` });
    }

    const active = data.items.filter(i => ['pending', 'queued', 'starting', 'playing'].includes(i.status));
    if (active.length >= MAX_QUEUE) return res.status(409).json({ error: 'Очередь заполнена' });
    if (!ALLOW_DUPLICATES && active.some(i => i.youtubeId === vid))
      return res.status(409).json({ error: 'Это видео уже в очереди' });

    const status = REQUIRE_MODERATION && !isOwner ? 'pending' : 'queued';
    const item = {
      id: newId(), youtubeId: vid, url, requester: u.username, userId: u.id,
      status, createdAt: Date.now(), queuedAt: status === 'queued' ? Date.now() : null
    };
    data.items.push(item);
    lastOrderAt.set(u.id, Date.now());
    if (status === 'queued') startNext();
    changed();
    res.json({ item: pubItem(item) });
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

  app.post('/api/queue/:id/remove', (req, res) => {
    if (!need(req, res, true)) return;
    const item = data.items.find(i => i.id === req.params.id && ['pending', 'queued', 'starting', 'playing'].includes(i.status));
    if (!item) return res.status(404).json({ error: 'Не найдено' });
    if (item.status === 'starting' || item.status === 'playing') {
      finish(item.id, 'removed');
    } else {
      item.status = 'removed';
      changed();
    }
    res.json({ ok: true });
  });

  const playerAuth = (req, res) => {
    if (!PLAYER_KEY || req.query.key !== PLAYER_KEY) {
      res.status(403).json({ error: 'bad key' });
      return false;
    }
    return true;
  };

  app.post('/api/player/started', (req, res) => {
    if (!playerAuth(req, res)) return;
    res.json({ ok: markStarted(String(req.query.id || '')) });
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

module.exports = { mountQueue, ytId };
