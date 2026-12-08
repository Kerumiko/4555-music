'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assets = require('../lib/assets.cjs');

test('asset version is a content hash, not a manually bumped constant', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '4555-hash-'));
  const a = path.join(dir, 'a.js');
  const b = path.join(dir, 'b.css');
  fs.writeFileSync(a, 'const a = 1;');
  fs.writeFileSync(b, 'body { color: red; }');
  const first = assets.hashFiles([a, b]);
  assert.match(first, /^[a-f0-9]{12}$/);
  assert.equal(first, assets.hashFiles([b, a]), 'order must not matter');
  fs.writeFileSync(a, 'const a = 2;');
  assert.notEqual(assets.hashFiles([a, b]), first, 'changed content must change version');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('served HTML has no version placeholder', () => {
  const v = assets.version();
  assert.match(v, /^[a-f0-9]{12}$/);
  for (const name of ['app.html', 'order.html', 'player.html', 'welcome.html']) {
    const html = assets.html(name);
    assert.ok(!html.includes('__ASSET_VERSION__'), name + ' still has a placeholder');
    assert.ok(html.includes('?v=' + v), name + ' has the wrong version');
  }
});
