// Giveaways for Twitch channels. State lives in the shared store so it
// survives deploys; one active giveaway per channel, plus a short history.
'use strict';

const store = require('./store-cloud');
const HISTORY_MAX = 30;
const ENTRY_COOLDOWN_MS = 5000;

function all() {
  const cur = store.get('giveaways', null);
  if (!cur || typeof cur !== 'object') return { active: {}, history: {} };
  cur.active = cur.active || {};
  cur.history = cur.history || {};
  return cur;
}
function save(g) { store.set('giveaways', g); }
function activeOf(channelKey) { return all().active[String(channelKey)] || null; }
function historyOf(channelKey) { return all().history[String(channelKey)] || []; }

function start(channelKey, { prize, durationSec = 120, minRole = 'all', keyword = '!giveaway', createdBy = '' } = {}) {
  const g = all();
  const key = String(channelKey);
  const now = Date.now();
  const cleanPrize = String(prize || '').trim().slice(0, 120) || 'приз';
  const sec = Math.max(30, Math.min(24 * 3600, Math.round(Number(durationSec) || 120)));
  g.active[key] = {
    id: 'ga_' + now.toString(36),
    prize: cleanPrize,
    keyword: String(keyword || '!giveaway').trim().slice(0, 24),
    minRole: ['all', 'sub', 'vip', 'mod'].includes(minRole) ? minRole : 'all',
    endsAt: now + sec * 1000,
    createdBy: String(createdBy || '').slice(0, 40),
    entries: {}
  };
  save(g);
  return g.active[key];
}
function enter(channelKey, user, roleRank = 0) {
  const g = all();
  const key = String(channelKey);
  const cur = g.active[key];
  if (!cur || Date.now() >= cur.endsAt) return { ok: false, why: 'no-active' };
  const minRank = { all: 0, sub: 2, vip: 3, mod: 4 }[cur.minRole] || 0;
  if (roleRank < minRank) return { ok: false, why: 'role' };
  const who = String(user || '').trim().toLowerCase();
  if (!who) return { ok: false, why: 'empty' };
  if (cur.entries[who]) return { ok: false, why: 'already', entries: Object.keys(cur.entries).length };
  cur.entries[who] = Date.now();
  save(g);
  return { ok: true, entries: Object.keys(cur.entries).length };
}
function stop(channelKey, draw = true) {
  const g = all();
  const key = String(channelKey);
  const cur = g.active[key];
  if (!cur) return { ok: false, why: 'no-active' };
  delete g.active[key];
  const list = Object.keys(cur.entries || {});
  let winner = null;
  if (draw && list.length) winner = list[Math.floor(Math.random() * list.length)];
  const rec = {
    id: cur.id, prize: cur.prize, at: Date.now(), startedBy: cur.createdBy,
    entries: list.length, winner
  };
  const h = Array.isArray(g.history[key]) ? g.history[key] : [];
  h.push(rec);
  g.history[key] = h.slice(-HISTORY_MAX);
  save(g);
  return { ok: true, winner, entries: list.length, prize: cur.prize, record: rec };
}
function expireIfNeeded(channelKey) {
  const cur = activeOf(channelKey);
  if (cur && Date.now() >= cur.endsAt) return stop(channelKey, true);
  return null;
}

module.exports = { all, activeOf, historyOf, start, enter, stop, expireIfNeeded, ENTRY_COOLDOWN_MS };
