// Заказ, зависший в pending, держит баллы зрителя замороженными: отменить
// выкуп Twitch можно только по кнопке «Отклонить». Если хозяин не нажал ни
// «Одобрить», ни «Отклонить», pending должен истечь сам и вернуть баллы.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

process.env.STATE_FILE = path.join(os.tmpdir(), `4555-expire-${process.pid}-${Date.now()}.json`);
process.env.USE_LOCAL_STATE = '1';
process.env.STATE_URL = '';
process.env.STATE_KEY = '';

const queue = require('../lib/queue');

const MIN = 60e3;

function pendingItem(over) {
  const now = Date.now();
  return {
    id: 'exp-' + Math.random().toString(36).slice(2, 10),
    youtubeId: 'aaaaaaaaaaa',
    title: 'трек',
    status: 'pending',
    createdAt: now - 30 * MIN,
    queuedAt: null,
    userId: 'exp-user',
    paid: 0,
    deep: { state: 'error', at: now - 25 * MIN },
    ...over
  };
}

test('pending без решения хозяина истекает и возвращает монеты', () => {
  const ctx = queue.ctxFor('expire-chan');
  const item = pendingItem({ paid: 25 });
  ctx.q.items.push(item);

  const n = queue.expirePending(ctx);

  assert.equal(n, 1, 'зависший заказ должен быть снят');
  assert.equal(item.status, 'rejected', 'pending уходит в rejected, а не остаётся висеть');
  assert.equal(item.refunded, true, 'монеты помечены возвращёнными');
  assert.equal(queue.balanceOf('exp-user').balance, 25, 'монеты вернулись на кошелёк');
});

test('свежий pending не трогаем: у хозяина есть время нажать кнопку', () => {
  const ctx = queue.ctxFor('expire-fresh');
  const item = pendingItem({
    id: 'exp-fresh', userId: 'exp-user-2',
    createdAt: Date.now() - 2 * MIN,
    deep: { state: 'flagged', at: Date.now() - 2 * MIN }
  });
  ctx.q.items.push(item);

  assert.equal(queue.expirePending(ctx), 0);
  assert.equal(item.status, 'pending');
});

test('окно на решение считается от вердикта проверки, а не от заказа', () => {
  // Глубокий досмотр может идти до 20 минут: старый createdAt не должен
  // снимать заказ сразу после того, как вердикт только что пришёл.
  const ctx = queue.ctxFor('expire-verdict');
  const item = pendingItem({
    id: 'exp-verdict', userId: 'exp-user-3',
    createdAt: Date.now() - 25 * MIN,
    deep: { state: 'flagged', at: Date.now() - 1 * MIN }
  });
  ctx.q.items.push(item);

  assert.equal(queue.expirePending(ctx), 0);
  assert.equal(item.status, 'pending');
});

test('пока досмотр реально идёт, pending не истекает', () => {
  const ctx = queue.ctxFor('expire-running');
  const item = pendingItem({
    id: 'exp-running', userId: 'exp-user-4',
    deep: { state: 'running', at: Date.now() - 40 * MIN, startedAt: Date.now() - 5 * MIN }
  });
  ctx.q.items.push(item);

  assert.equal(queue.expirePending(ctx), 0, 'идущую проверку не прерываем');
  assert.equal(item.status, 'pending');
});
