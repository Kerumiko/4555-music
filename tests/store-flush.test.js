// Завершение процесса с сохраняю: если состояние изменилось, пока PUT уже
// в пути, flush() должен дождаться его и записать финальный снимок.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

test('flush сохраняет изменения, сделанные во время уже идущей записи KV', () => {
  const stateFile = path.join(os.tmpdir(), `4555-flush-${process.pid}-${Date.now()}.json`);
  const script = [
    "const store = require('./lib/store-cloud');",
    'const puts = [];',
    'global.fetch = async (url, opts) => {',
    "  if (opts.method === 'PUT') {",
    '    const body = JSON.parse(opts.body);',
    '    puts.push(body.users && body.users.users);',
    '    if (puts.length === 1) await new Promise(r => setTimeout(r, 30));',
    '  }',
    '  return { ok: true, status: 200 };',
    '};',
    "store.set('users', { users: ['old'] });",
    '// Первый flush запускает PUT; пока он идёт, состояние меняется.',
    'const first = store.flush();',
    "store.set('users', { users: ['new'] });",
    '// Второй flush (как shutdown) должен дождаться первого и записать финал.',
    'const second = store.flush();',
    'Promise.all([first, second]).then(() => process.stdout.write(JSON.stringify(puts)));'
  ].join('\n');
  try {
    const out = execFileSync(process.execPath, ['-e', script], {
      cwd: ROOT,
      env: {
        ...process.env,
        STATE_URL: 'https://example.invalid/state',
        STATE_KEY: 'test-only',
        STATE_FILE: stateFile,
        USE_LOCAL_STATE: ''
      },
      encoding: 'utf8',
      timeout: 15000
    });
    assert.deepEqual(JSON.parse(out), [['old'], ['new']]);
  } finally {
    try { fs.rmSync(stateFile, { force: true }); } catch {}
  }
});
