// Выкуп за баллы принимается только за НАШУ награду. Раньше любой выкуп
// со ссылкой в поле ввода запускал трек — случайный клик по чужой награде
// («это не музыка», «вкусняшки») списывал баллы и играл музыку.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

process.env.STATE_FILE = path.join(os.tmpdir(), `4555-reward-${process.pid}-${Date.now()}.json`);
process.env.USE_LOCAL_STATE = '1';
process.env.STATE_URL = '';
process.env.STATE_KEY = '';

const { isMusicRedemption } = require('../lib/twitch-rewards');

test('награда по id принимается', () => {
  assert.equal(isMusicRedemption({
    wantId: 'music-id', wantName: 'заказать музыку',
    evId: 'music-id', evName: 'Заказать музыку', input: 'https://youtu.be/dQw4w9WgXcQ'
  }), true);
});

test('чужая награда со ссылкой внутри НЕ запускает трек', () => {
  // Тот самый баг: «это не музыка» за 150 баллов, в поле ввода ссылка.
  assert.equal(isMusicRedemption({
    wantId: 'music-id', wantName: 'заказать музыку',
    evId: 'other-id', evName: 'это не музыка',
    input: 'https://youtu.be/dQw4w9WgXcQ'
  }), false);
  // И «вкусняшки» тоже не заказ музыки, даже если там ссылка.
  assert.equal(isMusicRedemption({
    wantId: 'music-id', wantName: 'заказать музыку',
    evId: 'snack-id', evName: 'вкусняшки',
    input: 'https://youtu.be/dQw4w9WgXcQ'
  }), false);
});

test('пересозданная музыкальная награда матчится по точному названию', () => {
  assert.equal(isMusicRedemption({
    wantId: 'old-id', wantName: 'заказать музыку',
    evId: 'new-id', evName: 'ЗАКАЗАТЬ МУЗЫКУ', input: ''
  }), true);
});

test('пока награда не настроена, принимается только явная ссылка', () => {
  assert.equal(isMusicRedemption({
    wantId: '', wantName: '', evId: 'x', evName: 'вкусняшки',
    input: 'https://youtu.be/dQw4w9WgXcQ'
  }), true);
  assert.equal(isMusicRedemption({
    wantId: '', wantName: '', evId: 'x', evName: 'вкусняшки', input: 'просто текст'
  }), false);
});
