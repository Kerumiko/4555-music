// Техподдержка внутри сайта: публичные диалоги и админский ящик.
// Состояние лежит в общем store (KV/Supabase), поэтому переживает деплой.
// Публичный доступ к чужому диалогу возможен только по секретному токену,
// который выдаётся при создании и хранится в localStorage браузера.
'use strict';
const crypto = require('crypto');

const SECTION = 'support';
const MAX_THREADS = 200;
const MAX_MESSAGES = 80;
const MAX_TEXT = 2000;
const MAX_NAME = 40;
const MIN_GAP_MS = 1500;

const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const hash = token => crypto.createHash('sha256').update(String(token)).digest('hex');
const now = () => Date.now();

function load(store) {
  const d = store.get(SECTION, {}) || {};
  if (!d.threads || typeof d.threads !== 'object' || Array.isArray(d.threads)) d.threads = {};
  return d;
}
function save(store, d) {
  const items = Object.values(d.threads).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  for (const t of items.slice(MAX_THREADS)) delete d.threads[t.id];
  store.set(SECTION, d);
}
function findToken(d, token) {
  if (!token) return null;
  const h = hash(token);
  return Object.values(d.threads).find(t => t.tokenHash === h) || null;
}
function findUser(d, u) {
  if (!u || !u.id) return null;
  const open = Object.values(d.threads)
    .filter(t => t.userId === u.id && t.status !== 'closed')
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return open[0] || null;
}
function messagesOf(t) {
  return (t.messages || []).map(m => ({
    id: m.id, from: m.from, name: m.name || '', text: m.text, at: m.at
  }));
}
function full(t) {
  return {
    id: t.id, name: t.name || 'Гость', status: t.status || 'open',
    createdAt: t.createdAt, updatedAt: t.updatedAt, unread: Number(t.unread) || 0,
    messages: messagesOf(t)
  };
}
function summary(t) {
  const msgs = t.messages || [];
  const last = msgs[msgs.length - 1] || null;
  return {
    id: t.id, name: t.name || 'Гость', status: t.status || 'open',
    updatedAt: t.updatedAt, unread: Number(t.unread) || 0,
    lastText: last ? last.text.slice(0, 140) : '',
    lastFrom: last ? last.from : '',
    messages: msgs.length
  };
}
function addMessage(t, from, name, text) {
  const m = { id: crypto.randomBytes(8).toString('hex'), from, name, text, at: now() };
  t.messages = t.messages || [];
  t.messages.push(m);
  if (t.messages.length > MAX_MESSAGES) t.messages = t.messages.slice(-MAX_MESSAGES);
  t.updatedAt = m.at;
  return m;
}
function ownerOrBot(req, deps) {
  const u = deps.currentUser(req);
  return u && (deps.isOwner(u) || deps.isBot(u)) ? u : null;
}

function register(app, deps) {
  const { store, wrap } = deps;

  // Публичный вход: без токена создаём диалог, с токеном — продолжаем свой.
  app.post('/api/support/thread', wrap(async (req, res) => {
    const b = req.body || {};
    const text = clean(b.text, MAX_TEXT);
    if (!text) return res.status(400).json({ error: 'Напиши сообщение' });
    let token = clean(req.get('x-support-token') || b.token, 200);
    const u = deps.currentUser(req);
    const d = load(store);
    let t = findToken(d, token) || (!token ? findUser(d, u) : null);
    if (token && !t) return res.status(403).json({ error: 'Диалог не найден — открой новое обращение' });
    if (t && !token) {
      // Вошедший зритель может потерять localStorage — выдаём токен заново,
      // но только владельцу сессии найти его старый диалог.
      token = crypto.randomBytes(24).toString('base64url');
      t.tokenHash = hash(token);
    }
    if (!t) {
      const newToken = crypto.randomBytes(24).toString('base64url');
      const id = crypto.randomBytes(12).toString('hex');
      const name = clean((u && u.username) || b.name, MAX_NAME) || 'Гость';
      t = {
        id, tokenHash: hash(newToken), userId: u ? u.id : '', name,
        status: 'open', createdAt: now(), updatedAt: now(), unread: 0, messages: []
      };
      d.threads[id] = t;
      res.locals.supportToken = newToken;
    }
    const lastUser = [...(t.messages || [])].reverse().find(m => m.from === 'user');
    if (lastUser && now() - lastUser.at < MIN_GAP_MS)
      return res.status(429).json({ error: 'Слишком быстро — подожди пару секунд' });
    const name = clean((u && u.username) || b.name || t.name, MAX_NAME) || 'Гость';
    t.name = name;
    addMessage(t, 'user', name, text);
    t.unread = (Number(t.unread) || 0) + 1;
    save(store, d);
    res.json({
      ok: true,
      threadId: t.id,
      token: res.locals.supportToken || token,
      ...full(t)
    });
  }));

  app.get('/api/support/thread', wrap(async (req, res) => {
    const token = clean(req.get('x-support-token') || req.query.token, 200);
    const d = load(store);
    const t = d.threads[String(req.query.thread || '')] || findToken(d, token);
    if (!t) return res.status(404).json({ error: 'Диалог не найден' });
    const u = deps.currentUser(req);
    const allowed = t.tokenHash === hash(token) || (u && u.id && t.userId === u.id);
    if (!allowed) return res.status(403).json({ error: 'Нет доступа к диалогу' });
    res.json(full(t));
  }));

  // --- админский ящик ---
  app.get('/api/admin/support', wrap(async (req, res) => {
    if (!ownerOrBot(req, deps)) return res.status(403).json({ error: 'Только владелец' });
    const d = load(store);
    const threads = Object.values(d.threads)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map(summary);
    res.json({ threads, unread: threads.reduce((n, t) => n + t.unread, 0) });
  }));

  app.get('/api/admin/support/:id', wrap(async (req, res) => {
    if (!ownerOrBot(req, deps)) return res.status(403).json({ error: 'Только владелец' });
    const t = load(store).threads[String(req.params.id || '')];
    if (!t) return res.status(404).json({ error: 'Диалог не найден' });
    res.json(full(t));
  }));

  app.post('/api/admin/support/:id/reply', wrap(async (req, res) => {
    if (!ownerOrBot(req, deps)) return res.status(403).json({ error: 'Только владелец' });
    const text = clean(req.body && req.body.text, MAX_TEXT);
    if (!text) return res.status(400).json({ error: 'Пустой ответ' });
    const d = load(store);
    const t = d.threads[String(req.params.id || '')];
    if (!t) return res.status(404).json({ error: 'Диалог не найден' });
    addMessage(t, 'admin', 'Поддержка 4555', text);
    t.unread = 0;
    save(store, d);
    res.json({ ok: true, ...full(t) });
  }));

  app.post('/api/admin/support/:id/status', wrap(async (req, res) => {
    if (!ownerOrBot(req, deps)) return res.status(403).json({ error: 'Только владелец' });
    const status = String(req.body && req.body.status || '');
    if (status !== 'open' && status !== 'closed')
      return res.status(400).json({ error: 'Нужен open или closed' });
    const d = load(store);
    const t = d.threads[String(req.params.id || '')];
    if (!t) return res.status(404).json({ error: 'Диалог не найден' });
    t.status = status;
    t.updatedAt = now();
    save(store, d);
    res.json({ ok: true, ...full(t) });
  }));
}

module.exports = { register, SECTION, MAX_TEXT };
