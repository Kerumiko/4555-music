'use strict';
// Админский монитор зрителей: раз в минуту спрашиваем у Helix, кто сейчас в
// чате каждого подключённого канала, и запоминаем, кто и когда появился.
// Храним только публичные логины Twitch, без IP и личных данных. Доступ к
// данным — только через админские маршруты владельца сайта.
const store = require('./store-cloud');

const SECTION = 'chatWatch';
const SCOPE = 'moderator:read:chatters';
const POLL_MS = Math.max(15000, Number(process.env.CHAT_WATCH_POLL_MS) || 60000);
const MAX_SEEN = 1200;
const MAX_JOINS = 300;
const MAX_DETAIL = 500;
const TTL = 7 * 24 * 60 * 60 * 1000;
const PAGE_LIMIT = 3;

let timer = null;
let running = false;

const keyOf = v => String(v || '').trim().toLowerCase();

// Боты сторонних сервисов (StreamElements, Tune2Live, ByteMate, RoBro и т.п.)
// не являются зрителями: в мониторе они только накручивают счётчики.
// Список логинов и общий шаблон «...bot» — чтобы чужие боты не попадали в монитор.
const BOT_LOGINS = new Set([
  'streamelements', 'tune2livebot', 'quantum075bot', 'bytemate', 'robro',
  'qa_moderation', 'nightbot', 'moobot', 'wizebot', 'fossabot', 'streamlabs',
  'streamlabscloudbot', 'sery_bot', 'commanderroot', 'mixitupbot', 'streamerbot',
  'pretzelrocks', 'soundalerts', 'kofistreambot', 'own3d', 'own3dpro', 'creatisbot',
  'lurxx', 'anotherttvviewer', 'electricallongboard', 'floppy_sheep', 'ajvazi',
  'unlock_cheers', 'cheersbot', 'botrix', 'botrixoficial', 'streamelementsbot'
]);
function isBotLogin(login) {
  const l = keyOf(login);
  if (!l) return false;
  return BOT_LOGINS.has(l) || /(?:^|_)[a-z0-9]*bot$/.test(l);
}
function db() {
  const all = store.get(SECTION, {});
  return all && typeof all === 'object' && !Array.isArray(all) ? all : {};
}

// Чистая функция: обновляет запись канала списком людей, который вернул Helix.
// Возвращает число впервые появившихся.
function applySnapshot(rec, users, now = Date.now()) {
  if (!rec || typeof rec !== 'object') return 0;
  const seen = rec.seen && typeof rec.seen === 'object' ? rec.seen : (rec.seen = {});
  const present = [];
  const presentSet = new Set();
  let joined = 0;
  for (const u of (Array.isArray(users) ? users : [])) {
    const login = keyOf(u && u.user_login);
    if (!login || presentSet.has(login) || isBotLogin(login)) continue;
    presentSet.add(login);
    present.push(login);
    const cur = seen[login];
    if (!cur) {
      seen[login] = {
        name: String((u && u.user_name) || login).slice(0, 64),
        id: String((u && u.user_id) || ''),
        first: now, last: now
      };
      joined++;
    } else {
      cur.last = now;
      if (u && u.user_name) cur.name = String(u.user_name).slice(0, 64);
      if (u && u.user_id && !cur.id) cur.id = String(u.user_id);
    }
  }
  rec.present = present;
  rec.lastPoll = now;
  rec.error = '';
  rec.joins = Array.isArray(rec.joins) ? rec.joins : [];
  rec.joins = (Array.isArray(rec.joins) ? rec.joins : []).filter(j => j && !isBotLogin(j.name));
  // Держим только свежих зрителей и короткую историю приходов; ботов убираем.
  for (const [login, v] of Object.entries(seen)) {
    if (!v || !Number(v.last) || now - v.last > TTL || isBotLogin(login)) delete seen[login];
  }
  let extra = Object.keys(seen).length - MAX_SEEN;
  if (extra > 0) {
    for (const [login, v] of Object.entries(seen).sort((a, b) => (a[1].last || 0) - (b[1].last || 0))) {
      if (extra <= 0) break;
      delete seen[login];
      extra--;
    }
  }
  rec.joins = rec.joins.slice(0, MAX_JOINS);
  return joined;
}

// Добавить имена в историю приходов отдельно (applySnapshot считает их сам).
function recordJoins(rec, names, now = Date.now()) {
  if (!rec || !names || !names.length) return;
  rec.joins = Array.isArray(rec.joins) ? rec.joins : [];
  for (const name of names) {
    if (isBotLogin(name)) continue;
    rec.joins.unshift({ name: String(name).slice(0, 64), at: now });
  }
  rec.joins = rec.joins.slice(0, MAX_JOINS);
}

// Аватары берём у Helix (/users) и кешируем в записи зрителя: один запрос на
// пачку до 100 id. Повторно не спрашиваем неделю, чтобы не жечь лимиты.
const AVATAR_TTL = 7 * 24 * 60 * 60 * 1000;
const AVATAR_BATCH = 100;
const AVATAR_MAX_BATCHES = 6;

async function fillAvatars(twitch, channel, rec, now = Date.now()) {
  const wanted = new Map();
  for (const [login, v] of Object.entries(rec.seen || {})) {
    if (!v || !v.id) continue;
    if (v.avatar && v.avAt && now - v.avAt < AVATAR_TTL) continue;
    if (!wanted.has(v.id)) wanted.set(v.id, []);
    wanted.get(v.id).push(login);
  }
  const ids = [...wanted.keys()];
  if (!ids.length) return 0;
  let updated = 0;
  const max = AVATAR_BATCH * AVATAR_MAX_BATCHES;
  for (let i = 0; i < ids.length && i < max; i += AVATAR_BATCH) {
    const part = ids.slice(i, i + AVATAR_BATCH);
    let r;
    try {
      r = await twitch.api(channel.userKey,
        '/users?' + part.map(id => 'id=' + encodeURIComponent(id)).join('&'));
    } catch { continue; }
    if (!r) break;
    if (!r.ok) {
      // 401/429 — дальше только спамим; попробуем на следующем опросе.
      if (r.status === 401 || r.status === 429) break;
      continue;
    }
    let j;
    try { j = await r.json(); } catch { continue; }
    for (const u of (Array.isArray(j.data) ? j.data : [])) {
      const login = keyOf(u && u.login);
      const v = login && rec.seen[login];
      if (!v) continue;
      v.avatar = String(u.profile_image_url || '');
      v.avAt = now;
      if (u.display_name) v.name = String(u.display_name).slice(0, 64);
      updated++;
    }
  }
  return updated;
}

// Чистка «только ушедших»: оставляем всех, кто сейчас в чате (rec.present),
// историю приходов сбрасываем. Возвращает число удалённых записей.
function pruneAbsent(rec) {
  if (!rec || typeof rec !== 'object') return 0;
  const present = new Set(Array.isArray(rec.present) ? rec.present : []);
  const seen = rec.seen && typeof rec.seen === 'object' ? rec.seen : {};
  let removed = 0;
  for (const who of Object.keys(seen)) {
    if (!present.has(who)) { delete seen[who]; removed++; }
  }
  rec.seen = seen;
  rec.joins = [];
  return removed;
}

async function pollOne(twitch, channel) {
  const t = channel.twitch || {};
  if (!Array.isArray(t.scopes) || !t.scopes.includes(SCOPE))
    return { status: 'auth' };
  if (!t.broadcasterId) return { status: 'noid' };
  const users = [];
  let live = { on: false, viewers: 0, title: '', startedAt: 0 };
  // Список чата — это НЕ число зрителей трансляции: в чате могут быть боты,
  // а зритель с закрытым чатом в нём не появится. Настоящее число даёт
  // Helix /streams, поэтому показываем оба значения раздельно.
  try {
    const sr = await twitch.api(channel.userKey, '/streams?user_login=' + encodeURIComponent(String(t.login || '')));
    if (sr && sr.ok) {
      const sj = await sr.json();
      const s = Array.isArray(sj.data) ? sj.data[0] : null;
      if (s) live = { on: true, viewers: Number(s.viewer_count) || 0, title: String(s.title || '').slice(0, 120), startedAt: s.started_at || '' };
    }
  } catch (e) { /* опрос стрима не должен ломать монитор чата */ }
  let after = '';
  for (let page = 0; page < PAGE_LIMIT; page++) {
    const q = new URLSearchParams({
      broadcaster_id: String(t.broadcasterId),
      moderator_id: String(t.broadcasterId),
      first: '1000'
    });
    if (after) q.set('after', after);
    const r = await twitch.api(channel.userKey, '/chat/chatters?' + q.toString());
    if (!r) return { status: 'auth' };
    if (r.status === 401 || r.status === 403) return { status: 'auth' };
    if (!r.ok) return { status: 'error', error: 'HTTP ' + r.status };
    let j;
    try { j = await r.json(); } catch { return { status: 'error', error: 'bad JSON' }; }
    users.push(...(Array.isArray(j.data) ? j.data : []));
    after = j.cursor || '';
    if (!after || users.length >= 3000) break;
  }
  return { users, live };
}

async function tick(twitch) {
  if (running) return;
  running = true;
  try {
    const all = db();
    let changed = false;
    for (const channel of twitch.channels()) {
      const login = keyOf(channel.twitch && channel.twitch.login);
      if (!login) continue;
      const rec = all[login] || (all[login] = { login, seen: {}, joins: [], present: [], lastPoll: 0 });
      let result;
      try { result = await pollOne(twitch, channel); }
      catch (e) { result = { status: 'error', error: e.message }; }
      if (result.status) {
        rec.lastPoll = Date.now();
        rec.error = result.status === 'auth' ? 'нужна переавторизация канала' : String(result.error || result.status);
        changed = true;
        continue;
      }
      if (result.live) rec.live = result.live;
      const before = new Set(Object.keys(rec.seen || {}));
      const newNames = applySnapshot(rec, result.users);
      const joinedNames = newNames ? Object.keys(rec.seen).filter(n => !before.has(n)) : [];
      recordJoins(rec, joinedNames);
      // Аватары догружаем без падения всего опроса: монитор важнее картинок.
      try { await fillAvatars(twitch, channel, rec); } catch { /* ignore */ }
      changed = true;
    }
    if (changed) store.set(SECTION, all);
  } finally {
    running = false;
  }
}

function start(twitch) {
  if (timer) return;
  tick(twitch).catch(e => console.error('[chat-watch] старт:', e.message));
  timer = setInterval(() => tick(twitch).catch(e => console.error('[chat-watch]:', e.message)), POLL_MS);
  if (timer.unref) timer.unref();
}

function summary() {
  const channels = Object.entries(db()).map(([login, rec]) => ({
    login: rec.login || login,
    lastPoll: rec.lastPoll || 0,
    error: rec.error || '',
    total: Object.keys(rec.seen || {}).length,
    present: Array.isArray(rec.present) ? rec.present.length : 0,
    live: rec.live || { on: false, viewers: 0, title: '', startedAt: '' },
    joinedToday: (rec.joins || []).filter(j => Date.now() - j.at < 24 * 60 * 60 * 1000).length
  })).sort((a, b) => String(a.login).localeCompare(String(b.login)));
  return { channels, pollMs: POLL_MS, scope: SCOPE };
}

function detail(login, limit = MAX_DETAIL) {
  const rec = db()[keyOf(login)];
  if (!rec) return { login: keyOf(login), viewers: [], joins: [], lastPoll: 0, error: '' };
  const present = new Set(rec.present || []);
  const viewers = Object.entries(rec.seen || {})
    .filter(([who]) => !isBotLogin(who))
    .map(([who, v]) => ({
      name: v.name || who, login: who, first: v.first, last: v.last,
      avatar: v.avatar || '', here: present.has(who)
    }))
    .sort((a, b) => b.first - a.first)
    .slice(0, Math.max(1, Math.min(MAX_DETAIL, Number(limit) || MAX_DETAIL)));
  return {
    login: rec.login || keyOf(login),
    lastPoll: rec.lastPoll || 0,
    error: rec.error || '',
    live: rec.live || { on: false, viewers: 0, title: '', startedAt: '' },
    viewers,
    joins: (rec.joins || []).filter(j => j && !isBotLogin(j.name)).slice(0, 100)
  };
}

function clear(login) {
  const all = db();
  if (login) {
    const rec = all[keyOf(login)];
    if (rec) pruneAbsent(rec);
  } else {
    for (const rec of Object.values(all)) pruneAbsent(rec);
  }
  store.set(SECTION, all);
}

module.exports = {
  start, tick, summary, detail, clear, applySnapshot, recordJoins, pruneAbsent, fillAvatars, isBotLogin, BOT_LOGINS, SCOPE
};
