// Заказы за баллы Twitch (перенесено из TEST/server.js: EventSub + Helix rewards).
// Работает отдельно от плеера: только добавляет треки в очередь через addTrack().
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { addTrack, ytId } = require('./queue');
const { resolveQuery } = require('./resolve');

const API = 'https://api.twitch.tv/helix';
const EVENTSUB_WS = 'wss://eventsub.wss.twitch.tv/ws';
const EVENT_TYPE = 'channel.channel_points_custom_reward_redemption.add';
const SECRETS_FILE = path.join(__dirname, '..', 'data', 'secrets.json');
const SETTINGS_FILE = path.join(__dirname, '..', 'data', 'settings.json');

let settingsHook = null;
let ws = null;
let reconnectTimer = null;
let keepaliveTimer = null;
let keepaliveSeconds = 10;
let subscribedSessionId = '';
let connected = false;
const rate = new Map();

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(obj, null, 2));
  fs.renameSync(file + '.tmp', file);
}
function secrets() {
  const file = readJson(SECRETS_FILE, { twitch: {} }).twitch || {};
  // На Render нет data/secrets.json — токены приходят из env.
  const fromEnv = {
    clientId: process.env.TW_REWARD_CLIENT_ID,
    clientSecret: process.env.TW_REWARD_CLIENT_SECRET,
    userAccessToken: process.env.TW_REWARD_ACCESS_TOKEN,
    userRefreshToken: process.env.TW_REWARD_REFRESH_TOKEN
  };
  const merged = { ...file };
  for (const [k, v] of Object.entries(fromEnv)) if (v) merged[k] = v;
  return { twitch: merged };
}
function saveSecrets(s) {
  const cur = secrets();
  writeJson(SECRETS_FILE, { ...cur, twitch: { ...(cur.twitch || {}), ...s } });
}
function rewardSettings() {
  const s = readJson(SETTINGS_FILE, {});
  return {
    title: String(s.rewardName || 'Заказать музыку').trim() || 'Заказать музыку',
    cost: Math.max(1, Number(s.rewardCost) || 1)
  };
}

const hdr = token => ({
  'Client-Id': secrets().twitch.clientId || process.env.TWITCH_CLIENT_ID || '',
  Authorization: `Bearer ${token || ''}`
});

async function refreshToken() {
  const t = secrets().twitch;
  if (!t.clientId || !t.clientSecret || !t.userRefreshToken) return false;
  const r = await fetch('https://id.twitch.tv/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: t.clientId, client_secret: t.clientSecret,
      grant_type: 'refresh_token', refresh_token: t.userRefreshToken
    })
  });
  if (!r.ok) { console.error('[twitch] refresh:', r.status, await r.text()); return false; }
  const j = await r.json();
  saveSecrets({
    userAccessToken: j.access_token,
    userRefreshToken: j.refresh_token || t.userRefreshToken,
    tokenExpiresAt: Date.now() + (Number(j.expires_in) || 0) * 1000
  });
  return true;
}

async function api(pathname, opts = {}) {
  let token = secrets().twitch.userAccessToken;
  if (!token) return null;
  const run = t => fetch(`${API}${pathname}`, { ...opts, headers: { ...hdr(t), ...(opts.headers || {}) } });
  let r = await run(token);
  if (r.status === 401 && await refreshToken()) {
    token = secrets().twitch.userAccessToken;
    r = await run(token);
  }
  return r;
}

async function ensureBroadcaster() {
  if (secrets().twitch.broadcasterId) return true;
  const r = await api('/users');
  if (!r || !r.ok) { console.warn('[twitch] не удалось получить broadcaster_id:', r && r.status); return false; }
  const u = (await r.json()).data?.[0];
  if (!u) return false;
  saveSecrets({ broadcasterId: String(u.id) });
  return true;
}

const REWARD_PROMPT = 'Вставь ссылку на YouTube';
async function ensureReward() {
  const t = secrets().twitch;
  if (!t.userAccessToken || !t.broadcasterId) return null;
  const { title, cost } = rewardSettings();
  const base = `/channel_points/custom_rewards?broadcaster_id=${encodeURIComponent(t.broadcasterId)}`;
  const r = await api(base);
  if (!r || !r.ok) throw new Error(`не удалось получить награды: ${r && r.status}`);
  const list = (await r.json()).data || [];
  const found = list.find(x => x.id === t.rewardId) ||
    list.find(x => String(x.title || '').toLowerCase() === title.toLowerCase());

  if (found) {
    saveSecrets({ rewardId: found.id, rewardTitle: found.title });
    const needPatch = found.title !== title || found.prompt !== REWARD_PROMPT || found.is_enabled === false;
    if (needPatch) {
      const p = await api(`${base}&id=${encodeURIComponent(found.id)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, prompt: REWARD_PROMPT, is_enabled: true, is_user_input_required: true })
      });
      if (p && p.ok) {
        const up = (await p.json()).data?.[0];
        if (up) saveSecrets({ rewardTitle: up.title });
      } else console.error('[twitch] не удалось обновить награду:', p && p.status);
    }
    return found;
  }

  const c = await api(base, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title, cost, prompt: REWARD_PROMPT,
      is_enabled: true, is_user_input_required: true, background_color: '#9146FF'
    })
  });
  if (!c || !c.ok) throw new Error(`не удалось создать награду: ${c && c.status} ${c ? await c.text() : ''}`);
  const created = (await c.json()).data?.[0];
  if (created) saveSecrets({ rewardId: created.id, rewardTitle: created.title });
  return created;
}

async function setRedemptionStatus(id, rewardId, status) {
  const t = secrets().twitch;
  if (!id || !rewardId || !t.broadcasterId) return false;
  try {
    const r = await api(
      `/channel_points/custom_reward_redemptions/status?broadcaster_id=${encodeURIComponent(t.broadcasterId)}` +
      `&reward_id=${encodeURIComponent(rewardId)}&id=${encodeURIComponent(id)}`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status }) }
    );
    return !!r && r.ok;
  } catch (e) { console.error('[twitch] статус выкупа:', e.message); return false; }
}

async function subscribe(sessionId) {
  const t = secrets().twitch;
  const r = await api('/eventsub/subscriptions');
  if (r && r.ok) {
    const list = (await r.json()).data || [];
    // Чистим старые подписки от прошлых сессий/других наград, иначе после
    // каждого рестарта их становится всё больше и выкупы приходят дважды.
    for (const s of list.filter(s => s.type === EVENT_TYPE &&
      (s.status !== 'enabled' || s.condition?.reward_id !== t.rewardId))) {
      try { await api(`/eventsub/subscriptions?id=${encodeURIComponent(s.id)}`, { method: 'DELETE' }); } catch {}
    }
    if (list.some(s => s.type === EVENT_TYPE && s.status === 'enabled' &&
      s.transport?.session_id === sessionId && s.condition?.reward_id === t.rewardId)) return;
  }
  const body = {
    type: EVENT_TYPE, version: '1',
    condition: {
      broadcaster_user_id: t.broadcasterId,
      ...(t.rewardId ? { reward_id: t.rewardId } : {})
    },
    transport: { method: 'websocket', session_id: sessionId }
  };
  const s = await api('/eventsub/subscriptions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  if (!s || !s.ok) console.error('[twitch] EventSub subscribe:', s && s.status, s ? await s.text() : '');
  else console.log('[twitch] EventSub: подписка на выкупы оформлена');
}

function armKeepalive() {
  clearTimeout(keepaliveTimer);
  keepaliveTimer = setTimeout(() => {
    console.warn('[twitch] EventSub keepalive timeout, переподключаюсь');
    try { ws?.close(); } catch {}
  }, Math.max(10, keepaliveSeconds) * 1000 + 3000);
}

// Выкуп остаётся UNHANDLED, пока трек реально не начнётся. Если трек
// сорвался — баллы возвращаются через CANCELED, зритель не теряет их зря.
const redemptions = new Map();
function registerRedemption(itemId, redemptionId, rewardId) {
  if (!itemId || !redemptionId) return;
  redemptions.set(itemId, { id: redemptionId, rewardId, at: Date.now() });
  for (const [id, r] of redemptions) if (Date.now() - r.at > 24 * 3600e3) redemptions.delete(id);
}
async function resolveRedemption(itemId, status) {
  const r = redemptions.get(itemId);
  if (!r) return;
  redemptions.delete(itemId);
  await setRedemptionStatus(r.id, r.rewardId, status);
}
const onTrackStarted = id => resolveRedemption(id, 'FULFILLED');
const onTrackFailed = id => resolveRedemption(id, 'CANCELED');

const seenEvents = new Map();
async function onNotification(event) {
  if (event.id) {
    if (seenEvents.has(event.id)) return;
    seenEvents.set(event.id, Date.now());
    for (const [id, at] of seenEvents) if (Date.now() - at > 10 * 60e3) seenEvents.delete(id);
  }
  const started = Date.now();
  const key = event.user_id || event.user_login || 'unknown';
  const now = Date.now();
  const hits = (rate.get(key) || []).filter(t => now - t < 60000);
  if (hits.length >= 12) { console.warn('[twitch] слишком много выкупов от', key); return; }
  hits.push(now);
  rate.set(key, hits);

  const input = String(event.user_input || '').trim();
  let url = ytId(input) ? input : null;
  if (!url && input) {
    try { url = await resolveQuery(input); }
    catch (e) { console.warn('[twitch] поиск:', e.message); }
  }
  const result = url
    ? addTrack({ url, requester: event.user_name || event.user_login || 'гость', userId: `twitch:${event.user_id || key}`, via: 'twitch' })
    : { ok: false, error: 'нужна ссылка на YouTube' };
  console.log(`[twitch] выкуп ${event.user_name || key}: ${input || '(пусто)'} -> ${result.ok ? 'в очереди' : result.error} за ${Date.now() - started} мс`);
  if (!result.ok) {
    await setRedemptionStatus(event.id, event.reward?.id, 'CANCELED');
    return;
  }
  registerRedemption(result.item.id, event.id, event.reward?.id);
}

function connect() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  const prev = ws;
  const socket = new WebSocket(EVENTSUB_WS);
  ws = socket;
  socket.on('message', async buf => {
    try {
      const m = JSON.parse(buf.toString());
      const type = m.metadata?.message_type;
      if (type === 'session_welcome') {
        armKeepalive();
        connected = true;
        if (prev && prev !== socket && prev.readyState === 1) { try { prev.close(); } catch {} }
        const sid = m.payload?.session?.id;
        keepaliveSeconds = Number(m.payload?.session?.keepalive_timeout_seconds) || 10;
        if (sid && subscribedSessionId !== sid) {
          await subscribe(sid);
          subscribedSessionId = sid;
        }
      } else if (type === 'session_keepalive') armKeepalive();
      else if (type === 'session_reconnect') {
        const target = m.payload?.reconnect_url;
        if (target) { clearTimeout(keepaliveTimer); connectTo(target); }
      } else if (type === 'notification' && m.metadata.subscription_type === EVENT_TYPE) {
        armKeepalive();
        await onNotification(m.payload?.event || {});
      }
    } catch (e) { console.error('[twitch] EventSub:', e.message); }
  });
  socket.on('error', e => console.error('[twitch] EventSub socket:', e.message));
  socket.on('close', () => {
    clearTimeout(keepaliveTimer);
    if (ws === socket) { ws = null; connected = false; }
    if (ws) return;
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, 5000);
  });
}
function connectTo(url) {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  const prev = ws;
  const socket = new WebSocket(url);
  ws = socket;
  socket.on('message', buf => {
    try {
      const m = JSON.parse(buf.toString());
      if (m.metadata?.message_type === 'session_welcome') {
        armKeepalive();
        connected = true;
        if (prev && prev !== socket && prev.readyState === 1) { try { prev.close(); } catch {} }
        const sid = m.payload?.session?.id;
        keepaliveSeconds = Number(m.payload?.session?.keepalive_timeout_seconds) || 10;
        if (sid && subscribedSessionId !== sid) { subscribe(sid); subscribedSessionId = sid; }
      } else if (m.metadata?.message_type === 'session_keepalive') armKeepalive();
      else if (m.metadata?.message_type === 'session_reconnect' && m.payload?.reconnect_url) connectTo(m.payload.reconnect_url);
      else if (m.metadata?.subscription_type === EVENT_TYPE) { armKeepalive(); onNotification(m.payload?.event || {}); }
    } catch (e) { console.error('[twitch] EventSub:', e.message); }
  });
  socket.on('close', () => { if (ws === socket) { ws = null; connected = false; connect(); } });
}

async function start() {
  const t = secrets().twitch;
  if (!t.userAccessToken) { console.warn('[twitch] нет userAccessToken — заказы за баллы выключены'); return false; }
  try { await ensureBroadcaster(); await ensureReward(); }
  catch (e) { console.error('[twitch] запуск:', e.message); }
  connect();
  return true;
}

function status() {
  const t = secrets().twitch;
  return {
    enabled: !!t.userAccessToken && !!t.broadcasterId,
    connected,
    rewardId: t.rewardId || '',
    rewardTitle: t.rewardTitle || '',
    broadcasterId: t.broadcasterId || '',
    settings: rewardSettings()
  };
}

function onSettingsChanged(fn) { settingsHook = fn; }
async function settingsChanged() {
  if (settingsHook) settingsHook();
  try { await ensureReward(); }
  catch (e) { console.error('[twitch] обновление награды:', e.message); }
}

module.exports = {
  start, status, settingsChanged, onSettingsChanged,
  onTrackStarted, onTrackFailed
};
