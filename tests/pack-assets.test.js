// Ассеты пачек: файл проверяется по содержимому, а не по "расширению" из
// браузера, и сохраняется в отдельном KV-пространстве со стабильным адресом.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.STATE_URL = 'https://state.example.invalid/state';
process.env.STATE_KEY = 'test-key';
process.env.STATE_NS = '';
process.env.SUPABASE_URL = '';
process.env.SUPABASE_SERVICE_ROLE_KEY = '';

const fs = require('../lib/frame-storage.cjs');

test('validateAsset не верит расширению и принимает только реальные медиа', () => {
  assert.match(fs.validateAsset(Buffer.from('<html>alert(1)</html>'), 'image/png').error, /Расширение|распознать/);
  assert.equal(fs.validateAsset(Buffer.from('GIF89a' + '0'.repeat(20)), 'image/gif').ext, 'gif');
  assert.equal(fs.validateAsset(Buffer.from('ID3' + '0'.repeat(20)), 'audio/mpeg').ext, 'mp3');
  assert.equal(fs.validateAsset(Buffer.from('\x00\x00\x00\x18ftypmp42' + '0'.repeat(20)), 'video/mp4').ext, 'mp4');
  assert.match(fs.validateAsset(Buffer.from('hello'), 'audio/mpeg').error, /не совпадает/);
  assert.match(fs.validateAsset(Buffer.alloc(fs.MAX_ASSET_BYTES + 1), 'audio/mpeg').error, /8 МБ/);
});

test('uploadAsset пишет base64 в namespace p и отдаёт постоянный адрес', async () => {
  const calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, text: async () => '{"ok":true}' };
  };
  try {
    const buf = Buffer.from('GIF89a' + '0'.repeat(32));
    const out = await fs.uploadAsset({ userId: 'u1', buffer: buf, mime: 'image/gif' });
    assert.match(out.url, /^\/packs\/custom\/[a-f0-9]{64}\.gif$/);
    assert.equal(calls.length, 1);
    assert.match(calls[0].opts.headers['x-state-ns'], /^p[a-f0-9]{30}$/);
    assert.equal(calls[0].opts.body, buf.toString('base64'));
    assert.equal(fs.mimeForExt('mp3'), 'audio/mpeg');
    assert.equal(fs.mimeForExt('webm'), 'video/webm');
  } finally {
    global.fetch = realFetch;
  }
});
