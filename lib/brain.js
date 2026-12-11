// «Мозг» бота без LLM, без ключей и без внешних моделей.
//
// Идея: всё, что нужно этому проекту, решается правилами и статистикой по
// СВОИМ же данным. Никаких гигабайт весов — один файл SQLite (обычно 1–30 МБ),
// встроенный в Node 22 (`node:sqlite`), плюс несколько сотен строк логики.
//
// Что делает:
//   1. Журнал событий (заказ, вердикт, итог) с полнотекстовым поиском (FTS5).
//   2. Правила со скорингом → вердикт allow / review / block с причинами.
//   3. Обучение на своих исходах: если правило ошиблось — его вес падает,
//      если пропустило плохой трек — растёт. Это и есть «накопление знаний».
//   4. Снимок знаний в KV (веса + счётчики), чтобы пережить редеплой Render.
//
// Сейчас работает в ТЕНЕВОМ режиме: считает и пишет вердикты, но не меняет
// поведение очереди. Сначала надо увидеть, что он решает, потом включать.
const path = require('path');
const fs = require('fs');

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch { /* Node < 22.5 */ }

const DB_FILE = process.env.BRAIN_DB || path.join(__dirname, '..', 'data', 'brain.db');
const MAX_EVENTS = 20000;         // журнал не растёт бесконечно
const REVIEW_AT = 0.7;            // порог «отправить на проверку»
const LEARN_UP = 1.05, LEARN_DOWN = 0.95, W_MIN = 0.2, W_MAX = 3;

let db = null;
let enabled = false;
let storeRef = null;
let dirty = false;
const learned = new Set();       // «трек|id вердикта» — уже отработавшие обучения

const DEFAULTS = {
  'ban.word': 3, 'ban.artist': 3, 'ban.user': 3, 'ban.domain': 3,
  'repeat.recent': 0.6, 'repeat.title': 0.35,
  'requester.flood': 0.5, 'title.empty': 0.2, 'duration.zero': 0.1
};
const HARD = new Set(['ban.word', 'ban.artist', 'ban.user', 'ban.domain']);

function init({ store } = {}) {
  if (!DatabaseSync) {
    console.warn('[brain] node:sqlite недоступен — работаю без журнала');
    return false;
  }
  storeRef = store || null;
  try {
    fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
    db = new DatabaseSync(DB_FILE);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL, tenant TEXT NOT NULL, kind TEXT NOT NULL,
        youtube_id TEXT, requester TEXT, title TEXT, extra TEXT
      );
      CREATE INDEX IF NOT EXISTS events_tenant ON events(tenant, ts);
      CREATE INDEX IF NOT EXISTS events_yt ON events(tenant, youtube_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(title, tokenize='unicode61');
      CREATE TABLE IF NOT EXISTS weights (key TEXT PRIMARY KEY, value REAL NOT NULL, hits INTEGER DEFAULT 0);
    `);
    const w = db.prepare('INSERT OR IGNORE INTO weights(key, value, hits) VALUES (?, ?, 0)');
    for (const [k, v] of Object.entries(DEFAULTS)) w.run(k, v);
    enabled = true;
    restore();
    return true;
  } catch (e) {
    console.error('[brain] старт:', e.message);
    enabled = false;
    return false;
  }
}

function weightOf(key) {
  const r = db.prepare('SELECT value FROM weights WHERE key = ?').get(key);
  return r ? r.value : (DEFAULTS[key] ?? 0);
}

function setWeight(key, value) {
  const v = Math.max(W_MIN, Math.min(W_MAX, value));
  db.prepare('INSERT INTO weights(key, value, hits) VALUES (?, ?, 0) ON CONFLICT(key) DO UPDATE SET value = ?')
    .run(key, v, v);
  dirty = true;
}

function log(tenant, kind, { youtubeId, requester, title, extra } = {}) {
  if (!enabled) return null;
  const info = db.prepare(
    'INSERT INTO events(ts, tenant, kind, youtube_id, requester, title, extra) VALUES (?,?,?,?,?,?,?)'
  ).run(Date.now(), tenant, kind, youtubeId || null, requester || null,
    title || null, extra ? JSON.stringify(extra) : null);
  const id = Number(info.lastInsertRowid);
  if (title) db.prepare('INSERT INTO events_fts(rowid, title) VALUES (?, ?)').run(id, title);
  dirty = true;
  return id;
}

const lower = v => String(v || '').trim().toLowerCase();

// ---------- правила ----------
// Каждое правило возвращает вклад в счёт и человеческую причину.
function rules(tenant, item, settings) {
  const out = [];
  const s = settings || {};
  const list = key => (Array.isArray(s[key]) ? s[key] : []).map(lower).filter(Boolean);
  const title = lower(item.title);
  const author = lower(item.author);
  const hay = `${title} ${author} ${lower(item.url)}`;

  for (const w of list('bannedWords')) if (hay.includes(w)) out.push(['ban.word', `слово «${w}»`]);
  for (const a of list('bannedArtists')) if (hay.includes(a)) out.push(['ban.artist', `артист «${a}»`]);
  for (const u of list('bannedUsers')) if (lower(item.requester) === u) out.push(['ban.user', `зритель ${u}`]);
  for (const d of list('bannedDomains')) if (hay.includes(d)) out.push(['ban.domain', `домен ${d}`]);

  // повтор: этот ролик уже играл недавно
  const seen = db.prepare(
    `SELECT COUNT(*) AS n FROM events
      WHERE tenant = ? AND kind = 'play' AND youtube_id = ? AND ts > ?`
  ).get(tenant, item.youtubeId, Date.now() - 3 * 3600e3);
  if (seen && seen.n > 0) out.push(['repeat.recent', `уже играл ${seen.n} раз(а) за 3 часа`]);

  // похожее название по своей же истории (BM25 по FTS5)
  if (title.length > 6) {
    try {
      const q = title.split(/[^\p{L}\p{N}]+/u).filter(t => t.length > 2).slice(0, 6)
        .map(t => t.replace(/["*]/g, '')).join(' OR ');
      if (q) {
        const sim = db.prepare(
          `SELECT COUNT(*) AS n FROM events_fts f
             JOIN events e ON e.id = f.rowid
            WHERE events_fts MATCH ? AND e.tenant = ? AND e.kind = 'play' AND e.ts > ?`
        ).get(q, tenant, Date.now() - 30 * 864e5);
        if (sim && sim.n > 0) out.push(['repeat.title', `похожее название в истории (${sim.n})`]);
      }
    } catch { /* FTS не любит странные запросы — правило просто не сработало */ }
  }

  const flood = db.prepare(
    `SELECT COUNT(*) AS n FROM events
      WHERE tenant = ? AND kind = 'order' AND requester = ? AND ts > ?`
  ).get(tenant, item.requester || '', Date.now() - 15 * 60e3);
  if (flood && flood.n >= 5) out.push(['requester.flood', `${flood.n} заказов за 15 минут`]);

  if (title && title === lower(item.youtubeId)) out.push(['title.empty', 'название не получено']);
  // В режиме YouTube iframe (yt-dlp отключён) сервер намеренно не получает
  // длительность. Это ограничение режима воспроизведения, а не риск контента;
  // не отправляем каждый обычный заказ модератору только из-за этого.
  if (!Number(item.duration) && process.env.SKIP_YTDLP !== '1')
    out.push(['duration.zero', 'длительность неизвестна']);
  return out;
}

// ---------- вердикт ----------
function judge(tenant, item, settings) {
  if (!enabled) return null;
  const fired = rules(tenant, item, settings);
  let score = 0;
  let hard = false;
  const reasons = [];
  for (const [key, why] of fired) {
    const w = weightOf(key);
    score += w;
    if (HARD.has(key)) hard = true;
    reasons.push({ rule: key, weight: Number(w.toFixed(2)), why });
  }
  const action = hard ? 'block' : score >= REVIEW_AT ? 'review' : 'allow';
  const verdict = { action, score: Number(score.toFixed(2)), reasons };
  log(tenant, 'verdict', {
    youtubeId: item.youtubeId, requester: item.requester,
    title: item.title, extra: verdict
  });
  return verdict;
}

// ---------- обучение на своих исходах ----------
// Правило сработало, но трек спокойно доиграл → правило перестраховалось.
// Правило молчало, а трек сняли/пропустили → правило недооценило риск.
function outcome(tenant, item, status) {
  if (!enabled || !item) return;
  const yt = item.youtubeId;
  if (status === 'done') {
    log(tenant, 'play', { youtubeId: yt, requester: item.requester, title: item.title });
  }
  const last = db.prepare(
    `SELECT extra FROM events WHERE tenant = ? AND kind = 'verdict' AND youtube_id = ?
      ORDER BY id DESC LIMIT 1`
  ).get(tenant, yt);
  if (!last || !last.extra) return;
  // Один вердикт — одно обучение: иначе finish() и cancelQueued() крутили бы
  // одни и те же веса дважды.
  if (learned.has(yt + '|' + last.id)) return;
  learned.add(yt + '|' + last.id);
  if (learned.size > 5000) learned.clear();
  let verdict = null;
  try { verdict = JSON.parse(last.extra); } catch { return; }
  const keys = (verdict.reasons || []).map(r => r.rule);
  if (!keys.length) return;
  const good = status === 'done';
  const bad = ['skipped', 'removed', 'failed', 'interrupted'].includes(status);
  // «cancelled» (отклонено модератором) — не сигнал: трек не играл и не провалился.
  if (!good && !bad) return;
  for (const k of keys) {
    if (HARD.has(k)) continue;             // жёсткие баны обучением не двигаем
    const w = weightOf(k);
    if (good) setWeight(k, w * LEARN_DOWN);
    else if (bad) setWeight(k, w * LEARN_UP);
  }
}

// ---------- «уши»: журнал чата ----------
// Сюда приходят сообщения, в которых риск-маркеры что-то нашли. Никаких
// действий: только запись, чтобы у владельца была история, а не догадки.
function chatEvent(tenant, { user, textHash, score, why }) {
  if (!enabled) return null;
  return log(tenant, 'chat-risk', {
    requester: user,
    title: String(textHash || '').slice(0, 200),
    extra: { score, why }
  });
}

function chatLog(tenant, limit = 40) {
  if (!enabled) return [];
  return db.prepare(
    `SELECT ts, requester, title, extra FROM events
      WHERE tenant = ? AND kind = 'chat-risk' ORDER BY id DESC LIMIT ?`
  ).all(tenant, Math.max(1, Math.min(200, Number(limit) || 40)))
    .map(r => {
      let extra = {};
      try { extra = JSON.parse(r.extra || '{}'); } catch {}
      return { ts: r.ts, user: r.requester, text: r.title, score: extra.score, why: extra.why };
    });
}

function stats(tenant) {  if (!enabled) return { enabled: false };
  const count = sql => db.prepare(sql).get(tenant).n;
  return {
    enabled: true,
    mode: 'shadow',
    events: count('SELECT COUNT(*) AS n FROM events WHERE tenant = ?'),
    orders: count("SELECT COUNT(*) AS n FROM events WHERE tenant = ? AND kind = 'order'"),
    plays: count("SELECT COUNT(*) AS n FROM events WHERE tenant = ? AND kind = 'play'"),
    verdicts: db.prepare(
      `SELECT json_extract(extra, '$.action') AS action, COUNT(*) AS n
         FROM events WHERE tenant = ? AND kind = 'verdict' GROUP BY action`
    ).all(tenant),
    weights: db.prepare('SELECT key, value, hits FROM weights ORDER BY key').all(),
    recent: db.prepare(
      `SELECT ts, title, extra FROM events WHERE tenant = ? AND kind = 'verdict'
        ORDER BY id DESC LIMIT 15`
    ).all(tenant).map(r => ({ ts: r.ts, title: r.title, ...(JSON.parse(r.extra || '{}')) }))
  };
}

// ---------- снимок знаний для KV ----------
// Журнал остаётся локальным файлом (в KV ему не место), а веса и счётчики —
// маленькие, их можно хранить рядом с остальным состоянием и переживать редеплой.
function snapshot() {
  if (!enabled) return null;
  return {
    at: Date.now(),
    weights: Object.fromEntries(
      db.prepare('SELECT key, value FROM weights').all().map(r => [r.key, Number(r.value.toFixed(3))])
    )
  };
}
function restore() {
  if (!enabled || !storeRef) return;
  const snap = storeRef.get('brain');
  if (!snap || !snap.weights) return;
  for (const [k, v] of Object.entries(snap.weights)) {
    if (DEFAULTS[k] === undefined || !Number.isFinite(Number(v))) continue;
    db.prepare('INSERT INTO weights(key, value, hits) VALUES (?, ?, 0) ON CONFLICT(key) DO UPDATE SET value = ?')
      .run(k, Number(v), Number(v));
  }
  console.log(`[brain] знания восстановлены из KV (${Object.keys(snap.weights).length} весов)`);
}

function prune() {
  if (!enabled) return;
  const max = db.prepare('SELECT MAX(id) AS m FROM events').get();
  if (!max || !max.m || max.m <= MAX_EVENTS) return;
  const cut = max.m - MAX_EVENTS;
  db.prepare('DELETE FROM events WHERE id <= ?').run(cut);
  try { db.prepare('INSERT INTO events_fts(events_fts) VALUES (?)').run('delete-all'); } catch {}
  dirty = true;
}

function save() {
  if (!enabled || !dirty || !storeRef) return;
  prune();
  const snap = snapshot();
  if (snap) { storeRef.set('brain', snap); dirty = false; }
}

function close() {
  try { if (db) db.close(); } catch {}
  db = null; enabled = false;
}

module.exports = {
  init, judge, outcome, stats, snapshot, restore, save, close, log,
  chatEvent, chatLog,
  get enabled() { return enabled; }, DB_FILE
};
