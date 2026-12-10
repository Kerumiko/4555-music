/* 4555 — витрина инструментов: категории, подключение, предпросмотр. */
'use strict';

const sq = new URLSearchParams(location.search);
const sInput = $('#shopChannel');
const sUrl = $('#widgetUrl');
const sFrame = $('#shopFrame');
const sDemo = $('#demoBoard');
const sMsg = $('#shopMsg');

function say(text, isErr) {
  sMsg.className = 'msg' + (isErr ? ' err' : ' ok');
  sMsg.textContent = text;
}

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
  if (!name) { say('Введи ник канала или зрителя', true); return; }
  showChannel(name, true);
  saveChannel(name);
  say('Готово — виджет ниже показывает данные этого канала');
});
sInput.addEventListener('keydown', e => { if (e.key === 'Enter') $('#shopPreview').click(); });

$('#copyUrl').addEventListener('click', async () => {
  const link = sUrl.value;
  if (!link) return;
  try {
    await navigator.clipboard.writeText(link);
    say('Ссылка скопирована — вставляй в Twitch или OBS');
  } catch {
    sUrl.select();
    document.execCommand('copy');
    say('Ссылка выделена — нажми Ctrl+C');
  }
});

$('#shopCats').addEventListener('click', e => {
  const b = e.target.closest('button[data-cat]');
  if (!b) return;
  const cat = b.dataset.cat;
  $('#shopCats').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  document.querySelectorAll('.card[data-cat]').forEach(card => {
    card.hidden = cat !== 'all' && card.dataset.cat !== cat;
  });
});

document.addEventListener('click', async e => {
  const connect = e.target.closest('button[data-connect]');
  const twitch = e.target.closest('button[data-twitch]');
  if (!connect && !twitch) return;
  const raw = connect ? connect.dataset.connect : twitch.dataset.twitch;
  const id = String(raw || '').replace(/^frame:/, '');
  const button = connect || twitch;
  const old = button.textContent;
  button.disabled = true;
  button.textContent = 'Подключаю…';
  try {
    const d = await api('/api/shop/connect', {
      method: 'POST',
      body: JSON.stringify({ id, twitch: !!twitch })
    });
    if (twitch && d.twitch && d.twitch.needTwitch) {
      say('Нужно повторное подключение Twitch с правом на описание — открываю…', true);
      location.href = '/auth/twitch?link=1';
      return;
    }
    if (twitch && d.twitch && d.twitch.ok === false) {
      say(d.twitch.error || 'Не удалось обновить описание', true);
      return;
    }
    button.textContent = 'Подключено';
    say(twitch ? 'Ссылка добавлена в описание канала' : 'Инструмент подключён — он в библиотеке кабинета');
  } catch (err) {
    say(err.message || 'Не удалось подключить', true);
    button.disabled = false;
    button.textContent = old;
  }
});
