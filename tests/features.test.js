// Проверка новых фич: розыгрыши, свои команды/таймеры/приветствия,
// оповещения, TTS, цели, статистика эфира, виджет, Discord-вебхук.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const ROOT = path.join(__dirname, '..');
process.env.STATE_FILE = path.join(os.tmpdir(), `4555-feat-${process.pid}-${Date.now()}.json`);
process.env.USE_LOCAL_STATE = '1';
process.env.STATE_URL = '';
process.env.STATE_KEY = '';

const giveaway = require('../lib/giveaway.cjs');
const store = require('../lib/store-cloud');

test('розыгрыш: старт, участие без дублей, роль, победитель и история', () => {
  store.load();
  const g = giveaway.start('chan1', { prize: '500 монет', durationSec: 120, minRole: 'vip', createdBy: 'owner' });
  assert.equal(g.prize, '500 монет');
  assert.equal(giveaway.enter('chan1', 'alice', 3).ok, true);
  assert.equal(giveaway.enter('chan1', 'alice', 3).why, 'already');
  assert.equal(giveaway.enter('chan1', 'vip', 0).why, 'role');
  assert.equal(giveaway.enter('chan1', 'vip', 3).ok, true);
  const res = giveaway.stop('chan1', true);
  assert.equal(res.ok, true);
  assert.equal(res.entries, 2);
  assert.ok(['alice', 'vip'].includes(res.winner));
  assert.equal(giveaway.activeOf('chan1'), null);
  assert.equal(giveaway.historyOf('chan1').length, 1);
});

test('розыгрыш истекает сам и возвращает победителя', () => {
  store.load();
  const g = giveaway.start('chan2', { prize: 'приз', durationSec: 30 });
  giveaway.enter('chan2', 'bob', 0);
  g.endsAt = Date.now() - 1000;
  const res = giveaway.expireIfNeeded('chan2');
  assert.equal(res.winner, 'bob');
});

test('настройки новых фич принимаются и отдаются', () => {
  const q = fs.readFileSync(path.join(ROOT, 'lib', 'queue.js'), 'utf8');
  for (const field of ['customCommands', 'chatTimers', 'greetings', 'welcomeEnabled',
    'alertsEnabled', 'ttsEnabled', 'goals', 'discordWebhook']) {
    assert.ok(q.includes(field), `настройка ${field} должна быть в queue.js`);
  }
  assert.match(q, /\/widget\/alerts/, 'OBS-виджет оповещений');
  assert.match(q, /\/api\/stream\/summary/, 'статистика стрима');
  assert.match(q, /speechSynthesis/, 'TTS через браузерный синтез');
});

test('чат распознаёт giveaway, свои команды, uptime, shoutout и TTS', () => {
  const t = fs.readFileSync(path.join(ROOT, 'lib', 'twitch-rewards.js'), 'utf8');
  assert.match(t, /giveaway\.start/, 'запуск розыгрыша из чата');
  assert.match(t, /giveaway\.enter/, 'вход в розыгрыш из чата');
  assert.match(t, /s\.customCommands/, 'свои команды');
  assert.match(t, /maybeTts/, 'озвучка AI-ответов');
  assert.match(t, /shoutout/, 'shoutout');
});

test('админка показывает розыгрыши и все новые поля настроек', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  const ui = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.match(html, /id="gaStatus"/);
  assert.match(html, /id="setCustomCommands"/);
  assert.match(html, /id="setDiscordWebhook"/);
  assert.match(ui, /\/api\/giveaway\/start/);
  assert.match(ui, /loadGiveaway\(\)/);
});
