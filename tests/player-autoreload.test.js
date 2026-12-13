const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const q = fs.readFileSync(path.join(ROOT, 'lib/queue.js'), 'utf8');
const p = fs.readFileSync(path.join(ROOT, 'public/js/player.js'), 'utf8');

test('player state exposes the content-hash asset version', () => {
  assert.match(q, /const assets = require\('\.\/assets\.cjs'\)/, 'queue must know the asset hash');
  assert.match(q, /asset: assets\.version\(\)/, 'state must carry the asset hash');
  assert.match(q, /settings: \{ frameUrl: frameUrl\(ctx\.s\.playerFrame\) \}, asset: s\.asset/, 'HTTP state must forward the hash');
});

test('OBS player reloads itself when a new asset version is deployed', () => {
  assert.match(p, /const ASSET = \(\(\) => \{/, 'player must read its own ?v= hash');
  assert.match(p, /checkAsset\(s\.asset\)/, 'every state must be checked for a new hash');
  assert.match(p, /location\.replace\(u\.toString\(\)\)/, 'new hash must reload the page');
  assert.match(p, /if \(cur\) \{ pendingAsset = serverAsset; return; \}/, 'a playing track must not be cut');
  assert.match(p, /if \(pendingAsset\) reloadForAsset\(pendingAsset\)/, 'pending update must apply between tracks');
  assert.match(p, /if \(pendingAsset && loadedId && loadedId !== t\.id\)/, 'pending update must apply on a track change too');
  assert.match(p, /sessionStorage\.getItem\('assetReload'\) === serverAsset/, 'a cached hash must not loop reloads');
});
