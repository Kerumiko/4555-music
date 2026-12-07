// Ждём, пока OBS снова откроется, и сразу переключаем плеер на Render:
// до Cloudflare с этого ПКА сейчас нет доступа, а Render отвечает.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');

const LOG = path.join(__dirname, '..', 'data', 'obs-repoint.log');
const URL = 'https://four555-music.onrender.com/player?key=8a4bd71b9aa024f4f6f041084d12699b3487&obs=1&transparent=1&mode=video&_v=19';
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
      obs.close();
      return;
    } catch (e) {
      log('ждаю OBS: ' + e.message);
    }
    await sleep(5000);
  }
})();
