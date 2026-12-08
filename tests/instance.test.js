'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { claim, DEFAULT_TTL } = require('../lib/instance.cjs');

function fakeStore(initial = null) {
  let value = initial;
  return {
    get: () => value,
    set: (key, v) => { assert.equal(key, 'instance'); value = v; },
    peek: () => value
  };
}

test('only one live instance can hold the lease', () => {
  let now = 1_000_000;
  const store = fakeStore();
  const first = claim(store, { now: () => now, heartbeat: false, id: 'first' });
  assert.equal(first.ok, true);
  const second = claim(store, { now: () => now, heartbeat: false, id: 'second' });
  assert.equal(second.ok, false);
  assert.equal(second.holder.id, 'first');
  assert.ok(second.retryInSec > 0);
});

test('stale lease can be taken over and released', () => {
  let now = 1_000_000;
  const store = fakeStore({ id: 'dead', at: now - DEFAULT_TTL - 1, startedAt: 1 });
  const next = claim(store, { now: () => now, heartbeat: false, id: 'next' });
  assert.equal(next.ok, true);
  assert.equal(store.peek().id, 'next');
  next.release();
  assert.equal(store.peek(), null);
});
