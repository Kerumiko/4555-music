'use strict';
// Одноразовый перенос текущего состояния из D1/Worker и сессий из KV в Supabase.
const fs = require('fs');
const path = require('path');
const envText = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
const get = n => {
  const m = envText.match(new RegExp('^\\s*' + n + '\\s*=\\s*(.+)$', 'm'));
  return process.env[n] || (m ? m[1].trim() : '');
};
const STATE_URL = get('STATE_URL');
const STATE_KEY = get('STATE_KEY');
const NS = get('STATE_NS') || 'home';
const SUPA_URL = get('SUPABASE_URL').replace(/\/$/, '');
const SUPA_KEY = get('SUPABASE_SERVICE_ROLE_KEY');
const CF_TOKEN = get('CLOUDFLARE_API_TOKEN');
const CF_ACC = 'ba4d7abf55e880bfca10519366b8aad5';
const KV_NS = '234e1a636ebb4f2a88afb2c5a33c7204';
if (!STATE_URL || !STATE_KEY || !SUPA_URL || !SUPA_KEY) {
  console.error('Не хватает STATE_URL/STATE_KEY или SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY');
  process.exit(1);
}
const headers = { apikey: SUPA_KEY, authorization: 'Bearer ' + SUPA_KEY, 'content-type': 'application/json' };
const upsert = (table, rows) => fetch(`${SUPA_URL}/rest/v1/${table}`, {
  method: 'POST',
  headers: { ...headers, Prefer: 'resolution=merge-duplicates,return=minimal' },
  body: JSON.stringify(rows)
});

(async () => {
  const r = await fetch(STATE_URL, {
    headers: { 'x-state-key': STATE_KEY, 'x-state-ns': NS }, cache: 'no-store'
  });
  if (!r.ok) throw new Error('state GET: HTTP ' + r.status);
  const state = await r.json();
  const id = 'app' + (NS ? ':' + NS : '');
  const s = await upsert('state', [{ id, data: state, updated_at: new Date().toISOString() }]);
  console.log('state:', s.status, 'id=' + id, 'savedAt=' + new Date((state._meta || {}).savedAt || 0).toISOString(),
    'users=' + (((state.users || {}).users) || []).length,
    'queues=' + Object.keys(state.queues || {}).length);
  if (!s.ok) throw new Error('state upsert: ' + (await s.text()).slice(0, 200));

  if (!CF_TOKEN) { console.log('CF token нет — сессии не перенесены'); return; }
  const listUrl = `https://api.cloudflare.com/client/v4/accounts/${CF_ACC}/storage/kv/namespaces/${KV_NS}/keys?per_page=1000`;
  const lr = await fetch(listUrl, { headers: { authorization: 'Bearer ' + CF_TOKEN } });
  const lj = await lr.json();
  if (!lj.success) throw new Error('KV list: HTTP ' + lr.status);
  let done = 0;
  for (const item of (lj.result || [])) {
    const key = item.name;
    if (!/^sess(idx)?:/.test(key)) continue;
    const vr = await fetch(`https://api.cloudflare.com/client/v4/accounts/${CF_ACC}/storage/kv/namespaces/${KV_NS}/values/${encodeURIComponent(key)}`, {
      headers: { authorization: 'Bearer ' + CF_TOKEN }
    });
    if (!vr.ok) continue;
    const text = await vr.text();
    let value;
    try { value = JSON.parse(text); } catch { value = text; }
    const row = { key, value, exp: 0 };
    if (Array.isArray(value)) row.exp = 0;
    const ur = await upsert('kv', [row]);
    if (ur.ok) done++;
  }
  console.log('сессии перенесены:', done);
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
