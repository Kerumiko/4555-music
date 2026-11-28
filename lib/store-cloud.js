// Состояние в бесплатном Cloudflare KV через наш Worker.
// Render free не имеет диска — без этого пользователи и очередь теряются
// при каждом деплое/перезапуске.
const URL_STATE = process.env.STATE_URL || 'https://my-site.erikassov00.workers.dev/state';
const KEY = process.env.STATE_KEY || '4555-state-8f3a21c7';

let cache = null;
let timer = null;

async function load() {
  if (cache) return cache;
  try {
    const r = await fetch(URL_STATE, { headers: { 'x-state-key': KEY }, cache: 'no-store' });
    cache = r.ok ? await r.json() : {};
  } catch (e) {
    console.error('[store] load:', e.message);
    cache = {};
  }
  if (!cache || typeof cache !== 'object') cache = {};
  return cache;
}

function get(section, fallback) {
  const v = cache && cache[section];
  return v === undefined || v === null ? fallback : v;
}

function set(section, value) {
  if (!cache) cache = {};
  cache[section] = value;
  clearTimeout(timer);
  timer = setTimeout(() => {
    fetch(URL_STATE, {
      method: 'PUT',
      headers: { 'x-state-key': KEY, 'content-type': 'application/json' },
      body: JSON.stringify(cache)
    }).catch(e => console.error('[store] save:', e.message));
  }, 300);
}

//earing: call before dumping state to make sure pending writes are sent.
function flush() {
  clearTimeout(timer);
  return fetch(URL_STATE, {
    method: 'PUT',
    headers: { 'x-state-key': KEY, 'content-type': 'application/json' },
    body: JSON.stringify(cache || {})
  }).catch(e => console.error('[store] flush:', e.message));
}

module.exports = { load, get, set, flush };
