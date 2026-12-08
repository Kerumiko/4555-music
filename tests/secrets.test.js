'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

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
  const r = spawnSync(process.execPath, ['-e', 'require("./lib/secrets.cjs")'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, TOKEN_KEY: '', PUBLIC_URL: 'https://example.test' },
    encoding: 'utf8'
  });
  assert.notEqual(r.status, 0, 'prod start must fail');
  assert.match(r.stderr, /TOKEN_KEY/);
});
