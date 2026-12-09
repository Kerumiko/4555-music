// Держит Render бодрым и аккуратно зеркалит состояние в локальный файл.
// Ключ НЕ захардкожен: берётся из .env. Локальный файл перезаписывается
// только если версия в KV новее — иначе живой сервер терял свои записи.
const fs = require('fs');
const path = require('path');
const SITE = 'https://my-site.erikassov00.workers.dev/api/player/state';
const STATE = 'https://my-site.erikassov00.workers.dev/state';
const ROOT = path.join(__dirname, '..');
const FILE = path.join(ROOT, 'data', 'state.json');

function envValue(name) {
  try {
    const env = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
    const m = env.match(new RegExp('^\\s*' + name + '\\s*=\\s*(.+)$', 'm'));
    return m ? m[1].trim().replace(/^["']|["']$/g, '') : '';
  } catch { return ''; }
}
function stateKey() { return envValue('STATE_KEY'); }

function readLocalTs() {
  try { return (JSON.parse(fs.readFileSync(FILE, 'utf8'))._meta || {}).savedAt || 0; }
  catch { return 0; }
}

async function tick() {
  try { await fetch(SITE, { signal: AbortSignal.timeout(12000) }); } catch {}
  const key = stateKey();
  if (!key) return;
  try {
    // Без x-state-ns Worker отдаёт документ другого пространства имён, и
    // зеркало молча не обновлялось (STATE_NS=home в проде).
    const ns = envValue('STATE_NS');
    const r = await fetch(STATE, {
      headers: { 'x-state-key': key, ...(ns ? { 'x-state-ns': ns } : {}) },
      signal: AbortSignal.timeout(12000)
    });
    if (!r.ok) return;
    const d = await r.json();
    const remoteTs = (d._meta || {}).savedAt || 0;
    if (!remoteTs || remoteTs <= readLocalTs()) return;
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE + '.tmp', JSON.stringify(d, null, 2));
    fs.renameSync(FILE + '.tmp', FILE);
  } catch (e) { console.error('[ping] mirror:', e.message); }
}

tick();
setInterval(tick, 4 * 60 * 1000);
