const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { registerMedia, registerBlob, beginBlob, appendBlob, finishBlob, headBlob,
  getBlob, releaseMedia, streamMedia } = require('./media');
const { resolveYoutube } = require('./resolve');
const sources = require('./source');
const store = require('./store-cloud');
const avatarBrain = require('./avatar-brain.cjs');

// Единая проверка источника для сайта и Twitch: ссылку принимаем только
// с известного хоста, а запрошенный тип не даём подменить другим URL.
function pickOrderSource(rawUrl, requested = '') {
  const url = String(rawUrl || '').trim();
  const req = String(requested || '');
  if (req === 'file') return { source: 'file' };
  if (req === 'tiktok') {
    if (!sources.canonicalTiktok(url)) return { error: 'Некорректная ссылка TikTok' };
    return { source: 'tiktok' };
  }
  if (sources.isUrlSource(req)) {
    if (sources.detect(url) !== req || !sources.canonicalPlatform(url))
      return { error: `Некорректная ссылка: ${sources.label(req)}` };
    return { source: req };
  }
  const detected = sources.detect(url);
  if (detected) return { source: detected };
  if (ytId(url)) return { source: 'youtube' };
  return { error: 'Нужна ссылка на YouTube, TikTok или другую поддерживаемую площадку' };
}

const brain = require('./brain');
const eyes = require('./eyes');
const profile = require('./profile');
const { normalizeFrame, frameUrl } = require('./player-frame.cjs');
const shopCatalog = require('./shop-catalog.cjs');
const { resolvePublicUrl } = require('./public-url.cjs');
const frameStorage = require('./frame-storage.cjs');
const rewardPacks = require('./reward-packs.cjs');
const modCats = require('./moderation-cats.cjs');
const leaderboard = require('./leaderboard.cjs');
const assets = require('./assets.cjs');
const START_TIMEOUT_MS = 120 * 1000;     // YouTube-эмбед в OBS может стартовать медленно
const PLAYER_GRACE_MS = 60 * 1000;       // пауза перед реакцией на пропажу плеера
const WATCHDOG_MS = 3 * 60 * 60 * 1000;
// Идентификатор запуска сервера. Плеер сравнивает его в подписи состояния:
// после деплоя/рестарта Render ссылки /media/<id> умирают, и плеер должен
// переподнять текущий трек (с той же секунды), а не молчать до конца ролика.
const BOOT_ID = crypto.randomBytes(6).toString('hex');
// Глобального ключа плеера больше нет: ключ всегда персональный (см.
// ensurePlayerKey). Старый PLAYER_KEY из env давал доступ к очереди владельца
// в обход персональных ключей и не ротировался — убран из playerKeyMap.

// ---------- мультитенантность ----------
// У каждого пользователя своя очередь, свои настройки и свой ключ плеера.
// queues:    { [userId]: { items: [] } }
// usettings: { [userId]: { requireModeration, rewardName, ..., playerKey, twitch } }
const queues = store.get('queues', {});
const usettings = store.get('userSettings', {});
const saveQueues = () => store.set('queues', queues);
const saveUsettings = () => store.set('userSettings', usettings);

const SETTING_DEFAULTS = () => ({
  requireModeration: true, rewardName: 'Заказать музыку', rewardCost: 100,
  // Награда-скип за баллы канала: зритель отдаёт свои баллы Twitch и снимает
  // текущий трек. Создаётся/обновляется кнопкой «Синхр.» вместе с музыкальной.
  skipRewardEnabled: true, skipRewardName: 'Скип трека', skipRewardCost: 300,
  cooldownSec: 10, maxQueue: 50, allowDuplicates: true,
  // Бот проверяет заказ, но при желании стримера не пропускает его в эфир
  // без ручного «одобрить». По умолчанию выключено: бот работает как раньше.
  botManualApprove: false,
  bannedWords: [], bannedDomains: [], bannedUsers: [], bannedArtists: [],
  // чат-бот и лимиты
  chatEnabled: true, chatPrefix: '!', chatMinRole: 'all',
  // AI-ответы по ключевым словам: бот придумывает реплику сам, а не берёт
  // случайную из списка. 18+ — дерзкий стиль без порно/ненависти.
  aiChatEnabled: true, aiKeywords: ['кусь'], aiAdult: false,
  aiActions: ['обнял', 'обняла', 'обнять'],
  // Бот-проверщик в ЭТОМ канале. Глобальный выключатель — отдельно (botCfg).
  botMod: true,
  voteSkipNeed: 5, announceNowPlaying: true,
  maxPerUser: 3, maxDurationSec: 1200,
  // валюта и фолбэк
  earnPerTrack: 5, priorityCost: 50, dailyBonus: 50,
  // Своя цена заказа на этом канале в монетах сайта. null = общая цена сайта.
  orderPrice: null,
  publicOrders: false, fallbackUrls: [],
  // '' = базовая рамка, 'enot' только для enenot_, 'none' = без рамки
  playerFrame: '',
  // Подключённые из магазина виджеты/рамки: { rating: true, neon: true }.
  shopItems: {},
  // Категории, которые владелец канала разрешил (бот их не блокирует).
  modDisabled: [],
  // Свои команды, таймеры и приветствия стримера
  customCommands: [], chatTimers: [], greetings: [], welcomeEnabled: false,
  // ИИ-аватар Ая: реплики в чат и авто-реакции на эфир
  avatarEnabled: false, avatarChat: true, avatarAuto: false,
  // Оповещения, TTS, цели и Discord-вебхук (п.2,3,5,9)
  alertsEnabled: true, alertSound: '', alertText: '',
  ttsEnabled: false, ttsReadChat: false, ttsVoice: '', ttsCooldownSec: 20,
  goals: [], discordWebhook: '', discordNotifyOrders: false
});

// ---------- внутренняя валюта ----------
// Балансы живут в KV ('balances'): { [userKey]: { balance, totalEarned, lastDaily } }.
// Ключи: userId сайта, 'twitch:<id>' для чат-зрителей, 'web:<ip>' для публичных заказов.
const balances = store.get('balances', {});
const saveBalances = () => store.set('balances', balances);
if (!store.get('balances')) saveBalances();
const isAmt = n => typeof n === 'number' && Number.isFinite(n) && n > 0;
const round2 = n => Math.round(n * 100) / 100;
const MAX_BALANCE = 1e7;
function balanceOf(key) {
  if (!balances[key] || typeof balances[key] !== 'object') balances[key] = { balance: 0, totalEarned: 0, lastDaily: 0 };
  const b = balances[key];
  if (!Number.isFinite(b.balance)) b.balance = 0;          // лечим испорченные NaN/null
  if (!Number.isFinite(b.totalEarned)) b.totalEarned = 0;
  return b;
}
function addCoins(key, n) {
  const b = balanceOf(key);
  if (!isAmt(n)) return b.balance;
  b.balance = Math.min(MAX_BALANCE, round2(b.balance + n));
  b.totalEarned = round2(b.totalEarned + n);
  saveBalances();
  return b.balance;
}
// Возврат списанного (неудачный заказ, отмена): баланс растёт, но счётчик
// «всего заработано» — нет. Раньше возврат шёл через addCoins и накручивал
// статистику заработка на каждом отменённом заказе.
function refundCoins(key, n) {
  const b = balanceOf(key);
  if (!isAmt(n)) return b.balance;
  b.balance = Math.min(MAX_BALANCE, round2(b.balance + n));
  saveBalances();
  return b.balance;
}
function spendCoins(key, n) {
  if (n === 0) return true;            // freeprio: бесплатный приоритет
  if (!isAmt(n)) return false;         // NaN/отрицательное не тратим
  const b = balanceOf(key);
  if (!(b.balance >= n)) return false;
  b.balance = round2(b.balance - n);
  saveBalances();
  return true;
}
// Админская правка баланса: отрицательные значения разрешены, но не идут
// в totalEarned и проходят проверку диапазона.
function adjustCoins(key, delta) {
  if (typeof delta !== 'number' || !Number.isFinite(delta) || delta === 0 || Math.abs(delta) > 1e6) return null;
  const b = balanceOf(key);
  b.balance = Math.max(0, Math.min(MAX_BALANCE, round2(b.balance + delta)));
  saveBalances();
  return b.balance;
}
const todayKey = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const dayKeyOffset = offset => {
  const d = new Date();
  d.setDate(d.getDate() + (Number(offset) || 0));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
// Календарь ежедневного бонуса: 7 дней подряд, каждый следующий выгоднее.
// Пропустил день — серия начинается заново с первого.
const DAILY_MULT = [1, 1.2, 1.4, 1.6, 1.8, 2, 3];
function dailyInfo(u, s) {
  const b = balanceOf(u.id);
  const base = Math.max(0, Number(s && s.dailyBonus) || 0);
  const rewards = DAILY_MULT.map(m => Math.max(0, Math.round(base * m)));
  const today = todayKey();
  const yest = dayKeyOffset(-1);
  const claimedToday = b.lastDailyDay === today;
  const alive = b.lastDailyDay === today || b.lastDailyDay === yest;
  const streak = alive ? Math.max(0, Math.min(7, Number(b.dailyStreak) || 0)) : 0;
  const todayIndex = claimedToday ? Math.max(0, streak - 1) : (streak >= 7 ? 0 : streak);
  const calendar = rewards.map((reward, i) => ({
    day: i + 1,
    reward,
    claimed: i < streak,
    today: i === todayIndex
  }));
  return {
    enabled: base > 0,
    base,
    streak,
    claimedToday,
    canClaim: base > 0 && !claimedToday,
    todayIndex,
    rewardToday: rewards[todayIndex] || 0,
    rewards,
    calendar,
    balance: b.balance
  };
}
function noteTwitchSpend(key, points) {
  const b = balanceOf(key);
  const pts = Math.max(0, Number(points) || 0);
  if (pts > 0) {
    b.twitchSpent = (Number(b.twitchSpent) || 0) + pts;
    saveBalances();
  }
  return b.twitchSpent || 0;
}

// ---------- экономика заказов ----------
// Цена заказа считается в монетах сайта. Владелец задаёт общую цену и может
// переопределить любого стримера; стример может поставить свою цену.
// С каждого оплаченного заказа: стримеру 70%, сайту 24%, зрителю 6% кэшбэком.
// Эти числа меняются в админке, сумма долей должна быть 100%.
const ECONOMY_DEFAULTS = () => ({
  defaultPrice: 20,
  streamerShare: 70,
  siteShare: 24,
  viewerCashback: 6,
  pointsPercent: 6,
  overrides: {}
});
let economy = store.get('economy', null);
function economyCfg() {
  const d = ECONOMY_DEFAULTS();
  if (!economy || typeof economy !== 'object') economy = d;
  for (const k of Object.keys(d)) if (economy[k] === undefined) economy[k] = d[k];
  if (!economy.overrides || typeof economy.overrides !== 'object') economy.overrides = {};
  return economy;
}
const saveEconomy = () => store.set('economy', economyCfg());
const clampInt = (v, min, max) => Math.max(min, Math.min(max, Math.round(Number(v) || 0)));
function economySettings() {
  const e = economyCfg();
  return {
    defaultPrice: clampInt(e.defaultPrice, 0, 1000000),
    streamerShare: clampInt(e.streamerShare, 0, 100),
    siteShare: clampInt(e.siteShare, 0, 100),
    viewerCashback: clampInt(e.viewerCashback, 0, 100),
    pointsPercent: clampInt(e.pointsPercent, 0, 100)
  };
}
// Цена заказа конкретного канала. Приоритет: переопределение админа →
// своя цена стримера → общая цена сайта.
function orderPriceFor(key) {
  const e = economyCfg();
  const ov = key && e.overrides[key];
  if (ov !== undefined && ov !== null && ov !== '') return clampInt(ov, 0, 1000000);
  let s = null;
  try { s = settingsFor(key); } catch { /* новый ключ без настроек */ }
  if (s && s.orderPrice !== null && s.orderPrice !== undefined && s.orderPrice !== '')
    return clampInt(s.orderPrice, 0, 1000000);
  return clampInt(e.defaultPrice, 0, 1000000);
}
// Баллы Twitch → монеты сайта: 6% по умолчанию (150 баллов = 9 монет).
function pointsToCoins(points) {
  const e = economyCfg();
  const pct = Math.max(0, Number(e.pointsPercent) || 0);
  return round2(Math.max(0, Number(points) || 0) * pct / 100);
}
// Аккаунт владельца сайта — туда идёт доля сайта.
function siteOwnerKey() {
  const users = (store.get('users', {}) || {}).users || [];
  const o = users.find(x => x && x.role === 'owner');
  return o ? String(o.id) : '';
}
// Начисление долей за реально заигранный заказ. Вызывается при старте трека:
// отменённые и не дошедшие до эфира заказы никому не платят.
function settleOrder(ctx, item) {
  if (!item || item.settled) return null;
  const value = round2(Math.max(0, Number(item.orderValue) || 0));
  item.settled = true;
  if (value <= 0) return null;
  const e = economyCfg();
  let streamer = round2(value * Math.max(0, Number(e.streamerShare) || 0) / 100);
  let site = round2(value * Math.max(0, Number(e.siteShare) || 0) / 100);
  let cashback = round2(value * Math.max(0, Number(e.viewerCashback) || 0) / 100);
  // Округление долей может оставить копейки — добираем их долей сайта,
  // чтобы сумма начислений совпадала с ценой заказа.
  const rest = round2(value - streamer - site - cashback);
  if (rest !== 0) site = round2(site + rest);
  const streamerKey = String(ctx.key || '');
  const ownerKey = siteOwnerKey();
  const buyer = String(item.userId || '');
  if (streamerKey && streamer > 0) {
    addCoins(streamerKey, streamer);
    const b = balanceOf(streamerKey);
    b.streamerEarned = round2((Number(b.streamerEarned) || 0) + streamer);
  }
  if (ownerKey && site > 0) {
    addCoins(ownerKey, site);
    const b = balanceOf(ownerKey);
    b.siteEarned = round2((Number(b.siteEarned) || 0) + site);
  }
  // Кэшбэк — возврат, а не заработок: totalEarned не увеличиваем.
  if (buyer && cashback > 0) refundCoins(buyer, cashback);
  saveBalances();
  item.revenue = { value, streamer, site, cashback, at: Date.now() };
  return item.revenue;
}

// Кошелёк зрителя принадлежит КАНАЛУ. Раньше ключ был 'twitch:<id>' — один
// общий кошелёк на все каналы: монеты, заработанные у одного стримера, можно
// было потратить у другого, и баланс в кабинете не сходился с ожиданием.
// Старый общий кошелёк разово переносится тому каналу, который обратился
// первым (иначе балансы зрителей обнулились бы при обновлении).
function viewerKey(userKey, viewerId) {
  const id = String(viewerId || '').trim();
  if (!id) return `ch:${userKey}:guest`;
  const key = `ch:${userKey}:twitch:${id}`;
  const legacy = `twitch:${id}`;
  if (!balances[key] && balances[legacy]) {
    balances[key] = balances[legacy];
    delete balances[legacy];
    saveBalances();
  }
  return key;
}

// --- подписки за монеты ---
// subs: { [userId]: { plan, until } }. Просроченные считаются отсутствующими.
const SUB_PLANS = {
  pro:   { cost: 800,  days: 30, mult: 2, nomod: true,  freeprio: true },
  elite: { cost: 2000, days: 30, mult: 3, nomod: true,  freeprio: true, badge: true }
};
const subs = store.get('subs', {});
const saveSubs = () => store.set('subs', subs);
if (!store.get('subs')) saveSubs();
function subOf(userId) {
  const s = subs[userId];
  if (!s || !s.until) return null;
  if (s.until < Date.now()) { delete subs[userId]; saveSubs(); return null; }
  return s;
}
function planOf(userId) {
  const s = subOf(userId);
  return s ? SUB_PLANS[s.plan] || null : null;
}
function buySub(userId, plan) {
  const p = SUB_PLANS[plan];
  if (!p) return { ok: false, error: 'Нет такого тарифа' };
  const cur = subOf(userId);
  // Любая покупка продлевает от текущей даты окончания — остаток не сгорает.
  const base = cur ? Math.max(cur.until, Date.now()) : Date.now();
  if (!spendCoins(userId, p.cost))
    return { ok: false, error: `Нужно ${p.cost} 🪙 — не хватает`, need: p.cost };
  subs[userId] = { plan, until: base + p.days * 864e5 };
  saveSubs();
  return { ok: true, plan, until: subs[userId].until, cost: p.cost, balance: balanceOf(userId).balance };
}

// Настройки арендатора. ВАЖНО: объект мог быть создан до того, как появилась
// часть настроек (так вышло у владельца: 16 ключей из 17 отсутствовали).
// Отсутствующий ключ читается как false/0, то есть «проверки выключены» —
// именно поэтому модерация и лимиты «не работали» при заполненном UI.
// Поэтому дефолты не только создаются, но и ДОЛИВАЮТСЯ в существующий объект.
function settingsFor(key) {
  let s = usettings[key];
  if (!s || typeof s !== 'object') {
    usettings[key] = SETTING_DEFAULTS();
    saveUsettings();
    return usettings[key];
  }
  let filled = false;
  const defaults = SETTING_DEFAULTS();
  for (const k of Object.keys(defaults)) {
    if (s[k] === undefined) {
      const def = defaults[k];
      // Бан-листы пустые, AI-слова/действия — с рабочего дефолта.
      s[k] = (k === 'aiKeywords' || k === 'aiActions') && Array.isArray(def)
        ? def.slice() : (Array.isArray(def) ? [] : def);
      filled = true;
    }
  }
  for (const k of ['bannedWords', 'bannedDomains', 'bannedUsers', 'bannedArtists'])
    if (!Array.isArray(s[k])) { s[k] = []; filled = true; }
  // Старый дефолт был 10 минут (600 с). Из-за него трек на 10+ минут
  // снимался прямо во время эфира — «показал и резко выключил». Поднимаем
  // старый дефолт до 20 минут один раз; ровно 600, выставленные осознанно,
  // тоже один раз станут 1200 — это безопаснее, чем обрыв трека.
  if (s.maxDurationSec === 600 && !s.maxDurationMigrated) {
    s.maxDurationSec = 1200;
    s.maxDurationMigrated = true;
    filled = true;
  }
  // twitch может отсутствовать у нового пользователя — панель и статус
  // читают его поля, поэтому объект должен быть всегда.
  if (!s.twitch || typeof s.twitch !== 'object') { s.twitch = {}; filled = true; }
  if (filled) saveUsettings(); // иначе долитые дефолты не выживут до рестарта
  return s;
}

const BOT_USER_NAME = '4555_bot';
// Единственное место, где роль сравнивается со строкой 'owner'. Остальной
// код спрашивает эти хелперы — иначе проверки расходятся (бот когда-то
// проходил там, где должен был отказывать).
const isOwnerRole = r => r === 'owner';
const isAdminRole = r => isOwnerRole(r) || r === 'bot';
function ownerUserId() {
  const users = (store.get('users', {})).users || [];
  const wanted = String(process.env.OWNER_USERNAME || '').toLowerCase();
  const named = wanted && users.find(u =>
    String(u.lower || u.username || '').toLowerCase() === wanted);
  // Сервисная учётка (bot) владельцем по умолчанию быть не должна.
  const owner = named || users.find(u =>
    isOwnerRole(u.role) && String(u.lower || u.username || '').toLowerCase() !== BOT_USER_NAME);
  return owner ? owner.id : 'owner';
}

// Legacy-секции 'queue', 'settings' и 'twitchSecrets' больше не читаются:
// они содержат старые токены и глобальные бан-листы, общие для всех
// арендаторов. Все данные теперь лежат в персональных разделах.
// Удаляем их из кэша при старте — иначе процесс запишет их обратно в KV.
for (const section of ['queue', 'settings', 'twitchSecrets']) store.drop(section);
if (!store.get('queues')) saveQueues();
if (!store.get('userSettings')) saveUsettings();

// Одноразовая правка канала enenot_ (рамка «Енот: Новый год» и выключенные
// AI-ответы на «кусь»). См. lib/enot-fix.cjs — почему это сделано сервером.
{
  const enotFixed = require('./enot-fix.cjs')
    .applyEnotFix((store.get('users', {}) || {}).users, usettings);
  if (enotFixed.length) {
    saveUsettings();
    console.log('[migration] enenot_: рамка enotNewYear, AI-ответы выключены');
  }
}

// ---------- контексты очередей ----------
// У каждого пользователя своя очередь и свой OBS (как в Trula).
const ctxs = new Map();
// Полное удаление тенанта из живых кэшей и секций KV. Нужен админскому
// удалению аккаунта: иначе удалённый из users пользователь воскрес бы из
// usettings/queues при следующем сохранении.
function purgeTenant(key) {
  const k = String(key || '');
  if (!k) return { queues: false, settings: false, balance: false, sub: false };
  const out = {
    queues: !!queues[k], settings: !!usettings[k],
    balance: !!balances[k], sub: !!subs[k]
  };
  delete queues[k];
  delete usettings[k];
  delete balances[k];
  delete subs[k];
  const ctx = ctxs.get(k);
  if (ctx) {
    clearTimeout(ctx.startTimer); clearTimeout(ctx.watchdog); clearTimeout(ctx.offlineTimer);
    ctxs.delete(k);
  }
  saveQueues(); saveUsettings(); saveBalances(); saveSubs();
  return out;
}
function ctxFor(key) {
  let c = ctxs.get(key);
  if (c) return c;
  if (!queues[key]) queues[key] = { items: [] };
  const q = queues[key];
  if (!Array.isArray(q.items)) q.items = [];
  q.items.forEach(i => {
    // 'playing' НЕ сбрасываем: трек уже был в эфире. Иначе после каждого
    // деплоя/рестарта он начинался заново — ровно то, на что жаловались.
    // startedAt сохраняется, и плеер продолжает с той же секунды. Если ролик
    // успел закончиться за время простоя, его снимет watchdog (resumePlaying).
    // Старый «starting» после рестарта не должен снова уйти в эфир: это
    // выглядит как «сервер сам поставил видео, которое никто не заказывал».
    // Недавний старт (<10 мин) ещё можно продолжить, старый — закрываем.
    if (i.status === 'starting') {
      const started = Number(i.startedAt || i.createdAt || 0);
      if (started && Date.now() - started > 10 * 60e3) {
        i.status = 'interrupted';
        i.finishedAt = Date.now();
        i.stopHow = 'restart';
      } else {
        i.status = 'queued';
      }
    }
    // /media/<id> живёт только в памяти процесса: после рестарта ссылки мертвы.
    delete i.audioUrl;
    delete i.videoUrl;
  });
  c = {
    key, q, s: settingsFor(key),
    // Профиль кабинета: вычисляется из того, что кабинет сам о себе сообщает
    // (категория, язык, онлайн), с наложением ручных настроек стримера.
    // Пересчитывается лениво — см. ctxProfile().
    prof: null,
    startTimer: null, watchdog: null, offlineTimer: null,
    lastPlayerPing: 0, lastPlayerPageAt: 0, lastOrderAt: new Map(), lastSkipAt: new Map(), fbIndex: 0,
    // Команда «обнови плеер». Растёт при каждом нажатии кнопки в панели;
    // страница плеера видит новое число и перезагружается сама — не нужно
    // лезть в OBS или искать вкладку стрима руками.
    playerReload: 0, playerReloadAt: 0
  };
  ctxs.set(key, c);
  return c;
}

// Профиль кабинета: считается один раз и кэшируется в ctx, пока не придут
// свежие данные о канале (категория/онлайн меняются) или не поменяются
// настройки. Стример ничего настраивать не обязан — профиль работает сам.
//
// Данные о канале кладёт twitch-rewards.js (он единственный знает токены),
// поэтому здесь только чтение: queue не зависит от Twitch напрямую.
const channelInfoStore = new Map();
function setChannelInfo(userKey, info) {
  if (!userKey) return;
  channelInfoStore.set(userKey, { ...(channelInfoStore.get(userKey) || {}), ...info, at: Date.now() });
  const c = ctxs.get(userKey);
  if (c) c.prof = null;      // данные изменились — пересчитаем профиль
}
function channelInfo(userKey) { return channelInfoStore.get(userKey) || null; }

const PROFILE_TTL_MS = 10 * 60e3;
// Ключи, которые ведёт авто-профиль кабинета (lib/profile.js).
const PROFILE_KEYS = ['maxDurationSec', 'maxPerUser', 'cooldownSec', 'voteSkipNeed'];
// Какие из них стример выставил руками. settingsFor() доливает дефолты в
// usettings, поэтому «ключ есть в объекте» ≠ «стример его выбирал». Пока
// маркера profileUserSet нет (старые кабинеты), ручными считаем только
// значения, отличные от дефолта; совпадающие с дефолтом — авто-профиль.
function profileExplicit(s) {
  if (s.profileUserSet && typeof s.profileUserSet === 'object') return s.profileUserSet;
  const defaults = SETTING_DEFAULTS();
  const out = {};
  for (const k of PROFILE_KEYS) {
    if (s[k] !== undefined && s[k] !== null && s[k] !== defaults[k]) out[k] = true;
  }
  return out;
}
function ctxProfile(ctx) {
  const now = Date.now();
  if (ctx.prof && now - ctx.prof.at < PROFILE_TTL_MS && ctx.eff) return ctx.prof;
  const info = channelInfo(ctx.key) || {};
  const p = profile.build(ctx.key, ctx.s, info, profileExplicit(ctx.s));
  p.at = now;
  ctx.prof = p;
  // Авто-профиль НЕ пишет в ctx.s: это тот же объект, что usettings[key],
  // и такие значения сохранялись бы в KV как «ручные». Рабочие значения
  // складываем в отдельный ctx.eff, а сырые настройки остаются нетронутыми.
  const eff = ctx.eff = { ...ctx.s };
  for (const k of PROFILE_KEYS) {
    if (p.sources[k] === 'auto') eff[k] = p[k];
  }
  return p;
}
// Рабочие настройки канала (с учётом авто-профиля). ctx.eff считается лениво
// в ctxProfile(); здесь гарантируем, что он не null, даже если очередь ещё
// не пересчитывала профиль после рестарта.
function effOf(ctx) {
  if (!ctx.eff) ctxProfile(ctx);
  return ctx.eff || ctx.s;
}
// Разово фиксирует выбранные поля как ручные для конкретного канала.
// Старые кабинеты хранят значение (например, 1200 сек), но без маркера
// profileUserSet — из-за этого авто-профиль считает его дефолтом и режет
// игровой категорией до 600. Админский вызов явно помечает выбор стримера.
const PIN_LIMITS = {
  maxDurationSec: 7200, maxPerUser: 50, cooldownSec: 3600, voteSkipNeed: 100
};
function pinProfileSettings(userKey, keys, values = {}) {
  const key = String(userKey || '').trim();
  if (!key) return { ok: false, error: 'empty-user' };
  const wanted = [...new Set((Array.isArray(keys) ? keys : [keys])
    .map(k => String(k || '').trim()).filter(k => PROFILE_KEYS.includes(k)))];
  if (!wanted.length) return { ok: false, error: 'no-keys' };
  const ctx = ctxFor(key);
  const explicit = { ...profileExplicit(ctx.s) };
  for (const k of wanted) {
    explicit[k] = true;
    const v = values && values[k];
    if (v !== undefined && v !== null && v !== '') {
      const num = Math.round(Number(v));
      if (Number.isFinite(num)) ctx.s[k] = Math.max(0, Math.min(PIN_LIMITS[k], num));
    }
  }
  ctx.s.profileUserSet = explicit;
  ctx.prof = null;
  ctx.eff = null;
  saveUsettings();
  changed(ctx);
  const eff = effOf(ctx);
  return {
    ok: true,
    userKey: key,
    keys: wanted,
    effective: Object.fromEntries(wanted.map(k => [k, eff[k]])),
    sources: Object.fromEntries(wanted.map(k => [k, 'user']))
  };
}

const ACTIVE_STATUSES = new Set(['pending', 'queued', 'starting', 'playing']);
function pruneHistory(ctx) {
  const finished = ctx.q.items.filter(i => !ACTIVE_STATUSES.has(i.status));
  if (finished.length <= MAX_HISTORY_SAFE) return;
  const keepFinished = new Set(finished.slice(-MAX_HISTORY_SAFE));
  ctx.q.items = ctx.q.items.filter(i => ACTIVE_STATUSES.has(i.status) || keepFinished.has(i));
}
const MAX_HISTORY_SAFE = 300;

function save(ctx) {
  pruneHistory(ctx);
  saveQueues();
}

function ytId(url) {
  const m = String(url).match(/(?:youtu\.be\/|[?&]v=|\/shorts\/|\/embed\/|music\.youtube\.com\/watch\?v=)([\w-]{11})/);
  return m ? m[1] : null;
}

const newId = () => crypto.randomBytes(8).toString('hex');
// В панель не отдаём путь к yt-dlp и параметры команды — только понятную
// причину. Иначе вместо «почему трек на проверке» зритель видит простыню лога.
const cleanDeepError = s => String(s || '')
  .replace(/[A-Za-z]:\\[^\s'"]+/g, '')
  .replace(/https?:\/\/\S+/g, '')
  .replace(/--[\w-]+(?:\s+[^\s'"]+)?/g, '')
  .split(/\r?\n/)[0]
  .replace(/\s+/g, ' ')
  .slice(0, 160);
// Всё, что растёт, должно умирать по таймеру — иначе Map съедает память.
function pruneMap(map, ttl, now = Date.now()) {
  for (const [k, v] of map) {
    const t = typeof v === 'number' ? v
      : Array.isArray(v) ? (v[v.length - 1] || 0)
      : (v && (v.at || v.last || v.ts)) || 0;
    if (!t || now - t > ttl) map.delete(k);
  }
}
const thumbOf = id => `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
const pubItem = i => ({
  id: i.id, youtubeId: i.youtubeId, requester: i.requester, status: i.status,
  userId: i.userId || null, via: i.via || 'site',
  // У random-элемента нет YouTube-превью: подставляем саму картинку пачки.
  title: i.title || i.youtubeId,
  thumb: (i.kind === 'random' || i.kind === 'showcase') ? (i.thumb || '') : (i.thumb || thumbOf(i.youtubeId)),
  // Откуда трек: YouTube, TikTok или файл зрителя. Иконка/подпись в панели
  // и в OBS-карточке берутся именно отсюда, а не из названия награды.
  source: i.source || 'youtube', sourceLabel: sources.label(i.source),
  sourceUrl: i.source === 'youtube' ? undefined : String(i.sourceUrl || '').slice(0, 300),
  duration: i.duration || 0, startedAt: i.startedAt || 0, kind: i.kind || 'video',
  finishedAt: i.finishedAt || 0, stopBy: i.stopBy || null, stopHow: i.stopHow || null,
  playUrl: i.audioUrl || null, videoUrl: i.videoUrl || null,
  // Рандом-награда: плеер показывает artUrl целиком, а звук берёт из audioUrl.
  // Для видео artUrl — само видео, отдельная дорожка не нужна.
  artKind: i.artKind || '', artUrl: i.artUrl || '', packId: i.packId || '',
  packName: i.packName || '', rewardId: i.rewardId || '', rewardTitle: i.rewardTitle || '',
  // Что думает «мозг» и кто отправил заказ на проверку (бот или владелец).
  needsReview: i.needsReview || null,
  autoBanWhy: i.autoBanWhy || null,
  brain: i.brain ? { action: i.brain.action, score: i.brain.score, reasons: i.brain.reasons } : null,
  // «Глаза»: что нашёл сетевой досмотр (название + Википедия по автору).
  sight: i.sight ? {
    // state виден клиенту: 'checking' — трек ждёт проверки и не в эфире,
    // 'clean' — проверен, 'flagged' — нужен человек. Без этого UI не может
    // показать, почему трек стоит.
    state: i.sight.state || 'clean',
    score: i.sight.score,
    why: i.sightWhy || null,
    error: i.sight.error || null,
    sources: i.sight.sources || [],
    reasons: (i.sight.reasons || []).map(r => ({ why: r.why, src: r.src }))
  } : null,
  // Глубокий досмотр: что нашли глаза (кадры) и уши (звук).
  deep: i.deep ? {
    state: i.deep.state,
    // Виден ли агент: если его нет, трек не ждёт глубокий досмотр, и UI
    // должен показать это честно, а не «проверяется» вечно.
    agent: deepAgentAlive(),
    stage: i.deep.stage || null,
    done: i.deep.done || 0,
    total: i.deep.total || 0,
    tookSec: i.deep.tookSec || 0,
    // Сколько уже идёт досмотр — чтобы было видно, что он не завис.
    elapsedSec: ['queued', 'running'].includes(i.deep.state)
      ? Math.max(0, Math.round((Date.now() - (i.deep.startedAt || i.deep.at || Date.now())) / 1000))
      : 0,
    reasons: i.deep.reasons || [],
    frames: i.deep.frames || 0,
    heard: i.deep.heard || '',
    error: i.deep.error || null
  } : null
});

let wss = null;
const wsClients = new Set();

function playersOnline(ctx) {
  let n = 0;
  wsClients.forEach(ws => {
    if (ws.readyState === 1 && ws.role === 'player' && ws.keys.has(ctx.key)) n++;
  });
  // Через Cloudflare Worker WebSocket может не проходить — считаем плеер
  // онлайн и по свежему HTTP-пингу от страницы плеера.
  if (n === 0 && Date.now() - ctx.lastPlayerPing < 45 * 1000) n = 1;
  return n;
}

function state(ctx) {
  const cur = activeItem(ctx);
  // Вердикт последней проверки — показываем в OBS, чтобы было видно,
  // за что трек пропущен или отклонён. Это эвристика, не реальная вероятность.
  const done = ctx.q.items
    .filter(i => i.deep && ['clean', 'flagged', 'error'].includes(i.deep.state) && i.deep.at)
    .sort((a, b) => (b.deep.at || 0) - (a.deep.at || 0))[0];
  let verdict = null;
  if (done) {
    const reasons = [...(done.deep.reasons || []).map(r => String(r && r.why || r)),
      ...((done.sight && done.sight.reasons) || []).map(r => String(r && r.why || r))].slice(0, 6);
    const all = reasons.join(' ').toLowerCase();
    let risk = done.deep.state === 'clean' ? 2 : done.deep.state === 'error' ? 15 : 45;
    if (/adult|порно|нагот|extrem|наци|террор|drugs|нарко|hate|ненавист/.test(all)) risk += 25;
    if (/gambling|казино|ставк|violence|насили|кровь|politics|политик|profanity|мат|брань/.test(all)) risk += 10;
    verdict = {
      state: done.deep.state, youtubeId: done.youtubeId, title: done.title || done.youtubeId,
      reasons, risk: Math.min(95, risk), at: done.deep.at
    };
  }
  return {
    serverNow: Date.now(),
    boot: BOOT_ID,
    players: playersOnline(ctx),
    now: cur ? pubItem(cur) : null,
    verdict,
    queue: ctx.q.items
      .filter(i => i.status === 'queued')
      .sort(orderQueued)
      .map(pubItem),
    // Последние снятые треки — видно, кто и почему пропустил/снял.
    last: ctx.q.items
      .filter(i => i.finishedAt)
      .sort((a, b) => b.finishedAt - a.finishedAt)
      .slice(0, 5)
      .map(pubItem),
    // Рамка нужна плееру сразу после сохранения: WS-снимет её без опроса.
    // Остальные настройки наружу не отдаём — только адрес картинки.
    settings: { frameUrl: frameUrl(ctx.s.playerFrame) },
    // Плеер в OBS сравнивает это со своей ?v= и перезагружается сам, когда
    // выкатили новые CSS/JS — стримеру не нужно трогать источник вручную.
    asset: assets.version(),
    // Ручное «обновить плеер» из панели: новое число = перезагрузись.
    reload: ctx.playerReload || 0
  };
}

function broadcast(ctx) {
  if (!wss || ctx.s.playerDisabled) return;
  const payload = JSON.stringify({ type: 'state', key: ctx.key, state: state(ctx) });
  wsClients.forEach(ws => {
    if (ws.readyState === 1 && ws.keys.has(ctx.key)) ws.send(payload);
  });
}
// Команды ИИ-аватара для Warudo/OBS: идут только в сокеты этого арендатора.
function broadcastAvatar(ctx, cmd) {
  if (!wss) return;
  const payload = JSON.stringify({ type: 'avatar', key: ctx.key, cmd });
  wsClients.forEach(ws => {
    if (ws.readyState === 1 && ws.keys.has(ctx.key)) ws.send(payload);
  });
}

function changed(ctx) {
  save(ctx);
  broadcast(ctx);
}

const activeItem = ctx =>
  ctx.q.items.find(i => i.status === 'starting' || i.status === 'playing') || null;
// Трек нельзя запускать, пока не пришли метаданные: бан-листы проверяют
// название/автора, а до oEmbed они видят только ссылку. Раньше трек уходил
// в starting сразу и запрещённое потом уже не отменялось (cancelQueued
// работает только с pending/queued) — фильтр фактически не срабатывал.
// undefined считаем готовым: у старых записей поля просто нет.
const metaReady = i => i.metaDone !== false && i.mediaDone !== false;

// Шлюз «проверка не закончена — в эфир не выходит».
// Лиса: «слышать и видеть плеер, проверяя его, только после проверки
// интернета на 100 % может запустить, чтоб стример не попал под бан».
// Пока досмотр идёт (state='checking') или нашёл риск (state='flagged'),
// трек не стартует. Старые записи без sight считаем проверенными — иначе
// после обновления очередь бы встала навсегда.
const sightReady = i => !i.sight || i.sight.state === 'clean';
// Глубокий досмотр — отдельный шлюз: пока агент не посмотрел кадры и не
// послушал звук, трек в эфир не идёт. Старые записи без поля считаем готовыми.
const deepReady = i => !i.deep || i.deep.state === 'clean';
// Ролики, которые агент уже смотрит. Один и тот же ролик нельзя отдавать
// второму воркеру: проверка продублируется, а результаты придут не туда.
const deepInFlight = new Map();

// Глубокий досмотр делает ЛОКАЛЬНЫЙ агент (tools/deep-agent.cjs). На Render его
// нет, да и на машине стримера он может быть выключен. Если ждать его всегда,
// каждый чистый трек висит в queued вечно и эфир молчит — ровно то, на что
// жаловалась Лиса. Поэтому ждём глубокий досмотр только пока он реально жив:
// агент забирал работу за последние DEEP_ALIVE_MS.
// Агент подтверждает «я жив» пингом /api/deep/alive раз в 20 секунд, поэтому
// в рабочем режиме окно ожидания заведомо больше паузы между пингами.
// В тестах окно уменьшают через DEEP_ALIVE_MS; нижняя граница 2 секунды.
const DEEP_ALIVE_MS = Math.max(2000, Number(process.env.DEEP_ALIVE_MS) || 5 * 60e3);
// Сколько максимум длится одна проверка. Раньше агент обрывал её на 10 минутах,
// и длинный/медленный ролик уходил в ручную проверку без вердикта. Теперь по
// умолчанию 20 минут; значение можно поменять через DEEP_JOB_MAX_MS.
const DEEP_JOB_MAX_MS = Math.max(5000, Number(process.env.DEEP_JOB_MAX_MS) || 20 * 60e3);
let deepLastSeen = 0;
// Обратная связь для локального бота: что человек сделал с вердиктом.
// Храним в памяти (не в состоянии): это подсказки для обучения, а не данные
// очереди. Бот забирает их вместе с новой работой и запоминает у себя.
let deepFeedback = [];
function noteDeepFeedback(key, item, action) {
  if (!item || !item.youtubeId) return;
  const d = item.deep || {};
  deepFeedback.push({
    key: `${item.id}:${action}:${Date.now()}`,
    id: item.id,
    youtubeId: item.youtubeId,
    channel: (d.profile && d.profile.channel) || '',
    kind: (d.profile && d.profile.kind) || '',
    title: String(item.title || '').slice(0, 160),
    action,
    previous: d.state || '',
    reasons: Array.isArray(d.reasons) ? d.reasons.slice(0, 8) : [],
    at: Date.now()
  });
  if (deepFeedback.length > 200) deepFeedback = deepFeedback.slice(-200);
}
const deepAgentAlive = () => Date.now() - deepLastSeen < DEEP_ALIVE_MS;
// Трек ждёт агента, только если агент жив И трек ещё в очереди досмотра.
// Если агент пропал посреди проверки, трек не выпускаем в эфир непроверенным:
// ждём возвращения агента до DEEP_JOB_MAX_MS. Совсем новый трек (агент его ещё
// не брал) при мёртвом агенте не ждёт — иначе эфир встал бы навсегда.
const deepWait = i => {
  if (!i.deep || deepReady(i)) return false;
  if (deepAgentAlive()) return true;
  return i.deep.state === 'running'
    && Date.now() - (i.deep.startedAt || i.deep.at || 0) < DEEP_JOB_MAX_MS;
};
// Очередь не должна стоять из-за мёртвого агента: при переходе агента
// в «жив/мёртв» пересчитываем, можно ли что-то запускать.
const readyToPlayNow = i => metaReady(i) && sightReady(i) && !deepWait(i);

// Толкаем очередь во всех кабинетах: вызывается, когда меняется доступность
// глубокого досмотра, чтобы треки не ждали мёртвого агента.
// allQueueKeys живёт внутри mountQueue, поэтому список берём здесь сам.
function resumeAll() {
  for (const key of new Set([...Object.keys(queues), ...Object.keys(usettings)])) {
    try { startNext(ctxFor(key)); } catch (e) { console.warn('[queue] resume:', e.message); }
  }
}
// Агент мог умереть молча — тогда никто не дёрнет resumeAll. Сторож раз в
// минуту проверяет, не пора ли перестать ждать. Если агент пропал посреди
// проверки, сначала даём ему вернуться (см. deepWait), и только после
// DEEP_JOB_MAX_MS отдаём трек владельцу на ручное решение — без внезапного
// включения непроверенного ролика в эфир.
const DEEP_WATCH_MS = Math.max(1000, Number(process.env.DEEP_WATCH_MS) || 60e3);
setInterval(() => {
  for (const key of new Set([...Object.keys(queues), ...Object.keys(usettings)])) {
    const ctx = ctxFor(key);
    let touched = false;
    if (!deepAgentAlive()) {
      for (const i of ctx.q.items) {
        if (!i.deep || i.deep.state !== 'running') continue;
        if (!['pending', 'queued'].includes(i.status)) continue;
        if (Date.now() - (i.deep.startedAt || i.deep.at || 0) < DEEP_JOB_MAX_MS) continue;
        const reason = 'проверка прервана: агент недоступен — одобри вручную';
        i.deep = { state: 'error', reasons: [reason], frames: 0, heard: '', error: reason, at: Date.now() };
        i.status = 'pending';
        i.queuedAt = null;
        i.needsReview = 'deep';
        touched = true;
      }
      if (touched) changed(ctx);
    }
    if (ctx.q.items.some(i => i.status === 'queued' && deepWait(i))) { resumeAll(); return; }
  }
}, DEEP_WATCH_MS).unref();

// Порядок строго по времени заказа, а не по времени одобрения. Раньше
// сортировали по queuedAt, а он сбрасывается при одобрении/повторе: заказ,
// который дольше ждал проверку, получал «свежий» queuedAt и уезжал за теми,
// кто заказал позже. Теперь первый заказавший играет первым, когда бы его
// ни одобрили. Приоритет (платный) по-прежнему идёт вне очереди.
const orderTime = i => Number(i.createdAt) || Number(i.queuedAt) || 0;
const orderQueued = (a, b) =>
  ((b.priority ? 1 : 0) - (a.priority ? 1 : 0)) || (orderTime(a) - orderTime(b));
const nextQueued = ctx =>
  ctx.q.items.filter(i => i.status === 'queued' && readyToPlayNow(i))
    .sort(orderQueued)[0] || null;

// fallback-плейлист: когда очередь пуста и плеер онлайн, подставляем
// следующий фоновый трек по кругу, чтобы эфир не молчал.
function fallbackNext(ctx) {
  const list = (Array.isArray(ctx.s.fallbackUrls) ? ctx.s.fallbackUrls : [])
    .map(u => ytId(String(u || '').trim()))
    .filter(Boolean)
    .map(id => `https://www.youtube.com/watch?v=${id}`);
  if (!list.length || playersOnline(ctx) === 0) return null;
  for (let i = 0; i < list.length; i++) {
    const url = list[(ctx.fbIndex || 0) % list.length];
    ctx.fbIndex = ((ctx.fbIndex || 0) + 1) % list.length;
    const r = addTrack(ctx, { url, requester: 'Эфир', userId: 'system:fallback', via: 'fallback', trusted: true });
    if (r.ok) {
      const item = ctx.q.items.find(it => it.id === r.item.id);
      if (item) return item;
    }
  }
  return null;
}

// Ждём подтверждения старта от плеера. Если плеера нет вообще (OBS закрыт,
// вкладка не открыта) — трек НЕ пропускаем: раньше таймер срабатывал всё
// равно, и вся очередь выгорала по одному треку за 2 минуты, пока стример
// не видел. Пропуск имеет смысл только когда плеер был и не справился.
function armStartTimer(ctx, id) {
  clearTimeout(ctx.startTimer);
  ctx.startTimer = setTimeout(() => {
    const cur = activeItem(ctx);
    if (!cur || cur.id !== id || cur.status !== 'starting') return;
    if (playersOnline(ctx) === 0) {
      console.log(`[queue:${ctx.key}] плеер офлайн — жду, трек не пропускаю`);
      armStartTimer(ctx, id);
      return;
    }
    console.log(`[queue:${ctx.key}] плеер не стартовал ${cur.youtubeId}, пропускаю`);
    finish(ctx, id, 'skipped', { by: 'system', how: 'start-timeout' });
  }, START_TIMEOUT_MS);
}

// После рестарта в очереди мог остаться трек со статусом 'playing'. Его
// нельзя запускать заново: OBS всё ещё играет его, а перезагруженный плеер
// догоняет позицию по startedAt. Ставим watchdog на остаток длительности;
// если трек уже должен был кончиться — он закроется и очередь поедет дальше.
function resumePlaying(ctx) {
  const cur = activeItem(ctx);
  if (!cur || cur.status !== 'playing') return;
  // Пока сервер лежал (деплой, сон Render), трек мог давно закончиться.
  // «Оживлять» его нельзя: плеер начнёт ролик с нуля — это и выглядит как
  // «после рестарта опять включилась та же музыка». Закрываем без повтора.
  const playedFor = cur.startedAt ? Date.now() - cur.startedAt : 0;
  const dur = Number(cur.duration) || 0;
  if (playedFor > WATCHDOG_MS) { finish(ctx, cur.id, 'done'); return; }
  if (dur > 0 && playedFor > dur * 1000 + 20000) { finish(ctx, cur.id, 'done'); return; }
  if (cur.startedAt) armWatchdog(ctx, cur);
  // Плеер мог не пережить рестарт. Если он не вернётся за отведённое время,
  // checkPlayer снимет трек, а не оставит очередь стоять навсегда.
  checkPlayer(ctx);
}

// запускает следующий трек в статусе starting и ждёт подтверждения от плеера
function startNext(ctx) {
  if (activeItem(ctx)) return;
  let next = nextQueued(ctx);
  if (!next) {
    // Треки в очереди есть, но метаданные ещё не пришли: проверки не
    // отработали, запускать нельзя. И фолбэк вклинивать тоже нельзя — он
    // встал бы перед реальным заказом. Ждём settle(), он позовёт startNext.
    if (ctx.q.items.some(i => i.status === 'queued')) {
      // Различим в логе «ждём метаданные» и «ждём проверку» — иначе кажется,
      // что очередь просто стоит.
      const waiting = ctx.q.items.filter(i => i.status === 'queued');
      if (waiting.every(i => !metaReady(i)))
        console.log(`[queue:${ctx.key}] жду метаданные для ${waiting.length} трек(ов)`);
      else if (waiting.every(i => !sightReady(i)))
        console.log(`[queue:${ctx.key}] жду проверку интернета для ${waiting.length} трек(ов)`);
      else if (waiting.every(i => deepWait(i)))
        console.log(`[queue:${ctx.key}] жду глаза и уши (глубокий досмотр) для ${waiting.length} трек(ов)`);
      return;
    }
    next = fallbackNext(ctx);
  }
  if (!next) return;
  next.status = 'starting';
  const id = next.id;
  console.log(`[queue:${ctx.key}] запуск ${next.youtubeId}, жду плеер ${START_TIMEOUT_MS / 1000} с`);
  armStartTimer(ctx, id);
}

// трек завершён, пропущен или ошибка: переходим к следующему
function finish(ctx, id, status, info = {}) {
  const cur = activeItem(ctx);
  if (!cur || cur.id !== id) return false;
  // Одна повторная попытка при сбое воспроизведения — точки зрителя не сгорают.
  if (status === 'failed' && !cur.failCount && cur.via !== 'fallback') {
    cur.failCount = 1;
    cur.status = 'queued';
    cur.queuedAt = Date.now();
    releaseMedia(cur.audioUrl);
    releaseMedia(cur.videoUrl);
    cur.audioUrl = null;
    cur.videoUrl = null;
    console.log(`[queue:${ctx.key}] ${cur.youtubeId} -> retry`);
    startNext(ctx);
    changed(ctx);
    return true;
  }
  cur.status = status;
  // Если трек не доиграл (скип, ошибка, удаление) — возвращаем сайтовые
  // монеты за приоритет. Раньше paid сгорал, хотя трек даже не прозвучал.
  if (status !== 'done' && !cur.refunded && Number(cur.paid) > 0) {
    cur.refunded = true;
    refundCoins(cur.userId, Number(cur.paid));
    console.log(`[queue:${ctx.key}] возврат ${cur.paid} монет за ${cur.youtubeId} (${status})`);
  }
  // Если трек сняли — видно, кто и откуда. Без этого «кто пропустил»
  // приходится угадывать по логам, а их на Render нет.
  cur.finishedAt = Date.now();
  if (info.by) cur.stopBy = String(info.by).slice(0, 64);
  if (info.how) cur.stopHow = String(info.how).slice(0, 32);
  clearTimeout(ctx.startTimer);
  clearTimeout(ctx.watchdog);
  releaseMedia(cur.audioUrl);
  releaseMedia(cur.videoUrl);
  console.log(`[queue:${ctx.key}] ${cur.youtubeId} -> ${status}`);
  // Обратная связь для «мозга»: доиграл трек или его сняли — от этого
  // зависят веса правил (см. lib/brain.js).
  try { brain.outcome(ctx.key, cur, status); } catch (e) { console.warn('[brain]', e.message); }
  if (status === 'done') {
    if (trackHooks.onTrackDone) {
      Promise.resolve(trackHooks.onTrackDone(ctx, cur.id)).catch(() => {});
    }
  } else if (trackHooks.onTrackFailed &&
      ['failed', 'interrupted', 'skipped', 'removed'].includes(status)) {
    Promise.resolve(trackHooks.onTrackFailed(ctx, cur.id)).catch(() => {});
  }
  startNext(ctx);
  changed(ctx);
  // Конец трека — важное событие: просим сохранить почти сразу, а не ждать
  // обычного дебаунса, чтобы рестарт не поднял устаревшую очередь. Запись
  // при этом остаётся в рамках дневного бюджета KV.
  store.flushSoon();
  return true;
}

// Трек обязан закончиться сам, даже если браузер не прислал ended
// (в OBS события IFrame API часто теряются). Таймер считается от реального
// старта плюс длительность ролика + небольшой запас на буферизацию.
function armWatchdog(ctx, cur) {
  clearTimeout(ctx.watchdog);
  const dur = Number(cur.duration) || 0;
  // Арт-владельца должен выключиться точно по таймеру: буфер всего 3 с,
  // а не 15 с как у треков (где браузер может не прислать ended).
  const buf = cur.kind === 'showcase' ? 3000 : 15000;
  const left = dur > 0 ? (cur.startedAt + dur * 1000 + buf) - Date.now() : WATCHDOG_MS;
  ctx.watchdog = setTimeout(() => {
    const now = activeItem(ctx);
    if (now && now.id === cur.id) finish(ctx, cur.id, 'done');
  }, Math.max(5000, left));
}

// плеер подтвердил, что видео реально играет
function markStarted(ctx, id) {
  const cur = activeItem(ctx);
  if (!cur || cur.id !== id || cur.status !== 'starting') return false;
  cur.status = 'playing';
  cur.startedAt = Date.now();
  clearTimeout(ctx.startTimer);
  armWatchdog(ctx, cur);
  // награда монетами заказчику за то, что его трек дошёл до эфира
  // (подписчики Pro/Elite получают ×2/×3)
  const earnBase = Math.max(0, Number(ctx.s.earnPerTrack) || 0);
  const earnMult = (cur.userId && planOf(cur.userId) && planOf(cur.userId).mult) || 1;
  const earn = Math.round(earnBase * earnMult);
  // Повторный старт после retry не должен платить второй раз.
  if (earn > 0 && cur.userId && !cur.earned && !String(cur.userId).startsWith('system:')) {
    cur.earned = earn;
    addCoins(cur.userId, earn);
  }
  // Доли с оплаченного заказа (стример / сайт / кэшбэк зрителю) начисляем,
  // когда трек реально зазвучал. Свой приоритетный заказ на своём канале
  // доходом не считаем.
  if (cur.orderValue > 0 && String(cur.userId || '') !== String(ctx.key || '')) settleOrder(ctx, cur);
  if (trackHooks.onTrackStarted) trackHooks.onTrackStarted(ctx, cur.id);
  console.log(`[queue:${ctx.key}] играет ${cur.youtubeId}`);
  changed(ctx);
  return true;
}

// название ролика без API-ключа (oEmbed), чтобы в плеере и панели был нормальный текст
const metaCache = new Map();
setInterval(() => {
  const now = Date.now();
  pruneMap(metaCache, 2 * 3600e3, now);
  for (const ctx of ctxs.values()) {
    pruneMap(ctx.lastOrderAt, 3600e3, now);
    pruneMap(ctx.lastSkipAt, 3600e3, now);
  }
}, 10 * 60e3).unref();
function lookupMeta(vid) {
  if (metaCache.has(vid)) return metaCache.get(vid);
  const p = (async () => {
    const r = await fetch(
      'https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://youtu.be/' + vid),
      { signal: AbortSignal.timeout(4000) }
    );
    if (!r.ok) return { title: vid };
    const d = await r.json();
    return { title: d.title || vid, author: d.author_name || '' };
  })().catch(() => ({ title: vid }));
  metaCache.set(vid, p);
  return p;
}

// Плеер пропал (закрыли вкладку/OBS свернулся). Видео НЕ обрываем:
// короткий обрыв связи — не повод резать трек. Останавливаем только если
// плеер не вернулся за минуту и трек всё ещё в статусе starting.
function checkPlayer(ctx) {
  clearTimeout(ctx.offlineTimer);
  if (playersOnline(ctx) > 0) return;
  ctx.offlineTimer = setTimeout(() => {
    const cur = activeItem(ctx);
    if (!cur || playersOnline(ctx) > 0) return;
    if (cur.status === 'starting') { finish(ctx, cur.id, 'interrupted'); return; }
    // Играющий трек щадим дольше: OBS/сеть могут переподключаться. Но если
    // плеера нет совсем, музыку всё равно никто не слышит — снимаем.
    if (cur.status === 'playing') {
      ctx.offlineTimer = setTimeout(() => {
        const c2 = activeItem(ctx);
        if (c2 && c2.id === cur.id && c2.status === 'playing' && playersOnline(ctx) === 0)
          finish(ctx, c2.id, 'interrupted');
      }, 2 * PLAYER_GRACE_MS);
    }
  }, PLAYER_GRACE_MS);
}

// Цензура — своя у каждого пользователя + правила, работающие без настройки.
//
// Второй блок (autoBan) важен именно для «стримера не забанят»: свои списки
// стример заполняет вручную и почти всегда не успевает, а эти правила
// срабатывают сами. Они намеренно консервативны: всё, что может быть ошибкой,
// не блокируется, а уходит владельцу на проверку (см. needsReview).
const AUTO_BAN = [
  // явный adult / NSFW в названии или описании
  [/\b(?:porn|porno|pornhub|xvideos|xxx|hentai|nsfw|nude|naked|sex\s*tape|onlyfans)\b/i,
    'взрослый контент в названии'],
  // кириллица: \b в JS не работает, поэтому границы задаём явно
  [/(?:^|[^а-яё])(?:порно|порн[оа]графи|секс\s*видео|интим\s*видео|голы[ех]\s*(?:девуш|женщ|мужчин)|обнажённ)/i,
    'взрослый контент в названии'],
  // материалы, за которые прилетает страйк (18+/жестокость)
  [/\b(?:gore|beheading|execution\s+video|suicide|self\s*harm|шок[- ]?контент)\b/i,
    'жестокий/шокирующий контент'],
  // призывы к насилию и экстремизм — тут лучше перестраховаться и показать человеку
  [/\b(?:kill\s+(?:all|the)\s+\w+|heil\s+hitler)\b/i,
    'экстремистский контент'],
  [/(?:^|[^а-яё])нацистск\w*\s+гимн/i,
    'экстремистский контент'],
  [/(?:^|[^а-яё])нацистск\w*/i,
    'экстремистский контент'],
  // фишинг и раздача «бесплатных» подписок/крипты
  [/\b(?:free\s+(?:nitro|robux|vbucks|vbucks|gift\s+card)|crypto\s+giveaway|airdrop\s+claim)\b/i,
    'признаки скама/фишинга'],
  [/\b(?:промокод\s+на\s+бесплатн|бесплатн\w*\s+(?:подписк|кредит|деньги)|заработок\s+без\s+вложений)\b/i,
    'признаки скама/фишинга'],
  // то, за что реально банят канал: оскорбления и призывы к насилию
  [/(?:^|[^а-яё])(?:пидор|педик|хохол|чурк|жидовск|ниггер)(?:[^а-яё]|$)/i,
    'оскорбление в названии — риск бана'],
  [/(?:^|[^а-яё])(?:всех\s+(?:убить|перестрелять)|призыв\s+к\s+насилию)/i,
    'призыв к насилию']
];
// Жёсткие (сразу снимаем) — только то, что почти не бывает ошибкой.
const AUTO_HARD = new Set(['взрослый контент в названии', 'жестокий/шокирующий контент']);

function autoBan({ title, author, description }) {
  const hay = `${title || ''} ${author || ''} ${description || ''}`;
  for (const [re, why] of AUTO_BAN) {
    if (re.test(hay)) return { why, hard: AUTO_HARD.has(why) };
  }
  return null;
}

// Общий бан-лист владельца: применяется ко всем каналам, чтобы стримеру не
// приходилось заводить одни и те же запрещённые имена у себя. Живёт в KV, а
// не в репозитории: перечень запрещённых авторов не должен быть публичным.
const BAN_KEYS = ['bannedWords', 'bannedDomains', 'bannedUsers', 'bannedArtists'];
const BAN_SECTION = 'blocklist';
function globalBans() {
  const b = store.get(BAN_SECTION, {}) || {};
  const out = {};
  for (const key of BAN_KEYS) {
    const list = Array.isArray(b[key]) ? b[key] : [];
    out[key] = list.map(x => String(x || '').trim().toLowerCase()).filter(Boolean);
  }
  return out;
}

function checkBan(ctx, { url, title, author, requester, description, tags }) {
  const s = ctx.s;
  // Списки канала плюс общий список владельца. Канал может только дополнять
  // общий: убрать из него запись стример не может.
  const global = globalBans();
  const list = key => (Array.isArray(s[key]) ? s[key] : [])
    .map(x => String(x || '').trim().toLowerCase()).filter(Boolean)
    .concat(global[key] || []);
  // Метаданные приходят позже: проверяем и название, и автора, и описание с тегами.
  const hay = `${title || ''} ${author || ''} ${url || ''} ${description || ''} ${(tags || []).join(' ')}`.toLowerCase();
  const who = String(requester || '').toLowerCase();
  let host = '';
  try { host = new URL(String(url || '')).hostname.toLowerCase().replace(/^www\./, ''); } catch {}
  for (const w of list('bannedWords')) if (hay.includes(w)) return `запрещённое слово: ${w}`;
  for (const d of list('bannedDomains')) if (host === d || host.endsWith('.' + d) || hay.includes(d)) return `запрещённый домен: ${d}`;
  for (const u of list('bannedUsers')) if (who === u) return `пользователь в бане: ${u}`;
  for (const a of list('bannedArtists')) if (hay.includes(a)) return `запрещённый артист: ${a}`;
  return null;
}

// Авто-правила смотрят на метаданные: до oEmbed у трека нет названия,
// поэтому они проверяются отдельно и возвращают мягкий/жёсткий вердикт.
function checkAutoBan(item) {
  return autoBan({ title: item.title, author: item.author, description: item.description });
}

// «Глаза и уши»: сетевой досмотр трека (название + Википедия по автору).
//
// ВАЖНО (по просьбе Лисы): трек НЕ выходит в эфир, пока проверка не завершена.
// Раньше досмотр шёл параллельно и трек мог уже играть, когда выяснялось, что
// он проблемный. Теперь это шлюз:
//
//   sight.state === 'checking' — ждём, startNext трек не берёт;
//   sight.state === 'clean'    — проверено, можно играть;
//   sight.state === 'flagged'  — риск найден, решает человек.
//
// Если проверка не удалась (нет сети, таймаут), трек помечается 'clean' с
// пометкой error: держать очередь вечно из-за упавшей Википедии нельзя.
const SIGHT_REVIEW_AT = 3;     // сумма весов, при которой зовём человека
const SIGHT_TIMEOUT_MS = 9000; // дольше держать очередь смысла нет

function inspectItem(ctx, item) {
  // settle() вызывается несколько раз (oEmbed, затем yt-dlp). Пока проверка
  // идёт, второй вызов не нужен — иначе на один трек уйдёт два запроса.
  if (item.sightChecked || item.sightRunning) return;
  const hasAuthor = String(item.author || '').trim().length >= 3;
  item.sightChecked = true;
  item.sightRunning = true;
  // Пока идёт запрос — трек не стартует (см. sightReady/startNext).
  item.sight = { state: 'checking', score: 0, reasons: [], sources: [] };
  const guard = new Promise((_, rej) =>
    setTimeout(() => rej(new Error('timeout')), SIGHT_TIMEOUT_MS).unref());
  Promise.race([eyes.inspectOnce(item), guard]).then(sight => {
    // Автора не было — результат неполный, разрешаем перепроверку.
    if (!hasAuthor) item.sightChecked = false;
    finishSight(ctx, item, sight, null);
  }).catch(e => {
    // Нет сети / таймаут: не блокируем эфир, но и «чистым» молча не считаем.
    if (!hasAuthor) item.sightChecked = false;
    finishSight(ctx, item, null, e.message);
  });
}

function finishSight(ctx, item, sight, error) {
  item.sightRunning = false;
  const score = (sight && sight.score) || 0;
  item.sight = {
    state: error ? 'clean' : score >= SIGHT_REVIEW_AT ? 'flagged' : 'clean',
    score,
    reasons: (sight && sight.reasons) || [],
    sources: (sight && sight.sources) || [],
    error: error || null,
    at: Date.now()
  };
  if (sight && sight.reasons && sight.reasons.length) {
    item.sightWhy = sight.reasons.map(r => r.why).join(', ');
  }
  if (error) console.warn(`[sight:${ctx.key}] ${item.youtubeId}: проверка не удалась (${error})`);
  // Риск найден → владельцу. Трек к этому моменту ещё не играл (шлюз).
  if (item.sight.state === 'flagged' && item.status === 'queued'
      && ctx.s.requireModeration && !item.brainOverridden) {
    item.status = 'pending';
    item.queuedAt = null;
    item.needsReview = 'sight';
    console.log(`[sight:${ctx.key}] ${item.youtubeId}: ${item.sightWhy} — на проверку`);
  }
  // Проверка завершилась. Если трек ждал именно её (pending + бот включён),
  // надо дать боту шанс одобрить его сейчас — иначе он так и останется
  // висеть: tryAutoApprove больше никто не позовёт.
  if (item.status === 'pending') tryAutoApprove(ctx, item);
  // Трек всё ещё queued и ничего не играет — пора запускать (startNext сам
  // проверит шлюз, он уже 'clean').
  if (item.sight.state === 'clean') startNext(ctx);
  changed(ctx);
}

// «Уши»: одно сообщение чата. Порог выше, чем у треков: в чате ругаются
// чаще, и банить за каждое слово нельзя. Пишем только явное.
const CHAT_RISK_AT = 3;
function hearChat(userKey, event, text) {
  if (!text || text.length < 3) return;
  let r;
  try { r = eyes.hear(text); } catch { return; }
  if (!r || r.score < CHAT_RISK_AT) return;
  const who = event.chatter_user_name || event.chatter_user_login || 'зритель';
  const why = r.hits.map(h => h.why).join(', ');
  try {
    const hash = require('crypto').createHash('sha256').update(text).digest('hex').slice(0, 12);
    brain.chatEvent(userKey, { user: who, textHash: hash, score: r.score, why });
  } catch {}
  console.log(`[ears:${userKey}] ${who}: ${why} (${r.score})`);
}

// Единая точка отклонения/отмены pending или queued: возврат баллов и уведомление.
function cancelQueued(ctx, item, reason = 'отменён') {
  if (!item || !['pending', 'queued'].includes(item.status)) return false;
  item.status = item.status === 'pending' ? 'rejected' : 'removed';
  item.queuedAt = null;
  if (Number(item.paid) > 0 && !item.refunded) {
    item.refunded = true;
    refundCoins(item.userId, Number(item.paid));
  }
  // Исход зафиксирован — «мозг» не должен обучаться на треке, который
  // никогда не играл из-за бана (иначе баны начнут размывать веса правил).
  try { brain.outcome(ctx.key, item, item.status === 'rejected' ? 'cancelled' : 'removed'); } catch {}
  releaseMedia(item.audioUrl);
  releaseMedia(item.videoUrl);
  if (trackHooks.onTrackRejected)
    Promise.resolve(trackHooks.onTrackRejected(item.id, reason)).catch(() => {});
  else if (trackHooks.onTrackFailed)
    Promise.resolve(trackHooks.onTrackFailed(ctx, item.id)).catch(() => {});
  changed(ctx);
  return true;
}

// Заказ, зависший в pending, держит баллы зрителя замороженными: Twitch
// разрешает вернуть их только отменой UNFULFILLED-выкупа, а отмена у нас
// происходит лишь по кнопке «Отклонить». Если хозяин не нажал ни «Одобрить»,
// ни «Отклонить» (отошёл, не заметил, досмотр не смог скачать ролик), заказ
// висит вечно, и баллы не возвращаются. Поэтому pending истекает сам:
// не дождался решения за PENDING_TTL_MS — снимаем заказ и возвращаем баллы.
const PENDING_TTL_MS = Math.max(1000, Number(process.env.PENDING_TTL_MS) || 10 * 60e3);
// Окно на решение хозяина считаем от последнего вердикта проверок: глубокий
// досмотр может идти до 20 минут, и это время не должно его съедать.
function pendingSince(item) {
  const marks = [item.pendingAt, item.deep && item.deep.at, item.sight && item.sight.at, item.createdAt]
    .map(Number).filter(n => n > 0);
  return marks.length ? Math.max(...marks) : 0;
}
function expirePending(ctx) {
  const now = Date.now();
  let n = 0;
  for (const item of ctx.q.items) {
    if (!item || item.status !== 'pending') continue;
    const d = item.deep && item.deep.state;
    // Досмотр реально идёт (агент взял в работу или жив и вот-вот возьмёт) —
    // не торопим: у него свой бюджет ожидания. Мёртвый агент проверку не
    // задерживает: иначе pending висел бы вечно при выключенном ПК.
    if (d === 'running' || (d === 'queued' && deepAgentAlive())) continue;
    const since = pendingSince(item);
    if (!since || now - since < PENDING_TTL_MS) continue;
    const mins = Math.max(1, Math.round(PENDING_TTL_MS / 60e3));
    if (cancelQueued(ctx, item, `авто: не дождался подтверждения за ${mins} мин`)) n++;
  }
  return n;
}
// Сторож на уровне модуля: pending бывает и без запросов к серверу.
const PENDING_SWEEP_MS = Math.min(30e3, Math.max(200, Math.round(PENDING_TTL_MS / 3)));
setInterval(() => {
  for (const key of new Set([...Object.keys(queues), ...Object.keys(usettings)])) {
    try { expirePending(ctxFor(key)); } catch (e) { console.warn('[queue] pending expiry:', e.message); }
  }
}, PENDING_SWEEP_MS).unref();

function applyLateBan(ctx, item) {
  const lateBan = checkBan(ctx, {
    url: item.url, title: item.title, author: item.author,
    requester: item.requester, description: item.description, tags: item.tags
  });
  if (lateBan) {
    const done = cancelQueued(ctx, item, lateBan);
    if (done) { console.log(`[moderation:${ctx.key}] ${item.youtubeId}: ${lateBan}`); return true; }
    // Метаданные успели прийти, когда трек уже играл (модерация выключена или
    // плеер стартовал мгновенно). Тогда отменять нечего — трек надо снять.
    if (item.status === 'starting' || item.status === 'playing') {
      console.log(`[moderation:${ctx.key}] ${item.youtubeId}: ${lateBan} — снимаю с эфира`);
      finish(ctx, item.id, 'removed', { by: 'moderation', how: 'late-ban' });
      return true;
    }
  }
  const maxDur = Math.max(0, Number(effOf(ctx).maxDurationSec) || 0);
  if (maxDur && Number(item.duration) > maxDur && cancelQueued(ctx, item, 'слишком длинный трек')) {
    console.log(`[moderation:${ctx.key}] ${item.youtubeId}: длительность > лимита`);
    return true;
  }
  // Авто-правила: то, что стример не успел внести в свои списки. Жёсткое
  // снимаем сразу, мягкое — отдаём владельцу на проверку (если модерация вкл).
  const auto = checkAutoBan(item);
  if (auto) {
    if (auto.hard && cancelQueued(ctx, item, auto.why)) {
      console.log(`[moderation:${ctx.key}] ${item.youtubeId}: ${auto.why} (авто)`);
      return true;
    }
    if (!auto.hard && item.status === 'queued' && ctx.s.requireModeration) {
      item.status = 'pending';
      item.queuedAt = null;
      item.needsReview = 'auto';
      item.autoBanWhy = auto.why;
      console.log(`[moderation:${ctx.key}] ${item.youtubeId}: ${auto.why} — на проверку`);
      changed(ctx);
    }
  }
  return false;
}

// Бот одобряет заказ ТОЛЬКО после того, как пришли все метаданные и проверки.
// Раньше включённый бот просто выключал ручную модерацию — теперь это реально бот.
function tryAutoApprove(ctx, item) {
  // TikTok и файл проходят только через локального агента: без его вердикта
  // авто-одобрения нет даже при выключенной ручной модерации и мёртвом агенте.
  if (item.source && item.source !== 'youtube') return;
  if (!botOnFor(ctx.key) || !ctx.s.requireModeration) return;
  // Канал попросил оставить боту только проверку (баны/цензура), а финальное
  // решение оставить за человеком. Отклонения бот по-прежнему делает.
  if (ctx.s.botManualApprove) return;
  if (item.status !== 'pending') return;
  if (!item.metaDone || !item.mediaDone) return;
  // Досмотр интернета ещё идёт — ждём его результата, а не одобряем наугад.
  if (item.sight && item.sight.state === 'checking') return;
  // Глаза и уши: пока агент не проверил кадры и звук, авто-одобрения нет —
  // но только если агент вообще есть. На Render его нет, и ждать там некого:
  // иначе каждый чистый заказ висел бы в pending до ручного клика.
  if (deepWait(item)) return;
  // «Мозг» уже сказал «стоп» — автоматика не должна это перебивать.
  if (item.brain && item.brain.action !== 'allow' && !item.brainOverridden) return;
  // Авто-правила нашли что-то мягкое — решает человек, а не бот.
  if (item.needsReview === 'auto') return;
  // Сетевой досмотр нашёл скандальный материал — тоже решает человек.
  if (item.needsReview === 'sight') return;
  const plan = item.userId ? planOf(item.userId) : null;
  if (plan && plan.nomod) {
    item.status = 'queued';
    item.queuedAt = Date.now();
    startNext(ctx);
    changed(ctx);
    return;
  }
  if (applyLateBan(ctx, item)) return;
  item.status = 'queued';
  item.queuedAt = Date.now();
  console.log(`[bot:${ctx.key}] ${item.youtubeId}: авто-одобрен`);
  startNext(ctx);
  changed(ctx);
}

// Общая точка добавления трека: и из /api/queue, и из выкупов Twitch.
function addTrack(ctx, { url, requester, userId, via = 'site', trusted = false, priority = false, paid = 0, orderValue = 0, twitchId = '', twitchLogin = '', source = '', title = '', twitchCost = 0 } = {}) {
  let clean = String(url || '').trim();
  // Тип источника определяем по содержимому, а не по названию награды:
  // одна и та же награда может прийти с YouTube, TikTok или файлом.
  const detected = source === 'file' ? 'file'
    : source === 'tiktok' ? 'tiktok'
      : sources.isUrlSource(source) ? source
        : (sources.detect(clean) || (ytId(clean) ? 'youtube' : null));
  if (!detected) return { ok: false, error: 'Нужна ссылка на YouTube, TikTok, Рутуб, VK, SoundCloud или файл с устройства' };
  const original = clean;
  let vid, kind, fileBlob = null;
  if (detected === 'youtube') {
    vid = ytId(clean);
    if (!vid) return { ok: false, error: 'Нужна ссылка на YouTube' };
    clean = `https://www.youtube.com/watch?v=${vid}`;
    kind = /music\.youtube\.com/.test(original) ? 'audio' : 'video';
  } else if (detected === 'tiktok') {
    clean = sources.canonicalTiktok(clean);
    if (!clean) return { ok: false, error: 'Некорректная ссылка TikTok' };
    vid = 'tt_' + crypto.createHash('sha256').update(clean).digest('hex').slice(0, 12);
    kind = 'video';
  } else if (sources.isUrlSource(detected)) {
    clean = sources.canonicalPlatform(clean);
    if (!clean) return { ok: false, error: `Некорректная ссылка: ${sources.label(detected)}` };
    vid = `${detected}_` + crypto.createHash('sha256').update(clean).digest('hex').slice(0, 12);
    kind = 'video';
  } else {
    fileBlob = getBlob(clean);
    if (!fileBlob) return { ok: false, error: 'Файл не найден или устарел — загрузи его заново' };
    vid = 'file_' + String(clean).match(/([a-f0-9]{16,})/i)?.[1]?.slice(0, 12);
    kind = /^audio\//.test(fileBlob.contentType) ? 'audio' : 'video';
  }

  const s0 = ctx.s;
  // ytId ищет ID где угодно в строке — канонизируем адрес, чтобы в yt-dlp
  // не ушёл произвольный внутренний URL с ?v=….
  // (для TikTok/файла канонизация уже сделана выше)
  // Профиль кабинета: лимиты, кулдаун и порог скипа подстраиваются под этот
  // конкретный канал (категория, язык, онлайн). Сырые настройки s0 остаются
  // нетронутыми, рабочие значения — в ctx.eff.
  ctxProfile(ctx);
  const s = ctx.eff || s0;
  const key = userId || `guest:${requester || 'unknown'}`;
  const ban = checkBan(ctx, { url: original, title: vid, requester });
  if (ban) return { ok: false, error: ban };
  const cooldown = Math.max(0, Number(s.cooldownSec) || 0) * 1000;
  if (!trusted && cooldown) {
    const wait = cooldown - (Date.now() - (ctx.lastOrderAt.get(key) || 0));
    if (wait > 0) return { ok: false, error: `Подожди ${Math.ceil(wait / 1000)} с` };
  }

  const active = ctx.q.items.filter(i => ['pending', 'queued', 'starting', 'playing'].includes(i.status));
  // Старые копии снятого заказа не должны висеть в «ждут одобрения» и мешать
  // повторному заказу того же ролика.
  ctx.q.items = ctx.q.items.filter(i =>
    !(i.youtubeId === vid && ['rejected', 'removed', 'done'].includes(i.status)
      && Date.now() - (i.createdAt || i.queuedAt || 0) > 120000));
  if (active.length >= (Number(s.maxQueue) || 50)) return { ok: false, error: 'Очередь заполнена' };
  if (!s.allowDuplicates) {
    const same = active.find(i => i.youtubeId === vid);
    // Уже заказано — не создаём вторую копию, возвращаем существующую.
    if (same) return { ok: true, item: pubItem(same), existing: true };
  }
  // лимит активных заказов на одного зрителя/пользователя
  const maxPer = Math.max(0, Number(s.maxPerUser) || 0);
  if (maxPer) {
    const mine = active.filter(i => (i.userId || `guest:${i.requester}`) === key).length;
    if (mine >= maxPer) return { ok: false, error: `У тебя уже ${maxPer} заказов в очереди — дождись очереди` };
  }

  // Бот НЕ отменяет ручную проверку: он одобряет заказ только после того,
  // как пришли метаданные и все ban-листы проверены. Pro/Elite — исключение.
  const sub = userId ? planOf(userId) : null;
  const bypassMod = !!(sub && sub.nomod);
  // TikTok, файл и ссылки с других площадок НЕ уходят в эфир без локального агента — «бот всё проверяет».
  const needsBot = detected !== 'youtube';
  const status = needsBot ? 'pending'
    : ((!s.requireModeration || via === 'fallback' || bypassMod) ? 'queued' : 'pending');
  const item = {
    id: newId(), youtubeId: vid, url: clean, requester: requester || 'гость',
    userId: userId || null, via,
    source: detected, sourceUrl: detected === 'youtube' ? '' : clean,
    fileName: fileBlob ? fileBlob.name : '',
    status, createdAt: Date.now(), queuedAt: status === 'queued' ? Date.now() : null,
    priority: !!priority,
    title: detected === 'file' ? (fileBlob.name || vid) : (title || vid),
    thumb: detected === 'youtube' ? thumbOf(vid) : null,
    duration: 0,
    description: '', tags: [],
    // У файла имя/тип известны сразу; длительность и заголовок уточнит агент.
    metaDone: detected === 'file',
    mediaDone: detected === 'file',
    audioUrl: detected === 'file' ? clean : null,
    // Шлюз проверки стоит с момента создания: трек не стартует, пока
    // досмотр не закончен (см. sightReady/startNext). Сразу 'checking',
    // а не undefined — иначе первый startNext успел бы его пропустить.
    sight: { state: 'checking', score: 0, reasons: [], sources: [] },
    // Глубокий досмотр (глаза+уши) выполняет локальный агент: на Render
    // YouTube не скачать. Фоновая музыка эфира проверку не ждёт.
    deep: (via === 'fallback' && !needsBot) ? null : { state: 'queued', at: Date.now() },
    kind,
    paid: Number(paid) || 0,
    // Цена заказа в монетах: по ней считаются доли стримеру/сайту/зрителю,
    // когда трек реально стартует. У бесплатных публичных заказов — 0.
    orderValue: Math.max(0, Math.round(Number(orderValue) || 0)),
    // Twitch-профиль заказчика: даже без регистрации на сайте видно, кто это.
    twitchId: String(twitchId || ''),
    twitchLogin: String(twitchLogin || ''),
    // Сколько баллов канала реально списали за выкуп (цена награды в момент
    // заказа). Нужно для честной статистики «потрачено баллов»: цена награды
    // может потом поменяться, а старые заказы должны считаться по своей.
    twitchCost: Math.max(0, Math.round(Number(twitchCost) || 0))
  };
  ctx.q.items.push(item);
  ctx.lastOrderAt.set(key, Date.now());
  brain.log(ctx.key, 'order', { youtubeId: vid, requester: item.requester, title: item.title });
  const settle = () => {
    if (!applyLateBan(ctx, item)) tryAutoApprove(ctx, item);
    // Досмотр запускаем ДО startNext: он ставит шлюз и, когда закончится,
    // сам позовёт startNext. Раньше он шёл после, и трек успевал выйти в
    // эфир непроверенным — ровно то, от чего просили уберечь стримера.
    inspectItem(ctx, item);
    // Трек до этого ждал метаданных (иначе проверки бан-листов бессмысленны).
    // Теперь проверки отработали — можно запускать. Если уже что-то играет
    // или трек отменён, startNext просто ничего не сделает.
    startNext(ctx);
    // Теневой вердикт «мозга»: считается один раз, после метаданных.
    // Пока только пишется в журнал — поведение очереди не меняет.
    // Ждём полные данные (metaDone + mediaDone): иначе вердикт ставится
    // по одному названию и блокирует нормальные треки «на всякий случай».
    const metaComplete = item.metaDone && (item.mediaDone || process.env.SKIP_YTDLP === '1');
    if (!item.brainJudged && metaComplete) {
      item.brainJudged = true;
      try {
        item.brain = brain.judge(ctx.key, item, ctx.s);
        // Теневой режим: трек не отменяем, а отдаём модератору на проверку —
        // видно, что «мозг» сработал бы, и решение остаётся за человеком.
        if (item.brain && item.brain.action !== 'allow' && item.status === 'queued') {
          item.status = 'pending';
          item.queuedAt = null;
          item.needsReview = item.brain.action === 'block' ? 'bot' : 'bot-review';
        }
        // Авто-правила работают и с выключенной модерацией: жёсткое уже снято
        // в applyLateBan, мягкое здесь только помечаем для владельца.
        const auto = checkAutoBan(item);
        if (auto) {
          item.autoBanWhy = auto.why;
          if (!auto.hard && item.status === 'queued' && ctx.s.requireModeration) {
            item.status = 'pending';
            item.queuedAt = null;
            item.needsReview = 'auto';
          }
        }
      } catch (e) { console.warn('[brain]', e.message); }
    }
    // «Глаза»: читаем то, что видит стример (название/автор/описание) и,
    // если автор похож на артиста, смотрим статью в Википедии — не скандальный
    // ли это материал. Итог: 'clean' — можно играть, 'flagged' — решает человек.
    changed(ctx);
  };
  if (detected === 'youtube') lookupMeta(vid).then(m => {
    item.title = m.title;
    if (m.author && !item.author) item.author = m.author;
    item.metaDone = true;
    settle();
  }).catch(() => { item.metaDone = true; settle(); });
  // На Render yt-dlp блокируется YouTube («not a bot») — не дёргаем его,
  // плеер сразу использует YouTube IFrame API.
  if (detected === 'file') {
    // Медиа уже лежит на сервере; заголовок и длительность пришлёт агент.
  } else if (detected === 'youtube' && process.env.SKIP_YTDLP !== '1') resolveYoutube(clean).then(m => {
    if (m.title && item.metaDone === false) item.title = m.title;
    if (m.author) item.author = m.author;
    if (m.duration > 0) item.duration = m.duration;
    item.description = m.description || '';
    item.tags = Array.isArray(m.tags) ? m.tags : [];
    item.audioUrl = m.audioUrl;
    item.videoUrl = m.videoUrl;
    item.mediaDone = true;
    settle();
    const activeNow = activeItem(ctx);
    if (activeNow && activeNow.id === item.id && activeNow.status === 'playing') armWatchdog(ctx, activeNow);
  }).catch(e => {
    console.warn(`[resolve] ${vid}: ${e.message}`);
    item.mediaDone = true;
    settle();
  });
  // В режиме YouTube-эмбеда медиа готово сразу: плеер сам берёт видео по id.
  // Долгоживущий резолвер оставили бы трек навсегда в metaDone=false —
  // то есть очередь стояла бы молча. TikTok и другие площадки ждут агента:
  // пока он не скачает ролик и не вернёт проверенный /media/<id>, трек не играет.
  else if (detected === 'youtube') item.mediaDone = true;
  if (status === 'queued') startNext(ctx);
  changed(ctx);
  try {
    const sn = settingsFor(ctx.key);
    if (sn.discordNotifyOrders) {
      const label = item.title || item.youtubeId || url;
      notifyDiscord(ctx.key, `🎵 Новый заказ: ${label}${requester ? ' — ' + requester : ''}`);
    }
  } catch {}
  return { ok: true, item: pubItem(item) };
}

// Выкуп рандом-награды: отдельный вид элемента очереди. Он не идёт через
// YouTube-резолвер и локального досмотрщика — файлы уже загружены владельцем
// канала, поэтому проверка контента не нужна. FULFILLED/CANCELED выкупа
// работают через общий id заказа, как и у музыкальных треков.
function addRandomItem(ctx, { pack, item, requester, userId, via = 'twitch',
  twitchId = '', twitchLogin = '', twitchCost = 0 } = {}) {
  const p = pack || {};
  const a = item || {};
  const artUrl = rewardPacks.safeAssetUrl(a.url);
  if (!artUrl) return { ok: false, error: 'Ассет пачки недоступен' };
  ctxProfile(ctx);
  const s = effOf(ctx);
  const active = ctx.q.items.filter(i => ['pending', 'queued', 'starting', 'playing'].includes(i.status));
  if (active.length >= (Number(s.maxQueue) || 50)) return { ok: false, error: 'Очередь заполнена' };
  const key = userId || `guest:${requester || 'unknown'}`;
  const maxPer = Math.max(0, Number(s.maxPerUser) || 0);
  if (maxPer && active.filter(i => (i.userId || `guest:${i.requester}`) === key).length >= maxPer)
    return { ok: false, error: `У тебя уже ${maxPer} заказов в очереди — дождись очереди` };
  const artKind = ['image', 'gif', 'video'].includes(a.kind) ? a.kind : 'image';
  const dur = Math.max(0, Math.min(3600, Math.round(Number(a.duration) || 0)));
  const randomItem = {
    id: newId(),
    // Искусственный id только для логов/совместимости со старым UI.
    youtubeId: `random_${String(p.id || 'pack').slice(0, 12)}`,
    url: '', requester: requester || 'гость', userId: userId || null, via,
    source: 'random', sourceUrl: '', kind: 'random', artKind,
    artUrl, audioUrl: artKind === 'video' ? null : (rewardPacks.safeAssetUrl(a.audioUrl) || null),
    packId: String(p.id || ''), packName: String(p.name || 'Пачка'),
    rewardId: String(p.rewardId || ''), rewardTitle: String(p.rewardTitle || ''),
    title: a.name ? `${p.name || 'Рандом'}: ${a.name}` : (p.name || 'Рандом-награда'),
    // foto/gif показываем как есть; превью видео не нужно — оно full screen.
    thumb: artKind === 'video' ? '' : artUrl,
    status: 'queued', createdAt: Date.now(), queuedAt: Date.now(),
    priority: false, duration: dur,
    metaDone: true, mediaDone: true, sight: null, deep: null,
    paid: 0, orderValue: 0,
    twitchId: String(twitchId || ''), twitchLogin: String(twitchLogin || ''),
    twitchCost: Math.max(0, Math.round(Number(twitchCost) || 0))
  };
  ctx.q.items.push(randomItem);
  startNext(ctx);
  changed(ctx);
  return { ok: true, item: pubItem(randomItem) };
}

let trackHooks = {};
let botEnabled = false;
// Бот работает в канале, только если он включён глобально И не выключен
// самим стримером. Одна точка правды: и автоодобрение, и выдача статуса,
// и результат досмотра спрашивают её, а не глобальный флаг напрямую.
const botOnFor = key => botEnabled === true && settingsFor(key).botMod !== false;

// ключ плеера -> userId (для /api/player/* и ?key= в OBS)
const playerKeyMap = new Map();
// Диагностика «OBS не подключается»: когда OBS приходит с незнакомым ключом,
// значит в источнике лежит старая или чужая ссылка.
let badPlayerKeyAt = 0;
let badPlayerKeyCount = 0;
function playerDiagnostics() {
  return { badKeyAt: badPlayerKeyAt, badKeyCount: badPlayerKeyCount };
}
function rebuildPlayerKeys() {
  playerKeyMap.clear();
  for (const [k, s] of Object.entries(usettings)) {
    // Алиас — вечная ссылка для OBS: он не меняется при ротации ключа.
    // Но если алиас утёк (попал в revoked-список), он отзывается так же,
    // как ключ: перестаёт пускать, а при следующем /api/queue выдаётся новый.
    if (s.playerAlias && REVOKED_PLAYER_KEYS.has(keyPrint(s.playerAlias))) {
      console.log(`[queue] ротация алиаса плеера для ${k}`);
      delete s.playerAlias;
      saveUsettings();
    }
    if (s.playerAlias) playerKeyMap.set(s.playerAlias, k);
    if (!s.playerKey) continue;
    // Отозванный ключ не попадает в карту: запрос с ним получит отказ,
    // а ensurePlayerKey выдаст владельцу канала новый.
    if (REVOKED_PLAYER_KEYS.has(keyPrint(s.playerKey))) continue;
    playerKeyMap.set(s.playerKey, k);
  }
}
// Версия ключа плеера. Поднимать, если скомпрометированы ВСЕ ключи сразу:
// при старте ключи с другой версией перегенерируются (см. ensurePlayerKey).
// Точечно утёкший ключ отзывается через REVOKED_PLAYER_KEYS ниже — так OBS
// остальных стримеров не приходится перенастраивать.
const PLAYER_KEY_VERSION = 2;
// sha256 ключей плеера, попавших в публичный репозиторий (tools/obs-repoint.cjs,
// tools/recheck.cjs). Такой ключ перестаёт пускать и сразу перегенерируется.
const REVOKED_PLAYER_KEYS = new Set([
  'e87085b58958d935bdc0799e0826e4e9549bc62299551e0739279459be0f1d6b',
  ...String(process.env.PLAYER_KEY_REVOKED || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
]);
const keyPrint = k => crypto.createHash('sha256').update(String(k || '')).digest('hex');
const revokedPlayerKey = k => !!k && REVOKED_PLAYER_KEYS.has(keyPrint(k));
function ensurePlayerKey(key) {
  const s = settingsFor(key);
  // Раньше ключ выводился HMAC от STATE_KEY, который утёк в git, — значит
  // все старые ключи скомпрометированы. Разово ротируем в случайный.
  if (!s.playerKey || revokedPlayerKey(s.playerKey) || s.playerKeyVersion !== PLAYER_KEY_VERSION) {
    if (s.playerKey) console.log(`[queue] ротация ключа плеера для ${key}`);
    s.playerKey = crypto.randomBytes(18).toString('hex');
    s.playerKeyVersion = PLAYER_KEY_VERSION;
    rebuildPlayerKeys();
    saveUsettings();
  }
  return s.playerKey;
}
function resolvePlayerKey(key) {
  if (!key) return null;
  if (!playerKeyMap.size) rebuildPlayerKeys();
  return playerKeyMap.get(String(key)) || null;
}
// Вечная ссылка для OBS. Ключ плеера может ротироваться (утечка, смена
// версии) — тогда старая ссылка в OBS перестаёт работать. Алиас не меняется
// никогда: в OBS лежит ?key=<alias>, а сервер сам знает, чей это канал.
function ensurePlayerAlias(key) {
  const s = settingsFor(key);
  if (!s.playerAlias) {
    s.playerAlias = crypto.randomBytes(10).toString('hex');
    rebuildPlayerKeys();
    saveUsettings();
  }
  return s.playerAlias;
}
function playerAliasOf(key) {
  const s = settingsFor(key);
  return s.playerAlias || ensurePlayerAlias(key);
}
rebuildPlayerKeys();

// Аналитика очереди: топ треков и топ заказчиков.
function analytics(ctx) {
  const byTrack = new Map();
  const byUser = new Map();
  const titles = new Map();
  const day = 864e5, now = Date.now();
  let today = 0, week = 0, active = 0;
  for (const i of ctx.q.items) {
    if (['removed', 'rejected'].includes(i.status)) continue;
    byTrack.set(i.youtubeId, (byTrack.get(i.youtubeId) || 0) + 1);
    titles.set(i.youtubeId, i.title || i.youtubeId);
    const who = String(i.requester || '?').toLowerCase();
    byUser.set(who, (byUser.get(who) || 0) + 1);
    const age = now - (i.createdAt || 0);
    if (age <= day) today++;
    if (age <= 7 * day) week++;
    if (['queued', 'starting', 'playing'].includes(i.status)) active++;
  }
  const total = ctx.q.items.length;
  const share = n => total ? Math.round(n / total * 100) : 0;
  const top = m => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([k, n]) => ({ name: titles.get(k) || k, n, share: share(n) }));
  return {
    total,
    played: ctx.q.items.filter(i => i.status === 'done').length,
    queued: ctx.q.items.filter(i => i.status === 'queued').length,
    pending: ctx.q.items.filter(i => i.status === 'pending').length,
    active,
    today, week,
    uniqueRequesters: byUser.size,
    topTracks: top(byTrack),
    topRequesters: [...byUser.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
      .map(([name, n]) => ({ name, n, share: share(n) }))
  };
}

function mountQueue(app, server, { currentUser, hydrateSession, onSettingsChanged, rewardStatus, onTrackStarted, onTrackDone, onTrackFailed, onTrackRejected, botEnabled: botOnStart }) {
  trackHooks = { onTrackStarted, onTrackDone, onTrackFailed, onTrackRejected };
  botEnabled = !!botOnStart;
  // «Мозг»: журнал + правила + обучение на своих исходах. Живёт локальным
  // файлом SQLite, в KV уезжает только компактный снимок весов.
  brain.init({ store });
  setInterval(() => { try { brain.save(); } catch {} }, 5 * 60e3).unref();
  // Потоки от yt-dlp: same-origin, с поддержкой Range и без CORS-проблем.
  app.get('/media/:id', streamMedia);

  wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });

  wss.on('connection', (ws, req) => {
    ws.keys = new Set();
    wsClients.add(ws);
    ws.role = 'app';
    let bound = false;
    ws.on('message', async raw => {
      let m = {};
      try { m = JSON.parse(String(raw)); } catch {}
      if (m.type !== 'hello') return;
      const role = m.role === 'player' ? 'player' : m.role === 'avatar' ? 'avatar' : 'app';
      // Плеер авторизуется своим playerKey, оверлей Аи — отдельным токеном
      // из /api/avatar/token (не даёт прав на API), кабинет — только сессией:
      // клиент больше не может подписаться на чужой userId просто зная его.
      let ukey = null;
      if (role === 'player') {
        ukey = resolvePlayerKey(m.key);
      } else if (role === 'avatar' && m.token) {
        const hash = crypto.createHash('sha256').update('avatar:' + String(m.token)).digest('hex');
        try {
          const rec = await store.kvGet('sess:' + hash);
          if (rec && rec.scope === 'avatar' && rec.userId && rec.exp > Date.now()) ukey = rec.userId;
        } catch {}
      } else {
        const fakeReq = {
          headers: req.headers,
          get: name => req.headers[String(name).toLowerCase()]
        };
        // После рестарта сессия ещё не в кэше — подтягиваем её из KV.
        if (hydrateSession) { try { await hydrateSession(fakeReq); } catch {} }
        const u = currentUser(fakeReq);
        if (u && !u.banned) ukey = u.id;
      }
      if (!ukey) return;
      // Один сокет = один арендатор. Раньше каждый hello просто добавлял
      // ключ в Set — один сокет мог получать состояния двух каналов сразу.
      if (bound) {
        if (!ws.keys.has(ukey)) ws.close(1008, 'tenant change');
        return;
      }
      bound = true;
      ws.role = role;
      ws.keys.add(ukey);
      const ctx = ctxFor(ukey);
      if (role === 'player') {
        ctx.lastPlayerPing = Date.now();
        clearTimeout(ctx.offlineTimer);
      }
      broadcastAll(ws);
    });
    ws.on('close', () => {
      wsClients.delete(ws);
      setTimeout(() => {
        for (const key of ws.keys) {
          const ctx = ctxFor(key);
          broadcast(ctx);
          checkPlayer(ctx);
        }
      }, 50);
    });
    ws.send(JSON.stringify({ type: 'state', key: '', state: { serverNow: Date.now(), players: 0, now: null, queue: [] } }));
  });

  function broadcastAll(ws) {
    for (const key of ws.keys) {
      const ctx = ctxFor(key);
      ws.send(JSON.stringify({ type: 'state', key, state: state(ctx) }));
    }
  }

  // Разовая ротация скомпрометированных детерминированных ключей плеера.
  for (const key of Object.keys(usettings)) ensurePlayerKey(key);
  // поднимаем все существующие очереди
  for (const key of Object.keys(queues)) {
    const ctx = ctxFor(key);
    // Заказы старше суток в очереди — мусор от старых тестов/деплоев.
    // Раньше они сами собой уходили в эфир при рестарте сервера.
    for (const i of ctx.q.items) {
      if (i.status !== 'queued' || !i.createdAt || Date.now() - i.createdAt <= 24 * 60 * 60e3) continue;
      // Через cancelQueued, а не руками: он возвращает монеты и дёргает хук
      // Twitch, чтобы баллы за старый заказ тоже вернулись автоматически.
      if (cancelQueued(ctx, i, 'заказ устарел')) {
        i.finishedAt = Date.now();
        i.stopHow = 'stale';
      }
    }
    resumePlaying(ctx);
    startNext(ctx);
    save(ctx);
  }

  // Авто-реакции Аи: следит за сменой трека и сама болтает, чтобы эфир не молчал.
  // Ничего не меняет в очереди — только шлёт реплику в /ws и (по желанию) в чат.
  const avatarLast = new Map();
  const AYA_AUTO_PROMPTS = [
    'поделись милой мыслью или наблюдением, как будто ты сейчас смотришь эфир',
    'задай зрителям неожиданный милый вопрос',
    'вспомни что-то забавное про аниме или игры и поделись этим',
    'похвали или по-доброму подшути над музыкой в очереди',
    'скажи милый комплимент зрителям или Лисе',
    'придумай короткую милую шалость и расскажи о ней',
    'расскажи короткий интересный факт, который тебя удивил'
  ];
  async function avatarReact(ctx, event, extra) {
    if (!ctx.s.avatarEnabled) return;
    if (Date.now() - (avatarLast.get(ctx.key) || 0) < 7000) return;
    avatarLast.set(ctx.key, Date.now());
    try {
      const st = state(ctx);
      const a = await avatarBrain.think({
        ukey: ctx.key, event,
        message: extra && extra.message,
        who: extra && extra.who,
        ctxInfo: { now: st.now && (st.now.title || st.now.name), queue: st.queue, topTracks: st.topTracks }
      });
      if (a.text) {
        broadcastAvatar(ctx, { type: 'say', text: a.text, emotion: a.emotion, event, at: Date.now() });
        if (ctx.s.avatarChat !== false) {
          try { require('./twitch-rewards').sendChat(ctx.key, a.text).catch(() => {}); } catch {}
        }
      }
    } catch (e) { console.warn('[avatar] ' + e.message); }
  }
  setInterval(() => {
    const now = Date.now();
    for (const key of Object.keys(queues)) {
      const ctx = ctxFor(key);
      if (!ctx.s.avatarEnabled) continue;
      const cur = activeItem(ctx);
      const sig = cur ? cur.id + ':' + cur.status : 'idle';
      const prev = avatarLast.get('sig:' + key);
      if (prev && prev !== sig) {
        avatarLast.set('sig:' + key, sig);
        avatarReact(ctx, cur ? 'track' : 'idle', { message: cur ? 'играет новый трек' : 'очередь пуста' });
      } else avatarLast.set('sig:' + key, sig);
      if (ctx.s.avatarAuto && now - (avatarLast.get(key) || 0) > 20000) {
        const seed = AYA_AUTO_PROMPTS[Math.floor(Math.random() * AYA_AUTO_PROMPTS.length)];
        avatarReact(ctx, 'auto', { message: 'Авто-реплика: ' + seed + '. Придумай новую короткую фразу, не повторяй прошлые.' });
      }
    }
  }, 5000).unref();

  const need = (req, res) => {
    const u = currentUser(req);
    if (!u) { res.status(401).json({ error: 'Нужен вход' }); return null; }
    if (u.banned) { res.status(403).json({ error: 'Аккаунт заблокирован' }); return null; }
    return u;
  };

  // Плеер авторизуется по playerKey (OBS). Сессия — только запасной путь
  // для кабинета без ?key=, но НЕ спасение для неверного ключа: иначе
  // неправильный URL в OBS молча работает и ошибка не видна.
  const playerAuth = (req, res) => {
    const raw = String(req.query.key || '');
    if (raw) {
      const ukey = resolvePlayerKey(raw);
      if (!ukey) { res.status(403).json({ error: 'bad key' }); return null; }
      req.playerKey = ukey;
      return ukey;
    }
    const u = currentUser(req);
    if (!u || u.banned) { res.status(403).json({ error: 'bad key' }); return null; }
    req.playerKey = u.id;
    return u.id;
  };

  // Giveaway: активный розыгрыш канала + история (только владелец канала).
  app.get('/api/giveaway', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const ga = require('./giveaway.cjs');
    res.json({ active: ga.activeOf(u.id), history: ga.historyOf(u.id) });
  });
  app.post('/api/giveaway/start', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const ga = require('./giveaway.cjs');
    const b = req.body || {};
    const g = ga.start(u.id, {
      prize: b.prize, durationSec: b.durationSec,
      minRole: b.minRole, keyword: b.keyword, createdBy: u.username
    });
    res.json({ ok: true, active: g });
  });
  app.post('/api/giveaway/stop', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const ga = require('./giveaway.cjs');
    res.json(ga.stop(u.id, req.body && req.body.draw !== false));
  });

  // OBS-виджет оповещений, целей и TTS: отображает последнее событие канала.
  app.get('/widget/alerts', (req, res) => {
    const user = userByNick(String(req.query.channel || '')) || null;
    if (!user) return res.status(404).type('html').send('channel not found');
    res.type('html').send(`<!doctype html><html lang="ru"><head><meta charset="utf-8">
<title>4555 — alerts</title><style>
body{margin:0;background:transparent;font-family:system-ui,sans-serif;color:#fff;overflow:hidden}
#goals{position:fixed;left:18px;bottom:18px;width:260px;display:grid;gap:8px}
.goal{background:rgba(28,24,44,.85);border:1px solid #9b6cff;border-radius:10px;padding:8px 10px;font-size:13px;display:grid;gap:4px}
.goal .bar{height:6px;background:#333;border-radius:4px;overflow:hidden}
.goal .bar i{display:block;height:100%;background:#9b6cff}
#box{position:fixed;left:50%;top:12%;transform:translateX(-50%);padding:14px 24px;border-radius:14px;
background:rgba(28,24,44,.88);border:2px solid #9b6cff;box-shadow:0 8px 30px rgba(0,0,0,.5);
font-size:22px;font-weight:600;text-align:center;opacity:0;transition:opacity .3s}
#box.show{opacity:1}
</style></head><body><div id="goals"></div><div id="box"></div><script>
const ch=${JSON.stringify(user.username)};
let last=0;
async function tick(){try{const r=await fetch('/api/alerts/latest?channel='+encodeURIComponent(ch));if(!r.ok)return;
const d=await r.json();if(!d||!d.at||d.at<=last)return;last=d.at;
const box=document.getElementById('box');
if(d.banner!==false){box.textContent=d.text||'';box.classList.add('show');setTimeout(()=>box.classList.remove('show'),Math.max(2000,Number(d.durationMs)||5000));}
if(d.sound){try{new Audio(d.sound).play().catch(()=>{})}catch{}}
if(d.tts&&window.speechSynthesis){try{window.speechSynthesis.cancel();const u=new SpeechSynthesisUtterance(d.text);u.lang='ru-RU';if(d.voice){const v=speechSynthesis.getVoices().find(v=>v.name===d.voice);if(v)u.voice=v;}speechSynthesis.speak(u);}catch{}}
}catch{}}
tick();setInterval(tick,1500);
async function tickGoals(){try{const r=await fetch('/api/widget/goals?channel='+encodeURIComponent(ch));if(!r.ok)return;const d=await r.json();const g=document.getElementById('goals');if(!g)return;g.innerHTML=(d.goals||[]).map(x=>'<div class="goal"><span>'+x.name+'</span><b>'+x.current+' / '+x.target+'</b><div class="bar"><i style="width:'+Math.min(100,Math.round(x.current*100/Math.max(1,x.target)))+'%"></i></div></div>').join('');}catch{}}
tickGoals();setInterval(tickGoals,5000);
</script></body></html>`);
  });
  app.get('/api/widget/goals', (req, res) => {
    const user = userByNick(String(req.query.channel || ''));
    if (!user) return res.status(404).json({ error: 'Нет канала' });
    const s = settingsFor(user.id);
    res.json({ goals: Array.isArray(s.goals) ? s.goals : [] });
  });
  // Статистика текущего стрима: заказы, сыграно, топ треков и заказчиков.
  app.get('/api/stream/summary', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const ctx = ctxFor(u.id);
    const since = Date.now() - 6 * 3600e3;
    const items = ctx.q.items.filter(i => (i.createdAt || 0) >= since);
    const tracks = new Map(), requesters = new Map(), spenders = new Map();
    let played = 0;
    for (const i of items) {
      if (i.status === 'done') played++;
      tracks.set(i.youtubeId, (tracks.get(i.youtubeId) || 0) + 1);
      const who = String(i.requester || '?').toLowerCase();
      requesters.set(who, (requesters.get(who) || 0) + 1);
      spenders.set(who, (spenders.get(who) || 0) + Math.max(0, Number(i.orderValue) || 0));
    }
    const top = m => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, n]) => ({ name, n }));
    res.json({ orders: items.length, played, viewers: new Set(items.map(i => String(i.userId || i.requester || '').toLowerCase())).size,
      tracks: top(tracks), requesters: top(requesters), spenders: top(spenders) });
  });

  app.get('/api/alerts/latest', (req, res) => {
    const user = userByNick(String(req.query.channel || ''));
    if (!user) return res.status(404).json({ error: 'Нет канала' });
    const list = Array.isArray(store.get('alerts', [])) ? store.get('alerts', []) : [];
    const cur = list.filter(x => x && x.channelId === user.id).slice(-1)[0];
    res.json(cur || { at: 0 });
  });

  // «Мозг» ИИ-аватара Аи: глаза/уши + реплика + эмоция + команда для Warudo/OBS.
  // Доступен только владельцу канала; бизнес-логику очереди не меняет.
  app.get('/api/avatar/state', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    res.json({ name: avatarBrain.CHARACTER.name, tagline: avatarBrain.CHARACTER.tagline,
      persona: avatarBrain.DEFAULT_PERSONA, enabled: !!ctxFor(u.id).s.avatarEnabled });
  });
  // Отдельный токен только для WebSocket-оверлея Аи в OBS: не открывает API
  // и не совпадает с сессионной cookie, даже если URL оверлея станет известен.
  app.post('/api/avatar/token', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const ttl = 30 * 24 * 3600;
    const token = crypto.randomBytes(24).toString('hex');
    const hash = crypto.createHash('sha256').update('avatar:' + token).digest('hex');
    store.kvSet('sess:' + hash, { scope: 'avatar', userId: u.id, exp: Date.now() + ttl * 1000 }, ttl).catch(() => {});
    res.json({ token, exp: Date.now() + ttl * 1000 });
  });
  app.post('/api/avatar/think', async (req, res) => {
    const u = need(req, res);
    if (!u) return;
    if (!avatarBrain) return res.status(503).json({ error: 'Аватар недоступен' });
    const b = req.body || {};
    const ctx = ctxFor(u.id);
    const st = state(ctx);
    const now = st.now && (st.now.title || st.now.name || st.now.url) || '';
    let scene = b.scene || '', audio = b.audio || '';
    try {
      if (b.image) scene = await avatarBrain.describeScene(b.image) || scene;
      if (b.audioData) audio = await avatarBrain.describeAudio(b.audioData, b.audioFormat) || audio;
    } catch (e) {
      console.warn('[avatar] глаза/уши: ' + e.message);
    }
    const a = await avatarBrain.think({
      ukey: u.id,
      event: b.event, message: b.message, who: b.who,
      scene, audio, persona: b.persona,
      ctxInfo: { now, queue: st.queue, topTracks: st.topTracks }
    });
    if (a.text) {
      const cmd = { type: 'say', text: a.text, emotion: a.emotion, event: b.event || 'chat', at: Date.now() };
      broadcastAvatar(ctx, cmd);
      if (ctx.s.avatarChat !== false && b.toChat !== false) {
        try { require('./twitch-rewards').sendChat(ctx.key, a.text).catch(() => {}); } catch {}
      }
    }
    res.json(Object.assign({}, a, { scene, audio }));
  });

  app.get('/api/queue', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const ctx = ctxFor(u.id);
    // Профиль пересчитываем ДО отдачи настроек: иначе UI показал бы сырые
    // значения, а очередь работала бы по адаптированным.
    const prof = ctxProfile(ctx);
    const s = ctx.s;
    // В панель отдаём рабочие значения лимитов (с учётом авто-профиля):
    // иначе форма показывала бы одно, а очередь работала бы по другому.
    const eff = ctx.eff || s;
    const out = state(ctx);
    out.settings = {
      requireModeration: !!s.requireModeration,
      rewardName: s.rewardName || 'Заказ трека',
      rewardCost: s.rewardCost || 100,
      skipRewardEnabled: s.skipRewardEnabled !== false,
      skipRewardName: s.skipRewardName || 'Скип трека',
      skipRewardCost: s.skipRewardCost ?? 300,
      cooldownSec: eff.cooldownSec,
      maxQueue: s.maxQueue,
      allowDuplicates: !!s.allowDuplicates,
      botManualApprove: !!s.botManualApprove,
      modDisabled: modCats.normalizeDisabled(s.modDisabled),
      bannedWords: s.bannedWords,
      bannedDomains: s.bannedDomains,
      bannedUsers: s.bannedUsers,
      bannedArtists: s.bannedArtists,
      chatEnabled: s.chatEnabled !== false,
      chatPrefix: s.chatPrefix || '!',
      chatMinRole: s.chatMinRole || 'all',
      voteSkipNeed: eff.voteSkipNeed,
      aiChatEnabled: s.aiChatEnabled !== false,
      aiKeywords: Array.isArray(s.aiKeywords) && s.aiKeywords.length ? s.aiKeywords : ['кусь'],
        aiActions: Array.isArray(s.aiActions) && s.aiActions.length ? s.aiActions : ['обнял', 'обняла', 'обнять'],
      aiAdult: !!s.aiAdult,
      avatarEnabled: !!s.avatarEnabled,
      avatarChat: s.avatarChat !== false,
      avatarAuto: !!s.avatarAuto,
      customCommands: Array.isArray(s.customCommands) ? s.customCommands : [],
      chatTimers: Array.isArray(s.chatTimers) ? s.chatTimers : [],
      greetings: Array.isArray(s.greetings) ? s.greetings : [],
      welcomeEnabled: !!s.welcomeEnabled,
      alertsEnabled: s.alertsEnabled !== false,
      alertSound: s.alertSound || '',
      alertText: s.alertText || '',
      ttsEnabled: !!s.ttsEnabled,
      ttsReadChat: !!s.ttsReadChat,
      ttsVoice: s.ttsVoice || '',
      ttsCooldownSec: s.ttsCooldownSec ?? 20,
      goals: Array.isArray(s.goals) ? s.goals : [],
      discordWebhook: s.discordWebhook || '',
      discordNotifyOrders: !!s.discordNotifyOrders,
      announceNowPlaying: s.announceNowPlaying !== false,
      maxPerUser: eff.maxPerUser,
      maxDurationSec: eff.maxDurationSec,
      publicOrders: !!s.publicOrders,
      fallbackUrls: s.fallbackUrls || [],
      earnPerTrack: s.earnPerTrack ?? 5,
      priorityCost: s.priorityCost ?? 50,
      dailyBonus: s.dailyBonus ?? 50,
      orderPrice: s.orderPrice ?? null,
      effectiveOrderPrice: orderPriceFor(u.id),
      playerFrame: s.playerFrame || '',
      playerFrameUrl: frameUrl(s.playerFrame),
      shopItems: s.shopItems || {}
    };
    // Профиль кабинета: что бот подстроил сам и почему. Стримеру не нужно
    // ничего настраивать, но должно быть видно, ЧТО именно адаптировалось.
    out.profile = {
      strictness: prof.strictness,
      sources: prof.sources,
      why: prof.why,
      channel: channelInfo(u.id) ? {
        category: channelInfo(u.id).category || null,
        language: channelInfo(u.id).language || null,
        viewers: channelInfo(u.id).viewers ?? null
      } : null
    };
    if (rewardStatus) out.twitchReward = rewardStatus(u.id);
    out.bot = {
      enabled: botOnFor(u.id),
      globalEnabled: botEnabled === true,
      channelEnabled: s.botMod !== false
    };
    out.pending = ctx.q.items.filter(i => i.status === 'pending').map(pubItem);
    // «Мои на проверке» — только заказы этого пользователя, остальные pending
    // в его очереди принадлежат зрителям его Twitch-канала.
    out.myPending = ctx.q.items
      .filter(i => i.status === 'pending' && (i.userId === u.id || i.requester === u.username))
      .map(pubItem);
    // Очередь уже персональная — считаем все заказы канала, а не только
    // те, у которых совпал userId (у выкупов он вида twitch:<id>).
    const mine = ctx.q.items;
    out.stats = { total: mine.length, played: mine.filter(i => i.status === 'done').length };
    out.analytics = analytics(ctx);
    const pk = ensurePlayerAlias(u.id);
    out.obsPlayerPath = `/player?key=${encodeURIComponent(pk)}&obs=1&transparent=1`;
    res.json(out);
  });

  // настройки награды за баллы Twitch — свои у каждого пользователя
  app.post('/api/rewards/settings', async (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const ctx = ctxFor(u.id);
    const b = req.body || {};
    let rewardChanged = false;
    if (typeof b.rewardName === 'string') {
      const name = b.rewardName.trim().slice(0, 45);
      if (name && name !== ctx.s.rewardName) { ctx.s.rewardName = name; rewardChanged = true; }
    }
    if (b.rewardCost !== undefined) {
      const cost = Math.max(1, Math.min(100000, Math.round(Number(b.rewardCost) || 0)));
      if (cost && cost !== ctx.s.rewardCost) { ctx.s.rewardCost = cost; rewardChanged = true; }
    }
    if (b.skipRewardName !== undefined) {
      const name = String(b.skipRewardName || '').trim().slice(0, 45);
      if (name && name !== ctx.s.skipRewardName) { ctx.s.skipRewardName = name; rewardChanged = true; }
    }
    if (b.skipRewardCost !== undefined) {
      const cost = Math.max(1, Math.min(100000, Math.round(Number(b.skipRewardCost) || 0)));
      if (cost && cost !== ctx.s.skipRewardCost) { ctx.s.skipRewardCost = cost; rewardChanged = true; }
    }
    if (typeof b.skipRewardEnabled === 'boolean' && b.skipRewardEnabled !== (ctx.s.skipRewardEnabled !== false)) {
      ctx.s.skipRewardEnabled = b.skipRewardEnabled;
      rewardChanged = true;
    }
    saveUsettings();
    changed(ctx);
    if (onSettingsChanged && (rewardChanged || b.sync)) {
      try { await onSettingsChanged(u.id, { reward: true }); } catch {}
    }
    res.json({
      ok: true,
      settings: {
        rewardName: ctx.s.rewardName, rewardCost: ctx.s.rewardCost,
        skipRewardEnabled: ctx.s.skipRewardEnabled !== false,
        skipRewardName: ctx.s.skipRewardName || 'Скип трека',
        skipRewardCost: ctx.s.skipRewardCost ?? 300
      },
      twitchReward: rewardStatus ? rewardStatus(u.id) : null
    });
  });

  app.post('/api/rewards/sync', async (req, res) => {
    const u = need(req, res);
    if (!u) return;
    if (onSettingsChanged) {
      try { await onSettingsChanged(u.id, { reward: true }); } catch {}
    }
    res.json({ ok: true, twitchReward: rewardStatus ? rewardStatus(u.id) : null });
  });

  // Диагностика подключений (без токенов). Только владелец: внутри статусы
  // всех каналов, боту они не нужны.
  app.get('/api/twitch/debug', (req, res) => {
    const u = currentUser ? currentUser(req) : null;
    if (!u || !isOwnerRole(u.role)) return res.status(403).json({ error: 'forbidden' });
    const out = {};
    for (const key of allQueueKeys()) out[key] = rewardStatus ? rewardStatus(key) : null;
    res.json({ ok: true, users: out });
  });

  // подключение своего Twitch-канала для приёма выкупов (только логин)
  app.get('/api/twitch/status', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    res.json(rewardStatus ? rewardStatus(u.id) : { enabled: false });
  });

  // отключить свой Twitch-канал от приёма выкупов
  app.post('/api/twitch/disconnect', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const { disconnectChannel } = require('./twitch-rewards');
    disconnectChannel(u.id);
    res.json({ ok: true });
  });

  // настройки очереди + бан-листы — свои у каждого пользователя
  app.post('/api/settings', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const ctx = ctxFor(u.id);
    const b = req.body || {};
    const s = ctx.s;
    // Текущие рабочие значения (с учётом авто-профиля) — чтобы отличить
    // «стример поменял лимит» от «форма просто переотправила то, что видно».
    ctxProfile(ctx);
    const effBefore = ctx.eff || s;
    const explicit = { ...profileExplicit(s) };
    const setProfileLimit = (k, next) => {
      if (next !== Number(effBefore[k])) explicit[k] = true;
      s[k] = next;
    };
    const chatBefore = s.chatEnabled;
    let rewardChanged = false;
    if (typeof b.requireModeration === 'boolean') s.requireModeration = b.requireModeration;
    if (typeof b.rewardName === 'string') {
      const name = b.rewardName.trim().slice(0, 45);
      if (name && name !== s.rewardName) { s.rewardName = name; rewardChanged = true; }
    }
    if (b.rewardCost !== undefined) {
      const cost = Math.max(1, Math.min(100000, Math.round(Number(b.rewardCost) || 0)));
      if (cost && cost !== s.rewardCost) { s.rewardCost = cost; rewardChanged = true; }
    }
    if (b.cooldownSec !== undefined) setProfileLimit('cooldownSec', Math.max(0, Math.min(3600, Math.round(Number(b.cooldownSec) || 0))));
    if (b.maxQueue !== undefined) s.maxQueue = Math.max(1, Math.min(500, Math.round(Number(b.maxQueue) || 50)));
    if (typeof b.allowDuplicates === 'boolean') s.allowDuplicates = b.allowDuplicates;
    if (typeof b.playerFrame === 'string') {
      const wantedFrame = shopCatalog.byId(b.playerFrame);
      if (wantedFrame && wantedFrame.exclusive && !shopCatalog.canUse(wantedFrame.id, u))
        return res.status(403).json({ error: `Рамка «${wantedFrame.name}» доступна только каналу ${wantedFrame.owner}` });
      const f = normalizeFrame(b.playerFrame);
      if (f === null) return res.status(400).json({
        error: 'Некорректная рамка: выбери готовую или дай прямую https-ссылку на png/jpg/webp/svg'
      });
      s.playerFrame = f;
    }
    if (b.shopItems && typeof b.shopItems === 'object' && !Array.isArray(b.shopItems)) {
      const clean = {};
      for (const [id, on] of Object.entries(b.shopItems)) {
        if (on === true && shopCatalog.ids().includes(id) && shopCatalog.canUse(id, u)) clean[id] = true;
      }
      s.shopItems = clean;
    }
    if (typeof b.botManualApprove === 'boolean') s.botManualApprove = b.botManualApprove;
    // Категории, которые стример разрешил: бот их не блокирует и не спрашивает ИИ.
    if (b.modDisabled !== undefined) s.modDisabled = modCats.normalizeDisabled(b.modDisabled);
    if (typeof b.chatEnabled === 'boolean') s.chatEnabled = b.chatEnabled;
    if (typeof b.chatPrefix === 'string') {
      const p = b.chatPrefix.trim().slice(0, 4);
      if (p) s.chatPrefix = p;
    }
    if (['all', 'sub', 'vip', 'mod'].includes(b.chatMinRole)) s.chatMinRole = b.chatMinRole;
    if (typeof b.aiChatEnabled === 'boolean') s.aiChatEnabled = b.aiChatEnabled;
    if (typeof b.aiAdult === 'boolean') s.aiAdult = b.aiAdult;
    if (b.aiKeywords !== undefined) {
      const raw = Array.isArray(b.aiKeywords) ? b.aiKeywords : String(b.aiKeywords).split(/[,\n]/);
      s.aiKeywords = [...new Set(raw
        .map(x => String(x || '').trim().toLowerCase().slice(0, 30))
        .filter(Boolean))].slice(0, 20);
    }
    if (b.aiActions !== undefined) {
      const raw = Array.isArray(b.aiActions) ? b.aiActions : String(b.aiActions).split(/[,\n]/);
      s.aiActions = [...new Set(raw
        .map(x => String(x || '').trim().toLowerCase().slice(0, 30))
        .filter(Boolean))].slice(0, 20);
    }
    if (Array.isArray(b.customCommands)) {
      s.customCommands = b.customCommands.slice(0, 50).map(c => ({
        name: String(c && c.name || '').trim().toLowerCase().replace(/^!/, '').slice(0, 30),
        text: String(c && c.text || '').trim().slice(0, 400),
        cooldownSec: Math.max(0, Math.min(3600, Math.round(Number(c && c.cooldownSec) || 0)))
      })).filter(c => c.name && c.text);
    }
    if (Array.isArray(b.chatTimers)) {
      s.chatTimers = b.chatTimers.slice(0, 20).map(t => ({
        text: String(t && t.text || '').trim().slice(0, 400),
        seconds: Math.max(60, Math.min(86400, Math.round(Number(t && t.seconds) || 600)))
      })).filter(t => t.text);
    }
    if (Array.isArray(b.greetings)) {
      s.greetings = b.greetings.slice(0, 20).map(x => String(x || '').trim().slice(0, 200)).filter(Boolean);
    }
    if (typeof b.welcomeEnabled === 'boolean') s.welcomeEnabled = b.welcomeEnabled;
    if (typeof b.alertsEnabled === 'boolean') s.alertsEnabled = b.alertsEnabled;
    if (typeof b.alertSound === 'string') s.alertSound = b.alertSound.trim().slice(0, 300);
    if (typeof b.alertText === 'string') s.alertText = b.alertText.trim().slice(0, 240);
    if (typeof b.ttsEnabled === 'boolean') s.ttsEnabled = b.ttsEnabled;
    if (typeof b.ttsReadChat === 'boolean') s.ttsReadChat = b.ttsReadChat;
    if (typeof b.ttsVoice === 'string') s.ttsVoice = b.ttsVoice.trim().slice(0, 60);
    if (b.ttsCooldownSec !== undefined) s.ttsCooldownSec = Math.max(0, Math.min(3600, Math.round(Number(b.ttsCooldownSec) || 0)));
    if (Array.isArray(b.goals)) {
      s.goals = b.goals.slice(0, 10).map(g => ({
        name: String(g && g.name || '').trim().slice(0, 60),
        current: Math.max(0, Math.round(Number(g && g.current) || 0)),
        target: Math.max(1, Math.round(Number(g && g.target) || 100))
      })).filter(g => g.name);
    }
    if (typeof b.discordWebhook === 'string') s.discordWebhook = b.discordWebhook.trim().slice(0, 400);
    if (typeof b.discordNotifyOrders === 'boolean') s.discordNotifyOrders = b.discordNotifyOrders;
    if (typeof b.voteSkipNeed === 'number' || typeof b.voteSkipNeed === 'string')
      setProfileLimit('voteSkipNeed', Math.max(0, Math.min(100, Math.round(Number(b.voteSkipNeed) || 0))));
    if (typeof b.announceNowPlaying === 'boolean') s.announceNowPlaying = b.announceNowPlaying;
    for (const k of ['avatarEnabled', 'avatarChat', 'avatarAuto']) {
      if (typeof b[k] === 'boolean') s[k] = b[k];
    }
    if (b.maxPerUser !== undefined) setProfileLimit('maxPerUser', Math.max(0, Math.min(50, Math.round(Number(b.maxPerUser) || 0))));
    if (b.maxDurationSec !== undefined) setProfileLimit('maxDurationSec', Math.max(0, Math.min(7200, Math.round(Number(b.maxDurationSec) || 0))));
    if (typeof b.publicOrders === 'boolean') s.publicOrders = b.publicOrders;
    for (const k of ['earnPerTrack', 'priorityCost', 'dailyBonus']) {
      if (b[k] !== undefined) s[k] = Math.max(0, Math.min(100000, Math.round(Number(b[k]) || 0)));
    }
    // Своя цена заказа в монетах. Пусто/null — наследовать общую цену сайта.
    if (b.orderPrice !== undefined) {
      s.orderPrice = (b.orderPrice === null || b.orderPrice === '')
        ? null
        : clampInt(b.orderPrice, 0, 1000000);
    }
    if (Array.isArray(b.fallbackUrls) || typeof b.fallbackUrls === 'string') {
      const raw = Array.isArray(b.fallbackUrls) ? b.fallbackUrls : String(b.fallbackUrls).split('\n');
      // ytId находит ID где угодно в строке. Храним канонический адрес:
      // иначе в настройки и в UI можно подсунуть внутренний URL с ?v=…,
      // а агент получит его как «источник» фонового трека.
      s.fallbackUrls = raw
        .map(u => ytId(String(u || '').trim()))
        .filter(Boolean)
        .map(id => `https://www.youtube.com/watch?v=${id}`)
        .slice(0, 50);
    }
    for (const key of ['bannedWords', 'bannedDomains', 'bannedUsers', 'bannedArtists']) {
      if (Array.isArray(b[key]) || typeof b[key] === 'string') {
        // UI присылает всё поле целиком, поэтому пустой список — это
        // осознанное «очистить», а не «поле не тронули».
        const raw = Array.isArray(b[key]) ? b[key] : String(b[key]).split('\n');
        s[key] = raw.map(x => String(x || '').trim().slice(0, 120)).filter(Boolean).slice(0, 100);
      }
    }
    s.profileUserSet = explicit;
    saveUsettings();
    // Настройки поменялись — авто-профиль надо пересчитать, иначе до TTL
    // очередь будет работать по старым рабочим значениям.
    ctx.prof = null;
    ctx.eff = null;
    changed(ctx);
    // Переподписывать EventSub нужно только при смене награды или чата.
    if (onSettingsChanged && (rewardChanged || s.chatEnabled !== chatBefore))
      Promise.resolve(onSettingsChanged(u.id, { reward: !!rewardChanged })).catch(() => {});
    const effAfter = effOf(ctx);
    res.json({
      ok: true,
      settings: {
        requireModeration: !!s.requireModeration,
        rewardName: s.rewardName, rewardCost: s.rewardCost,
        skipRewardEnabled: s.skipRewardEnabled !== false,
        skipRewardName: s.skipRewardName || 'Скип трека',
        skipRewardCost: s.skipRewardCost ?? 300,
        cooldownSec: effAfter.cooldownSec, maxQueue: s.maxQueue,
      allowDuplicates: !!s.allowDuplicates,
      botManualApprove: !!s.botManualApprove,
      modDisabled: modCats.normalizeDisabled(s.modDisabled),
      bannedWords: s.bannedWords, bannedDomains: s.bannedDomains,
        bannedUsers: s.bannedUsers, bannedArtists: s.bannedArtists,
        chatEnabled: s.chatEnabled !== false, chatPrefix: s.chatPrefix || '!',
        chatMinRole: s.chatMinRole || 'all', voteSkipNeed: effAfter.voteSkipNeed,
        aiChatEnabled: s.aiChatEnabled !== false,
        aiKeywords: Array.isArray(s.aiKeywords) && s.aiKeywords.length ? s.aiKeywords : ['кусь'],
        aiActions: Array.isArray(s.aiActions) && s.aiActions.length ? s.aiActions : ['обнял', 'обняла', 'обнять'],
        aiAdult: !!s.aiAdult,
        customCommands: Array.isArray(s.customCommands) ? s.customCommands : [],
        chatTimers: Array.isArray(s.chatTimers) ? s.chatTimers : [],
        greetings: Array.isArray(s.greetings) ? s.greetings : [],
        welcomeEnabled: !!s.welcomeEnabled,
        alertsEnabled: s.alertsEnabled !== false,
        alertSound: s.alertSound || '',
        alertText: s.alertText || '',
        ttsEnabled: !!s.ttsEnabled,
        ttsReadChat: !!s.ttsReadChat,
        ttsVoice: s.ttsVoice || '',
        ttsCooldownSec: s.ttsCooldownSec ?? 20,
        goals: Array.isArray(s.goals) ? s.goals : [],
        discordWebhook: s.discordWebhook || '',
        discordNotifyOrders: !!s.discordNotifyOrders,
        announceNowPlaying: s.announceNowPlaying !== false,
        maxPerUser: effAfter.maxPerUser, maxDurationSec: effAfter.maxDurationSec,
        publicOrders: !!s.publicOrders, fallbackUrls: s.fallbackUrls || [],
        earnPerTrack: s.earnPerTrack ?? 5, priorityCost: s.priorityCost ?? 50,
        dailyBonus: s.dailyBonus ?? 50,
        orderPrice: s.orderPrice ?? null,
        effectiveOrderPrice: orderPriceFor(u.id),
        playerFrame: s.playerFrame || '', playerFrameUrl: frameUrl(s.playerFrame),
        shopItems: s.shopItems || {}
      }
    });
  });

  // Рамка с ПК или из галереи телефона: файл уходит в Supabase Storage,
  // в state сохраняется только прямая https-ссылка — как у встроенной рамки.
  const frameUploads = new Map();
  app.post('/api/frame/upload', async (req, res) => {
    const u = need(req, res);
    if (!u) return;
    if (!frameStorage.enabled()) return res.status(503).json({
      error: 'Загрузка не настроена: владельцу нужно задать STATE_URL и STATE_KEY'
    });
    const now = Date.now();
    const recent = (frameUploads.get(u.id) || []).filter(t => now - t < 10 * 60 * 1000);
    if (recent.length >= 12)
      return res.status(429).json({ error: 'Слишком много загрузок рамки — попробуй через 10 минут' });
    const b = req.body || {};
    const data = String(b.data || '');
    const m = data.match(/^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!m) return res.status(400).json({ error: 'Нужна картинка png/jpg/webp/gif/avif/svg' });
    let buffer;
    try { buffer = Buffer.from(m[2].replace(/\s/g, ''), 'base64'); }
    catch { return res.status(400).json({ error: 'Не удалось прочитать файл' }); }
    if (!buffer.length || buffer.length > frameStorage.MAX_BYTES)
      return res.status(400).json({ error: 'Файл должен быть до 2 МБ' });
    try {
      const out = await frameStorage.uploadFrame({ userId: u.id, buffer, mime: m[1] });
      recent.push(now);
      frameUploads.set(u.id, recent);
      if (frameUploads.size > 500) {
        for (const [key, times] of frameUploads)
          if (!times.some(t => now - t < 10 * 60 * 1000)) frameUploads.delete(key);
      }
      res.json({ ok: true, url: out.url, path: out.path });
    } catch (e) {
      res.status(400).json({ error: String(e.message || 'Загрузка не удалась').slice(0, 200) });
    }
  });

  app.post('/api/queue', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const ctx = ctxFor(u.id);
    // Приоритетный заказ за монеты — идёт раньше обычных.
    let priority = false;
    let charged = 0;
    if (req.body.priority) {
      const plan = planOf(u.id);
      const cost = plan && plan.freeprio ? 0 : Math.max(0, Number(ctx.s.priorityCost) || 0);
      if (cost > 0 && !spendCoins(u.id, cost))
        return res.status(402).json({ error: `Нужно ${cost} монет — заработай, заказав треки` });
      charged = cost;
      priority = true;
    }
    const result = addTrack(ctx, {
      url: req.body.url,
      requester: u.username,
      userId: u.id,
      via: 'site',
      trusted: isAdminRole(u.role),
      priority, paid: charged
    });
    if (result.existing && charged > 0) refundCoins(u.id, charged);
    if (!result.ok) {
      if (charged > 0) refundCoins(u.id, charged);
      const code = /Подожди/.test(result.error) ? 429 : /заполнена|уже в очереди/.test(result.error) ? 409 : 400;
      return res.status(code).json({ error: result.error });
    }
    res.json({ item: result.item });
  });

  // --- рандом-награды: пачки ассетов, доступные только владельцу канала ---
  // У каждого пользователя свои пачки; зритель видит только результат выкупа
  // в эфире. Награда задаётся id ИЛИ точным названием из Twitch.
  const packUploads = new Map();
  const packNeed = (req, res) => {
    const u = need(req, res);
    if (!u) return null;
    if (u.role === 'bot') { res.status(403).json({ error: 'Сервисный аккаунт не управляет пачками' }); return null; }
    return u;
  };
  const decodeUpload = (value, allowed) => {
    const m = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i
      .exec(String(value || ''));
    if (!m) return null;
    const mime = m[1].toLowerCase();
    if (!allowed.includes(mime)) return null;
    let buffer;
    try { buffer = Buffer.from(m[2].replace(/\s/g, ''), 'base64'); }
    catch { return null; }
    return buffer.length ? { mime, buffer } : null;
  };
  const MIME_BY_KIND = {
    image: ['image/png', 'image/jpeg', 'image/webp', 'image/avif'],
    gif: ['image/gif'],
    video: ['video/mp4', 'video/webm'],
    audio: ['audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/wav', 'audio/webm']
  };
  app.get('/api/reward-packs', (req, res) => {
    const u = packNeed(req, res);
    if (!u) return;
    res.json({ packs: rewardPacks.list(u.id) });
  });
  app.post('/api/reward-packs', (req, res) => {
    const u = packNeed(req, res);
    if (!u) return;
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 120);
    const rewardId = String(b.rewardId || '').trim().slice(0, 120);
    const rewardTitle = String(b.rewardTitle || '').trim().slice(0, 120);
    if (!name) return res.status(400).json({ error: 'Название пачки нужно' });
    if (!rewardId && !rewardTitle)
      return res.status(400).json({ error: 'Укажи награду Twitch: id или точное название' });
    try {
      const pack = rewardPacks.upsert(u.id, {
        id: b.id ? String(b.id).slice(0, 64) : '',
        name, rewardId, rewardTitle, enabled: b.enabled !== false
      });
      res.json({ ok: true, pack });
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message });
    }
  });
  app.delete('/api/reward-packs/:id', (req, res) => {
    const u = packNeed(req, res);
    if (!u) return;
    res.json({ ok: rewardPacks.remove(u.id, req.params.id) });
  });
  app.post('/api/reward-packs/:id/items', async (req, res) => {
    const u = packNeed(req, res);
    if (!u) return;
    if (!frameStorage.enabled()) return res.status(503).json({
      error: 'Загрузка не настроена: владельцу нужно задать STATE_URL и STATE_KEY'
    });
    const b = req.body || {};
    const kind = String(b.kind || '').toLowerCase();
    if (!MIME_BY_KIND[kind]) return res.status(400).json({ error: 'Нужен тип: image, gif или video' });
    const file = decodeUpload(b.data, MIME_BY_KIND[kind]);
    if (!file) return res.status(400).json({ error: 'Не удалось прочитать файл нужного типа' });
    const now = Date.now();
    const recent = (packUploads.get(u.id) || []).filter(t => now - t < 10 * 60e3);
    if (recent.length >= 30)
      return res.status(429).json({ error: 'Слишком много загрузок — попробуй через 10 минут' });
    let audioUrl = '';
    try {
      if (b.audioData) {
        const sound = decodeUpload(b.audioData, MIME_BY_KIND.audio);
        if (!sound) return res.status(400).json({ error: 'Не удалось прочитать музыку' });
        audioUrl = (await frameStorage.uploadAsset({ userId: u.id, buffer: sound.buffer, mime: sound.mime })).url;
      } else if (b.audioUrl) {
        audioUrl = rewardPacks.safeAssetUrl(b.audioUrl);
        if (!audioUrl) return res.status(400).json({ error: 'Некорректный адрес музыки' });
      }
      const out = await frameStorage.uploadAsset({ userId: u.id, buffer: file.buffer, mime: file.mime });
      const added = rewardPacks.addItem(u.id, req.params.id, {
        kind, url: out.url, audioUrl,
        duration: b.duration, name: b.name
      });
      if (!added) return res.status(404).json({ error: 'Пачка не найдена' });
      recent.push(now);
      packUploads.set(u.id, recent);
      res.json({ ok: true, item: added.item, pack: added.pack });
    } catch (e) {
      res.status(e.status || 400).json({ error: String(e.message || 'Загрузка не удалась').slice(0, 200) });
    }
  });
  app.delete('/api/reward-packs/:id/items/:itemId', (req, res) => {
    const u = packNeed(req, res);
    if (!u) return;
    const pack = rewardPacks.removeItem(u.id, req.params.id, req.params.itemId);
    if (!pack) return res.status(404).json({ error: 'Пачка или файл не найдены' });
    res.json({ ok: true, pack });
  });

  // --- заказ зрителя на чужом канале ---
  // Список каналов, которые включили публичные заказы: зритель выбирает
  // стримера и платит его цену в монетах сайта.
  const isStreamerUser = x => {
    if (!x) return false;
    const st = usettings[x.id] || {};
    return x.role === 'owner'
      ? (x.accountType || 'streamer') === 'streamer'
      : (x.accountType === 'streamer' || !!(st.twitch && st.twitch.broadcasterId));
  };
  const orderableChannels = () => {
    const users = (store.get('users', {}) || {}).users || [];
    const out = [];
    for (const x of users) {
      if (!x || x.role === 'bot') continue;
      const st = usettings[x.id] || {};
      if (!isStreamerUser(x)) continue;
      const s = settingsFor(x.id);
      if (!s.publicOrders) continue;
      const name = (st.twitch && st.twitch.login) || x.twitchLogin || x.username;
      if (!name) continue;
      const q = queues[x.id];
      out.push({
        userId: x.id,
        name,
        display: x.username || name,
        cost: orderPriceFor(x.id),
        rewardName: String(s.rewardName || 'Заказ трека').trim() || 'Заказ трека',
        orders: Array.isArray(q && q.items) ? q.items.length : 0
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  };
  app.get('/api/viewer/order', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    // Свой канал тоже показываем: Лиса проверяет заказ именно со своего
    // аккаунта и должна видеть @demonesa_fox в выпадающем списке, а не только
    // текстом «зрители тебя видят». Поле self оставляем для подсказки в UI.
    const all = orderableChannels();
    const mine = all.find(c => String(c.userId) === String(u.id)) || null;
    res.json({
      balance: balanceOf(u.id).balance,
      channels: all.map(({ userId, ...c }) => c),
      self: mine ? { name: mine.name, cost: mine.cost, rewardName: mine.rewardName, orders: mine.orders } : null
    });
  });
  app.post('/api/viewer/order', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const target = userByNick(req.body.channel);
    if (!target || !isStreamerUser(target))
      return res.status(404).json({ error: 'Канал не найден' });
    // Свой канал заказывать можно: режим зрителя у владельца — это живой
    // предпросмотр того, что увидят зрители, включая его собственный nick.
    const s = settingsFor(target.id);
    if (!s.publicOrders)
      return res.status(400).json({ error: 'Этот стример не принимает заказы с сайта' });
    const cost = orderPriceFor(target.id);
    if (cost > 0 && !spendCoins(u.id, cost))
      return res.status(402).json({
        error: `Нужно ${cost} монет — забери ежедневный бонус или заработай заказами`,
        need: cost, balance: balanceOf(u.id).balance
      });
    const rawUrl = String(req.body.url || '').trim();
    const picked = pickOrderSource(rawUrl, req.body.source);
    if (picked.error) return res.status(400).json({ error: picked.error });
    const source = picked.source;
    if (source === 'file' && !getBlob(rawUrl))
      return res.status(400).json({ error: 'Файл не найден или устарел — загрузи его заново' });
    const result = addTrack(ctxFor(target.id), {
      url: rawUrl, source, requester: u.username, userId: u.id, via: 'site',
      title: String(req.body.title || '').slice(0, 120),
      paid: cost, orderValue: cost
    });
    if (!result.ok || result.existing) {
      if (cost > 0) refundCoins(u.id, cost);
      const code = result.existing ? 409 : /Подожди/.test(result.error) ? 429
        : /заполнена|уже в очереди/.test(result.error) ? 409 : 400;
      return res.status(code).json({ error: result.existing ? 'Этот трек уже в очереди' : result.error });
    }
    res.json({ ok: true, item: result.item, cost, balance: balanceOf(u.id).balance });
  });

  // Файл со устройства: отдельный заказ, потому что тело больше обычного API.
  // Файл хранится во временном хранилище (/media/<id>) и НЕ уходит в эфир,
  // пока локальный агент не проверит его кадры и звук.
  app.post('/api/viewer/order/file', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const target = userByNick(req.body.channel);
    if (!target || !isStreamerUser(target))
      return res.status(404).json({ error: 'Канал не найден' });
    // Свой канал заказывать можно: режим зрителя у владельца — это живой
    // предпросмотр того, что увидят зрители, включая его собственный nick.
    const s = settingsFor(target.id);
    if (!s.publicOrders)
      return res.status(400).json({ error: 'Этот стример не принимает заказы с сайта' });
    const cost = orderPriceFor(target.id);
    if (cost > 0 && !spendCoins(u.id, cost))
      return res.status(402).json({ error: `Нужно ${cost} монет`, need: cost, balance: balanceOf(u.id).balance });
    const m = String(req.body.data || '').match(/^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)?;base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!m) { if (cost > 0) refundCoins(u.id, cost); return res.status(400).json({ error: 'Файл передан в неверном формате' }); }
    let buffer;
    try { buffer = Buffer.from(m[2].replace(/\s/g, ''), 'base64'); }
    catch { if (cost > 0) refundCoins(u.id, cost); return res.status(400).json({ error: 'Не удалось прочитать файл' }); }
    const name = String(req.body.name || 'файл').slice(0, 120);
    const checked = sources.validateFile({ buffer, name, mime: m[1], maxBytes: sources.MAX_INLINE_BYTES });
    if (checked.error) {
      if (cost > 0) refundCoins(u.id, cost);
      return res.status(400).json({ error: checked.error });
    }
    const mediaUrl = registerBlob(buffer, checked.mime, name);
    const result = addTrack(ctxFor(target.id), {
      url: mediaUrl, source: 'file', title: name, requester: u.username, userId: u.id, via: 'site',
      paid: cost, orderValue: cost
    });
    if (!result.ok || result.existing) {
      releaseMedia(mediaUrl);
      if (cost > 0) refundCoins(u.id, cost);
      const code = result.existing ? 409 : /Подожди/.test(result.error) ? 429 : 400;
      return res.status(code).json({ error: result.existing ? 'Этот трек уже в очереди' : result.error });
    }
    res.json({ ok: true, item: result.item, cost, balance: balanceOf(u.id).balance });
  });

  // --- загрузка больших файлов кусками (до 1 ГБ) ---
  // Один PUT = кусок до 16 МБ, поэтому Cloudflare Worker и Render не держат
  // гигабайт в памяти, а сам файл пишется сразу на диск.
  const CHUNK_BYTES = 16 * 1024 * 1024;
  app.post('/api/upload/start', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const b = req.body || {};
    try {
      const out = beginBlob({
        name: String(b.name || 'файл').slice(0, 120),
        contentType: String(b.mime || 'application/octet-stream').slice(0, 80),
        size: b.size
      });
      res.json({ ok: true, ...out, chunkSize: CHUNK_BYTES });
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message });
    }
  });
  app.put('/api/upload/chunk', (req, res) => {
    if (!need(req, res)) { req.resume(); return; }
    const id = String(req.query.id || '');
    const index = Number(req.query.index);
    if (!Number.isInteger(index) || index < 0 || index > 4096) {
      req.resume();
      return res.status(400).json({ error: 'Неверный номер куска' });
    }
    const chunks = [];
    let size = 0, tooBig = false;
    req.on('data', c => {
      size += c.length;
      if (size > CHUNK_BYTES) {
        tooBig = true;
        if (!res.headersSent) res.status(413).json({ error: 'Кусок больше 16 МБ' });
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('error', () => {});
    req.on('end', () => {
      if (tooBig) return res.status(413).json({ error: 'Кусок больше 16 МБ' });
      try {
        const got = appendBlob(id, Buffer.concat(chunks, size));
        res.json({ ok: true, id, index, size: got });
      } catch (e) {
        res.status(e.status || 400).json({ error: e.message });
      }
    });
  });
  app.post('/api/upload/finish', async (req, res) => {
    const u = need(req, res);
    if (!u) return;
    try {
      const out = await finishBlob(String(req.body.id || ''));
      const checked = sources.validateFile({
        head: out.head, name: out.name, mime: out.contentType
      });
      if (checked.error) {
        releaseMedia(out.url);
        return res.status(400).json({ error: checked.error });
      }
      const blob = getBlob(out.url);
      if (blob) blob.contentType = checked.mime;
      res.json({ ok: true, url: out.url, size: out.size, mime: checked.mime, name: out.name });
    } catch (e) {
      res.status(e.status || 400).json({ error: e.message });
    }
  });

  // --- экономика: общая цена и доли ---
  // Любому вошедшему — только проценты и общая цена (для подсказок в UI).
  app.get('/api/economy', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    res.json(economySettings());
  });
  // Владельцу — ещё список стримеров с их ценами и переопределениями.
  app.get('/api/admin/economy', (req, res) => {
    const u = needOwner(req, res);
    if (!u) return;
    const users = (store.get('users', {}) || {}).users || [];
    const streamers = users
      .filter(x => x && x.role !== 'bot' && isStreamerUser(x))
      .map(x => {
        const st = usettings[x.id] || {};
        const own = settingsFor(x.id).orderPrice;
        return {
          id: x.id,
          username: x.username || '',
          login: String((st.twitch && st.twitch.login) || x.twitchLogin || '').toLowerCase(),
          ownPrice: own === null || own === undefined ? null : Number(own),
          override: economyCfg().overrides[x.id] === undefined ? null : economyCfg().overrides[x.id],
          effectivePrice: orderPriceFor(x.id)
        };
      })
      .sort((a, b) => a.username.localeCompare(b.username));
    res.json({ ...economySettings(), overrides: { ...economyCfg().overrides }, streamers });
  });
  app.post('/api/admin/economy', (req, res) => {
    const u = needOwner(req, res);
    if (!u) return;
    const b = req.body || {};
    const e = economyCfg();
    const next = economySettings();
    if (b.defaultPrice !== undefined) next.defaultPrice = clampInt(b.defaultPrice, 0, 1000000);
    for (const k of ['streamerShare', 'siteShare', 'viewerCashback', 'pointsPercent']) {
      if (b[k] !== undefined) next[k] = clampInt(b[k], 0, 100);
    }
    if (next.streamerShare + next.siteShare + next.viewerCashback !== 100)
      return res.status(400).json({ error: 'Сумма долей стримера, сайта и кэшбэка должна быть 100%' });
    Object.assign(e, next);
    if (b.overrides && typeof b.overrides === 'object') {
      for (const [id, price] of Object.entries(b.overrides)) {
        if (!id) continue;
        if (price === null || price === '' || price === undefined) delete e.overrides[id];
        else e.overrides[id] = clampInt(price, 0, 1000000);
      }
    }
    saveEconomy();
    res.json({ ok: true, ...next, overrides: { ...e.overrides } });
  });

  // --- публичный заказ для зрителей без Twitch ---
  // Страница /u/<username> доступна, только если владелец включил publicOrders.
  const pubRate = new Map();
  // Cookie легко сбросить, поэтому лимит считаем и по IP (за Cloudflare
  // реальный адрес приходит в cf-connecting-ip).
  const ipOf = req => String(
    (req.headers['cf-ray'] && req.headers['cf-connecting-ip']) || req.ip || ''
  ).trim().slice(0, 80);
  function pubRateOk(id, max = 8) {
    const now = Date.now();
    pruneMap(pubRate, 60e3, now);
    const arr = (pubRate.get(id) || []).filter(t => now - t < 60e3);
    if (arr.length >= max) { pubRate.set(id, arr); return false; }
    arr.push(now);
    pubRate.set(id, arr);
    return true;
  }
  // Анонимный зритель живёт в cookie, а не в IP: за NAT иначе один кошелёк
  // и один кулдаун на весь офис/общежитие.
  // Один вход для всех публичных ссылок: логин сайта может отличаться от
  // текущего Twitch-логина, поэтому ищем по обоим. Боты наружу не попадают.
  function userByNick(name) {
    const lower = String(name || '').trim().toLowerCase();
    if (!lower) return null;
    const users = (store.get('users', {}) || {}).users || [];
    return users.find(u => {
      if (u.role === 'bot') return false;
      const st = usettings[u.id] || {};
      return [u.lower, u.username, u.twitchLogin, st.twitch && st.twitch.login]
        .some(x => String(x || '').trim().toLowerCase() === lower);
    }) || null;
  }
  function anonId(req, res) {
    const raw = String(req.headers.cookie || '').split(';')
      .map(p => p.trim()).find(p => p.startsWith('anon='));
    const existing = raw ? raw.slice(5) : '';
    if (/^[a-f0-9]{32}$/i.test(existing)) return existing;
    const token = crypto.randomBytes(16).toString('hex');
    const secure = req.secure ? '; Secure' : '';
    res.setHeader('Set-Cookie', `anon=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${secure}`);
    return token;
  }
  app.get('/u/:name', (req, res) => {
    const name = String(req.params.name || '');
    const target = userByNick(name);
    if (!target || !settingsFor(target.id).publicOrders)
      return res.status(404).send('Страница заказов не найдена');
    res.type('html').send(assets.html('order.html'));
  });
  // Публичный рейтинг заказов. Отдаём только имена и счётчики: никаких id,
  // токенов и IP. Стримером считаем логин, у которого есть подключённый канал.
  function streamerLogins() {
    const out = [];
    for (const s of Object.values(usettings)) {
      if (s && s.twitch && s.twitch.login) out.push(s.twitch.login);
    }
    return out;
  }
  function boardFor(items, rewardCost) {
    return leaderboard.build(items, { rewardCost, streamerLogins: streamerLogins() });
  }
  function boardTarget(req, res) {
    const name = String(req.params.name || '').trim();
    const target = userByNick(name);
    // Рейтинг — публичная витрина: он не зависит от того, включены ли
    // публичные заказы. Наружу уходят только логины и счётчики.
    if (!target) {
      res.status(404).json({ error: 'Канал не найден' });
      return null;
    }
    return target;
  }
  app.get('/api/public/leaderboard', (req, res) => {
    const items = [];
    for (const q of Object.values(queues)) if (Array.isArray(q && q.items)) items.push(...q.items);
    res.json({ channel: '', ...boardFor(items, 0) });
  });
  app.get('/api/public/leaderboard/:name', (req, res) => {
    const target = boardTarget(req, res);
    if (!target) return;
    const ctx = ctxFor(target.id);
    res.json({ channel: target.username, ...boardFor(ctx.q.items, ctx.s.rewardCost) });
  });

  // Панельное расширение Twitch знает только opaque channelId, а не логин.
  // Ищем канал по сохранённому broadcasterId, с запасным путём по нику.
  // Данные те же, что в публичном рейтинге: ники и счётчики, ничего личного.
  app.get('/api/ext/rating', (req, res) => {
    // Расширение живёт на ext-twitch.tv — без CORS запрос не пройдёт.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=15');
    const broadcaster = String(req.query.broadcaster || '').trim();
    const login = String(req.query.channel || '').trim();
    let target = null;
    if (broadcaster) {
      const users = (store.get('users', {}) || {}).users || [];
      target = users.find(u => {
        if (!u || u.role === 'bot') return false;
        const st = usettings[u.id] || {};
        return st.twitch && String(st.twitch.broadcasterId || '') === broadcaster;
      }) || null;
    }
    if (!target && login) target = userByNick(login);
    if (!target) {
      return res.status(404).json({ error: 'Канал не найден', channel: login || '' });
    }
    const ctx = ctxFor(target.id);
    const board = boardFor(ctx.q.items, ctx.s.rewardCost);
    // Показываем всех заказчиков, а не только «зрителей»: у большинства
    // каналов заказы приходят от самого стримера, и список был бы пустым.
    const top = board.requesters.slice(0, 5).map(x => ({ name: x.name, orders: x.orders }));
    res.json({
      channel: target.username,
      total: board.total,
      unique: board.viewers.length,
      top,
      updatedAt: Date.now()
    });
  });

  // Публичный профиль — как страница в соцсети: зайти может кто угодно,
  // но видны только логины и счётчики. Стример ищется по каналу, зритель —
  // по Twitch-нику из рейтинга (аккаунт на сайте зрителю не нужен).
  function viewerKeysMatch(item, keys) {
    const req = String(item.requester || '').trim().toLowerCase();
    const login = String(item.twitchLogin || '').trim().toLowerCase();
    const tid = String(item.twitchId || '').trim().toLowerCase();
    return keys.includes(req) || (!!login && keys.includes(login)) || (!!tid && keys.includes(tid));
  }
  function viewerFromItem(item, fallback) {
    return {
      viewer: String(item.requester || fallback || '').trim() || fallback || 'зритель',
      twitchId: String(item.twitchId || ''),
      twitchLogin: String(item.twitchLogin || ''),
      avatar: String(item.avatar || '')
    };
  }
  function profileTarget(name) {
    const lower = String(name || '').trim().toLowerCase();
    if (!lower) return null;
    const user = userByNick(lower);
    if (user) {
      // Зарегистрированный зритель — это тоже зритель: его заказы живут
      // на каналах, где он что-то выкупал, а не в его собственном кабинете.
      const st = usettings[user.id] || {};
      const isStreamer = user.role === 'owner'
        ? user.accountType === 'streamer'
        : (user.accountType === 'streamer' || !!(st.twitch && st.twitch.broadcasterId));
      if (!isStreamer) {
        const keys = [lower, user.lower, user.username, user.twitchId, user.twitchLogin,
          st.twitch && st.twitch.login]
          .map(x => String(x || '').trim().toLowerCase()).filter(Boolean);
        for (const q of Object.values(queues)) {
          if (!Array.isArray(q && q.items)) continue;
          const item = q.items.find(i => viewerKeysMatch(i, keys));
          if (item) return viewerFromItem(item, user.username);
        }
      }
      return { user };
    }
    // Зритель может не регистрироваться: его ник и Twitch-профиль живут
    // в заказах каналов. Ищем по имени, логину и Twitch id без регистра.
    for (const q of Object.values(queues)) {
      if (!Array.isArray(q && q.items)) continue;
      const item = q.items.find(i => viewerKeysMatch(i, [lower]));
      if (item) return viewerFromItem(item);
    }
    return null;
  }
  // Место в рейтинге считается по всем заказам, а не только по топ-10,
  // иначе зритель ниже десятки видит «—» вместо своего места.
  function profileRank(accountType, key) {
    if (accountType === 'streamer') {
      const rows = Object.entries(queues).map(([id, q]) => ({
        id, orders: Array.isArray(q && q.items) ? q.items.length : 0
      })).sort((a, b) => b.orders - a.orders || a.id.localeCompare(b.id));
      const i = rows.findIndex(r => r.id === key);
      return i < 0 ? 0 : i + 1;
    }
    const byName = new Map();
    for (const q of Object.values(queues)) {
      if (!Array.isArray(q && q.items)) continue;
      for (const i of q.items) {
        const name = String(i.requester || 'зритель').trim().toLowerCase() || 'зритель';
        byName.set(name, (byName.get(name) || 0) + 1);
      }
    }
    const rows = [...byName].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const i = rows.findIndex(r => r[0] === String(key || '').toLowerCase());
    return i < 0 ? 0 : i + 1;
  }
  // Имя канала для публичных ссылок: только логин, без внутреннего id.
  function channelLabel(id) {
    const users = (store.get('users', {}) || {}).users || [];
    const u = users.find(x => x.id === id);
    const st = usettings[id] || {};
    return (st.twitch && st.twitch.login) || (u && u.username) || '';
  }
  // Заказы, которые nick оставил на чужих каналах: наружу только
  // название канала и счётчики. Это «кому заказывал» в публичном профиле.
  function ordersTo(nick, ids = []) {
    const keys = [nick, ...ids].map(x => String(x || '').trim().toLowerCase()).filter(Boolean);
    const byChannel = new Map();
    for (const [key, q] of Object.entries(queues)) {
      if (!Array.isArray(q && q.items)) continue;
      const mine = q.items.filter(i => {
        const req = String(i.requester || '').trim().toLowerCase();
        const login = String(i.twitchLogin || '').trim().toLowerCase();
        const tid = String(i.twitchId || '').trim().toLowerCase();
        return keys.includes(req) || (login && keys.includes(login)) || (tid && keys.includes(tid));
      });
      if (!mine.length) continue;
      const cost = Math.max(0, Number(settingsFor(key).rewardCost) || 0);
      const label = channelLabel(key);
      if (!label) continue;
      const row = byChannel.get(label) || { name: label, orders: 0, points: 0 };
      row.orders += mine.length;
      for (const i of mine) row.points += leaderboard.spentOf(i, cost);
      byChannel.set(label, row);
    }
    return [...byChannel.values()].sort((a, b) => b.orders - a.orders || a.name.localeCompare(b.name));
  }
  function profilePayload(name) {
    const found = profileTarget(name);
    if (!found) return null;
    if (found.viewer) {
      // Зритель: собираем его заказы со всех каналов, где он что-то заказывал.
      const keys = [found.viewer, found.twitchId, found.twitchLogin]
        .map(x => String(x || '').trim().toLowerCase()).filter(Boolean);
      const items = [];
      let points = 0;
      for (const [key, q] of Object.entries(queues)) {
        if (!Array.isArray(q && q.items)) continue;
        const mine = q.items.filter(i => viewerKeysMatch(i, keys));
        items.push(...mine);
        // Twitch-выкупы стоят столько баллов, сколько стоит награда на канале.
        const cost = Math.max(0, Number(settingsFor(key).rewardCost) || 0);
        for (const i of mine) points += leaderboard.spentOf(i, cost);
      }
      const board = boardFor(items, 0);
      return {
        username: found.viewer, accountType: 'viewer', channel: '',
        twitchId: found.twitchId || '', twitchLogin: found.twitchLogin || '',
        avatar: found.avatar || '',
        rank: profileRank('viewer', found.viewer), points,
        to: ordersTo(found.viewer, [found.twitchId, found.twitchLogin]),
        total: items.length, ...board
      };
    }
    const user = found.user;
    const ctx = ctxFor(user.id);
    const st = usettings[user.id] || {};
    const tw = st.twitch || {};
    const accountType = user.accountType || (tw.broadcasterId || user.role === 'owner' ? 'streamer' : 'viewer');
    const board = boardFor(ctx.q.items, ctx.s.rewardCost);
    return {
      username: user.username, accountType, channel: tw.login || '',
      twitchId: user.twitchId || '', twitchLogin: user.twitchLogin || tw.login || '',
      avatar: user.avatar || '',
      publicOrders: !!settingsFor(user.id).publicOrders,
      rank: profileRank(accountType, user.id),
      points: board.spenders.reduce((n, x) => n + (Number(x.points) || 0), 0),
      to: ordersTo(user.username, [user.twitchId, user.twitchLogin, tw.login]),
      total: board.total, ...board
    };
  }
  app.get('/p/:name', (req, res) => {
    if (!profileTarget(req.params.name)) return res.status(404).send('Профиль не найден');
    res.type('html').send(assets.html('profile.html'));
  });
  // Магазин инструментов: пока один бесплатный виджет рейтинга.
  // Открывается без логина — это витрина для стримеров и зрителей.
  app.get('/shop', (req, res) => res.type('html').send(assets.html('shop.html')));
  app.get('/search', (req, res) => res.type('html').send(assets.html('search.html')));
  app.get('/widget/rating', (req, res) => res.type('html').send(assets.html('widget.html')));
  app.get('/api/shop/catalog', (req, res) => res.json({ items: shopCatalog.publicList() }));
  // Эффективная роль для витрины: выбор при регистрации, владелец или
  // подключённый как broadcaster Twitch-канал всегда считается стримером.
  function shopRole(u) {
    if (!u) return 'viewer';
    // Владелец может примерять режим зрителя; у остальных выбор при
    // регистрации, а подключённый как broadcaster канал делает стримером.
    if (u.role === 'owner') return u.accountType || 'streamer';
    if (u.accountType === 'streamer') return 'streamer';
    const st = usettings[u.id] || {};
    if (st.twitch && st.twitch.broadcasterId) return 'streamer';
    return 'viewer';
  }
  app.get('/api/shop/me', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const st = usettings[u.id] || {};
    res.json({ user: {
      username: u.username,
      channel: (st.twitch && st.twitch.login) || u.twitchLogin || u.username,
      accountType: shopRole(u)
    } });
  });
  // Подключение инструмента: сохраняем в библиотеку канала. Twitch-панели
  // и описание канала через Helix не меняются — ссылку стример вставляет сам.
  app.post('/api/shop/connect', async (req, res) => {
    const u = need(req, res);
    if (!u) return;
    if (shopRole(u) !== 'streamer') return res.status(403).json({
      error: 'Инструменты пока доступны только стримерам', needStreamer: true
    });
    const id = String(req.body.id || '').trim();
    const item = shopCatalog.byId(id);
    if (!item) return res.status(404).json({ error: 'Инструмент не найден' });
    if (!shopCatalog.canUse(id, u)) return res.status(403).json({
      error: item.exclusive ? 'Эта рамка доступна только каналу enenot_' : 'Инструмент недоступен'
    });
    const ctx = ctxFor(u.id);
    ctx.s.shopItems = { ...(ctx.s.shopItems || {}), [id]: true };
    if (item.kind === 'frame') ctx.s.playerFrame = id;
    saveUsettings();
    changed(ctx);
    res.json({ ok: true, id, playerFrame: ctx.s.playerFrame || '', shopItems: ctx.s.shopItems });
  });
  app.get('/api/public/profile/:name', (req, res) => {
    const data = profilePayload(req.params.name);
    if (!data) return res.status(404).json({ error: 'Профиль не найден' });
    res.json(data);
  });

  // Поиск по нику: каналы и зрители. Наружу только публичные имена и счётчики.
  const httpsAvatar = u => {
    const a = String((u && u.avatar) || '').trim();
    return /^https:\/\//i.test(a) ? a : '';
  };
  app.get('/api/public/channels', (req, res) => {
    const users = (store.get('users', {}) || {}).users || [];
    const byId = new Map(users.map(u => [u.id, u]));
    const list = orderableChannels().map(c => {
      const u = byId.get(c.userId);
      return { name: c.name, accountType: 'streamer', orders: c.orders || 0, cost: c.cost, avatar: httpsAvatar(u) };
    });
    if (list.length < 8) {
      const seen = new Set(list.map(x => String(x.name).toLowerCase()));
      for (const u of users) {
        if (list.length >= 12) break;
        if (!u || u.role === 'bot' || !isStreamerUser(u)) continue;
        const name = (usettings[u.id] && usettings[u.id].twitch && usettings[u.id].twitch.login) || u.twitchLogin || u.username;
        const key = String(name || '').trim().toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const q = queues[u.id];
        list.push({ name: String(name), accountType: 'streamer', orders: Array.isArray(q && q.items) ? q.items.length : 0,
          cost: orderPriceFor(u.id), avatar: httpsAvatar(u) });
      }
    }
    res.json({ channels: list.slice(0, 12) });
  });

  app.get('/api/public/search', (req, res) => {
    const q = String(req.query.q || '').trim().toLowerCase().slice(0, 40);
    if (q.length < 2) return res.json({ channels: [], viewers: [] });
    const users = (store.get('users', {}) || {}).users || [];
    const matches = u => [u.lower, u.username, u.twitchLogin,
      (usettings[u.id] || {}).twitch && (usettings[u.id] || {}).twitch.login]
      .some(x => String(x || '').trim().toLowerCase().includes(q));
    const displayName = u => (usettings[u.id] && usettings[u.id].twitch && usettings[u.id].twitch.login) || u.twitchLogin || u.username;
    const chanSeen = new Set();
    const channels = [];
    for (const u of users) {
      if (!u || u.role === 'bot' || !isStreamerUser(u) || !matches(u)) continue;
      const name = String(displayName(u) || '').trim();
      const key = name.toLowerCase();
      if (!key || chanSeen.has(key)) continue;
      chanSeen.add(key);
      const items = queues[u.id] && queues[u.id].items;
      channels.push({ name, accountType: 'streamer',
        orders: Array.isArray(items) ? items.length : 0,
        cost: orderPriceFor(u.id), avatar: httpsAvatar(u) });
      if (channels.length >= 10) break;
    }
    // Зрители: ищем и среди зарегистрированных зрителей, и среди тех, кто уже
    // оформлял заказы на любом канале (даже без аккаунта на сайте).
    const viewerMap = new Map();
    for (const u of users) {
      if (!u || u.role === 'bot' || isStreamerUser(u) || !matches(u)) continue;
      const name = displayName(u);
      if (!name) continue;
      const items = queues[u.id] && queues[u.id].items;
      const key = String(name).toLowerCase();
      const prev = viewerMap.get(key);
      const orders = Array.isArray(items) ? items.length : 0;
      viewerMap.set(key, { name: prev ? prev.name : name, orders: Math.max(orders, prev ? prev.orders : 0), avatar: httpsAvatar(u) || (prev ? prev.avatar : '') });
    }
    for (const q2 of Object.values(queues)) {
      if (!Array.isArray(q2 && q2.items)) continue;
      for (const i of q2.items) {
        const n = String(i.requester || '').trim();
        const lower = n.toLowerCase();
        const login = String(i.twitchLogin || '').trim().toLowerCase();
        if (!n || (!lower.includes(q) && !(login && login.includes(q)))) continue;
        const row = viewerMap.get(lower) || { name: n, orders: 0, avatar: '' };
        row.orders += 1;
        viewerMap.set(lower, row);
      }
    }
    // Зрители не должны дублировать найденные каналы (seen заполнен только каналами,
    // поэтому фильтруем через него ТОЛЬКО список зрителей).
    const uniqueViewers = rows => rows.filter(x => {
      const key = String(x.name || '').trim().toLowerCase();
      if (!key || chanSeen.has(key)) return false;
      chanSeen.add(key);
      return true;
    });
    const viewers = uniqueViewers([...viewerMap.values()]
      .sort((a, b) => b.orders - a.orders || a.name.localeCompare(b.name))
      .slice(0, 10))
      .map(x => ({ name: x.name, orders: x.orders, avatar: x.avatar }));
    res.json({ channels, viewers });
  });

  // Свои заказы на всех каналах: сайт, Twitch-награда или чат. Идентичность
  // ищем по userId аккаунта, привязанному Twitch id и по имени заказчика —
  // именно так заказ с аккаунта Demonesa на канале Енота находится в кабинете.
  app.get('/api/my/orders', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const names = new Set([String(u.username || '').toLowerCase(), String(u.lower || '').toLowerCase()]);
    const users = (store.get('users', {}) || {}).users || [];
    const linked = users.find(x => x.id === u.id) || u;
    const st = usettings[linked.id] || {};
    const login = String(linked.twitchLogin || u.twitchLogin || (st.twitch && st.twitch.login) || linked.username || '').trim().toLowerCase();
    const myId = String(linked.id || u.id || '').trim().toLowerCase();
    const twitchId = String(linked.twitchId || u.twitchId || '').trim().toLowerCase();
    if (login) names.add(login);
    const twitchKeys = [twitchId, login, String(linked.username || '').toLowerCase()]
      .filter(Boolean).map(x => ':twitch:' + x);
    const rows = [];
    for (const [key, q] of Object.entries(queues)) {
      if (!Array.isArray(q && q.items)) continue;
      const label = channelLabel(key);
      const cost = Math.max(0, Number(settingsFor(key).rewardCost) || 0);
      for (const i of q.items) {
        const uid = String(i.userId || '').trim().toLowerCase();
        const mine = (myId && uid === myId)
          || twitchKeys.some(k => uid.endsWith(k))
          || (!!twitchId && String(i.twitchId || '').trim().toLowerCase() === twitchId)
          || names.has(String(i.requester || '').trim().toLowerCase());
        if (!mine) continue;
        rows.push({
          id: i.id, channel: label || 'канал', title: i.title || i.youtubeId,
          youtubeId: i.youtubeId, status: i.status,
          source: i.source || 'youtube', sourceLabel: sources.label(i.source),
          kind: i.kind || 'video', playUrl: i.audioUrl || null,
          via: i.via || 'site',
          points: leaderboard.spentOf(i, cost),
          createdAt: Number(i.createdAt) || 0, finishedAt: Number(i.finishedAt) || 0
        });
      }
    }
    rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const channels = new Map();
    for (const r of rows) {
      const c = channels.get(r.channel) || { name: r.channel, orders: 0, points: 0 };
      c.orders++; c.points += r.points; channels.set(r.channel, c);
    }
    const isStreamer = linked.role === 'owner'
      ? linked.accountType === 'streamer'
      : (linked.accountType === 'streamer' || !!(st.twitch && st.twitch.broadcasterId));
    const nick = login || String(linked.username || '').toLowerCase();
    res.json({
      orders: rows.slice(0, 100),
      rating: {
        nick,
        accountType: isStreamer ? 'streamer' : 'viewer',
        place: profileRank(isStreamer ? 'streamer' : 'viewer', isStreamer ? linked.id : nick)
      },
      stats: {
        total: rows.length,
        played: rows.filter(r => r.status === 'done').length,
        spent: rows.reduce((n, r) => n + r.points, 0),
        channels: channels.size
      },
      channels: [...channels.values()].sort((a, b) => b.orders - a.orders || a.name.localeCompare(b.name))
    });
  });

  app.post('/api/public/order', (req, res) => {
    const name = String(req.body.user || '').trim();
    const target = userByNick(name);
    if (!target || !settingsFor(target.id).publicOrders)
      return res.status(404).json({ error: 'Заказы для этого канала выключены' });
    const viewerId = anonId(req, res);
    if (!pubRateOk(viewerId) || !pubRateOk('ip:' + ipOf(req), 20))
      return res.status(429).json({ error: 'Слишком часто — подожди минуту' });
    // Если зритель вошёл в аккаунт, привязываем заказ к его userId и имени:
    // так он появится в кабинете «Мои заказы» и в публичном профиле.
    const viewerUser = currentUser(req);
    const linked = viewerUser && !viewerUser.banned;
    const requester = linked
      ? (String(viewerUser.username || '').trim().slice(0, 40) || 'зритель')
      : (String(req.body.name || 'зритель').trim().slice(0, 40) || 'зритель');
    const rawUrl = String(req.body.url || '').trim();
    const picked = pickOrderSource(rawUrl, req.body.source);
    if (picked.error) return res.status(400).json({ error: picked.error });
    const source = picked.source;
    if (source === 'file' && !getBlob(rawUrl))
      return res.status(400).json({ error: 'Файл не найден или устарел — загрузи его заново' });
    const result = addTrack(ctxFor(target.id), {
      url: rawUrl, source, requester, title: String(req.body.title || '').slice(0, 120),
      userId: linked ? viewerUser.id : `ch:${target.id}:web:${viewerId}`, via: 'web'
    });
    if (!result.ok) {
      const code = /Подожди/.test(result.error) ? 429 : /заполнена|уже в очереди/.test(result.error) ? 409 : 400;
      return res.status(code).json({ error: result.error });
    }
    res.json({ ok: true, item: result.item });
  });

  // Публичная страница /u/<ник>: файл с устройства тоже идёт через агента.
  app.post('/api/public/order/file', (req, res) => {
    const name = String(req.body.user || '').trim();
    const target = userByNick(name);
    if (!target || !settingsFor(target.id).publicOrders)
      return res.status(404).json({ error: 'Заказы для этого канала выключены' });
    const viewerId = anonId(req, res);
    if (!pubRateOk(viewerId) || !pubRateOk('ip:' + ipOf(req), 20))
      return res.status(429).json({ error: 'Слишком часто — подожди минуту' });
    const viewerUser = currentUser(req);
    const linked = viewerUser && !viewerUser.banned;
    const requester = linked
      ? (String(viewerUser.username || '').trim().slice(0, 40) || 'зритель')
      : (String(req.body.name || 'зритель').trim().slice(0, 40) || 'зритель');
    const m = String(req.body.data || '').match(/^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)?;base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!m) return res.status(400).json({ error: 'Файл передан в неверном формате' });
    let buffer;
    try { buffer = Buffer.from(m[2].replace(/\s/g, ''), 'base64'); }
    catch { return res.status(400).json({ error: 'Не удалось прочитать файл' }); }
    const fileName = String(req.body.fileName || 'файл').slice(0, 120);
    const checked = sources.validateFile({ buffer, name: fileName, mime: m[1], maxBytes: sources.MAX_INLINE_BYTES });
    if (checked.error) return res.status(400).json({ error: checked.error });
    const mediaUrl = registerBlob(buffer, checked.mime, fileName);
    const result = addTrack(ctxFor(target.id), {
      url: mediaUrl, source: 'file', title: fileName, requester,
      userId: linked ? viewerUser.id : `ch:${target.id}:web:${viewerId}`, via: 'web'
    });
    if (!result.ok) { releaseMedia(mediaUrl); return res.status(400).json({ error: result.error }); }
    res.json({ ok: true, item: result.item });
  });

  // --- внутренняя валюта ---
  app.get('/api/currency', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const b = balanceOf(u.id);
    res.json({
      balance: b.balance,
      totalEarned: b.totalEarned || 0,
      streamerEarned: b.streamerEarned || 0,
      daily: dailyInfo(u, settingsFor(u.id))
    });
  });
  app.get('/api/currency/daily', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    res.json(dailyInfo(u, settingsFor(u.id)));
  });
  app.post('/api/currency/daily', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const s = settingsFor(u.id);
    const info = dailyInfo(u, s);
    if (!info.enabled) return res.status(400).json({ error: 'Бонус выключен' });
    if (info.claimedToday) return res.status(429).json({ error: 'Бонус уже получен — приходи завтра' });
    const b = balanceOf(u.id);
    const today = todayKey();
    // Продолжаем серию только если вчерашний бонус был получен; после
    // седьмого дня начинается новая неделя с первого.
    const chain = (b.lastDailyDay === dayKeyOffset(-1) && Number(b.dailyStreak) < 7)
      ? Number(b.dailyStreak) + 1
      : 1;
    const bonus = info.rewards[chain - 1] || 0;
    b.dailyStreak = chain;
    b.lastDailyDay = today;
    b.lastDaily = Date.now();
    addCoins(u.id, bonus);
    res.json({ ok: true, bonus, ...dailyInfo(u, s) });
  });

  // --- подписки за монеты ---
  app.get('/api/sub', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const s = subOf(u.id);
    res.json({
      plan: s ? s.plan : 'free',
      until: s ? s.until : null,
      daysLeft: s ? Math.max(0, Math.ceil((s.until - Date.now()) / 864e5)) : 0,
      plans: Object.fromEntries(Object.entries(SUB_PLANS).map(([k, p]) => [k, { cost: p.cost, days: p.days }])),
      balance: balanceOf(u.id).balance
    });
  });
  app.post('/api/sub/buy', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const r = buySub(u.id, String(req.body.plan || ''));
    if (!r.ok) return res.status(402).json(r);
    res.json(r);
  });

  // --- «мозг» бота: что он думает о заказах этого канала ---
  // Теневой режим: вердикты только считаются и пишутся, очередь они не меняют.
  app.get('/api/brain/stats', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    try {
      const st = brain.stats(u.id);
      // Что «глаза» реально умеют — честно, без обещаний распознавания речи.
      st.eyes = { ...eyes.stats(), speech: false, vision: false, wikipedia: true };
      res.json(st);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // «Уши» в чате: риск-маркеры по сообщению. Не бан и не удаление — только
  // запись в журнал, чтобы владелец видел, где в чате искрит.
  app.get('/api/brain/chat', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    try {
      res.json({
        enabled: brain.enabled,
        recent: brain.chatLog(u.id, 40)
      });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // --- админ-панель владельца сайта ---
  // Только человек-владелец. Бот — сервисный аккаунт: он не должен банить
  // людей, выдавать монеты, менять роли и читать чужие очереди. Раньше
  // isAdminRole пускал сюда и бота, то есть ключ агента = полные права.
  const needOwner = (req, res) => {
    const u = need(req, res);
    if (!u) return null;
    if (!isOwnerRole(u.role)) { res.status(403).json({ error: 'Только для владельца' }); return null; }
    return u;
  };
  // Узкий доступ агента: только маршруты досмотра. Владелец тоже может —
  // он запускает того же агента локально.
  const needBot = (req, res) => {
    const u = need(req, res);
    if (!u) return null;
    if (!isAdminRole(u.role)) { res.status(403).json({ error: 'forbidden' }); return null; }
    return u;
  };

  // «Показать арт в эфире» — кнопка только для владельца сайта (бот допущен
  // как её исполнитель для скриптов, обычные пользователи и стримеры — нет).
  // Картинка/гиф/видео становится заказом с приоритетом в очереди канала,
  // плеер показывает её N секунд на весь экран и эфир едет дальше.
  app.post('/api/admin/show-art', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    if (!isOwnerRole(u.role) && u.role !== 'bot') {
      return res.status(403).json({ error: 'Только для владельца' });
    }
    const body = req.body || {};
    const want = String(body.channel || '').trim().toLowerCase();
    if (!want) return res.status(400).json({ error: 'Укажи канал, например enenot_' });
    const users = (store.get('users', {}) || {}).users || [];
    const target = users.find(x => x && x.role !== 'bot' && isStreamerUser(x) && [
      x.id, x.username, x.lower, x.twitchLogin,
      (usettings[x.id] || {}).twitch && (usettings[x.id] || {}).twitch.login
    ].some(v => String(v || '').trim().toLowerCase() === want));
    if (!target) return res.status(404).json({ error: 'Канал не найден — укажи ник стримера' });
    let artUrl = String(body.url || '').trim();
    if (!artUrl && body.data) {
      // Файл с компьютера владельца: base64 data-URL прямо в запросе (до ~8 МБ).
      const m = String(body.data).match(/^data:((?:image|video)\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i);
      if (!m) return res.status(400).json({ error: 'Нужна картинка или видео' });
      try {
        const buffer = Buffer.from(m[2].replace(/\s/g, ''), 'base64');
        if (!buffer.length || buffer.length > 8 * 1024 * 1024) throw new Error('size');
        artUrl = registerBlob(buffer, m[1], 'show-art');
      } catch {
        return res.status(400).json({ error: 'Файл должен быть до 8 МБ' });
      }
    }
    if (!(/^https:\/\/[^\s"'<>]+$/i.test(artUrl) || /^\/media\/[A-Za-z0-9._~%-]+$/.test(artUrl)))
      return res.status(400).json({ error: 'Нужна ссылка https:// или загруженный файл' });
    const artKind = ['image', 'gif', 'video'].includes(String(body.artKind)) ? String(body.artKind)
      : (/\.(mp4|webm|mov|mkv)(\?|#|$)/i.test(artUrl) || /^data:video\//i.test(String(body.data || ''))
        ? 'video' : (/\.(gif)(\?|#|$)/i.test(artUrl) ? 'gif' : 'image'));
    const dur = Math.max(3, Math.min(120, Math.round(Number(body.durationSec) || 10)));
    const ctx = ctxFor(target.id);
    const active = activeItem(ctx);
    const item = {
      id: newId(),
      youtubeId: `showcase_${String(u.username || u.id).slice(0, 12).toLowerCase()}`,
      url: '', requester: u.username || 'владелец', userId: u.id, via: 'site',
      source: 'showcase', sourceUrl: '', kind: 'showcase', artKind, artUrl,
      audioUrl: null, videoUrl: null,
      packId: '', packName: '', rewardId: '', rewardTitle: '',
      title: String(body.title || 'Арт в эфир').trim().slice(0, 120) || 'Арт в эфир',
      thumb: artKind === 'video' ? '' : artUrl,
      status: 'queued', createdAt: Date.now(), queuedAt: Date.now(),
      priority: true, duration: dur,
      metaDone: true, mediaDone: true, sight: null, deep: null,
      paid: 0, orderValue: 0, twitchId: '', twitchLogin: ''
    };
    ctx.q.items.push(item);
    // «Сразу»: снимаем текущий трек (очки зрителю вернутся автоматически),
    // наш арт приоритетный — startNext возьмёт именно его.
    if (body.now && active) {
      finish(ctx, active.id, 'skipped', { by: u.username || 'owner', how: 'show-art' });
    } else {
      startNext(ctx);
    }
    changed(ctx);
    console.log(`[queue:${ctx.key}] show-art: ${artKind} ${dur}с от ${u.username} на канал ${target.username || target.id}${body.now ? ' (сразу)' : ''}`);
    res.json({ ok: true, item: pubItem(item), wasPlaying: !!active, channel: target.username || target.id });
  });
  // Uptime-бот пишет статус в отдельный KV-ключ. Админка показывает его,
  // а кнопка просит локальный агент мягко перезапустить deep-бота.
  const uptimeMonitor = String(process.env.UPTIME_MONITOR_URL || 'https://4555-uptime.erikassov00.workers.dev').replace(/\/$/, '');
  app.get('/api/admin/uptime', async (req, res) => {
    if (!needOwner(req, res)) return;
    let local = null;
    try { local = await store.kvGet('sessidx:uptime'); } catch {}
    // Облачный Cron работает и при выключенном домашнем ПК — его статус
    // первичен. Локальный страж добавляет состояние ИИ-агента и действия.
    let cloud = null;
    try {
      const r = await fetch(uptimeMonitor + '/status', {
        signal: AbortSignal.timeout(6000), cache: 'no-store'
      });
      if (r.ok) {
        const j = await r.json();
        if (j && j.last) cloud = j.last;
      }
    } catch {}
    const siteOk = cloud ? !!cloud.ok : (local && local.site ? !!local.site.ok : null);
    res.json({
      ok: siteOk,
      at: (cloud && cloud.at) || (local && local.at) || 0,
      site: {
        ok: siteOk,
        status: (cloud && cloud.status) || (local && local.site && local.site.status) || 0,
        ms: (cloud && cloud.ms) || (local && local.site && local.site.ms) || 0,
        v: (cloud && cloud.v) || (local && local.site && local.site.v) || ''
      },
      bot: (local && local.bot) || null,
      running: local ? !!local.running : null,
      fails: (local && local.fails) || 0,
      action: (local && local.action) || '',
      source: cloud ? 'cloud' : (local ? 'local' : 'none')
    });
  });
  app.post('/api/admin/uptime/restart-bot', async (req, res) => {
    if (!needOwner(req, res)) return;
    try {
      await store.kvSet('sessidx:uptime-restart', { at: Date.now() }, 600);
      res.json({ ok: true });
    } catch (e) {
      res.status(502).json({ error: e.message });
    }
  });

  // Сохранить оповещение для OBS-виджета (только владелец канала/бот/владелец сайта).
  app.post('/api/alerts/push', async (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const channelId = String(req.body && req.body.channelId || u.id);
    if (channelId !== u.id && !isAdminRole(u.role))
      return res.status(403).json({ error: 'Чужой канал' });
    const s = settingsFor(channelId);
    if (s.alertsEnabled === false && !req.body.tts) return res.json({ ok: true, skipped: true });
    const text = String(req.body && req.body.text || '').trim().slice(0, 240);
    if (!text) return res.status(400).json({ error: 'Нет текста' });
    res.json({ ok: await pushAlert(channelId, text, {
      tts: !!req.body.tts, voice: String(req.body.voice || '').slice(0, 60),
      sound: req.body.sound, banner: !req.body.tts || !!req.body.banner
    }) });
  });

  app.get('/api/admin/overview', (req, res) => {
    if (!needOwner(req, res)) return;
    const db = store.get('users', {}) || {};
    const users = (db.users || []).map(x => {
      const ctx = ctxFor(x.id);
      const active = ctx.q.items.filter(i => ['pending', 'queued', 'starting', 'playing'].includes(i.status)).length;
      const online = playersOnline(ctx) > 0;
      const last = Number(ctx.lastPlayerPing) || 0;
      const since = last ? Date.now() - last : null;
      const now = activeItem(ctx);
      return {
        id: x.id, username: x.username, role: x.role, provider: x.provider,
        accountType: x.accountType || (x.role === 'owner' || (ctx.s.twitch && ctx.s.twitch.broadcasterId) ? 'streamer' : 'viewer'),
        banned: !!x.banned, balance: balanceOf(x.id).balance,
        queueActive: active, queueTotal: ctx.q.items.length,
        // Статистика канала для секции «Каналы»: сыграно и сколько разных
        // зрителей хотя бы раз заказывало (выкупы Twitch считаются по userId).
        queueDone: ctx.q.items.filter(i => i.status === 'done').length,
        orderViewers: new Set(ctx.q.items
          .map(i => String(i.userId || i.requester || '').trim().toLowerCase())
          .filter(Boolean)).size,
        // OBS/плеер не хранит отдельный флаг: источник считается включённым,
        // пока страница плеера держит WebSocket или шлёт HTTP-пинг.
        obsOnline: online,
        obsRecent: !online && since !== null && since < 5 * 60e3,
        obsLastSeenMs: since,
        obsNow: now && now.status === 'playing' ? String(now.title || '') : '',
        playerKeySet: !!ctx.s.playerKey,
        // Когда страница плеера последний раз открывалась с правильным ключом.
        obsPageAt: Number(ctx.lastPlayerPageAt) || 0,
        // Вечная ссылка для OBS: не меняется при ротации ключа.
        playerUrl: `/player?key=${encodeURIComponent(playerAliasOf(x.id))}&obs=1&transparent=1`
      };
    });
    res.json({ users, ...playerDiagnostics() });
  });
  // Общий бан-лист владельца: один список на все каналы. Стримеру не нужно
  // заводить запрещённых авторов у себя, а снять запись он не может.
  app.get('/api/admin/blocklist', (req, res) => {
    if (!needOwner(req, res)) return;
    res.json(globalBans());
  });
  app.put('/api/admin/blocklist', (req, res) => {
    if (!needOwner(req, res)) return;
    const body = req.body || {};
    const clean = v => (Array.isArray(v) ? v : String(v || '').split('\n'))
      .map(x => String(x || '').trim().slice(0, 120))
      .filter(Boolean)
      .slice(0, 500);
    const next = {};
    for (const key of BAN_KEYS) next[key] = clean(body[key]);
    store.set(BAN_SECTION, next);
    console.log('[blocklist] обновлён: ' + BAN_KEYS.map(k => k + '=' + next[k].length).join(', '));
    res.json({ ok: true, ...globalBans() });
  });
  app.post('/api/admin/coins', (req, res) => {
    const u = needOwner(req, res);
    if (!u) return;
    const name = String(req.body.username || '').trim().toLowerCase();
    const amount = Number(req.body.amount);
    if (!name || !Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 1e6)
      return res.status(400).json({ error: 'Нужны username и amount (-1000000…1000000)' });
    const db = store.get('users', {}) || {};
    const target = (db.users || []).find(x => x.lower === name);
    if (!target) return res.status(404).json({ error: 'Пользователь не найден' });
    const before = balanceOf(target.id).balance;
    const after = adjustCoins(target.id, amount);
    console.log(`[coins] ${u.username} -> ${target.username}: ${amount} (${before} -> ${after})`);
    res.json({ ok: true, username: target.username, before, after });
  });
  app.post('/api/admin/user', (req, res) => {
    if (!needOwner(req, res)) return;
    const name = String(req.body.username || '').trim().toLowerCase();
    const db = store.get('users', {}) || {};
    const target = (db.users || []).find(x => x.lower === name);
    if (!target) return res.status(404).json({ error: 'Пользователь не найден' });
    if (req.body.banned !== undefined) target.banned = !!req.body.banned;
    // Это значение роли, а не проверка текущего пользователя.
    if (req.body.role === 'owner' || req.body.role === 'user') target.role = req.body.role;
    store.set('users', db);
    res.json({ ok: true, username: target.username, banned: !!target.banned, role: target.role });
  });

  // Полное удаление аккаунта: пользователь, сессии, очередь, настройки,
  // баланс, подписка, Twitch-токены, выкупы и треды техподдержки.
  // Сервисный аккаунт бота и владелец не удаляются — на них держится вход.
  app.post('/api/admin/user/delete', (req, res) => {
    const u = needOwner(req, res);
    if (!u) return;
    if (u.role !== 'owner' && u.role !== 'bot') return res.status(403).json({ error: 'Только владелец' });
    const name = String(req.body.username || '').trim().toLowerCase();
    const db = store.get('users', {}) || {};
    const target = (db.users || []).find(x => x.lower === name);
    if (!target) return res.status(404).json({ error: 'Пользователь не найден' });
    if (target.role === 'owner') return res.status(403).json({ error: 'Владельца удалить нельзя' });
    if (target.role === 'bot' || target.provider === 'service')
      return res.status(403).json({ error: 'Сервисный аккаунт бота удалять нельзя' });
    const id = target.id;
    db.users = (db.users || []).filter(x => x.id !== id);
    if (Array.isArray(db.sessions)) db.sessions = db.sessions.filter(s => s.userId !== id);
    store.set('users', db);
    const purged = purgeTenant(id);
    const secrets = store.get('secrets', {}) || {};
    const hadSecrets = !!secrets[id];
    if (hadSecrets) { delete secrets[id]; store.set('secrets', secrets); }
    const redemptions = store.get('redemptions', {}) || {};
    let removedRedemptions = 0;
    for (const [itemId, r] of Object.entries(redemptions)) {
      if (r && r.userKey === id) { delete redemptions[itemId]; removedRedemptions++; }
    }
    if (removedRedemptions) store.set('redemptions', redemptions);
    const support = store.get('support', {}) || {};
    if (support.threads) {
      const before = Object.keys(support.threads).length;
      for (const [tid, t] of Object.entries(support.threads)) {
        if (t && t.userId === id) delete support.threads[tid];
      }
      if (Object.keys(support.threads).length !== before) store.set('support', support);
    }
    console.log(`[admin] удалён аккаунт ${target.username} (${id})`);
    res.json({ ok: true, username: target.username, purged, hadSecrets, removedRedemptions });
  });

  // --- глобальная модерация: владелец сайта одобряет заказы ЛЮБОЙ очереди ---
  // «Я как проверяющий»: заказы на проверке у всех стримеров видны здесь.
  const allQueueKeys = () => [...new Set([...Object.keys(queues), ...Object.keys(usettings)])];
  const ownerName = id => {
    const db = store.get('users', {}) || {};
    const u = (db.users || []).find(x => x.id === id);
    return u ? u.username : id;
  };
  app.get('/api/admin/pending', (req, res) => {
    if (!needOwner(req, res)) return;
    const items = [];
    for (const key of allQueueKeys()) {
      const ctx = ctxFor(key);
      for (const i of ctx.q.items) {
        if (i.status !== 'pending') continue;
        items.push({ ...pubItem(i), owner: ownerName(key), ownerId: key });
      }
    }
    res.json({ items });
  });
  // ---------- глубокий досмотр (локальный агент: глаза + уши) ----------
  // Агент забирает следующий трек, качает его у себя и возвращает вердикт.
  app.get('/api/deep/next', (req, res) => {
    if (!needBot(req, res)) return;
    const now = Date.now();
    // Агент пришёл за работой — значит, он жив. Пока он молчит дольше
    // DEEP_ALIVE_MS, треки не ждут его (см. deepWait).
    const wasAlive = deepAgentAlive();
    deepLastSeen = now;
    let picked = null;
    for (const key of allQueueKeys()) {
      const ctx = ctxFor(key);
      for (const i of ctx.q.items) {
        // Агент упал на середине — возвращаем трек в очередь досмотра.
        // Живой агент шлёт heartbeat каждые 10 секунд, поэтому тишина
        // дольше 2 минут означает, что проверка брошена.
        if (i.deep && i.deep.state === 'running'
            && now - Math.max(i.deep.startedAt || 0, i.deep.stageAt || 0) > 2 * 60e3)
          i.deep.state = 'queued';
      }
    }
    // Убираем из «в полёте» те ролики, которые больше никто не проверяет:
    // агент мог упасть или трек могли удалить из очереди. Иначе видео
    // заблокировалось бы навсегда и заказ встал бы.
    const stillRunning = new Set();
    for (const key of allQueueKeys()) {
      const c = ctxFor(key);
      for (const it of c.q.items) {
        if (it.deep && it.deep.state === 'running' && it.id) stillRunning.add(it.id);
      }
    }
    for (const jobId of [...deepInFlight.keys()]) {
      if (!stillRunning.has(jobId)) deepInFlight.delete(jobId);
    }
    for (const key of allQueueKeys()) {
      const ctx = ctxFor(key);
      const item = ctx.q.items
        .filter(i => i.deep && i.deep.state === 'queued' && ['pending', 'queued'].includes(i.status))
        .sort((a, b) => (a.deep.at || 0) - (b.deep.at || 0))[0];
      if (!item) continue;
      // Не брать вторую копию того же ролика, пока его уже смотрит воркер.
      if (item.source === 'youtube' && ctx.q.items.some(j => j.id !== item.id && j.youtubeId === item.youtubeId && j.deep && j.deep.state === 'running')) continue;
      // Один заказ = одна проверка. Ключ по id, а не по youtubeId: два
      // зрителя могут заказать одну и ту же TikTok-ссылку/файл.
      if (deepInFlight.has(item.id)) continue;
      item.deep.state = 'running';
      item.deep.startedAt = now;
      const token = require('crypto').randomBytes(12).toString('hex');
      item.deep.token = token;
      deepInFlight.set(item.id, { itemId: item.id, at: now });
      changed(ctx);
      picked = {
        id: item.id, youtubeId: item.youtubeId, title: item.title,
        source: item.source || 'youtube',
        sourceUrl: item.sourceUrl || '',
        mediaUrl: item.source === 'file' ? item.url : '',
        fileName: item.fileName || '',
        requester: item.requester, force: !!item.deep.force, token,
        // Фильтры владельца канала: агент и ИИ не будут поднимать эти темы.
        modDisabled: modCats.normalizeDisabled(ctx.s.modDisabled)
      };
      break;
    }
    // Агент только что появился или только что пропал — очередь могла стоять
    // именно из-за этого. Даём ей шанс поехать, не дожидаясь нового заказа.
    if (!wasAlive && deepAgentAlive()) resumeAll();
    res.json({ ok: true, item: picked, feedback: deepFeedback.slice(-40) });
  });

  // Агент жив: обновляем отметку. Это единственный способ серверу узнать,
  // что глубокий досмотр вообще есть — иначе очередь стояла бы вечно.
  // Агент загружает уже проверенный TikTok-ролик: только он может создать
  // /media/<id> для чужого заказа, зритель не может подсунуть свой файл.
  app.post('/api/media/blob', (req, res) => {
    if (!needBot(req, res)) return;
    const m = String(req.body.data || '').match(/^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)?;base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!m) return res.status(400).json({ error: 'Нет данных файла' });
    let buffer;
    try { buffer = Buffer.from(m[2].replace(/\s/g, ''), 'base64'); }
    catch { return res.status(400).json({ error: 'Не удалось прочитать файл' }); }
    if (!buffer.length || buffer.length > 40 * 1024 * 1024) return res.status(413).json({ error: 'Файл слишком большой' });
    res.json({ ok: true, url: registerBlob(buffer, m[1] || 'video/mp4', String(req.body.name || '').slice(0, 120)) });
  });

  app.post('/api/deep/alive', (req, res) => {
    if (!needBot(req, res)) return;
    const wasAlive = deepAgentAlive();
    deepLastSeen = Date.now();
    if (!wasAlive) resumeAll();
    res.json({ ok: true });
  });

  // Отметка жизни ставится и при любом обращении агента за работой: агент
  // стучится каждые несколько секунд, отдельный ping ему не нужен.

  // Агент перезапустился — все «в работе» на самом деле брошены, вернуть их
  // в очередь сразу, а не ждать 10 минут.
  app.post('/api/deep/reset', (req, res) => {
    if (!needBot(req, res)) return;
    deepLastSeen = Date.now();
    deepInFlight.clear();
    let n = 0;
    for (const key of allQueueKeys()) {
      const ctx = ctxFor(key);
      for (const i of ctx.q.items) {
        if (i.deep && i.deep.state === 'running') {
          i.deep.state = 'queued';
          i.deep.stage = null;
          i.deep.done = 0;
          i.deep.total = 0;
          n++;
        }
      }
      if (n) changed(ctx);
    }
    res.json({ ok: true, requeued: n });
  });

  app.post('/api/deep/heartbeat', (req, res) => {
    if (!needBot(req, res)) return;
    // Пока агент работает, он может долго не опрашивать очередь — значит
    // «живость» надо подтверждать и heartbeat'ом тоже.
    deepLastSeen = Date.now();
    const id = String(req.body.id || '');
    for (const key of allQueueKeys()) {
      const ctx = ctxFor(key);
      const item = ctx.q.items.find(i => i.id === id);
      if (!item) continue;
      if (item.deep && String(req.body.token || '') !== String(item.deep.token || '')) continue;
      if (item.deep && item.deep.state === 'running') item.deep.stageAt = Date.now();
      return res.json({ ok: true });
    }
    res.status(404).json({ error: 'Трек не найден' });
  });

  app.post('/api/deep/progress', (req, res) => {
    if (!needBot(req, res)) return;
    deepLastSeen = Date.now();
    const id = String(req.body.id || '');
    const stage = String(req.body.stage || '').slice(0, 24);
    const done = Math.max(0, Number(req.body.done) || 0);
    const total = Math.max(0, Number(req.body.total) || 0);
    for (const key of allQueueKeys()) {
      const ctx = ctxFor(key);
      const item = ctx.q.items.find(i => i.id === id);
      if (!item) continue;
      if (item.deep && String(req.body.token || '') !== String(item.deep.token || '')) continue;
      if (item.deep && item.deep.state === 'running') {
        item.deep.stage = stage;
        item.deep.done = done;
        item.deep.total = total;
        item.deep.stageAt = Date.now();
        changed(ctx);
      }
      return res.json({ ok: true });
    }
    res.status(404).json({ error: 'Трек не найден' });
  });

  app.post('/api/deep/result', (req, res) => {
    if (!needBot(req, res)) return;
    deepLastSeen = Date.now();
    const id = String(req.body.id || '');
    const verdict = String(req.body.verdict || '').toUpperCase();
    const reasons = Array.isArray(req.body.reasons) ? req.body.reasons.map(String).slice(0, 20) : [];
    const frames = Math.max(0, Number(req.body.frames) || 0);
    const heard = String(req.body.heard || '').slice(0, 400);
    const tookSec = Math.max(0, Math.round(Number(req.body.tookSec) || 0));
    for (const key of allQueueKeys()) {
      const ctx = ctxFor(key);
      const vid = String(req.body.youtubeId || '');
      let item = ctx.q.items.find(i => i.id === id);
      // Запасной путь: если id не совпал (состояние переписалось), ищем тот же
      // ролик, который сейчас как раз проверяется.
      if (!item && vid)
        item = ctx.q.items.find(i => i.youtubeId === vid && i.deep && i.deep.state === 'running');
      if (!item) continue;
      // Фильтры владельца канала: разрешённые темы не блокируют заказ.
      const disabled = modCats.normalizeDisabled(ctx.s.modDisabled);
      const kept = modCats.filterReasons(reasons, disabled);
      const allDropped = reasons.length > 0 && kept.length === 0;
      const finalReasons = kept;
      const finalVerdict = allDropped ? 'CLEAN' : (kept.length ? 'REVIEW' : verdict);
      // Токен проверяем, только если он ещё есть у заказа. Хозяин может
      // одобрить трек вручную прямо во время досмотра — тогда item.deep
      // заменяется и токен пропадает. Раньше результат в этом случае
      // отбрасывался как «Трек не найден» (404), бот не получал вердикт,
      // и каждый заказ приходилось одобрять руками.
      if (item.deep && item.deep.token && String(req.body.token || '') !== String(item.deep.token)) continue;
      deepInFlight.delete(item.id);
      // Агент вернул проверенный поток (TikTok, другая площадка) или уточнил данные файла.
      // Без вердикта эти поля не уходят в плеер: /media/<id> может быть
      // недоступен после рестарта, поэтому ссылка приходит вместе с result.
      // Агент отдаёт либо локальный /media/<id>, либо постоянную публичную
      // ссылку Supabase Storage — вторая переживает рестарт/деплой Render.
      const rawPlayUrl = String(req.body.playUrl || '').trim();
      let playUrl = /^\/media\/[a-f0-9]{16,}$/i.test(rawPlayUrl) ? rawPlayUrl : '';
      if (!playUrl) {
        try {
          const pu = new URL(rawPlayUrl);
          if (pu.protocol === 'https:' && /^\/storage\/v1\/object\/public\/media\/[A-Za-z0-9._~-]+$/.test(pu.pathname))
            playUrl = rawPlayUrl;
        } catch {}
      }
      if (playUrl) {
        if (item.audioUrl && item.audioUrl !== playUrl) releaseMedia(item.audioUrl);
        item.audioUrl = playUrl;
        item.videoUrl = playUrl;
        item.mediaDone = true;
      }
      if (item.source === 'tiktok' || sources.isUrlSource(item.source)) {
        item.title = String(req.body.title || item.title || item.youtubeId).slice(0, 160);
        if (Number(req.body.duration) > 0) item.duration = Math.round(Number(req.body.duration));
        if (sources.isUrlSource(item.source)) {
          const kind = String(req.body.kind || '');
          if (kind === 'audio' || kind === 'video') item.kind = kind;
          const author = String(req.body.author || '').slice(0, 120);
          if (author) item.author = author;
        }
        item.metaDone = true;
      } else if (item.source === 'file' && Number(req.body.duration) > 0) {
        item.duration = Math.round(Number(req.body.duration));
      }
      item.deep = {
        state: finalVerdict === 'CLEAN' ? 'clean' : 'flagged',
        reasons: finalReasons, frames, heard, tookSec, at: Date.now(),
        // Разбор ролика и мнение ИИ нужны для обучения и для панели: по ним
        // видно, что бот вообще понял про трек, а не только «флаг/чисто».
        profile: req.body.profile && typeof req.body.profile === 'object'
          ? {
              kind: String(req.body.profile.kind || '').slice(0, 24),
              isMusic: !!req.body.profile.isMusic,
              confidence: Number(req.body.profile.confidence) || 0,
              channel: String(req.body.profile.channel || '').slice(0, 120),
              artist: String(req.body.profile.artist || '').slice(0, 80)
            }
          : null,
        ai: req.body.understanding && typeof req.body.understanding === 'object'
          ? {
              isMusic: req.body.understanding.isMusic,
              kind: String(req.body.understanding.kind || '').slice(0, 24),
              summary: String(req.body.understanding.summary || '').slice(0, 180),
              language: String(req.body.understanding.language || '').slice(0, 20)
            }
          : null
      };
      // TikTok/площадки/файл создавались без названия и автора. Теперь агент
      // их прислал — запускаем обычный сетевой досмотр. Раньше sight оставался
      // 'checking', и трек висел в очереди, хотя бот уже дал CLEAN.
      if (item.source && item.source !== 'youtube' && !item.sightChecked) inspectItem(ctx, item);
      if (item.deep.state === 'flagged') {
        // Ручное одобрение хозяина сильнее вердикта: трек уже в эфире/очереди,
        // вердикт просто фиксируем, но не снимаем.
        if (item.manualApproved) {
          console.log(`[deep:${ctx.key}] ${item.youtubeId}: ${finalReasons.join(', ') || 'риск'} — уже одобрен вручную, оставляю`);
        } else if (item.status === 'queued' || item.status === 'pending') {
          // Бот активен — он же отклоняет риск, без ручного одобрения.
          if (botOnFor(ctx.key)) {
            cancelQueued(ctx, item, 'отклонено проверкой: ' + (finalReasons.join(', ') || 'риск'));
          } else {
            item.status = 'pending';
            item.queuedAt = null;
            item.needsReview = 'deep';
          }
        } else if (item.status === 'starting' || item.status === 'playing') {
          finish(ctx, item.id, 'removed');
        }
        console.log(`[deep:${ctx.key}] ${item.youtubeId}: ${finalReasons.join(', ') || 'риск'}`);
      } else {
        // TikTok и файл ждали именно вердикта агента: теперь он чистый,
        // можно ставить в очередь даже при выключенной ручной модерации.
        if (item.source && item.source !== 'youtube' && !item.manualApproved
            && ['pending', 'queued'].includes(item.status)) {
          item.status = 'queued';
          item.queuedAt = Date.now();
        }
        // С модерацией — бот решает, можно ли одобрять. Без неё трек уже
        // в queued, но startNext в момент заказа был заблокирован шлюзом
        // глубокого досмотра — поэтому запускаем его здесь.
        tryAutoApprove(ctx, item);
        startNext(ctx);
      }
      changed(ctx);
      return res.json({ ok: true });
    }
    res.status(404).json({ error: 'Трек не найден' });
  });

  app.post('/api/deep/error', (req, res) => {
    if (!needBot(req, res)) return;
    const id = String(req.body.id || '');
    const rawReason = String(req.body.error || 'досмотр не удался');
    const reason = cleanDeepError(rawReason);
    // Возрастной ролик не станет доступен со второй попытки — сразу в ручную
    // проверку с внятной причиной, без двух бесполезных повторов.
    const ageRestricted = req.body.kind === 'age' || /^18\+|confirm your age|age.?restrict/i.test(rawReason);
    for (const key of allQueueKeys()) {
      const ctx = ctxFor(key);
      const item = ctx.q.items.find(i => i.id === id);
      if (!item) continue;
      if (item.deep && item.deep.token && String(req.body.token || '') !== String(item.deep.token)) continue;
      deepInFlight.delete(item.id);
      const retries = Number((item.deep && item.deep.retries) || 0);
      // Техническая ошибка — сначала пробуем ещё раз, не отнимая трек у зрителя.
      if (!ageRestricted && retries < 2) {
        item.deep = { state: 'queued', force: true, retries: retries + 1, at: Date.now(), reasons: [], frames: 0, heard: '' };
        console.log(`[deep:${ctx.key}] ${item.youtubeId}: ошибка, повтор ${retries + 1}`);
        changed(ctx);
        return res.json({ ok: true, retry: true });
      }
      item.deep = ageRestricted
        ? { state: 'flagged', reasons: [reason], frames: 0, heard: '', error: '', at: Date.now(), retries }
        : { state: 'error', reasons: [reason], frames: 0, heard: '', error: reason, at: Date.now(), retries };
      if (item.status === 'queued' && !item.manualApproved) { item.status = 'pending'; item.queuedAt = null; item.needsReview = 'deep'; }
      console.log(`[deep:${ctx.key}] ${item.youtubeId}: ${reason}`);
      changed(ctx);
      return res.json({ ok: true });
    }
    res.status(404).json({ error: 'Трек не найден' });
  });

  // Найти заказ по youtubeId во всех очередях (для повтора досмотра).
  // Убрать дубли: оставить одну (последнюю активную) копию ролика.
  app.post('/api/admin/cleanup-dupes', (req, res) => {
    if (!needOwner(req, res)) return;
    let removed = 0;
    for (const key of allQueueKeys()) {
      const ctx = ctxFor(key);
      const byVid = new Map();
      for (const i of ctx.q.items) {
        if (!byVid.has(i.youtubeId)) byVid.set(i.youtubeId, []);
        byVid.get(i.youtubeId).push(i);
      }
      for (const list of byVid.values()) {
        if (list.length < 2) continue;
        list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        for (const old of list.slice(1)) {
          // Через cancelQueued: дубль заказа за баллы тоже должен вернуть
          // баллы и монеты, а не просто исчезнуть из очереди.
          if (['pending', 'queued'].includes(old.status)) cancelQueued(ctx, old, 'дубликат заказа');
          old.needsReview = null;
          removed++;
        }
      }
      if (removed) changed(ctx);
    }
    res.json({ ok: true, removed });
  });

  // Все копии заказа с таким же видео — чтобы убрать дубли вручную.
  app.get('/api/admin/list', (req, res) => {
    if (!needOwner(req, res)) return;
    const vid = String(req.query.youtubeId || '');
    const out = [];
    for (const key of allQueueKeys()) {
      const ctx = ctxFor(key);
      for (const i of ctx.q.items.filter(i => i.youtubeId === vid))
        out.push({ id: i.id, key: ctx.key, status: i.status, createdAt: i.createdAt, deep: i.deep && i.deep.state });
    }
    res.json({ ok: true, items: out });
  });

  // Диагностика владельца: может ли сервер достать прямое медиа YouTube.
  // Показывает только факты (есть ссылки/длительность/причина), без самих URL.
  app.get('/api/admin/youtube-probe', async (req, res) => {
    if (!needOwner(req, res)) return;
    const url = String(req.query.url || '').trim();
    if (!url) return res.status(400).json({ error: 'Нужна ссылка' });
    try {
      const m = await require('./resolve').resolveYoutube(url);
      res.json({ ok: true, title: m.title, duration: m.duration, audio: !!m.audioUrl, video: !!m.videoUrl });
    } catch (e) {
      res.status(502).json({ ok: false, error: String(e && e.message || e).slice(0, 240) });
    }
  });

  app.get('/api/admin/find', (req, res) => {
    if (!needOwner(req, res)) return;
    const vid = String(req.query.youtubeId || '');
    for (const key of allQueueKeys()) {
      const ctx = ctxFor(key);
      const item = ctx.q.items.find(i => i.youtubeId === vid);
      if (item) return res.json({
        ok: true, id: item.id, key: ctx.key, status: item.status,
        deep: item.deep && item.deep.state, sight: item.sight && item.sight.state,
        metaDone: item.metaDone, mediaDone: item.mediaDone,
        needsReview: item.needsReview || null
      });
    }
    res.status(404).json({ error: 'не найден' });
  });

  // Повторить досмотр конкретного заказа (после починки агента).
  app.post('/api/deep/retry', (req, res) => {
    if (!needBot(req, res)) return;
    const id = String(req.body.id || '');
    for (const key of allQueueKeys()) {
      const ctx = ctxFor(key);
      const item = ctx.q.items.find(i => i.id === id);
      if (!item) continue;
      if (!['pending', 'queued', 'removed', 'cancelled', 'rejected'].includes(item.status)) {
        return res.status(409).json({ error: 'Заказ уже завершён или играет — повторный досмотр недоступен' });
      }
      item.deep = { state: 'queued', at: Date.now(), reasons: [], frames: 0, heard: '' };
      item.needsReview = null;
      item.manualApproved = false;
      // Отклонённый заказ тоже можно перепроверить: иначе он навсегда
      // оставался с deep=queued, но агент его больше не видел.
      if (['pending', 'removed', 'cancelled', 'rejected'].includes(item.status)) {
        item.status = 'queued';
        item.queuedAt = Date.now();
      }
      changed(ctx);
      console.log(`[deep:${ctx.key}] повтор досмотра ${item.youtubeId}`);
      return res.json({ ok: true });
    }
    res.status(404).json({ error: 'Трек не найден' });
  });

  // Принудительно снять все шлюзы с заказа (ручное управление хозяина).
  // Перепроверить уже заказанный трек по новым правилам (кэш не используется).
  app.post('/api/deep/recheck', (req, res) => {
    if (!needBot(req, res)) return;
    const vid = String(req.body.youtubeId || '');
    for (const key of allQueueKeys()) {
      const ctx = ctxFor(key);
      const item = ctx.q.items.find(i => i.youtubeId === vid);
      if (!item) continue;
      item.deep = { state: 'queued', force: true, at: Date.now(), reasons: [], frames: 0, heard: '' };
      item.needsReview = null;
      item.manualApproved = false;
      if (item.status !== 'playing' && item.status !== 'starting') {
        item.status = 'pending';
        item.queuedAt = null;
      }
      changed(ctx);
      return res.json({ ok: true, id: item.id, status: item.status });
    }
    res.status(404).json({ error: 'Трек не найден' });
  });

  app.post('/api/admin/forceplay', (req, res) => {
    if (!needOwner(req, res)) return;
    const id = String(req.body.id || '');
    for (const key of allQueueKeys()) {
      const ctx = ctxFor(key);
      const item = ctx.q.items.find(i => i.id === id);
      if (!item) continue;
      noteDeepFeedback(key, item, 'approve');
      item.metaDone = true;
      item.mediaDone = true;
      item.manualApproved = true;
      item.sight = { state: 'clean', reasons: [], sources: [] };
      item.deep = { state: 'clean', reasons: ['снято хозяином вручную'], frames: 0, heard: '' };
      item.needsReview = null;
      item.status = 'queued';
      item.queuedAt = Date.now();
      startNext(ctx);
      changed(ctx);
      return res.json({ ok: true, status: item.status });
    }
    res.status(404).json({ error: 'Трек не найден' });
  });

  app.post('/api/admin/moderate', (req, res) => {
    if (!needOwner(req, res)) return;
    const id = String(req.body.id || '');
    const action = String(req.body.action || '');
    for (const key of allQueueKeys()) {
      const ctx = ctxFor(key);
      const item = ctx.q.items.find(i => i.id === id && i.status === 'pending');
      if (!item) continue;
      // Человек снял пометку «мозга»: повторно трек на проверку не попадёт,
      // иначе автодобрение снова отправило бы его в pending (петля).
      if (item.brain && item.brain.action !== 'allow' && !item.brainOverridden) {
        item.brainOverridden = true;
        item.needsReview = null;
      }
      if (action === 'approve') {
        noteDeepFeedback(key, item, 'approve');
        // Ручное одобрение хозяина сильнее автоматических шлюзов: иначе
        // трек с ошибкой/флагом досмотра нельзя запустить даже одобрив.
        item.manualApproved = true;
        item.needsReview = null;
        if (item.deep && item.deep.state !== 'clean')
          item.deep = { state: 'clean', reasons: ['одобрено хозяином вручную'], frames: 0, heard: '', at: Date.now() };
        if (item.sight && item.sight.state === 'flagged') item.sight.state = 'clean';
        item.status = 'queued';
        item.queuedAt = Date.now();
        startNext(ctx);
      } else if (action === 'reject') {
        noteDeepFeedback(key, item, 'reject');
        cancelQueued(ctx, item, 'отклонено модератором');
      } else {
        return res.status(400).json({ error: 'bad action' });
      }
      changed(ctx);
      return res.json({ ok: true });
    }
    res.status(404).json({ error: 'Заказ не найден или уже обработан' });
  });

  app.post('/api/queue/:id/approve', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const ctx = ctxFor(u.id);
    const item = ctx.q.items.find(i => i.id === req.params.id && i.status === 'pending');
    if (!item) return res.status(404).json({ error: 'Не найдено' });
    approvePending(ctx, item);
    res.json({ ok: true });
  });

  app.post('/api/queue/:id/reject', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const ctx = ctxFor(u.id);
    const item = ctx.q.items.find(i => i.id === req.params.id && i.status === 'pending');
    if (!item) return res.status(404).json({ error: 'Не найдено' });
    rejectPending(ctx, item);
    res.json({ ok: true });
  });

  // зритель отменяет СВОЙ заказ внутри очереди: pending → rejected,
  // queued → removed (для выкупа за баллы onTrackFailed вернёт баллы).
  app.post('/api/queue/:id/cancel', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const ctx = ctxFor(u.id);
    const item = ctx.q.items.find(i => i.id === req.params.id);
    if (!item || !['pending', 'queued'].includes(item.status))
      return res.status(404).json({ error: 'Заказ не найден или уже играет' });
    const mine = item.userId === u.id || item.requester === u.username || item.via === 'site';
    if (!mine) return res.status(403).json({ error: 'Это не твой заказ' });
    cancelQueued(ctx, item, 'отменён зрителем');
    res.json({ ok: true });
  });

  // audio/video для одного трека (для плеера и OBS-источника)
  app.post('/api/queue/:id/kind', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const ctx = ctxFor(u.id);
    const item = ctx.q.items.find(i => i.id === req.params.id &&
      ['pending', 'queued', 'starting', 'playing'].includes(i.status));
    if (!item) return res.status(404).json({ error: 'Не найдено' });
    const kind = String(req.body.kind || '') === 'audio' ? 'audio'
      : String(req.body.kind || '') === 'video' ? 'video' : null;
    if (!kind) return res.status(400).json({ error: 'Нужен kind: audio или video' });
    item.kind = kind;
    changed(ctx);
    res.json({ ok: true, kind });
  });

  app.post('/api/queue/:id/remove', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const ctx = ctxFor(u.id);
    const item = ctx.q.items.find(i => i.id === req.params.id && ['pending', 'queued', 'starting', 'playing'].includes(i.status));
    if (!item) return res.status(404).json({ error: 'Не найдено' });
    if (item.status === 'starting' || item.status === 'playing') {
      finish(ctx, item.id, 'removed', { by: u.username || u.id, how: 'ui-remove' });
    } else {
      cancelQueued(ctx, item, 'удалён владельцем');
    }
    res.json({ ok: true });
  });

  // пропуск текущего трека кнопкой в кабинете.
  // Обычным пользователям — короткий кулдаун, чтобы не скипали треки подряд.
  const SKIP_COOLDOWN_MS = 20 * 1000;
  app.post('/api/queue/skip', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const ctx = ctxFor(u.id);
    if (!isAdminRole(u.role)) {
      const wait = SKIP_COOLDOWN_MS - (Date.now() - (ctx.lastSkipAt.get(u.id) || 0));
      if (wait > 0) return res.status(429).json({ error: `Пропуск доступен через ${Math.ceil(wait / 1000)} с` });
    }
    ctx.lastSkipAt.set(u.id, Date.now());
    const cur = activeItem(ctx);
    res.json({ ok: cur ? finish(ctx, cur.id, 'skipped', { by: u.username || u.id, how: 'ui' }) : false });
  });

  // состояние для плеера (публично по playerKey: страница плеера в OBS без логина).
  // Раньше неверный ключ давал 200 с пустым состоянием — плеер молча «висел».
  // Запрос БЕЗ параметра key остаётся дешёвым health-пробой Render (200).
  app.get('/api/player/state', (req, res) => {
    const hasKey = Object.prototype.hasOwnProperty.call(req.query, 'key');
    const raw = String(req.query.key || '');
    const ukey = hasKey ? resolvePlayerKey(raw) : null;
    if (hasKey && !ukey) {
      // OBS пришёл с ключом, которого у нас нет: старая или чужая ссылка.
      // Запоминаем время — по нему видно, что источник в OBS настроен неверно.
      badPlayerKeyAt = Date.now();
      badPlayerKeyCount++;
      return res.status(403).json({ error: 'bad key' });
    }
    if (!ukey) return res.json({ serverNow: Date.now(), current: null, next: [], players: 0, settings: {} });
    const ctx = ctxFor(ukey);
    if (ctx.s.playerDisabled) return res.status(403).json({ error: 'плеер канала отключён создателем', disabled: true });
    // Страница плеера реально открылась и спросила состояние.
    ctx.lastPlayerPageAt = Date.now();
    const s = state(ctx);
    // В OBS показываем только уже проверенные треки: пока идёт досмотр,
    // ни названия, ни карточки в эфире быть не должно.
    const ready = t => (!t.sight || t.sight.state === 'clean') && !deepWait(t);
    // В плеер отдаём только рамку канала — остальные настройки ему не нужны.
    res.json({ serverNow: s.serverNow, boot: s.boot, current: s.now, next: s.queue.filter(ready), verdict: s.verdict, players: s.players,
      settings: { frameUrl: frameUrl(ctx.s.playerFrame) }, asset: s.asset, reload: s.reload });
  });

  // плеер сообщает реальную длительность ролика — для прогресса и защиты от обрыва
  app.post('/api/player/meta', (req, res) => {
    const ukey = playerAuth(req, res);
    if (!ukey) return;
    const ctx = ctxFor(ukey);
    const item = ctx.q.items.find(i => i.id === String(req.query.id || ''));
    const dur = Number(req.query.duration);
    if (item && Number.isFinite(dur) && dur > 0) {
      item.duration = Math.round(dur);
      const active = activeItem(ctx);
      if (active && active.id === item.id && active.status === 'playing') armWatchdog(ctx, active);
      const maxDur = Math.max(0, Number(effOf(ctx).maxDurationSec) || 0);
      // Лимит длительности проверяем ДО старта (метаданные из yt-dlp или
      // очередь). Если длительность стала известна уже во время эфира, не
      // режем трек на середине: «показал и резко выключил» — это и был баг.
      // Даём доиграть, а слишком длинные в следующий раз отклонит очередь.
      if (maxDur && dur > maxDur && (item.status === 'playing' || item.status === 'starting')) {
        item.overLimit = true;
        console.log(`[moderation:${ctx.key}] ${item.youtubeId}: ${Math.round(dur)} с > лимита ${maxDur} — доиграет, режем только на старте`);
      }
      changed(ctx);
    }
    res.json({ ok: true });
  });

  app.post('/api/player/started', (req, res) => {
    const ukey = playerAuth(req, res);
    if (!ukey) return;
    const ctx = ctxFor(ukey);
    ctx.lastPlayerPing = Date.now();
    res.json({ ok: markStarted(ctx, String(req.query.id || '')) });
  });

  // «Обновить плеер» из панели. Работает и для OBS-источника, и для обычной
  // вкладки браузера: страница сама перезагрузится, как только увидит новое
  // число в состоянии. Стримеру не нужно искать вкладку или трогать источник.
  app.post('/api/player/reload', (req, res) => {
    const u = need(req, res);
    if (!u) return;
    const ctx = ctxFor(String(u.id));
    ctx.playerReload = (ctx.playerReload || 0) + 1;
    ctx.playerReloadAt = Date.now();
    broadcast(ctx);
    res.json({ ok: true, reload: ctx.playerReload, players: playersOnline(ctx) });
  });

  // Принудительный reload плеера ЛЮБОГО канала — кнопка владельца сайта в
  // админке. Нужен, чтобы доставить стримеру новую ссылку/настройку без
  // его участия: страница плеера сама перезагрузится и подхватит редирект
  // на вечный алиас.
  app.post('/api/admin/player/reload', (req, res) => {
    const owner = needOwner(req, res);
    if (!owner) return;
    const name = String((req.body && req.body.username) || '').trim().toLowerCase();
    const usersDb = store.get('users', {}) || {};
    const target = (usersDb.users || []).find(x => x.lower === name);
    if (!target) return res.status(404).json({ error: 'Пользователь не найден' });
    const ctx = ctxFor(String(target.id));
    ctx.playerReload = (ctx.playerReload || 0) + 1;
    ctx.playerReloadAt = Date.now();
    broadcast(ctx);
    console.log(`[admin] reload плеера для ${target.username} (${target.id})`);
    res.json({ ok: true, username: target.username, reload: ctx.playerReload, players: playersOnline(ctx) });
  });

  // плеер жив: обновляем отметку и отдаём актуальное состояние
  app.post('/api/player/ping', (req, res) => {
    const ukey = playerAuth(req, res);
    if (!ukey) return;
    const ctx = ctxFor(ukey);
    ctx.lastPlayerPing = Date.now();
    res.json({ ok: true, state: state(ctx) });
  });

  app.post('/api/player/next', (req, res) => {
    const ukey = playerAuth(req, res);
    if (!ukey) return;
    res.json({ ok: finish(ctxFor(ukey), String(req.query.id || ''), 'done') });
  });

  app.post('/api/player/failed', (req, res) => {
    const ukey = playerAuth(req, res);
    if (!ukey) return;
    res.json({ ok: finish(ctxFor(ukey), String(req.query.id || ''), 'failed') });
  });
}

// ---- оповещения, Discord и модерация из чата ----
const WEBHOOK_RE = /^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\//;
function notifyDiscord(key, content) {
  const s = settingsFor(key);
  const hook = String(s.discordWebhook || '').trim();
  if (!WEBHOOK_RE.test(hook)) return Promise.resolve(false);
  const text = String(content || '').trim().slice(0, 1900);
  if (!text) return Promise.resolve(false);
  return fetch(hook, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: text }), signal: AbortSignal.timeout(8000)
  }).then(r => !!r && r.ok).catch(() => false);
}
// Push in OBS-widget queue. opts: { sound, tts, voice, banner, useTemplate, skipDiscord }.
function pushAlert(key, text, opts = {}) {
  const s = settingsFor(key);
  const tts = !!opts.tts;
  if (s.alertsEnabled === false && !tts) return Promise.resolve(false);
  let msg = String(text || '').trim().slice(0, 240);
  if (!msg) return Promise.resolve(false);
  if (opts.useTemplate && s.alertText) {
    msg = String(s.alertText).includes('{text}')
      ? String(s.alertText).replace(/\{text\}/g, msg).slice(0, 240)
      : `${String(s.alertText).slice(0, 180)} · ${msg}`;
  }
  const list = Array.isArray(store.get('alerts', [])) ? store.get('alerts', []).slice() : [];
  list.push({
    at: Date.now(), channelId: key, text: msg,
    sound: opts.sound !== undefined ? String(opts.sound || '') : (s.alertSound || ''),
    tts, voice: String(opts.voice || s.ttsVoice || '').slice(0, 60),
    durationMs: Math.max(2000, Number(opts.durationMs) || 5000),
    banner: opts.banner !== false
  });
  store.set('alerts', list.slice(-300));
  return Promise.resolve(true);
}
// Approve/reject a pending track (used by HTTP routes and chat moderation).
function approvePending(ctx, item) {
  noteDeepFeedback(ctx.key, item, 'approve');
  item.manualApproved = true;
  if (item.deep && item.deep.state !== 'clean')
    item.deep = { state: 'clean', reasons: ['одобрено вручную'], frames: 0, heard: '', at: Date.now() };
  if (item.sight && item.sight.state === 'flagged') item.sight.state = 'clean';
  item.needsReview = null;
  item.status = 'queued';
  item.queuedAt = Date.now();
  startNext(ctx);
  changed(ctx);
}
function rejectPending(ctx, item) {
  noteDeepFeedback(ctx.key, item, 'reject');
  cancelQueued(ctx, item, 'отклонено');
}

module.exports = {
  mountQueue, ytId, addTrack, addRandomItem, ctxFor, settingsFor, detectSource: sources.detect,
  effSettings: key => { const c = ctxFor(key); return effOf(c); },
  ensurePlayerKey, resolvePlayerKey, ownerUserId,
  globalBans, BAN_KEYS, BAN_SECTION,
  activeItem, finish, changed, cancelQueued, orderQueued, orderTime, expirePending,
  approvePending, rejectPending,
  setBotEnabled: v => { botEnabled = !!v; }, botOnFor,
  balanceOf, addCoins, refundCoins, spendCoins, viewerKey, noteTwitchSpend,
  economyCfg, economySettings, orderPriceFor, pointsToCoins, settleOrder, siteOwnerKey,
  dailyInfo,
  planOf, SUB_PLANS, buySub, subOf,
  hearChat, pushAlert, notifyDiscord,
  setChannelInfo, ctxProfile, pinProfileSettings,
  ensurePlayerAlias, playerAliasOf, playerDiagnostics, purgeTenant,
  allUsettings: () => usettings, saveUsettings,
  setPlayerDisabled: (key, disabled) => {
    const ctx = ctxFor(String(key));
    ctx.s.playerDisabled = !!disabled;
    saveUsettings();
    changed(ctx);
    return !!ctx.s.playerDisabled;
  }
};
