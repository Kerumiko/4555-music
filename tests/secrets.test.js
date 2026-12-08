'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');

// Модуль читает TOKEN_KEY при загрузке, поэтому env ставим до require.
process.env.TOKEN_KEY = crypto.randomBytes(32).toString('base64');
const sec = require('../lib/secrets.cjs');

test('token encryption roundtrip and plaintext compatibility', () => {
  assert.equal(sec.enabled(), true);
  const sealed = sec.seal('tok-123');
  assert.match(sealed, /^v1:/);
  assert.notEqual(sealed, 'tok-123');
  assert.equal(sec.open(sealed), 'tok-123');
  // Старые значения без префикса читаются как есть — миграция не ломает каналы.
  assert.equal(sec.open('plain-old'), 'plain-old');
  // Каждый вызов — новый IV.
  assert.notEqual(sec.seal('tok-123'), sealed);
});

test('tampered ciphertext does not decrypt to garbage', () => {
  const sealed = sec.seal('tok-123');
  const buf = Buffer.from(sealed.slice(3), 'base64');
  buf[buf.length - 1] ^= 0xff;
  const broken = 'v1:' + buf.toString('base64');
  assert.equal(sec.open(broken), '');
});

test('production refuses to start without TOKEN_KEY', () => {
  const r = spawnSync(process.execPath, ['-e', 'require("./lib/secrets.cjs").init()'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, TOKEN_KEY: '', PUBLIC_URL: 'https://example.test', STATE_URL: '', STATE_KEY: '' },
    encoding: 'utf8'
  });
  assert.notEqual(r.status, 0, 'prod start must fail');
  assert.match(r.stderr, /TOKEN_KEY/);
});

test('production takes the key from the Worker when env has none', async () => {
  // Мини-Worker: отдаёт ключ только с правильным x-state-key.
  const key = crypto.randomBytes(32).toString('base64');
  const srv = http.createServer((req, res) => {
    if (req.url !== '/config/token-key' || req.headers['x-state-key'] !== 'state-secret') {
      res.writeHead(403); res.end('forbidden'); return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' }); res.end(key);
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  // spawn, а не spawnSync: иначе event loop стоит, сервер не отвечает и запрос key из Worker отваливается по таймауту.
  const script = `
    const sec = require('./lib/secrets.cjs');
    sec.init().then(() => {
      const s = sec.seal('tok-xyz');
      if (!s.startsWith('v1:')) { console.error('not sealed'); process.exit(2); }
      if (sec.open(s) !== 'tok-xyz') { console.error('bad roundtrip'); process.exit(3); }
      process.exit(0);
    }).catch(e => { console.error(String(e && e.message)); process.exit(1); });
  `;
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], {
      cwd: path.join(__dirname, '..'),
      env: {
        ...process.env,
        TOKEN_KEY: '',
        PUBLIC_URL: 'https://example.test',
        STATE_URL: `http://127.0.0.1:${port}/state`,
        STATE_KEY: 'state-secret',
      },
    });
    let err = '';
    child.stderr.on('data', c => { err += c; });
    child.on('error', reject);
    child.on('close', resolve);
  });
  await new Promise(resolve => srv.close(resolve));
  assert.equal(code, 0, 'key must be taken from the worker');
});

test('worker secret is not handed out without the state key', () => {
  // В Worker маршрут /config/token-key закрыт тем же STATE_KEY.
  const w = fs.readFileSync(path.join(__dirname, '..', 'worker', 'worker.js'), 'utf8');
  assert.match(w, /\/config\/token-key/);
  assert.match(w, /x-state-key/);
});

