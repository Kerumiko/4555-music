require('dotenv').config({ quiet: true });
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { promisify } = require('util');
const scrypt = promisify(crypto.scrypt);
const http = require('http');
const store = require('./lib/store-cloud');
const sec = require('./lib/secrets.cjs');
const { LoginLimiter, createStoreBackend } = require('./lib/login-limiter');
const assets = require('./lib/assets.cjs');
const instance = require('./lib/instance.cjs');
const mfa = require('./lib/mfa.cjs');
const frameStorage = require('./lib/frame-storage.cjs');
const chatWatch = require('./lib/chat-watch.cjs');
const support = require('./lib/support.cjs');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_URL = require('./lib/public-url.cjs').resolvePublicUrl(process.env, PORT);
const TW_ID = process.env.TWITCH_CLIENT_ID || '';
const TW_SECRET = process.env.TWITCH_CLIENT_SECRET || '';
const OWNER = (process.env.OWNER_USERNAME || 'demonesa_fox').toLowerCase();
const OWNER_ID = (process.env.OWNER_TWITCH_ID || '').trim();
// В консоли Twitch уже настроен именно этот адрес (работал изначально).
const CALLBACK_PATH = '/auth/callback';
const SESSION_DAYS = 30;
// Сколько живых сессий держим на одного пользователя. Объявлено на верхнем
// уровне: migrateLegacySessions() вызывает rememberSession() ещё до того, как
// тело main() дойдёт до этой строки.
const MAX_SESSIONS_PER_USER = 10;
// Кэш сессий и TTL тоже нужны до первого await в main(): rememberSession()
// вызывается из migrateLegacySessions() раньше, чем тело main() дойдёт до их
// прежнего места. Поэтому объявлены здесь, на верхнем уровне модуля.
const sessionCache = new Map(); // hash -> { userId, exp }
const SESSION_TTL_SEC = SESSION_DAYS * 86400;
const NAME_RE = /^[A-Za-zА-Яа-яЁё0-9_-]{3,24}$/;

// ---------- хранилище ----------
async function main() {
  await store.load(); // estado из Cloudflare KV до загрузки остальных модулей

  // Ключ шифрования токенов: TOKEN_KEY из env или secret в Worker. Без ключа
  // в проде не стартуем — иначе токены Twitch уедут в KV открытым текстом.
  await sec.init();

  // Один активный процесс: EventSub и очередь живут в памяти. Если другой
  // инстанс ещё держит KV-аренду, ждём его ухода, а не запускаемся параллельно.
  let lease = null;
  // Render ждёт открытый порт ограниченное время. Ожидание чужой аренды 20 с плюс
  // загрузка state/EventSub упиралось в его port scan timeout — сервис
  // помечался как упавший до того, как server.listen() успевал сработать.
  // На Render сразу забираем аренду силой: через 20 с код всё равно сделал
  // бы это, просто позже для деплои-сканера.
  const onRender = process.env.RENDER === 'true';
  if (process.env.DISABLE_INSTANCE_GUARD !== '1') {
    for (let i = 0; i < (onRender ? 0 : 20); i++) {
      lease = instance.claim(store);
      if (lease.ok) break;
      console.warn(`[instance] другой процесс жив ещё ~${lease.retryInSec} с, ждём (${i + 1}/20)`);
      await new Promise(r => setTimeout(r, 1000));
    }
    // Render запускает новый инстанс, пока старый ещё не получил SIGTERM.
    // После ~30 секунд ожидания забираем аренду — иначе деплой всегда падает.
    if (!lease || !lease.ok) {
      console.warn('[instance] забираю аренду принудительно: новый деплой');
      lease = instance.claim(store, { force: true });
    }
    if (!lease.ok) {
      console.error('[instance] не удалось получить аренду');
      process.exit(1);
    }
    console.log(`[instance] аренда получена: ${lease.id}`);
  }

  const loginLimiter = new LoginLimiter({ backend: createStoreBackend(store, 'authLimits') });
  const { mountQueue, ensurePlayerAlias, ensurePlayerKey, playerAliasOf, resolvePlayerKey, setBotEnabled, settingsFor: queueSettings, saveUsettings: queueSaveSettings, allUsettings, pinProfileSettings: queuePinProfile, setPlayerDisabled } = require('./lib/queue');
  const twitchRewards = require('./lib/twitch-rewards');
  // Сохранённые выкупы Twitch поднимаем ДО mountQueue: стартовая чистка
  // очереди вызывает хуки возврата, и они должны найти запись выкупа.
  twitchRewards.init();

  let db = store.get('users', { users: [], sessions: [] });
  function saveDb() { store.set('users', db); }
  // Старые аккаунты создавались без типа: у кого подключён канал — стример,
  // остальные зрители. Новым пользователям тип выбирается при регистрации.
  {
    const all = allUsettings();
    let migrated = false;
    for (const u of db.users || []) {
      if (u.role === 'bot') continue;
      const t = all[u.id] && all[u.id].twitch;
      // Тип, выбранный при регистрации или переключённый владельцем, не трогаем:
      // иначе «примерка зрителя» слетала бы при каждом перезапуске.
      const type = u.accountType || ((u.role === 'owner' || (t && t.broadcasterId)) ? 'streamer' : 'viewer');
      if (u.accountType !== type) { u.accountType = type; migrated = true; }
      // Старые Twitch-аккаунты создавались без поля логина: он нужен, чтобы
      // найти заказы зрителя на чужих каналах.
      if (u.twitchId && !u.twitchLogin) { u.twitchLogin = String(u.username || '').toLowerCase(); migrated = true; }
    }
    if (migrated) saveDb();
  }
  // Старые сессии из документа users переносим в sess:<hash> до старта.
  await migrateLegacySessions();

  // 2FA владельца: TOTP (RFC 6238) без внешнего сервиса и платных ключей.
  let mfaCfg = store.get('mfa', {}) || {};
  const saveMfa = () => store.set('mfa', mfaCfg);
  const mfaFor = id => (mfaCfg[id] && mfaCfg[id].enabled ? mfaCfg[id] : null);
  function mfaPending() {
    const all = store.get('mfaPending', {}) || {};
    for (const [k, v] of Object.entries(all)) if (!v || v.exp < Date.now()) delete all[k];
    return all;
  }
  function checkMfa(cfg, code, recovery) {
    if (mfa.verify(cfg.secret, code)) return { ok: true, recoveryIndex: -1 };
    const idx = mfa.verifyRecovery(cfg.recoveryHashes || [], recovery || code);
    return { ok: idx >= 0, recoveryIndex: idx };
  }
  function consumeRecovery(cfg, idx) {
    if (idx < 0) return;
    cfg.recoveryHashes.splice(idx, 1);
    saveMfa();
  }

  // Сервисный аккаунт модератора: создаётся при каждом старте, если его нет.
  // Пароль и служебный ключ НЕ лежат в коде: генерируются один раз и хранятся
  // в KV рядом с флагом enabled (в коде была захардкожена пара — репозиторий
  // публичный, и любой мог войти владельцем сайта).
  const BOT_NAME = '4555_bot';
  let botCfg = store.get('bot', { enabled: true });
  if (typeof botCfg.enabled !== 'boolean') botCfg = { enabled: true };
  if (!botCfg.password) botCfg.password = crypto.randomBytes(18).toString('base64url');
  if (!botCfg.key) botCfg.key = crypto.randomBytes(24).toString('base64url');
  function saveBotCfg() { store.set('bot', botCfg); }
  // Отозванные ключи агента: sha256 известных скомпрометированных значений.
  // Ключ бота из tools/recheck.cjs попал в публичный репозиторий, поэтому он
  // больше не принимается — при старте выдаётся новый и живёт в KV.
  // Дополнительные отпечатки можно передать в BOT_KEY_REVOKED (через запятую).
  const REVOKED_BOT_KEYS = new Set([
    '6d58e0e2caf9a40335716c9a1a5ecc9ea891caa3c882f8601a8c8fa1778bde6b',
    // 'test-bot-key' из открытых тестов попал в боевой KV — он тоже публичен.
    'dd5ed36caff0616fe2f2a06c0bb19152d07c5be12b5ae7aad0d9de51245cc2bb',
    ...String(process.env.BOT_KEY_REVOKED || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  ]);
  const keyPrint = s => crypto.createHash('sha256').update(String(s || '')).digest('hex');
  const revokedKey = s => !!s && REVOKED_BOT_KEYS.has(keyPrint(s));
  // Ключ из env уважаем, пока он не отозван; иначе берём KV, а если и там
  // отозванный — генерируем новый. Так утечка закрывается без правки env.
  let BOT_KEY = String(process.env.BOT_KEY || '').trim();
  const envKeyRevoked = revokedKey(BOT_KEY);
  if (envKeyRevoked) {
    console.warn('[bot] BOT_KEY из окружения отозван (был в публичном репозитории)');
    BOT_KEY = '';
  }
  if (revokedKey(botCfg.key)) botCfg.key = '';
  if (!BOT_KEY && botCfg.key) {
    BOT_KEY = String(botCfg.key).trim();
    if (envKeyRevoked) console.warn('[bot] использую ключ агента из KV: ' + BOT_KEY);
  }
  if (!BOT_KEY) {
    BOT_KEY = crypto.randomBytes(24).toString('base64url');
    console.warn('[bot] новый ключ агента: ' + BOT_KEY + ' — пропишите его в .env локального агента');
  }
  const BOT_PASSWORD = String(process.env.BOT_PASSWORD || botCfg.password);
  if (BOT_PASSWORD !== botCfg.password || BOT_KEY !== botCfg.key) {
    botCfg.password = BOT_PASSWORD;
    botCfg.key = BOT_KEY;
  }
  const BOT_SALT = crypto.randomBytes(16).toString('hex');
  const BOT_HASH = 'scrypt$' + BOT_SALT + '$' + crypto.scryptSync(BOT_PASSWORD, BOT_SALT, 64).toString('hex');
  const botUser = db.users.find(u => u.lower === BOT_NAME);
  if (!botUser) {
    db.users.push({
      id: crypto.randomBytes(16).toString('hex'),
      username: BOT_NAME, lower: BOT_NAME, role: 'bot', provider: 'service',
      passHash: BOT_HASH, createdAt: Date.now()
    });
  } else if (String(botUser.lower || '') === BOT_NAME
      && (!OWNER || String(botUser.lower) !== String(OWNER).toLowerCase())) {
    // Роль и провайдер синхронизируем только у записи с точным именем бота.
    // Если кто-то назвал владельца 4555_bot — его не трогаем.
    botUser.passHash = BOT_HASH;
    botUser.role = 'bot';
    botUser.provider = 'service';
  }
  saveDb();
  saveBotCfg();

// ---------- утилиты ----------
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const newId = () => crypto.randomBytes(16).toString('hex');
// Владелец и бот — разные роли. needOwner должен отказывать боту:
// бот нужен только для /api/deep/* и служебных туннелей.
const isOwner = u => !!u && u.role === 'owner';
const isBot = u => !!u && u.role === 'bot';
const pub = u => ({ id: u.id, username: u.username, role: u.role, provider: u.provider, accountType: u.accountType || (u.role === 'owner' ? 'streamer' : 'viewer'), avatar: u.provider === 'twitch' ? (u.avatar || '') : '' });
// Локальная регистрация НИКОГДА не даёт owner даже если логин совпадает с
// OWNER_USERNAME. Owner — только подтверждённый Twitch-логин или явный админ.
const roleFor = (name, id) => (OWNER_ID ? String(id) === OWNER_ID : String(name).toLowerCase() === OWNER) ? 'owner' : 'user';
// Роль owner пересчитываем при каждом запросе, а не только при первой регистрации:
// в базе могла остаться роль 'user' (старый аккаунт или устаревший OWNER_TWITCH_ID).
// Owner выдаём только подтверждённому через Twitch OAuth аккаунту — либо с
// совпадающим twitchId, либо с логином OWNER_USERNAME. Локальная регистрация
// паролем владельцем стать не может.
function applyOwnerRole(u) {
  if (!u || u.role === 'bot' || !OWNER) return u;
  try {
    const lower = String(u.lower || u.username || '').toLowerCase();
    let twId = String(u.twitchId || '');
    let twLogin = u.provider === 'twitch' ? String(u.twitchLogin || lower).toLowerCase() : String(u.twitchLogin || '').toLowerCase();
    if (lower === OWNER && (!twId || !twLogin)) {
      // Канал мог быть привязан к парольному аккаунту через «Подключить Twitch»:
      // OAuth-подключение канала тоже подтверждает Twitch-логин владельца.
      const t = (require('./lib/queue').settingsFor(u.id).twitch) || {};
      twId = twId || String(t.broadcasterId || '');
      twLogin = twLogin || String(t.login || '').toLowerCase();
    }
    const ok = (OWNER_ID && twId && twId === OWNER_ID) || (twLogin && twLogin === OWNER);
    if (ok && u.role !== 'owner') u.role = 'owner';
  } catch { /* очередь ещё не поднята при старте — проверим при следующем запросе */ }
  return u;
}
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
function safeEqualStr(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
// OBS-источник получает ключ плеера в URL — origin нельзя брать от клиента.
const ALLOWED_ORIGINS = new Set([
  PUBLIC_URL,
  `http://localhost:${PORT}`,
  `http://127.0.0.1:${PORT}`
].map(v => { try { return new URL(v).origin; } catch { return v; } }));
function safeOrigin(raw) {
  const s = String(raw || '').trim().replace(/\/$/, '');
  try {
    const u = new URL(s);
    if (['http:', 'https:'].includes(u.protocol) && ALLOWED_ORIGINS.has(u.origin)) return s;
  } catch {}
  return PUBLIC_URL;
}

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const key = await scrypt(pw, salt, 64);
  return `scrypt$${salt}$${key.toString('hex')}`;
}
async function checkPassword(pw, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt' || !/^[a-f0-9]{32}$/i.test(parts[1]) || !/^[a-f0-9]{128}$/i.test(parts[2]))
    return false;
  const [, salt, hex] = parts;
  const key = await scrypt(pw, salt, 64);
  const ref = Buffer.from(hex, 'hex');
  return ref.length === key.length && crypto.timingSafeEqual(ref, key);
}

function readCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach(part => {
    const i = part.indexOf('=');
    if (i <= 0) return;
    const k = part.slice(0, i).trim();
    const raw = part.slice(i + 1).trim();
    try { out[k] = decodeURIComponent(raw); } catch { out[k] = raw; }
  });
  return out;
}
// Сессии живут отдельными ключами sess:<hash> с TTL, а не массивом в
// документе users. currentUser() остаётся синхронным: middleware заранее
// подтягивает сессию в кэш, а WS-hello делает это перед проверкой.
// sessionCache и SESSION_TTL_SEC объявлены в начале файла — см. комментарий там.
async function hydrateSession(req) {
  const token = readCookies(req).sid;
  if (!token) return;
  const hash = sha(token);
  const hit = sessionCache.get(hash);
  if (hit && hit.exp > Date.now()) return;
  sessionCache.delete(hash);
  try {
    const rec = await store.kvGet('sess:' + hash);
    if (rec && rec.userId && rec.exp > Date.now()) { sessionCache.set(hash, rec); return; }
    if (rec) await store.kvDelete('sess:' + hash).catch(() => {});
  } catch (e) {
    // KV недоступен — не роняем запрос, ниже попробуем старый документ.
    console.error('[session] hydrate:', e.message);
  }
  // Пока миграция не прошла (например, Worker ещё без /kv/), старые cookie
  // должны продолжать работать из массива users.
  const legacy = Array.isArray(db.sessions) && db.sessions.find(x => x.hash === hash);
  if (legacy && legacy.exp > Date.now()) sessionCache.set(hash, { userId: legacy.userId, exp: legacy.exp });
}
function currentUser(req) {
  // Сервисный ключ бота даёт доступ ко всем правам владельца без сессии.
  // Пустой BOT_KEY не должен совпадать с пустым заголовком — иначе любой
  // запрос без ключа становится «ботом».
  if (BOT_KEY && safeEqualStr(req.get('x-bot-key') || '', BOT_KEY))
    return botCfg.enabled ? (db.users.find(u => u.lower === BOT_NAME) || null) : null;
  const token = readCookies(req).sid;
  if (!token) return null;
  const s = sessionCache.get(sha(token));
  if (!s || s.exp < Date.now()) return null;
  return applyOwnerRole(db.users.find(u => u.id === s.userId) || null);
}
// За Cloudflare + Render req.ip часто оказывается IP самого прокси — тогда
// лимит на IP бьёт по всем зрителям сразу. Cloudflare передаёт настоящий адрес
// в cf-connecting-ip и помечает запрос заголовком cf-ray.
// Заголовок можно подделать при прямом заходе на адрес Render. Поэтому:
// Worker, который проксирует запросы, добавляет x-origin-auth: <секрет> и
// x-client-ip: <cf-connecting-ip>. Верим x-client-ip только при совпадении
// секрета, иначе берём реальный TCP-адрес сокета.
const ORIGIN_SECRET = String(process.env.ORIGIN_SECRET || '').trim();
function clientIp(req) {
  const direct = req.socket && req.socket.remoteAddress;
  if (ORIGIN_SECRET) {
    const given = String(req.get('x-origin-auth') || '');
    if (given && safeEqualStr(given, ORIGIN_SECRET)) {
      const fromWorker = String(req.get('x-client-ip') || '').split(',')[0].trim();
      if (fromWorker) return fromWorker.slice(0, 80);
    }
    // Секрет настроен — без подписи НЕ верим никаким IP-заголовкам.
    // Иначе прямой заход на Render с фейковыми cf-* обходит лимитер входа.
    return String(direct || req.ip || '').trim().slice(0, 80);
  }
  // Совместимость со старым Worker, который ещё не шлёт подпись.
  const cf = req.headers['cf-ray'] && req.headers['cf-connecting-ip'];
  return String(cf || direct || req.ip || '').trim().slice(0, 80);
}
// Сколько живых сессий держим на одного пользователя. Индекс sessidx:<id>
// отдельный ключ: сам документ users больше не растёт с каждым входом.
// (константа объявлена выше — см. комментарий у MAX_SESSIONS_PER_USER)
async function rememberSession(userId, hash, exp) {
  const key = 'sessidx:' + userId;
  let list = [];
  try { list = (await store.kvGet(key)) || []; } catch {}
  if (!Array.isArray(list)) list = [];
  list = list.filter(x => x && x.h && x.h !== hash && x.exp > Date.now());
  list.push({ h: hash, exp });
  while (list.length > MAX_SESSIONS_PER_USER) {
    const old = list.shift();
    if (old && old.h) store.kvDelete('sess:' + old.h).catch(() => {});
  }
  try { await store.kvSet(key, list, SESSION_TTL_SEC); } catch (e) { console.error('[session] index:', e.message); }
}
async function forgetSession(token) {
  if (!token) return;
  const hash = sha(token);
  const rec = sessionCache.get(hash);
  sessionCache.delete(hash);
  try { await store.kvDelete('sess:' + hash); } catch (e) { console.error('[session] delete:', e.message); }
  if (!rec) return;
  const key = 'sessidx:' + rec.userId;
  try {
    const list = (await store.kvGet(key)) || [];
    if (Array.isArray(list))
      await store.kvSet(key, list.filter(x => x && x.h !== hash), SESSION_TTL_SEC);
  } catch {}
}
async function startSession(res, userId, ip = '') {
  const token = crypto.randomBytes(32).toString('hex');
  const hash = sha(token);
  const exp = Date.now() + SESSION_DAYS * 864e5;
  // Кэш сразу — запрос не должен зависеть от доступности KV.
  sessionCache.set(hash, { userId, exp });
  try {
    await store.kvSet('sess:' + hash, {
      userId, exp, at: Date.now(), ip: String(ip || '').slice(0, 80)
    }, SESSION_TTL_SEC);
  }
  catch (e) { console.error('[session] create:', e.message); }
  await rememberSession(userId, hash, exp);
  const secure = PUBLIC_URL.startsWith('https') ? '; Secure' : '';
  res.setHeader('Set-Cookie',
    `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`);
}
// Разовый перенос сессий из старого документа users в отдельные ключи.
// Старые cookie продолжают работать: hash и exp сохраняются как есть.
async function migrateLegacySessions() {
  const old = Array.isArray(db.sessions) ? db.sessions : [];
  if (!old.length) return;
  let moved = 0;
  for (const s of old) {
    if (!s || !s.hash || !s.userId || !s.exp || s.exp <= Date.now()) continue;
    const ttl = Math.max(60, Math.ceil((s.exp - Date.now()) / 1000));
    try {
      await store.kvSet('sess:' + s.hash, { userId: s.userId, exp: s.exp }, ttl);
      await rememberSession(s.userId, s.hash, s.exp);
      moved++;
    } catch (e) { console.error('[session] migrate:', e.message); }
  }
  const valid = old.filter(s => s && s.hash && s.userId && s.exp > Date.now()).length;
  if (moved < valid) {
    // Не все сессии легли в KV — оставляем старый массив как резерв,
    // иначе пользователи потеряют вход из-за недоступного /kv/.
    console.error(`[session] перенесено ${moved}/${valid}; старые сессии оставлены как резерв`);
    return;
  }
  db.sessions = [];
  saveDb();
  if (moved) console.log(`[session] перенесено сессий: ${moved}`);
}

// Лимиты входа сохраняются в отдельном файле data/login-attempts.json.
// Счётчик переживает перезапуски и ограничивает и логин, и IP целиком.


// ---------- приложение ----------
const app = express();
const server = http.createServer(app);
app.set('trust proxy', 1);
// Обычные API остаются на 4 КБ. Только загрузка рамки получает 3 МБ:
// картинка до 2 МБ в base64 занимает чуть больше, чем в бинарном виде.
const jsonSmall = express.json({ limit: '4kb' });
const jsonUpload = express.json({ limit: '12mb' });
// Пачка: картинка до 2 МБ + звук до 8 МБ в base64 — ≈14 МБ тела.
const jsonPack = express.json({ limit: '16mb' });
const jsonBlob = express.json({ limit: '60mb' });
app.use((req, res, next) =>
  (req.path === '/api/media/blob' ? jsonBlob
    : req.path.startsWith('/api/reward-packs') ? jsonPack
      : (req.path === '/api/frame/upload' || req.path === '/api/viewer/order/file'
        || req.path === '/api/public/order/file' || req.path === '/api/admin/show-art' ? jsonUpload : jsonSmall))
  (req, res, next));
// В Express 5 при POST без тела (или с не-JSON content-type) req.body === undefined,
// и обработчики вида req.body.enabled падают с 500 — подставляем пустой объект.
app.use((req, res, next) => { if (req.body === undefined) req.body = {}; next(); });
// Сессия из sess:<hash> подтягивается до currentUser(). Кэш делает это
// однократно на процесс; после рестарта первый запрос сходил в KV.
app.use((req, res, next) => { hydrateSession(req).then(() => next()).catch(next); });
const CSP = [
  "default-src 'self'",
  "script-src 'self' https://www.youtube.com",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data: https:",
  "media-src 'self' blob:",
  "connect-src 'self' ws: wss:",
  "frame-src https://www.youtube.com https://www.youtube-nocookie.com",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'"
].join('; ');
// Панель расширения Twitch грузится в iframe на twitch.tv и подключает их
// хелпер — общий CSP её убивает (frame-ancestors 'self' + script-src 'self').
// Поэтому для /ext/ отдельная политика: разрешаем родителя Twitch и их скрипт.
const EXT_ORIGIN = (() => {
  try { return new URL(PUBLIC_URL).origin; } catch { return ''; }
})();
const EXT_CSP = [
  "default-src 'self'",
  "script-src 'self' https://extension-files.twitch.tv",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data: https:",
  "connect-src 'self'" + (EXT_ORIGIN ? ' ' + EXT_ORIGIN : ''),
  "frame-ancestors https://*.twitch.tv https://twitch.tv",
  "base-uri 'self'",
  "form-action 'none'",
  "object-src 'none'"
].join('; ');
app.use((req, res, next) => {
  // MDN: HTML и API не должны переиспользоваться без запроса к серверу,
  // а версионированные ассеты (?v=...) безопасны для долгого кэша.
  const versionedAsset = /\?v=/.test(req.originalUrl) && /\.(js|css|png|svg|woff2?|ico)$/i.test(req.path);
  res.set('Cache-Control', versionedAsset
    ? 'public, max-age=31536000, immutable'
    : 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Security-Policy', req.path.startsWith('/ext/') ? EXT_CSP : CSP);
  res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  // /app.html раздаётся статикой раньше, чем сработает /app — закрываем сразу.
  if (req.path === '/app.html' && !currentUser(req)) return res.redirect('/');
  // Прямые запросы к *.html тоже должны получать подставленную версию,
  // иначе в разметке останется __ASSET_VERSION__.
  if (/\.html$/i.test(req.path)) {
    const name = path.basename(req.path);
    if (/^[a-z0-9_-]+\.html$/i.test(name) && fs.existsSync(path.join(__dirname, 'public', name)))
      return res.type('html').send(assets.html(name));
  }
  next();
});
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

// Превью YouTube: браузер без ВПН часто не достукивается до i.ytimg.com,
// поэтому картинку тянет сервер и кэширует в памяти на час. Если YouTube
// недоступен и с сервера, отдаём заглушку — консоль остаётся чистой.
const thumbCache = new Map();
function thumbPlaceholder() {
  return '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180">' +
    '<rect width="320" height="180" fill="#1b1b22"/>' +
    '<circle cx="160" cy="90" r="28" fill="#8774e1"/>' +
    '<path d="M151 77l24 13-24 13z" fill="#fff"/></svg>';
}
app.get('/api/thumb/:file', async (req, res) => {
  const m = /^([A-Za-z0-9_-]{11})\.jpg$/.exec(req.params.file || '');
  if (!m) return res.status(404).end();
  const id = m[1];
  const hit = thumbCache.get(id);
  if (hit && Date.now() - hit.at < 3600e3) {
    res.set('Content-Type', hit.type);
    res.set('Cache-Control', 'public, max-age=3600');
    return res.send(hit.buf);
  }
  try {
    const r = await fetch(`https://i.ytimg.com/vi/${id}/mqdefault.jpg`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(8000)
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    if (!buf.length) throw new Error('empty');
    const type = r.headers.get('content-type') || 'image/jpeg';
    thumbCache.set(id, { at: Date.now(), buf, type });
    if (thumbCache.size > 300) thumbCache.delete(thumbCache.keys().next().value);
    res.set('Content-Type', type);
    res.set('Cache-Control', 'public, max-age=3600');
    res.send(buf);
  } catch {
    res.set('Content-Type', 'image/svg+xml');
    res.set('Cache-Control', 'public, max-age=300');
    res.send(thumbPlaceholder());
  }
});

// Загруженные рамки лежат в KV, но отдаются с нашего домена: workers.dev в РФ
// режется, а регистрироваться в Supabase для этой функции не нужно.
app.get('/frames/custom/:file', async (req, res) => {
  const m = /^([a-f0-9]{64})\.(png|jpe?g|webp|gif|svg|avif)$/i.exec(req.params.file || '');
  if (!m) return res.status(404).end();
  try {
    const buf = await frameStorage.fetchFrame(m[1], m[2]);
    if (!buf) return res.status(404).end();
    res.set('Content-Type', frameStorage.mimeForExt(m[2]));
    // Пользовательские SVG — активный XML-документ. Изолируем его от origin
    // кабинета, чтобы загруженная картинка не могла выполнять same-origin JS.
    if (/^svg$/i.test(m[2])) {
      res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
      res.set('Content-Disposition', 'inline; filename="frame.svg"');
    }
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(buf);
  } catch {
    res.status(502).end();
  }
});

// Ассеты рандом-наград лежат в том же KV/Storage, но в другом namespace.
// Отдаём со своего домена: workers.dev в РФ часто недоступен.
app.get('/packs/custom/:file', async (req, res) => {
  const m = /^([a-f0-9]{64})\.(png|jpe?g|webp|gif|avif|mp4|webm|mp3|m4a|ogg|wav)$/i.exec(req.params.file || '');
  if (!m) return res.status(404).end();
  try {
    const buf = await frameStorage.fetchAsset(m[1], m[2]);
    if (!buf) return res.status(404).end();
    res.set('Content-Type', frameStorage.mimeForExt(m[2]));
    res.set('X-Content-Type-Options', 'nosniff');
    // Файлы неизменяемы (адрес includes sha256), кэш можно держать год.
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(buf);
  } catch {
    res.status(502).end();
  }
});

// страницы. Версия подставляется из хеша содержимого JS/CSS — старый HTML
// физически не может сослаться на новую версию ассетов.
const sendHtml = (res, name) => res.type('html').send(assets.html(name));
app.get('/', (req, res) => {
  if (currentUser(req)) return res.redirect('/app');
  sendHtml(res, 'welcome.html');
});
app.get('/app', (req, res) => {
  if (!currentUser(req)) return res.redirect('/');
  const v = assets.version();
  if (String(req.query.v || '') !== v) return res.redirect('/app?v=' + v);
  sendHtml(res, 'app.html');
});
app.get('/order', (req, res) => sendHtml(res, 'order.html'));
app.get('/updates', (req, res) => sendHtml(res, 'updates.html'));
// Тестовый оверлей ИИ-аватара для Warudo/OBS (Busy Source / Browser Source).
app.get('/avatar', (req, res) => sendHtml(res, 'avatar.html'));
// Юридические страницы для проверки расширения Twitch (EULA и политика).
app.get('/legal/eula', (req, res) => res.sendFile(path.join(__dirname, 'public', 'legal', 'eula.html')));
app.get('/legal/privacy', (req, res) => res.sendFile(path.join(__dirname, 'public', 'legal', 'privacy.html')));

// плеер для OBS и браузера: ключ передаётся в URL OBS (?key=...),
// либо подтверждается по сессии владельца в браузере (см. playerAuth).
for (const route of ['/widget', '/widget-framed']) {
  app.get(route, (req, res) => sendHtml(res, 'player.html'));
}
// /player — вечная ссылка. Если OBS-источник всё ещё настроен на старый
// персональный ключ (?key=<playerKey>), страница тихо перебрасывается на
// вечный алиас канала: переконфигурировать OBS не нужно, ссылка «обновляется
// сама» при первой же перезагрузке плеера. С алиасом в URL редиректа нет.
app.get('/player', (req, res) => {
  const raw = String(req.query.key || '');
  if (raw) {
    const ukey = resolvePlayerKey(raw);
    if (ukey) {
      const alias = playerAliasOf(ukey);
      if (alias && alias !== raw) {
        try {
          const target = new URL(req.originalUrl, 'http://local');
          target.searchParams.set('key', alias);
          return res.redirect(302, target.pathname + target.search);
        } catch { /* кривой URL — отдаём страницу как есть */ }
      }
    }
  }
  sendHtml(res, 'player.html');
});

// регистрация
app.post('/api/auth/register', wrap(async (req, res) => {
  const ip = clientIp(req);
  if (loginLimiter.isBlocked(ip, '__register__'))
    return res.status(429).json({ error: 'Слишком много регистраций. Подожди 15 минут' });
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (!NAME_RE.test(username))
    return res.status(400).json({ error: 'Логин: 3–24 символа, буквы, цифры, _ и -' });
  if (password.length < 6 || password.length > 128)
    return res.status(400).json({ error: 'Пароль: от 6 до 128 символов' });
  if (db.users.some(u => u.lower === username.toLowerCase())) {
    loginLimiter.recordFailure(ip, '__register__');
    return res.status(409).json({ error: 'Такой логин уже занят' });
  }
  const accountType = req.body.accountType === 'streamer' ? 'streamer' : 'viewer';
  // Служебные имена зарезервированы: 4555_bot — сервисный аккаунт агента,
  // имя владельца — чтобы новый человек не выглядел как хозяин сайта.
  if (username.toLowerCase() === BOT_NAME || username.toLowerCase() === OWNER)
    return res.status(409).json({ error: 'Это имя зарезервировано' });

  const user = {
    id: newId(), username, lower: username.toLowerCase(),
      role: 'user', provider: 'local', accountType,
    passHash: await hashPassword(password), createdAt: Date.now()
  };
  db.users.push(user);
  loginLimiter.clearAccountFailures(ip, '__register__');
  saveDb();
  await startSession(res, user.id, clientIp(req));
  res.json({ user: pub(user) });
}));

// вход логином
app.post('/api/auth/login', wrap(async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (username.toLowerCase() === BOT_NAME && !botCfg.enabled)
    return res.status(403).json({ error: 'Бот-модератор выключен' });
  const ip = clientIp(req);
  if (loginLimiter.isBlocked(ip, username))
    return res.status(429).json({ error: 'Слишком много попыток. Подожди 15 минут' });

  const user = db.users.find(u => u.lower === username.toLowerCase());
  // Сервисный аккаунт входит только по x-bot-key, паролем — никогда.
  // Иначе утёкший BOT_PASSWORD превращается в обычный вход под ботом.
  if (user && (user.role === 'bot' || user.provider === 'service'))
    return res.status(403).json({ error: 'Сервисный аккаунт: вход по паролю запрещён' });
  if (!user || !user.passHash || !(await checkPassword(password, user.passHash))) {
    loginLimiter.recordFailure(ip, username);
    return res.status(401).json({ error: 'Неверный логин или пароль' });
  }
  // Счётчик чистим только после полного успеха, иначе 6 цифр перебирают без лимита.
  const cfg = mfaFor(user.id);
  if (cfg) {
    const code = String(req.body.code || '').trim();
    const recovery = String(req.body.recovery || code).trim().toUpperCase();
    const check = checkMfa(cfg, code, recovery);
    if (!check.ok) {
      loginLimiter.recordFailure(ip, username);
      return res.status(403).json({ error: 'Нужен код из приложения аутентификации', mfa: true });
    }
    consumeRecovery(cfg, check.recoveryIndex);
  }
  loginLimiter.clearAccountFailures(ip, username);
  await startSession(res, user.id, clientIp(req));
  res.json({ user: pub(user) });
}));

// выход
app.post('/api/auth/logout', wrap(async (req, res) => {
  await forgetSession(readCookies(req).sid);
  const secure = PUBLIC_URL.startsWith('https') ? '; Secure' : '';
  res.setHeader('Set-Cookie', `sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);
  res.json({ ok: true });
}));

// Режим аккаунта. Владелец может временно стать зрителем, чтобы увидеть
// панель глазами зрителя, и вернуться обратно. Роль owner не меняется:
// админка и права остаются на месте.
app.post('/api/account/type', (req, res) => {
  const u = currentUser(req);
  if (!u || u.role === 'bot') return res.status(401).json({ error: 'Нужно войти' });
  if (!isOwner(u)) return res.status(403).json({ error: 'Переключать режим может только владелец' });
  const raw = String(req.body.accountType || '');
  const type = raw === 'streamer' ? 'streamer' : raw === 'viewer' ? 'viewer' : '';
  if (!type) return res.status(400).json({ error: 'Неизвестный режим аккаунта' });
  u.accountType = type;
  saveDb();
  res.json({ user: pub(u) });
});

// --- 2FA владельца ---
app.get('/api/mfa/status', (req, res) => {
  const u = currentUser(req);
  // Бот не должен трогать 2FA: ни свою, ни владельца.
  if (!u || u.role === 'bot') return res.status(401).json({ error: 'Нужно войти' });
  const cfg = mfaFor(u.id);
  res.json({
    enabled: !!cfg,
    recoveryLeft: cfg ? (cfg.recoveryHashes || []).length : 0,
    isOwner: isOwner(u)
  });
});

app.post('/api/mfa/setup', (req, res) => {
  const u = currentUser(req);
  // Бот не должен менять 2FA владельца.
  if (!u || !isOwner(u)) return res.status(403).json({ error: 'Только владелец' });
  if (mfaFor(u.id)) return res.status(409).json({ error: 'Сначала отключи 2FA кодом' });
  const secret = mfa.generateSecret();
  const prev = mfaCfg[u.id] || {};
  mfaCfg[u.id] = { ...prev, secret, enabled: false, pendingAt: Date.now() };
  saveMfa();
  res.json({ secret, url: mfa.otpauthUrl(secret, u.username), enabled: false });
});

app.post('/api/mfa/enable', (req, res) => {
  const u = currentUser(req);
  const cfg = u && mfaCfg[u.id];
  if (!u || !isOwner(u) || !cfg || !cfg.secret || cfg.enabled)
    return res.status(400).json({ error: 'Сначала создай секрет' });
  if (!mfa.verify(cfg.secret, String(req.body.code || '').trim()))
    return res.status(400).json({ error: 'Неверный код из приложения' });
  const rec = mfa.generateRecoveryCodes();
  mfaCfg[u.id] = { ...cfg, enabled: true, enabledAt: Date.now(), recoveryHashes: rec.hashes };
  delete mfaCfg[u.id].pendingAt;
  saveMfa();
  res.json({ ok: true, recovery: rec.plain });
});

app.post('/api/mfa/disable', (req, res) => {
  const u = currentUser(req);
  if (!u || !isOwner(u)) return res.status(403).json({ error: 'Только владелец' });
  const cfg = mfaFor(u.id);
  if (!cfg) return res.status(400).json({ error: '2FA и так выключена' });
  const code = String(req.body.code || '').trim();
  const recovery = String(req.body.recovery || code).trim().toUpperCase();
  const check = checkMfa(cfg, code, recovery);
  if (!check.ok) return res.status(400).json({ error: 'Неверный код или резервный ключ' });
  delete mfaCfg[u.id];
  saveMfa();
  res.json({ ok: true });
});

// Завершение входа через Twitch, когда владелец дополнительно включил TOTP.
app.post('/api/mfa/verify', wrap(async (req, res) => {
  const caller = currentUser(req);
  if (caller && caller.role === 'bot') return res.status(403).json({ error: 'forbidden' });
  const token = String(req.body.token || '').replace(/[^a-f0-9]/gi, '').slice(0, 32);
  const pending = mfaPending();
  const rec = pending[token];
  if (!rec || rec.exp < Date.now()) return res.status(400).json({ error: 'Запрос на вход устарел' });
  const cfg = mfaFor(rec.userId);
  if (!cfg) return res.status(400).json({ error: '2FA больше не активна' });
  const code = String(req.body.code || '').trim();
  const recovery = String(req.body.recovery || code).trim().toUpperCase();
  const check = checkMfa(cfg, code, recovery);
  if (!check.ok) {
    rec.fails = (rec.fails || 0) + 1;
    if (rec.fails >= 5) delete pending[token];
    store.set('mfaPending', pending);
    return res.status(400).json({ error: 'Неверный код или резервный ключ' });
  }
  consumeRecovery(cfg, check.recoveryIndex);
  delete pending[token];
  store.set('mfaPending', pending);
  await startSession(res, rec.userId, clientIp(req));
  res.json({ ok: true });
}));

// Полный журнал работы ботов — ТОЛЬКО владельцу. Собирает живые строки
// сайта и deep-агента, чтобы создатель видел всё: что взяли, проверили,
// отменили, скипнули, что ответил ИИ и где была ошибка.
app.get('/api/owner/bot-log', wrap(async (req, res) => {
  const u = currentUser(req);
  if (!u || u.role !== 'owner') return res.status(403).json({ error: 'Только для владельца' });
  const { execFile } = require('node:child_process');
  const limit = Math.max(20, Math.min(400, Number(req.query.n) || 160));
  const run = unit => new Promise(resolve => {
    execFile('journalctl', ['-u', unit, '-n', String(limit), '--no-pager', '-o', 'short-iso'],
      { timeout: 4000, maxBuffer: 512 * 1024 }, (err, out) => resolve({ unit, text: err ? '' : String(out || '') }));
  });
  const [site, deep] = await Promise.all([run('4555'), run('4555-deep')]);
  const parse = (text, src) => text.split('\n').filter(Boolean).map(line => {
    const m = line.match(/^(\S+)\s+\S+\s+(.+)$/);
    return { at: m ? m[1] : '', src, text: m ? m[2] : line };
  });
  const lines = [...parse(site.text, 'сайт'), ...parse(deep.text, 'проверщик')]
    .filter(x => !/systemd\[1\]:|Stopping |Started |Deactivated |Consumed /.test(x.text))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  res.json({ ok: true, lines: lines.slice(-limit), at: Date.now() });
}));

// Проверка живости без ключа и без сессии. Раньше healthCheckPath указывал
// на /api/player/state — после ужесточения проверки ключа это сломало бы
// healthcheck Render.
app.get('/api/health', (req, res) => {
  const st = store.diagnostics();
  res.json({
    ok: true, now: Date.now(), v: '20261224-97',
    // Видно, что состояние реально сохраняется и не упёрлось в лимит KV.
    save: {
      lastAt: st.lastSavedAt, fails: st.fails, writesToday: st.writesToday,
      dirty: !!st.dirty, quotaUntil: st.quotaUntil
    }
  });
});

// Роль нужна колокольчику новостей, чтобы не показывать админ-заметки зрителям.
app.get('/api/me/role', (req, res) => {
  const u = currentUser(req);
  res.json({ role: u && isOwner(u) ? 'owner' : '' });
});

// Аватар профиля. У новых входов он сохраняется сразу из Helix; у старых
// аккаунтов подтягиваем лениво по токену подключённого канала и кешируем
// на неделю, чтобы не дёргать Twitch на каждую загрузку панели.
const USER_AVATAR_TTL = 7 * 24 * 60 * 60 * 1000;
async function ensureUserAvatar(u) {
  // Аватар Twitch показываем только тем, кто через Twitch и вошёл.
  if (!u || u.provider !== 'twitch' || !u.twitchId) return;
  if (u.avatar && u.avatarAt && Date.now() - u.avatarAt < USER_AVATAR_TTL) return;
  try {
    const r = await twitchRewards.api(u.id,
      '/users?id=' + encodeURIComponent(String(u.twitchId)));
    if (!r || !r.ok) return;
    const p = (await r.json()).data?.[0];
    if (p && p.profile_image_url) {
      u.avatar = String(p.profile_image_url);
      u.avatarAt = Date.now();
      saveDb();
    }
  } catch { /* без аватара страница всё равно работает */ }
}

// кто я
app.get('/api/auth/me', wrap(async (req, res) => {
  const u = currentUser(req);
  if (u) await ensureUserAvatar(u);
  res.json({ user: u ? pub(u) : null });
}));

// вход через Twitch: шаг 1. State хранится в KV — перезапуск сервера
// не должен обрывать начатый логин.
function prunePending(obj) {
  const now = Date.now();
  const clean = Object.create(null);
  for (const [k, v] of Object.entries(obj || {})) {
    // state генерируется как 32 hex-символа — всё остальное отбрасываем,
    // включая __proto__/constructor и прочие прототипные ловушки.
    if (!/^[a-f0-9]{32}$/i.test(k)) continue;
    const exp = typeof v === 'number' ? v : v && v.exp;
    if (exp && exp > now) clean[k] = v;
  }
  return clean;
}
function loadPending() { return prunePending(store.get('twitchPending', {})); }
function savePending(obj) { store.set('twitchPending', prunePending(obj)); }
app.get('/auth/twitch', (req, res) => {
  if (!TW_ID) return res.status(500).send('Не задан TWITCH_CLIENT_ID в .env');
  const state = crypto.randomBytes(16).toString('hex');
  const pending = loadPending();
  const link = req.query.link === '1';
  const u = link ? currentUser(req) : null;
  if (link && !u) return res.redirect('/');
  pending[state] = { exp: Date.now() + 10 * 60e3, used: false, link, userId: u ? u.id : null };
  savePending(pending);
  const secure = PUBLIC_URL.startsWith('https') ? '; Secure' : '';
  res.append('Set-Cookie', `tw_state=${state}; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=600${secure}`);
  res.set('Cache-Control', 'no-store');
  const url = new URL('https://id.twitch.tv/oauth2/authorize');
  url.search = new URLSearchParams({
    client_id: TW_ID,
    redirect_uri: PUBLIC_URL + CALLBACK_PATH,
    response_type: 'code',
    state,
    ...(link ? { scope: twitchRewards.LINK_SCOPES } : {})
  }).toString();
  console.log('[twitch] redirect_uri =', PUBLIC_URL + CALLBACK_PATH, link ? '(link channel)' : '');
  res.redirect(url.toString());
});

// вход через Twitch: шаг 2
async function twitchCallback(req, res) {
  const { code, state, error, error_description } = req.query;
  const rawState = String(state || '');
  if (!/^[a-f0-9]{32}$/i.test(rawState)) return res.redirect('/?error=state');
  // State должен быть привязан к браузеру, иначе возможен login-CSRF.
  if (readCookies(req).tw_state !== rawState) return res.redirect('/?error=state');
  const pending = loadPending();
  let rec = pending[rawState];
  if (typeof rec === 'number') { rec = { exp: rec, used: false }; pending[rawState] = rec; }
  const exp = rec && rec.exp;
  if (!rec) return res.redirect('/?error=state');
  if (rec.used) {
    savePending(pending);
    return res.redirect(currentUser(req) ? '/app' : '/?error=state');
  }
  rec.used = true;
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
    signal: AbortSignal.timeout(10000),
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
  const { access_token, refresh_token, expires_in, scope } = await tok.json();

  const pr = await fetch('https://api.twitch.tv/helix/users', {
    headers: { Authorization: 'Bearer ' + access_token, 'Client-Id': TW_ID },
    signal: AbortSignal.timeout(10000)
  });
  if (!pr.ok) {
    console.error('[twitch] profile', pr.status, await pr.text());
    return res.redirect('/?error=twitch');
  }
  const profile = (await pr.json()).data?.[0];
  if (!profile) return res.redirect('/?error=twitch');

  // Подключение своего канала для приёма выкупов (не вход в аккаунт).
  if (rec && rec.link && rec.userId) {
    if (!currentUser(req) || currentUser(req).id !== rec.userId)
      return res.redirect('/?error=state');
    const owner = db.users.find(x => x.id === rec.userId);
    if (!owner) return res.redirect('/?error=state');
    twitchRewards.saveChannelTokens(owner.id, {
      accessToken: access_token,
      refreshToken: refresh_token || '',
      expiresIn: expires_in || 0,
      scopes: scope || ''
    });
    // Сразу фиксируем канал из профиля — не ждём следующий запрос к Helix.
    const t = require('./lib/queue').settingsFor(owner.id).twitch || {};
    t.broadcasterId = String(profile.id);
    t.login = profile.login || '';
    // Аватар владельца берём из того же ответа Helix, но только если он
    // входит через Twitch (парольные аккаунты не подменяем).
    if (owner.provider === 'twitch' && profile.profile_image_url) {
      owner.avatar = String(profile.profile_image_url);
      owner.avatarAt = Date.now();
    }
    owner.accountType = owner.accountType || 'streamer';
    saveDb();
    require('./lib/queue').saveUsettings();
    // broadcasterId подтянется в ensureBroadcaster при settingsChanged.
    // Награду НЕ создаём и НЕ включаем: иначе она «сама» появляется в эфире.
    // Стример включит её явно кнопкой «Синхр.».
    twitchRewards.settingsChanged(owner.id, { reward: false }).catch(() => {});
    console.log(`[twitch] канал подключён: ${profile.login} -> user ${owner.username}`);
    return res.redirect('/app?twitch=linked');
  }

  let user = db.users.find(u => u.twitchId === profile.id);
  if (!user) {
    let name = profile.login;
    if (db.users.some(u => u.lower === name.toLowerCase()))
      name = name + '_' + newId().slice(0, 4);
    const role = roleFor(profile.login, profile.id);
    user = {
      id: newId(), username: name, lower: name.toLowerCase(),
      role, provider: 'twitch',
      accountType: role === 'owner' ? 'streamer' : 'viewer',
      twitchId: profile.id, twitchLogin: profile.login || '',
      avatar: profile.profile_image_url || '', avatarAt: Date.now(),
      createdAt: Date.now()
    };
    db.users.push(user);
    saveDb();
  } else {
    // Профиль Twitch мог обновиться (логин, аватар) — сохраняем свежие данные.
    let touched = false;
    if (profile.login && user.twitchLogin !== profile.login) {
      // Логин Twitch мог смениться — старый заказ всё равно должен находиться
      // по twitchId, но в поиске и кабинете показываем актуальный логин.
      user.twitchLogin = profile.login;
      touched = true;
    }
    if (user.provider === 'twitch' && profile.profile_image_url && user.avatar !== profile.profile_image_url) {
      user.avatar = String(profile.profile_image_url);
      user.avatarAt = Date.now();
      touched = true;
    }
    if (touched) saveDb();
  }
  // Для владельца Twitch — первый фактор, TOTP — второй.
  const ownerCfg = isOwner(user) ? mfaFor(user.id) : null;
  if (ownerCfg) {
    const pending = mfaPending();
    const token = crypto.randomBytes(16).toString('hex');
    pending[token] = { userId: user.id, exp: Date.now() + 5 * 60e3 };
    store.set('mfaPending', pending);
    return res.redirect('/?mfa=' + token);
  }
  await startSession(res, user.id, clientIp(req));
  res.redirect('/app');
}

// Оба адреса работают: старый '/auth/callback' и новый '/auth/twitch/callback'.
for (const route of ['/auth/callback', '/auth/twitch/callback']) app.get(route, wrap(twitchCallback));

mountQueue(app, server, {
  currentUser,
  hydrateSession,
  onSettingsChanged: twitchRewards.settingsChanged,
  rewardStatus: twitchRewards.status,
  onTrackStarted: (ctx, id) => twitchRewards.onTrackStarted(ctx, id),
  onTrackDone: (ctx, id) => twitchRewards.onTrackDone(ctx, id),
  onTrackFailed: (ctx, id) => twitchRewards.onTrackFailed(ctx, id),
  onTrackRejected: (id, reason) => twitchRewards.rejectionNotice(id, reason),
  botEnabled: botCfg.enabled
});

// автоматическое подключение локального OBS (если сервер запущен на том же ПК, где OBS)
function connectLocalObs(port, password) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    let id = 0;
    const pending = new Map();
    const fail = e => { for (const p of pending.values()) p.reject(e); pending.clear(); reject(e); };
    const shaB64 = s => crypto.createHash('sha256').update(s).digest('base64');
    ws.on('error', fail);
    ws.on('close', () => fail(new Error('OBS WebSocket закрыт')));
    ws.on('message', buf => {
      let m; try { m = JSON.parse(buf.toString()); } catch { return; }
      if (m.op === 0) {
        const h = m.d || {};
        const auth = h.authentication
          ? shaB64(shaB64(password + h.authentication.salt) + h.authentication.challenge)
          : undefined;
        ws.send(JSON.stringify({ op: 1, d: { rpcVersion: 1, ...(auth ? { authentication: auth } : {}) } }));
      } else if (m.op === 2) {
        resolve({
          request(type, data = {}) {
            return new Promise((res, rej) => {
              const rid = String(++id);
              pending.set(rid, { res, rej });
              ws.send(JSON.stringify({ op: 6, d: { requestType: type, requestId: rid, requestData: data } }));
              setTimeout(() => { if (pending.delete(rid)) rej(new Error(`timeout ${type}`)); }, 6000);
            });
          },
          close: () => ws.close()
        });
      } else if (m.op === 7) {
        const p = pending.get(m.d.requestId);
        if (!p) return;
        pending.delete(m.d.requestId);
        if (m.d.requestStatus?.result) p.res(m.d.responseData || {});
        else p.rej(new Error(`${m.d.requestType}: ${m.d.requestStatus?.comment || 'error'}`));
      }
    });
  });
}

app.post('/api/obs/connect', wrap(async (req, res) => {
  const u = currentUser(req);
  if (!u) return res.status(401).json({ error: 'Нужен вход' });
  if (!isOwner(u)) return res.status(403).json({ error: 'Только владелец' });
  const cfgPath = process.env.APPDATA
    ? path.join(process.env.APPDATA, 'obs-studio', 'plugin_config', 'obs-websocket', 'config.json')
    : '';
  if (!cfgPath || !fs.existsSync(cfgPath)) {
    return res.json({ ok: false, fallbackBrowser: true });
  }
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const port = Number(cfg.server_port) || 4455;
  const password = cfg.server_password || '';
  const origin = safeOrigin(req.body?.origin);
  // У каждого пользователя свой алиас плеера — OBS-источник ведёт в ЕГО очередь
  // и не ломается при ротации ключа.
  ensurePlayerKey(u.id);
  const playerPath = `/player?key=${encodeURIComponent(ensurePlayerAlias(u.id))}&obs=1&transparent=1`;
  const playerUrl = origin + playerPath;

  const obs = await connectLocalObs(port, password);
  try {
    const list = await obs.request('GetSceneList');
    const scenes = list.scenes || [];
    const scene = scenes.find(s => s.sceneName === 'Плеер 4555')?.sceneName || list.currentProgramSceneName;
    const items = (await obs.request('GetSceneItemList', { sceneName: scene })).sceneItems || [];
    const found = items.find(i => /player|widget|4555|плеер/i.test(i.sourceName));
    let source = found?.sourceName;
    let action = 'updated';
    if (!source) {
      source = '4555 — плеер';
      action = 'created';
      await obs.request('CreateInput', {
        sceneName: scene, inputName: source, inputKind: 'browser_source',
        inputSettings: { url: playerUrl, width: 1920, height: 1080, reroute_audio: true },
        sceneItemEnabled: true
      });
    } else {
      await obs.request('SetInputSettings', {
        inputName: source, inputSettings: { url: playerUrl, width: 1920, height: 1080, reroute_audio: true }, overlay: true
      });
      await obs.request('SetSceneItemEnabled', { sceneName: scene, sceneItemId: found.sceneItemId, sceneItemEnabled: true });
    }
    try { await obs.request('RefreshBrowserSource', { inputName: source }); } catch {}
    res.json({ ok: true, scene, source, action, url: playerUrl });
  } finally {
    obs.close();
  }
}));

// Бот-модератор. Два разных выключателя:
//   /api/bot/toggle        — канал стримера, только своя очередь (botMod);
//   /api/bot/global-toggle — владелец, все каналы и служебный ключ.
const channelBotOn = (u, s) => !!botCfg.enabled && s.botMod !== false;
app.get('/api/bot/status', (req, res) => {
  const u = currentUser(req);
  if (!u) return res.status(403).json({ error: 'Нужен вход' });
  const s = queueSettings(u.id);
  res.json({
    enabled: channelBotOn(u, s),
    globalEnabled: !!botCfg.enabled,
    channelEnabled: s.botMod !== false,
    username: BOT_NAME,
    role: 'bot'
  });
});
app.post('/api/bot/toggle', (req, res) => {
  const u = currentUser(req);
  if (!u) return res.status(403).json({ error: 'Нужен вход' });
  // Глобально выключенный бот не включается из кабинета — иначе стример
  // решит, что бот работает, а заказы будут стоять.
  if (!botCfg.enabled) return res.status(409).json({ error: 'Бот выключен администратором' });
  const s = queueSettings(u.id);
  s.botMod = typeof req.body.enabled === 'boolean' ? req.body.enabled : s.botMod === false;
  queueSaveSettings();
  res.json({ ok: true, enabled: s.botMod !== false, channelEnabled: s.botMod !== false, globalEnabled: true });
});
app.post('/api/bot/global-toggle', (req, res) => {
  const u = currentUser(req);
  if (!u) return res.status(403).json({ error: 'Нужен вход' });
  if (!isOwner(u)) return res.status(403).json({ error: 'Только владелец' });
  botCfg.enabled = typeof req.body.enabled === 'boolean' ? req.body.enabled : !botCfg.enabled;
  saveBotCfg();
  setBotEnabled(botCfg.enabled);
  if (botCfg.enabled) twitchRewards.maybeChitChat(u.id, 'bot').catch(() => {});
  res.json({ ok: true, globalEnabled: botCfg.enabled });
});

// Владелец может отключить плеер конкретного канала и написать в его чат.
// Работает внутри процесса сервера, где уже загружены токены Twitch.
app.post('/api/owner/channel-disconnect', wrap(async (req, res) => {
  const botKeyOk = !!BOT_KEY && safeEqualStr(req.get('x-bot-key') || '', BOT_KEY);
  const u = currentUser(req);
  if (!botKeyOk && (!u || !isOwner(u))) return res.status(403).json({ error: 'Только для владельца' });
  const uid = String(req.body.userId || '').trim();
  const text = String(req.body.text || '').trim().slice(0, 280);
  if (!uid) return res.status(400).json({ error: 'Нужен userId' });
  const disabled = setPlayerDisabled(uid, true);
  let chat = false, chatError = '';
  if (text) {
    try { chat = !!(await twitchRewards.sendChat(uid, text)); }
    catch (e) { chatError = e.message; }
  }
  res.json({ ok: true, disabled, chat, chatError });
}));

// Сетевой адрес OBS (wss-туннель). Читает и меняет только владелец в панели.
// Локальный агент публикует адрес через отдельный узкий маршрут ниже — так
// ключ бота не даёт ни читать настройки, ни трогать чужие маршруты владельца.
const publishTunnelUrl = (req, res) => {
  const url = String(req.body.url || '').trim();
  if (url && !/^wss?:\/\/\S+$/i.test(url)) return res.status(400).json({ error: 'Нужен адрес wss://…' });
  store.set('obsTunnel', url);
  res.json({ ok: true, url });
};
app.get('/api/obs/tunnel', (req, res) => {
  const u = currentUser(req);
  if (!isOwner(u)) return res.status(403).json({ error: 'Только владелец' });
  res.json({ url: String(store.get('obsTunnel', '') || '') });
});
app.put('/api/obs/tunnel', (req, res) => {
  const u = currentUser(req);
  if (!isOwner(u)) return res.status(403).json({ error: 'Только владелец' });
  publishTunnelUrl(req, res);
});
// Единственное, что может сервисный ключ в этом блоке, — сообщить адрес
// поднятого туннеля. Маршрут намеренно отделён от админского /api/obs/tunnel.
app.put('/api/obs/tunnel/publish', (req, res) => {
  const u = currentUser(req);
  if (!isBot(u)) return res.status(403).json({ error: 'Только сервисный агент' });
  publishTunnelUrl(req, res);
});

app.get('/api/store/status', (req, res) => {
  const u = currentUser(req);
  if (!u || !isOwner(u)) return res.status(403).json({ error: 'Только владелец' });
  res.json(store.diagnostics());
});

// Монитор зрителей — только для владельца сайта. Стримеры не видят чужие
// каналы, а в ответе нет токенов и другой служебной информации.
app.get('/api/admin/chatwatch', (req, res) => {
  const u = currentUser(req);
  if (!u || !isOwner(u)) return res.status(403).json({ error: 'Только владелец' });
  res.json(chatWatch.summary());
});
app.get('/api/admin/chatwatch/detail', (req, res) => {
  const u = currentUser(req);
  if (!u || !isOwner(u)) return res.status(403).json({ error: 'Только владелец' });
  res.json(chatWatch.detail(String(req.query.channel || ''), Number(req.query.limit) || 500));
});
app.post('/api/admin/chatwatch/clear', (req, res) => {
  const u = currentUser(req);
  if (!u || !isOwner(u)) return res.status(403).json({ error: 'Только владелец' });
  chatWatch.clear(req.body && req.body.channel);
  res.json({ ok: true });
});
// Ручной опрос Twitch, не дожидаясь минутного таймера. Данные отдаём сразу,
// чтобы кнопка «Обновить» показывала свежий список без второго запроса.
app.post('/api/admin/chatwatch/refresh', async (req, res) => {
  const u = currentUser(req);
  if (!u || !isOwner(u)) return res.status(403).json({ error: 'Только владелец' });
  try { await chatWatch.tick(twitchRewards); } catch (e) {
    console.warn('[chat-watch] ручное обновление:', e.message);
  }
  res.json(chatWatch.summary());
});

// Владелец может написать в чат подключённого канала — только вручную,
// по одному сообщению с паузой, без какой-либо автоматики/спама.
const adminChatLast = new Map();
app.get('/api/admin/chat/channels', (req, res) => {
  const u = currentUser(req);
  if (!u || !isOwner(u)) return res.status(403).json({ error: 'Только владелец' });
  const all = allUsettings();
  const channels = (db.users || [])
    .filter(x => x && x.role !== 'bot' && all[x.id] && all[x.id].twitch && all[x.id].twitch.broadcasterId)
    .map(x => ({
      id: x.id, username: x.username,
      login: String((all[x.id].twitch && all[x.id].twitch.login) || x.twitchLogin || x.username)
    }));
  res.json({ channels });
});
// Журнал ручных сообщений: кто, куда и что отправил ботом от имени канала.
app.get('/api/admin/chat/log', (req, res) => {
  const u = currentUser(req);
  if (!u || !isOwner(u)) return res.status(403).json({ error: 'Только владелец' });
  const items = Array.isArray(store.get('adminChatLog', [])) ? store.get('adminChatLog', []) : [];
  res.json({ items: items.slice().reverse(), account: BOT_NAME });
});
// Аудит конкретного аккаунта: где входил (IP и время сессий) и что в его
// журнале. Токены сессий наружу не отдаём — только хэш и метаданные.
app.get('/api/admin/account/audit', wrap(async (req, res) => {
  const u = currentUser(req);
  if (!u || !isOwner(u)) return res.status(403).json({ error: 'Только владелец' });
  const id = String(req.query.userId || '');
  const target = (db.users || []).find(x => x && x.id === id);
  if (!target) return res.status(404).json({ error: 'Аккаунт не найден' });
  const idx = await store.kvGet('sessidx:' + id).catch(() => null);
  const sessions = [];
  for (const s of (Array.isArray(idx) ? idx : [])) {
    const rec = await store.kvGet('sess:' + s.h).catch(() => null);
    sessions.push({
      hash: String(s.h || '').slice(0, 8), at: (rec && rec.at) || 0,
      exp: s.exp || 0, ip: (rec && rec.ip) || ''
    });
  }
  const login = String((allUsettings()[id] || {}).twitch?.login || target.twitchLogin || target.username).toLowerCase();
  const chat = (store.get('adminChatLog', []) || [])
    .filter(x => x.channelId === id).slice(-50).reverse();
  const ai = (store.get('aiChatLog', []) || [])
    .filter(x => x.channel === id || String(x.who || '').toLowerCase() === login)
    .slice(-50).reverse();
  // Что человек с этим ником сам писал в чате — не бот-ответы. Видно только
  // в каналах, где подключён наш EventSub.
  const human = twitchRewards.getHumanChat()
    .filter(x => x.who === login).slice(-50).reverse();
  res.json({ user: { username: target.username, login }, sessions, chat, ai, human });
}));
app.post('/api/admin/chat/send', wrap(async (req, res) => {
  const u = currentUser(req);
  if (!u || !isOwner(u)) return res.status(403).json({ error: 'Только владелец' });
  const id = String(req.body && req.body.userId || '');
  const text = String(req.body && req.body.text || '').trim().slice(0, 350);
  if (!id || !text) return res.status(400).json({ error: 'Нужен канал и текст' });
  const target = (db.users || []).find(x => x && x.id === id);
  if (!target) return res.status(404).json({ error: 'Канал не найден' });
  const now = Date.now();
  if (now - (adminChatLast.get(u.id) || 0) < 10000)
    return res.status(429).json({ error: 'Не чаще одного сообщения в 10 секунд' });
  const ok = await twitchRewards.sendChat(id, text);
  if (ok) adminChatLast.set(u.id, now);
  const st = allUsettings()[id] || {};
  const record = {
    at: now, owner: u.username, ownerId: u.id,
    channelId: id, channel: target.username,
    login: String((st.twitch && st.twitch.login) || target.twitchLogin || target.username),
    text, ok
  };
  const log = Array.isArray(store.get('adminChatLog', [])) ? store.get('adminChatLog', []).slice() : [];
  log.push(record);
  store.set('adminChatLog', log.slice(-100));
  res.json({ ok, channel: target.username });
}));

// Фиксирует лимит канала как ручной. Нужно, чтобы старые кабинеты с 20 минутами
// не резались авто-профилем игровой категории. Доступен владельцу и агенту.
app.post('/api/admin/profile/pin', wrap(async (req, res) => {
  const u = currentUser(req);
  if (!u || !(isOwner(u) || isBot(u))) return res.status(403).json({ error: 'Только владелец' });
  const b = req.body || {};
  const keys = b.keys || (b.maxDurationSec !== undefined ? ['maxDurationSec'] : []);
  const values = b.maxDurationSec !== undefined
    ? { ...(b.values || {}), maxDurationSec: b.maxDurationSec }
    : (b.values || {});
  const r = queuePinProfile(b.userKey, keys, values);
  if (!r.ok) return res.status(400).json(r);
  res.json(r);
}));

// Актуальные ссылки плеера для локального OBS-агента. Отдаём только владельцу:
// в ответе есть ключ плеера, но он нужен лишь для источника в OBS.
app.get('/api/admin/player-links', (req, res) => {
  const u = currentUser(req);
  if (!u || !(isOwner(u) || isBot(u))) return res.status(403).json({ error: 'Только владелец' });
  const db = store.get('users', {}) || {};
  const links = (db.users || []).map(x => {
    const s = queueSettings(x.id);
    const alias = playerAliasOf(x.id);
    return {
      userId: x.id,
      username: x.username,
      login: (s.twitch && s.twitch.login) || x.username || '',
      url: `${PUBLIC_URL}/player?key=${encodeURIComponent(alias)}&obs=1&transparent=1&mode=video`
    };
  });
  res.json({ links });
});

support.register(app, { store, currentUser, isOwner, isBot, wrap });

app.use('/api', (req, res) => {
  res.status(404).json({ error: `Нет маршрута ${req.method} ${req.originalUrl}` });
});

app.use((err, req, res, next) => {
  console.error(err);
  // Ошибки парсинга тела (express.json) приходят со статусом 400/413 —
  // отдаваем их как есть, остальное — 500.
  const status = Number(err.status || err.statusCode) || 500;
  res.status(status >= 500 ? 500 : status).json({ error: status >= 500 ? 'Внутренняя ошибка сервера' : 'Некорректный запрос' });
});

// Заказы за баллы Twitch. Ошибки тут не должны ронять сервер/плеер.
// Сервисный аккаунт 4555_bot создаётся в данных, код меняется для синхронизации.
if (process.env.DISABLE_TWITCH !== '1') {
  Promise.resolve(twitchRewards.start()).catch(e => console.error('[twitch] старт:', e.message));
  chatWatch.start(twitchRewards);
}

// Discord-бот Аи: включается только если задан DISCORD_BOT_TOKEN.
Promise.resolve(require('./lib/avatar-discord.cjs').start()).catch(e => console.warn('[avatar-discord] старт:', e.message));

server.listen(PORT, () => console.log(`Открой: ${PUBLIC_URL}/app`));

let shuttingDown = false;
async function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] ${sig}, сохраняю состояние...`);
  // Render даёт около 10 секунд, потом SIGKILL. Всё должно уложиться в бюджет,
  // иначе аренда останется висеть и следующий деплой будет её ждать.
  const hardStop = setTimeout(() => {
    console.error('[server] остановка не уложилась в 8 с, выхожу принудительно');
    process.exit(1);
  }, 8000);
  hardStop.unref();
  server.close();
  // Снимок весов «мозга» уходит в KV вместе с остальным состоянием.
  try { require('./lib/brain').save(); } catch {}
  // Аренду снимаем ДО flush: если запись состояния зависнет, замок не
  // провисит лишние минуты.
  if (lease) {
    try { lease.release(); console.log('[instance] аренда снята'); } catch {}
  }
  await Promise.race([
    store.flush().catch(() => {}),
    new Promise(r => setTimeout(r, 5000))
  ]);
  clearTimeout(hardStop);
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch(e => { console.error('[main]', e); process.exit(1); });
