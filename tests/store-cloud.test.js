'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

test('production cloud storage never writes OAuth state to local disk', () => {
  const script = [
    "const fs = require('node:fs');",
    'let writes = 0;',
    'fs.writeFileSync = () => { writes++; };',
    "const store = require('./lib/store-cloud');",
    "store.set('users', { users: [], sessions: [] });",
    'process.stdout.write(String(writes));'
  ].join('\n');
  const output = execFileSync(process.execPath, ['-e', script], {
    cwd: ROOT,
    env: {
      ...process.env,
      STATE_URL: 'https://example.invalid/state',
      STATE_KEY: 'test-only',
      STATE_FILE: '',
      USE_LOCAL_STATE: ''
    },
    encoding: 'utf8'
  });

  assert.equal(output, '0', 'production mode should not write local state snapshots');
});
