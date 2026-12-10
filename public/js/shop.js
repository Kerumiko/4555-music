/* 4555 — витрина инструментов. Пока один бесплатный виджет рейтинга. */
'use strict';

initNickSearch();

const sq = new URLSearchParams(location.search);
const sInput = $('#shopChannel');
const sUrl = $('#widgetUrl');
const sFrame = $('#shopFrame');
const sDemo = $('#demoBoard');
const sMsg = $('#shopMsg');

function widgetLink(name) {
  const base = location.origin + '/widget/rating';
  return name ? base + '?channel=' + encodeURIComponent(name) + '&theme=dark' : base;
}

function showChannel(name, preview) {
  const clean = String(name || '').trim().replace(/^@/, '').slice(0, 40);
  sInput.value = clean;
  sUrl.value = widgetLink(clean);
  if (clean && preview) {
    sFrame.src = widgetLink(clean) + '&bg=transparent';
    sFrame.hidden = false;
    sDemo.hidden = true;
  } else {
    sFrame.hidden = true;
    sFrame.removeAttribute('src');
    sDemo.hidden = false;
  }
}

function saveChannel(name) {
  const url = new URL(location.href);
  if (name) url.searchParams.set('channel', name);
  else url.searchParams.delete('channel');
  history.replaceState(null, '', url);
}

showChannel(sq.get('channel') || '', true);

$('#shopPreview').addEventListener('click', () => {
  const name = sInput.value.trim().replace(/^@/, '');
  if (!name) {
    sMsg.className = 'msg err';
    sMsg.textContent = 'Введи ник канала или зрителя';
    return;
  }
  showChannel(name, true);
  saveChannel(name);
  sMsg.className = 'msg ok';
  sMsg.textContent = 'Готово — виджет ниже показывает данные этого канала';
});

sInput.addEventListener('keydown', e => { if (e.key === 'Enter') $('#shopPreview').click(); });

$('#copyUrl').addEventListener('click', async () => {
  const link = sUrl.value;
  if (!link) return;
  try {
    await navigator.clipboard.writeText(link);
    sMsg.className = 'msg ok';
    sMsg.textContent = 'Ссылка скопирована — вставляй в Twitch или OBS';
  } catch {
    sUrl.select();
    document.execCommand('copy');
    sMsg.className = 'msg ok';
    sMsg.textContent = 'Ссылка выделена — нажми Ctrl+C';
  }
});
