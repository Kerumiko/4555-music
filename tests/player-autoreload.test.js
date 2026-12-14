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

test('uploaded custom frame URL is accepted by the player', () => {
  // Рамка из панели живёт по адресу /frames/custom/<hash>.<ext>. Плеер обязан
  // её принять, иначе загруженная стримером рамка молча выключается.
  const m = p.match(/const FRAME_PATH = (\/.*?\/);/);
  assert.ok(m, 'player must define FRAME_PATH');
  const re = eval(m[1]);
  const hash = 'a'.repeat(64);
  for (const ok of [
    `/frames/custom/${hash}.png`,
    `/frames/custom/${hash}.webp`,
    '/frames/frame-neon.svg',
    '/frames/raccoon_player_frame_1920x1080.png'
  ]) assert.equal(re.test(ok), true, 'должна приниматься: ' + ok);
  for (const bad of [
    '/frames/custom/../../etc/passwd',
    '/frames/custom/' + hash + '.png?x=1',
    'frames/custom/' + hash + '.png',
    '/frames/',
    'https://evil.example/frames/x.png'
  ]) assert.equal(re.test(bad), false, 'должна отклоняться: ' + bad);
});

test('OBS player reloads itself when a new asset version is deployed', () => {
  assert.match(p, /const ASSET = \(\(\) => \{/, 'player must read its own ?v= hash');
  assert.match(p, /checkAsset\(s\.asset\)/, 'every state must be checked for a new hash');
  assert.match(p, /location\.replace\(u\.toString\(\)\)/, 'new hash must reload the page');
  assert.match(p, /function swapStyles\(serverAsset\)/, 'styles must hot-swap without touching the track');
  assert.match(p, /swapStyles\(serverAsset\);\s*\n\s*\/\/ JS/, 'checkAsset must apply new styles immediately');
  assert.match(p, /if \(cur\) \{ pendingAsset = serverAsset; return; \}/, 'a playing track must not be cut');
  assert.match(p, /if \(pendingAsset\) reloadForAsset\(pendingAsset\)/, 'pending update must apply between tracks');
  assert.match(p, /if \(pendingAsset && loadedId && loadedId !== t\.id\)/, 'pending update must apply on a track change too');
  assert.match(p, /sessionStorage\.getItem\('assetReload'\) === serverAsset/, 'a cached hash must not loop reloads');
});
