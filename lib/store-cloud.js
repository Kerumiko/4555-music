// Состояние в бесплатном Cloudflare KV через наш Worker.
// Render free не имеет диска — без этого пользователи и очередь теряются
// при каждом деплое/перезапуске.
const fs = require('fs');
const path = require('path');
const URL_STATE = (process.env.STATE_URL || '').trim();
// Ключ — секрет: доступ на запись ко ВСЕМ данным (пользователи, очереди,
// токены Twitch). Дефолтный ключ из кода попал в публичный репозиторий —
// задаём только через STATE_KEY в .env / env Render.
const KEY = (process.env.STATE_KEY || '').trim();
// Пространство имён state-документа: отделяет это состояние от других
// инстансов (например, старого Render-деплоя), которые ходят в тот же Worker.
const NS = (process.env.STATE_NS || '').trim();
const NS_HEADERS = NS ? { 'x-state-ns': NS } : {};
const ENABLED = Boolean(URL_STATE && KEY);
if (!ENABLED) {
  console.warn('[store] STATE_KEY не задан в env — облачное хранилище отключено (состояние только в памяти)');
}
// Локальный файл — только для разработки или офлайн-режима. В проде KV
// единственный источник правды: иначе data/state.json со свежим savedAt
// откатывает пользователей и очереди после локального запуска проекта.
const LOCAL_STATE = !ENABLED || process.env.USE_LOCAL_STATE === '1' || Boolean(process.env.STATE_FILE);

let cache = null;
let timer = null;
let dirty = false;

// Локальная копия состояния — главный источник правды на этом ПК.
// KV (Cloudflare) имеет дневной лимит записей и может быть недоступен,
// а файл пишется всегда и мгновенно. При старте берём тот источник,
// у которого новее _meta.savedAt.
const STATE_FILE = process.env.STATE_FILE
  ? path.resolve(process.env.STATE_FILE)
  : path.join(__dirname, '..', 'data', 'state.json');
function readLocal() {
  if (!LOCAL_STATE) return null;
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return null; }
}
function writeLocal() {
  if (!LOCAL_STATE) return;
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(cache));
    fs.renameSync(STATE_FILE + '.tmp', STATE_FILE);
  } catch (e) { console.error('[store] file save:', e.message); }
}

async function load() {
  if (cache) return cache;
  let kv = null;
  if (ENABLED) {
    try {
      const r = await fetch(URL_STATE, {
        headers: { 'x-state-key': KEY, ...NS_HEADERS },
        cache: 'no-store',
        signal: AbortSignal.timeout(8000)
      });
      if (r.ok) kv = await r.json();
      else console.error('[store] load: HTTP ' + r.status);
    } catch (e) {
      console.error('[store] load:', e.message);
    }
    // Пустой кэш при недоступном KV потом затрёт прод следующей записью.
    if (kv === null && !LOCAL_STATE)
      throw new Error('[store] KV недоступен — отказываюсь стартовать с пустым состоянием');
  }
  const local = readLocal();
  const kvTs = (kv && kv._meta && kv._meta.savedAt) || 0;
  const lcTs = (local && local._meta && local._meta.savedAt) || 0;
  cache = (local && lcTs > kvTs ? local : kv) || {};
  if (!cache || typeof cache !== 'object') cache = {};
  return cache;
}

function get(section, fallback) {
  const v = cache && cache[section];
  return v === undefined || v === null ? fallback : v;
}

let saveFails = 0;
function scheduleSave() {
  clearTimeout(timer);
  // При сбое KV (лимит записей, сбой Worker) повторяем с нарастающей паузой —
  // иначе dirty остаётся true и состояние живёт только в памяти до рестарта.
  // Базовая пауза 15с: free KV = 1000 записей/день, частые PUT съедают лимит.
  const delay = saveFails ? Math.min(60000, 5000 * 2 ** saveFails) : 15000;
  timer = setTimeout(() => {
    // Файл пишем при каждой попытке — он не зависит от квот KV.
    cache._meta = { savedAt: Date.now() };
    writeLocal();
    if (!ENABLED) { dirty = false; return; }
    fetch(URL_STATE, {
      method: 'PUT',
      headers: { 'x-state-key': KEY, 'content-type': 'application/json', ...NS_HEADERS },
      body: JSON.stringify(cache),
      signal: AbortSignal.timeout(10000)
    }).then(r => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      saveFails = 0; dirty = false;
    }).catch(e => {
      saveFails++;
      dirty = true;
      console.error('[store] save:', e.message, '— повтор через', Math.min(60000, 5000 * 2 ** saveFails), 'мс');
      scheduleSave();
    });
  }, delay);
  // Сервер держит event loop живым сам (listen), а вот скриптам и тестам этот
  // таймер мешает завершиться: они ждут полные 15 с после последней записи.
  if (timer && typeof timer.unref === 'function') timer.unref();
}

function set(section, value) {
  if (!cache) cache = {};
  cache[section] = value;
  dirty = true;
  // Локальная копия — главный источник правды на этом ПК: пишем её сразу,
  // а не только по таймеру KV. Иначе SIGKILL теряет последние 15 секунд.
  cache._meta = { savedAt: Date.now() };
  writeLocal();
  scheduleSave();
}

// Удалить раздел из кэша и из следующей записи в KV. Нужно для разовой
// чистки legacy-секций: сервер держит весь state в памяти, и простой PUT
// извне был бы откатан следующей же записью этого процесса.
function drop(section) {
  if (!cache || !(section in cache)) return;
  delete cache[section];
  cache._meta = { savedAt: Date.now() };
  dirty = true;
  writeLocal();
  scheduleSave();
}

// Вызывать перед завершением процесса, чтобы сбросить отложенную запись.
function flush() {
  clearTimeout(timer);
  if (!cache) return Promise.resolve();
  cache._meta = { savedAt: Date.now() };
  writeLocal();
  if (!ENABLED || !dirty) return Promise.resolve();
  return fetch(URL_STATE, {
    method: 'PUT',
    headers: { 'x-state-key': KEY, 'content-type': 'application/json', ...NS_HEADERS },
    body: JSON.stringify(cache),
    signal: AbortSignal.timeout(10000)
  }).then(r => {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    dirty = false;
  }).catch(e => { dirty = true; console.error('[store] flush:', e.message); });
}

function diagnostics() {
  return {
    enabled: ENABLED,
    url: URL_STATE,
    keySet: !!KEY,
    ns: NS || '',
    sections: Object.keys(cache || {}),
    fails: saveFails
  };
}

// ---------- отдельные KV-ключи (сессии) ----------
// Документ state — один ключ, и каждый вход перезаписывал его целиком.
// Сессии выносим в sess:<hash> с TTL, чтобы входы не конфликтовали с
// очередями и настройками. Для локального режима — отдельный файл.
const KV_URL = (() => {
  if (!URL_STATE) return '';
  try {
    const u = new URL(URL_STATE);
    u.pathname = u.pathname.replace(/\/state\/?$/, '') + '/kv';
    u.search = '';
    return u.toString().replace(/\/$/, '');
  } catch { return ''; }
})();
const SESSIONS_FILE = process.env.SESSIONS_FILE
  || (process.env.STATE_FILE
    ? process.env.STATE_FILE + '.sessions.json'
    : path.join(__dirname, '..', 'data', 'sessions.json'));
let localKv = null;
function readLocalKv() {
  if (localKv) return localKv;
  try { localKv = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8')) || {}; }
  catch { localKv = {}; }
  return localKv;
}
function writeLocalKv() {
  try {
    fs.mkdirSync(path.dirname(SESSIONS_FILE), { recursive: true });
    fs.writeFileSync(SESSIONS_FILE + '.tmp', JSON.stringify(localKv || {}));
    fs.renameSync(SESSIONS_FILE + '.tmp', SESSIONS_FILE);
  } catch (e) { console.error('[store] sessions save:', e.message); }
}
function useLocalKv() { return !ENABLED || LOCAL_STATE || !KV_URL; }

async function kvGet(key) {
  if (useLocalKv()) {
    const rec = readLocalKv()[key];
    if (!rec) return null;
    if (rec.exp && rec.exp < Date.now()) { delete readLocalKv()[key]; writeLocalKv(); return null; }
    return rec.v === undefined ? null : rec.v;
  }
  const r = await fetch(`${KV_URL}/${encodeURIComponent(key)}`, {
    headers: { 'x-state-key': KEY, ...NS_HEADERS },
    cache: 'no-store',
    signal: AbortSignal.timeout(8000)
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('KV ' + r.status);
  return r.json();
}

async function kvSet(key, value, ttlSec) {
  if (useLocalKv()) {
    const all = readLocalKv();
    all[key] = { v: value, exp: ttlSec > 0 ? Date.now() + ttlSec * 1000 : 0 };
    writeLocalKv();
    return;
  }
  const q = ttlSec > 0 ? `?ttl=${Math.round(ttlSec)}` : '';
  const r = await fetch(`${KV_URL}/${encodeURIComponent(key)}${q}`, {
    method: 'PUT',
    headers: { 'x-state-key': KEY, 'content-type': 'application/json', ...NS_HEADERS },
    body: JSON.stringify(value),
    signal: AbortSignal.timeout(8000)
  });
  if (!r.ok) throw new Error('KV ' + r.status);
}

async function kvDelete(key) {
  if (useLocalKv()) {
    const all = readLocalKv();
    if (!(key in all)) return;
    delete all[key];
    writeLocalKv();
    return;
  }
  const r = await fetch(`${KV_URL}/${encodeURIComponent(key)}`, {
    method: 'DELETE',
    headers: { 'x-state-key': KEY, ...NS_HEADERS },
    signal: AbortSignal.timeout(8000)
  });
  if (!r.ok && r.status !== 404) throw new Error('KV ' + r.status);
}

module.exports = { load, get, set, drop, flush, diagnostics, kvGet, kvSet, kvDelete };
