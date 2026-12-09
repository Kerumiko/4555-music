'use strict';
// Публичный рейтинг заказов: только nick/название и счётчики. Никаких id,
// токенов, IP и прочих данных в ответ не попадает.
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
    r.coins += Math.max(0, Number(i && i.paid) || 0);
    if (i.via === 'twitch') r.twitchOrders++;
    byReq.set(login, r);

    const youtubeId = String(i && i.youtubeId || '');
    const key = youtubeId || String(i && i.title || '').toLowerCase();
    if (!key) continue;
    const t = byTrack.get(key) || { youtubeId, title: String(i && i.title || youtubeId), count: 0 };
    t.count++;
    byTrack.set(key, t);
  }
  for (const r of byReq.values()) r.points = r.coins + r.twitchOrders * rewardCost;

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

module.exports = { build };
