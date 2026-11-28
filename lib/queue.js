const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const FILE = path.join(__dirname, '..', 'data', 'queue.json');
const COOLDOWN_MS = 60 * 1000;          // кулдаун на пользователя
const MAX_QUEUE = 50;                   // максимум активных заказов
const ALLOW_DUPLICATES = false;         // одно видео дважды не ставим
const REQUIRE_MODERATION = true;        // заказы ждут одобрения владельца
const PLAYER_KEY = process.env.PLAYER_KEY || '';
const WATCHDOG_MS = 3 * 60 * 60 * 1000; // защита от зависания: трек без завершения за 3 часа пропускается

const lastOrderAt = new Map();
let watchdog = null;
let wss = null;

function load() {
  if (!fs.existsSync(FILE)) return { items: [] };
  const d = JSON.parse(fs.readFileSync(FILE, 'utf8')); // битый файл: падаем, не затираем
  // трек, который играл до перезапуска, возвращаем в очередь
  d.items.forEach(i => { if (i.status === 'playing') i.status = 'queued'; });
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
const nowItem = () => data.items.find(i => i.status === 'playing') || null;
const nextQueued = () =>
  data.items.filter(i => i.status === 'queued').sort((a, b) => a.queuedAt - b.queuedAt)[0] || null;

function state() {
  const cur = nowItem();
  return {
    serverNow: Date.now(),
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

function startNext() {
  if (nowItem()) return;
  const next = nextQueued();
  if (!next) return;
  next.status = 'playing';
  clearTimeout(watchdog);
  const id = next.id;
  watchdog = setTimeout(() => finish(id), WATCHDOG_MS);
}

function finish(id) {
  const cur = nowItem();
  if (!cur || cur.id !== id) return false;
  cur.status = 'done';
  clearTimeout(watchdog);
  startNext();
  changed();
  return true;
}

function mountQueue(app, server, { currentUser }) {
  wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', ws => ws.send(JSON.stringify({ type: 'state', state: state() })));

  startNext();
  save();

  const need = (req, res, needOwner) => {
    const u = currentUser(req);
    if (!u) { res.status(401).json({ error: 'Нужен вход' }); return null; }
    if (needOwner && u.role !== 'owner') { res.status(403).json({ error: 'Только владелец' }); return null; }
    return u;
  };

  // очередь (видна всем); владельцу дополнительно список ожидающих одобрения
  app.get('/api/queue', (req, res) => {
    const u = currentUser(req);
    const out = state();
    if (u && u.role === 'owner') {
      out.pending = data.items.filter(i => i.status === 'pending').map(pubItem);
    }
    res.json(out);
  });

  // заказ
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

    const active = data.items.filter(i => ['pending', 'queued', 'playing'].includes(i.status));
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

  // одобрить (владелец)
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

  // убрать или отклонить (владелец)
  app.post('/api/queue/:id/remove', (req, res) => {
    if (!need(req, res, true)) return;
    const item = data.items.find(i => i.id === req.params.id && ['pending', 'queued', 'playing'].includes(i.status));
    if (!item) return res.status(404).json({ error: 'Не найдено' });
    const wasPlaying = item.status === 'playing';
    item.status = 'removed';
    if (wasPlaying) { clearTimeout(watchdog); startNext(); }
    changed();
    res.json({ ok: true });
  });

  // плеер сообщает, что трек закончился или не воспроизводится
  app.post('/api/player/next', (req, res) => {
    if (!PLAYER_KEY || req.query.key !== PLAYER_KEY) return res.status(403).json({ error: 'bad key' });
    finish(String(req.query.id || ''));
    res.json({ ok: true });
  });
}

module.exports = { mountQueue, ytId };
