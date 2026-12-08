'use strict';
const crypto = require('node:crypto');
const os = require('node:os');

// EventSub и оперативная очередь живут в памяти процесса. Два живых процесса
// с одним state-документом расходятся и затирают друг другу заказы. Держим
// в KV аренду: пока аренда свежая, второй процесс не стартует.
// TTL — сколько аренда считается живой без продления. Было 5 минут: продление
// раз в 100 с давало 864 записи в сутки, а у бесплатного KV лимит 1000 —
// почти весь бюджет уходил на одно продление. 15 минут и продление раз в 5
// минут дают 288 записей в сутки. На деплой это не влияет: новый процесс всё
// равно забирает аренду силой через 20 с (server.js), TTL важен только когда
// старый инстанс действительно ещё жив.
const DEFAULT_TTL = 15 * 60e3;

function claim(store, {
  section = 'instance',
  ttl = DEFAULT_TTL,
  now = Date.now,
  heartbeat = true,
  force = false,
  id = crypto.randomBytes(8).toString('hex')
} = {}) {
  const cur = store.get(section, null);
  const fresh = !force && cur && cur.id && cur.id !== id && typeof cur.at === 'number' && now() - cur.at < ttl;
  if (fresh) return { ok: false, id, holder: cur, retryInSec: Math.ceil((ttl - (now() - cur.at)) / 1000) };

  const record = {
    id,
    at: now(),
    startedAt: cur && cur.id === id && cur.startedAt ? cur.startedAt : now(),
    pid: process.pid,
    host: os.hostname()
  };
  store.set(section, record);

  let timer = null;
  // Раз в треть TTL: два пропущенных продления ещё не отдают аренду.
  // Нижняя граница в минуту — чтобы не съесть дневной лимит записей KV.
  if (heartbeat) {
    const period = Math.max(60e3, Math.floor(ttl / 3));
    timer = setInterval(() => {
      try { store.set(section, { ...record, at: Date.now() }); } catch {}
    }, period);
    if (timer.unref) timer.unref();
  }
  return {
    ok: true,
    id,
    release: () => {
      if (timer) clearInterval(timer);
      const nowRec = store.get(section, null);
      if (nowRec && nowRec.id === id) store.set(section, null);
    }
  };
}

module.exports = { claim, DEFAULT_TTL };
