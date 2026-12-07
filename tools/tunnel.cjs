// Постоянный localtunnel с фиксированным поддоменом.
// Запускается скрыто через tunnel.vbs / задачами Планировщика, консоль не мелькает.
const fs = require('fs');
const path = require('path');
const localtunnel = require('localtunnel');

const DIR = __dirname;
const PID_FILE = path.join(DIR, 'tunnel.pid');
const URL_FILE = path.join(DIR, 'tunnel-url.txt');
const LOG_FILE = path.join(DIR, 'tunnel.log');
const PORT = Number(process.env.PORT) || 3000;
const SUBDOMAIN = process.env.LT_SUBDOMAIN || '4555-music3';

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}\n`;
  fs.appendFileSync(LOG_FILE, line);
}

// Не даём планировщику создать второй экземпляр.
try {
  const old = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
  if (old && old !== process.pid) {
    process.kill(old, 0);
    log(`already running: pid ${old}`);
    process.exit(0);
  }
} catch {}
fs.writeFileSync(PID_FILE, String(process.pid));

async function run() {
  const tunnel = await localtunnel({ port: PORT, subdomain: SUBDOMAIN });
  // Если поддомен занят, localtunnel молча выдаёт случайный адрес — это
  // ломает ORIGIN в Worker. Ждём, пока наш поддомен освободится.
  if (!tunnel.url.toLowerCase().includes(SUBDOMAIN.toLowerCase())) {
    log(`subdomain busy (${tunnel.url}), retry`);
    try { tunnel.close(); } catch {}
    setTimeout(() => run().catch(e => log(`retry error: ${e.message}`)), 5000);
    return;
  }
  fs.writeFileSync(URL_FILE, tunnel.url);
  log(`up ${tunnel.url}`);

  tunnel.on('close', () => {
    log('closed, restarting in 3s');
    setTimeout(() => run().catch(e => log(`restart error: ${e.message}`)), 3000);
  });
  tunnel.on('error', err => log(`error: ${err.message}`));
}

run().catch(e => {
  log(`fatal: ${e.message}`);
  setTimeout(() => process.exit(1), 1000);
});
