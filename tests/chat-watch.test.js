'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { applySnapshot, recordJoins } = require('../lib/chat-watch.cjs');

const viewers = names => names.map(n => ({ user_login: n, user_name: n.toUpperCase() }));

test('первый опрос запоминает зрителей, повторный не считает их новыми', () => {
  const rec = { seen: {}, joins: [], present: [] };
  assert.equal(applySnapshot(rec, viewers(['alice', 'bob']), 1000), 2);
  recordJoins(rec, ['alice', 'bob'], 1000);
  assert.equal(Object.keys(rec.seen).length, 2);
  assert.equal(rec.seen.alice.first, 1000);
  assert.deepEqual(rec.present, ['alice', 'bob']);
  assert.deepEqual(rec.joins.map(j => j.name), ['bob', 'alice']);

  assert.equal(applySnapshot(rec, viewers(['alice']), 5000), 0);
  assert.equal(rec.seen.bob.last, 1000, 'ушедший зритель остаётся в истории');
  assert.equal(rec.seen.alice.last, 5000);
  assert.deepEqual(rec.present, ['alice']);
  assert.equal(rec.joins.length, 2, 'новых приходов не добавлено');
});

test('старые записи старше недели удаляются', () => {
  const rec = {
    seen: { old: { name: 'old', first: 100, last: 100 }, fresh: { name: 'fresh', first: 9000, last: 9000 } },
    joins: [], present: []
  };
  applySnapshot(rec, viewers(['fresh']), 10 * 24 * 60 * 60 * 1000);
  assert.equal(rec.seen.old, undefined);
  assert.ok(rec.seen.fresh);
});

test('логины приводятся к нижнему регистру, пустые игнорируются', () => {
  const rec = { seen: {}, joins: [], present: [] };
  applySnapshot(rec, [{ user_login: 'Alice', user_name: 'ALICE' }, { user_login: '' }, null], 1000);
  assert.deepEqual(Object.keys(rec.seen), ['alice']);
  assert.equal(rec.seen.alice.name, 'ALICE');
});
