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

test('при недоступном ИИ чат отвечает запасной фразой со зрителем и словом', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => { throw new Error('network down'); };
  try {
    const out = await ai.generate({ channel: 'c', who: 'Вася', keyword: 'кусь', text: 'кусь', adult: false });
    assert.match(out, /Вася/);
    assert.match(out, /кусь/);
  } finally {
    global.fetch = originalFetch;
  }
});
