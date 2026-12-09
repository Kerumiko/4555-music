'use strict';
// Временный диагностический скрипт: проверяет, приходят ли JOIN в чат канала.
const fs = require('fs');
const path = require('path');

const envText = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
for (const name of ['STATE_KEY', 'TOKEN_KEY', 'STATE_URL']) {
  const m = envText.match(new RegExp('^\\s*' + name + '\\s*=\\s*(.+)$', 'm'));
  if (m) process.env[name] = m[1].trim();
}
const sec = require('../lib/secrets.cjs');

(async () => {
  await sec.init();
  const key = process.env.STATE_KEY;
  const r = await fetch('https://my-site.erikassov00.workers.dev/state', {
    headers: { 'x-state-key': key, 'x-state-ns': 'home' }, cache: 'no-store'
  });
  const st = await r.json();
  const entry = Object.entries(st.userSettings || {}).find(([, s]) => s.twitch && s.twitch.login === 'demonesa_fox');
  if (!entry) { console.log('канал не найден'); return; }
  const [userKey, s] = entry;
  const token = sec.open((st.secrets || {})[userKey]?.accessToken || '');
  if (!token) { console.log('нет токена'); return; }
  console.log('channel', s.twitch.login, 'scopes', (s.twitch.scopes || []).join(' '));

  const ws = new WebSocket('wss://irc-ws.chat.twitch.tv:443');
  const lines = [];
  ws.onopen = () => {
    ws.send('CAP REQ :twitch.tv/membership');
    ws.send('PASS oauth:' + token);
    ws.send('NICK ' + s.twitch.login);
    ws.send('JOIN #' + s.twitch.login);
  };
  ws.onmessage = e => {
    String(e.data).split(/\r?\n/).forEach(l => { if (l) lines.push(l.slice(0, 160)); });
  };
  ws.onerror = e => console.log('ws error', e.message || e.type);
  setTimeout(() => {
    console.log('all lines', lines.length);
    console.log(lines.slice(0, 30).join('\n'));
    console.log('JOINs', lines.filter(l => / JOIN /.test(l)).length,
      'PARTs', lines.filter(l => / PART /.test(l)).length);
    ws.close();
  }, 15000);
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
