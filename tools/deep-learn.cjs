'use strict';
// Память локального бота проверки. Без внешних моделей и без «магии»: бот
// запоминает, что он решил по каждому ролику, и что потом сделал человек
// (одобрил или отклонил). Из этой статистики он учится двум вещам:
//   1. Каким каналам и каким типам роликов можно доверять больше.
//   2. Какие проверки для них можно пропускать, не теряя в безопасности.
//
// Файл маленький (десятки килобайт) и лежит рядом с остальными данными,
// поэтому переживает перезапуск агента.

const fs = require('fs');
const path = require('path');

const FILE = process.env.DEEP_LEARN_FILE || path.join(__dirname, '..', 'data', 'deep-learn.json');
const MAX_VIDEOS = 4000;
const MAX_FEEDBACK = 800;

const EMPTY = () => ({
  version: 1,
  updatedAt: 0,
  channels: {},
  kinds: {},
  videos: {},
  feedbackSeen: [],
  totals: { checks: 0, clean: 0, flagged: 0, approved: 0, rejected: 0, falseAlarm: 0, missed: 0 }
});

let state = load();
let dirty = false;

function load() {
  try {
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (!j || typeof j !== 'object') return EMPTY();
    const base = EMPTY();
    return {
      ...base, ...j,
      channels: j.channels && typeof j.channels === 'object' ? j.channels : {},
      kinds: j.kinds && typeof j.kinds === 'object' ? j.kinds : {},
      videos: j.videos && typeof j.videos === 'object' ? j.videos : {},
      feedbackSeen: Array.isArray(j.feedbackSeen) ? j.feedbackSeen : [],
      totals: { ...base.totals, ...(j.totals || {}) }
    };
  } catch { return EMPTY(); }
}

function save() {
  if (!dirty) return;
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(state, null, 2));
    dirty = false;
  } catch {}
}

function channelKey(name) {
  return String(name || '').replace(/\s*-\s*Topic$/i, '').trim().toLowerCase().slice(0, 80);
}

function bump(bucket, key, field, by = 1) {
  bucket[key] = bucket[key] || {};
  bucket[key][field] = Number(bucket[key][field] || 0) + by;
  bucket[key].lastAt = Date.now();
  return bucket[key];
}

// Запись итога проверки. Профиль важен: именно по нему потом считается,
// какие типы роликов у канала обычно чистые.
function record({ youtubeId, channel, profile, verdict, reasons } = {}) {
  if (!youtubeId) return null;
  const ck = channelKey(channel);
  const kind = (profile && profile.kind) || 'unknown';
  state.totals.checks += 1;
  if (verdict === 'CLEAN') state.totals.clean += 1; else state.totals.flagged += 1;
  if (ck) {
    const c = bump(state.channels, ck, 'checks');
    if (verdict === 'CLEAN') c.clean = Number(c.clean || 0) + 1;
    else c.flagged = Number(c.flagged || 0) + 1;
    if (profile) {
      if (profile.isMusic) c.music = Number(c.music || 0) + 1;
      c.kinds = c.kinds || {};
      c.kinds[kind] = Number(c.kinds[kind] || 0) + 1;
    }
    c.lastVerdict = verdict || '';
  }
  bump(state.kinds, kind, verdict === 'CLEAN' ? 'clean' : 'flagged');
  state.videos[youtubeId] = {
    at: Date.now(),
    channel: ck,
    kind,
    music: !!(profile && profile.isMusic),
    verdict: verdict || '',
    reasons: Array.isArray(reasons) ? reasons.slice(0, 6) : []
  };
  const ids = Object.keys(state.videos);
  if (ids.length > MAX_VIDEOS) {
    ids.sort((a, b) => (state.videos[a].at || 0) - (state.videos[b].at || 0));
    for (const id of ids.slice(0, ids.length - MAX_VIDEOS)) delete state.videos[id];
  }
  state.updatedAt = Date.now();
  dirty = true;
  save();
  return state.videos[youtubeId];
}

// Обратная связь от человека. Сюда приходят решения «одобрить/отклонить»
// из панели: если бот зря пометил трек — канал получает плюс к доверию,
// если пропустил плохой — минус.
function applyFeedback(entries) {
  const list = Array.isArray(entries) ? entries : [];
  let learned = 0;
  for (const e of list) {
    if (!e || !e.youtubeId || !e.action) continue;
    const key = String(e.key || `${e.youtubeId}:${e.action}:${e.at || 0}`);
    if (state.feedbackSeen.includes(key)) continue;
    state.feedbackSeen.push(key);
    const v = state.videos[e.youtubeId] || {};
    const ck = channelKey(e.channel || v.channel || '');
    const prev = String(e.previous || v.verdict || '').toUpperCase();
    const good = String(e.action) === 'approve';
    if (good) state.totals.approved += 1; else state.totals.rejected += 1;
    if (ck) {
      const c = bump(state.channels, ck, 'feedback');
      if (good && prev === 'FLAGGED') { c.falseAlarm = Number(c.falseAlarm || 0) + 1; state.totals.falseAlarm += 1; }
      else if (!good && prev === 'CLEAN') { c.missed = Number(c.missed || 0) + 1; state.totals.missed += 1; }
      else if (good) c.approved = Number(c.approved || 0) + 1;
      else c.rejected = Number(c.rejected || 0) + 1;
      c.lastFeedback = good ? 'approve' : 'reject';
    }
    state.videos[e.youtubeId] = {
      ...v,
      human: good ? 'approve' : 'reject',
      humanAt: e.at || Date.now(),
      verdict: prev || v.verdict || ''
    };
    learned += 1;
  }
  if (state.feedbackSeen.length > MAX_FEEDBACK) {
    state.feedbackSeen = state.feedbackSeen.slice(-MAX_FEEDBACK);
  }
  if (learned) { dirty = true; save(); }
  return learned;
}

// Доверие каналу: много чистых проверок и мало «бот ошибся». Высокое доверие
// разрешает пропускать необязательные шаги, но НЕ отменяет глаза и не снимает
// уже найденные флаги.
function trustOf(channel) {
  const c = state.channels[channelKey(channel)];
  if (!c) return { score: 0, level: 'new', skipWeb: false, trusted: false };
  const checks = Number(c.checks || 0);
  const clean = Number(c.clean || 0);
  const flagged = Number(c.flagged || 0);
  const falseAlarm = Number(c.falseAlarm || 0);
  const missed = Number(c.missed || 0);
  const score = checks ? (clean - flagged * 0.5 - falseAlarm * 0.25 - missed * 1.5) / checks : 0;
  return {
    score: Number(score.toFixed(2)),
    level: checks < 3 ? 'new' : score >= 0.6 ? 'high' : score >= 0.2 ? 'medium' : 'low',
    skipWeb: checks >= 6 && clean >= 5 && missed === 0 && score >= 0.6,
    trusted: checks >= 4 && score >= 0.6 && missed === 0
  };
}

// Итоговое решение по шагам. Безопасность важнее скорости: сомнительные
// ролики и каналы с промахами проверяются полностью.
function shouldSkipEars({ profile, channel, flags } = {}) {
  if (profile && profile.needsEars === false) return { skip: true, why: 'в ролике нет вокала' };
  const strong = flags && Object.keys(flags).some(c => c !== 'profanity');
  if (strong) return { skip: false };
  return { skip: false };
}

function stats() {
  return {
    file: FILE,
    updatedAt: state.updatedAt,
    totals: state.totals,
    channels: Object.keys(state.channels).length,
    kinds: Object.keys(state.kinds).length,
    videos: Object.keys(state.videos).length,
    topKinds: Object.entries(state.kinds)
      .sort((a, b) => (b[1].clean + b[1].flagged) - (a[1].clean + a[1].flagged))
      .slice(0, 6)
      .map(([k, v]) => `${k}: ${v.clean || 0}/${v.flagged || 0}`)
  };
}

function snapshot() {
  return JSON.parse(JSON.stringify({
    updatedAt: state.updatedAt,
    totals: state.totals,
    channels: state.channels,
    kinds: state.kinds
  }));
}

// Раз в проверку отмечаем время — файл должен быть понятен человеку.
module.exports = { record, applyFeedback, trustOf, shouldSkipEars, stats, snapshot, FILE };
