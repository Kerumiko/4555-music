'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { scan, translit } = require('../tools/deep-check.cjs');

test('profanity written in Latin transliteration is detected', () => {
  const heard = '... prosto zato shto ty tupoy, shu, maya mama raskazovala, suchka, ne khochi ...';
  const flags = scan(heard);
  assert.ok(flags.profanity, 'translit profanity must be flagged: ' + JSON.stringify(flags));
  assert.match(translit('suchka'), /сучка/);
});

test('ordinary anime/music text does not become a false positive', () => {
  assert.deepEqual(scan('Обычная музыка, танцы и магические эффекты'), {});
});

test('Russian profanity is still detected', () => {
  assert.ok(scan('какой-то пиздец творится').profanity);
});
