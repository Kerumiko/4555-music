/* 4555 — shared helpers. Loaded with defer before every page script.
   These bindings are declared once here; page scripts reuse them. */
'use strict';

try {
  const saved = localStorage.getItem('theme');
  if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved;
} catch {}

const $ = s => document.querySelector(s);

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

let authRedirected = false;
function redirectToLogin() {
  if (authRedirected) return;
  authRedirected = true;
  location.href = '/';
}

/* Every authenticated API call goes through here: 401 means one redirect,
   errors always carry their HTTP status for callers that need to react.
   A dropped connection (Render cold start, unstable mobile/VPN-less network)
   is retried once for idempotent GETs: without this the panel waits a whole
   poll tick and logs a red network error for a request that would succeed
   a second later. Writes are never retried — they must not be duplicated. */
async function api(url, opts = {}) {
  const { noRedirect = false, ...fetchOpts } = opts;
  const idempotent = !fetchOpts.method || String(fetchOpts.method).toUpperCase() === 'GET';
  const request = () => fetch(url, {
    cache: 'no-store',
    headers: fetchOpts.body ? { 'Content-Type': 'application/json' } : undefined,
    ...fetchOpts
  });
  let r;
  try {
    r = await request();
  } catch (e) {
    if (!idempotent) throw e;
    await new Promise(resolve => setTimeout(resolve, 350));
    r = await request();
  }
  let d = {};
  try { d = await r.json(); } catch { /* empty or non-JSON response */ }
  const publicRoute = /^\/api\/(?:auth\/(?:login|register)|public\/|player\/)/.test(url);
  if (r.status === 401 && !noRedirect && !publicRoute) redirectToLogin();
  if (!r.ok) throw new ApiError(d.error || 'Ошибка ' + r.status, r.status);
  return d;
}

let toastTimer = null;
function toast(text, isErr) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = text;
  el.className = 'toast on' + (isErr ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, 2600);
}

/* Small cookie helpers kept for completeness; session state lives in HttpOnly
   cookies set by the server, so these are for non-sensitive UI preferences. */
function getCookie(name) {
  const part = document.cookie.split(';').find(c => c.trim().startsWith(name + '='));
  if (!part) return '';
  try { return decodeURIComponent(part.trim().slice(name.length + 1)); }
  catch { return ''; }
}
function setCookie(name, value, days = 30) {
  const exp = new Date(Date.now() + days * 864e5).toUTCString();
  document.cookie = `${name}=${encodeURIComponent(value)}; expires=${exp}; Path=/; SameSite=Lax`;
}
function eraseCookie(name) {
  document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; SameSite=Lax`;
}

/* Публичный поиск по нику: работает на странице заказа и в профиле.
   Показывает только имена и счётчики, в результатах — ссылки на профили. */
function initNickSearch() {
  const input = document.getElementById('findName');
  const box = document.getElementById('findResults');
  if (!input || !box) return;
  let timer = null;
  const render = d => {
    const channels = Array.isArray(d.channels) ? d.channels : [];
    const viewers = Array.isArray(d.viewers) ? d.viewers : [];
    const link = (x, kind) => `<a class="search-hit" href="/p/${encodeURIComponent(x.name)}">` +
      `<span>${esc(x.name)}</span><span class="muted">${kind === 'streamer' ? 'стример' : 'зритель'} · ${Number(x.orders) || 0} зак.</span></a>`;
    box.innerHTML = (channels.length || viewers.length)
      ? channels.map(x => link(x, x.accountType || 'viewer')).join('') +
        viewers.map(x => link(x, 'viewer')).join('')
      : '<div class="muted search-empty">Ничего не найдено</div>';
  };
  input.addEventListener('input', () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 2) { box.innerHTML = ''; return; }
    timer = setTimeout(async () => {
      try {
        const r = await fetch('/api/public/search?q=' + encodeURIComponent(q), { cache: 'no-store' });
        if (r.ok) render(await r.json());
      } catch { /* сеть вернётся — следующий ввод повторит запрос */ }
    }, 250);
  });
}
