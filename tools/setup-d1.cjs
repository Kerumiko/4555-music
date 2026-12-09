'use strict';
// Создаёт D1-базу для состояния сайта и таблицу state. Токен Cloudflare
// обязан иметь право Account → D1:Edit (и Workers Scripts:Edit для деплоя).
const fs = require('fs');
const path = require('path');

const ACC = 'ba4d7abf55e880bfca10519366b8aad5';
const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
const mToken = envFile.match(/^\s*CLOUDFLARE_API_TOKEN\s*=\s*(.+)$/m);
const TOKEN = process.env.CLOUDFLARE_API_TOKEN || (mToken && mToken[1].trim()) || '';
if (!TOKEN) { console.error('Нет CLOUDFLARE_API_TOKEN'); process.exit(1); }

async function api(method, url, body) {
  const r = await fetch('https://api.cloudflare.com/client/v4' + url, {
    method,
    headers: { authorization: 'Bearer ' + TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

(async () => {
  const list = await api('GET', `/accounts/${ACC}/d1/database`);
  if (!list.json.success) {
    console.error('D1 недоступен: HTTP', list.status, JSON.stringify(list.json.errors || []));
    console.error('Дай токену Cloudflare право Account → D1:Edit и повтори.');
    process.exit(1);
  }
  let db = (list.json.result || []).find(d => d.name === '4555-state');
  if (!db) {
    const created = await api('POST', `/accounts/${ACC}/d1/database`, { name: '4555-state' });
    if (!created.json.success) {
      console.error('Создание D1:', created.status, JSON.stringify(created.json.errors || []));
      process.exit(1);
    }
    db = created.json.result;
    console.log('создана база', db.name);
  }
  const sql = 'CREATE TABLE IF NOT EXISTS state (' +
    'id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL)';
  const q = await api('POST', `/accounts/${ACC}/d1/database/${db.uuid}/query`, { sql });
  if (!q.json.success) {
    console.error('SQL:', q.status, JSON.stringify(q.json.errors || []));
    process.exit(1);
  }
  fs.writeFileSync(path.join(__dirname, 'd1.json'), JSON.stringify({ databaseId: db.uuid }, null, 2) + '\n');
  console.log('D1 готова, database_id =', db.uuid, '(сохранён в tools/d1.json)');
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
