/* 4555 — компактный виджет рейтинга для OBS / Twitch-панели.
   Отдельная страница без меню: обновляется раз в 5 секунд из того же API,
   что и рейтинг на сайте. Наружу только логины и счётчики. */
'use strict';

const wq = new URLSearchParams(location.search);
const wTheme = wq.get('theme');
if (wTheme === 'dark' || wTheme === 'light') document.documentElement.dataset.theme = wTheme;
if (wq.get('bg') === 'transparent') document.body.classList.add('transparent');

const wChannel = String(wq.get('channel') || wq.get('name') || '').trim().replace(/^@/, '').slice(0, 40);
const wTab = ['requesters', 'tracks', 'spenders'].includes(wq.get('tab')) ? wq.get('tab') : 'requesters';
const wNum = v => Number(v) || 0;
const wList = $('#wList');
let wData = null;

const wRow = (i, name, value, profile) =>
  `<div class="lb-row"><span class="lb-rank">${i + 1}</span>` +
  (profile
    ? `<a class="lb-name" href="/p/${encodeURIComponent(name)}">${esc(name)}</a>`
    : `<span class="lb-name">${esc(name)}</span>`) +
  `<span class="lb-val">${esc(value)}</span></div>`;

function paintWidget() {
  if (!wData) return;
  const list = Array.isArray(wData[wTab]) ? wData[wTab] : [];
  $('#wTitle').textContent = 'Рейтинг заказов';
  $('#wSub').textContent = '@' + (wData.channel || wChannel) + ' · топ-10';
  $('#wSummary').innerHTML =
    `<span><b>${wNum(wData.total)}</b> заказов</span>` +
    `<span><b>${(Array.isArray(wData.requesters) ? wData.requesters : []).length}</b> зрителей</span>`;
  wList.innerHTML = list.length ? list.slice(0, 10).map((x, i) => {
    if (wTab === 'tracks') return wRow(i, x.title || x.youtubeId, wNum(x.count) + ' раз', false);
    if (wTab === 'spenders') return wRow(i, x.name, wNum(x.points) + ' б.', true);
    return wRow(i, x.name, wNum(x.orders) + ' зак.', true);
  }).join('') : '<div class="lb-empty">Пока нет данных</div>';
  $('#wLive').classList.add('on');
}

async function loadWidget() {
  if (!wChannel) return;
  try {
    const r = await fetch('/api/public/leaderboard/' + encodeURIComponent(wChannel), { cache: 'no-store' });
    if (!r.ok) throw new Error('Канал не найден');
    wData = await r.json();
    paintWidget();
  } catch (e) {
    if (!wData) {
      $('#wSub').textContent = e.message || 'Не удалось загрузить рейтинг';
      wList.innerHTML = '<div class="lb-empty">Проверь ник в ссылке виджета</div>';
    }
  }
}

if (!wChannel) {
  $('#wSub').textContent = 'Добавь ?channel=ник_канала';
  wList.innerHTML = '<div class="lb-empty">Пример: /widget/rating?channel=demonesa_fox</div>';
} else {
  loadWidget();
  setInterval(loadWidget, 5000);
}
