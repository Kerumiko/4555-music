'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

test('local watchdog and start script use the unauthenticated health endpoint', () => {
  for (const file of ['tools/watchdog.ps1', 'tools/start-site.ps1']) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.match(source, /\/api\/health/, `${file} must probe health`);
    assert.doesNotMatch(source, /\/api\/queue/, `${file} must not use the authenticated queue API as a health check`);
  }
});
