'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('user uploaded SVG responses use a sandboxed CSP', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const route = source.slice(source.indexOf("app.get('/frames/custom/:file'"), source.indexOf('// страницы.'));
  assert.match(route, /if \(\/\^svg\$\/i\.test\(m\[2\]\)\)/);
  assert.match(route, /Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox"/);
});
