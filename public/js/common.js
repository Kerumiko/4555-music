/* 4555 — shared helpers. Loaded with defer before every page script.
   These bindings are declared once here; page scripts reuse them. */
'use strict';

// Жёсткий обход кэша страницы: браузеры (особенно в OBS) любят держать старый
// HTML даже после деплоя. Как только версия меняется — один раз перезагружаем
// страницу с новым адресом, которого ещё нет в кэше.
const UI_VERSION = '20261208d';
if (location.pathname === '/app') {
  try {
    if (sessionStorage.getItem('uiVersion') !== UI_VERSION) {
      sessionStorage.setItem('uiVersion', UI_VERSION);
      const u = new URL(location.href);
      u.searchParams.set('v', UI_VERSION);
      location.replace(u.toString());
    }
  } catch {}
}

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
   errors always carry their HTTP status for callers that need to react. */
async function api(url, opts = {}) {
  const { noRedirect = false, ...fetchOpts } = opts;
  const r = await fetch(url, {
    cache: 'no-store',
    headers: fetchOpts.body ? { 'Content-Type': 'application/json' } : undefined,
    ...fetchOpts
  });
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
