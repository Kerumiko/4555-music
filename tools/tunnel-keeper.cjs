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

function startTunnel() {
  const child = spawn(process.execPath, [path.join(DIR, 'tunnel.cjs')], {
    cwd: path.join(DIR, '..'), detached: true, stdio: 'ignore'
  });
  child.unref();
  fs.writeFileSync(TUNNEL_PID, String(child.pid));
  log(`keeper started tunnel pid ${child.pid}`);
}

const SERVER_PID = path.join(DIR, 'server.pid');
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

if (!alive(readPid(TUNNEL_PID))) startTunnel();
ensureServer();
setInterval(() => {
  if (!alive(readPid(TUNNEL_PID))) {
    log('tunnel died, restarting');
    startTunnel();
  }
  ensureServer();
}, 10000);
