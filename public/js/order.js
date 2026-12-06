/* 4555 — public order page. Uses $ / esc from common.js. */
'use strict';

const CHAN_RE = /^[A-Za-zА-Яа-яЁё0-9_-]{3,24}$/;
let chan = '';
try {
  chan = decodeURIComponent(location.pathname.split('/u/')[1] || '');
} catch {
  chan = '';
}
const validChan = CHAN_RE.test(chan);

const chanEl = $('#chan');
const msg = $('#msg');
const go = $('#go');
chanEl.textContent = validChan ? 'канал: ' + chan : 'Канал не найден. Проверь ссылку.';
if (!validChan) {
  go.disabled = true;
  msg.className = 'msg err';
  msg.textContent = 'Не удалось определить канал. Открой ссылку ещё раз.';
}

go.addEventListener('click', async () => {
  if (!validChan) return;
  const url = $('#url').value.trim();
  const name = $('#name').value.trim();
  if (!url) { msg.className = 'msg err'; msg.textContent = 'Вставь ссылку на YouTube'; return; }
  go.disabled = true;
  msg.className = 'msg';
  msg.textContent = 'Отправляю…';
  try {
    const r = await fetch('/api/public/order', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ user: chan, name, url })
    });
    let d;
    try { d = await r.json(); }
    catch { throw new Error('Не удалось прочитать ответ сервера. Попробуй ещё раз.'); }
    if (!r.ok) throw new Error(d.error || 'Ошибка');
    msg.className = 'msg ok';
    msg.textContent = d.item && d.item.status === 'pending'
      ? 'Принято — трек на проверке у стримера'
      : 'Готово — трек в очереди!';
    $('#url').value = '';
  } catch (e) {
    msg.className = 'msg err';
    msg.textContent = e.message || 'Не удалось отправить заказ. Попробуй ещё раз.';
  } finally {
    go.disabled = false;
  }
});

$('#url').addEventListener('keydown', e => { if (e.key === 'Enter') go.click(); });
