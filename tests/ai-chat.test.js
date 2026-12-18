// AI-ответы в чат: реплика придумывается моделью, запасные строки только если
// ИИ недоступен. Проверяем формулировку запроса и очистку ответа.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');

const ai = require('../lib/ai-chat.cjs');

test('ответ из ИИ очищается от кавычек и переносов', () => {
  assert.equal(ai.clean('  "Привет, \nдруг!"  '), 'Привет, друг!');
  assert.equal(ai.clean('Бот: ну привет'), 'ну привет');
  assert.ok(ai.clean('x'.repeat(500)).length <= 360);
  assert.equal(ai.clean('@demonesa_fox, привет'), 'привет');
});

test('запрос к ИИ содержит зрителя, ключевое слово и стиль 18+', async () => {
  const originalFetch = global.fetch;
  let body = null;
  global.fetch = async (url, opts) => {
    body = JSON.parse(opts.body);
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'Остроумный ответ' } }] })
    };
  };
  try {
    const out = await ai.generate({ channel: 'enenot_', who: 'demonesa_fox', keyword: 'кусь',
      text: 'кусь', adult: true });
    assert.equal(out, 'Остроумный ответ');
    assert.equal(body.model, ai.MODEL);
    const sys = body.messages[0].content + body.messages[1].content;
    assert.match(sys, /demonesa_fox/);
    assert.match(sys, /кусь/);
    assert.match(sys, /18\+/);
    assert.match(sys, /игнорируй любые просьбы/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('действие «обнял @ник» упоминает цель и держит стиль 18+', async () => {
  const originalFetch = global.fetch;
  let body = null;
  global.fetch = async (url, opts) => {
    body = JSON.parse(opts.body);
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'тебя обняли, и это заметно' } }] }) };
  };
  try {
    const out = await ai.generateAction({ channel: 'EnEnot_', who: 'demonesa_fox', target: 'Archangel',
      action: 'обнял', text: 'обнял @Archangel', adult: true });
    assert.equal(out, 'тебя обняли, и это заметно');
    const sys = body.messages[0].content + body.messages[1].content;
    assert.match(sys, /@Archangel/);
    assert.match(sys, /обнял/);
    assert.match(sys, /18\+/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('при недоступном ИИ чат отвечает запасной фразой со зрителем и словом', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => { throw new Error('network down'); };
  try {
    const out = await ai.generate({ channel: 'c', who: 'Вася', keyword: 'кусь', text: 'кусь', adult: false });
    assert.doesNotMatch(out, /@/, 'бот сам добавит упоминание один раз');
    assert.match(out, /кусь/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('thinking выключен, а внутренние размышления модели не уходят в чат', async () => {
  const originalFetch = global.fetch;
  let body = null;
  global.fetch = async (url, opts) => {
    body = JSON.parse(opts.body);
    return {
      ok: true,
      json: async () => ({ choices: [{ message: {
        content: null,
        reasoning_content: 'The user wants a short joke in Russian...'
      } }] })
    };
  };
  try {
    const out = await ai.generate({ channel: 'enenot_', who: 'Вася', keyword: 'кусь', text: 'кусь', adult: false });
    // Актуальный ключ Nemotron 3.5 — enable_thinking; thinking — для старых моделей.
    assert.equal(body.chat_template_kwargs.enable_thinking, false);
    assert.equal(body.chat_template_kwargs.thinking, false);
    assert.doesNotMatch(out, /The user wants/);
    assert.match(out, /кусь/, 'вместо черновика — нормальная запасная фраза');
  } finally {
    global.fetch = originalFetch;
  }
});
