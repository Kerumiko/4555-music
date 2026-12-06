'use strict';
// Быстрые smoke-проверки: синтаксис, CSP-совместимость разметки и отсутствие
// захардкоженных секретов в исходниках. Реальный интеграционный прогон требует
// живых учёток Twitch/Cloudflare и поэтому здесь не запускается.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const jsFiles = [
  'server.js',
  ...fs.readdirSync(path.join(ROOT, 'lib')).filter(f => f.endsWith('.js')).map(f => 'lib/' + f),
  ...fs.readdirSync(path.join(ROOT, 'tools')).filter(f => f.endsWith('.cjs')).map(f => 'tools/' + f),
  ...fs.readdirSync(path.join(ROOT, 'public/js')).filter(f => f.endsWith('.js')).map(f => 'public/js/' + f)
];

test('all JavaScript files parse', () => {
  for (const rel of jsFiles) {
    execFileSync(process.execPath, ['--check', path.join(ROOT, rel)], { stdio: 'pipe' });
  }
});

test('no inline scripts or event handlers in HTML', () => {
  const pages = ['welcome.html', 'app.html', 'player.html', 'order.html'];
  for (const page of pages) {
    const html = fs.readFileSync(path.join(ROOT, 'public', page), 'utf8');
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i, `${page}: inline script`);
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${page}: inline event handler`);
    assert.doesNotMatch(html, /javascript:/i, `${page}: javascript: URL`);
  }
});

test('no known hardcoded secret markers in tracked sources', () => {
  const sources = ['server.js', 'render.yaml', 'tools/ping.cjs', 'lib/store-cloud.js'];
  for (const rel of sources) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(text, /4555-state-[0-9a-f]{8}/i, `${rel}: state key`);
    assert.doesNotMatch(text, /cfat_[A-Za-z0-9]{20,}/i, `${rel}: cloudflare token`);
  }
});

test('external styles and scripts are linked on every page', () => {
  const pages = ['welcome.html', 'app.html', 'player.html', 'order.html'];
  for (const page of pages) {
    const html = fs.readFileSync(path.join(ROOT, 'public', page), 'utf8');
    assert.match(html, /\/css\/theme\.css/, `${page}: theme.css`);
    assert.match(html, /\/js\/common\.js/, `${page}: common.js`);
  }
});
