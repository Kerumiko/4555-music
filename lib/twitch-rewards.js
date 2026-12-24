// Заказы за баллы Twitch — мультиканальность: у каждого пользователя
// свой Twitch-канал, своя награда и своя подписка EventSub.
// Twitch не разрешает в одном websocket-сеансе подписки разных аккаунтов,
// поэтому соединение своё на каждый подключённый канал.
const WebSocket = require('ws');
const queue = require('./queue');
const rewardPacks = require('./reward-packs.cjs');
const { resolveQuery } = require('./resolve');
const store = require('./store-cloud');
const sec = require('./secrets.cjs');
const aiChat = require('./ai-chat.cjs');
const giveaway = require('./giveaway.cjs');
const games = require('./chat-games.cjs');

const API = 'https://api.twitch.tv/helix';
const EVENTSUB_WS = 'wss://eventsub.wss.twitch.tv/ws';
const EVENT_TYPE = 'channel.channel_points_custom_reward_redemption.add';
const CHAT_TYPE = 'channel.chat.message';
const ALERT_TYPES = {
  'channel.follow': 'follow',
  'channel.subscribe': 'sub',
  'channel.cheer': 'bits',
  'channel.raid': 'raid'
};
const ONLINE_TYPE = 'stream.online';
const ALL_SUB_TYPES = new Set([EVENT_TYPE, CHAT_TYPE, ONLINE_TYPE, ...Object.keys(ALERT_TYPES)]);
// Скоупы для OAuth-подключения канала (см. /auth/twitch в server.js).
// user:read:chat — читать чат через EventSub, user:write:chat — отвечать в чат.
const LINK_SCOPES = [
  'channel:manage:redemptions',
  'channel:read:redemptions',
  'channel:bot',
  'user:read:chat',
  'user:write:chat',
  // Список зрителей в чате (монитор в админке). Без него Helix отдаёт 403.
  'moderator:read:chatters',
  // Оповещения в OBS: фолловеры, подписки, биты.
  'moderator:read:followers',
  'channel:read:subscriptions',
  'bits:read'
].join(' ');

// userKey -> { ws, reconnectTimer, keepaliveTimer, seconds }
const conns = new Map();
const rate = new Map();
function pruneMap(map, ttl, now = Date.now()) {
  for (const [k, v] of map) {
    const t = typeof v === 'number' ? v
      : Array.isArray(v) ? (v[v.length - 1] || 0)
      : (v && (v.at || v.ts)) || 0;
    if (!t || now - t > ttl) map.delete(k);
  }
}

// У каждого канала может быть своё Twitch-приложение (clientId/clientSecret),
// иначе используется основное из env.
const chanId = (userKey, t) => (t && t.clientId) || process.env.TWITCH_CLIENT_ID || '';
const chanSecret = (userKey, t) =>
  secOf(userKey).clientSecret || (t && t.clientSecret) || process.env.TWITCH_CLIENT_SECRET || '';

// Секреты (токены, client_secret) хранятся не в usettings, а в отдельной
// секции KV 'secrets' в зашифрованном виде. usettings отдаётся в панель и
// попадает в логи, поэтому токенов там быть не должно.
function allSecrets() { return store.get('secrets', {}) || {}; }
function secOf(userKey) {
  const r = allSecrets()[userKey] || {};
  return {
    accessToken: sec.open(r.accessToken || ''),
    refreshToken: sec.open(r.refreshToken || ''),
    clientSecret: sec.open(r.clientSecret || '')
  };
}
function saveSec(userKey, patch) {
  const all = { ...allSecrets() };
  const cur = { ...(all[userKey] || {}), ...patch };
  for (const k of Object.keys(cur)) if (!cur[k]) delete cur[k];
  if (Object.keys(cur).length) all[userKey] = cur; else delete all[userKey];
  store.set('secrets', all);
}
function clearSec(userKey) {
  const all = { ...allSecrets() };
  delete all[userKey];
  store.set('secrets', all);
}

function twitchOf(userKey) {
  const s = queue.settingsFor(userKey);
  if (!s.twitch) s.twitch = {};
  return s.twitch;
}
function saveUser(userKey) { queue.saveUsettings(); }
// Ищет аккаунт сайта, привязанный к Twitch-зрителю (по id или логину).
// Нужен, чтобы выкупы и начисленные за них монеты попадали в кабинет.
function siteUserForTwitch(twitchId, login) {
  const id = String(twitchId || '').trim();
  const lower = String(login || '').trim().toLowerCase();
  if (!id && !lower) return null;
  const users = (store.get('users', {}) || {}).users || [];
  return users.find(u => {
    if (!u || u.role === 'bot') return false;
    if (id && String(u.twitchId || '').trim() === id) return true;
    return !!lower && String(u.twitchLogin || '').trim().toLowerCase() === lower;
  }) || null;
}

// Владельца сайта авто-чистка наград не касается: у него она настроена вручную.
function isSiteOwner(userKey) {
  try {
    const db = store.get('users', {}) || {};
    const u = (db.users || []).find(x => x.id === userKey);
    return !!u && u.role === 'owner';
  } catch { return false; }
}

function rewardSettings(userKey) {
  const s = queue.settingsFor(userKey);
  return {
    title: String(s.rewardName || 'Заказать музыку').trim() || 'Заказать музыку',
    cost: Math.max(1, Number(s.rewardCost) || 1)
  };
}

const hdr = (userKey, token) => ({
  'Client-Id': chanId(userKey, twitchOf(userKey)),
  Authorization: `Bearer ${token || ''}`
});

async function _refreshToken(userKey) {
  const t = twitchOf(userKey);
  const cur = secOf(userKey);
  if (!chanId(userKey, t) || !chanSecret(userKey, t) || !cur.refreshToken) return false;
  const r = await fetch('https://id.twitch.tv/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    signal: AbortSignal.timeout(10000),
    body: new URLSearchParams({
      client_id: chanId(userKey, t), client_secret: chanSecret(userKey, t),
      grant_type: 'refresh_token', refresh_token: cur.refreshToken
    })
  });
  if (!r.ok) { console.error(`[twitch:${userKey}] refresh:`, r.status, await r.text()); return false; }
  const j = await r.json();
  saveSec(userKey, {
    accessToken: sec.seal(j.access_token),
    refreshToken: sec.seal(j.refresh_token || cur.refreshToken)
  });
  t.expiresAt = Date.now() + (Number(j.expires_in) || 0) * 1000;
  saveUser(userKey);
  return true;
}

// Refresh-токен Twitch одноразовый: параллельные обновления ломают канал.
const refreshing = new Map();
function refreshToken(userKey) {
  if (!refreshing.has(userKey)) {
    refreshing.set(userKey, _refreshToken(userKey).finally(() => refreshing.delete(userKey)));
  }
  return refreshing.get(userKey);
}

async function api(userKey, pathname, opts = {}) {
  let token = secOf(userKey).accessToken;
  if (!token) return null;
  const run = tk => fetch(`${API}${pathname}`, {
    ...opts,
    signal: opts.signal || AbortSignal.timeout(10000),
    headers: { ...hdr(userKey, tk), ...(opts.headers || {}) }
  });
  let r = await run(token);
  if (r.status === 401 && await refreshToken(userKey)) {
    token = secOf(userKey).accessToken;
    r = await run(token);
  }
  return r;
}

// Все подключённые каналы: userKey -> twitch record (только с broadcasterId).
function channels() {
  const out = [];
  for (const [userKey, s] of Object.entries(queue.allUsettings())) {
    if (s.twitch && s.twitch.broadcasterId && secOf(userKey).accessToken) {
      out.push({ userKey, twitch: s.twitch });
    }
  }
  return out;
}
function channelByBroadcaster(bid, expectedUserKey) {
  if (expectedUserKey) {
    const channel = channels().find(c => c.userKey === expectedUserKey);
    return channel && String(channel.twitch.broadcasterId) === String(bid) ? channel : null;
  }
  const matches = channels().filter(c => c.twitch.broadcasterId === String(bid));
  if (matches.length > 1) {
    console.error(`[twitch] broadcaster ${bid} подключён к нескольким аккаунтам; событие обработано только для первого`);
  }
  return matches[0] || null;
}

// Что кабинет сообщает о себе сам: категория, язык, число зрителей.
// Из этого профиль кабинета (lib/profile.js) выводит лимиты — стримеру
// не нужно ничего настраивать, бот подстраивается сам.
async function refreshChannelInfo(userKey) {
  const t = twitchOf(userKey);
  if (!secOf(userKey).accessToken || !t.broadcasterId) return null;
  try {
    const r = await api(userKey,
      `/channels?broadcaster_id=${encodeURIComponent(t.broadcasterId)}`);
    if (!r || !r.ok) return null;
    const ch = (await r.json()).data?.[0];
    if (!ch) return null;
    // Онлайн и категорию во время эфира отдаёт /streams (у /channels их нет).
    let viewers = 0, live = false;
    const s = await api(userKey,
      `/streams?user_id=${encodeURIComponent(t.broadcasterId)}`);
    if (s && s.ok) {
      const st = (await s.json()).data?.[0];
      if (st) { live = true; viewers = Number(st.viewer_count) || 0; }
    }
    const info = {
      category: ch.game_name || '',
      language: ch.broadcaster_language || '',
      title: ch.title || '',
      live, viewers,
      isPartner: ch.broadcaster_type === 'partner',
      isAffiliate: ch.broadcaster_type === 'affiliate'
    };
    queue.setChannelInfo(userKey, info);
    return info;
  } catch (e) {
    console.warn(`[twitch:${userKey}] channel info:`, e.message);
    return null;
  }
}

// Обновляем данные о каналах периодически: категория меняется несколько раз
// за эфир, и профиль должен следовать за ней.
let infoTimer = null;
function startChannelInfoLoop() {
  if (infoTimer) return;
  const tick = () => {
    for (const c of channels()) {
      refreshChannelInfo(c.userKey).catch(() => {});
    }
  };
  setTimeout(tick, 5000).unref();
  infoTimer = setInterval(tick, 5 * 60e3);
  if (infoTimer.unref) infoTimer.unref();
}

async function ensureBroadcaster(userKey) {
  const t = twitchOf(userKey);
  if (t.broadcasterId) return true;
  const r = await api(userKey, '/users');
  if (!r || !r.ok) { console.warn(`[twitch:${userKey}] не удалось получить broadcaster_id:`, r && r.status); return false; }
  const u = (await r.json()).data?.[0];
  if (!u) return false;
  t.broadcasterId = String(u.id);
  t.login = u.login || '';
  saveUser(userKey);
  return true;
}

const REWARD_PROMPT = 'Вставь ссылку на YouTube';
// Один замок на канал: «Сохранить», «Синхр.», пятиминутный цикл и переподписка
// дергают ensureReward одновременно, все видят «награды нет» — и создают по
// копии. Очередь промисов гарантирует, что список читается заново после PATCH.
const rewardLocks = new Map();
function ensureReward(userKey, force = false) {
  const prev = rewardLocks.get(userKey) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => ensureRewardLocked(userKey, force));
  rewardLocks.set(userKey, next);
  next.catch(() => {}).finally(() => {
    if (rewardLocks.get(userKey) === next) rewardLocks.delete(userKey);
  });
  return next;
}

async function ensureRewardLocked(userKey, force = false) {
  const t = twitchOf(userKey);
  if (!secOf(userKey).accessToken || !t.broadcasterId) return null;
  // Награда создаётся/включается только по явному действию стримера (force).
  // Фоновые проверки (рестарт, переподключение канала) не должны включать её
  // сами — иначе награда «сама» появляется посреди стрима.
  if (!force && t.rewardOptOut) return null;
  const { title, cost } = rewardSettings(userKey);
  const base = `/channel_points/custom_rewards?broadcaster_id=${encodeURIComponent(t.broadcasterId)}`;
  const r = await api(userKey, base);
  if (!r || !r.ok) {
    const msg = r && r.status === 403
      ? 'Нужен статус аффилиата Twitch — награды за баллы доступны только аффилиатам и партнёрам'
      : `не удалось получить награды: ${r && r.status}`;
    t.rewardError = msg;
    saveUser(userKey);
    throw new Error(msg);
  }
  const list = (await r.json()).data || [];
  const norm = v => String(v || '').trim().toLowerCase();
  // Порядок поиска важен: id — единственный признак, который не меняется
  // при переименовании. Название ищем только как запасной путь (id потерялся
  // при переподключении канала), а старое название — если id уже не существует.
  const byId = t.rewardId && list.find(x => x.id === t.rewardId);
  const byName = list.find(x => norm(x.title) === norm(title));
  // При явной синхронизации («Синхр.») название из панели важнее старого id:
  // так можно перевязать кабинет, если раньше к музыке привязалась чужая
  // награда («это не музыка»). В фоне порядок прежний — id стабильнее.
  const found = (force ? (byName || byId) : (byId || byName)) ||
    (t.lastTitle && list.find(x => norm(x.title) === norm(t.lastTitle)));

  if (found) {
    // Награда, которую завёл сам стример в панели Twitch, — «своя»: её
    // нельзя удалять, даже если она выключена. Чистим только те, что создал
    // старый код (rewardId есть, согласия нет).
    const mine = !!t.rewardId && found.id === t.rewardId;
    // Одноразовая чистка: награду, которую старый код создал сам (есть
    // rewardId, но нет явного согласия стримера), убираем. Владельца сайта
    // не трогаем — у него награда рабочая и настроена осознанно.
    if (!force && mine && !t.rewardConsent && !isSiteOwner(userKey)) {
      try { await api(userKey, `${base}&id=${encodeURIComponent(found.id)}`, { method: 'DELETE' }); } catch {}
      delete t.rewardId;
      delete t.rewardTitle;
      delete t.lastTitle;
      t.rewardOptOut = true;
      t.rewardError = '';
      saveUser(userKey);
      console.log(`[twitch:${userKey}] авто-награда без согласия убрана`);
      return null;
    }
    // Стример выключил награду в Twitch — уважаем это. Не включаем обратно,
    // а автоматически убираем её и запоминаем отказ. Вернуть можно кнопкой
    // «Синхр.»: она приходит с force=true.
    if (found.is_enabled === false && !force && mine && !t.rewardConsent) {
      try { await api(userKey, `${base}&id=${encodeURIComponent(found.id)}`, { method: 'DELETE' }); } catch {}
      delete t.rewardId;
      delete t.rewardTitle;
      delete t.lastTitle;
      t.rewardOptOut = true;
      t.rewardError = '';
      saveUser(userKey);
      console.log(`[twitch:${userKey}] награда выключена стримером — убрана автоматически`);
      return null;
    }
    t.rewardId = found.id;
    t.rewardOptOut = false;
    // Ручную награду стримера принимаем как согласованную: бот её не удалит.
    if (!mine || force) t.rewardConsent = true;
    // lastTitle — прошлое имя награды: по нему найдём её, если id потеряется.
    if (t.rewardTitle && t.rewardTitle !== found.title) t.lastTitle = t.rewardTitle;
    t.rewardTitle = found.title;
    t.rewardError = '';
    // Twitch сам закрывает выкуп как FULFILLED, если у награды включено
    // «Пропускать очередь запросов» (should_redemptions_skip_request_queue), —
    // вернуть баллы через CANCELED уже нельзя. Бот такую награду не создаёт,
    // но галочку могли включить в панели Twitch: предупреждаем в логах и в
    // панели, чтобы это не всплыло молча как «пропали баллы».
    if (found.should_redemptions_skip_request_queue === true) {
      console.warn(`[twitch:${userKey}] у награды «${found.title}» включено «Пропускать очередь запросов» — выкуп сразу FULFILLED, баллы вернуть нельзя. Выключи галочку в панели Twitch.`);
      t.rewardError = 'У награды в Twitch включено «Пропускать очередь запросов»: выкуп сразу FULFILLED, баллы за отклонённые заказы не вернутся. Выключи галочку в панели Twitch.';
      saveUser(userKey);
    }
    // Название/цена, изменённые вручную на Twitch, не перезаписываем при старте —
    // наоборот, подтягиваем их в настройки, чтобы панель показывала правду.
    const s = queue.settingsFor(userKey);
    if (!force) {
      s.rewardName = found.title;
      s.rewardCost = Math.max(1, Number(found.cost) || 1);
      saveUser(userKey);
    }
    const needPatch = force && (found.title !== title || found.cost !== cost ||
      found.prompt !== REWARD_PROMPT || found.is_enabled === false);
    if (needPatch) {
      const p = await api(userKey, `${base}&id=${encodeURIComponent(found.id)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, cost, prompt: REWARD_PROMPT, is_enabled: true, is_user_input_required: true,
          should_redemptions_skip_request_queue: false })
      });
      if (p && p.ok) {
        const up = (await p.json()).data?.[0];
        t.rewardTitle = (up && up.title) || title;
        // lastTitle не трогаем: там остаётся ПРЕЖНЕЕ название — по нему
        // награда найдётся, если id когда-нибудь потеряется.
        saveUser(userKey);
      } else console.error(`[twitch:${userKey}] не удалось обновить награду:`, p && p.status);
    }
    // Чистим лишние награды, которые создались при прошлых подключениях.
    const extras = list.filter(x => x.id !== found.id && norm(x.title) === norm(title));
    for (const x of extras) {
      try { await api(userKey, `${base}&id=${encodeURIComponent(x.id)}`, { method: 'DELETE' }); } catch {}
    }
    return found;
  }

  // Фоновый запуск ничего не создаёт: только явная синхронизация из панели.
  if (!force) return null;
  const c = await api(userKey, base, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title, cost, prompt: REWARD_PROMPT,
      is_enabled: true, is_user_input_required: true, background_color: '#9146FF',
      // Выкуп должен оставаться UNFULFILLED, пока трек не доиграл: иначе
      // Twitch закроет его сам и вернуть баллы будет нечем.
      should_redemptions_skip_request_queue: false
    })
  });
  if (!c || !c.ok) throw new Error(`не удалось создать награду: ${c && c.status} ${c ? await c.text() : ''}`);
  const created = (await c.json()).data?.[0];
  if (created) {
    t.rewardId = created.id;
    t.rewardTitle = created.title;
    t.lastTitle = created.title;
    t.rewardOptOut = false;
    t.rewardConsent = true;
    t.rewardError = '';
    saveUser(userKey);
  }
  return created;
}

// ---------- награда «Скип трека» за баллы ----------
// Отдельная награда: зритель платит баллы канала и снимает текущий трек.
// Создаётся и обновляется только по явной синхронизации из панели, как и
// музыкальная: фоновые проверки ничего не включают сами.
const SKIP_REWARD_PROMPT = '';
const skipLocks = new Map();
function ensureSkipReward(userKey, force = false) {
  const prev = skipLocks.get(userKey) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => ensureSkipRewardLocked(userKey, force));
  skipLocks.set(userKey, next);
  next.catch(() => {}).finally(() => {
    if (skipLocks.get(userKey) === next) skipLocks.delete(userKey);
  });
  return next;
}

async function ensureSkipRewardLocked(userKey, force = false) {
  const t = twitchOf(userKey);
  const s = queue.settingsFor(userKey);
  if (!secOf(userKey).accessToken || !t.broadcasterId) return null;
  const title = String(s.skipRewardName || 'Скип трека').trim() || 'Скип трека';
  const cost = Math.max(1, Number(s.skipRewardCost) || 300);
  const base = `/channel_points/custom_rewards?broadcaster_id=${encodeURIComponent(t.broadcasterId)}`;
  const enabled = s.skipRewardEnabled !== false;
  try {
    const r = await api(userKey, base);
    if (!r || !r.ok) return null; // ошибка наград уже показана музыкальной наградой
    const list = (await r.json()).data || [];
    const norm = v => String(v || '').trim().toLowerCase();
    const found = (t.skipRewardId && list.find(x => x.id === t.skipRewardId)) ||
      list.find(x => norm(x.title) === norm(title));
    if (found) {
      t.skipRewardId = found.id;
      t.skipRewardTitle = found.title;
      if (!force) {
        if (found.title && found.title !== s.skipRewardName) s.skipRewardName = found.title;
        const c = Math.max(1, Number(found.cost) || 1);
        if (c !== s.skipRewardCost) s.skipRewardCost = c;
      } else if (found.title !== title || Number(found.cost) !== cost ||
          found.is_enabled !== enabled || found.is_user_input_required) {
        const p = await api(userKey, `${base}&id=${encodeURIComponent(found.id)}`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title, cost, prompt: SKIP_REWARD_PROMPT, is_enabled: enabled, is_user_input_required: false })
        });
        if (p && p.ok) t.skipRewardTitle = title;
      }
      saveUser(userKey);
      return found;
    }
    // Фоновая проверка ничего не создаёт — только явная синхронизация.
    if (!force || !enabled) return null;
    // Названия не должны совпадать: иначе скип перехватит заказы музыки.
    if (norm(title) === norm(rewardSettings(userKey).title)) {
      console.warn(`[twitch:${userKey}] награда скипа совпадает с музыкальной — пропускаю`);
      return null;
    }
    const c = await api(userKey, base, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title, cost, prompt: SKIP_REWARD_PROMPT,
        is_enabled: true, is_user_input_required: false, background_color: '#35D6A4'
      })
    });
    if (!c || !c.ok) {
      console.warn(`[twitch:${userKey}] не удалось создать награду скипа:`, c && c.status);
      return null;
    }
    const created = (await c.json()).data?.[0];
    if (created) {
      t.skipRewardId = created.id;
      t.skipRewardTitle = created.title;
      saveUser(userKey);
      console.log(`[twitch:${userKey}] награда скипа создана: ${created.title} за ${created.cost}`);
    }
    return created || null;
  } catch (e) {
    console.warn(`[twitch:${userKey}] награда скипа:`, e.message);
    return null;
  }
}

// Чистая проверка «это выкуп награды-скипа?» — по id или точному названию.
function isSkipRedemption({ skipId, skipName, evId, evName } = {}) {
  const sid = String(skipId || '');
  const sname = String(skipName || '').trim().toLowerCase();
  if (sid && String(evId || '') === sid) return true;
  return !!sname && String(evName || '').trim().toLowerCase() === sname;
}

const skipCooldowns = new Map();
// Выполняет скип по выкупу за баллы. Возвращает true, если трек снят.
async function handleSkipRedemption(userKey, event) {
  const login = event.user_login || event.user_name || 'зритель';
  const redemptionId = String(event.id || '');
  const rewardId = String(event.reward && event.reward.id || '');
  const itemId = `skip:${redemptionId}`;
  if (redemptionId) registerRedemption(itemId, redemptionId, rewardId, userKey, login);
  const cancel = async msg => {
    if (redemptionId) await resolveRedemption(itemId, 'CANCELED');
    if (msg) await sendChat(userKey, msg);
    return false;
  };
  const s = queue.settingsFor(userKey);
  if (s.skipRewardEnabled === false)
    return cancel(`@${login} награда «скип» выключена стримером — баллы возвращены.`);
  const ctx = queue.ctxFor(userKey);
  const cur = queue.activeItem(ctx);
  if (!cur)
    return cancel(`@${login} сейчас нечего скипать — баллы возвращены.`);
  const ck = `${userKey}|${event.user_id || login}`;
  const now = Date.now();
  if (now - (skipCooldowns.get(ck) || 0) < 10000)
    return cancel(`@${login} слишком часто — подожди пару секунд, баллы возвращены.`);
  skipCooldowns.set(ck, now);
  if (skipCooldowns.size > 1000) {
    for (const [k, at] of skipCooldowns) if (now - at > 3600e3) skipCooldowns.delete(k);
  }
  const title = cur.title || cur.requester && cur.youtubeId || 'трек';
  const ok = queue.finish(ctx, cur.id, 'skipped', { by: login, how: 'points' });
  if (!ok)
    return cancel(`@${login} не удалось скипнуть трек — баллы возвращены.`);
  if (redemptionId) await resolveRedemption(itemId, 'FULFILLED');
  // Баллы за снятый трек вернёт onTrackFailed (CANCELED), как при обычном скипе.
  await sendChat(userKey, `⏭ @${login} пропустил трек «${title}» за баллы канала.`);
  return true;
}

// Актуальный путь Helix (старый /custom_reward_redemptions/status закрыт).
const REDEMPTIONS_PATH = '/channel_points/custom_rewards/redemptions';
const FOREIGN_REWARD_ERROR =
  'Награда за баллы создана другим приложением Twitch — бот не может менять статус её выкупов и возвращать баллы. ' +
  'Удали старую награду в панели Twitch и нажми «Синхр.» в кабинете, чтобы бот создал свою.';
function rewardIsForeign(userKey) {
  const t = twitchOf(userKey);
  if (!t || t.rewardError === FOREIGN_REWARD_ERROR) return;
  t.rewardError = FOREIGN_REWARD_ERROR;
  saveUser(userKey);
}
async function setRedemptionStatus(userKey, id, rewardId, status) {
  const t = twitchOf(userKey);
  if (!id || !rewardId || !t.broadcasterId) return { ok: false, status: 0, error: 'no-redemption' };
  const qs = `broadcaster_id=${encodeURIComponent(t.broadcasterId)}` +
    `&reward_id=${encodeURIComponent(rewardId)}&id=${encodeURIComponent(id)}`;
  try {
    const r = await api(userKey, `${REDEMPTIONS_PATH}?${qs}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status })
    });
    if (!r) return { ok: false, status: 0, error: 'no-token' };
    // Twitch меняет выкупы только из приложения, которое создало награду.
    // 403 — постоянная ошибка: повторы не помогут, нужно пересоздать награду.
    if (r.status === 403) {
      rewardIsForeign(userKey);
      return { ok: false, status: 403, error: 'foreign-reward' };
    }
    return { ok: r.ok, status: r.status, error: r.ok ? '' : 'http-' + r.status };
  } catch (e) {
    console.error(`[twitch:${userKey}] статус выкупа:`, e.message);
    return { ok: false, status: 0, error: 'network' };
  }
}
// 404 при PATCH означает, что выкупа среди UNFULFILLED нет. Уточняем,
// что с ним случилось: уже закрыт Twitch или пропал вместе с наградой.
async function knownRedemptionStatus(userKey, id, rewardId) {
  const t = twitchOf(userKey);
  if (!id || !rewardId || !t.broadcasterId) return null;
  const qs = `broadcaster_id=${encodeURIComponent(t.broadcasterId)}` +
    `&reward_id=${encodeURIComponent(rewardId)}&id=${encodeURIComponent(id)}`;
  try {
    const r = await api(userKey, `${REDEMPTIONS_PATH}?${qs}`);
    if (!r || r.status === 403) { rewardIsForeign(userKey); return 'foreign-reward'; }
    if (!r.ok) return null;
    const j = await r.json();
    const found = (j && j.data || []).find(x => String(x.id) === String(id));
    return found ? String(found.status || '').toUpperCase() : null;
  } catch { return null; }
}

async function subscribe(sessionId, userKey) {
  const chans = channels().filter(c => c.userKey === userKey);
  if (!chans.length) return;
  // Канал может использовать своё Twitch-приложение — список, удаление и
  // создание подписок обязаны идти от его токена, а не от первого попавшегося.
  for (const c of chans) {
    const bid = String(c.twitch.broadcasterId);
    const r = await api(c.userKey, '/eventsub/subscriptions');
    if (r && r.ok) {
      const list = (await r.json()).data || [];
      for (const s of list) {
        if (!ALL_SUB_TYPES.has(s.type)) continue;
        const condBid = String(s.condition?.broadcaster_user_id || s.condition?.to_broadcaster_user_id || '');
        if (condBid !== bid) continue;
        const wanted = s.type === EVENT_TYPE || s.type === ONLINE_TYPE ||
          Object.prototype.hasOwnProperty.call(ALERT_TYPES, s.type) ||
          (s.type === CHAT_TYPE && chatAllowed(c.userKey));
        const stale = s.transport?.session_id !== sessionId;
        if (!wanted || s.status !== 'enabled' || stale) {
          try {
            await api(c.userKey, `/eventsub/subscriptions?id=${encodeURIComponent(s.id)}`, { method: 'DELETE' });
          } catch {}
        }
      }
    }
    const addSub = async (type, version, condition, label) => {
      const body = { type, version, condition, transport: { method: 'websocket', session_id: sessionId } };
      const res = await api(c.userKey, '/eventsub/subscriptions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      if (!res || !res.ok) {
        const txt = res ? await res.text() : '';
        // 403 — у старого токена нет права на этот тип; молча пропускаем.
        if (!/409|already/.test(txt) && res && res.status !== 403)
          console.warn(`[twitch:${c.userKey}] EventSub ${label}:`, res && res.status, txt.slice(0, 160));
        return false;
      }
      console.log(`[twitch:${c.userKey}] EventSub: ${label} оформлена`);
      return true;
    };
    // 1) выкупы за баллы (без фильтра по reward_id — ловим переименованные награды)
    await addSub(EVENT_TYPE, '1', { broadcaster_user_id: bid }, 'выкупы');
    // 2) стрим онлайн (для Discord-уведомления)
    await addSub(ONLINE_TYPE, '1', { broadcaster_user_id: bid }, 'стрим онлайн');
    // 3) оповещения для OBS
    await addSub('channel.follow', '2', { broadcaster_user_id: bid, moderator_user_id: bid }, 'фолловеры');
    await addSub('channel.subscribe', '1', { broadcaster_user_id: bid }, 'подписки');
    await addSub('channel.cheer', '1', { broadcaster_user_id: bid }, 'биты');
    await addSub('channel.raid', '1', { to_broadcaster_user_id: bid }, 'рейды');
    // 4) сообщения чата — читаем «как» сам broadcaster (user_id = broadcaster).
    if (chatAllowed(c.userKey)) {
      await addSub(CHAT_TYPE, '1', { broadcaster_user_id: bid, user_id: bid }, 'чат');
    }
  }
}

// Чат-команды включены, если юзер их не выключил и токен содержит нужные скоупы.
function chatAllowed(userKey) {
  const s = queue.settingsFor(userKey);
  if (s.chatEnabled === false) return false;
  const t = twitchOf(userKey);
  // Старые/мигрированные токены без scopes НЕ подписываем: раньше это
  // приводило к 403 «subscription missing proper authorization» в логах.
  if (!Array.isArray(t.scopes) || !t.scopes.length) return false;
  return t.scopes.includes('user:read:chat');
}

// Выкуп остаётся UNHANDLED, пока трек реально не начнётся. Если трек
// сорвался — баллы возвращаются через CANCELED, зритель не теряет их зря.
// Ссылка из награды/чата: YouTube, TikTok и площадки из списка (Рутуб, VK…).
// Файл со устройства в чате прийти не может — для него есть сайт.
function orderUrlFromInput(input) {
  const s = String(input || '').trim();
  if (queue.ytId(s)) return s;
  if (queue.detectSource && queue.detectSource(s)) return s;
  return null;
}

const redemptions = new Map();
// Выкупы переживают рестарт: иначе после деплоя баллы за пропущенный трек
// не вернуть, потому что Twitch уже не с чем сверять redemption id.
function saveRedemptions() {
  const out = {};
  for (const [k, v] of redemptions) out[k] = v;
  store.set('redemptions', out);
}
function loadRedemptions() {
  const all = store.get('redemptions', {}) || {};
  for (const [k, v] of Object.entries(all)) if (v && v.id) redemptions.set(k, v);
}
function registerRedemption(itemId, redemptionId, rewardId, userKey, login) {
  if (!itemId || !redemptionId) return;
  redemptions.set(itemId, { id: redemptionId, rewardId, userKey, login, at: Date.now() });
  saveRedemptions();
}
async function resolveRedemption(itemId, status) {
  const r = redemptions.get(itemId);
  if (!r) return;
  // Запоминаем требуемый статус до сетевого запроса: если процесс упадёт,
  // выкуп будет повторён с тем же результатом после загрузки состояния.
  if (r.status !== status) {
    r.status = status;
    saveRedemptions();
  }
  // Twitch может ответить 401/429/500 — пробуем ещё, иначе баллы зависнут.
  // 404 значит, что выкупа/награды больше нет: повторять вечно бессмысленно,
  // иначе каждый рестарт заново дёргает мёртвые redemption id.
  let ok = false;
  let lastStatus = 0;
  let lastError = '';
  for (let i = 0; i < 3 && !ok; i++) {
    const res = await setRedemptionStatus(r.userKey, r.id, r.rewardId, status);
    ok = res.ok;
    lastStatus = res.status;
    lastError = res.error || '';
    if (ok || lastStatus === 404 || lastError === 'foreign-reward') break;
    await new Promise(res => setTimeout(res, 1500));
  }
  const forget = () => {
    const retry = redemptionRetries.get(itemId);
    if (retry) clearTimeout(retry);
    redemptionRetries.delete(itemId);
    redemptions.delete(itemId);
    saveRedemptions();
  };
  if (ok) { forget(); return true; }
  // 403: награда чужого приложения. Это не временный сбой — повторы
  // каждый раз получат 403 и только будут беспокоить Twitch.
  if (lastError === 'foreign-reward') {
    r.error = lastError;
    console.warn(`[twitch:${r.userKey}] выкуп ${r.id}: награда создана другим приложением; бот не может вернуть баллы`);
    forget();
    return false;
  }
  if (lastStatus === 404) {
    // Уточняем: выкуп уже закрыт (баллы возвращены/списаны Twitch) или
    // пропал. Повтор PATCH всё равно даст 404 — shutting down forever.
    const actual = await knownRedemptionStatus(r.userKey, r.id, r.rewardId);
    r.error = actual === 'CANCELED' ? 'already-canceled'
      : actual === 'FULFILLED' ? 'already-fulfilled'
        : actual === 'foreign-reward' ? lastError || 'foreign-reward' : 'missing';
    if (r.error === 'already-canceled') ok = true;
    console.warn(`[twitch:${r.userKey}] выкуп ${r.id}: 404, фактический статус ${actual || 'не найден'}`);
    forget();
    return ok;
  }
  // Не теряем redemption id: временный сбой Twitch не должен превращать
  // обещанный возврат в потерянный. Следующий таймер/рестарт попробует снова.
  console.warn(`[twitch:${r.userKey}] не удалось изменить выкуп ${r.id} (${status}); оставлен для повтора`);
  scheduleRedemptionRetry(itemId, status);
  return false;
}
const redemptionRetries = new Map();
function scheduleRedemptionRetry(itemId, status, delay = 30000) {
  const old = redemptionRetries.get(itemId);
  if (old) clearTimeout(old);
  const timer = setTimeout(() => {
    redemptionRetries.delete(itemId);
    resolveRedemption(itemId, status).catch(e =>
      console.error('[twitch] повтор статуса выкупа:', e.message));
  }, delay);
  if (timer.unref) timer.unref();
  redemptionRetries.set(itemId, timer);
}
function retryPendingRedemptions() {
  for (const [itemId, rec] of redemptions) {
    if (!rec || !rec.status) continue;
    scheduleRedemptionRetry(itemId, rec.status, 1000);
  }
}
// Очередь хранится в том же store, поэтому по id заказа всегда можно узнать,
// чем он кончился — даже если хук onTrackDone/onTrackFailed был потерян
// (рестарт, деплой, падение процесса, старая запись без статуса).
function findQueueItem(id) {
  const queues = store.get('queues', {}) || {};
  for (const q of Object.values(queues)) {
    const items = q && Array.isArray(q.items) ? q.items : [];
    const it = items.find(i => i && i.id === id);
    if (it) return it;
  }
  return null;
}
// Автоматическая сверка «зависших» выкупов. Раньше баллы возвращались только
// по хуку, а если процесс перезапускался между заказом и финалом (или хук не
// сработал), выкуп навсегда оставался UNFULFILLED и баллы зрителя сгорали.
// Теперь при старте и раз в минуту смотрим на статус заказа в очереди:
// доиграл — FULFILLED, снят/ошибка/пропал — CANCELED (баллы возвращаются).
const TERMINAL_FAIL = ['failed', 'interrupted', 'skipped', 'removed', 'rejected', 'cancelled'];
async function reconcileRedemptions() {
  const jobs = [];
  for (const [itemId, r] of [...redemptions]) {
    if (!r || r.status) continue;
    // Служебные выкупы (скип и отмена входящего) закрываются своим кодом.
    if (String(itemId).startsWith('skip:') || String(itemId).startsWith('incoming:')) continue;
    const item = findQueueItem(itemId);
    let status = null;
    if (!item) status = 'CANCELED';
    else if (item.status === 'done') status = 'FULFILLED';
    else if (TERMINAL_FAIL.includes(item.status)) status = 'CANCELED';
    if (!status) continue;
    console.log(`[twitch:${r.userKey}] авто-возврат выкупа ${r.id}: ${item ? item.status : 'заказ не найден'} -> ${status}`);
    jobs.push(resolveRedemption(itemId, status).catch(e =>
      console.warn('[twitch] авто-возврат:', e.message)));
  }
  if (jobs.length) await Promise.all(jobs);
  return jobs.length;
}
let reconcileTimer = null;
// Вызывается из server.js ДО mountQueue: стартовая обработка очереди уже
// должна видеть сохранённые выкупы, иначе хуки не найдут запись и баллы
// останутся невозвращёнными.
function init() {
  loadRedemptions();
  if (!reconcileTimer) {
    reconcileTimer = setInterval(() => {
      reconcileRedemptions().catch(() => {});
    }, 60e3);
    if (reconcileTimer.unref) reconcileTimer.unref();
  }
}
// Баллы списываются в момент выкупа, а FULFILLED ставим только когда трек
// реально доиграл. Тогда любой пропуск/ошибка успевают вернуть баллы (CANCELED):
// Twitch разрешает отменять только UNFULFILLED-выкупы.
const onTrackStarted = (ctx, id) => announceNowPlaying(ctx, id);
const onTrackDone = (ctx, id) => resolveRedemption(id, 'FULFILLED');
const onTrackFailed = (ctx, id) => resolveRedemption(id, 'CANCELED');

// Модератор отклонил уже принятый заказ — пишем причину в чат и возвращаем баллы.
// Причина с префиксом «авто:» — заказ снят не человеком, а автоматикой
// (например, pending истёк без решения хозяина), и текст в чате другой.
async function rejectionNotice(itemId, reason) {
  const r = redemptions.get(itemId);
  if (!r) return;
  const returned = await resolveRedemption(itemId, 'CANCELED');
  // 「ожидает подтверждения」 можно говорить только про временный сбой:
  // при 403/404 повтор уже не запланирован, и такое обещание лживо.
  const note = returned ? 'баллы возвращены.'
    : r.error === 'foreign-reward' ? 'вернуть баллы не удалось: награда создана другим приложением Twitch.'
      : r.error === 'already-fulfilled' ? 'выкуп уже подтверждён Twitch, баллы не возвращены.'
        : r.error === 'missing' ? 'выкуп не найден в Twitch, баллы не возвращены.'
          : 'возврат баллов ожидает подтверждения Twitch.';
  const raw = String(reason || '');
  const auto = raw.startsWith('авто:');
  const text = auto ? raw.slice(5).trim() : raw;
  const head = auto ? 'заказ снят автоматически' : 'заказ отклонён модератором';
  await sendChat(r.userKey, `@${r.login || 'друг'} ${head}: ${text}. ${note}`);
}

async function cancelIncomingRedemption(userKey, event, message) {
  const redemptionId = String(event && event.id || '');
  if (!redemptionId) return false;
  const itemId = `incoming:${redemptionId}`;
  registerRedemption(itemId, redemptionId, event.reward && event.reward.id,
    userKey, event.user_login || event.user_name);
  const returned = await resolveRedemption(itemId, 'CANCELED');
  if (message) {
    const result = returned ? message : `${message} Возврат баллов ожидает подтверждения Twitch.`;
    await sendChat(userKey, result);
  }
  return returned;
}

// «Сейчас играет» в чат канала — если владелец не выключил.
function announceNowPlaying(ctx, id) {
  const s = queue.settingsFor(ctx.key);
  if (s.announceNowPlaying === false) return;
  const item = ctx.q.items.find(i => i.id === id);
  if (!item) return;
  const crown = item.userId && queue.planOf && queue.planOf(item.userId) && queue.planOf(item.userId).badge ? '👑 ' : '';
  const text = item.kind === 'random'
    ? `🎲 Рандом-награда: ${item.packName || item.title || 'пачка'} — выкупил ${crown}${item.requester}`
    : `🎵 Сейчас играет: ${item.title || item.youtubeId} — заказал ${crown}${item.requester}`;
  // Небольшая задержка: метаданные (название) часто подтягиваются чуть позже.
  setTimeout(() => sendChat(ctx.key, text), 1500);
}

// Считается ли выкуп заказом музыки. Чистая функция — её проверяют тесты.
// Настроенная награда принимается строго по id или точному названию; поле
// ввода со ссылкой больше не «пропускает» чужие награды.
function isMusicRedemption({ wantId, wantName, evId, evName, input } = {}) {
  const wid = String(wantId || '');
  const wname = String(wantName || '').trim().toLowerCase();
  if (wid || wname) {
    if (wid && String(evId || '') === wid) return true;
    return !!wname && String(evName || '').trim().toLowerCase() === wname;
  }
  return !!queue.ytId(input);
}

// Рандом-награда — это тоже выкуп баллов, но вместо ссылки на видео зрителю
// достаётся случайный ассет из пачки владельца канала. Один EventSub-выкуп
// матчится либо с музыкальной наградой, либо с пачкой, никогда с двумя сразу.
function findRandomPack(userKey, event) {
  return rewardPacks.findByReward(userKey, {
    id: event && event.reward && event.reward.id,
    title: event && event.reward && event.reward.title
  });
}
async function handleRandomRedemption(userKey, event, pack) {
  const who = event.user_name || event.user_login || 'гость';
  const key = `${userKey}|${event.user_id || event.user_login || 'unknown'}`;
  const now = Date.now();
  const hits = (rate.get(key) || []).filter(t => now - t < 60000);
  // Те же 12 выкупов в минуту, что и у музыки: пачки не должны стать
  // способом заспамить эфир дешёвыми наградами.
  if (hits.length >= 12) {
    await cancelIncomingRedemption(userKey, event,
      `@${event.user_login || who} слишком много наград за минуту.`);
    return;
  }
  hits.push(now);
  rate.set(key, hits);
  const picked = rewardPacks.pick(pack);
  if (!picked) {
    await cancelIncomingRedemption(userKey, event,
      `@${event.user_login || who} в этой пачке пока нет файлов — баллы возвращены.`);
    return;
  }
  const ctx = queue.ctxFor(userKey);
  const linkedSiteUser = siteUserForTwitch(event.user_id, event.user_login);
  const walletKey = linkedSiteUser
    ? linkedSiteUser.id
    : queue.viewerKey(userKey, event.user_id || event.user_login || 'unknown');
  const twitchCost = Math.max(0,
    Number(event.reward && event.reward.cost) || Number(queue.settingsFor(userKey).rewardCost) || 0);
  const result = queue.addRandomItem(ctx, {
    pack, item: picked, requester: who, userId: walletKey, via: 'twitch',
    twitchId: event.user_id || '', twitchLogin: event.user_login || '', twitchCost
  });
  console.log(`[twitch:${userKey}] рандом ${who}: ${pack.name} -> ${result.ok ? 'в очереди' : result.error}`);
  if (!result.ok) {
    await cancelIncomingRedemption(userKey, event,
      `@${event.user_login || who} награда отклонена: ${result.error}.`);
    return;
  }
  registerRedemption(result.item.id, event.id, event.reward && event.reward.id, userKey,
    event.user_login || who);
  if (twitchCost > 0) {
    queue.noteTwitchSpend(walletKey, twitchCost);
    queue.addCoins(walletKey, queue.pointsToCoins(twitchCost));
  }
  maybeChitChat(userKey, 'order').catch(() => {});
}

const seenEvents = new Map();
async function onNotification(event, expectedUserKey) {
  const started = Date.now();

  // Сначала проверяем, что событие пришло через соединение своего канала.
  // Иначе чужая/дублированная подписка могла занять глобальный event id и
  // отбросить правильную копию события на websocket нужного канала.
  const bid = event.broadcaster_user_id;
  const ch = channelByBroadcaster(bid, expectedUserKey);
  if (!ch) { console.warn('[twitch] выкуп с неизвестного канала', bid); return; }
  if (event.id) {
    if (seenEvents.has(event.id)) return;
    seenEvents.set(event.id, Date.now());
    for (const [id, at] of seenEvents) if (Date.now() - at > 10 * 60e3) seenEvents.delete(id);
  }
  const userKey = ch.userKey;
  // Выкуп награды-скипа за баллы: снимает текущий трек и не попадает
  // в музыкальную очередь. Проверяем до всего остального.
  const chSettings = queue.settingsFor(userKey);
  const skipName = String(chSettings.skipRewardName || 'Скип трека').trim().toLowerCase();
  const evRewardId = String(event.reward?.id || '');
  const evRewardName = String(event.reward?.title || '').trim().toLowerCase();
  if (isSkipRedemption({
    skipId: ch.twitch.skipRewardId,
    skipName,
    evId: evRewardId,
    evName: evRewardName
  })) {
    await handleSkipRedemption(userKey, event);
    return;
  }
  // Рандом-награды проверяем до музыкальной: у пачки своя награда, и её
  // выкуп не должен уходить в YouTube-очередь даже со ссылкой в user_input.
  const pack = findRandomPack(userKey, event);
  if (pack) {
    await handleRandomRedemption(userKey, event, pack);
    return;
  }
  // Награды канала бывают разные. Принимаем выкуп, если совпал id награды
  // ИЛИ её название: у канала легко оказываются две копии «Заказать музыку»,
  // и жёсткий фильтр по одному id молча терял заказы (баллы списаны, трека нет).
  const wantId = String(ch.twitch.rewardId || '');
  const wantName = String(queue.settingsFor(userKey).rewardName || '').trim().toLowerCase();
  const evId = String(event.reward?.id || '');
  const evName = String(event.reward?.title || '').trim().toLowerCase();
  const input = String(event.user_input || '').trim();
  const idOk = !!(wantId && evId === wantId);
  const nameOk = !!(wantName && evName === wantName);
  // Только НАША награда (по id или точному названию) считается заказом.
  // Раньше любой выкуп со ссылкой в поле ввода принимался как музыкальный:
  // случайный клик по чужой награде («это не музыка») запускал трек.
  // Без настроенной награды принимаем лишь явную ссылку — так подхватывается
  // награда, которую стример создал сам в панели Twitch.
  if (!isMusicRedemption({ wantId, wantName, evId, evName, input })) return;
  // Награду пересоздали в Twitch (новый id) — принимаем по названию и
  // запоминаем новый id. Дальше она матчится уже по id.
  if (!idOk && evId && (nameOk || (!wantId && !wantName))) {
    ch.twitch.rewardId = evId;
    if (event.reward?.title) {
      if (ch.twitch.rewardTitle && ch.twitch.rewardTitle !== event.reward.title)
        ch.twitch.lastTitle = ch.twitch.rewardTitle;
      ch.twitch.rewardTitle = event.reward.title;
    }
    if (Number(event.reward?.cost) > 0)
      queue.settingsFor(userKey).rewardCost = Number(event.reward.cost);
    ch.twitch.rewardConsent = true;
    ch.twitch.rewardOptOut = false;
    queue.saveUsettings();
  }

  const key = `${userKey}|${event.user_id || event.user_login || 'unknown'}`;
  const now = Date.now();
  const hits = (rate.get(key) || []).filter(t => now - t < 60000);
  if (hits.length >= 12) {
    console.warn(`[twitch:${userKey}] слишком много выкупов от`, event.user_login);
    await cancelIncomingRedemption(userKey, event,
      `@${event.user_login || event.user_name || 'друг'} слишком много заказов за минуту.`);
    return;
  }
  hits.push(now);
  rate.set(key, hits);

  let url = orderUrlFromInput(input);
  if (!url && input && process.env.SKIP_YTDLP !== '1') {
    try { url = await resolveQuery(input); }
    catch (e) { console.warn('[twitch] поиск:', e.message); }
  }
  // Выкупы идут в очередь владельца того канала, с которого они пришли.
  const ctx = queue.ctxFor(userKey);
  const linkedSiteUser = siteUserForTwitch(event.user_id, event.user_login);
  const walletKey = linkedSiteUser
    ? linkedSiteUser.id
    : queue.viewerKey(userKey, event.user_id || event.user_login || 'unknown');
  // Цена выкупа в баллах канала на момент заказа: её и записываем в заказ,
  // чтобы статистика не зависела от будущих изменений цены награды.
  const twitchCost = Math.max(0,
    Number(event.reward && event.reward.cost) || Number(queue.settingsFor(userKey).rewardCost) || 0);
  const result = url
    ? queue.addTrack(ctx, {
        url, requester: event.user_name || event.user_login || 'гость',
        // Если зритель зарегистрирован на сайте — монеты и лимиты идут в его
        // аккаунт. Иначе кошелёк живёт в разрезе канала.
        userId: walletKey,
        via: 'twitch',
        // Цена заказа в монетах — по ней считаются доли стримеру/сайту и
        // кэшбэк зрителю, когда трек реально заиграет.
        orderValue: queue.orderPriceFor(userKey),
        // Даже без регистрации на сайте сохраняем Twitch-личность заказчика.
        twitchId: event.user_id || '',
        twitchLogin: event.user_login || '',
        twitchCost
      })
    : { ok: false, error: 'нужна ссылка на YouTube, Рутуб, VK, TikTok или другую площадку из списка' };
  console.log(`[twitch:${userKey}] выкуп ${event.user_name || key}: ${input || '(пусто)'} -> ${result.ok ? 'в очереди' : result.error} за ${Date.now() - started} мс`);
  if (!result.ok || result.existing) {
    await cancelIncomingRedemption(userKey, event, result.existing
      ? `@${event.user_login || event.user_name || 'друг'} это видео уже в очереди.`
      : `@${event.user_login || event.user_name || 'друг'} заказ за баллы отклонён: ${result.error}.`);
    return;
  }
  registerRedemption(result.item.id, event.id, event.reward?.id, userKey, event.user_login || event.user_name);
  // За баллы канала (реальные channel points) даём монеты сайта: 6% от баллов.
  // 150 баллов = 9 монет. Курс меняется владельцем в экономике сайта.
  if (twitchCost > 0) {
    // Зарегистрированному зрителю — в его кошелёк, гостю — в кошелёк этого канала.
    queue.noteTwitchSpend(walletKey, twitchCost);
    queue.addCoins(walletKey, queue.pointsToCoins(twitchCost));
  }
  // Подтягиваем логин и аватар из Twitch, чтобы профиль и поиск знали
  // заказчика даже без аккаунта на сайте.
  const twitchId = String(event.user_id || '');
  if (twitchId) {
    api(userKey, '/users?id=' + encodeURIComponent(twitchId)).then(async r => {
      if (!r || !r.ok) return;
      const p = (await r.json()).data?.[0];
      if (!p) return;
      const raw = ctx.q.items.find(i => i.id === result.item.id);
      if (!raw) return;
      if (p.login) raw.twitchLogin = String(p.login);
      if (p.display_name) raw.requester = String(p.display_name);
      if (p.profile_image_url) raw.avatar = String(p.profile_image_url);
      queue.changed(ctx);
    }).catch(() => {});
  }
  const placed = ctx.q.items.find(i => i.id === result.item.id);
  const orderLabel = String((placed && placed.title) || input || 'трек').slice(0, 80);
  queue.pushAlert(userKey, `Новый заказ: ${orderLabel}`, { useTemplate: true }).catch(() => {});
  if (placed && placed.status === 'pending') {
    const n = ctx.q.items.filter(i => i.status === 'pending').length;
    sendChat(userKey, `⏳ «${orderLabel}» на проверке. Мод: !approve ${n} / !reject ${n}`).catch(() => {});
  }
  maybeChitChat(userKey, 'order').catch(() => {});
}

// ---------- чат-команды ----------
// !sr <ссылка|название> — заказ, !song — что играет, !queue — очередь,
// !voteskip — голос за скип, !wrongsong — отменить свой последний заказ.

// Бот шлёт сообщения от лица broadcaster, поэтому EventSub видит ИХ как
// обычные сообщения канала (бейджа 'bot' нет). Невидимая метка помогает,
// но Twitch может её вырезать, поэтому дополнительно запоминаем текст своих
// сообщений: эхо от Twitch («кусь» в ответе бота) не должно вызывать второй ответ.
const BOT_MARK = '\u200B';
const botEcho = new Map();        // userKey -> [{ t: нормализованный текст, at }]
const botSpokeAt = new Map();     // userKey -> когда бот последний раз писал в чат
const ECHO_TTL_MS = 120e3;
const normChat = s => String(s || '').replace(/[\u200B-\u200D\uFEFF]/g, '')
  .replace(/\s+/g, ' ').trim().toLowerCase();
function rememberBotText(userKey, text) {
  const t = normChat(text);
  if (!t) return;
  const now = Date.now();
  const arr = (botEcho.get(userKey) || []).filter(x => now - x.at < ECHO_TTL_MS);
  arr.push({ t, at: now });
  if (arr.length > 60) arr.shift();
  botEcho.set(userKey, arr);
  botSpokeAt.set(userKey, now);
}
function isOwnBotEcho(userKey, text, fromBroadcaster) {
  const t = normChat(text);
  if (!t) return false;
  const now = Date.now();
  const arr = botEcho.get(userKey) || [];
  for (let i = arr.length - 1; i >= 0; i--) {
    if (now - arr[i].at > ECHO_TTL_MS) break;
    if (arr[i].t === t) return true;
  }
  // Эхо приходит от лица самого канала сразу после нашей отправки.
  if (fromBroadcaster && now - (botSpokeAt.get(userKey) || 0) < 15000) return true;
  return false;
}
async function sendChat(userKey, text) {
  const t = twitchOf(userKey);
  if (!t.broadcasterId) return false;
  try {
    const sent = BOT_MARK + String(text);
    const r = await api(userKey, '/chat/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ broadcaster_id: t.broadcasterId, sender_id: t.broadcasterId,
        message: [...sent].slice(0, 500).join('') })
    });
    if (r && !r.ok) {
      const txt = await r.text();
      console.warn(`[twitch:${userKey}] chat send ${r.status}:`, txt.slice(0, 160));
      return false;
    }
    if (r && r.ok) rememberBotText(userKey, sent);
    return !!r && r.ok;
  } catch (e) { console.warn(`[twitch:${userKey}] chat send:`, e.message); return false; }
}

// Редкие «живые» реплики в чат — не спам: не чаще раза в 10 минут на канал.
const chitChatLast = new Map();
const CHIT = {
  order: [
    'Заказ принят, проверяю и скоро включу 🎶',
    'Вижу заказ за баллы — уже в работе 👀',
    'Ок, добавил в очередь. Спасибо! 🙌'
  ],
  bot: [
    'Бот-модератор на связи, заказы проверяю сам 🤖',
    'Я тут слежу за порядком — писать вручную не надо 😉'
  ]
};
async function maybeChitChat(userKey, kind) {
  if (!twitchOf(userKey).broadcasterId) return;
  if (Date.now() - (chitChatLast.get(userKey) || 0) < 10 * 60 * 1000) return;
  if (Math.random() > 0.35) return;
  const arr = CHIT[kind] || [];
  if (!arr.length) return;
  chitChatLast.set(userKey, Date.now());
  await sendChat(userKey, arr[Math.floor(Math.random() * arr.length)]);
}

// AI-ответы по ключевым словам. В отличие от CHIT выше, текст каждый раз
// придумывается моделью с учётом сообщения зрителя. 18+ задаётся на канале.
const aiReplyLast = new Map();
const AI_REPLY_COOLDOWN_MS = 20e3;
// TTS: озвучка через браузерный синтез в OBS-виджете; текст шлём в
// /api/alerts/push с пометкой tts, а кулдаун и фильтр проверяем здесь.
const ttsLast = new Map();
function maybeTts(channelKey, text, s) {
  if (!s || s.ttsEnabled !== true) return;
  const cool = Math.max(0, Number(s.ttsCooldownSec) || 0) * 1000;
  const now = Date.now();
  if (now - (ttsLast.get(channelKey) || 0) < cool) return;
  const bad = Array.isArray(s.bannedWords) && s.bannedWords.length
    ? s.bannedWords.some(w => w && text.toLowerCase().includes(String(w).toLowerCase())) : false;
  if (bad) return;
  ttsLast.set(channelKey, now);
  const spoken = String(text || '').replace(/@/g, '').replace(/\s+/g, ' ').trim().slice(0, 240);
  if (!spoken) return;
  // Локальная очередь оповещений: OBS-виджет читает её и озвучивает через
  // speechSynthesis. Раньше здесь ошибочно дёргался Twitch API.
  queue.pushAlert(channelKey, spoken, { tts: true, voice: s.ttsVoice || '', banner: false }).catch(() => {});
}
function logAiChat(entry) {
  try {
    const list = store.get('aiChatLog', []);
    const log = Array.isArray(list) ? list.slice() : [];
    log.push({ at: Date.now(), ...entry });
    store.set('aiChatLog', log.slice(-100));
  } catch {}
}
const AI_DEFAULT_KEYWORDS = ['кусь'];
const AI_DEFAULT_ACTIONS = ['обнял', 'обняла', 'обнять'];
async function maybeAiReply(userKey, event, who, keyword, text, s) {
  const now = Date.now();
  const ck = `${userKey}|${String(who).toLowerCase()}|${keyword}`;
  if (now - (aiReplyLast.get(ck) || 0) < AI_REPLY_COOLDOWN_MS) return;
  aiReplyLast.set(ck, now);
  if (aiReplyLast.size > 1000) {
    for (const [k, at] of aiReplyLast) if (now - at > 60 * 60e3) aiReplyLast.delete(k);
  }
  let answer = '';
  try {
    answer = await aiChat.generate({
      channel: twitchOf(userKey).login || '', who, keyword, text,
      adult: s.aiAdult === true
    });
  } catch (e) {
    console.warn(`[twitch:${userKey}] AI-ответ:`, e.message);
    return;
  }
  if (answer) {
    const ok = await sendChat(userKey, `@${who} ${answer}`);
    if (ok) maybeTts(userKey, `@${who} ${answer}`, s);
    logAiChat({ channel: userKey, who, trigger: keyword, text, answer });
  }
}

// «Обнял @ник» и похожие действия: отдельная реплика про упомянутого зрителя.
const aiActionLast = new Map();
async function maybeAiAction(userKey, who, target, action, text, s) {
  const now = Date.now();
  const ck = `${userKey}|${String(who).toLowerCase()}|act`;
  if (now - (aiActionLast.get(ck) || 0) < AI_REPLY_COOLDOWN_MS) return;
  aiActionLast.set(ck, now);
  if (aiActionLast.size > 1000) {
    for (const [k, at] of aiActionLast) if (now - at > 60 * 60e3) aiActionLast.delete(k);
  }
  let answer = '';
  try {
    answer = await aiChat.generateAction({
      channel: twitchOf(userKey).login || '', who, target, action, text,
      adult: s.aiAdult === true
    });
  } catch (e) {
    console.warn(`[twitch:${userKey}] AI-действие:`, e.message);
    return;
  }
  if (answer) {
    await sendChat(userKey, `@${who} ${answer}`);
    logAiChat({ channel: userKey, who, trigger: action + ' @' + target, text, answer });
  }
}

const BADGES = { broadcaster: 5, moderator: 4, vip: 3, subscriber: 2, founder: 2 };
function chatterRank(event) {
  let rank = 0;
  for (const b of event.badges || []) {
    const r = BADGES[b.set_id] ?? (b.set_id === 'subscriber' ? 2 : 0);
    if (r > rank) rank = r;
  }
  // фолловеры без бейджа подписки не отличить — считаем обычными
  return rank;
}
const RANK_MIN = { all: 0, sub: 2, vip: 3, mod: 4 };
function chatRoleOk(userKey, event) {
  const s = queue.settingsFor(userKey);
  const min = RANK_MIN[s.chatMinRole] ?? 0;
  return chatterRank(event) >= min;
}

// активные викторины канала: userKey -> { q, answers, prize, at, until, by }
const activeQuizzes = new Map();
// голоса за скип: userKey -> { at, tracks: Map<trackId, {votes, need}> }
const skipVotes = new Map();
setInterval(() => {
  const now = Date.now();
  pruneMap(rate, 60e3, now);
  pruneMap(seenEvents, 10 * 60e3, now);
  pruneMap(chitChatLast, 10 * 60e3, now);
  pruneMap(skipVotes, 60 * 60e3, now);
}, 10 * 60e3).unref();

// Журнал живых сообщений чата (не бот-ответов). Нужно, чтобы владелец мог
// посмотреть, что человек с ником enenot_ сам писал и в каком канале.
// Держим в памяти процесса: это короткая история, а не постоянное хранилище.
const humanChatLog = [];
function rememberHumanChat(entry) {
  humanChatLog.push({ at: Date.now(), ...entry });
  if (humanChatLog.length > 1000) humanChatLog.splice(0, humanChatLog.length - 1000);
}
function getHumanChat() { return humanChatLog.slice(); }

// ---- оповещения Twitch: follow / sub / raid / bits ----
async function onAlertEvent(type, event, expectedUserKey) {
  const ch = channelByBroadcaster(event.broadcaster_user_id || event.to_broadcaster_user_id, expectedUserKey);
  if (!ch) return;
  const userKey = ch.userKey;
  const kind = ALERT_TYPES[type];
  const who = event.user_name || event.user_login || 'зритель';
  let text = '';
  if (kind === 'follow') text = `🎉 Новый фолловер: @${who}`;
  else if (kind === 'sub') {
    const tier = Math.max(1, Number(String(event.tier || '1000').replace(/\D/g, '') || 1000) / 1000) || 1;
    text = event.is_gift
      ? `🎁 @${who} получил подписку в подарок (Tier ${tier})`
      : `⭐ @${who} оформил подписку (Tier ${tier})`;
  } else if (kind === 'bits') text = `💎 @${who} задонатил ${Number(event.bits) || 0} бит`;
  else if (kind === 'raid') text = `🚀 Рейд от @${who}: ${Number(event.viewers) || 0} зрителей`;
  if (!text) return;
  await queue.pushAlert(userKey, text, { useTemplate: true });
}

async function onStreamOnline(event, expectedUserKey) {
  const ch = channelByBroadcaster(event.broadcaster_user_id, expectedUserKey);
  if (!ch) return;
  await queue.notifyDiscord(ch.userKey, `🔴 Стрим онлайн: https://www.twitch.tv/${encodeURIComponent(ch.twitch?.login || '')}`);
}

// ---- фоновые таймеры: авто-сообщения чата и завершение розыгрышей ----
const timerLast = new Map();
const lastChatAt = new Map();
function startTimers() {
  const tick = () => {
    const now = Date.now();
    for (const c of channels()) {
      const key = c.userKey;
      const s = queue.settingsFor(key);
      if (s.chatEnabled === false) continue;
      if (!conns.has(key)) continue;
      // Авто-сообщение идёт только в «живой» чат: было сообщение за 20 минут.
      if (now - (lastChatAt.get(key) || 0) > 20 * 60e3) continue;
      const timers = Array.isArray(s.chatTimers) ? s.chatTimers : [];
      for (let i = 0; i < timers.length; i++) {
        const t = timers[i];
        const every = Math.max(60, Number(t.seconds) || 600) * 1000;
        const k = `${key}|${i}|${t.text}`;
        if (now - (timerLast.get(k) || 0) < every) continue;
        timerLast.set(k, now);
        sendChat(key, t.text).catch(() => {});
        break; // не больше одного авто-сообщения за тик
      }
      // Розыгрыш истёк — объявляем победителя сами.
      const exp = giveaway.expireIfNeeded(key);
      if (exp && exp.winner) {
        sendChat(key, `🎉 Победитель розыгрыша «${exp.prize}»: @${exp.winner}! Участников: ${exp.entries}`).catch(() => {});
        queue.pushAlert(key, `🎉 Победитель «${exp.prize}»: @${exp.winner}`).catch(() => {});
      }
    }
    for (const [k, at] of timerLast) if (now - at > 7 * 24 * 3600e3) timerLast.delete(k);
    for (const [k, at] of lastChatAt) if (now - at > 60 * 60e3) lastChatAt.delete(k);
  };
  const iv = setInterval(tick, 5000);
  if (iv.unref) iv.unref();
  return iv;
}
let timersStarted = false;

async function onChatMessage(event, expectedUserKey) {
  const userKey = channelByBroadcaster(event.broadcaster_user_id, expectedUserKey)?.userKey;
  if (!userKey) return;
  const s = queue.settingsFor(userKey);
  if (s.chatEnabled === false) return;
  const text = String(event.message?.text || '').trim();
  // Свои же сообщения приходят из EventSub как сообщения канала (бот шлёт от
  // лица broadcaster). Метка невидима в чате, а текст своих сообщений помним:
  // даже если Twitch вырежет метку, эхо не вызовет второй ответ.
  const fromBroadcaster = String(event.chatter_user_id || '') === String(event.broadcaster_user_id || '');
  if (text.includes(BOT_MARK) || isOwnBotEcho(userKey, text, fromBroadcaster)) return;
  const chatterLogin = String(event.chatter_user_login || '').toLowerCase();
  if (chatterLogin) rememberHumanChat({
    channel: userKey, channelLogin: twitchOf(userKey).login || '',
    who: chatterLogin, name: String(event.chatter_user_name || chatterLogin).slice(0, 60),
    text: text.slice(0, 500)
  });
  // «Уши» слушают ВЕСЬ чат, а не только команды: сообщение прогоняется через
  // риск-маркеры; в журнал «мозга» попадают только сообщения с score >= порога,
  // и то в виде хэша текста, а не самого текста.
  try { queue.hearChat(userKey, event, text); } catch {}
  const prefix = String(s.chatPrefix || '!');
  // не отвечаем ботам и самим себе-спамом
  const badges = event.badges || [];
  if (badges.some(b => b.set_id === 'bot')) return;
  if (!chatRoleOk(userKey, event)) return;

  lastChatAt.set(userKey, Date.now());
  const say = msg => sendChat(userKey, msg);
  const ctx = queue.ctxFor(userKey);
  // Кошелёк привязан к каналу: у каждого стримера свои монеты зрителя.
  const uid = queue.viewerKey(userKey, event.chatter_user_id || event.chatter_user_login);
  // AI обрабатываем ДО команд: зритель может написать просто «кусь» или
  // «обнял @ник», без ! и префикса. Команды не перехватываем, чтобы не
  // отвечать дважды.
  const isCommand = text.toLowerCase().startsWith(prefix.toLowerCase());
  const low = text.toLowerCase();
  const who = event.chatter_user_name || event.chatter_user_login || 'зритель';

  // Мини-игра «викторина»: ответ зрителя обычным сообщением.
  const quiz = activeQuizzes.get(userKey);
  if (quiz) {
    if (Date.now() > quiz.until) activeQuizzes.delete(userKey);
    else if (!isCommand && games.quizAnswerOk(quiz, text)) {
      activeQuizzes.delete(userKey);
      queue.addCoins(uid, quiz.prize);
      say(`✅ @${who} угадал: ${quiz.q} Ответ: ${quiz.answers[0]}. +${quiz.prize} монет!`).catch(() => {});
      return;
    }
  }

  // TTS: при включённой галочке читаем сообщения зрителей (не команды).
  if (!isCommand && s.ttsEnabled && s.ttsReadChat) maybeTts(userKey, `${who}: ${text}`, s);

  if (!isCommand && s.aiChatEnabled !== false) {
    // «обнял @ник», «обняла @ник» — отдельный игривый ответ про упомянутого.
    const actions = Array.isArray(s.aiActions) && s.aiActions.length
      ? s.aiActions : AI_DEFAULT_ACTIONS;
    const mention = text.match(/@([A-Za-zА-Яа-яЁё0-9_]{3,25})/);
    // Сначала длинные слова: «обняла» не должна срабатывать как «обнял».
    const action = mention && actions.slice()
      .sort((a, b) => String(b).length - String(a).length)
      .find(w => w && low.includes(String(w).toLowerCase()));
    if (action) maybeAiAction(userKey, who, mention[1], action, text, s).catch(() => {});
    // Старые настройки могли получить пустой массив при миграции — бот тогда
    // был включён, но не реагировал ни на что. Возвращаем рабочий дефолт.
    const words = Array.isArray(s.aiKeywords) && s.aiKeywords.length ? s.aiKeywords : AI_DEFAULT_KEYWORDS;
    const keyword = !action && words.find(w => w && low.includes(String(w).toLowerCase()));
    if (keyword) maybeAiReply(userKey, event, who, keyword, text, s).catch(() => {});
  }
  // Приветствия новичков: configurable список фраз + приветствие по первому слову в чате.
  if (s.welcomeEnabled && Array.isArray(s.greetings) && s.greetings.length && !isCommand) {
    const welKey = `welcome:${userKey}|${String(event.chatter_user_id || '').toLowerCase()}`;
    if (!aiReplyLast.has(welKey)) {
      aiReplyLast.set(welKey, Date.now());
      const phrase = s.greetings[Math.floor(Math.random() * s.greetings.length)]
        .replace(/\{who\}/g, '@' + who);
      say(phrase).catch(() => {});
    }
  }

  // Giveaway: зритель просто пишет слово награды (по умолчанию !giveaway).
  // Поддерживаем и команду, и Participation без префикса, чтобы не путать с !sr.
  const ga = giveaway.expireIfNeeded(userKey);
  if (ga && ga.winner) say(`🎉 Победитель розыгрыша «${ga.prize}»: @${ga.winner}! Поздравляем!`).catch(() => {});
  const activeGa = giveaway.activeOf(userKey);
  if (activeGa && text.toLowerCase().trim() === activeGa.keyword.toLowerCase()) {
    const rank = chatterRank(event);
    const r = giveaway.enter(userKey, event.chatter_user_login || who, rank);
    if (r.ok) say(`🎁 @${who}, ты в розыгрыше «${activeGa.prize}»! Участников: ${r.entries}`).catch(() => {});
    else if (r.why === 'role') say(`@${who}, для этого розыгрыша нужна подписка/VIP/модератор`).catch(() => {});
    return;
  }

  if (!isCommand) return;

  const body = text.slice(prefix.length).trim();
  const [cmdRaw, ...rest] = body.split(/\s+/);
  const cmd = String(cmdRaw || '').toLowerCase();
  const arg = rest.join(' ').trim();

  // Свои команды стримера — проверяем раньше встроенных.
  if (Array.isArray(s.customCommands)) {
    const custom = s.customCommands.find(c => c.name === cmd);
    if (custom) {
      const ck = `custom:${userKey}|${cmd}|${String(event.chatter_user_id || '').toLowerCase()}`;
      const last = aiReplyLast.get(ck) || 0;
      if (Date.now() - last < (custom.cooldownSec || 0) * 1000) return;
      aiReplyLast.set(ck, Date.now());
      return say(custom.text.replace(/\{who\}/g, who).replace(/\{channel\}/g, twitchOf(userKey).login || ''));
    }
  }
  if ((cmd === 'uptime' || cmd === 'аптайм') && twitchOf(userKey).broadcasterId) {
    try {
      const r = await api(userKey, '/streams?user_id=' + encodeURIComponent(twitchOf(userKey).broadcasterId));
      const st = r && r.ok ? (await r.json()).data?.[0] : null;
      if (!st) return say('Сейчас стрим не идёт');
      const mins = Math.floor((Date.now() - new Date(st.started_at).getTime()) / 60000);
      return say(`⏱ Стрим идёт ${Math.floor(mins / 60)} ч ${mins % 60} мин`);
    } catch { return say('Не удалось узнать время стрима'); }
  }
  if (cmd === 'shoutout' || cmd === 'со') {
    const target = (arg || '').replace(/^@/, '').slice(0, 40);
    return target ? say(`📣 Загляните к @${target}: https://www.twitch.tv/${encodeURIComponent(target)}`) : say(`Использование: ${prefix}so <ник>`);
  }
  if (cmd === 'giveaway' || cmd === 'розыгрыш' || cmd === 'лотерея') {
    const rank = chatterRank(event);
    if (rank < 4) return say('Запускать и останавливать розыгрыш может модератор или стример');
    const sub = arg.split(/\s+/)[0] || '';
    if (sub === 'стоп' || sub === 'stop' || sub === 'закрыть') {
      const res = giveaway.stop(userKey, true);
      if (!res.ok) return say('Активного розыгрыша нет');
      if (res.winner) queue.pushAlert(userKey, `🎉 Победитель «${res.prize}»: @${res.winner}`).catch(() => {});
      return say(res.winner
        ? `🎉 Победитель розыгрыша «${res.prize}»: @${res.winner}! Участников: ${res.entries}`
        : `Розыгрыш закрыт: участников не было`);
    }
    if (sub === 'старт' || sub === 'start' || sub === 'создать') {
      const restArg = arg.slice(sub.length).trim();
      const secMatch = restArg.match(/(\d+)\s*(?:с|сек|min|мин|м)?/i);
      const durationSec = secMatch ? Number(secMatch[1]) : 120;
      const prize = restArg.replace(secMatch && secMatch[0] || '', '').trim() || 'приз';
      const g = giveaway.start(userKey, { prize, durationSec, createdBy: who });
    queue.pushAlert(userKey, `🎁 Розыгрыш «${g.prize}» начался! Пиши ${g.keyword}`).catch(() => {});
      return say(`🎁 Розыгрыш «${g.prize}» начался! Пиши ${g.keyword} в чат. Итог через ${Math.round((g.endsAt - Date.now()) / 1000)} с`);
    }
    const cur = giveaway.activeOf(userKey);
    if (!cur) return say(`Активного розыгрыша нет. Модератор: ${prefix}giveaway старт <приз> <секунд>`);
    return say(`🎁 Розыгрыш «${cur.prize}»: пиши ${cur.keyword}, участников ${Object.keys(cur.entries).length}`);
  }
  // Модерация из чата: VIP/модераторы/стример одобряют и отклоняют заказы
  // без панели. Номера соответствуют списку !pending.
  const rankNow = chatterRank(event);
  if (cmd === 'pending' || cmd === 'мод' || cmd === 'проверка') {
    if (rankNow < 3) return;
    const list = ctx.q.items.filter(i => i.status === 'pending');
    if (!list.length) return say('Заказов на проверке нет');
    return say('На проверке: ' + list.slice(0, 8).map((i, n) =>
      `${n + 1}. ${String(i.title || i.youtubeId || 'трек').slice(0, 40)} (${i.requester || '?'})`).join(' | ') +
      ` — ${prefix}approve N или ${prefix}reject N`);
  }
  if (cmd === 'approve' || cmd === 'одобрить' || cmd === 'reject' || cmd === 'отклонить') {
    if (rankNow < 3) return say('Одобрять и отклонять могут VIP, модераторы и стример');
    const yes = cmd === 'approve' || cmd === 'одобрить';
    const pendingList = ctx.q.items.filter(i => i.status === 'pending');
    if (!pendingList.length) return say('Заказов на проверке нет');
    const keyArg = arg.replace(/^#/, '').trim();
    let item = pendingList.find(i => i.id === keyArg);
    if (!item) {
      const n = Number(keyArg);
      if (Number.isInteger(n) && n >= 1 && n <= pendingList.length) item = pendingList[n - 1];
    }
    if (!item) return say(`Нет заказа с номером ${keyArg || '?'}. Список: ${prefix}pending`);
    if (yes) queue.approvePending(ctx, item); else queue.rejectPending(ctx, item);
    const label = String(item.title || item.youtubeId || 'трек').slice(0, 60);
    return say(yes ? `✅ @${who} одобрил: ${label}` : `❌ @${who} отклонил: ${label}`);
  }
  // Мини-игры: факт, шар, рулетка на монеты, викторина.
  if (cmd === 'fact' || cmd === 'факт') return say(`💡 ${games.fact()}`);
  if (cmd === '8ball' || cmd === 'шар') return say(`🎱 ${games.eightBall()}`);
  if (cmd === 'roulette' || cmd === 'рулетка' || cmd === 'казино') {
    const raw = arg.trim().toLowerCase();
    if (!raw) return say(`Использование: ${prefix}рулетка <ставка|всё>`);
    const bal = queue.balanceOf(uid).balance;
    const bet = ['всё', 'все', 'all', 'вабанк', 'ва-банк'].includes(raw) ? bal : Math.round(Number(raw));
    if (!Number.isFinite(bet) || bet < 1) return say('Ставка должна быть числом от 1 монеты');
    if (bet > bal) return say(`${who}, не хватает монет: у тебя ${bal}`);
    if (!queue.spendCoins(uid, bet)) return say(`${who}, не удалось списать ставку`);
    const res = games.roulette(bet);
    if (res.win) {
      queue.addCoins(uid, res.payout);
      return say(`🎰 @${who}: победа! Ставка ${bet} → +${res.payout - bet} монет (баланс ${queue.balanceOf(uid).balance})`);
    }
    return say(`🎰 @${who}: мимо. −${bet} монет (баланс ${queue.balanceOf(uid).balance})`);
  }
  if (cmd === 'quiz' || cmd === 'викторина') {
    if (activeQuizzes.has(userKey)) return say('Викторина уже идёт — отвечай в чат!');
    const quizNew = games.newQuiz();
    activeQuizzes.set(userKey, { ...quizNew, by: who });
    return say(`❓ Викторина: ${quizNew.q} Первый правильный ответ в чат = +${quizNew.prize} монет. 90 секунд.`);
  }

  if (cmd === 'sr' || cmd === 'request' || cmd === 'заказ') {
    if (!arg) return say(`Использование: ${prefix}sr <ссылка на YouTube/Рутуб/VK/TikTok или название>`);
    let url = orderUrlFromInput(arg);
    if (!url && process.env.SKIP_YTDLP !== '1') {
      try { url = await resolveQuery(arg); } catch {}
    }
    if (!url) return say('Не нашёл трек — пришли ссылку на YouTube, Рутуб, VK, TikTok или другую площадку из списка');
    const result = queue.addTrack(ctx, { url, requester: who, userId: uid, via: 'chat' });
    if (!result.ok) return say(`⚠ ${who}: ${result.error}`);
    const st = result.item.status === 'pending' ? ' — на проверке у стримера' : '';
    return say(`✅ ${who}, трек в очереди${st}!`);
  }
  if (cmd === 'song' || cmd === 'сейчас') {
    const cur = queue.activeItem(ctx);
    const item = cur || ctx.q.items.filter(i => i.status === 'queued').sort(queue.orderQueued)[0];
    if (!item) return say('Очередь пуста — закажи первый трек!');
    const stateTxt = cur ? 'Сейчас играет' : 'Следующий';
    return say(`🎵 ${stateTxt}: ${item.title || item.youtubeId} — заказал ${item.requester}`);
  }
  if (cmd === 'queue' || cmd === 'очередь') {
    const up = ctx.q.items.filter(i => i.status === 'queued').sort(queue.orderQueued).slice(0, 5);
    if (!up.length) return say('Очередь пуста');
    const list = up.map((i, n) => `${n + 1}. ${i.title || i.youtubeId}`).join(' | ');
    return say(`📃 Очередь: ${list}`);
  }
  // мгновенный скип — только для модераторов/владельца канала (бейджи)
  if ((cmd === 'skip' || cmd === 'скип') && chatterRank(event) >= 4) {
    const cur = queue.activeItem(ctx);
    if (!cur) return say('Сейчас ничего не играет');
    queue.finish(ctx, cur.id, 'skipped', { by: who, how: '!skip' });
    return say(`⏭ ${who} пропустил трек`);
  }
  if (cmd === 'voteskip' || cmd === 'голос') {
    const cur = queue.activeItem(ctx);
    if (!cur) return say('Сейчас ничего не играет');
    const need = Math.max(0, Math.round(Number(queue.effSettings(userKey).voteSkipNeed) || 0));
    if (!need) return; // 0 = голосование выключено владельцем канала
    if (!skipVotes.has(userKey)) skipVotes.set(userKey, { at: Date.now(), tracks: new Map() });
    const entry = skipVotes.get(userKey);
    entry.at = Date.now();
    const m = entry.tracks;
    if (!m.has(cur.id)) m.set(cur.id, { votes: new Set(), need });
    const v = m.get(cur.id);
    if (v.votes.has(uid)) return say(`${who}, ты уже голосовал`);
    v.votes.add(uid);
    const left = v.need - v.votes.size;
    if (left <= 0) {
      m.delete(cur.id);
      queue.finish(ctx, cur.id, 'skipped', { by: who, how: '!voteskip' });
      return say(`⏭ ${who} и ещё ${v.votes.size - 1} — трек пропущен!`);
    }
    return say(`🗳 ${who}: за скип ${v.votes.size}/${v.need} (ещё ${left})`);
  }
  if (cmd === 'priority' || cmd === 'приоритет') {
    const cost = Math.max(0, Number(s.priorityCost) || 0);
    if (!arg) return say(`Использование: ${prefix}priority <ссылка> — заказ вне очереди за ${cost} монет`);
    if (cost > 0 && !queue.spendCoins(uid, cost)) {
      const bal = queue.balanceOf(uid).balance;
      return say(`🪙 ${who}, не хватает монет: у тебя ${bal}, нужно ${cost}. Заказывай треки — монеты капают за эфир!`);
    }
    let url = orderUrlFromInput(arg);
    if (!url && process.env.SKIP_YTDLP !== '1') {
      try { url = await resolveQuery(arg); } catch {}
    }
    if (!url) { if (cost > 0) queue.refundCoins(uid, cost); return say('Не нашёл трек — пришли ссылку на YouTube, Рутуб, VK, TikTok или другую площадку из списка'); }
    const result = queue.addTrack(ctx, {
      url, requester: who, userId: uid, via: 'chat', priority: true,
      // paid запоминаем, чтобы отмена приоритетного заказа вернула монеты.
      paid: cost
    });
    if (!result.ok || result.existing) {
      if (cost > 0) queue.refundCoins(uid, cost);
      return say(result.existing
        ? `⚠ ${who}: этот трек уже в очереди — монеты возвращены`
        : `⚠ ${who}: ${result.error}`);
    }
    return say(`⭐ ${who}, приоритетный заказ в очереди! (−${cost} 🪙)`);
  }
  if (cmd === 'youtube' || cmd === 'ютуб' || cmd === 'запрет' || cmd === 'zapret') {
    // Это не системное изменение: бот просто даёт зрителям ссылку на инструмент,
    // который они при желании ставят у себя. Сайт и Render его не запускают.
    return say('YouTube не открывается? Zapret для Windows: https://github.com/flowseal/zapret-discord-youtube/releases — запускать от админа, на свой страх.');
  }
  if (cmd === 'history' || cmd === 'история') {
    const done = ctx.q.items.filter(i => i.status === 'done').slice(-5).reverse();
    if (!done.length) return say('История пуста');
    return say('🕘 Недавно играло: ' + done.map(i => i.title || i.youtubeId).join(' | '));
  }
  if (cmd === 'баланс' || cmd === 'coins' || cmd === 'мои') {
    const bal = queue.balanceOf(uid);
    const active = ctx.q.items.filter(i => i.userId === uid && ['pending', 'queued', 'starting', 'playing'].includes(i.status)).length;
    return say(`🪙 ${who}: ${bal.balance} монет (всего заработано ${bal.totalEarned || 0}), активных заказов: ${active}`);
  }
  if (cmd === 'wrongsong' || cmd === 'отмена') {
    // отмена своего последнего активного заказа
    const mine = ctx.q.items
      .filter(i => i.userId === uid && ['pending', 'queued'].includes(i.status))
      .sort((a, b) => queue.orderTime(b) - queue.orderTime(a))[0];
    if (!mine) return say(`${who}, у тебя нет активных заказов`);
    // Общий путь отмены: возврат баллов Twitch + уведомление + освобождение /media.
    queue.cancelQueued(ctx, mine, 'отменён зрителем');
    return say(`🗑 ${who}, заказ «${mine.title || mine.youtubeId}» отменён, баллы возвращены`);
  }
}

function connect(userKey, url = EVENTSUB_WS) {
  const prev = conns.get(userKey);
  if (prev?.reconnectTimer) { clearTimeout(prev.reconnectTimer); prev.reconnectTimer = null; }
  const socket = new WebSocket(url);
  const conn = { ws: socket, reconnectTimer: null, keepaliveTimer: null, seconds: 10 };
  conns.set(userKey, conn);

  const arm = () => {
    clearTimeout(conn.keepaliveTimer);
    conn.keepaliveTimer = setTimeout(() => {
      console.warn(`[twitch:${userKey}] EventSub keepalive timeout, переподключаюсь`);
      try { socket.close(); } catch {}
    }, Math.max(10, conn.seconds) * 1000 + 3000);
  };

  socket.on('message', async buf => {
    try {
      const m = JSON.parse(buf.toString());
      const type = m.metadata?.message_type;
      if (type === 'session_welcome') {
        arm();
        if (prev?.ws && prev.ws !== socket && prev.ws.readyState === 1) { try { prev.ws.close(); } catch {} }
        const sid = m.payload?.session?.id;
        conn.seconds = Number(m.payload?.session?.keepalive_timeout_seconds) || 10;
        if (sid) {
          await subscribe(sid, userKey);
          // Кабинет подключён — забираем то, что он о себе сообщает, чтобы
          // профиль подстроился под этот канал.
          startChannelInfoLoop();
        }
      } else if (type === 'session_keepalive') {
        arm();
      } else if (type === 'session_reconnect') {
        const target = m.payload?.reconnect_url;
        if (target) { clearTimeout(conn.keepaliveTimer); connect(userKey, target); }
      } else if (type === 'notification' && ALL_SUB_TYPES.has(m.metadata?.subscription_type)) {
        arm();
        const st = m.metadata.subscription_type;
        const ev = m.payload?.event || {};
        if (st === CHAT_TYPE) await onChatMessage(ev, userKey);
        else if (st === EVENT_TYPE) await onNotification(ev, userKey);
        else if (st === ONLINE_TYPE) await onStreamOnline(ev, userKey);
        else if (ALERT_TYPES[st]) await onAlertEvent(st, ev, userKey);
      }
    } catch (e) { console.error('[twitch] EventSub:', e.message); }
  });
  socket.on('error', e => console.error(`[twitch:${userKey}] EventSub socket:`, e.message));
  socket.on('close', () => {
    clearTimeout(conn.keepaliveTimer);
    conn.ws = null;
    // Соединение уже заменили (переподписка/реконнект) — ничего не делаем.
    if (conns.get(userKey) !== conn) return;
    if (!channels().some(c => c.userKey === userKey)) { conns.delete(userKey); return; }
    if (conn.reconnectTimer) return;
    conn.reconnectTimer = setTimeout(() => { conn.reconnectTimer = null; connect(userKey); }, 5000);
  });
}

// Переподписка при изменении настроек одного канала. Не трогаем сокеты
// остальных каналов: иначе смена награды у одного стримера рвёт выкупы у всех.
let resubTimer = null;
const resubKeys = new Set();
let resubAll = false;
function scheduleResubscribe(userKey = null) {
  if (userKey) resubKeys.add(userKey); else resubAll = true;
  clearTimeout(resubTimer);
  resubTimer = setTimeout(() => {
    const keys = resubAll ? null : new Set(resubKeys);
    resubAll = false;
    resubKeys.clear();
    const chans = channels();
    const active = new Set(chans.map(c => c.userKey));
    const keysToReconnect = keys ? [...keys].filter(k => active.has(k)) : [...active];
    const keysToClose = keys ? [...keys] : [...conns.keys()];
    for (const k of keysToClose) {
      const conn = conns.get(k);
      if (!conn) continue;
      if (conn.reconnectTimer) { clearTimeout(conn.reconnectTimer); conn.reconnectTimer = null; }
      if (!active.has(k)) { conns.delete(k); }
      try { conn.ws?.close(); } catch {}
    }
    for (const k of keysToReconnect) connect(k);
  }, 3000);
}

// Разовый перенос старых открытых токенов из usettings в зашифрованную
// секцию 'secrets'. Без этого они так и остались бы в KV открытым текстом.
function migrateSecrets() {
  const us = queue.allUsettings();
  let moved = 0;
  for (const key of Object.keys(us)) {
    const t = us[key] && us[key].twitch;
    if (!t) continue;
    const patch = {};
    if (t.accessToken) patch.accessToken = sec.seal(t.accessToken);
    if (t.refreshToken) patch.refreshToken = sec.seal(t.refreshToken);
    if (t.clientSecret) patch.clientSecret = sec.seal(t.clientSecret);
    if (!Object.keys(patch).length) continue;
    saveSec(key, patch);
    delete t.accessToken;
    delete t.refreshToken;
    delete t.clientSecret;
    moved++;
  }
  if (moved) {
    queue.saveUsettings();
    console.log(`[secrets] перенесено каналов с токенами: ${moved}`);
  }
}

// Значения, попавшие в 'secrets' до появления TOKEN_KEY, лежат открытыми.
// При старте с ключом дожимаем их в шифр — иначе окно так и останется.
function sealStored() {
  if (!sec.enabled()) return;
  const all = allSecrets();
  let changed = 0;
  for (const [key, rec] of Object.entries(all)) {
    if (!rec || typeof rec !== 'object') continue;
    const patch = {};
    for (const f of ['accessToken', 'refreshToken', 'clientSecret']) {
      const v = rec[f];
      if (v && !String(v).startsWith('v1:')) patch[f] = sec.seal(v);
    }
    if (Object.keys(patch).length) { all[key] = { ...rec, ...patch }; changed++; }
  }
  if (changed) {
    store.set('secrets', all);
    console.log(`[secrets] зашифровано записей: ${changed}`);
  }
}

async function start() {
  migrateSecrets();
  sealStored();
  init();
  if (!timersStarted) { timersStarted = true; startTimers(); }
  retryPendingRedemptions();
  // Догоняем выкупы, финал которых случился, пока сервер не слушал EventSub
  // или до загрузки карты выкупов (стартовая чистка старых заказов).
  reconcileRedemptions().catch(e => console.warn('[twitch] сверка выкупов:', e.message));
  const chans = channels();
  if (!chans.length) { console.warn('[twitch] нет подключённых каналов — заказы за баллы выключены'); return false; }
  // Готовим награды на всех каналах.
  for (const c of chans) {
    try { await ensureBroadcaster(c.userKey); await ensureReward(c.userKey, false); }
    catch (e) { console.error(`[twitch:${c.userKey}] запуск:`, e.message); }
    // Награду скипа не создаём на старте — только подхватываем уже созданную.
    try { await ensureSkipReward(c.userKey, false); } catch {}
    connect(c.userKey);
  }
  return true;
}

function status(userKey) {
  const t = twitchOf(userKey);
  const hasToken = !!secOf(userKey).accessToken;
  // Токен мог истечь — обновляем его заранее, чтобы выкупы не падали.
  if (hasToken && t.expiresAt && Date.now() > t.expiresAt - 60 * 1000)
    refreshToken(userKey).catch(() => {});
  const s = queue.settingsFor(userKey);
  const connected = hasToken && !!t.broadcasterId;
  // Старые токены без scopes НЕ работают с чатом (chatAllowed() их не
  // подписывает) — панель должна просить переподключить канал, а не
  // показывать «чат включён».
  const scopes = Array.isArray(t.scopes) ? t.scopes : [];
  const chatScopes = scopes.includes('user:read:chat') && scopes.includes('user:write:chat');
  return {
    enabled: connected,
    connected: connected,
    eventSub: conns.get(userKey)?.ws?.readyState === 1,
    chatEnabled: connected && s.chatEnabled !== false,
    chatNeedsLink: connected && !chatScopes,
    // Монитор зрителей требует отдельного права; без него канал всё равно
    // работает, но список чаттеров Helix отдаёт 403.
    chattersNeedsLink: connected && !(Array.isArray(t.scopes) && t.scopes.includes('moderator:read:chatters')),
    rewardId: t.rewardId || '',
    rewardTitle: t.rewardTitle || '',
    error: t.rewardError || '',
    broadcasterId: t.broadcasterId || '',
    login: t.login || '',
    settings: rewardSettings(userKey)
  };
}

// Вызывается из server.js: настройки юзера поменялись или канал подключён.
// opts.reward=true — стример явно меняет награду: тогда её можно создать/включить.
// Без этого флага (подключение канала, смена чата) награду не трогаем.
async function settingsChanged(userKey, opts = {}) {
  try { await ensureBroadcaster(userKey); } catch (e) {
    console.error(`[twitch:${userKey}] канал:`, e.message);
  }
  if (opts.reward) {
    try { await ensureReward(userKey, true); }
    catch (e) { console.error(`[twitch:${userKey}] обновление награды:`, e.message); }
    try { await ensureSkipReward(userKey, true); }
    catch (e) { console.error(`[twitch:${userKey}] обновление награды скипа:`, e.message); }
  }
  scheduleResubscribe(userKey);
}

// Сохранить OAuth-токены подключённого канала (вызывает server.js callback).
function saveChannelTokens(userKey, tokens) {
  const t = twitchOf(userKey);
  // Секреты — только в отдельную зашифрованную секцию, не в usettings.
  const patch = { accessToken: sec.seal(tokens.accessToken || '') };
  if (tokens.refreshToken) patch.refreshToken = sec.seal(tokens.refreshToken);
  if (tokens.clientSecret) patch.clientSecret = sec.seal(tokens.clientSecret);
  saveSec(userKey, patch);
  t.expiresAt = Date.now() + (Number(tokens.expiresIn) || 0) * 1000;
  if (tokens.scopes) t.scopes = String(tokens.scopes).split(/[\s,]+/).filter(Boolean);
  queue.saveUsettings();
}
function disconnectChannel(userKey) {
  // Поля канала живут отдельно от OAuth-секретов.
  const t = queue.settingsFor(userKey).twitch || {};
  const token = secOf(userKey).accessToken, bid = t.broadcasterId;
  const cid = t.clientId || process.env.TWITCH_CLIENT_ID || '';
  clearSec(userKey);
  delete t.expiresAt;
  delete t.scopes;
  queue.saveUsettings();
  scheduleResubscribe(userKey);
  // Отзываем токен и снимаем подписки — иначе Twitch продолжит слать события.
  if (token) {
    fetch('https://id.twitch.tv/oauth2/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: cid, token })
    }).catch(() => {});
  }
  if (token && bid) {
    (async () => {
      const r = await fetch(`${API}/eventsub/subscriptions?broadcaster_user_id=${encodeURIComponent(bid)}`, {
        headers: hdr(userKey, token), signal: AbortSignal.timeout(8000)
      });
      if (!r.ok) return;
      const subs = (await r.json()).data || [];
      for (const s of subs) {
        await fetch(`${API}/eventsub/subscriptions?id=${encodeURIComponent(s.id)}`, {
          method: 'DELETE', headers: hdr(userKey, token), signal: AbortSignal.timeout(8000)
        }).catch(() => {});
      }
    })().catch(() => {});
  }
}

module.exports = {
  start, status, settingsChanged, saveChannelTokens, disconnectChannel,
  LINK_SCOPES, channels, api, sendChat, getHumanChat, onTrackStarted, onTrackDone, onTrackFailed, rejectionNotice, maybeChitChat,
  isMusicRedemption, isSkipRedemption, findRandomPack, handleSkipRedemption, ensureSkipReward,
  // Used by tests; these helpers do not expose credentials.
  init, reconcileRedemptions,
  channelByBroadcaster, registerRedemption, resolveRedemption, setRedemptionStatus,
  refreshChannelInfo, startChannelInfoLoop,
  // Used by tests: подавление эха собственных сообщений бота в чате.
  _botEcho: { normChat, rememberBotText, isOwnBotEcho }
};
