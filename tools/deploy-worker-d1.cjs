'use strict';
// Выкладывает Worker с D1-бinding'ом. Биндинги ORIGIN/STATE/STATE_KEY
// берём с текущего деплоя, секрет TOKEN_KEY — из .env и не печатаем.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ACC = 'ba4d7abf55e880bfca10519366b8aad5';
const targets = ['my-site', '4555-site'];
const envFile = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
const tokenOf = name => {
  const m = envFile.match(new RegExp('^\\s*' + name + '\\s*=\\s*(.+)$', 'm'));
  return process.env[name] || (m ? m[1].trim() : '');
};
const TOKEN = tokenOf('CLOUDFLARE_API_TOKEN');
const DB = JSON.parse(fs.readFileSync(path.join(__dirname, 'd1.json'), 'utf8')).databaseId;
const code = fs.readFileSync(path.join(ROOT, 'worker', 'worker.js'), 'utf8');
if (!TOKEN || !DB) { console.error('Нужны CLOUDFLARE_API_TOKEN и tools/d1.json'); process.exit(1); }

async function api(method, url, body) {
  const r = await fetch('https://api.cloudflare.com/client/v4' + url, {
    method,
    headers: { authorization: 'Bearer ' + TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

(async () => {
  const base = `/accounts/${ACC}/workers/scripts`;
  for (const name of targets) {
    const cur = await api('GET', `${base}/${name}/settings`);
    if (!cur.json.success) {
      console.error(`[${name}] не удалось прочитать настройки:`, cur.status);
      process.exit(1);
    }
    const bindings = (cur.json.result.bindings || [])
      // Секреты задаются отдельно через /secrets, в metadata их не несём.
      .filter(b => b.type !== 'secret_text')
      .map(b => ({ ...b }));
    if (!bindings.some(b => b.name === 'STATE')) {
      console.error(`[${name}] нет KV-бinding STATE — не перезаписываю`);
      process.exit(1);
    }
    const d1 = bindings.find(b => b.name === 'DB');
    if (d1) Object.assign(d1, { type: 'd1', id: DB });
    else bindings.push({ type: 'd1', name: 'DB', id: DB });

    const metadata = { main_module: 'worker.js', compatibility_date: '2026-01-01', bindings };
    const fd = new FormData();
    fd.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    fd.append('worker.js', new Blob([code], { type: 'application/javascript+module' }), 'worker.js');
    const r = await fetch(`https://api.cloudflare.com/client/v4${base}/${name}`, {
      method: 'PUT', headers: { authorization: 'Bearer ' + TOKEN }, body: fd
    });
    const j = await r.json().catch(() => ({}));
    console.log(`[${name}] загрузка HTTP ${r.status}`, j.success ? 'ok' : JSON.stringify(j.errors || []).slice(0, 300));
    if (!j.success) process.exit(1);
  }
  // Секрет шифрования токенов восстанавливаем после загрузки скрипта.
  const key = tokenOf('TOKEN_KEY');
  if (!key) { console.error('TOKEN_KEY не найден в .env'); process.exit(1); }
  const secrets = [{ name: 'TOKEN_KEY', text: key }];
  for (const name of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']) {
    const value = tokenOf(name);
    if (!value) { console.error(name + ' не найден в .env'); process.exit(1); }
    secrets.push({ name, text: value });
  }
  for (const worker of targets) {
    for (const secret of secrets) {
      const s = await api('PUT', `${base}/${worker}/secrets`, {
        name: secret.name, text: secret.text, type: 'secret_text'
      });
      console.log(`[${worker}] ${secret.name}: HTTP ${s.status}${s.json.success ? '' : ' ' + JSON.stringify(s.json.errors || [])}`);
    }
  }
  for (const name of targets) {
    const s = await api('GET', `${base}/${name}/settings`);
    console.log(`[${name}] биндинги:`, (s.json.result.bindings || []).map(b => b.name + ':' + b.type).join(', '));
  }
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
