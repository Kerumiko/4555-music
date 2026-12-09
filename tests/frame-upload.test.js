'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const storage = require('../lib/frame-storage.cjs');
const { normalizeFrame } = require('../lib/player-frame.cjs');

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 3]);
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 1, 2]);
const gif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
const svg = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>');
const avif = Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.from('ftypavif')]);

test('real image types pass validation', () => {
  assert.equal(storage.validateImage(png, 'image/png').ext, 'png');
  assert.equal(storage.validateImage(jpeg, 'image/jpeg').ext, 'jpg');
  assert.equal(storage.validateImage(gif, 'image/gif').ext, 'gif');
  assert.equal(storage.validateImage(webp, 'image/webp').ext, 'webp');
  assert.equal(storage.validateImage(svg, 'image/svg+xml').ext, 'svg');
  assert.equal(storage.validateImage(avif, 'image/avif').ext, 'avif');
});

test('fake and oversized images are rejected before upload', () => {
  assert.ok(storage.validateImage(Buffer.from('<script>alert(1)</script>'), 'image/png').error);
  assert.ok(storage.validateImage(Buffer.from('<html></html>'), 'image/svg+xml').error);
  assert.ok(storage.validateImage(png, 'image/gif').error);
  assert.ok(storage.validateImage(Buffer.alloc(0), 'image/png').error);
  assert.ok(storage.validateImage(Buffer.alloc(storage.MAX_BYTES + 1), 'image/png').error);
  assert.ok(storage.validateImage(png, 'text/html').error);
});

test('public URL is direct https and never contains the key', () => {
  const keys = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'SUPABASE_FRAME_BUCKET'];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  process.env.SUPABASE_URL = 'https://demo.supabase.co/';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'secret-key';
  process.env.SUPABASE_FRAME_BUCKET = 'frames';
  try {
    assert.equal(storage.enabled(), true);
    const url = storage.publicUrl('user-1/abc.png');
    assert.equal(url, 'https://demo.supabase.co/storage/v1/object/public/frames/user-1/abc.png');
    assert.ok(!url.includes('secret-key'));
    assert.equal(normalizeFrame(url), url, 'uploaded frame must be accepted by the player');
    assert.equal(normalizeFrame(url.replace('https://', 'http://')), null);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('upload stays disabled until Supabase is configured', () => {
  const keys = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY'];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_ANON_KEY;
  try {
    assert.equal(storage.enabled(), false);
    assert.equal(storage.diagnostics().keySet, false);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
