// Uptime-бот сайта: раз в несколько минут проверяет Render и Twitch-бота,
// пишет статус в KV и при долгом падении пытается поднять сервис.
// Запускается задачей «4555 uptime guard» через uptime-guard.vbs.
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync, spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
function envOf() {
  try {
    const out = {};
    for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
    return out;
  } catch { return {}; }
}
const E = { ...envOf(), ...process.env };
const NS = E.STATE_NS || 'home';
const KEY_H = { 'x-state-key': E.STATE_KEY || '', 'x-state-ns': NS };
const KV = String(E.STATE_URL || '').replace(/\/state\/?$/, '/kv');
const SITE = String(E.PUBLIC_URL || 'https://four555-music.onrender.com').replace(/\/$/, '');
const LOG = path.join(ROOT, 'data', 'uptime.log');

function log(line) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);
  } catch {}
}
// KV иногда отвечает таймаутом на домашнем канале. Одна повторная попытка
// снимает ложные «нет статуса» в админке, не растягивая проверку.
async function kvFetch(key, opts = {}, attempts = 2) {
  const { ttl, ...init } = opts;
  let last = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const url = `${KV}/${encodeURIComponent(key)}${ttl ? '?ttl=' + ttl : ''}`;
      const r = await fetch(url, {
        ...init, headers: { ...KEY_H, ...(init.headers || {}) },
        signal: AbortSignal.timeout(8000)
      });
      if (r.status !== 429 && r.status < 500) return r;
      last = new Error('HTTP ' + r.status);
    } catch (e) { last = e; }
    if (i + 1 < attempts) await new Promise(r => setTimeout(r, 700));
  }
  throw last || new Error('KV unavailable');
}
async function kvGet(key) {
  if (!KV) return null;
  try {
    const r = await kvFetch(key);
    if (r.status === 404) return null;
    if (!r.ok) { log(`kv get ${key}: HTTP ${r.status}`); return null; }
    return await r.json();
  } catch (e) { log('kv get failed: ' + e.message); return null; }
}
async function kvPut(key, value, ttl = 0) {
  if (!KV) return;
  try {
    const r = await kvFetch(key, {
      method: 'PUT',
      ttl,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(value)
    });
    if (!r.ok) log(`kv put ${key}: HTTP ${r.status}`);
  } catch (e) { log('kv put failed: ' + e.message); }
}
async function kvDel(key) {
  if (!KV) return;
  try { await kvFetch(key, { method: 'DELETE' }); } catch (e) { log('kv del failed: ' + e.message); }
}

async function checkSite() {
  const t = Date.now();
  try {
    const r = await fetch(`${SITE}/api/health?wait=8`, { signal: AbortSignal.timeout(20000) });
    const j = await r.json();
    return { ok: r.ok && !!j.ok, status: r.status, ms: Date.now() - t, v: j.v || '' };
  } catch (e) {
    return { ok: false, error: String(e.message).slice(0, 120), ms: Date.now() - t };
  }
}
async function checkBot() {
  const key = E.BOT_KEY || '';
  if (!key) return { ok: false, error: 'no BOT_KEY' };
  try {
    const r = await fetch(`${SITE}/api/deep/alive`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-bot-key': key },
      body: JSON.stringify({ key }), signal: AbortSignal.timeout(12000)
    });
    return { ok: r.ok, status: r.status };
  } catch (e) { return { ok: false, error: String(e.message).slice(0, 120) }; }
}

function botRunning() {
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command',
      "(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*deep-agent.cjs*' } | Measure-Object).Count"],
      { encoding: 'utf8', timeout: 10000 });
    return Number(String(out).trim()) > 0;
  } catch { return false; }
}
function restartBot() {
  try {
    execFileSync('powershell', ['-NoProfile', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*deep-agent.cjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"],
      { timeout: 10000 });
  } catch {}
  const vbs = path.join(__dirname, 'deep-agent.vbs');
  try { spawn('wscript.exe', ['//B', '//Nologo', vbs], { cwd: ROOT, detached: true, stdio: 'ignore' }).unref(); }
  catch (e) { log('bot start failed: ' + e.message); }
}

async function heal(prev, fails) {
  const last = Number(prev && prev.actionAt) || 0;
  if (Date.now() - last < 60 * 60e3) return prev;
  let action = 'cool-down';
  const hook = String(E.RENDER_DEPLOY_HOOK_URL || '').trim();
  if (hook) {
    try { const r = await fetch(hook, { method: 'POST', signal: AbortSignal.timeout(15000) }); action = 'deploy hook ' + r.status; }
    catch (e) { action = 'deploy hook failed: ' + e.message; }
  } else if (E.RENDER_API_KEY && E.RENDER_SERVICE_ID) {
    try {
      const r = await fetch(`https://api.render.com/v1/services/${encodeURIComponent(E.RENDER_SERVICE_ID)}/deploys`, {
        method: 'POST', headers: { Authorization: 'Bearer ' + E.RENDER_API_KEY, 'content-type': 'application/json' },
        body: '{}', signal: AbortSignal.timeout(15000)
      });
      action = 'render api ' + r.status;
    } catch (e) { action = 'render api failed: ' + e.message; }
  } else if (E.UPTIME_AUTO_REDEPLOY === '1') {
    // Последний resort: пуш в репозиторий поднимает авто-деплой Render.
    try {
      const f = path.join(__dirname, 'uptime-heartbeat.json');
      fs.writeFileSync(f, JSON.stringify({ at: Date.now(), fails }, null, 2) + '\n');
      execFileSync('git', ['add', 'tools/uptime-heartbeat.json'], { cwd: ROOT, timeout: 15000 });
      execFileSync('git', ['commit', '-m', 'chore(uptime): emergency redeploy heartbeat'], { cwd: ROOT, timeout: 15000 });
      execFileSync('git', ['push', 'origin', 'main'], { cwd: ROOT, timeout: 60000 });
      action = 'emergency redeploy push';
    } catch (e) { action = 'redeploy push failed: ' + String(e.message).slice(0, 120); }
  } else {
    action = 'no heal method configured';
  }
  log('heal after ' + fails + ' fails: ' + action);
  return { ...(prev || {}), action, actionAt: Date.now() };
}

(async () => {
  // Worker разрешает в /kv/ только ключи sess:* и sessidx:*: статус уptime
  // храним под разрешённым именем, чтобы не переделывать биндинги Worker.
  const prev = await kvGet('sessidx:uptime');
  // Запрос на мягкий рестарт бота из админки.
  const req = await kvGet('sessidx:uptime-restart');
  if (req && Number(req.at) > Number((prev && prev.botRestartAt) || 0)) {
    log('admin requested bot restart');
    restartBot();
    await kvPut('sessidx:uptime', { ...(prev || {}), botRestartAt: Date.now() }, 3600);
    await kvDel('sessidx:uptime-restart');
  }

  const site = await checkSite();
  const bot = await checkBot();
  const running = botRunning();
  if (!running && !bot.ok) { log('local deep agent down -> restart'); restartBot(); }
  const fails = site.ok ? 0 : (Number(prev && prev.fails) || 0) + 1;
  let state = { at: Date.now(), ok: site.ok, site, bot, running, fails,
    lastFailAt: site.ok ? (prev && prev.lastFailAt) || 0 : Date.now(),
    action: (prev && prev.action) || '', actionAt: Number(prev && prev.actionAt) || 0 };
  if (fails >= 3) state = await heal(prev, fails);
  await kvPut('sessidx:uptime', state, 3600);
  log(`site=${site.ok ? 'UP' : 'DOWN'} (${site.ms}ms) bot=${bot.ok ? 'UP' : 'DOWN'} local=${running ? 'UP' : 'DOWN'} fails=${fails} ${state.action || ''}`);
  process.exit(0);
})().catch(e => { log('fatal: ' + e.message); process.exit(1); });
