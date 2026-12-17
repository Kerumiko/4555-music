'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { applyEnotFix, FLAG } = require('../lib/enot-fix.cjs');

test('enenot_ gets the New Year frame and AI replies off once', () => {
  const users = [{ id: 'enot1', username: 'enenot_', lower: 'enenot_' }];
  const usettings = { enot1: { playerFrame: 'enot', aiChatEnabled: true } };
  const changed = applyEnotFix(users, usettings);
  assert.deepEqual(changed, ['enot1']);
  assert.equal(usettings.enot1.playerFrame, 'enotNewYear');
  assert.equal(usettings.enot1.shopItems.enotNewYear, true);
  assert.equal(usettings.enot1.aiChatEnabled, false);
  assert.equal(usettings.enot1[FLAG], true);
});

test('the fix never runs a second time or touches other channels', () => {
  const users = [
    { id: 'enot1', twitchLogin: 'enenot_' },
    { id: 'other', username: 'demonesa_fox', lower: 'demonesa_fox' }
  ];
  const usettings = {
    enot1: { playerFrame: 'gold', aiChatEnabled: true, [FLAG]: true },
    other: { playerFrame: 'enot', aiChatEnabled: true }
  };
  assert.deepEqual(applyEnotFix(users, usettings), []);
  assert.equal(usettings.enot1.playerFrame, 'gold', 'manual choice must survive restarts');
  assert.equal(usettings.enot1.aiChatEnabled, true);
  assert.equal(usettings.other.playerFrame, 'enot');
});

test('missing settings or users do not crash the migration', () => {
  assert.deepEqual(applyEnotFix(undefined, {}), []);
  assert.deepEqual(applyEnotFix([{ id: 'enot1', lower: 'enenot_' }], {}), []);
  assert.deepEqual(applyEnotFix([{ id: 'x', username: 'nobody' }], { x: {} }), []);
});
