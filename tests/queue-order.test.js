// Порядок очереди: кто заказал раньше — тот и играет раньше.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

// Не трогаем боевой data/state.json при require.
process.env.STATE_FILE = path.join(os.tmpdir(), `4555-order-${process.pid}-${Date.now()}.json`);
process.env.USE_LOCAL_STATE = '1';
process.env.STATE_URL = '';
process.env.STATE_KEY = '';

const queue = require('../lib/queue');

test('первый заказавший играет первым, даже если его одобрили позже', () => {
  // Раньше сортировали по queuedAt. Заказ A ждал проверку и получил
  // queuedAt=900, а заказ B одобрили раньше (queuedAt=300). B уезжал вперёд,
  // хотя заказан позже. Теперь решает время заказа (createdAt).
  const a = { id: 'a', createdAt: 100, queuedAt: 900 };
  const b = { id: 'b', createdAt: 200, queuedAt: 300 };
  assert.ok(queue.orderQueued(a, b) < 0, 'A (заказан раньше) должен быть первым');
  assert.ok(queue.orderQueued(b, a) > 0, 'B (заказан позже) должен быть вторым');
});

test('платный приоритет по-прежнему идёт вне очереди', () => {
  const plain = { id: 'plain', createdAt: 100, priority: false };
  const paid = { id: 'paid', createdAt: 900, priority: true };
  assert.ok(queue.orderQueued(paid, plain) < 0, 'приоритет должен обгонять обычный заказ');
});

test('старые записи без createdAt сортируются по queuedAt', () => {
  const a = { id: 'a', queuedAt: 100 };
  const b = { id: 'b', queuedAt: 200 };
  assert.equal(queue.orderTime(a), 100);
  assert.ok(queue.orderQueued(a, b) < 0);
});
