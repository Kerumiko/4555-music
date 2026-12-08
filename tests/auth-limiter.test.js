'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LoginLimiter, createStoreBackend } = require('../lib/login-limiter');

function tempFile() {
  return path.join(os.tmpdir(), `4555-login-limit-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
}

test('login failures persist across limiter restarts', t => {
  const file = tempFile();
  t.after(() => { try { fs.unlinkSync(file); } catch {} });
  const options = { file, maxPerAccount: 2, maxPerIp: 5, windowMs: 900_000 };
  const first = new LoginLimiter(options);
  assert.equal(first.isBlocked('192.0.2.1', 'Alice'), false);
  first.recordFailure('192.0.2.1', 'Alice');
  first.recordFailure('192.0.2.1', 'Alice');

  const afterRestart = new LoginLimiter(options);
  assert.equal(afterRestart.isBlocked('192.0.2.1', 'Alice'), true);
});

test('changing usernames does not bypass the per-IP limit', t => {
  const file = tempFile();
  t.after(() => { try { fs.unlinkSync(file); } catch {} });
  const limiter = new LoginLimiter({ file, maxPerAccount: 10, maxPerIp: 2, windowMs: 900_000 });
  limiter.recordFailure('192.0.2.2', 'guess-one');
  limiter.recordFailure('192.0.2.2', 'guess-two');
  assert.equal(limiter.isBlocked('192.0.2.2', 'guess-three'), true);
});

test('account lockout is shared across client IPs (OWASP)', t => {
  const file = tempFile();
  t.after(() => { try { fs.unlinkSync(file); } catch {} });
  const limiter = new LoginLimiter({ file, maxPerAccount: 1, maxPerIp: 50, windowMs: 900_000 });
  limiter.recordFailure('192.0.2.10', 'shared-account');
  assert.equal(limiter.isBlocked('192.0.2.11', 'shared-account'), true,
    'attacker must not bypass the account counter by changing IP');
});

test('limiter survives restarts with cloud store and writes no local file', t => {
  const file = tempFile();
  t.after(() => { try { fs.unlinkSync(file); } catch {} });
  let saved = null;
  const store = {
    get: () => saved,
    set: (key, value) => { assert.equal(key, 'authLimits'); saved = value; }
  };
  const options = { file, backend: createStoreBackend(store), maxPerAccount: 1, maxPerIp: 5, windowMs: 900_000 };
  const first = new LoginLimiter(options);
  first.recordFailure('198.51.100.1', 'bob');
  assert.equal(saved.version, 1);

  const afterRestart = new LoginLimiter(options);
  assert.equal(afterRestart.isBlocked('198.51.100.1', 'bob'), true);
  assert.equal(fs.existsSync(file), false);
});

test('corrupted cloud state cannot lock everyone out', () => {
  const store = { get: () => ({ nope: true }), set: () => {} };
  const limiter = new LoginLimiter({ backend: createStoreBackend(store), maxPerAccount: 1 });
  assert.equal(limiter.isBlocked('203.0.113.1', 'anyone'), false);
});

test('expired failures no longer block login', t => {
  const file = tempFile();
  t.after(() => { try { fs.unlinkSync(file); } catch {} });
  let now = 1_000_000;
  const limiter = new LoginLimiter({
    file, maxPerAccount: 1, maxPerIp: 1, windowMs: 1_000, now: () => now
  });
  limiter.recordFailure('192.0.2.3', 'user');
  now += 1_001;
  assert.equal(limiter.isBlocked('192.0.2.3', 'user'), false);
});
