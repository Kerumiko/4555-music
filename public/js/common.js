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
  const RECENT_KEY = '4555:recentSearch';
  let timer = null;
  let seq = 0;
  let channelsCache = null;
  const itemsByName = new Map();

  const loadRecent = () => {
    try {
      const arr = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
      return Array.isArray(arr) ? arr.filter(x => x && x.name).slice(0, 6) : [];
    } catch { return []; }
  };
  const saveRecent = x => {
    try {
      const cur = loadRecent().filter(r => String(r.name).toLowerCase() !== String(x.name).toLowerCase());
      cur.unshift({ name: x.name, avatar: x.avatar || '', cost: x.cost, orders: Number(x.orders) || 0 });
      localStorage.setItem(RECENT_KEY, JSON.stringify(cur.slice(0, 6)));
    } catch {}
  };

  const ava = x => (x.avatar && /^https:\/\//i.test(x.avatar))
    ? `<img class="search-ava" src="${esc(x.avatar)}" alt="" loading="lazy">`
    : `<span class="search-ava search-ava-txt" aria-hidden="true">${esc(String(x.name || '?').trim().slice(0, 1).toUpperCase() || '?')}</span>`;

  const link = (x, kind) => {
    itemsByName.set(String(x.name).toLowerCase(), x);
    const isChannel = kind === 'channel';
    const orders = Number(x.orders) || 0;
    const price = isChannel && x.cost !== undefined && x.cost !== null && Number.isFinite(Number(x.cost))
      ? `<span class="search-price">${Number(x.cost)} монет</span>` : '';
    const sub = isChannel ? `${orders} зак.` : `${orders} зак. · зритель`;
    return `<a class="search-hit search-hit-rich" href="/p/${encodeURIComponent(x.name)}" data-search-profile="${esc(x.name)}">` +
      `<span class="search-hit-who">${ava(x)}<span class="search-hit-meta"><b class="search-hit-n">${esc(x.name)}</b>` +
      `<span class="search-hit-sub">${sub}</span></span></span>` +
      `<span class="search-hit-side">${price}<span class="sm primary search-open-btn">Открыть</span></span></a>`;
  };

  const group = (title, listHtml, emptyText) =>
    `<section class="search-group"><div class="search-group-t">${esc(title)}</div>` +
    `<div class="search-group-list">${listHtml || `<div class="muted search-empty">${esc(emptyText || '')}</div>`}</div></section>`;

  const renderResults = d => {
    const channels = Array.isArray(d.channels) ? d.channels : [];
    const viewers = Array.isArray(d.viewers) ? d.viewers : [];
    const chHtml = channels.map(x => link(x, 'channel')).join('');
    const vwHtml = viewers.map(x => link(x, 'viewer')).join('');
    if (!channels.length && !viewers.length) {
      box.innerHTML = `<div class="search-empty">Ничего не найдено по этому нику</div>`;
      return;
    }
    box.innerHTML = group('Каналы', chHtml, 'Каналы не найдены') + group('Зрители', vwHtml, 'Зрители не найдены');
  };

  const renderIdle = async () => {
    const recent = loadRecent();
    const mySeq = ++seq;
    let chans = channelsCache;
    if (!chans) {
      try {
        const r = await fetch('/api/public/channels', { cache: 'no-store' });
        if (r.ok) { chans = (await r.json()).channels || []; channelsCache = chans; }
      } catch {}
    }
    if (input.value.trim().length >= 2 || mySeq !== seq) return;
    const recentHtml = recent.map(x => link(x, 'channel')).join('');
    const availHtml = (chans || []).slice(0, 6).map(x => link(x, 'channel')).join('');
    box.innerHTML = (recent.length ? group('Недавние', recentHtml) : '') +
      group('Доступные каналы', availHtml, 'Доступные каналы скоро появятся');
  };

  box.addEventListener('click', e => {
    const a = e.target.closest('.search-hit');
    if (!a) return;
    const item = itemsByName.get(String(a.dataset.searchProfile || '').toLowerCase());
    if (item) saveRecent(item);
  });

  input.addEventListener('input', () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 2) { renderIdle(); return; }
    timer = setTimeout(async () => {
      const mySeq = ++seq;
      try {
        const r = await fetch('/api/public/search?q=' + encodeURIComponent(q), { cache: 'no-store' });
        if (!r.ok || mySeq !== seq) return;
        renderResults(await r.json());
      } catch { /* сеть вернётся — следующий ввод повторит запрос */ }
    }, 220);
  });
  renderIdle();
}
