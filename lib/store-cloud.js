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
// Прямой доступ к Supabase (если воркер Cloudflare недоступен/отдаёт 403).
// Формат совместим с worker/worker.js: state.id = NS, data = всё состояние;
// kv — отдельные ключи {key, value, exp}.
const SUPA_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPA_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').replace(/^["']|["']$/g, '');
const DIRECT_SUPA = Boolean(SUPA_URL && SUPA_KEY && (URL_STATE.includes('supabase.co') || process.env.STATE_DIRECT_SUPABASE === '1'));
const STATE_ID = NS || 'home';
const supaHeaders = () => ({ apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY, 'content-type': 'application/json' });

const ENABLED = Boolean(URL_STATE && KEY) || DIRECT_SUPA;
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
// Версия меняется при каждом set/drop: если во время PUT состояние успело
// измениться, dirty нельзя сбрасывать — иначе изменение потеряется до
// следующей записи (раньше так и случалось).
let version = 0;
let pendingAt = 0;

// --- бюджет записей KV -------------------------------------------------
// Бесплатный Cloudflare KV даёт 1000 записей в сутки на АККАУНТ. Раньше
// состояние писалось каждые 15 секунд и вместе с арендой выедало лимит за
// несколько часов: после этого все сохранения молча падали с 429, а любой
// рестарт поднимал устаревший снимок. Квоту нельзя «докупить» — экономим.
const SAVE_DEBOUNCE_MS = Math.max(10, Number(process.env.STATE_SAVE_MS) || 180000);
const URGENT_GAP_MS = Math.max(10, Number(process.env.STATE_URGENT_MS) || 5000);
const URGENT_MAX = Math.max(1, Number(process.env.STATE_URGENT_MAX) || 250);
const DAILY_MAX = Math.max(1, Number(process.env.STATE_DAILY_MAX) || 850);
// Эти секции меняются из-за заказов и монет: их сохраняем быстро (но не чаще
// раза в 5 секунд и не больше URGENT_MAX в сутки).
const CRITICAL_SECTIONS = new Set(['queues', 'balances', 'subs', 'users', 'userSettings', 'redemptions', 'support']);
let saveFails = 0;
let writesToday = 0;
let dayStamp = utcDay();
let urgentCount = 0;
let quotaUntil = 0;
let lastSavedAt = 0;
let lastError = '';
let resetTimer = null;
// Один PUT за раз: иначе всплеск событий, пока первый запрос ещё в пути,
// отправлял второй и третий запрос — лишние записи и гонка ответов.
let inFlight = null;

function utcDay() {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}
function nextUtcMidnight() {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}
function rollDay() {
  const d = utcDay();
  if (d !== dayStamp) { dayStamp = d; writesToday = 0; urgentCount = 0; }
  if (quotaUntil && Date.now() >= quotaUntil) quotaUntil = 0;
}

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
  if (DIRECT_SUPA) {
    try {
      const r = await fetch(`${SUPA_URL}/rest/v1/state?select=data&id=eq.${encodeURIComponent(STATE_ID)}`, {
        headers: supaHeaders(), cache: 'no-store', signal: AbortSignal.timeout(8000)
      });
      if (r.ok) {
        const rows = await r.json();
        kv = rows && rows[0] && rows[0].data != null ? rows[0].data : {};
      } else console.error('[store] supabase load: HTTP ' + r.status);
    } catch (e) { console.error('[store] supabase load:', e.message); }
    if (kv === null && !LOCAL_STATE)
      throw new Error('[store] Supabase недоступен — отказываюсь стартовать с пустым состоянием');
  } else if (ENABLED) {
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

// Когда лимит записей кончился, Cloudflare отвечает 429, и любые попытки до
// 00:00 UTC бесполезны. Один таймер на сброс — единственное, что планируем.
function planQuotaReset() {
  if (!quotaUntil || resetTimer) return;
  const wait = Math.max(1000, quotaUntil - Date.now() + 5000);
  resetTimer = setTimeout(() => {
    resetTimer = null;
    quotaUntil = 0;
    rollDay();
    if (dirty) attemptSave();
  }, wait);
  if (resetTimer.unref) resetTimer.unref();
}

function scheduleSave(delay = SAVE_DEBOUNCE_MS) {
  if (!ENABLED) return;
  rollDay();
  if (quotaUntil) { planQuotaReset(); return; }
  const at = Date.now() + Math.max(0, delay);
  // Уже запланировано раньше — не отодвигаем: иначе поток изменений
  // бесконечно откладывал бы сохранение.
  if (timer && pendingAt <= at) return;
  clearTimeout(timer);
  pendingAt = at;
  timer = setTimeout(() => {
    timer = null;
    pendingAt = 0;
    attemptSave();
  }, Math.max(0, delay));
  if (timer.unref) timer.unref();
}

// Критичное изменение (заказ, монеты, настройки): сохраняем почти сразу,
// но с общим ограничением, чтобы наплыв заказов не сжёг дневной лимит.
function urgentSave() {
  rollDay();
  if (quotaUntil) { planQuotaReset(); return; }
  if (urgentCount >= URGENT_MAX) { scheduleSave(); return; }
  if (timer && pendingAt <= Date.now() + URGENT_GAP_MS) return;
  urgentCount++;
  scheduleSave(URGENT_GAP_MS);
}

function attemptSave(force = false) {
  if (!cache) return Promise.resolve();
  rollDay();
  if (quotaUntil) { planQuotaReset(); return Promise.resolve(); }
  cache._meta = { savedAt: Date.now() };
  writeLocal();
  if (!ENABLED) { dirty = false; return Promise.resolve(); }
  if (!force && writesToday >= DAILY_MAX) {
    console.warn('[store] дневной бюджет записей израсходован — следующая попытка через 30 мин');
    scheduleSave(30 * 60e3);
    return Promise.resolve();
  }
  if (inFlight) return inFlight;
  const v = version;
  const saveUrl = DIRECT_SUPA ? `${SUPA_URL}/rest/v1/state` : URL_STATE;
  const saveHeaders = DIRECT_SUPA
    ? { ...supaHeaders(), Prefer: 'resolution=merge-duplicates,return=minimal' }
    : { 'x-state-key': KEY, 'content-type': 'application/json', ...NS_HEADERS };
  const saveBody = DIRECT_SUPA
    ? JSON.stringify([{ id: STATE_ID, data: cache, updated_at: new Date().toISOString() }])
    : JSON.stringify(cache);
  inFlight = fetch(saveUrl, {
    method: DIRECT_SUPA ? 'POST' : 'PUT',
    headers: saveHeaders,
    body: saveBody,
    signal: AbortSignal.timeout(10000)
  }).then(r => {
    if (r.status === 429) {
      // Квота аккаунта на сутки. До 00:00 UTC молчим, потом дописываем
      // накопленное состояние одним PUT.
      quotaUntil = nextUtcMidnight();
      lastError = 'дневной лимит записей KV';
      dirty = true;
      console.error('[store] лимит записей Cloudflare KV исчерпан — сохраняю после 00:00 UTC');
      planQuotaReset();
      return;
    }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    writesToday++;
    lastSavedAt = Date.now();
    saveFails = 0;
    lastError = '';
    // Пока шёл PUT, состояние могло измениться — тогда оставляем dirty и
    // планируем обычную (не частую) запись, чтобы не потерять изменение.
    if (version === v) dirty = false;
    else scheduleSave();
  }).catch(e => {
    saveFails++;
    dirty = true;
    lastError = e.message;
    console.error('[store] save:', e.message, '— повтор через', Math.min(60000, 5000 * 2 ** saveFails), 'мс');
    scheduleSave(Math.min(60000, 5000 * 2 ** saveFails));
  }).finally(() => { inFlight = null; });
  return inFlight;
}

function set(section, value) {
  if (!cache) cache = {};
  cache[section] = value;
  dirty = true;
  version++;
  // Локальная копия — главный источник правды на этом ПК: пишем её сразу,
  // а не только по таймеру KV.
  cache._meta = { savedAt: Date.now() };
  writeLocal();
  if (CRITICAL_SECTIONS.has(section)) urgentSave();
  else scheduleSave();
}

// Удалить раздел из кэша и из следующей записи в KV. Нужно для разовой
// чистки legacy-секций: сервер держит весь state в памяти, и простой PUT
// извне был бы откатан следующей же записью этого процесса.
function drop(section) {
  if (!cache || !(section in cache)) return;
  delete cache[section];
  cache._meta = { savedAt: Date.now() };
  version++;
  dirty = true;
  writeLocal();
  scheduleSave();
}

// Срочное сохранение важного события (конец трека, заказ). Не форсирует
// запись сверх дневного бюджета — в отличие от flush() при остановке.
function flushSoon() {
  urgentSave();
}

// Вызывать перед завершением процесса, чтобы сбросить отложенную запись.
async function flush() {
  clearTimeout(timer);
  timer = null;
  pendingAt = 0;
  if (!cache) return;
  if (quotaUntil) { planQuotaReset(); return; }
  // Во время уже идущего PUT состояние могло измениться. Дожидаемся его и
  // пишем финальный снимок: иначе shutdown с exit(0) теряет последние заказы.
  if (inFlight) {
    try { await inFlight; } catch {}
    clearTimeout(timer);
    timer = null;
    pendingAt = 0;
  }
  await attemptSave(true);
}

function diagnostics() {
  return {
    enabled: ENABLED,
    url: URL_STATE,
    keySet: !!KEY,
    ns: NS || '',
    sections: Object.keys(cache || {}),
    fails: saveFails,
    dirty,
    writesToday,
    urgentCount,
    quotaUntil,
    lastSavedAt,
    lastError,
    debounceMs: SAVE_DEBOUNCE_MS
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
function useLocalKv() { return !ENABLED || LOCAL_STATE || (!KV_URL && !DIRECT_SUPA); }

async function kvGet(key) {
  if (DIRECT_SUPA) {
    const r = await fetch(`${SUPA_URL}/rest/v1/kv?key=eq.${encodeURIComponent(key)}&select=value,exp`, {
      headers: supaHeaders(), cache: 'no-store', signal: AbortSignal.timeout(8000)
    });
    if (!r.ok) throw new Error('KV ' + r.status);
    const rows = await r.json();
    if (!rows.length) return null;
    const row = rows[0];
    if (row.exp && row.exp < Date.now()) return null;
    return row.value === undefined ? null : row.value;
  }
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
  if (DIRECT_SUPA) {
    const r = await fetch(`${SUPA_URL}/rest/v1/kv`, {
      method: 'POST',
      headers: { ...supaHeaders(), Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({ key, value, exp: ttlSec > 0 ? Date.now() + ttlSec * 1000 : 0 }),
      signal: AbortSignal.timeout(8000)
    });
    if (!r.ok) throw new Error('KV ' + r.status);
    return;
  }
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
  if (DIRECT_SUPA) {
    const r = await fetch(`${SUPA_URL}/rest/v1/kv?key=eq.${encodeURIComponent(key)}`, {
      method: 'DELETE', headers: supaHeaders(), signal: AbortSignal.timeout(8000)
    });
    if (!r.ok && r.status !== 404) throw new Error('KV ' + r.status);
    return;
  }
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

module.exports = { load, get, set, drop, flush, flushSoon, diagnostics, kvGet, kvSet, kvDelete };
