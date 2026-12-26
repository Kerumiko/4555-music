// Память и кэш фактов ИИ-аватара в Supabase (таблица kv, ключи avatar:*).
// Работает напрямую по REST, минуя Cloudflare Worker (он отдаёт 403),
// и не тормозит бота: при недоступности базы отвечает локальный кэш.
'use strict';
const fs = require('fs');
const path = require('path');

const MEM_MAX = 12;
const FACT_TTL = 24 * 60 * 60e3;
const localMem = new Map();
const localFacts = new Map();

function conf(env = process.env) {
  let url = String(env.SUPABASE_URL || '').replace(/\/$/, '');
  let key = String(env.SUPABASE_SERVICE_ROLE_KEY || '');
  if (!url || !key) {
    try {
      const t = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
      url = url || (t.match(/^\s*SUPABASE_URL\s*=\s*(.+?)\s*$/m)?.[1] || '').replace(/\/$/, '');
      key = key || (t.match(/^\s*SUPABASE_SERVICE_ROLE_KEY\s*=\s*(.+?)\s*$/m)?.[1] || '');
    } catch {}
  }
  return { url, key: key.replace(/^["']|["']$/g, '') };
}
function ready() { const c = conf(); return !!(c.url && c.key); }

async function kvGet(key) {
  const c = conf();
  if (!c.url || !c.key) return null;
  try {
    const r = await fetch(`${c.url}/rest/v1/kv?key=eq.${encodeURIComponent(key)}&select=value`, {
      headers: { apikey: c.key, Authorization: 'Bearer ' + c.key },
      signal: AbortSignal.timeout(2000)
    });
    if (!r.ok) return null;
    const a = await r.json();
    return a && a[0] ? a[0].value : null;
  } catch { return null; }
}
async function kvSet(key, value) {
  const c = conf();
  if (!c.url || !c.key) return false;
  try {
    const r = await fetch(`${c.url}/rest/v1/kv`, {
      method: 'POST',
      headers: { apikey: c.key, Authorization: 'Bearer ' + c.key, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates' },
      body: JSON.stringify({ key, value, exp: 0 }),
      signal: AbortSignal.timeout(2000)
    });
    return r.ok;
  } catch { return false; }
}

async function loadMemory(ukey) {
  const k = 'avatar:mem:' + String(ukey || 'default');
  const val = await kvGet(k);
  if (Array.isArray(val) && val.length) { localMem.set(k, val.slice(-MEM_MAX)); return val.slice(-MEM_MAX); }
  return localMem.get(k) || [];
}
async function saveMemory(ukey, entries) {
  const k = 'avatar:mem:' + String(ukey || 'default');
  const arr = Array.isArray(entries) ? entries.slice(-MEM_MAX) : [];
  localMem.set(k, arr);
  // Запись в фоне: реплика не ждёт сеть.
  kvSet(k, arr).catch(() => {});
}
async function factGet(query) {
  const k = 'avatar:fact:' + String(query || '').toLowerCase().slice(0, 80);
  const hit = localFacts.get(k);
  if (hit && hit.at > Date.now() - FACT_TTL) return hit.value;
  const val = await kvGet(k);
  if (typeof val === 'string' && val) { localFacts.set(k, { at: Date.now(), value: val }); return val; }
  return '';
}
async function factSet(query, value) {
  const k = 'avatar:fact:' + String(query || '').toLowerCase().slice(0, 80);
  if (!value) return;
  localFacts.set(k, { at: Date.now(), value });
  kvSet(k, String(value).slice(0, 600)).catch(() => {});
}

module.exports = { ready, kvGet, kvSet, loadMemory, saveMemory, factGet, factSet, MEM_MAX, FACT_TTL };
