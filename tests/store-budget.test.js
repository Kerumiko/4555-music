'use strict';
// Бесплатный Cloudflare KV даёт 1000 записей в сутки на аккаунт. Раньше
// состояние писалось каждые 15 секунд и выедало лимит: после этого PUT
// падал с 429, а любой рестарт поднимал устаревший снимок (панель
// «замирала»). Эти тесты держат два правила: успешные записи редкие и
// пачкаются, а 429 не долбится повторами до полуночи UTC.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function runStore(status) {
  const script = `
    const http = require('node:http');
    let puts = 0;
    let firstPut;
    const gotPut = new Promise(r => { firstPut = r; });
    const srv = http.createServer((req, res) => {
      if (req.method === 'PUT') { puts++; firstPut(); }
      res.writeHead(${status}, { 'content-type': 'application/json' });
      res.end(${status === 429 ? `'{"errors":[{"code":10048}]}'` : `'{"ok":true}'`});
    });
    srv.listen(0, '127.0.0.1', () => {
      process.env.STATE_URL = 'http://127.0.0.1:' + srv.address().port + '/state';
      process.env.STATE_KEY = 'test-key';
      const store = require('./lib/store-cloud');
      store.set('queues', { items: [1] });
      setTimeout(() => store.set('queues', { items: [1, 2] }), 120);
      let done = false;
      const report = () => {
        if (done) return;
        done = true;
        console.log(JSON.stringify({ puts, diag: store.diagnostics() }));
        srv.close();
      };
      gotPut.then(() => setTimeout(report, 350));
      setTimeout(report, 3000); // таймер-страховка, если запрос не ушёл
    });
  `;
  const out = execFileSync(process.execPath, ['-e', script], {
    cwd: ROOT,
    env: {
      ...process.env,
      STATE_FILE: '',
      USE_LOCAL_STATE: '',
      STATE_SAVE_MS: '20',
      STATE_URGENT_MS: '20',
      STATE_URGENT_MAX: '5',
      STATE_DAILY_MAX: '100'
    },
    encoding: 'utf8'
  });
  return JSON.parse(out.trim().split(/\r?\n/).pop());
}

test('успешные сохранения проходят и учитываются в дневном бюджете', () => {
  const { puts, diag } = runStore(200);
  assert.ok(puts >= 1, 'хотя бы одно изменение должно сохраниться');
  assert.equal(diag.writesToday, puts, 'счётчик записей совпадает с числом PUT');
  assert.ok(diag.lastSavedAt > 0);
  assert.equal(diag.fails, 0);
});

test('429 от KV не повторяется и не сжигает запросы до полуночи UTC', () => {
  const { puts, diag } = runStore(429);
  assert.equal(puts, 1, 'после лимита должна быть ровно одна попытка, было ' + puts);
  assert.ok(diag.quotaUntil > Date.now(), 'запись отложена до сброса квоты');
  assert.match(diag.lastError, /лимит/i);
  assert.equal(diag.dirty, true, 'несохранённое состояние остаётся в памяти');
});
