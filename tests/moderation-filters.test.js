'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const modCats = require('../lib/moderation-cats.cjs');
const { mergeFlags } = require('../tools/deep-check.cjs');

test('only known categories can be disabled', () => {
  assert.deepEqual(modCats.normalizeDisabled(['smoking', 'violence', 'нет-такого', 'adult']),
    ['smoking', 'violence', 'adult']);
  assert.deepEqual(modCats.normalizeDisabled('smoking,adult'), ['smoking', 'adult']);
  assert.deepEqual(modCats.normalizeDisabled(null), []);
});

test('reasons of disabled categories are dropped, others stay', () => {
  const reasons = ['smoking @ 85s — сигарета', 'violence @ 30s — кровь'];
  assert.deepEqual(modCats.filterReasons(reasons, ['smoking']),
    ['violence @ 30s — кровь']);
  assert.deepEqual(modCats.filterReasons(reasons, []), reasons);
  assert.deepEqual(modCats.filterReasons(reasons, ['smoking', 'violence']), []);
});

test('disabled category does not reach the verdict', () => {
  const base = { frameFlags: { smoking: [{ t: 85 }] }, heardText: '' };
  assert.equal(mergeFlags(base).verdict, 'REVIEW');
  const relaxed = mergeFlags({ ...base, disabled: ['smoking'] });
  assert.equal(relaxed.verdict, 'CLEAN');
  assert.deepEqual(relaxed.reasons, []);
});

test('other categories still block when one topic is allowed', () => {
  const m = mergeFlags({
    frameFlags: { smoking: [{ t: 85 }], violence: [{ t: 30 }] },
    disabled: ['smoking']
  });
  assert.equal(m.verdict, 'REVIEW');
  assert.match(m.reasons.join(' '), /violence/);
  assert.ok(!/smoking/.test(m.reasons.join(' ')));
});

test('profanity filters do not resurrect isolated profanity', () => {
  const m = mergeFlags({
    audioFlags: { profanity: ['fuck'] },
    heardText: 'fuck you',
    disabled: ['profanity']
  });
  assert.equal(m.verdict, 'CLEAN');
});
