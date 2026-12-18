// Рандом-награды: пачки живут у владельца канала, выкуп приходит из Twitch.
// Проверяем и чистую логику, и то, что очередь реально создаёт отдельный
// элемент с артом/звуком, который не ждёт модератора и досмотрщика.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

process.env.STATE_FILE = path.join(os.tmpdir(), `4555-packs-${process.pid}-${Date.now()}.json`);
process.env.USE_LOCAL_STATE = '1';
process.env.STATE_URL = '';
process.env.STATE_KEY = '';

const packs = require('../lib/reward-packs.cjs');
const queue = require('../lib/queue');
const rewards = require('../lib/twitch-rewards');

const IMG = '/packs/custom/' + 'a'.repeat(64) + '.png';
const GIF = '/packs/custom/' + 'b'.repeat(64) + '.gif';
const VID = '/packs/custom/' + 'c'.repeat(64) + '.mp4';
const AUD = '/packs/custom/' + 'd'.repeat(64) + '.mp3';

test('пачка ищется по id или точному названию награды, пустые поля не матчатся', () => {
  const p = packs.upsert('packs-owner', {
    name: 'Еноты', rewardId: 'reward-1', rewardTitle: 'Жопка енота'
  });
  assert.equal(packs.findByReward('packs-owner', { id: 'reward-1' }).id, p.id);
  assert.equal(packs.findByReward('packs-owner', { title: 'ЖОПКА ЕНОТА' }).id, p.id);
  assert.equal(packs.findByReward('packs-owner', { id: 'other', title: 'другая' }), null);
  assert.equal(packs.findByReward('packs-owner', { id: '', title: '' }), null);
  assert.equal(packs.findByReward('packs-other', { id: 'reward-1' }), null);
  packs.upsert('packs-owner', { id: p.id, name: 'Еноты', rewardId: 'reward-1', enabled: false });
  assert.equal(packs.findByReward('packs-owner', { id: 'reward-1' }), null);
});

test('выбор случайный, но не повторяет предыдущий файл подряд', () => {
  const p = { id: 'pick-test', items: [
    { id: '1', url: IMG }, { id: '2', url: GIF }, { id: '3', url: IMG }
  ] };
  let prev = '';
  for (let i = 0; i < 60; i++) {
    const got = packs.pick(p);
    assert.notEqual(got.id, prev, 'тот же файл не должен выпасть дважды подряд');
    prev = got.id;
  }
  assert.equal(packs.pick({ id: 'empty', items: [] }), null);
  // Один файл в пачке — повтор неизбежен и это нормально.
  assert.equal(packs.pick({ id: 'single', items: [{ id: 'only', url: IMG }] }).id, 'only');
});

test('в пачку попадают только безопасные адреса, у видео нет отдельной музыки', () => {
  const root = 'packs-files';
  const p = packs.upsert(root, { name: 'Файлы', rewardTitle: 'Тест' });
  assert.equal(packs.addItem(root, p.id, { kind: 'image', url: 'javascript:alert(1)' }), null);
  const img = packs.addItem(root, p.id, { kind: 'gif', url: GIF, audioUrl: AUD, duration: 7 });
  assert.ok(img);
  assert.equal(img.item.audioUrl, AUD);
  const vid = packs.addItem(root, p.id, { kind: 'video', url: VID, audioUrl: AUD });
  assert.ok(vid);
  assert.equal(vid.item.audioUrl, '', 'у видео уже есть свой звук');
  const again = packs.get(root, p.id);
  assert.equal(again.items.length, 2);
});

test('выкуп рандом-награды создаёт готовый к эфиру арт-элемент', () => {
  const owner = 'packs-queue-owner';
  const p = packs.upsert(owner, { name: 'Жопки', rewardId: 'kiss-1', rewardTitle: 'Поцелуй' });
  const added = packs.addItem(owner, p.id, {
    kind: 'image', url: IMG, audioUrl: AUD, duration: 7, name: 'енот 1'
  });
  const ctx = queue.ctxFor(owner);
  const result = queue.addRandomItem(ctx, {
    pack: added.pack, item: added.item, requester: 'зритель',
    userId: 'packs-viewer', twitchId: '42', twitchLogin: 'viewer', twitchCost: 150
  });
  assert.equal(result.ok, true);
  const item = ctx.q.items.find(i => i.id === result.item.id);
  assert.ok(item);
  assert.equal(item.kind, 'random');
  assert.equal(item.artKind, 'image');
  assert.equal(item.artUrl, IMG);
  assert.equal(item.audioUrl, AUD);
  assert.equal(item.duration, 7);
  assert.equal(item.sight, null);
  assert.equal(item.deep, null);
  assert.equal(item.metaDone, true);
  assert.equal(item.mediaDone, true);
  assert.equal(item.twitchCost, 150);
  assert.equal(result.item.thumb, IMG, 'превью — сама картинка, не ytimg');
  assert.equal(result.item.videoUrl, null);
  assert.equal(result.item.packName, 'Жопки');
  // startNext поставил 2-минутный таймер ожидания плеера — закрываем его,
  // иначе process не выйдет и node --test упадёт по таймауту.
  queue.finish(ctx, item.id, 'done');
});

test('EventSub-выкуп пачки определяется до музыкальной награды', () => {
  const p = packs.upsert('packs-routing', { name: 'Поцелуи', rewardTitle: 'Поцелуй' });
  const found = rewards.findRandomPack('packs-routing', { reward: { id: 'new-id', title: 'поцелуй' } });
  assert.equal(found.id, p.id);
  assert.equal(rewards.findRandomPack('packs-routing', { reward: { id: '', title: 'Заказать музыку' } }), null);
});
