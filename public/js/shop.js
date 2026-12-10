/* 4555 — компактная витрина: плитки, подробная карточка, подключение. */
'use strict';

const sq = new URLSearchParams(location.search);
const sUrl = $('#widgetUrl');
const sheet = $('#shopSheet');
const details = { rating: $('#detail-rating'), frames: $('#detail-frames') };
let me = null;

function say(text, isErr) {
  const cls = 'msg' + (isErr ? ' err' : ' ok');
  for (const el of [$('#shopMsg'), $('#sheetMsg')]) {
    if (!el) continue;
    el.className = cls;
    el.textContent = text || '';
  }
}

function widgetLink(name) {
  const base = location.origin + '/widget/rating';
  return name ? base + '?channel=' + encodeURIComponent(name) + '&theme=dark' : base;
}

function setWidgetLink() {
  const name = me && me.user && me.user.accountType === 'streamer'
    ? (me.user.channel || me.user.username || '')
    : '';
  sUrl.value = widgetLink(name);
  const open = $('#openTwitch');
  if (open) open.href = name ? 'https://www.twitch.tv/' + encodeURIComponent(name) : 'https://www.twitch.tv/';
}

setWidgetLink();

$('#copyUrl').addEventListener('click', async () => {
  const link = sUrl.value;
  if (!link) return;
  try {
    await navigator.clipboard.writeText(link);
    say('Ссылка скопирована — вставляй в OBS или панель Twitch');
  } catch {
    sUrl.select();
    document.execCommand('copy');
    say('Ссылка выделена — нажми Ctrl+C');
  }
});

$('#copyPanel').addEventListener('click', async () => {
  const link = sUrl.value;
  if (!link) return;
  const code = '[Рейтинг заказов](' + link + ')';
  try {
    await navigator.clipboard.writeText(code);
    say('Код для панели скопирован — вставь его в панель Twitch');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = code;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    say('Код для панели скопирован — вставь его в панель Twitch');
  }
});

function openSheet(id) {
  if (!details[id]) return;
  Object.values(details).forEach(el => { el.hidden = el !== details[id]; });
  sheet.hidden = false;
  say('');
  const close = sheet.querySelector('.sheet-close');
  if (close) close.focus();
}

function closeSheet() {
  sheet.hidden = true;
  Object.values(details).forEach(el => { el.hidden = true; });
  say('');
}

function isStreamer() {
  return !!(me && me.user && me.user.accountType === 'streamer');
}

function canConnect() {
  if (isStreamer()) return true;
  if (me && me.user) {
    say('Эти инструменты пока только для стримеров. Зрительские функции появятся отдельно.', true);
    return false;
  }
  say('Сначала войди в кабинет как стример', true);
  return false;
}

async function loadRole() {
  // Гость не должен улетать на страницу входа: витрина публичная.
  try { me = await api('/api/shop/me', { noRedirect: true }); }
  catch { me = null; }
  const box = $('#shopRole');
  box.className = 'role-hint';
  if (isStreamer()) {
    box.innerHTML = '<span class="free">Стример</span> Все инструменты бесплатны — подключай в один клик.';
  } else if (me && me.user) {
    box.innerHTML = '<span class="soon-tag">Зритель</span> Пока здесь инструменты для стримеров. Зрительские функции появятся отдельно.';
    document.querySelectorAll('.tile').forEach(t => t.classList.add('locked'));
  } else {
    box.innerHTML = '<span class="soon-tag">Гость</span> Войди в кабинет как стример, чтобы подключить инструмент. <a href="/">Войти</a>';
  }
  setWidgetLink();
}

$('#shopCats').addEventListener('click', e => {
  const b = e.target.closest('button[data-cat]');
  if (!b) return;
  const cat = b.dataset.cat;
  $('#shopCats').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  document.querySelectorAll('.tile[data-cat]').forEach(tile => {
    tile.hidden = cat !== 'all' && tile.dataset.cat !== cat;
  });
});

document.addEventListener('click', async e => {
  const open = e.target.closest('[data-open]');
  if (open) { openSheet(open.dataset.open); return; }
  if (e.target.closest('[data-close]')) { closeSheet(); return; }

  const connect = e.target.closest('button[data-connect]');
  if (!connect) return;
  if (!canConnect()) return;

  const id = String(connect.dataset.connect || '').replace(/^frame:/, '');
  const button = connect;
  const old = button.textContent;
  button.disabled = true;
  button.textContent = 'Подключаю…';
  try {
    await api('/api/shop/connect', { method: 'POST', body: JSON.stringify({ id }) });
    button.textContent = 'Подключено';
    say('Инструмент подключён — он в библиотеке кабинета');
  } catch (err) {
    say(err.message || 'Не удалось подключить', true);
    button.disabled = false;
    button.textContent = old;
  }
});

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !sheet.hidden) closeSheet();
});

const initialOpen = sq.get('open');
if (initialOpen === 'rating' || initialOpen === 'frames') openSheet(initialOpen);
loadRole();
