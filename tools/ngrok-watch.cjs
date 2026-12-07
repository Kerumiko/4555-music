// Следит за ngrok-туннелем на :3000 и пушит его текущий публичный URL
// в Cloudflare Worker (PUT /origin), чтобы my-site.workers.dev всегда
// проксировал на живой адрес. Также перезапускает ngrok, если он упал.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const DIR = __dirname;
const ROOT = path.join(DIR, '..');
const NGROK_EXE = path.join(DIR, 'ngrok', 'ngrok.exe');
const NGROK_PID = path.join(DIR, 'ngrok.pid');
const WATCH_PID = path.join(DIR, 'ngrok-watch.pid');
const LOG = path.join(DIR, 'ngrok-watch.log');
const API = 'http://127.0.0.1:4040/api/tunnels';
const WORKER = 'https://my-site.erikassov00.workers.dev/origin';
const POLL_MS = 15000;

function log(msg) { fs.appendFileSync(LOG, `${new Date().toISOString()} ${msg}\n`); }
function readPid(f) { try { return Number(fs.readFileSync(f, 'utf8').trim()); } catch { return 0; } }
function alive(pid) { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } }

function stateKey() {
  try {
    const env = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
    const m = env.match(/^\s*STATE_KEY\s*=\s*(.+)$/m);
    return m ? m[1].trim().replace(/^["']|["']$/g, '') : '';
  } catch { return ''; }
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    }).on('error', reject).setTimeout(8000, function () { this.destroy(new Error('timeout')); });
  });
}

async function ngrokUrl() {
  try {
    const j = await getJson(API);
    const t = (j.tunnels || [])[0];
    return t && t.public_url;
  } catch { return null; }
}

async function pushOrigin(url) {
  const key = stateKey();
  if (!key) { log('STATE_KEY missing in .env'); return; }
  try {
    const r = await fetch(WORKER, {
      method: 'PUT',
      headers: { 'x-state-key': key, 'content-type': 'text/plain' },
      body: url
    });
    log(`origin push ${url} -> HTTP ${r.status}`);
  } catch (e) { log(`origin push error: ${e.message}`); }
}

function ensureNgrok() {
  const pid = readPid(NGROK_PID);
  if (alive(pid)) return;
  const child = spawn(NGROK_EXE, ['http', '3000', '--log=stdout', '--log-format=logfmt'], {
    cwd: ROOT, detached: true,
    stdio: ['ignore', fs.openSync(path.join(DIR, 'ngrok.log'), 'a'), fs.openSync(path.join(DIR, 'ngrok.err.log'), 'a')]
  });
  child.unref();
  fs.writeFileSync(NGROK_PID, String(child.pid));
  log(`ngrok started pid ${child.pid}`);
}

// Один экземпляр вотчера.
const me = process.pid;
const old = readPid(WATCH_PID);
if (old && old !== me && alive(old)) { log(`watcher already running: ${old}`); process.exit(0); }
fs.writeFileSync(WATCH_PID, String(me));

let lastUrl = null;
async function tick() {
  ensureNgrok();
  const url = await ngrokUrl();
  if (url && url !== lastUrl) {
    lastUrl = url;
    log(`ngrok url: ${url}`);
    await pushOrigin(url);
  }
}

tick();
setInterval(tick, POLL_MS);
log(`watcher started pid ${me}`);
