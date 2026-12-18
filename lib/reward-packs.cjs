// Рандом-награды: пачки ассетов стримера, привязанные к награде Twitch.
// Один канал = один владелец = свой список пачек. Зритель только выкупает.
// Идентификатор выкупа (reward.id/title) приходит из EventSub — здесь нет
// сетевых вызовов, только состояние и чистый выбор случайного элемента.
'use strict';

const crypto = require('crypto');
const store = require('./store-cloud');

const SECTION = 'rewardPacks';
const MAX_PACKS = 50;
const MAX_ITEMS = 200;
const MAX_TITLE = 120;
const KINDS = new Set(['image', 'gif', 'video']);
const EXT = '(?:png|jpe?g|webp|gif|avif|mp4|webm|mp3|m4a|ogg|wav)';
// После рестарта сервера последний выбранный элемент можно забыть: важнее
// не повторяться в рамках одной очереди выкупов, чем хранить это в KV.
const lastPick = new Map();

const isObj = x => !!x && typeof x === 'object' && !Array.isArray(x);
const str = (v, max = MAX_TITLE) => String(v == null ? '' : v).trim().slice(0, max);
const newId = () => crypto.randomBytes(8).toString('hex');

// В пачку кладём только то, что безопасно отдать в <img>/<video>/<audio>:
// свой постоянный адрес /packs/custom/... или внешний https безauth.
function safeAssetUrl(raw) {
  const s = String(raw || '').trim();
  if (new RegExp(`^/packs/custom/[a-f0-9]{64}\\.${EXT}$`, 'i').test(s)) return s;
  try {
    const u = new URL(s);
    if (u.protocol === 'https:' && !u.username && !u.password) return s;
  } catch { /* не URL */ }
  return '';
}

function normalizeItem(raw) {
  if (!isObj(raw)) return null;
  const kind = KINDS.has(String(raw.kind || '').toLowerCase())
    ? String(raw.kind).toLowerCase() : 'image';
  const url = safeAssetUrl(raw.url);
  if (!url) return null;
  // У видео уже есть свой звук: отдельная дорожка ему не нужна.
  const audioUrl = kind === 'video' ? '' : safeAssetUrl(raw.audioUrl);
  const duration = Math.max(0, Math.min(3600, Math.round(Number(raw.duration) || 0)));
  return {
    id: str(raw.id, 64) || newId(),
    kind, url, audioUrl, duration,
    name: str(raw.name, MAX_TITLE)
  };
}

function normalizePack(raw) {
  if (!isObj(raw)) return null;
  const items = Array.isArray(raw.items)
    ? raw.items.map(normalizeItem).filter(Boolean).slice(0, MAX_ITEMS) : [];
  return {
    id: str(raw.id, 64) || newId(),
    name: str(raw.name, MAX_TITLE) || 'Пачка',
    rewardId: str(raw.rewardId, 120),
    rewardTitle: str(raw.rewardTitle, MAX_TITLE),
    enabled: raw.enabled !== false,
    items,
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now()
  };
}

function all() {
  const v = store.get(SECTION);
  return isObj(v) ? v : {};
}
function save(key, packs) {
  const root = all();
  root[String(key || '')] = { packs };
  store.set(SECTION, root);
}
function list(key) {
  const raw = all()[String(key || '')];
  if (!isObj(raw) || !Array.isArray(raw.packs)) return [];
  return raw.packs.map(normalizePack).filter(Boolean);
}
function get(key, id) {
  const want = String(id || '');
  return list(key).find(p => p.id === want) || null;
}
function upsert(key, patch) {
  const packs = list(key);
  const old = patch && patch.id ? packs.find(p => p.id === String(patch.id)) : null;
  const next = normalizePack({
    ...(old || {}),
    ...(isObj(patch) ? patch : {}),
    id: old ? old.id : newId(),
    createdAt: old ? old.createdAt : Date.now(),
    updatedAt: Date.now()
  });
  if (!next) return null;
  if (old) packs[packs.indexOf(old)] = next;
  else {
    if (packs.length >= MAX_PACKS) throw Object.assign(new Error('Слишком много пачек'), { status: 409 });
    packs.push(next);
  }
  save(key, packs);
  return next;
}
function remove(key, id) {
  const packs = list(key);
  const next = packs.filter(p => p.id !== String(id || ''));
  if (next.length === packs.length) return false;
  save(key, next);
  return true;
}
function addItem(key, packId, raw) {
  const packs = list(key);
  const pack = packs.find(p => p.id === String(packId || ''));
  if (!pack) return null;
  const item = normalizeItem(raw);
  if (!item) return null;
  if (pack.items.length >= MAX_ITEMS)
    throw Object.assign(new Error(`В пачке максимум ${MAX_ITEMS} файлов`), { status: 409 });
  pack.items.push(item);
  pack.updatedAt = Date.now();
  save(key, packs);
  return { pack, item };
}
function removeItem(key, packId, itemId) {
  const packs = list(key);
  const pack = packs.find(p => p.id === String(packId || ''));
  if (!pack) return null;
  const next = pack.items.filter(i => i.id !== String(itemId || ''));
  if (next.length === pack.items.length) return null;
  pack.items = next;
  pack.updatedAt = Date.now();
  save(key, packs);
  return pack;
}

// Точное совпадение id награды или названия. Пустые поля не совпадают:
// иначе одна незаполненная пачка перехватила бы все выкупы канала.
function findByReward(key, { id, title } = {}) {
  const rid = str(id, 120);
  const rname = str(title, MAX_TITLE).toLowerCase();
  if (!rid && !rname) return null;
  return list(key).find(p => p.enabled && (
    (rid && p.rewardId && p.rewardId === rid) ||
    (rname && p.rewardTitle && p.rewardTitle.toLowerCase() === rname)
  )) || null;
}

// Равномерный выбор без мгновенного повтора: 50 картинок не должны выдавать
// две одинаковые подряд, но запрещать повтор вообще было бы нечестно.
function pick(pack) {
  const items = pack && Array.isArray(pack.items) ? pack.items.filter(Boolean) : [];
  if (!items.length) return null;
  const pid = String(pack.id || '');
  const prev = lastPick.get(pid);
  const pool = items.length > 1 && prev
    ? items.filter(i => i.id !== prev) : items;
  const chosen = pool[crypto.randomInt(pool.length)] || items[0];
  if (pid) {
    lastPick.set(pid, chosen.id);
    if (lastPick.size > 1000) lastPick.clear();
  }
  return chosen;
}

module.exports = {
  safeAssetUrl, normalizePack, normalizeItem, list, get, upsert, remove,
  addItem, removeItem, findByReward, pick, MAX_PACKS, MAX_ITEMS
};
