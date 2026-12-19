// Держит источник «4555 — плеер» в OBS на актуальной ссылке канала.
// Ключ плеера берётся с сайта по BOT_KEY, поэтому ротация ключа не ломает OBS.
// Запускается вручную или по задаче Планировщика раз в несколько минут.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');

require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });

const LOG = path.join(__dirname, '..', 'data', 'obs-repoint.log');
const BASE = String(process.env.PUBLIC_URL || '').trim().replace(/\/$/, '');
const BOT_KEY = String(process.env.BOT_KEY || '').trim();
const LOGIN = String(process.env.OBS_PLAYER_LOGIN || process.env.OBS_PLAYER_USER || '').trim();
const LEGACY_KEY = String(process.env.OBS_PLAYER_KEY || '').trim();
const MODE = String(process.env.OBS_PLAYER_MODE || 'video').trim();
const MAX_TRIES = Math.max(1, Number(process.env.OBS_REPOINT_TRIES) || 12);
const sleep = ms => new Promise(r => setTimeout(r, ms));
function log(m) { try { fs.appendFileSync(LOG, new Date().toISOString() + ' ' + m + '\n'); } catch {} }
function mask(url) {
  try {
    const u = new URL(url);
    const k = u.searchParams.get('key') || '';
    if (k) u.searchParams.set('key', k.slice(0, 4) + '…');
    return u.toString();
  } catch { return '(bad url)'; }
}
function withMode(url) {
  const u = new URL(url);
  u.searchParams.set('mode', MODE);
  return u.toString();
}

async function currentUrl() {
  if (LOGIN) {
    if (!BASE || !BOT_KEY) throw new Error('нет PUBLIC_URL или BOT_KEY в .env');
    const r = await fetch(BASE + '/api/admin/player-links', {
      headers: { 'x-bot-key': BOT_KEY }, cache: 'no-store', signal: AbortSignal.timeout(8000)
    });
    if (!r.ok) throw new Error('player-links HTTP ' + r.status);
    const d = await r.json();
    const want = LOGIN.toLowerCase();
    const link = (d.links || []).find(x =>
      String(x.login || '').toLowerCase() === want || String(x.username || '').toLowerCase() === want);
    if (!link || !link.url) throw new Error('канал ' + LOGIN + ' не найден на сайте');
    return withMode(link.url);
  }
  // Старый путь: фиксированный ключ из .env. Работает, но не переживает ротацию.
  if (!BASE || !LEGACY_KEY) throw new Error('задай OBS_PLAYER_LOGIN или OBS_PLAYER_KEY в .env');
  return withMode(`${BASE}/player?key=${encodeURIComponent(LEGACY_KEY)}&obs=1&transparent=1`);
}

function conf() {
  return JSON.parse(fs.readFileSync(path.join(process.env.APPDATA || '', 'obs-studio', 'plugin_config', 'obs-websocket', 'config.json'), 'utf8'));
}
const sha = s => crypto.createHash('sha256').update(s).digest('base64');

function connect() {
  const c = conf();
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://127.0.0.1:' + (Number(c.server_port) || 4455));
    let id = 0;
    const wait = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('timeout')); }, 3000);
    const pending = new Map();
    ws.on('error', e => { clearTimeout(wait); reject(e); });
    ws.on('message', buf => {
      const m = JSON.parse(buf.toString());
      if (m.op === 0) {
        const h = m.d || {};
        const auth = h.authentication ? sha(sha(c.server_password + h.authentication.salt) + h.authentication.challenge) : undefined;
        ws.send(JSON.stringify({ op: 1, d: { rpcVersion: 1, ...(auth ? { authentication: auth } : {}) } }));
      } else if (m.op === 2) {
        clearTimeout(wait);
        resolve({
          async request(type, data = {}) {
            const rid = String(++id);
            return new Promise((res, rej) => {
              pending.set(rid, { res, rej });
              ws.send(JSON.stringify({ op: 6, d: { requestType: type, requestId: rid, requestData: data } }));
              setTimeout(() => { if (pending.delete(rid)) rej(new Error('timeout ' + type)); }, 8000);
            });
          },
          close: () => ws.close()
        });
      } else if (m.op === 7) {
        const p = pending.get(m.d.requestId);
        if (!p) return;
        pending.delete(m.d.requestId);
        if (m.d.requestStatus?.result) p.res(m.d.responseData || {}); else p.rej(new Error(m.d.requestStatus?.comment || 'error'));
      }
    });
  });
}

(async () => {
  let url;
  try {
    url = await currentUrl();
  } catch (e) {
    log('нет ссылки: ' + e.message);
    console.error(e.message);
    process.exit(1);
  }

  for (let tries = 1; tries <= MAX_TRIES; tries++) {
    try {
      const obs = await connect();
      const scenes = (await obs.request('GetSceneList')).scenes || [];
      const changed = [];
      const same = [];
      for (const s of scenes) {
        const items = (await obs.request('GetSceneItemList', { sceneName: s.sceneName })).sceneItems || [];
        for (const i of items.filter(i => /4555.*плеер|плеер.*4555/i.test(i.sourceName))) {
          const got = await obs.request('GetInputSettings', { inputName: i.sourceName }).catch(() => ({}));
          const old = String((got.inputSettings || {}).url || '');
          if (old === url) { same.push(i.sourceName); continue; }
          await obs.request('SetInputSettings', {
            inputName: i.sourceName,
            inputSettings: { url, width: 1920, height: 1080, reroute_audio: true },
            overlay: true
          });
          await obs.request('PressInputPropertiesButton', { inputName: i.sourceName, propertyName: 'refreshnocache' });
          changed.push(i.sourceName);
        }
      }
      obs.close();
      log('OK changed=' + changed.join(',') + ' same=' + same.join(',') + ' url=' + mask(url));
      console.log(changed.length
        ? 'OBS обновлён: ' + changed.join(', ') + ' → ' + mask(url)
        : 'OBS уже на актуальной ссылке: ' + mask(url));
      process.exit(0);
    } catch (e) {
      log('ждаю OBS: ' + e.message);
      if (tries === 1) console.log('OBS не отвечает (' + e.message + '), жду ' + MAX_TRIES + ' попыток.');
    }
    await sleep(5000);
  }
  console.error('OBS не ответил за отведённое время — ссылка: ' + mask(url));
  process.exit(1);
})();
