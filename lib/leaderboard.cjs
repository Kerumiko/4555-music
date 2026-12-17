'use strict';
// Публичный рейтинг заказов: только nick/название и счётчики. Никаких id,
// токенов, IP и прочих данных в ответ не попадает.

// Статусы, при которых заказ снят и баллы/монеты вернулись зрителю
// (Twitch CANCELED / refundCoins). Такие заказы не считаются потраченными.
const REFUNDED_STATUSES = new Set([
  'rejected', 'removed', 'skipped', 'failed', 'interrupted', 'cancelled', 'canceled'
]);

// Сколько баллов/монет реально потрачено на заказ. Раньше брали текущую цену
// награды канала и считали вообще все заказы — из-за этого «потрачено баллов»
// росло даже за отклонённые заказы и менялось после правки цены награды.
function spentOf(i, rewardCost) {
  if (!i) return 0;
  const coins = i.refunded ? 0 : Math.max(0, Number(i.paid) || 0);
  if (i.via !== 'twitch') return coins;
  if (REFUNDED_STATUSES.has(String(i.status || ''))) return 0;
  // Цена награды в момент выкупа; у старых записей её нет — берём текущую.
  const cost = i.twitchCost !== undefined && i.twitchCost !== null
    ? Math.max(0, Number(i.twitchCost) || 0)
    : Math.max(0, Number(rewardCost) || 0);
  return coins + cost;
}

function build(items, opts = {}) {
  const rewardCost = Math.max(0, Number(opts.rewardCost) || 0);
  const streamerLogins = new Set((Array.isArray(opts.streamerLogins) ? opts.streamerLogins : [])
    .map(x => String(x || '').trim().toLowerCase()).filter(Boolean));
  const byReq = new Map();
  const byTrack = new Map();
  let total = 0;

  for (const i of (Array.isArray(items) ? items : [])) {
    total++;
    const name = String(i && i.requester || 'зритель').trim().slice(0, 40) || 'зритель';
    const login = name.toLowerCase();
    const r = byReq.get(login) || { name, login, orders: 0, played: 0, coins: 0, twitchOrders: 0, points: 0 };
    r.orders++;
    if (i.status === 'done') r.played++;
    r.coins += i.refunded ? 0 : Math.max(0, Number(i && i.paid) || 0);
    r.points += spentOf(i, rewardCost);
    if (i.via === 'twitch') r.twitchOrders++;
    byReq.set(login, r);

    const youtubeId = String(i && i.youtubeId || '');
    const key = youtubeId || String(i && i.title || '').toLowerCase();
    if (!key) continue;
    const t = byTrack.get(key) || { youtubeId, title: String(i && i.title || youtubeId), count: 0 };
    t.count++;
    byTrack.set(key, t);
  }

  const top = (list, score, limit = 10) =>
    list.slice().sort((a, b) => score(b) - score(a) || String(a.name || a.title).localeCompare(String(b.name || b.title))).slice(0, limit);
  const all = [...byReq.values()];
  const clean = r => ({ name: r.name, orders: r.orders, played: r.played, points: r.points });

  return {
    total,
    requesters: top(all, r => r.orders).map(clean),
    tracks: top([...byTrack.values()], t => t.count).map(t => ({ title: t.title, youtubeId: t.youtubeId, count: t.count })),
    spenders: top(all, r => r.points).filter(r => r.points > 0).map(r => ({ name: r.name, points: r.points, coins: r.coins, twitchOrders: r.twitchOrders })),
    viewers: top(all.filter(r => !streamerLogins.has(r.login)), r => r.orders).map(clean),
    streamers: top(all.filter(r => streamerLogins.has(r.login)), r => r.orders).map(clean)
  };
}

module.exports = { build, spentOf, REFUNDED_STATUSES };
