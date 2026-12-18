// Авто-профиль кабинета на реальном модуле очереди: дефолты, долитые
// settingsFor(), не должны выглядеть ручной настройкой, а данные канала
// (категория/онлайн) должны реально менять рабочие лимиты.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

const STATE_FILE = path.join(os.tmpdir(), `4555-profile-auto-${process.pid}-${Date.now()}.json`);
process.env.STATE_FILE = STATE_FILE;
process.env.USE_LOCAL_STATE = '1';
process.env.STATE_URL = '';
process.env.STATE_KEY = '';
process.env.DISABLE_TWITCH = '1';

const queueLib = require('../lib/queue');

test('данные канала подстраивают рабочие лимиты у канала с дефолтами', () => {
  const key = 'auto-default-' + Date.now();
  const s = queueLib.settingsFor(key);
  // settingsFor доливает дефолты — раньше из-за этого профиль видел их как ручные.
  assert.equal(s.maxDurationSec, 1200);
  assert.equal(s.cooldownSec, 10);
  queueLib.setChannelInfo(key, { category: 'Fortnite', viewers: 5 });
  const eff = queueLib.effSettings(key);
  assert.equal(eff.maxDurationSec, 600, 'игровая категория → 10 минут');
  assert.equal(eff.cooldownSec, 5, 'мало зрителей → кулдаун 5 с');
  assert.equal(eff.maxPerUser, 5, 'мало зрителей → 5 заказов на зрителя');
  assert.equal(eff.voteSkipNeed, 2, 'порог скипа достижим на 5 зрителях');
  const prof = queueLib.ctxProfile(queueLib.ctxFor(key));
  assert.equal(prof.sources.maxDurationSec, 'auto');
  assert.equal(prof.sources.cooldownSec, 'auto');
  assert.ok(prof.why.length > 0, 'решение должно быть объяснено');
});

test('старое ручное значение (не дефолт) побеждает авто-профиль', () => {
  const key = 'auto-legacy-' + Date.now();
  const s = queueLib.settingsFor(key);
  s.maxDurationSec = 450; // отличается от дефолта 1200 → ручной выбор
  queueLib.setChannelInfo(key, { category: 'Fortnite', viewers: 5 });
  const eff = queueLib.effSettings(key);
  assert.equal(eff.maxDurationSec, 450);
  assert.equal(eff.cooldownSec, 5, 'остальные поля по-прежнему авто');
  const prof = queueLib.ctxProfile(queueLib.ctxFor(key));
  assert.equal(prof.sources.maxDurationSec, 'user');
  assert.equal(prof.sources.cooldownSec, 'auto');
});

test('админское закрепление возвращает 20 минут даже в игровой категории', () => {
  const key = 'auto-pin-' + Date.now();
  const s = queueLib.settingsFor(key);
  s.maxDurationSec = 1200; // как у старого канала енота
  queueLib.setChannelInfo(key, { category: 'WARDOGS', viewers: 3 });
  assert.equal(queueLib.effSettings(key).maxDurationSec, 600,
    'до закрепления авто-профиль режет игровую категорию до 10 мин');

  const pinned = queueLib.pinProfileSettings(key, ['maxDurationSec'], { maxDurationSec: 1200 });
  assert.equal(pinned.ok, true);
  assert.equal(pinned.effective.maxDurationSec, 1200);
  assert.equal(queueLib.effSettings(key).maxDurationSec, 1200);
  const prof = queueLib.ctxProfile(queueLib.ctxFor(key));
  assert.equal(prof.sources.maxDurationSec, 'user');
  assert.equal(prof.sources.cooldownSec, 'auto', 'остальные поля остаются авто');
});
