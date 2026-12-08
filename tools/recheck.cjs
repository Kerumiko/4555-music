// Принудительная перепроверка трека по youtubeId.
// Ключи берутся только из окружения (.env в корне проекта) — в коде их нет.
//   BOT_KEY        — служебный ключ агента (x-bot-key)
//   PUBLIC_URL     — базовый адрес сайта
//   OBS_PLAYER_KEY — необязательный ключ плеера, чтобы заодно посмотреть состояние
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });

const KEY = String(process.env.BOT_KEY || '').trim();
const BASE = String(process.env.PUBLIC_URL || '').trim().replace(/\/$/, '');
const PLAYER_KEY = String(process.env.OBS_PLAYER_KEY || '').trim();
const VID = process.argv[2] || 'tLogrZi0P4w';

if (!KEY) { console.error('BOT_KEY не задан: добавьте его в .env'); process.exit(1); }
if (!BASE) { console.error('PUBLIC_URL не задан: добавьте его в .env'); process.exit(1); }

(async () => {
  const h = { 'x-bot-key': KEY, 'content-type': 'application/json' };
  const r = await fetch(BASE + '/api/deep/recheck', {
    method: 'POST', headers: h, body: JSON.stringify({ youtubeId: VID })
  });
  console.log('recheck', r.status, await r.text());
  if (!PLAYER_KEY) return;
  const p = await (await fetch(BASE + '/api/player/state?key=' + encodeURIComponent(PLAYER_KEY))).json();
  console.log('player', JSON.stringify({ now: p.now && p.now.youtubeId, verdict: p.verdict }));
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
