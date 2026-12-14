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

let source = 'youtube';
const SOURCE_HINTS = {
  youtube: 'Ссылка на YouTube',
  tiktok: 'Ссылка на TikTok',
  rutube: 'Ссылка на Рутуб',
  vk: 'Ссылка на VK',
  soundcloud: 'Ссылка на SoundCloud',
  bandcamp: 'Ссылка на Bandcamp',
  dzen: 'Ссылка на Дзен',
  telegram: 'Ссылка на Telegram',
  dailymotion: 'Ссылка на Dailymotion',
  vimeo: 'Ссылка на Vimeo',
  coub: 'Ссылка на Coub'
};
for (const tab of document.querySelectorAll('#sources [data-source]')) {
  tab.addEventListener('click', () => {
    source = tab.dataset.source;
    for (const b of document.querySelectorAll('#sources [data-source]')) b.dataset.active = b === tab ? '1' : '0';
    $('#url').hidden = source === 'file';
    $('#file').hidden = source !== 'file';
    $('#url').placeholder = SOURCE_HINTS[source] || SOURCE_HINTS.youtube;
  });
}
// Куски по 16 МБ: файл до 1 ГБ не грузим целиком в память/JSON.
async function uploadBlobFile(file) {
  const start = await fetch('/api/upload/start', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: file.name, size: file.size, mime: file.type || 'application/octet-stream' })
  }).then(r => r.json());
  if (!start.ok) throw new Error(start.error || 'Не удалось начать загрузку');
  const chunkSize = Number(start.chunkSize) || 16 * 1024 * 1024;
  for (let index = 0, offset = 0; offset < file.size; index++, offset += chunkSize) {
    const part = file.slice(offset, Math.min(file.size, offset + chunkSize));
    const r = await fetch(`/api/upload/chunk?id=${encodeURIComponent(start.id)}&index=${index}`, {
      method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: part
    });
    if (!r.ok) {
      let err = '';
      try { err = (await r.json()).error || ''; } catch {}
      throw new Error(err || 'Не удалось загрузить часть файла');
    }
  }
  const fin = await fetch('/api/upload/finish', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: start.id })
  }).then(r => r.json());
  if (!fin.ok) throw new Error(fin.error || 'Не удалось проверить файл');
  return fin.url;
}

go.addEventListener('click', async () => {
  if (!validChan) return;
  const url = $('#url').value.trim();
  const name = $('#name').value.trim();
  if (source !== 'file' && !url) {
    msg.className = 'msg err';
    msg.textContent = `Вставь ${(SOURCE_HINTS[source] || SOURCE_HINTS.youtube).toLowerCase()}`;
    return;
  }
  let body;
  if (source === 'file') {
    const f = $('#file').files[0];
    if (!f) { msg.className = 'msg err'; msg.textContent = 'Выбери аудио или видео с устройства'; return; }
    msg.textContent = `Загружаю файл… ${(f.size / 1024 / 1024).toFixed(1)} МБ`;
    body = { user: chan, name, url: await uploadBlobFile(f), source: 'file' };
  } else {
    body = { user: chan, name, url, source };
  }
  go.disabled = true;
  msg.className = 'msg';
  msg.textContent = 'Отправляю…';
  try {
    const r = await fetch('/api/public/order', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    let d;
    try { d = await r.json(); }
    catch { throw new Error('Не удалось прочитать ответ сервера. Попробуй ещё раз.'); }
    if (!r.ok) throw new Error(d.error || 'Ошибка');
    msg.className = 'msg ok';
    msg.textContent = source !== 'youtube'
      ? 'Принято — бот проверит кадры и звук, затем трек выйдёт в эфир'
      : d.item && d.item.status === 'pending'
        ? 'Принято — трек на проверке у стримера'
        : 'Готово — трек в очереди!';
    $('#url').value = '';
    if (source === 'file') $('#file').value = '';
  } catch (e) {
    msg.className = 'msg err';
    msg.textContent = e.message || 'Не удалось отправить заказ. Попробуй ещё раз.';
  } finally {
    go.disabled = false;
  }
});

$('#url').addEventListener('keydown', e => { if (e.key === 'Enter') go.click(); });

// Вошедшему зрителю имя подставляем из аккаунта: такой заказ привяжется к
// кабинету и появится в «Мои заказы», а не останется анонимным.
fetch('/api/auth/me', { cache: 'no-store' })
  .then(r => r.ok ? r.json() : null)
  .then(d => {
    const user = d && d.user;
    if (!user || !user.username) return;
    const input = $('#name');
    input.value = user.username;
    input.readOnly = true;
    input.classList.add('linked');
    input.title = 'Заказ привяжется к аккаунту @' + user.username;
  })
  .catch(() => {});

/* Публичный рейтинг заказов: тот же блок, что и у стримера, но доступен всем. */
let lbTab = 'requesters';
let lbData = null;
const lbList = $('#lbList');
const bnum = v => Number(v) || 0;
const lbRow = (rank, name, value) =>
  `<div class="lb-row"><span class="lb-rank">${rank + 1}</span>` +
  `<a class="lb-name" href="/p/${encodeURIComponent(name)}">${esc(name)}</a>` +
  `<span class="lb-val">${esc(value)}</span></div>`;

function renderBoard() {
  if (!lbData) return;
  const list = Array.isArray(lbData[lbTab]) ? lbData[lbTab] : [];
  lbList.innerHTML = list.length ? list.map((x, i) => {
    if (lbTab === 'tracks') return lbRow(i, x.title || x.youtubeId, bnum(x.count) + ' раз');
    if (lbTab === 'spenders') return lbRow(i, x.name, bnum(x.points) + ' б.');
    return lbRow(i, x.name, bnum(x.orders) + ' зак.');
  }).join('') : '<div class="lb-empty">Пока нет данных</div>';
  $('#lbSub').textContent = `всего заказов: ${bnum(lbData.total)} · обновляется каждые 5 с`;
}

$('#lbTabs').addEventListener('click', e => {
  const b = e.target.closest('button[data-tab]');
  if (!b) return;
  lbTab = b.dataset.tab;
  $('#lbTabs').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  renderBoard();
});

async function loadBoard() {
  if (!validChan) return;
  try {
    const r = await fetch('/api/public/leaderboard/' + encodeURIComponent(chan), { cache: 'no-store' });
    if (!r.ok) return;
    lbData = await r.json();
    renderBoard();
  } catch { /* следующий опрос попробует ещё раз */ }
}
loadBoard();
setInterval(loadBoard, 5000);
