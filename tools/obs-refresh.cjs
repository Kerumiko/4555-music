// Перезапуск источника плеера в OBS — чтобы подхватил новый player.js.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');

const NAME = process.argv[2] || '🎵 4555 — плеер';
const conf = JSON.parse(fs.readFileSync(path.join(process.env.APPDATA || '', 'obs-studio', 'plugin_config', 'obs-websocket', 'config.json'), 'utf8'));
const url = `ws://127.0.0.1:${Number(conf.server_port) || 4455}`;
const sha = s => crypto.createHash('sha256').update(s).digest('base64');

const ws = new WebSocket(url);
let id = 0;
const pending = new Map();

ws.on('message', buf => {
  const m = JSON.parse(buf.toString());
  if (m.op === 0) {
    const h = m.d || {};
    const auth = h.authentication ? sha(sha(conf.server_password + h.authentication.salt) + h.authentication.challenge) : undefined;
    ws.send(JSON.stringify({ op: 1, d: { rpcVersion: 1, ...(auth ? { authentication: auth } : {}) } }));
    return;
  }
  if (m.op === 2) {
    const req = (type, data = {}) => new Promise((res, rej) => {
      const rid = String(++id);
      pending.set(rid, { res, rej });
      ws.send(JSON.stringify({ op: 6, d: { requestType: type, requestId: rid, requestData: data } }));
      setTimeout(() => { if (pending.delete(rid)) rej(new Error('timeout ' + type)); }, 8000);
    });
    (async () => {
      await req('PressInputPropertiesButton', { inputName: NAME, propertyName: 'refreshnocache' });
      console.log('refreshed: ' + NAME);
      ws.close();
    })().catch(e => { console.error('FAIL ' + e.message); process.exit(1); });
    return;
  }
  if (m.op === 7) {
    const p = pending.get(m.d.requestId);
    if (!p) return;
    pending.delete(m.d.requestId);
    if (m.d.requestStatus?.result) p.res(m.d.responseData || {}); else p.rej(new Error(m.d.requestStatus?.comment || 'error'));
  }
});
ws.on('error', e => { console.error('FAIL ' + e.message); process.exit(1); });
