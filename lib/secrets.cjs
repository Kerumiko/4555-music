// Шифрование секретов «at rest» (OAuth-токены Twitch, client_secret).
// Ключ живёт только в переменной окружения TOKEN_KEY (Render env), не в KV.
// Без ключа значения пишутся как есть — это совместимость со старыми
// установками; в проде ключ обязателен, иначе шифрование бессмысленно.
const crypto = require('crypto');

const RAW = (process.env.TOKEN_KEY || '').trim();
let KEY = null;
if (RAW) {
  try { KEY = Buffer.from(RAW, 'base64'); } catch { KEY = null; }
  if (KEY && KEY.length !== 32) {
    console.error('[secrets] TOKEN_KEY должен быть 32 байта в base64 — шифрование отключено');
    KEY = null;
  }
}
// В проде без ключа стартовать нельзя: иначе шифрование молча выключено,
// а токены снова уходят в KV открытым текстом. Render задаёт RENDER=true,
// но проверяем и PUBLIC_URL — тесты и локальный запуск используют http.
const PROD = process.env.NODE_ENV === 'production'
  || process.env.RENDER === 'true'
  || /^https:\/\//i.test(String(process.env.PUBLIC_URL || ''));
if (!KEY && PROD) {
  console.error('[secrets] TOKEN_KEY не задан или не 32 байта в base64 — старт запрещён');
  throw new Error('TOKEN_KEY is required in production');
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

module.exports = { seal, open, enabled: () => !!KEY };
