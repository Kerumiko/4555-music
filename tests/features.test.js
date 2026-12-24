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

test('мини-игры: факт, шар, рулетка и викторина', () => {
  const games = require('../lib/chat-games.cjs');
  assert.ok(games.fact().length > 10);
  assert.ok(games.eightBall().length > 1);
  assert.equal(games.roulette(100, () => 0.1).win, true);
  assert.equal(games.roulette(100, () => 0.9).win, false);
  assert.equal(games.roulette(100, () => 0.1).payout, 200);
  const quiz = games.newQuiz();
  assert.ok(quiz.q.length > 3 && quiz.answers.length > 0);
  assert.equal(games.quizAnswerOk(quiz, quiz.answers[0].toUpperCase()), true);
  assert.equal(games.quizAnswerOk(quiz, 'неправильный ответ'), false);
});

test('сезонные рамки: файлы на месте и доступны в настройках', () => {
  const pf = require('../lib/player-frame.cjs');
  for (const id of ['spring', 'summer', 'autumn', 'winter', 'halloween', 'birthday']) {
    assert.ok(pf.BUILTIN[id], `рамка ${id} в BUILTIN`);
    assert.equal(pf.normalizeFrame(id), id);
    const file = path.join(ROOT, 'public', pf.BUILTIN[id]);
    assert.ok(fs.existsSync(file), `файл рамки ${id} существует`);
  }
  const html = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  assert.match(html, /value="halloween"/);
});

test('оповещения по умолчанию включены, TTS и шаблон работают', async () => {
  const q = require('../lib/queue.js');
  store.load();
  const s = q.settingsFor('alertsChan');
  assert.equal(s.alertsEnabled, true, 'алерты включены по умолчанию');
  s.alertText = 'Спасибо за {text}';
  const ok = await q.pushAlert('alertsChan', 'подписку', { useTemplate: true });
  assert.equal(ok, true);
  const list = store.get('alerts', []);
  const last = list.filter(x => x.channelId === 'alertsChan').slice(-1)[0];
  assert.equal(last && last.text, 'Спасибо за подписку');
  await q.pushAlert('alertsChan', 'привет', { tts: true, banner: false });
  const tts = store.get('alerts', []).filter(x => x.channelId === 'alertsChan').slice(-1)[0];
  assert.equal(tts.tts, true);
  assert.equal(tts.banner, false);
  assert.equal(await q.notifyDiscord('alertsChan', 'test'), false);
});

test('новые фичи подключены в чат-боте: модерация, таймеры, EventSub-алерты', () => {
  const t = fs.readFileSync(path.join(ROOT, 'lib', 'twitch-rewards.js'), 'utf8');
  assert.match(t, /queue\.approvePending/, 'одобрение из чата');
  assert.match(t, /queue\.rejectPending/, 'отклонение из чата');
  assert.match(t, /startTimers/, 'таймеры чата запускаются');
  assert.match(t, /channel\.follow/, 'алерт фолловера');
  assert.match(t, /channel\.subscribe/, 'алерт подписки');
  assert.match(t, /channel\.cheer/, 'алерт битов');
  assert.match(t, /channel\.raid/, 'алерт рейда');
  assert.match(t, /stream\.online/, 'уведомление о начале стрима');
  assert.match(t, /games\.roulette/, 'рулетка в чате');
  assert.match(t, /games\.newQuiz/, 'викторина в чате');
  assert.match(t, /ttsReadChat/, 'TTS сообщений зрителей');
  assert.doesNotMatch(t, /api\(channelKey, '\/api\/alerts\/push'/, 'TTS не ходит в Twitch API');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  assert.match(html, /id="setTtsReadChat"/);
  assert.match(html, /id="streamSummary"/);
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
