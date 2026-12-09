'use strict';
// Создаёт таблицы для состояния и сессий через Management API Supabase.
const fs = require('fs');
const path = require('path');
const env = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
const get = n => {
  const m = env.match(new RegExp('^\\s*' + n + '\\s*=\\s*(.+)$', 'm'));
  return process.env[n] || (m ? m[1].trim() : '');
};
const TOKEN = get('SUPABASE_ACCESS_TOKEN');
const REF = get('SUPABASE_PROJECT_REF');
if (!TOKEN || !REF) { console.error('Нужны SUPABASE_ACCESS_TOKEN и SUPABASE_PROJECT_REF'); process.exit(1); }

const statements = [
  'create table if not exists state (id text primary key, data jsonb not null, updated_at timestamptz not null default now())',
  'create table if not exists kv (key text primary key, value jsonb not null, exp bigint)',
  'alter table state enable row level security',
  'alter table kv enable row level security'
];

(async () => {
  for (const sql of statements) {
    const r = await fetch(`https://api.supabase.com/v1/projects/${REF}/database/query`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ query: sql })
    });
    const text = await r.text();
    console.log(r.status, sql.slice(0, 60), '->', text.slice(0, 200));
    if (!r.ok) process.exit(1);
  }
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
