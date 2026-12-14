// Автоматический возврат баллов Twitch за заказы, финал которых потерялся
// (рестарт, деплой, старая запись без статуса). Сверка сама смотрит на статус
// заказа в очереди: доиграл — FULFILLED, снят/пропал — CANCELED.
'use strict';
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const STATE = path.join(os.tmpdir(), `4555-refund-${process.pid}-${Date.now()}.json`);
process.env.STATE_FILE = STATE;
process.env.USE_LOCAL_STATE = '1';
process.env.STATE_URL = '';
process.env.STATE_KEY = '';
process.env.DISABLE_TWITCH = '1';

fs.writeFileSync(STATE, JSON.stringify({
  _meta: { savedAt: Date.now() },
  users: { users: [{ id: 'refund-chan', username: 'chan', lower: 'chan', role: 'user' }] },
  userSettings: { 'refund-chan': { twitch: { broadcasterId: 'refund-broadcaster' } } },
  secrets: { 'refund-chan': { accessToken: 'test-token' } },
  queues: {
    'refund-chan': {
      items: [
        { id: 'item-done', status: 'done', youtubeId: 'aaaaaaaaaaa' },
        { id: 'item-skip', status: 'skipped', youtubeId: 'bbbbbbbbbbb' },
        { id: 'item-rej', status: 'rejected', youtubeId: 'ccccccccccc' },
        { id: 'item-queued', status: 'queued', youtubeId: 'ddddddddddd' }
      ]
    }
  }
}));

const store = require('../lib/store-cloud');
let queue;
let rewards;

before(async () => {
  await store.load();
  queue = require('../lib/queue');
  rewards = require('../lib/twitch-rewards');
  rewards.init();
});
process.on('exit', () => { try { fs.unlinkSync(STATE); } catch {} });

test('сверка сама возвращает баллы за снятые заказы и не трогает активные', async () => {
  rewards.registerRedemption('item-done', 'ev-done', 'rw', 'refund-chan', 'viewer');
  rewards.registerRedemption('item-skip', 'ev-skip', 'rw', 'refund-chan', 'viewer');
  rewards.registerRedemption('item-rej', 'ev-rej', 'rw', 'refund-chan', 'viewer');
  rewards.registerRedemption('item-gone', 'ev-gone', 'rw', 'refund-chan', 'viewer');
  rewards.registerRedemption('item-queued', 'ev-queued', 'rw', 'refund-chan', 'viewer');

  const originalFetch = global.fetch;
  const patches = [];
  global.fetch = async (url, opts = {}) => {
    if (String(opts.method || '').toUpperCase() === 'PATCH') {
      const u = new URL(url);
      patches.push({
        id: u.searchParams.get('id'),
        status: JSON.parse(opts.body || '{}').status
      });
    }
    return { ok: true, status: 204 };
  };
  try {
    const n = await rewards.reconcileRedemptions();
    assert.equal(n, 4, 'обработаны done, skipped, rejected и потерянный заказ');
  } finally {
    global.fetch = originalFetch;
  }
  const byId = Object.fromEntries(patches.map(p => [p.id, p.status]));
  assert.equal(byId['ev-done'], 'FULFILLED', 'доигранный заказ подтверждается');
  assert.equal(byId['ev-skip'], 'CANCELED', 'пропущенный заказ возвращает баллы');
  assert.equal(byId['ev-rej'], 'CANCELED', 'отклонённый заказ возвращает баллы');
  assert.equal(byId['ev-gone'], 'CANCELED', 'пропавший из очереди заказ возвращает баллы');
  assert.equal(byId['ev-queued'], undefined, 'активный заказ пока не трогаем');
  assert.equal(store.get('redemptions', {})['item-queued'].id, 'ev-queued');
});
