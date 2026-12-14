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

const rewards = require('../lib/twitch-rewards');
const { isMusicRedemption, isSkipRedemption } = rewards;
const queue = require('../lib/queue');
const store = require('../lib/store-cloud');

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

test('скип-награда матчится по id или точному названию, но не путается с музыкой', () => {
  assert.equal(isSkipRedemption({
    skipId: 'skip-id', skipName: 'скип трека',
    evId: 'skip-id', evName: 'Скип трека'
  }), true);
  assert.equal(isSkipRedemption({
    skipId: 'old-id', skipName: 'скип трека',
    evId: 'new-id', evName: 'СКИП ТРЕКА'
  }), true);
  assert.equal(isSkipRedemption({
    skipId: 'skip-id', skipName: 'скип трека',
    evId: 'music-id', evName: 'Заказать музыку'
  }), false);
  // Пустое имя не должно совпадать с пустым событием.
  assert.equal(isSkipRedemption({ skipId: '', skipName: '', evId: '', evName: '' }), false);
});

test('EventSub redemption закреплён за каналом своего websocket', () => {
  for (const [userKey, broadcasterId] of [['redeem-a', 'same-channel'], ['redeem-b', 'same-channel']]) {
    queue.settingsFor(userKey).twitch = { broadcasterId, login: userKey };
  }
  store.set('secrets', {
    'redeem-a': { accessToken: 'test-token-a' },
    'redeem-b': { accessToken: 'test-token-b' }
  });

  assert.equal(rewards.channelByBroadcaster('same-channel', 'redeem-b').userKey, 'redeem-b');
  assert.equal(rewards.channelByBroadcaster('some-other-channel', 'redeem-b'), null);
});

test('dead redemption (404) is dropped instead of retried forever', async () => {
  queue.settingsFor('redeem-gone').twitch = { broadcasterId: 'gone-channel' };
  store.set('secrets', { 'redeem-gone': { accessToken: 'test-token' } });
  rewards.registerRedemption('gone-item', 'gone-event', 'gone-reward', 'redeem-gone', 'viewer');

  const originalFetch = global.fetch;
  let attempts = 0;
  global.fetch = async () => { attempts++; return { ok: false, status: 404 }; };
  try {
    assert.equal(await rewards.resolveRedemption('gone-item', 'CANCELED'), false);
    assert.equal(attempts, 1, '404 is terminal: no point retrying forever');
  } finally {
    global.fetch = originalFetch;
  }
  assert.equal(store.get('redemptions', {})['gone-item'], undefined,
    'dead redemption must be removed from the retry list');
});

test('неудачный возврат CANCELED остаётся сохранён для повтора', async () => {
  queue.settingsFor('redeem-refund').twitch = { broadcasterId: 'refund-channel' };
  store.set('secrets', { 'redeem-refund': { accessToken: 'test-token' } });
  rewards.registerRedemption('refund-item', 'refund-event', 'refund-reward', 'redeem-refund', 'viewer');

  const originalFetch = global.fetch;
  let attempts = 0;
  global.fetch = async () => {
    attempts++;
    return { ok: false, status: 503 };
  };
  try {
    assert.equal(await rewards.resolveRedemption('refund-item', 'CANCELED'), false);
    assert.equal(attempts, 3, 'CANCELED retries transient Twitch failures');
    const saved = store.get('redemptions', {})['refund-item'];
    assert.equal(saved.id, 'refund-event');
    assert.equal(saved.status, 'CANCELED');
    assert.equal(saved.userKey, 'redeem-refund');

    global.fetch = async () => ({ ok: true, status: 204 });
    assert.equal(await rewards.resolveRedemption('refund-item', 'CANCELED'), true,
      'saved CANCELED status can succeed on a later retry');
    assert.equal(store.get('redemptions', {})['refund-item'], undefined,
      'confirmed Twitch status clears the pending record');
  } finally {
    global.fetch = originalFetch;
  }
});

test('истёкший pending возвращает баллы и пишет в чат, что заказ снят автоматически', async () => {
  queue.settingsFor('redeem-exp').twitch = { broadcasterId: 'exp-channel' };
  store.set('secrets', { 'redeem-exp': { accessToken: 'test-token' } });
  rewards.registerRedemption('exp-item', 'exp-event', 'exp-reward', 'redeem-exp', 'viewer');

  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, opts = {}) => {
    calls.push({
      url: String(url),
      method: String(opts.method || 'GET').toUpperCase(),
      body: opts.body ? String(opts.body) : ''
    });
    return { ok: true, status: 204 };
  };
  try {
    await rewards.rejectionNotice('exp-item', 'авто: не дождался подтверждения за 10 мин');
  } finally {
    global.fetch = originalFetch;
  }

  const patch = calls.find(c => c.method === 'PATCH');
  assert.ok(patch, 'redemption must be canceled on Twitch');
  assert.equal(JSON.parse(patch.body).status, 'CANCELED');
  const chat = calls.find(c => c.url.includes('/chat/messages'));
  assert.ok(chat, 'viewer must be told in chat');
  const text = JSON.parse(chat.body).message;
  assert.match(text, /снят автоматически: не дождался подтверждения/);
  assert.doesNotMatch(text, /авто:/, 'служебный префикс не должен попадать в чат');
});
