/* 4555 — компактная витрина: плитки, подробная карточка, подключение. */
'use strict';

const sq = new URLSearchParams(location.search);
const sUrl = $('#widgetUrl');
const sheet = $('#shopSheet');
const details = { rating: $('#detail-rating'), frames: $('#detail-frames'), packs: $('#detail-packs') };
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
  const link = widgetLink(name);
  sUrl.value = link;
  // Панель Twitch принимает не файл, а адрес картинки — она уже лежит на сайте.
  const img = $('#panelImg');
  if (img) img.value = location.origin + '/panels/rating-panel.png';
  // Twitch показывает голый URL, если ссылка не в квадратных скобках.
  const md = $('#panelMd');
  if (md) md.value = '[Рейтинг заказов 4555](' + link + ')';
  const open = $('#openTwitch');
  if (open) open.href = name ? 'https://www.twitch.tv/' + encodeURIComponent(name) : 'https://www.twitch.tv/';
}

setWidgetLink();

async function copyField(input, okText) {
  if (!input || !input.value) return;
  try {
    await navigator.clipboard.writeText(input.value);
    say(okText);
  } catch {
    input.select();
    document.execCommand('copy');
    say('Скопировано — нажми Ctrl+V');
  }
}

$('#copyUrl').addEventListener('click', () => copyField(sUrl, 'Ссылка скопирована — вставляй в OBS или в ссылку панели'));

document.addEventListener('click', e => {
  const btn = e.target.closest('button[data-copy]');
  if (!btn) return;
  const input = document.getElementById(btn.dataset.copy);
  const isImg = btn.dataset.copy === 'panelImg';
  copyField(input, isImg ? 'Адрес картинки скопирован — вставь в «Ссылка-изображения на»' : 'Ссылка скопирована — вставь в «Описание» панели');
});

// «Назад» в браузере закрывает карточку, а не уводит со страницы.
let sheetInHistory = false;
function openSheet(id, fromHistory) {
  if (!details[id]) return;
  const wasHidden = sheet.hidden;
  Object.values(details).forEach(el => { el.hidden = el !== details[id]; });
  sheet.hidden = false;
  say('');
  const close = sheet.querySelector('.sheet-close');
  if (close && wasHidden) close.focus();
  if (wasHidden && !fromHistory) {
    try { history.pushState({ shopSheet: id }, ''); sheetInHistory = true; } catch {}
  }
}

function closeSheet(fromHistory) {
  if (sheet.hidden) return;
  sheet.hidden = true;
  Object.values(details).forEach(el => { el.hidden = true; });
  say('');
  if (sheetInHistory) {
    sheetInHistory = false;
    if (!fromHistory) { try { history.back(); } catch {} }
  }
}
window.addEventListener('popstate', () => {
  if (!sheet.hidden) closeSheet(true);
});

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
if (initialOpen === 'rating' || initialOpen === 'frames' || initialOpen === 'packs') openSheet(initialOpen, true);
loadRole();
