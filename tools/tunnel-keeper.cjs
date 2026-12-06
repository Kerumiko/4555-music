// Держит localtunnel живым: проверяет каждые 10 секунд и поднимает заново,
// если процесс туннеля исчез. Сам запускается скрыто через tunnel.vbs.
const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const DIR = __dirname;
const KEEPER_PID = path.join(DIR, 'keeper.pid');
const TUNNEL_PID = path.join(DIR, 'tunnel.pid');
const LOG = path.join(DIR, 'tunnel.log');

function log(msg) { fs.appendFileSync(LOG, `${new Date().toISOString()} ${msg}\n`); }
function readPid(file) { try { return Number(fs.readFileSync(file, 'utf8').trim()); } catch { return 0; } }
function alive(pid) { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } }

// Один keeper на всё.
const me = process.pid;
const oldKeeper = readPid(KEEPER_PID);
if (oldKeeper && oldKeeper !== me && alive(oldKeeper)) {
  log(`keeper already running: ${oldKeeper}`);
  process.exit(0);
}
fs.writeFileSync(KEEPER_PID, String(me));

const SERVER_PID = path.join(DIR, 'server.pid');
const URL_FILE = path.join(DIR, 'tunnel-url.txt');
function portOpen() {
  return new Promise(resolve => {
    const s = net.connect(3000, '127.0.0.1', () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
    setTimeout(() => { s.destroy(); resolve(false); }, 2000);
  });
}
async function ensureServer() {
  if (await portOpen()) return;
  log('server down, starting');
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(DIR, '..'), detached: true, stdio: 'ignore'
  });
  child.unref();
  fs.writeFileSync(SERVER_PID, String(child.pid));
}

// localtunnel может «молча» умереть: процесс жив, pid-файл на месте,
// но loca.lt уже отдаёт 502/408. Проверяем реальный HTTP и перезапускаем.
let healthFails = 0;
async function checkTunnelHealth() {
  let url;
  try { url = fs.readFileSync(URL_FILE, 'utf8').trim(); } catch { return; }
  if (!url) return;
  try {
    // Публичный эндпоинт без авторизации: /api/queue всегда отдавал 401,
    // и каждый живой туннель через 3 проверки убивался и перезапускался.
    const r = await fetch(url + '/api/player/state', { signal: AbortSignal.timeout(20000) });
    if (r.ok) { healthFails = 0; return; }
  } catch {}
  healthFails++;
  log(`tunnel unhealthy (${healthFails}), url=${url}`);
  if (healthFails >= 3) {
    healthFails = 0;
    const pid = readPid(TUNNEL_PID);
    log('tunnel dead, killing for restart');
    try { process.kill(pid); } catch {}
  }
}

function startTunnel() {
  try { fs.rmSync(URL_FILE, { force: true }); } catch {}
  const child = spawn(process.execPath, [path.join(DIR, 'tunnel.cjs')], {
    cwd: path.join(DIR, '..'), detached: true, stdio: 'ignore'
  });
  child.unref();
  fs.writeFileSync(TUNNEL_PID, String(child.pid));
  log(`keeper started tunnel pid ${child.pid}`);
}

if (!alive(readPid(TUNNEL_PID))) startTunnel();
ensureServer();
setInterval(() => {
  if (!alive(readPid(TUNNEL_PID))) {
    log('tunnel died, restarting');
    startTunnel();
  }
  ensureServer();
}, 10000);
setInterval(checkTunnelHealth, 30000);
