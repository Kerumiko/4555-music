// Сетевой мост к OBS WebSocket: ngrok (wss) -> 127.0.0.1:4455.
// Поднимает туннель, проверяет, что OBS реально отвечает, и публикует
// wss-адрес в KV через /api/obs/tunnel. Панель сама подставит его в поле.
//
// Запуск: node tools/obs-tunnel.cjs  (или скрыто через wscript/Start-Process)
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const crypto = require('crypto');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const NGROK = path.join(__dirname, 'ngrok', 'ngrok.exe');
const CONF = path.join(ROOT, 'data', 'ngrok-obs.yml');
const API = 'http://127.0.0.1:4041/api/tunnels';
const PORT = 4455;
const POLL_MS = 20000;

function env() {
  try {
    const t = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
    const out = {};
    for (const line of t.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
    return out;
  } catch { return {}; }
}
const E = env();
const PUBLIC_URL = (E.PUBLIC_URL || 'https://my-site.erikassov00.workers.dev').replace(/\/+$/, '');
const BOT_KEY = E.BOT_KEY || '';

function log(msg) {
  try { fs.appendFileSync(path.join(ROOT, 'data', 'obs-tunnel.log'), `${new Date().toISOString()} ${msg}\n`); } catch {}
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    }).on('error', reject).setTimeout(4000, function () { this.destroy(new Error('timeout')); });
  });
}

function ensureNgrok() {
  return getJson(API).then(() => true).catch(() => {
    if (!fs.existsSync(NGROK)) { log('ngrok.exe не найден'); return false; }
    if (!fs.existsSync(CONF)) { log('нет data/ngrok-obs.yml (web_addr + authtoken)'); return false; }
    log('запускаю ngrok на 4455');
    const out = fs.openSync(path.join(ROOT, 'data', 'ngrok-obs.log'), 'a');
    const err = fs.openSync(path.join(ROOT, 'data', 'ngrok-obs.err.log'), 'a');
    const child = spawn(NGROK, ['http', String(PORT), '--config', CONF, '--log=stdout', '--log-format=logfmt'], {
      cwd: ROOT, detached: true, stdio: ['ignore', out, err]
    });
    child.unref();
    return true;
  });
}

function obsConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(process.env.APPDATA || '', 'obs-studio', 'plugin_config', 'obs-websocket', 'config.json'), 'utf8'));
  } catch { return null; }
}

// Настоящая проверка: авторизуемся в OBS через туннель и просим GetVersion.
function check(wss) {
  const cfg = obsConfig();
  if (!cfg) return Promise.resolve(false);
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (done) return; done = true; try { ws.close(); } catch {} resolve(v); };
    const ws = new WebSocket(wss, { headers: { Origin: PUBLIC_URL }, handshakeTimeout: 8000 });
    const timer = setTimeout(() => finish(false), 10000);
    const sha = s => crypto.createHash('sha256').update(s).digest('base64');
    ws.on('error', () => { clearTimeout(timer); finish(false); });
    ws.on('message', b => {
      let m; try { m = JSON.parse(b); } catch { return; }
      if (m.op === 0) {
        const h = m.d || {};
        const auth = h.authentication ? sha(sha((cfg.server_password || '') + h.authentication.salt) + h.authentication.challenge) : undefined;
        ws.send(JSON.stringify({ op: 1, d: { rpcVersion: 1, ...(auth ? { authentication: auth } : {}) } }));
      } else if (m.op === 2) {
        ws.send(JSON.stringify({ op: 6, d: { requestType: 'GetVersion', requestId: '1' } }));
      } else if (m.op === 7) {
        clearTimeout(timer);
        finish(true);
      }
    });
  });
}

let published = '';
async function tick() {
  if (!BOT_KEY) { log('BOT_KEY не найден в .env'); return; }
  await ensureNgrok();
  let tunnels;
  try { tunnels = (await getJson(API)).tunnels || []; } catch { return; }
  const t = tunnels.find(x => /^https:/.test(x.public_url || ''));
  if (!t) return;
  const wss = t.public_url.replace(/^https:/, 'wss:');
  if (wss === published) return;
  const ok = await check(wss);
  if (!ok) { log(`туннель ${wss} не достучался до OBS`); return; }
  // Узкий маршрут агента: ключ бота не работает на админском /api/obs/tunnel.
  const r = await fetch(`${PUBLIC_URL}/api/obs/tunnel/publish`, {
    method: 'PUT',
    headers: { 'x-bot-key': BOT_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ url: wss })
  }).catch(e => ({ status: 0, text: () => e.message }));
  if (r.status === 200) {
    published = wss;
    try { fs.writeFileSync(path.join(ROOT, 'data', 'obs-tunnel.txt'), wss + '\n'); } catch {}
    log(`опубликован ${wss}`);
  } else {
    log(`не удалось опубликовать: HTTP ${r.status} ${typeof r.text === 'function' ? await r.text() : ''}`);
  }
}

tick();
setInterval(tick, POLL_MS);
