// Экономика заказов: цена, доли и курс баллов.
// Проверяем без HTTP: функции очереди читают то же состояние, что и сервер.
'use strict';
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const STATE = path.join(os.tmpdir(), `4555-eco-${process.pid}-${Date.now()}.json`);
process.env.STATE_FILE = STATE;
process.env.USE_LOCAL_STATE = '1';
process.env.STATE_URL = '';
process.env.STATE_KEY = '';

const store = require('../lib/store-cloud');

fs.writeFileSync(STATE, JSON.stringify({
  _meta: { savedAt: Date.now() },
  users: { users: [
    { id: 'owner1', username: 'owner_site', lower: 'owner_site', role: 'owner' },
    { id: 'streamer1', username: 'eco_streamer', lower: 'eco_streamer', role: 'user' }
  ] },
  userSettings: { streamer1: { publicOrders: true, orderPrice: 40 } }
}));

let queue;
before(async () => {
  await store.load();
  queue = require('../lib/queue');
});
process.on('exit', () => { try { fs.unlinkSync(STATE); } catch {} });

function baseEconomy() {
  const e = queue.economyCfg();
  e.defaultPrice = 100;
  e.streamerShare = 70;
  e.siteShare = 24;
  e.viewerCashback = 6;
  e.pointsPercent = 6;
  e.overrides = {};
  return e;
}

test('цена: своя у стримера, общая у остальных, переопределение админа важнее', () => {
  const e = baseEconomy();
  assert.equal(queue.orderPriceFor('streamer1'), 40, 'своя цена стримера');
  assert.equal(queue.orderPriceFor('someone_new'), 100, 'общая цена сайта');
  e.overrides.streamer1 = 50;
  assert.equal(queue.orderPriceFor('streamer1'), 50, 'переопределение админа важнее своей цены');
  e.overrides.streamer1 = null;
  assert.equal(queue.orderPriceFor('streamer1'), 40, 'снятое переопределение возвращает цену стримера');
});

test('заказ на 100 монет: стримеру 70, сайту 24, зрителю 6', () => {
  baseEconomy();
  queue.addCoins('eco_viewer', 500);
  const item = { userId: 'eco_viewer', orderValue: 100 };
  const revenue = queue.settleOrder({ key: 'streamer1' }, item);
  assert.deepEqual(
    { value: revenue.value, streamer: revenue.streamer, site: revenue.site, cashback: revenue.cashback },
    { value: 100, streamer: 70, site: 24, cashback: 6 }
  );
  assert.equal(queue.balanceOf('streamer1').balance, 70);
  assert.equal(queue.balanceOf('streamer1').streamerEarned, 70);
  assert.equal(queue.balanceOf('owner1').balance, 24);
  assert.equal(queue.balanceOf('eco_viewer').balance, 506, 'кэшбэк вернулся зрителю');
  // Повторный старт того же заказа не платит второй раз.
  assert.equal(queue.settleOrder({ key: 'streamer1' }, item), null);
  assert.equal(queue.balanceOf('streamer1').balance, 70);
});

test('бесплатный заказ не делит деньги, а свой приоритет — не доход канала', () => {
  baseEconomy();
  assert.equal(queue.settleOrder({ key: 'streamer1' }, { userId: 'eco_viewer', orderValue: 0 }), null);
});

test('баллы Twitch: 6% — 150 баллов дают 9 монет', () => {
  baseEconomy();
  assert.equal(queue.pointsToCoins(150), 9);
  assert.equal(queue.pointsToCoins(100), 6);
  assert.equal(queue.pointsToCoins(0), 0);
});
