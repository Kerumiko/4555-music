/* 4555 — публичный профиль: роль, место в рейтинге, заказы, треки и баллы. */
'use strict';

initNickSearch();
const name = decodeURIComponent(location.pathname.split('/p/')[1] || '');
const bnum = v => Number(v) || 0;
let tab = 'requesters';
let data = null;

const row = (i, title, value) =>
  `<div class="lb-row"><span class="lb-rank">${i + 1}</span>` +
  `<span class="lb-name">${esc(title)}</span><span class="lb-val">${esc(value)}</span></div>`;

function stat(label, value) {
  return `<div class="p-stat"><span class="p-stat-val">${esc(value)}</span>` +
    `<span class="p-stat-label">${esc(label)}</span></div>`;
}

const toRow = (i, x) =>
  `<div class="lb-row"><span class="lb-rank">${i + 1}</span>` +
  `<a class="lb-name" href="/p/${encodeURIComponent(x.name)}">${esc(x.name)}</a>` +
  `<span class="lb-val">${bnum(x.orders)} зак. · ${bnum(x.points)} б.</span></div>`;

function renderList() {
  if (!data) return;
  const list = Array.isArray(data[tab]) ? data[tab] : [];
  $('#pList').innerHTML = list.length ? list.map((x, i) => {
    if (tab === 'tracks') return row(i, x.title || x.youtubeId, bnum(x.count) + ' раз');
    if (tab === 'spenders') return row(i, x.name, bnum(x.points) + ' б.');
    return row(i, x.name, bnum(x.orders) + ' зак.');
  }).join('') : '<div class="lb-empty">Пока нет данных</div>';
}

function place() {
  return data ? bnum(data.rank) : 0;
}

function render() {
  if (!data) return;
  const streamer = data.accountType === 'streamer';
  $('#pName').textContent = '@' + data.username;
  $('#pRole').textContent = (streamer ? 'стример' : 'зритель') +
    (data.channel ? ` · канал ${data.channel}` : '');
  $('#pBadges').innerHTML =
    `<span class="p-badge">${streamer ? 'стример' : 'зритель'}</span>` +
    `<span class="p-badge">${bnum((data.requesters || []).length)} в рейтинге</span>`;
  $('#pSummary').innerHTML =
    stat('место в рейтинге', place() ? '#' + place() : '—') +
    stat('всего заказов', bnum(data.total)) +
    stat('прослушано', bnum((data.requesters || []).reduce((n, x) => n + bnum(x.played), 0))) +
    stat('потрачено баллов', bnum(data.points != null ? data.points
      : (data.spenders || []).reduce((n, x) => n + bnum(x.points), 0)));
  $('#pToTitle').textContent = streamer ? 'Где заказывал сам' : 'Где заказал';
  const to = Array.isArray(data.to) ? data.to : [];
  $('#pTo').innerHTML = to.length ? to.map((x, i) => toRow(i, x)).join('')
    : '<div class="lb-empty">Пока нет данных</div>';
  const top = Array.isArray(data.tracks) ? data.tracks.slice(0, 5) : [];
  $('#pTop').innerHTML = top.length ? top.map((x, i) =>
    row(i, x.title || x.youtubeId, bnum(x.count) + ' раз')).join('')
    : '<div class="lb-empty">Пока нет данных</div>';
  renderList();
}

$('#pTabs').addEventListener('click', e => {
  const b = e.target.closest('button[data-tab]');
  if (!b) return;
  tab = b.dataset.tab;
  $('#pTabs').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  renderList();
});

(async () => {
  if (!name) { $('#pRole').textContent = 'Профиль не найден'; return; }
  try {
    const r = await fetch('/api/public/profile/' + encodeURIComponent(name), { cache: 'no-store' });
    if (!r.ok) throw new Error('Профиль не найден');
    data = await r.json();
    render();
  } catch (e) {
    $('#pRole').textContent = e.message || 'Не удалось загрузить профиль';
  }
})();
