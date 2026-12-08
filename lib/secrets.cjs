// Шифрование секретов «at rest» (OAuth-токены Twitch, client_secret).
// Ключ живёт в переменной окружения TOKEN_KEY (Render env) либо, если её нет,
// в Worker как secret: сервер забирает его сам при старте (init()). Без ключа
// значения пишутся как есть — это совместимость со старыми установками;
// в проде ключ обязателен, иначе шифрование бессмысленно.
const crypto = require('crypto');

const RAW = (process.env.TOKEN_KEY || '').trim();
// В проде без ключа стартовать нельзя: иначе шифрование молча выключено,
// а токены снова уходят в KV открытым текстом. Render задаёт RENDER=true,
// но проверяем и PUBLIC_URL — тесты и локальный запуск используют http.
const PROD = process.env.NODE_ENV === 'production'
  || process.env.RENDER === 'true'
  || /^https:\/\//i.test(String(process.env.PUBLIC_URL || ''));

// Ключ — ровно 32 байта в base64. Любое другое значение считаем отсутствующим.
function parseKey(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return null;
  try {
    const b = Buffer.from(text, 'base64');
    return b.length === 32 ? b : null;
  } catch { return null; }
}

let KEY = parseKey(RAW);
if (RAW && !KEY) console.error('[secrets] TOKEN_KEY должен быть 32 байта в base64 — шифрование отключено');

// Запасной источник ключа — тот же Worker, где лежит state. Адрес строим от
// STATE_URL: https://host/state -> https://host. Значение отдаёт только тот,
// кто знает STATE_KEY, то есть ровно те, кто и так читает все данные.
// TOKEN_KEY_URL задаёт адрес явно — так ключ можно проверять локально,
// не включая запись в прод-KV.
function keyUrl() {
  const explicit = String(process.env.TOKEN_KEY_URL || '').trim();
  if (explicit) return explicit.replace(/\/$/, '');
  const raw = String(process.env.STATE_URL || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    u.pathname = u.pathname.replace(/\/state\/?$/, '') + '/config/token-key';
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch { return ''; }
}

// Вызывается сервером до старта. Если ключа нет в env — пробуем Worker.
// Бросает в проде, если ключа нет ни там, ни там.
async function init() {
  if (KEY) return true;
  const url = keyUrl();
  const stateKey = String(process.env.STATE_KEY || '').trim();
  if (url && stateKey && process.env.SECRETS_REMOTE !== '0') {
    try {
      const r = await fetch(url, {
        headers: { 'x-state-key': stateKey },
        cache: 'no-store',
        signal: AbortSignal.timeout(8000)
      });
      if (r.ok) {
        const k = parseKey(await r.text());
        if (k) {
          KEY = k;
          console.log('[secrets] ключ шифрования получен из Worker');
          return true;
        }
        console.error('[secrets] Worker вернул негодный ключ');
      } else {
        console.error('[secrets] Worker не отдал ключ: HTTP ' + r.status);
      }
    } catch (e) { console.error('[secrets] ключ из Worker недоступен:', e.message); }
  }
  if (PROD) {
    console.error('[secrets] TOKEN_KEY не задан или не 32 байта в base64 — старт запрещён');
    throw new Error('TOKEN_KEY is required in production');
  }
  return false;
}

function seal(value) {
  const text = String(value == null ? '' : value);
  if (!text) return '';
  if (!KEY) return text;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const ct = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return 'v1:' + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

function open(value) {
  const text = String(value == null ? '' : value);
  if (!text.startsWith('v1:')) return text;
  if (!KEY) {
    console.error('[secrets] TOKEN_KEY не задан — не могу расшифровать сохранённый токен');
    return '';
  }
  try {
    const b = Buffer.from(text.slice(3), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch (e) {
    console.error('[secrets] расшифровка:', e.message);
    return '';
  }
}

module.exports = { seal, open, enabled: () => !!KEY, init, prod: PROD };
