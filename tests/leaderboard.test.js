'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { build } = require('../lib/leaderboard.cjs');

const items = [
  { requester: 'Alisa', youtubeId: 'aaaaaaaaaaa', title: 'Track 1', status: 'done', via: 'twitch', paid: 0 },
  { requester: 'ALISA', youtubeId: 'aaaaaaaaaaa', title: 'Track 1', status: 'queued', via: 'twitch', paid: 0 },
  { requester: 'Alisa', youtubeId: 'bbbbbbbbbbb', title: 'Track 2', status: 'done', via: 'web', paid: 50 },
  { requester: 'Ben', youtubeId: 'ccccccccccc', title: 'Track 3', status: 'done', via: 'twitch', paid: 0 },
  { requester: 'Ben', youtubeId: 'aaaaaaaaaaa', title: 'Track 1', status: 'done', via: 'web', paid: 0 }
];

test('счётчики, топ треков и баллы считаются по всем заказам', () => {
  const b = build(items, { rewardCost: 100, streamerLogins: ['ben'] });
  assert.equal(b.total, 5);
  assert.equal(b.requesters[0].name, 'Alisa');
  assert.equal(b.requesters[0].orders, 3);
  assert.equal(b.requesters[0].played, 2);
  assert.equal(b.tracks[0].count, 3, 'один и тот же ролик считается вместе');
  assert.equal(b.spenders[0].points, 250, '50 монет + 2 выкупа по 100 баллов');
});

test('зрители и стримеры разделяются по логину, а не по id', () => {
  const b = build(items, { rewardCost: 100, streamerLogins: ['Ben'] });
  assert.deepEqual(b.viewers.map(v => v.name), ['Alisa']);
  assert.deepEqual(b.streamers.map(v => v.name), ['Ben']);
});

test('пустая очередь даёт пустые списки без ошибок', () => {
  const b = build([], { rewardCost: 100, streamerLogins: [] });
  assert.equal(b.total, 0);
  assert.deepEqual(b.requesters, []);
  assert.deepEqual(b.tracks, []);
});

test('возвращённые заказы не считаются потраченными баллами', () => {
  const list = [
    { requester: 'Alisa', youtubeId: 'a', title: 'A', status: 'done', via: 'twitch', twitchCost: 150 },
    { requester: 'Alisa', youtubeId: 'b', title: 'B', status: 'rejected', via: 'twitch', twitchCost: 150 },
    { requester: 'Alisa', youtubeId: 'c', title: 'C', status: 'removed', via: 'twitch', twitchCost: 150 },
    { requester: 'Alisa', youtubeId: 'd', title: 'D', status: 'skipped', via: 'twitch', twitchCost: 150 },
    { requester: 'Alisa', youtubeId: 'e', title: 'E', status: 'failed', via: 'twitch', twitchCost: 150 },
    { requester: 'Alisa', youtubeId: 'f', title: 'F', status: 'done', via: 'web', paid: 50, refunded: true }
  ];
  const b = build(list, { rewardCost: 999 });
  assert.equal(b.spenders[0].points, 150, 'только доигранный выкуп по своей цене, без возвратов');
});

test('старые выкупы без twitchCost считаются по текущей цене награды', () => {
  const b = build([
    { requester: 'Alisa', youtubeId: 'a', title: 'A', status: 'done', via: 'twitch' },
    { requester: 'Alisa', youtubeId: 'b', title: 'B', status: 'pending', via: 'twitch' }
  ], { rewardCost: 125 });
  assert.equal(b.spenders[0].points, 250);
});
