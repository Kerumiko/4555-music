// Профиль кабинета: бот должен работать у ЛЮБОГО стримера без настройки.
//
// Проверяем ровно то, что обещано: одинаковый код, разные кабинеты, разные
// рабочие лимиты — и при этом защита от бана не ослабляется никогда.
const test = require('node:test');
const assert = require('node:assert');
const profile = require('../lib/profile');

test('музыкальному каналу разрешён длинный трек, игровому — нет', () => {
  const music = profile.build('k', {}, { category: 'Music', viewers: 15 });
  const game = profile.build('k', {}, { category: 'Fortnite', viewers: 15 });
  assert.ok(music.maxDurationSec > game.maxDurationSec,
    `music=${music.maxDurationSec} game=${game.maxDurationSec}`);
  // Регрессия: GAME_CATS искал слово «game», а в названиях игр его нет —
  // «Fortnite» получал базовые 15 минут вместо игровых 10.
  assert.equal(game.maxDurationSec, 600, 'любая не-музыкальная категория — игровой лимит');
});

test('«Just Chatting» не считается музыкальной категорией', () => {
  // Регрессия: в MUSIC_CATS стоял «just chatting» и категория получала
  // музыкальный лимит 15 минут.
  const jc = profile.build('k', {}, { category: 'Just Chatting', viewers: 10 });
  const music = profile.build('k', {}, { category: 'Music', viewers: 10 });
  assert.ok(jc.maxDurationSec < music.maxDurationSec);
});

test('на переполненном канале лимиты жёстче', () => {
  const small = profile.build('k', {}, { category: 'Music', viewers: 5 });
  const big = profile.build('k', {}, { category: 'Music', viewers: 800 });
  assert.ok(big.maxPerUser <= small.maxPerUser);
  assert.ok(big.cooldownSec > small.cooldownSec);
  assert.ok(big.maxDurationSec <= small.maxDurationSec);
});

test('порог скипа достижим на маленьком канале', () => {
  // «5 голосов» на канале с 4 зрителями = скип невозможен.
  const r = profile.build('k', {}, { category: 'Music', viewers: 4 });
  assert.ok(r.voteSkipNeed <= 4, `порог ${r.voteSkipNeed} при 4 зрителях`);
  assert.ok(r.voteSkipNeed >= 2, 'порог не должен быть 0/1');
});

test('пустой кабинет получает рабочие дефолты, а не нули', () => {
  // Новичок подключился, данных о канале ещё нет. Ноль здесь означал бы
  // «лимитов нет» — то есть полное отсутствие защиты.
  const r = profile.build('k', {}, {});
  assert.ok(r.maxDurationSec > 0);
  assert.ok(r.maxPerUser > 0);
  assert.ok(r.voteSkipNeed > 0);
  assert.equal(r.requireModeration, true);
});

test('ручная настройка стримера побеждает расчёт', () => {
  const r = profile.build('k', { maxDurationSec: 120 }, { category: 'Music' });
  assert.equal(r.maxDurationSec, 120);
  assert.equal(r.sources.maxDurationSec, 'user');
});

test('профиль не может выключить модерацию', () => {
  // Ослабить защиту может только явная настройка стримера, не профиль.
  const r = profile.build('k', { requireModeration: false }, { category: 'Music' });
  assert.equal(r.requireModeration, false);
  // А если стример ничего не выключал — модерация включена.
  assert.equal(profile.build('k', {}, {}).requireModeration, true);
});

test('партнёр и строгий язык дают строгую модерацию', () => {
  assert.equal(profile.build('k', {}, { category: 'Music', isPartner: true }).strictness, 'strict');
  assert.equal(profile.build('k', {}, { category: 'Music', language: 'ru' }).strictness, 'strict');
  assert.equal(profile.build('k', {}, { category: 'Music', language: 'en' }).strictness, 'normal');
});

test('каждое решение объяснено — видно, почему так', () => {
  const r = profile.build('k', {}, { category: 'Music', viewers: 300, language: 'ru' });
  assert.ok(r.why.length >= 2, `мало объяснений: ${JSON.stringify(r.why)}`);
});

test('значения всегда в безопасных границах', () => {
  const r = profile.build('k', { maxDurationSec: 999999, maxPerUser: -5 }, {});
  assert.ok(r.maxDurationSec <= 4 * 3600);
  assert.ok(r.maxPerUser >= 0);
});

test('0 = «без лимита» сохраняется, а не превращается в 30 секунд', () => {
  // В UI написано «0 = без лимита»; нижняя граница clamp(30) резала трек.
  const r = profile.build('k', { maxDurationSec: 0 }, { category: 'Music' });
  assert.equal(r.maxDurationSec, 0);
  assert.equal(r.sources.maxDurationSec, 'user');
});

test('долитые дефолты не считаются ручной настройкой — авто-профиль работает', () => {
  // settingsFor() доливает дефолты в usettings. Без явного списка profile
  // видел бы в них выбор стримера и авто-подстройка не включалась бы никогда.
  const defaults = { maxDurationSec: 1200, maxPerUser: 3, cooldownSec: 10, voteSkipNeed: 5 };
  const auto = profile.build('k', defaults, { category: 'Fortnite', viewers: 5 }, {});
  assert.equal(auto.sources.maxDurationSec, 'auto');
  assert.equal(auto.maxDurationSec, 600);
  assert.equal(auto.cooldownSec, 5);

  // Явно выставленный лимит побеждает, остальные остаются авто.
  const mixed = profile.build('k', { ...defaults, maxDurationSec: 450 },
    { category: 'Fortnite', viewers: 5 }, { maxDurationSec: true });
  assert.equal(mixed.maxDurationSec, 450);
  assert.equal(mixed.sources.maxDurationSec, 'user');
  assert.equal(mixed.sources.cooldownSec, 'auto');
});
