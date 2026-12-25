/* 4555 — authentication screen. Uses $ / esc / api from common.js. */
'use strict';

let mode = 'login';

// Живой статус сайта на экране входа: версия и рабочий адрес,
// чтобы «всё отвалилось» проверялось одной строкой, без догадок.
fetch('/api/health', { cache: 'no-store' })
  .then(r => r.ok ? r.json() : null)
  .then(h => {
    const el = document.getElementById('siteStatus');
    if (!el || !h || !h.ok) return;
    el.hidden = false;
    el.innerHTML = `Сайт работает · v ${esc(h.v)} · <a href="https://77-221-143-59.nip.io/app">${esc(location.host)}</a> · <a href="/updates">График обновлений</a>`;
  })
  .catch(() => {});

function setMode(m) {
  mode = m;
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('on', b.dataset.m === m));
  $('#submit').textContent = m === 'login' ? 'Войти' : 'Создать аккаунт';
  $('#roleBox').hidden = m !== 'register';
  $('#msg').textContent = '';
}

document.querySelectorAll('.tab').forEach(b =>
  b.addEventListener('click', () => setMode(b.dataset.m)));

$('#eye').addEventListener('click', () => {
  const p = $('#p');
  p.type = p.type === 'password' ? 'text' : 'password';
  $('#eye').innerHTML = `<svg class="ic"><use href="#${p.type === 'password' ? 'i-eye' : 'i-eye-off'}"/></svg>`;
});

$('#form').addEventListener('submit', async e => {
  e.preventDefault();
  $('#msg').textContent = '';
  const btn = $('#submit');
  btn.disabled = true;
  btn.textContent = 'Подожди…';
  try {
    const r = await fetch('/api/auth/' + mode, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: $('#u').value.trim(), password: $('#p').value,
        code: $('#mfaCode').value.trim(),
        ...(mode === 'register' ? {
          accountType: (document.querySelector('input[name="accountType"]:checked') || {}).value || 'viewer'
        } : {})
      })
    });
    const d = await r.json().catch(() => null);
    if (r.ok) { location.href = '/app'; return; }
    if (d && d.mfa) {
      $('#mfaBox').hidden = false;
      $('#mfaCode').focus();
    }
    $('#msg').textContent = (d && d.error) || 'Сервер вернул некорректный ответ. Попробуй ещё раз.';
    $('#msg').className = 'msg';
  } catch {
    $('#msg').textContent = 'Нет связи с сервером, попробуй ещё раз';
  } finally {
    btn.disabled = false;
    btn.textContent = mode === 'login' ? 'Войти' : 'Создать аккаунт';
  }
});

const ERR = {
  access_denied: 'Ты отменил вход на странице Twitch',
  redirect_mismatch: 'Адрес перенаправления не совпадает с настройками приложения Twitch. Проверь Callback URL в консоли Twitch.',
  state: 'Сессия входа устарела, нажми «Войти через Twitch» ещё раз',
  code: 'Twitch не вернул код, смотри логи сервера',
  twitch: 'Twitch не отдал профиль, смотри логи сервера',
  denied: 'Вход через Twitch отменён'
};
const err = new URLSearchParams(location.search).get('error');
if (err) $('#msg').textContent = ERR[err] || 'Не удалось войти через Twitch. Попробуй ещё раз.';

// Уникальный адрес — браузер не подсунет закешированный редирект со старым state.
const tw = $('#twitchLogin');
tw.addEventListener('click', () => { tw.href = '/auth/twitch?_=' + Date.now(); });

// Возврат из Twitch у владельца с включённым 2FA: ждём второй фактор.
const mfaToken = new URLSearchParams(location.search).get('mfa');
if (mfaToken) {
  $('#mfaBox').hidden = false;
  $('#msg').textContent = 'Введи код из приложения аутентификации';
  $('#mfaSubmit').addEventListener('click', async () => {
    const btn = $('#mfaSubmit');
    btn.disabled = true;
    try {
      const r = await fetch('/api/mfa/verify', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: mfaToken, code: $('#mfaCode').value.trim() })
      });
      const d = await r.json().catch(() => null);
      if (r.ok) { location.href = '/app'; return; }
      $('#msg').textContent = (d && d.error) || 'Не удалось подтвердить код';
    } finally { btn.disabled = false; }
  });
}
