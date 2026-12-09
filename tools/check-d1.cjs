'use strict';
// Показать, когда состояние последний раз попало в D1 (только диагностика).
const fs = require('fs');
const path = require('path');
const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
const m = envFile.match(/^\s*CLOUDFLARE_API_TOKEN\s*=\s*(.+)$/m);
const TOKEN = process.env.CLOUDFLARE_API_TOKEN || (m && m[1].trim()) || '';
const ACC = 'ba4d7abf55e880bfca10519366b8aad5';
const DB = require('./d1.json').databaseId;
const sql = "SELECT id, updated_at, json_extract(data,'$._meta.savedAt') AS savedAt, length(data) AS bytes FROM state";

(async () => {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACC}/d1/database/${DB}/query`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ sql })
  });
  const j = await r.json();
  if (!j.success) { console.error(r.status, JSON.stringify(j.errors)); process.exit(1); }
  console.log('сейчас', new Date().toISOString());
  for (const row of j.result[0].results) {
    console.log('строка', row.id, '| обновлено', row.updated_at,
      '| savedAt', row.savedAt ? new Date(row.savedAt).toISOString() : 'нет',
      '| байт', row.bytes);
  }
})().catch(e => { console.error(e.message); process.exit(1); });
