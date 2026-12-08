// Ждём, пока OBS снова откроется, и сразу переключаем плеер на Render:
// до Cloudflare с этого ПКА сейчас нет доступа, а Render отвечает.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');

require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });

const LOG = path.join(__dirname, '..', 'data', 'obs-repoint.log');
// Адрес плеера и ключ берём из окружения: в репозитории их быть не должно.
// PUBLIC_URL + OBS_PLAYER_KEY (ключ канала из панели) + OBS_PLAYER_MODE.
const BASE = String(process.env.PUBLIC_URL || '').trim().replace(/\/$/, '');
const PLAYER_KEY = String(process.env.OBS_PLAYER_KEY || '').trim();
const MODE = String(process.env.OBS_PLAYER_MODE || 'video').trim();
const URL = BASE && PLAYER_KEY
  ? `${BASE}/player?key=${encodeURIComponent(PLAYER_KEY)}&obs=1&transparent=1&mode=${encodeURIComponent(MODE)}`
  : '';
const sleep = ms => new Promise(r => setTimeout(r, ms));
function log(m) { try { fs.appendFileSync(LOG, new Date().toISOString() + ' ' + m + '\n'); } catch {} }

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
  if (!URL) {
    log('нет PUBLIC_URL или OBS_PLAYER_KEY в .env — переключать нечего');
    console.error('Задайте PUBLIC_URL и OBS_PLAYER_KEY в .env (ключ виден в панели, блок OBS)');
    process.exit(1);
  }
  // Ссылку печатаем сразу: если OBS так и не откроется, её можно вставить
  // в источник руками, не заходя в панель.
  console.log('Ссылка для источника OBS:');
  console.log(URL);
  console.log('');
  let tries = 0;
  for (;;) {
    try {
      const obs = await connect();
      const scenes = (await obs.request('GetSceneList')).scenes || [];
      const names = new Set();
      for (const s of scenes) {
        const items = (await obs.request('GetSceneItemList', { sceneName: s.sceneName })).sceneItems || [];
        for (const i of items.filter(i => /4555.*плеер|плеер.*4555/i.test(i.sourceName))) {
          names.add(i.sourceName);
          await obs.request('SetInputSettings', {
            inputName: i.sourceName,
            inputSettings: { url: URL, width: 1920, height: 1080, reroute_audio: true },
            overlay: true
          });
          await obs.request('PressInputPropertiesButton', { inputName: i.sourceName, propertyName: 'refreshnocache' });
        }
      }
      log('OK ' + [...names].join(', '));
      console.log('Готово: переключено источников — ' + names.size + (names.size ? ' (' + [...names].join(', ') + ')' : ''));
      obs.close();
      return;
    } catch (e) {
      log('ждаю OBS: ' + e.message);
      // Раз в полминуты напоминаем в консоли, чтобы окно не выглядело зависшим.
      if (tries++ % 6 === 0) console.log('OBS не отвечает (' + e.message + '), жду. Ссылка выше.');
    }
    await sleep(5000);
  }
})();
