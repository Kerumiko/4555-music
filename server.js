require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const scrypt = promisify(crypto.scrypt);
const http = require('http');
const { mountQueue } = require('./lib/queue');
const twitchRewards = require('./lib/twitch-rewards');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const TW_ID = process.env.TWITCH_CLIENT_ID || '';
const TW_SECRET = process.env.TWITCH_CLIENT_SECRET || '';
const OWNER = (process.env.OWNER_USERNAME || 'demonesa_fox').toLowerCase();
// В консоли Twitch уже настроен именно этот адрес (работал изначально).
const CALLBACK_PATH = '/auth/callback';
const DB_FILE = path.join(__dirname, 'data', 'users.json');
const SESSION_DAYS = 30;
const NAME_RE = /^[A-Za-zА-Яа-яЁё0-9_-]{3,24}$/;

// ---------- хранилище ----------
function loadDb() {
  if (!fs.existsSync(DB_FILE)) return { users: [], sessions: [] };
  return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); // битый файл: падаем, не затираем
}
function saveDb() {
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db, null, 2));
  fs.renameSync(DB_FILE + '.tmp', DB_FILE);
}
const db = loadDb();

// ---------- утилиты ----------
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const newId = () => crypto.randomBytes(16).toString('hex');
const pub = u => ({ id: u.id, username: u.username, role: u.role, provider: u.provider });
const roleFor = name => (name.toLowerCase() === OWNER ? 'owner' : 'user');
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const key = await scrypt(pw, salt, 64);
  return `scrypt$${salt}$${key.toString('hex')}`;
}
async function checkPassword(pw, stored) {
  const [, salt, hex] = stored.split('$');
  const key = await scrypt(pw, salt, 64);
  const ref = Buffer.from(hex, 'hex');
  return ref.length === key.length && crypto.timingSafeEqual(ref, key);
}

function readCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach(part => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}
function currentUser(req) {
  const token = readCookies(req).sid;
  if (!token) return null;
  const s = db.sessions.find(x => x.hash === sha(token));
  if (!s || s.exp < Date.now()) return null;
  return db.users.find(u => u.id === s.userId) || null;
}
function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions = db.sessions.filter(s => s.exp > Date.now());
  db.sessions.push({ hash: sha(token), userId, exp: Date.now() + SESSION_DAYS * 864e5 });
  saveDb();
  const secure = PUBLIC_URL.startsWith('https') ? '; Secure' : '';
  res.setHeader('Set-Cookie',
    `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`);
}

// защита от перебора: 10 неудач за 15 минут на ip|логин
const fails = new Map();
function tooMany(key) {
  const now = Date.now();
  const arr = (fails.get(key) || []).filter(t => now - t < 15 * 60e3);
  fails.set(key, arr);
  return arr.length >= 10;
}
function failed(key) {
  const arr = fails.get(key) || [];
  arr.push(Date.now());
  fails.set(key, arr);
}

// ---------- приложение ----------
const app = express();
const server = http.createServer(app);
app.set('trust proxy', 1);
app.use(express.json({ limit: '4kb' }));
app.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

// страницы
app.get('/', (req, res) => {
  if (currentUser(req)) return res.redirect('/app');
  res.sendFile(path.join(__dirname, 'public', 'welcome.html'));
});
app.get('/app', (req, res) => {
  if (!currentUser(req)) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'app.html'));
});

// плеер для OBS и браузера: ключ подставляется сам, чтобы OBS-источник
// мог подтверждать старт/конец трека без ручной правки адреса
for (const route of ['/player', '/widget', '/widget-framed']) {
  app.get(route, (req, res) => {
    const q = new URLSearchParams(req.query);
    if (process.env.PLAYER_KEY && q.get('key') !== process.env.PLAYER_KEY) {
      q.set('key', process.env.PLAYER_KEY);
      return res.redirect(route + '?' + q.toString());
    }
    res.sendFile(path.join(__dirname, 'public', 'player.html'));
  });
}

// регистрация
app.post('/api/auth/register', wrap(async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (!NAME_RE.test(username))
    return res.status(400).json({ error: 'Логин: 3–24 символа, буквы, цифры, _ и -' });
  if (password.length < 6 || password.length > 128)
    return res.status(400).json({ error: 'Пароль: от 6 до 128 символов' });
  if (db.users.some(u => u.lower === username.toLowerCase()))
    return res.status(409).json({ error: 'Такой логин уже занят' });

  const user = {
    id: newId(), username, lower: username.toLowerCase(),
    role: roleFor(username), provider: 'local',
    passHash: await hashPassword(password), createdAt: Date.now()
  };
  db.users.push(user);
  saveDb();
  startSession(res, user.id);
  res.json({ user: pub(user) });
}));

// вход логином
app.post('/api/auth/login', wrap(async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const key = req.ip + '|' + username.toLowerCase();
  if (tooMany(key))
    return res.status(429).json({ error: 'Слишком много попыток. Подожди 15 минут' });

  const user = db.users.find(u => u.lower === username.toLowerCase());
  if (!user || !user.passHash || !(await checkPassword(password, user.passHash))) {
    failed(key);
    return res.status(401).json({ error: 'Неверный логин или пароль' });
  }
  fails.delete(key);
  startSession(res, user.id);
  res.json({ user: pub(user) });
}));

// выход
app.post('/api/auth/logout', (req, res) => {
  const token = readCookies(req).sid;
  if (token) {
    db.sessions = db.sessions.filter(s => s.hash !== sha(token));
    saveDb();
  }
  res.setHeader('Set-Cookie', 'sid=; Path=/; HttpOnly; Max-Age=0');
  res.json({ ok: true });
});

// кто я
app.get('/api/auth/me', (req, res) => {
  const u = currentUser(req);
  res.json({ user: u ? pub(u) : null });
});

// вход через Twitch: шаг 1. State хранится на диске — перезапуск сервера
// не должен обрывать已进入ный логин.
const PENDING_FILE = path.join(__dirname, 'data', 'twitch-pending.json');
function loadPending() {
  try { return JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8')); } catch { return {}; }
}
function savePending(obj) {
  fs.mkdirSync(path.dirname(PENDING_FILE), { recursive: true });
  fs.writeFileSync(PENDING_FILE + '.tmp', JSON.stringify(obj));
  fs.renameSync(PENDING_FILE + '.tmp', PENDING_FILE);
}
app.get('/auth/twitch', (req, res) => {
  if (!TW_ID) return res.status(500).send('Не задан TWITCH_CLIENT_ID в .env');
  const state = crypto.randomBytes(16).toString('hex');
  const pending = loadPending();
  pending[state] = { exp: Date.now() + 10 * 60e3, used: false };
  savePending(pending);
  res.set('Cache-Control', 'no-store');
  const url = new URL('https://id.twitch.tv/oauth2/authorize');
  url.search = new URLSearchParams({
    client_id: TW_ID,
    redirect_uri: PUBLIC_URL + CALLBACK_PATH,
    response_type: 'code',
    state
  }).toString();
  console.log('[twitch] redirect_uri =', PUBLIC_URL + CALLBACK_PATH);
  res.redirect(url.toString());
});

// вход через Twitch: шаг 2
async function twitchCallback(req, res) {
  const { code, state, error, error_description } = req.query;
  const pending = loadPending();
  let rec = pending[state];
  if (typeof rec === 'number') { rec = { exp: rec, used: false }; pending[state] = rec; }
  const exp = rec && rec.exp;
  if (rec && rec.used) {
    savePending(pending);
    if (currentUser(req)) return res.redirect('/app');
  }
  if (rec) { rec.used = true; savePending(pending); }
  savePending(pending);
  if (error) {
    console.error('[twitch] ошибка от Twitch:', error, '|', error_description || '');
    return res.redirect('/?error=' + encodeURIComponent(error));
  }
  if (!exp || exp < Date.now()) return res.redirect('/?error=state');
  if (!code) return res.redirect('/?error=code');

  const tok = await fetch('https://id.twitch.tv/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: TW_ID,
      client_secret: TW_SECRET,
      code,
      grant_type: 'authorization_code',
      redirect_uri: PUBLIC_URL + CALLBACK_PATH
    })
  });
  if (!tok.ok) {
    console.error('[twitch] token', tok.status, await tok.text());
    return res.redirect('/?error=twitch');
  }
  const { access_token } = await tok.json();

  const pr = await fetch('https://api.twitch.tv/helix/users', {
    headers: { Authorization: 'Bearer ' + access_token, 'Client-Id': TW_ID }
  });
  if (!pr.ok) {
    console.error('[twitch] profile', pr.status, await pr.text());
    return res.redirect('/?error=twitch');
  }
  const profile = (await pr.json()).data[0];

  let user = db.users.find(u => u.twitchId === profile.id);
  if (!user) {
    let name = profile.login;
    if (db.users.some(u => u.lower === name.toLowerCase()))
      name = name + '_' + newId().slice(0, 4);
    user = {
      id: newId(), username: name, lower: name.toLowerCase(),
      role: roleFor(profile.login), provider: 'twitch',
      twitchId: profile.id, createdAt: Date.now()
    };
    db.users.push(user);
    saveDb();
  }
  startSession(res, user.id);
  res.redirect('/app');
}

// Оба адреса работают: старый '/auth/callback' и новый '/auth/twitch/callback'.
for (const route of [CALLBACK_PATH, '/auth/callback']) app.get(route, wrap(twitchCallback));

mountQueue(app, server, {
  currentUser,
  onSettingsChanged: twitchRewards.settingsChanged,
  rewardStatus: twitchRewards.status,
  onTrackStarted: twitchRewards.onTrackStarted,
  onTrackFailed: twitchRewards.onTrackFailed
});

// диагностика подключения баллов (только владелец)
app.get('/api/twitch/status', (req, res) => {
  const u = currentUser(req);
  if (!u || u.role !== 'owner') return res.status(403).json({ error: 'Только владелец' });
  res.json(twitchRewards.status());
});

app.use('/api', (req, res) => {
  res.status(404).json({ error: `Нет маршрута ${req.method} ${req.originalUrl}` });
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Внутренняя ошибка сервера' });
});

// Заказы за баллы Twitch. Ошибки тут не должны ронять сервер/плеер.
Promise.resolve(twitchRewards.start()).catch(e => console.error('[twitch] старт:', e.message));

server.listen(PORT, () => console.log(`Открой: http://localhost:${PORT}`));
