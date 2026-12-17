'use strict';
// Эхо собственных сообщений бота в чате: Twitch присылает их как сообщения
// канала, и ответ бота с «кусь» не должен запускать второй ответ.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const tr = require('../lib/twitch-rewards.js');
const { normChat, rememberBotText, isOwnBotEcho } = tr._botEcho;

test('нормализация текста убирает невидимую метку, регистр и лишние пробелы', () => {
  assert.equal(normChat('\u200B@Vasya  Кусь-кусь!'), '@vasya кусь-кусь!');
});

test('эхо своего сообщения от канала распознаётся, чужое сообщение — нет', () => {
  const key = 'echo-test-' + Math.random().toString(36).slice(2);
  rememberBotText(key, '\u200B@Vasya Кусь-кусь! 🦦');
  // Twitch вырезал метку — текст всё равно совпадает.
  assert.equal(isOwnBotEcho(key, '@Vasya Кусь-кусь! 🦦', true), true);
  // Другой текст от зрителя не считается эхом.
  assert.equal(isOwnBotEcho(key, 'кусь', false), false);
});

test('сообщение канала в первые секунды после ответа бота тоже считается эхом', () => {
  const key = 'echo-test-' + Math.random().toString(36).slice(2);
  rememberBotText(key, 'какой-то ответ');
  assert.equal(isOwnBotEcho(key, 'кусь', true), true, 'канал не должен отвечать сам себе');
  assert.equal(isOwnBotEcho(key, 'кусь', false), false, 'зритель получает ответ как обычно');
});
