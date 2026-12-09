'use strict';
// Удалить лишнюю строку без namespace (app) — рабочее состояние лежит в app:home.
const fs = require('fs');
const path = require('path');
const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
const m = envFile.match(/^\s*CLOUDFLARE_API_TOKEN\s*=\s*(.+)$/m);
const TOKEN = process.env.CLOUDFLARE_API_TOKEN || (m && m[1].trim()) || '';
const ACC = 'ba4d7abf55e880bfca10519366b8aad5';
const DB = require('./d1.json').databaseId;

(async () => {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACC}/d1/database/${DB}/query`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ sql: "DELETE FROM state WHERE id = 'app'" })
  });
  const j = await r.json();
  console.log(r.status, j.success ? 'строка app удалена' : JSON.stringify(j.errors));
})().catch(e => { console.error(e.message); process.exit(1); });
