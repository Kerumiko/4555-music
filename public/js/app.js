/* 4555 — streamer console. Uses $ / esc / api / toast from common.js. */
'use strict';

let me = null;
let lastState = null;
let loadToken = 0;
let loadTimer = null;
let loadInFlight = false;
let actionBusy = false;
let obsBusy = false;
let obsConnected = false;      // OBS WebSocket подключён в этой сессии
let obsPassword = '';          // OBS password lives in memory only, never in localStorage
let subOpen = false;
let prevNowId = null;
let wsStopped = false;
let wsRetries = 0;
let pollTimer = null;
let frameDirty = false;          // пользователь правит рамку — опрос не должен её перезаписать
let filtersDirty = false;        // пользователь правит фильтры модерации — опрос не лезет
let lastFramePreviewUrl = undefined; // не дёргаем картинку повторно на каждом опросе
// Формы настроек, которые пользователь уже изменил, но ещё не сохранил.
// Раньше 5-секундный опрос перерисовывал поля и возвращал галочки обратно
// (снял «AI-ответы» — через пару секунд она снова стоит, и сохраняется true).
const dirtyForms = new Set();
const SETTINGS_FORMS = ['rewardForm', 'skipRewardForm', 'queueSettingsForm', 'frameSettingsForm',
  'chatSettingsForm', 'extraSettingsForm', 'banForm', 'modFiltersForm'];
const formClean = id => !dirtyForms.has(id);

// Опрос — страховка на случай, если WebSocket молчит. Функция живёт на верхнем
// уровне: её вызывают и connectApp(), и обработчик onclose, и init().
function setPoll(ms) {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(scheduleLoad, ms);
}

const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const pct = v => Math.max(0, Math.min(100, num(v)));
const ytUrl = id => YT_ID.test(String(id || '')) ? 'https://youtu.be/' + String(id) : '';

/* Only build a YouTube link for IDs that match the real YouTube format. */
function ytButton(id) {
  const url = ytUrl(id);
  return url
    ? `<a class="yt" href="${esc(url)}" target="_blank" rel="noopener" title="Открыть на YouTube" aria-label="Открыть на YouTube"><svg class="ic f"><use href="#i-play"/></svg></a>`
    : '';
}

const ic = name => `<svg class="ic"><use href="#i-${name}"/></svg>`;
// Превью берём со своего сервера: прямое i.ytimg.com часто висит без ВПН
// даже при включённой запретке, и в консоли сыплются ERR_TIMED_OUT.
const thumbUrl = id => YT_ID.test(String(id || '')) ? '/api/thumb/' + String(id) + '.jpg' : '';

/* Never let a render overwrite a control the user is currently editing. */
function setField(sel, value) {
  const el = $(sel);
  if (el && document.activeElement !== el) el.value = value ?? '';
}
function setCheck(sel, checked) {
  const el = $(sel);
  if (el && document.activeElement !== el) el.checked = !!checked;
}
function setSelect(sel, value) {
  const el = $(sel);
  if (el && document.activeElement !== el) el.value = value ?? '';
}
// Любая правка в форме настроек помечает её «грязной»: опрос и WS-обновления
// больше не перезаписывают поля, пока пользователь не нажмёт «Сохранить».
for (const evName of ['input', 'change']) {
  document.addEventListener(evName, e => {
    const form = e.target && e.target.closest ? e.target.closest('form') : null;
    if (!form || !SETTINGS_FORMS.includes(form.id)) return;
    dirtyForms.add(form.id);
    if (form.id === 'frameSettingsForm') frameDirty = true;
    if (form.id === 'modFiltersForm') filtersDirty = true;
  }, true);
}

/* Рамка плеера: встроенные файлы и своя https-картинка. Сервер хранит только
   идентификатор/ссылку, поэтому здесь повторяем ту же проверку для предпросмотра. */
const FRAME_PRESETS = Object.freeze({
  '': '/frames/frame-neon.svg',
  enot: '/frames/raccoon_player_frame_1920x1080.png',
  enotNewYear: '/frames/frame-enot-newyear.png',
  neon: '/frames/frame-neon.svg',
  gold: '/frames/frame-gold.svg',
  ice: '/frames/frame-ice.svg',
  fantasy: '/frames/frame-fantasy.png',
  spring: '/frames/frame-spring.svg',
  summer: '/frames/frame-summer.svg',
  autumn: '/frames/frame-autumn.svg',
  winter: '/frames/frame-winter.svg',
  halloween: '/frames/frame-halloween.svg',
  birthday: '/frames/frame-birthday.svg',
  none: ''
});
function safeCustomFrame(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 600) return '';
  if (/^\/frames\/custom\/[a-f0-9]{64}\.(png|jpe?g|webp|gif|svg|avif)$/i.test(s)) return s;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' || u.username || u.password) return '';
    if (!/\.(png|jpe?g|webp|gif|svg|avif)$/i.test(u.pathname)) return '';
    return s;
  } catch { return ''; }
}
function paintFramePreview() {
  const sel = $('#setPlayerFrame') ? $('#setPlayerFrame').value : '';
  const wrap = $('#frameCustomWrap');
  if (wrap) wrap.hidden = sel !== 'custom';
  const raw = sel === 'custom' ? ($('#setFrameUrl') ? $('#setFrameUrl').value : '') : sel;
  const url = sel === 'custom' ? safeCustomFrame(raw) : (FRAME_PRESETS[sel] || '');
  const img = $('#framePreviewImg');
  const empty = $('#framePreviewEmpty');
  if (!img || !empty) return;
  if (!url) {
    if (lastFramePreviewUrl !== '') {
      img.onerror = null;
      img.hidden = true;
      img.removeAttribute('src');
      empty.hidden = false;
      lastFramePreviewUrl = '';
    }
    return;
  }
  if (lastFramePreviewUrl === url && !img.hidden && empty.hidden) return;
  lastFramePreviewUrl = url;
  empty.hidden = true;
  img.hidden = false;
  img.onerror = () => { img.onerror = null; img.src = FRAME_PRESETS['']; };
  img.src = url;
}
/* Фильтры модерации: галочка = «бот считает это нарушением». Снятая
   категория уходит и в запрос к ИИ, и в итоговый вердикт. */
const MOD_CATS = ['adult', 'violence', 'smoking', 'alcohol', 'drugs',
  'gambling', 'politics', 'extremism', 'profanity', 'hate'];
function modFilterInputs() {
  return Array.from(document.querySelectorAll('[data-mod-cat]'));
}
function applyModFilters(disabled) {
  const off = new Set((Array.isArray(disabled) ? disabled : []).map(String));
  for (const el of modFilterInputs()) {
    if (document.activeElement === el) continue;
    el.checked = !off.has(el.getAttribute('data-mod-cat'));
  }
  filtersDirty = false;
}

function applyFrameFields(raw) {
  const value = String(raw || '');
  const sel = Object.prototype.hasOwnProperty.call(FRAME_PRESETS, value) ? value : 'custom';
  setSelect('#setPlayerFrame', sel);
  setField('#setFrameUrl', sel === 'custom' ? value : '');
  const wrap = $('#frameCustomWrap');
  if (wrap) wrap.hidden = sel !== 'custom';
  paintFramePreview();
  frameDirty = false;
}

/* One busy flag per clicked button prevents double submits. */
async function withButton(btn, task) {
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  try { await task(); }
  catch (e) { toast(e.message, true); }
  finally { btn.disabled = false; }
}
function submitButton(e) {
  return e.submitter || e.target.querySelector('button[type="submit"]');
}

// Монеты не нужно спрашивать на каждом тике: 10 секунд достаточно, а после
// заказа/бонуса вызываем принудительно.
let lastCoinsAt = 0;
async function loadCoins(force = false) {
  if (!force && Date.now() - lastCoinsAt < 10000) return;
  lastCoinsAt = Date.now();
  try {
    const d = await api('/api/currency');
    $('#stCoins').textContent = num(d.balance);
  }
  catch { /* при 401 api() уже уводит на вход */ }
}

const MY_STATUS = {
  queued: 'В очереди', pending: 'На проверке', starting: 'Запускается',
  playing: 'Играет', done: 'Сыграно', skipped: 'Пропущено',
  removed: 'Снято', rejected: 'Отклонено', failed: 'Ошибка', interrupted: 'Прервано'
};
const MY_VIA = { site: 'сайт', twitch: 'Twitch-награда', chat: 'чат', web: 'страница заказа', fallback: 'эфир' };
const MO_TAG = {
  done: 'clean', playing: 'playing', starting: 'pending', pending: 'pending',
  rejected: 'flagged', failed: 'flagged'
};
const MO_PAGE = 20;
let moOrders = [];
let moFilter = 'all';
let moShown = MO_PAGE;
const moThumbOk = id => /^[A-Za-z0-9_-]{11}$/.test(String(id || ''));
function moDay(ts) {
  if (!ts) return 'Без даты';
  const d = new Date(ts);
  const now = new Date();
  const a = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const b = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const days = Math.round((b - a) / 86400000);
  if (days === 0) return 'Сегодня';
  if (days === 1) return 'Вчера';
  return d.toLocaleDateString('ru-RU', { day: '2-digit', month: 'long', year: 'numeric' });
}
const moClock = ts => ts
  ? new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
  : '';
function moRow(o, compact) {
  const status = MY_STATUS[o.status] || o.status || '';
  const via = MY_VIA[o.via] || o.via || 'сайт';
  const thumb = moThumbOk(o.youtubeId)
    ? `<img class="mo-thumb" src="https://i.ytimg.com/vi/${esc(o.youtubeId)}/mqdefault.jpg" alt="" loading="lazy" referrerpolicy="no-referrer">`
    : '<span class="mo-thumb mo-thumb-ph" aria-hidden="true"><svg class="ic"><use href="#i-play"/></svg></span>';
  return `<div class="mo-row${compact ? ' compact' : ''}"${o.channel ? ` data-profile="${esc(o.channel)}"` : ''}>
    ${thumb}
    <div class="mo-body">
      <div class="mo-title">${esc(o.title || 'Без названия')}</div>
      <div class="mo-meta">
        <span class="mo-chan">@${esc(o.channel || 'канал')}</span>
        <span class="mo-via">${esc(via)}${o.points ? ' · ' + num(o.points) + ' б.' : ''}</span>
        <span class="tag ${MO_TAG[o.status] || ''}">${esc(status)}</span>
        <span class="mo-date">${esc(moClock(o.createdAt))}</span>
      </div>
    </div>
  </div>`;
}
function renderMyOrders() {
  const list = moOrders.filter(o => moFilter === 'all' || o.status === moFilter);
  const part = list.slice(0, moShown);
  let html = '';
  let day = '';
  for (const o of part) {
    const d = moDay(o.createdAt);
    if (d !== day) { html += `<div class="mo-day">${esc(d)}</div>`; day = d; }
    html += moRow(o);
  }
  $('#myOrders').innerHTML = html || `<div class="empty">${moOrders.length
    ? 'По этому фильтру заказов нет'
    : 'Ты ещё ничего не заказывал — заказы с любого канала появятся здесь.'}</div>`;
  const recent = $('#myOrdersRecent');
  if (recent) {
    recent.innerHTML = moOrders.length
      ? moOrders.slice(0, 4).map(o => moRow(o, true)).join('')
      : '<div class="empty">Пока нет заказов</div>';
  }
  const more = $('#moMoreWrap');
  if (more) {
    more.hidden = list.length <= moShown;
    if (!more.hidden) $('#moMore').textContent = `Показать ещё (${list.length - moShown})`;
  }
}

function bindProfileButtons(box) {
  if (!box) return;
  box.addEventListener('click', e => {
    const b = e.target.closest('button[data-profile]');
    if (!b || !b.dataset.profile) return;
    openProfile(b.dataset.profile);
  });
}

// Публичный профиль прямо в кабинете: из панели никуда не уходим, а страница
// /p/ остаётся для внешних ссылок и поиска.
let pmData = null;
let pmTab = 'requesters';
function pmRow(i, title, value, profileName) {
  const t = profileName
    ? `<button class="pm-name" type="button" title="${esc(title)}" data-pmprofile="${esc(profileName)}">${esc(title)}</button>`
    : `<span class="pm-name" title="${esc(title)}">${esc(title)}</span>`;
  return `<div class="pm-row"><span class="pm-rank">${i + 1}</span>${t}` +
    `<span class="pm-val">${esc(value)}</span></div>`;
}
function renderPmList() {
  if (!pmData) return;
  const list = Array.isArray(pmData[pmTab]) ? pmData[pmTab] : [];
  $('#pmList').innerHTML = list.length ? list.map((x, i) => {
    if (pmTab === 'tracks') return pmRow(i, x.title || x.youtubeId, (Number(x.count) || 0) + ' раз');
    if (pmTab === 'spenders') return pmRow(i, x.name, (Number(x.points) || 0) + ' б.');
    return pmRow(i, x.name, (Number(x.orders) || 0) + ' зак.');
  }).join('') : '<div class="pm-empty">Пока нет данных</div>';
}
function renderPm() {
  if (!pmData) return;
  const streamer = pmData.accountType === 'streamer';
  const total = Number(pmData.total) || 0;
  const listened = (pmData.requesters || []).reduce((n, x) => n + (Number(x.played) || 0), 0);
  const spent = pmData.points != null ? Number(pmData.points) || 0
    : (pmData.spenders || []).reduce((n, x) => n + (Number(x.points) || 0), 0);
  $('#pmName').textContent = '@' + pmData.username;
  $('#pmRole').textContent = (streamer ? 'стример' : 'зритель') +
    (pmData.channel && pmData.channel !== pmData.username ? ` · канал ${pmData.channel}` : '');
  $('#pmBadges').innerHTML =
    `<span class="pm-badge">${streamer ? 'стример' : 'зритель'}</span>` +
    `<span class="pm-badge">${(pmData.requesters || []).length} в рейтинге</span>`;
  const ord = $('#pmOrder');
  if (ord) {
    const can = streamer && !!pmData.publicOrders;
    ord.hidden = !can;
    if (can) ord.href = '/u/' + encodeURIComponent(pmData.username || '');
  }
  $('#pmStats').innerHTML =
    `<div class="pm-stat rank"><b>${pmData.rank ? '#' + num(pmData.rank) : '—'}</b><span>место в рейтинге</span></div>` +
    `<div class="pm-stat"><b>${num(total)}</b><span>всего заказов</span></div>` +
    `<div class="pm-stat ok"><b>${num(listened)}</b><span>прослушано</span></div>` +
    `<div class="pm-stat warn"><b>${num(spent)}</b><span>потрачено баллов</span></div>`;
  $('#pmToTitle').textContent = streamer ? 'Где заказывал сам' : 'Где заказывал';
  const to = Array.isArray(pmData.to) ? pmData.to : [];
  $('#pmTo').innerHTML = to.length ? to.map((x, i) =>
    pmRow(i, x.name, (Number(x.orders) || 0) + ' зак.', x.name)).join('')
    : '<div class="pm-empty">Пока нет данных</div>';
  const top = Array.isArray(pmData.tracks) ? pmData.tracks.slice(0, 5) : [];
  $('#pmTop').innerHTML = top.length ? top.map((x, i) =>
    pmRow(i, x.title || x.youtubeId, (Number(x.count) || 0) + ' раз')).join('')
    : '<div class="pm-empty">Пока нет данных</div>';
  renderPmList();
}
// «Назад» в браузере закрывает окно, а не уводит со страницы.
let profileInHistory = false;
let shopDetailInHistory = false;
async function openProfile(name, fromHistory) {
  if (!name) return;
  const wrap = $('#pModal');
  if (!wrap) return;
  const wasHidden = wrap.hidden;
  wrap.hidden = false;
  document.body.classList.add('pm-open');
  if (wasHidden) {
    if (!fromHistory) {
      try { history.pushState({ profile: name }, ''); profileInHistory = true; } catch {}
    }
    const x = wrap.querySelector('.pm-x');
    if (x) x.focus();
  }
  $('#pmName').textContent = '@' + name;
  $('#pmRole').textContent = 'Загрузка…';
  $('#pmBadges').innerHTML = '';
  const pmOrd = $('#pmOrder');
  if (pmOrd) pmOrd.hidden = true;
  $('#pmStats').innerHTML = '';
  const loading = '<div class="pm-empty">Загрузка…</div>';
  $('#pmTop').innerHTML = loading;
  $('#pmTo').innerHTML = loading;
  $('#pmList').innerHTML = loading;
  const own = me && String(me.username || '').toLowerCase() === String(name).toLowerCase();
  paintUserAvatar($('#pmAva'), { username: name, avatar: own ? me.avatar : '' });
  try {
    const r = await fetch('/api/public/profile/' + encodeURIComponent(name), { cache: 'no-store' });
    if (!r.ok) throw new Error(r.status === 404 ? 'Профиль не найден' : 'Не удалось загрузить профиль');
    pmData = await r.json();
    pmTab = 'requesters';
    document.querySelectorAll('#pmTabs [data-pm-tab]')
      .forEach(b => b.classList.toggle('on', b.dataset.pmTab === 'requesters'));
    renderPm();
  } catch (e) {
    pmData = null;
    $('#pmRole').textContent = e.message || 'Не удалось загрузить профиль';
    $('#pmTop').innerHTML = '';
    $('#pmTo').innerHTML = '';
    $('#pmList').innerHTML = '';
  }
}
function closeProfile(fromHistory) {
  const wrap = $('#pModal');
  if (!wrap || wrap.hidden) return;
  wrap.hidden = true;
  pmData = null;
  document.body.classList.remove('pm-open');
  if (profileInHistory) {
    profileInHistory = false;
    if (!fromHistory) { try { history.back(); } catch {} }
  }
}
$('#pModal').addEventListener('click', e => {
  if (e.target.closest('[data-pclose]')) { closeProfile(); return; }
  const tab = e.target.closest('[data-pm-tab]');
  if (tab) {
    pmTab = tab.dataset.pmTab || 'requesters';
    document.querySelectorAll('#pmTabs [data-pm-tab]')
      .forEach(b => b.classList.toggle('on', b === tab));
    renderPmList();
    return;
  }
  const p = e.target.closest('[data-pmprofile]');
  if (p) openProfile(p.dataset.pmprofile);
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { closeProfile(); closeShopDetail(); }
});

async function loadMyOrders() {
  const box = $('#myOrders');
  if (!box) return;
  try {
    const d = await api('/api/my/orders');
    const st = d.stats || {};
    const rating = d.rating || {};
    $('#moTotal').textContent = num(st.total);
    $('#moPlayed').textContent = num(st.played);
    $('#moChannels').textContent = num(st.channels);
    $('#myRatingPlace').textContent = rating.place ? '#' + num(rating.place) : '—';
    $('#myRatingHint').textContent = rating.nick
      ? (rating.accountType === 'streamer' ? 'место среди стримеров' : 'место среди зрителей') + ' · @' + rating.nick
      : 'Публичный профиль появится после первого заказа';
    const profileBtn = $('#btnMyProfile');
    profileBtn.disabled = !rating.nick;
    profileBtn.dataset.profile = rating.nick || '';
    const chans = $('#myOrderChannels');
    chans.innerHTML = (d.channels || []).length ? d.channels.map(c => {
      const initial = String(c.name || '?').slice(0, 1).toUpperCase() || '?';
      return `<button class="mo-chan-card" type="button" data-profile="${esc(c.name)}">
        <span class="mo-chan-av" aria-hidden="true">${esc(initial)}</span>
        <span class="mo-chan-body">
          <span class="mo-chan-name">@${esc(c.name)}</span>
          <span class="mo-chan-stats">${num(c.orders)} зак. · ${num(c.points)} б.</span>
        </span>
      </button>`;
    }).join('') : '<div class="empty">Пока ни одного канала</div>';
    moOrders = Array.isArray(d.orders) ? d.orders : [];
    moShown = MO_PAGE;
    renderMyOrders();
  } catch {
    box.innerHTML = '<div class="empty">Не удалось загрузить заказы</div>';
  }
}
bindProfileButtons($('#myOrderChannels'));
bindProfileButtons($('#btnMyProfile'));
$('#moFilters').addEventListener('click', e => {
  const b = e.target.closest('[data-mo-filter]');
  if (!b) return;
  moFilter = b.dataset.moFilter || 'all';
  moShown = MO_PAGE;
  document.querySelectorAll('#moFilters [data-mo-filter]')
    .forEach(x => x.classList.toggle('primary', x === b));
  renderMyOrders();
});
$('#moMore').addEventListener('click', () => { moShown += MO_PAGE; renderMyOrders(); });
for (const box of ['#myOrders', '#myOrdersRecent']) {
  const el = $(box);
  if (el) el.addEventListener('click', e => {
    const row = e.target.closest('.mo-row[data-profile]');
    if (!row || !row.dataset.profile) return;
    openProfile(row.dataset.profile);
  });
}

const LIB_NAMES = {
  rating: 'Рейтинг заказов', enot: 'Енот',
  enotNewYear: 'Енот: Новый год', neon: 'Неон',
  gold: 'Золото', ice: 'Лёд', fantasy: 'Фэнтези', none: 'Без рамки'
};
const LIB_FRAMES = ['neon', 'gold', 'ice', 'fantasy', 'enot', 'enotNewYear', 'none'];
let libItems = {};
let libActiveFrame = '';

function activeFrameOf(s) {
  const raw = String(s && s.playerFrame || '');
  return LIB_FRAMES.includes(raw) ? raw : 'neon';
}
// Одна рамка используется в плеере одновременно; остальные могут быть
// добавлены в канал, но не активны. Раньше эти два состояния смешивались.
function paintConnectedTools() {
  const box = $('#libList');
  if (!box) return;
  const rows = [];
  if (libActiveFrame !== 'none') {
    rows.push(`<div class="li"><span class="li-t"><span class="li-n">${esc(LIB_NAMES[libActiveFrame] || libActiveFrame)}</span>` +
      `<span class="li-s">Рамка · используется в плеере</span></span>` +
      `<span class="tag clean">Используется</span></div>`);
  }
  box.innerHTML = rows.length ? rows.join('') : '<div class="empty">Пока ничего не подключено — выбери инструмент в каталоге ниже.</div>';

  const catalog = $('#toolsCatalogGrid');
  if (catalog) {
    catalog.querySelectorAll('[data-tool-frame]').forEach(card => {
      const id = card.dataset.toolFrame;
      const active = id === libActiveFrame;
      const btn = card.querySelector('button[data-lib]');
      if (btn) {
        btn.textContent = active ? 'Используется' : 'Выбрать';
        btn.classList.toggle('primary', active);
        btn.classList.toggle('ok', false);
        btn.disabled = active;
      }
      card.classList.toggle('is-active', active);
      let status = card.querySelector('.tool-state');
      if (active) {
        if (!status) {
          status = document.createElement('span');
          status.className = 'tag clean tool-state';
          card.querySelector('.tool-body').append(status);
        }
        status.textContent = `${LIB_NAMES[id] || id} · используется`;
      } else if (status) status.remove();
    });
  }
}
async function loadLibrary() {
  const box = $('#libList');
  if (!box) return;
  try {
    const d = await api('/api/queue');
    const s = d.settings || {};
    libItems = s.shopItems || {};
    libActiveFrame = activeFrameOf(s);
    paintConnectedTools();
  } catch {
    box.innerHTML = '<div class="empty">Не удалось загрузить инструменты</div>';
  }
}

async function chooseLib(id, btn) {
  if (!shopStreamer()) { shopSay('Инструменты доступны стримерам.', true); return; }
  if (btn) btn.disabled = true;
  try {
    if (id === 'rating') {
      const items = { ...libItems };
      if (items.rating) delete items.rating; else items.rating = true;
      await api('/api/settings', { method: 'POST', body: JSON.stringify({ shopItems: items }) });
      toast(items.rating ? 'Виджет добавлен' : 'Виджет отключён');
    } else {
      await api('/api/settings', { method: 'POST', body: JSON.stringify({ playerFrame: id }) });
      libActiveFrame = activeFrameOf({ playerFrame: id });
      toast(id === 'none' ? 'Рамка выключена' : `Рамка «${LIB_NAMES[id] || id}» используется в плеере`);
    }
    await loadLibrary();
  } catch (err) {
    toast(err.message || 'Не удалось изменить', true);
    if (btn) btn.disabled = false;
  }
}
document.addEventListener('click', e => {
  const b = e.target.closest('button[data-lib]');
  if (b) chooseLib(b.dataset.lib, b);
});

// ИИ-аватар Ая: включение, авто-реплики и тестовая фраза.
function paintAvatarCtrl(s) {
  const on = $('#setAvatarEnabled');
  const auto = $('#setAvatarAuto');
  if (on) on.checked = !!(s && s.avatarEnabled);
  if (auto) auto.checked = !!(s && s.avatarAuto);
  const ctrl = $('#avatarCtrl');
  if (ctrl) ctrl.classList.toggle('is-on', !!(s && s.avatarEnabled));
}
async function saveAvatarFlags(patch) {
  try {
    const d = await api('/api/settings', { method: 'POST', body: JSON.stringify(patch) });
    if (d && d.settings) paintAvatarCtrl(d.settings);
    toast('Настройки аватара сохранены');
  } catch (e) { toast(e.message || 'Не удалось сохранить', true); }
}
for (const [sel, key] of [['#setAvatarEnabled', 'avatarEnabled'], ['#setAvatarAuto', 'avatarAuto']]) {
  const el = $(sel);
  if (el) el.addEventListener('change', () => saveAvatarFlags({ [key]: el.checked }));
}
const btnAvatarTest = $('#btnAvatarTest');
if (btnAvatarTest) btnAvatarTest.addEventListener('click', () => withButton(btnAvatarTest, async () => {
  const out = $('#avatarTestOut');
  const lines = [
    'Ая, поздоровайся с чатом!',
    'Ая, расскажи, какое у тебя сегодня настроение!',
    'Ая, поделись милой мыслью!',
    'Ая, скажи комплимент зрителям!'
  ];
  const a = await api('/api/avatar/think', {
    method: 'POST',
    body: JSON.stringify({ event: 'test', message: lines[Math.floor(Math.random() * lines.length)], toChat: false })
  });
  if (out) {
    out.hidden = false;
    out.textContent = a.text
      ? `Ая (${a.emotion}): ${a.text}` + (a.scene ? ` · видит: ${a.scene}` : '')
      : 'Ая пока промолчала — попробуй ещё раз';
  }
}));
// Живой диалог с Аей: написал фразу — она ответила голосом (и в чат, если он включён).
async function sayToAya(text) {
  const msg = String(text || '').trim();
  if (!msg) return;
  const out = $('#avatarTestOut');
  const a = await api('/api/avatar/think', {
    method: 'POST',
    body: JSON.stringify({ event: 'chat', message: msg, toChat: false })
  });
  if (out) {
    out.hidden = false;
    out.textContent = a.text
      ? `Ая: ${a.text}` + (a.scene ? ` · видит: ${a.scene}` : '')
      : 'Ая промолчала (модель сейчас недоступна) — попробуй ещё раз';
  }
}
const btnAvatarSay = $('#btnAvatarSay');
const avatarSayInput = $('#avatarSayInput');
if (btnAvatarSay && avatarSayInput) {
  const runSay = () => withButton(btnAvatarSay, async () => {
    const msg = avatarSayInput.value;
    try {
      await sayToAya(msg);
      avatarSayInput.value = '';
    } catch (e) { toast(e.message || 'Ая не ответила', true); }
  });
  btnAvatarSay.addEventListener('click', runSay);
  avatarSayInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); runSay(); }
  });
}

// «5:07» — человеку понятнее, чем 307.
function clock(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

const DEEP_STAGE = {
  download: 'скачиваю ролик',
  split: 'режу кадры и звук',
  ears: 'слушаю звук и речь',
  verify: 'слушаю звук и смотрю кадры',
  eyes: 'смотрю кадры',
  internet: 'проверяю интернет',
  web: 'проверяю интернет по сайтам',
  finish: 'собираю вердикт',
  cached: 'беру готовую проверку'
};

function deepRisk(d) {
  // Пока проверка идёт или упала, числа нет — показывать «15%» было бы обманом.
  if (!d || (d.state !== 'clean' && d.state !== 'flagged')) return null;
  const cats = new Set((d.categories || []).map(x => String(x).toLowerCase()));
  const all = (d.reasons || []).join(' ').toLowerCase();
  // Если агент прислал категории — считаем только по ним. Текстовая эвристика
  // остаётся запасным путём для старых записей и не ловит «матч»/«нация».
  const has = (...words) => cats.size
    ? words.some(w => cats.has(w))
    : words.some(w => new RegExp('(^|[^\\p{L}])' + w + '(?![\\p{L}])', 'u').test(all));
  let r = d.state === 'clean' ? 2 : 45;
  if (has('adult', 'extremism', 'hate', 'drugs', 'нарко', 'террор', 'наци')) r += 25;
  if (has('gambling', 'violence', 'politics', 'profanity', 'казино', 'насили', 'кровь', 'мат', 'брань')) r += 10;
  return Math.min(95, r);
}
const riskText = d => { const r = deepRisk(d); return r === null ? '' : ' · риск ~' + r + '%'; };

const RISK_RU = {
  adult: 'неприемлемый/сексуальный контент', profanity: 'мат и грубая брань',
  hate: 'ненависть и оскорбления', gambling: 'казино и ставки', violence: 'насилие и кровь',
  smoking: 'курение и табак', alcohol: 'алкоголь', drugs: 'наркотики',
  politics: 'политика', extremism: 'экстремизм'
};
function ruReason(s) {
  return String(s || '').replace(/\b(adult|profanity|hate|gambling|violence|smoking|alcohol|drugs|politics|extremism)\b/gi,
    m => RISK_RU[m.toLowerCase()] || m);
}

function deepLabel(item) {
  const d = item.deep;
  if (!d) return '';
  if (d.state === 'queued') return 'в очереди на досмотр' + (d.elapsedSec ? ' · ждёт ' + clock(d.elapsedSec) : '');
  if (d.state === 'running') {
    const stage = DEEP_STAGE[d.stage] || 'проверяю';
    const frames = d.stage === 'eyes' && d.total ? ` ${d.done}/${d.total}` : '';
    return `${stage}${frames} · идёт ${clock(d.elapsedSec)}`;
  }
  if (d.state === 'flagged') return '⛔ ' + ruReason(d.reasons && d.reasons.length ? d.reasons.join(', ') : 'риск') + riskText(d);
  if (d.state === 'error') return 'досмотр не удался: ' + (d.error || 'ошибка');
  if (d.state === 'clean') return '✓ проверен' + riskText(d) + (item.status === 'pending' ? ' · ждёт решения' : '') + (d.tookSec ? ' · ' + clock(d.tookSec) : '');
  return '';
}

function card(item, statusText, tagClass, acts, now = false) {
  const mine = me && item.userId && item.userId === me.id;
  const thumb = thumbUrl(item.youtubeId);
  const deep = deepLabel(item);
  const srcTag = item.source && item.source !== 'youtube'
    ? `<span class="tag">${esc(item.sourceLabel || item.source)}</span>` : '';
  return `<div class="card${mine ? ' mine' : ''}${now ? ' now' : ''}">
    <div class="thumb">${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy">` : ic('queue')}</div>
    <div class="info">
      <div class="t">${esc(item.title || item.youtubeId)}</div>
      <div class="m">
        <span>${esc(item.requester)}${mine ? ' · вы' : ''}</span>
        ${srcTag}
        <span class="tag ${esc(tagClass)}">${esc(statusText)}</span>
        ${deep ? `<span class="tag ${item.deep.state === 'flagged' || item.deep.state === 'error' ? 'flagged' : item.deep.state === 'clean' ? 'clean' : ''}">${esc(deep)}</span>` : ''}
      </div>
      ${now ? '<div class="bar" id="nowProgress" hidden><i></i></div><div class="times" id="nowTimes" hidden><span></span><span></span></div>' : ''}
    </div>
    <div class="acts">${ytButton(item.youtubeId)}${acts}</div>
  </div>`;
}

// Звук и заметный баннер: стример занят игрой и не смотрит в OBS.
let audioCtx = null, soundOn = true, audioAllowed = false, lastAlertKey = '';
// Браузер запрещает звук до действия пользователя. Создаём AudioContext только
// после первого клика/нажатия — иначе при загрузке панели в консоли висят
// предупреждения «The AudioContext was not allowed to start».
function unlockAudio() {
  audioAllowed = true;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  } catch {}
}
['click', 'keydown', 'touchstart'].forEach(ev =>
  document.addEventListener(ev, unlockAudio, { once: true, passive: true }));

function beep(kind) {
  if (!soundOn || !audioAllowed) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') return;
    const now = audioCtx.currentTime;
    const notes = kind === 'reject' ? [220, 165] : [660, 880, 660];
    notes.forEach((f, i) => {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.type = kind === 'reject' ? 'sawtooth' : 'sine';
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, now + i * 0.18);
      g.gain.exponentialRampToValueAtTime(0.12, now + i * 0.18 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.18 + 0.16);
      o.connect(g).connect(audioCtx.destination);
      o.start(now + i * 0.18); o.stop(now + i * 0.18 + 0.18);
    });
  } catch {}
}

let reviewTimer = null;
const VERDICT_ALERT_TTL_MS = 5 * 60 * 1000;
function hideReviewBanner() {
  clearTimeout(reviewTimer);
  reviewTimer = null;
  const box = document.getElementById('reviewBanner');
  if (box) box.hidden = true;
}

function reviewBanner(html, kind) {
  clearTimeout(reviewTimer);
  let box = document.getElementById('reviewBanner');
  if (!box) {
    box = document.createElement('div');
    box.id = 'reviewBanner';
    document.body.appendChild(box);
  }
  box.className = 'review ' + (kind === 'ok' ? 'ok' : 'bad');
  box.innerHTML = `<div class="rv-t">${html}</div>
    <button class="icon-btn" id="muteAlert" title="Выключить звук" aria-label="Выключить звук">${ic(soundOn ? 'sound' : 'mute')}</button>
    <button class="icon-btn" id="closeAlert" title="Закрыть" aria-label="Закрыть уведомление">${ic('x')}</button>`;
  box.hidden = false;
  const btn = box.querySelector('#muteAlert');
  if (btn) btn.onclick = () => { soundOn = !soundOn; if (soundOn) beep('ok'); reviewBanner(html, kind); };
  // Закрытый вручную баннер не должен воскресать после F5: сервер продолжает
  // отдавать последний вердикт из истории очереди ещё долго после заказа.
  box.querySelector('#closeAlert').onclick = () => {
    try { sessionStorage.setItem('verdictDismissed', lastAlertKey); } catch {}
    hideReviewBanner();
  };
  // Отклонение и «прошло» не требуют действия — убираем сами через минуту.
  // Баннер «нужно твоё решение» оставляем: там ждёт ответ модератора.
  if (kind !== 'review') reviewTimer = setTimeout(() => {
    try { sessionStorage.setItem('verdictDismissed', lastAlertKey); } catch {}
    hideReviewBanner();
  }, 60 * 1000);
}

function alertsFromState(s) {
  const pending = (s.bot && s.bot.enabled) ? [] : (Array.isArray(s.pending) ? s.pending : []).filter(i =>
    i.deep && ['clean', 'flagged', 'error'].includes(i.deep.state));
  const v = s.verdict;
  const key = pending.map(i => i.id).join(',') + '|' + (v && v.at ? v.at : '') + '|' + (v && v.state);
  if (key === lastAlertKey) return;
  lastAlertKey = key;
  const freshVerdict = v && v.at && (num(s.serverNow) - num(v.at)) < VERDICT_ALERT_TTL_MS;
  let dismissed = '';
  try { dismissed = sessionStorage.getItem('verdictDismissed') || ''; } catch {}
  if (pending.length && dismissed !== key) {
    const i = pending[0];
    const why = i.deep ? ruReason((i.deep.reasons || []).join(', ')) : 'нужна ручная проверка';
    const risk = i.deep ? riskText(i.deep) : '';
    reviewBanner(`<b>Нужно твоё решение</b><br>${esc(i.title || i.youtubeId)}<br>${esc(why)}${risk}`, 'review');
    beep('review');
  } else if (freshVerdict && v.state === 'flagged' && dismissed !== key) {
    reviewBanner(`<b>Заказ отклонён проверкой</b><br>${esc(v.title)}<br>${esc(ruReason((v.reasons || []).join(', ')))} · риск ~${v.risk}%`, 'reject');
    beep('reject');
  } else {
    hideReviewBanner();
  }
}

function render(s) {
  lastState = s;
  alertsFromState(s);
  // У каждого юзера своя очередь — он же и модератор своей очереди.
  const owner = !!me;

  const pill = $('#playerPill');
  const playersOnline = num(s.players) > 0;
  if (playersOnline) {
    pill.className = 'pill on';
    pill.textContent = 'плеер онлайн';
    pill.title = 'Плеер в эфире — открыть окно плеера';
  } else {
    pill.className = 'pill off act';
    pill.textContent = 'Плеер не подключён · Открыть окно плеера';
    pill.title = 'Плеер не подключён — открыть окно плеера';
  }
  // Ссылка для OBS живёт в поле-пароле: ключ канала не виден на стриме,
  // пока стример сам не нажмёт на глазик.
  const obsLinkInput = $('#obsLink');
  if (obsLinkInput) {
    const u = obsPlayerUrl();
    if (obsLinkInput.value !== u) obsLinkInput.value = u;
  }
  const obsCheckHint = $('#obsCheckHint');
  if (obsCheckHint) {
    obsCheckHint.textContent = playersOnline
      ? `Плеер в эфире: подключено ${num(s.players)}.`
      : 'Плеер не подключён. Открой окно плеера или проверь адрес в OBS.';
  }

  const ownerRemove = owner ? '<button class="sm bad" data-act="remove" data-id="ID">Убрать</button>' : '';
  // Действия над карточкой: свой заказ можно отменить, владелец может убрать любой.
  const actsFor = (i, extra) => {
    let a = '';
    if (me && i.userId && i.userId === me.id && (i.status === 'queued' || i.status === 'pending'))
      a += `<button class="sm" data-act="cancel" data-id="${esc(i.id)}">Отменить</button>`;
    a += extra || '';
    if (ownerRemove) a += ownerRemove.replace('ID', esc(i.id));
    return a;
  };

  $('#nowBox').innerHTML = s.now
    ? `<div class="list-head now-head"><span class="live-dot" aria-hidden="true"></span>Сейчас в эфире</div>` +
      card(s.now,
        s.now.status === 'starting' ? 'запускается' : 'играет',
        s.now.status === 'starting' ? 'starting' : 'playing',
        `<button class="sm" data-act="skip">${ic('skip')}Пропустить</button>` + actsFor(s.now), true)
    : `<div class="empty"><span class="empty-ic">${ic('play')}</span>Пока тихо. Закажи трек.</div>`;

  const q = Array.isArray(s.queue) ? s.queue : [];
  $('#queueCount').textContent = q.length ? `· ${q.length}` : '';
  $('#queueBox').innerHTML = q.length
    ? q.map((i, n) => {
        const kindBtn = owner
          ? `<button class="sm" data-act="kind" data-id="${esc(i.id)}" data-kind="${i.kind === 'audio' ? 'video' : 'audio'}">${i.kind === 'audio' ? '▶ видео' : '♪ аудио'}</button>`
          : '';
        return card(i, 'в очереди · ' + (n + 1), 'queued', actsFor(i, kindBtn));
      }).join('')
    : `<div class="empty"><span class="empty-ic">${ic('queue')}</span>Очередь пуста.</div>`;

  const pending = Array.isArray(s.pending) ? s.pending : [];
  // Владельцу не дублируем свои заказы вторым списком: общий блок выше
  // (#adminPendingWrap) уже включает все каналы, включая свой. Стримерам — свой блок.
  $('#sec-pending').hidden = !pending.length || !!(me && me.role === 'owner');
  $('#pendingCount').textContent = pending.length ? `· ${pending.length}` : '';
  $('#pendingBox').innerHTML = pending.length
    ? pending.map(i => card(i, 'на проверке', 'pending',
        `<button class="sm ok" data-act="approve" data-id="${esc(i.id)}">Одобрить</button>
         <button class="sm bad" data-act="reject" data-id="${esc(i.id)}">Отклонить</button>`)).join('')
    : `<div class="empty"><span class="empty-ic">${ic('check')}</span>Нет заказов на проверке</div>`;

  if (s.stats) {
    $('#stTotal').textContent = num(s.stats.total);
    $('#stPlayed').textContent = num(s.stats.played);
    $('#stViewers').textContent = num(s.stats.uniqueRequesters != null ? s.stats.uniqueRequesters : (s.analytics && s.analytics.uniqueRequesters));
  }
  // валюта и настройки приоритета
  const pc = num(s.settings && s.settings.priorityCost);
  $('#priorityWrap').style.display = pc > 0 ? '' : 'none';
  const prioLabel = $('#priorityWrap input').nextSibling;
  if (prioLabel) prioLabel.textContent = ` Приоритет (${pc} монет)`;
  const earn = num(s.settings && s.settings.earnPerTrack);
  const bonus = num(s.settings && s.settings.dailyBonus);
  $('#orderHint').textContent = earn > 0
    ? `+${earn} монет за трек · бонус ${bonus}/день`
    : 'Ссылка на YouTube';
  loadCoins();

  // Свои заказы «на проверке» показывает общий блок pending выше —
  // дублирующий список под формой не нужен.
  $('#myPendingBox').innerHTML = '';

  // Аналитика своей очереди.
  const an = s.analytics;
  const anRow = (name, n, share, rank) => {
    const count = num(n);
    const r = num(rank, 1);
    return `
    <div class="an-row">
      <span class="an-rank${r <= 3 ? ' top' : ''}">${r}</span>
      <span class="an-name" title="${esc(name)}">${esc(name)}</span>
      <span class="an-bar"><i style="width:${pct(share)}%"></i></span>
      <span class="an-n">×${count}</span>
    </div>`;
  };
  const anTop = (arr, name) => Array.isArray(arr) && arr.length
    ? `<div class="an-col"><div class="panel-title">${name}</div>${arr.map((t, i) => anRow(t.name, t.n, t.share, i + 1)).join('')}</div>`
    : `<div class="an-col"><div class="panel-title">${name}</div><div class="empty">Пока нет данных</div></div>`;
  const anGrid = an ? `
    <div class="an-grid">
      <div class="an-chip"><div class="v">${esc(num(an.total))}</div><div class="k">всего заказов</div></div>
      <div class="an-chip"><div class="v">${esc(num(an.played))}</div><div class="k">сыграно</div></div>
      <div class="an-chip"><div class="v">${esc(num(an.active))}</div><div class="k">в работе</div></div>
      <div class="an-chip"><div class="v">${esc(num(an.today))}</div><div class="k">за сегодня</div></div>
      <div class="an-chip"><div class="v">${esc(num(an.week))}</div><div class="k">за неделю</div></div>
      <div class="an-chip"><div class="v">${esc(num(an.uniqueRequesters))}</div><div class="k">заказчиков</div></div>
    </div>` : '';
  $('#analyticsBox').innerHTML = an ? `
    <div class="panel-title">Аналитика канала</div>
    <div class="muted">Заказы, треки и заказчики за всё время</div>
    <div class="mt">${anGrid}</div>
    <div class="cab-mini-grid mt">
      ${anTop(an.topTracks, 'Топ треков')}
      ${anTop(an.topRequesters, 'Топ заказчиков')}
    </div>` : '<div class="empty">Аналитика пока недоступна</div>';
  const topTracks = $('#cabTopTracks');
  if (topTracks) topTracks.innerHTML = an && an.topTracks && an.topTracks.length
    ? an.topTracks.slice(0, 5).map((t, i) => anRow(t.name, t.n, t.share, i + 1)).join('')
    : '<div class="empty">Пока нет данных</div>';
  const topRequesters = $('#cabTopRequesters');
  if (topRequesters) topRequesters.innerHTML = an && an.topRequesters && an.topRequesters.length
    ? an.topRequesters.slice(0, 5).map((t, i) => anRow('@' + t.name, t.n, t.share, i + 1)).join('')
    : '<div class="empty">Пока нет данных</div>';

  // Прогресс-бар текущего трека. Элемент существует только когда есть
  // текущий трек (его рисует card()), поэтому без него render не должен падать.
  const pb = $('#nowProgress');
  const n = s.now;
  if (pb) {
    if (n && num(n.startedAt) && num(n.duration) > 0) {
      const p = (num(s.serverNow) - num(n.startedAt)) / 1000 / num(n.duration) * 100;
      pb.hidden = false;
      pb.firstElementChild.style.width = pct(p).toFixed(1) + '%';
      const times = $('#nowTimes');
      if (times) {
        const elapsed = Math.min(num(n.duration), Math.max(0, (num(s.serverNow) - num(n.startedAt)) / 1000));
        times.hidden = false;
        times.firstElementChild.textContent = clock(elapsed);
        times.lastElementChild.textContent = clock(num(n.duration));
      }
    } else {
      pb.hidden = true;
    }
  }

  if (s.settings) {
    paintModMode(modModeOf(s));
    if (formClean('rewardForm')) {
      setField('#rewardName', s.settings.rewardName || '');
      setField('#rewardCost', s.settings.rewardCost || 100);
    }
    if (formClean('skipRewardForm')) {
      setField('#skipRewardName', s.settings.skipRewardName || 'Скип трека');
      setField('#skipRewardCost', s.settings.skipRewardCost ?? 300);
      setCheck('#skipRewardEnabled', s.settings.skipRewardEnabled !== false);
    }
    if (formClean('queueSettingsForm')) {
      setField('#setCooldown', s.settings.cooldownSec ?? 10);
      setField('#setMaxQueue', s.settings.maxQueue ?? 50);
      setCheck('#setDuplicates', s.settings.allowDuplicates);
    }
    if (formClean('chatSettingsForm')) {
      setCheck('#setChatEnabled', s.settings.chatEnabled !== false);
      setField('#setChatPrefix', s.settings.chatPrefix || '!');
      setSelect('#setChatMinRole', s.settings.chatMinRole || 'all');
      setField('#setVoteSkip', s.settings.voteSkipNeed ?? 5);
      setCheck('#setAiChat', s.settings.aiChatEnabled !== false);
      setField('#setAiKeywords', (s.settings.aiKeywords || []).join(', '));
      setField('#setAiActions', (s.settings.aiActions || []).join(', '));
      setCheck('#setAiAdult', !!s.settings.aiAdult);
    setField('#setCustomCommands', (s.settings.customCommands || []).map(c =>
      `!${c.name}|${c.text}|${c.cooldownSec || 0}`).join('\n'));
    setField('#setChatTimers', (s.settings.chatTimers || []).map(t => `${t.text}|${t.seconds}`).join('\n'));
    setCheck('#setWelcomeEnabled', !!s.settings.welcomeEnabled);
    setField('#setGreetings', (s.settings.greetings || []).join('\n'));
    setCheck('#setAlertsEnabled', !!s.settings.alertsEnabled);
    setField('#setAlertText', s.settings.alertText || '');
    setField('#setAlertSound', s.settings.alertSound || '');
    setCheck('#setTtsEnabled', !!s.settings.ttsEnabled);
    setCheck('#setTtsReadChat', !!s.settings.ttsReadChat);
    setField('#setTtsVoice', s.settings.ttsVoice || '');
    setField('#setTtsCooldown', s.settings.ttsCooldownSec ?? 20);
    setField('#setGoals', (s.settings.goals || []).map(g => `${g.name}|${g.current}|${g.target}`).join('\n'));
    setField('#setDiscordWebhook', s.settings.discordWebhook || '');
    setCheck('#setDiscordNotifyOrders', !!s.settings.discordNotifyOrders);
      setField('#setMaxPerUser', s.settings.maxPerUser ?? 3);
      setField('#setMaxDur', s.settings.maxDurationSec ?? 1200);
      const durHint = $('#maxDurHint');
      if (durHint) {
        const src = s.profile && s.profile.sources && s.profile.sources.maxDurationSec;
        const why = (s.profile && s.profile.why || []).filter(x => /лимит трека|онлайн/.test(x));
        durHint.hidden = false;
        durHint.textContent = src === 'auto'
          ? `Сейчас работает авто-лимит: ${s.settings.maxDurationSec ?? 1200} сек (${why.join('; ') || 'подбор по каналу'}). Чтобы закрепить своё значение, просто сохрани поле выше.`
          : `Рабочий лимит: ${s.settings.maxDurationSec ?? 1200} сек (задано вручную).`;
      }
      setCheck('#setAnnounce', s.settings.announceNowPlaying !== false);
    }
    if (formClean('extraSettingsForm')) {
      setCheck('#setPublicOrders', s.settings.publicOrders);
      setField('#setFallback', (Array.isArray(s.settings.fallbackUrls) ? s.settings.fallbackUrls : []).join('\n'));
      setField('#setEarn', s.settings.earnPerTrack ?? 5);
      setField('#setPriorityCost', s.settings.priorityCost ?? 50);
      setField('#setDaily', s.settings.dailyBonus ?? 50);
      setField('#setOrderPrice', s.settings.orderPrice ?? '');
      paintAvatarCtrl(s.settings);
      const eff = num(s.settings.effectiveOrderPrice);
      const own = s.settings.orderPrice;
      $('#orderPriceHint').textContent = own === null || own === undefined || own === ''
        ? `Сейчас действует общая цена сайта: ${eff} монет за заказ. Впиши свою, чтобы поставить другую цену.`
        : `Своя цена: ${eff} монет за заказ. Пусто — вернуться к общей цене сайта.`;
    }
    if (!frameDirty && formClean('frameSettingsForm')) applyFrameFields(s.settings.playerFrame || '');
    if (!filtersDirty && formClean('modFiltersForm')) applyModFilters(s.settings.modDisabled || []);
    $('#publicLinkHint').textContent = s.settings.publicOrders && me
      ? 'Ссылка для зрителей: ' + location.origin + '/u/' + encodeURIComponent(me.username)
      : '';
    if (formClean('banForm')) {
      for (const [id, key] of [['banWords', 'bannedWords'], ['banDomains', 'bannedDomains'], ['banUsers', 'bannedUsers'], ['banArtists', 'bannedArtists']]) {
        setField('#' + id, (Array.isArray(s.settings[key]) ? s.settings[key] : []).join('\n'));
      }
    }
  }
  const setSummary = (id, text) => { const el = $('#' + id); if (el) el.textContent = text; };
  const botOn = !!(s.bot && s.bot.enabled);
  setSummary('sumModer', botOn ? 'бот-модератор включён' : (s.settings && s.settings.requireModeration) ? 'ручная проверка' : 'без проверки');
  if (s.settings) {
    setSummary('sumQueue', `кулдаун ${num(s.settings.cooldownSec)} с · до ${num(s.settings.maxQueue)} в очереди`);
    setSummary('sumChat', s.settings.chatEnabled !== false ? 'включён · префикс ' + (s.settings.chatPrefix || '!') : 'выключен');
    setSummary('sumPublic', s.settings.publicOrders ? 'страница заказа включена' : 'страница заказа выключена');
    setSummary('sumBans', `${(s.settings.bannedWords || []).length} слов · ${(s.settings.bannedDomains || []).length} доменов`);
  }
  const tw = s.twitchReward || { enabled: false, connected: false, settings: { cost: 0 } };
  if (tw) setSummary('sumTwitch', tw.enabled ? (tw.connected ? '@' + (tw.login || '') : 'переподключение') : 'не подключён');
  if (tw) {
    const rp = $('#rewardStatusPill');
    if (tw.enabled && tw.connected) { rp.className = 'pill on'; rp.textContent = 'Twitch: подключено'; }
    else if (tw.enabled) { rp.className = 'pill'; rp.textContent = 'Twitch: переподключение'; }
    else { rp.className = 'pill off'; rp.textContent = 'Twitch: не подключён'; }
    $('#rewardHint').textContent = tw.error
      ? tw.error
      : tw.enabled
      ? (tw.connected ? `канал ${tw.login || ''} · ${tw.rewardTitle || 'награда'} · ${num(tw.settings && tw.settings.cost)} баллов`
        : 'канал подключён, EventSub переподключается')
      : 'подключи свой Twitch-канал — зрители смогут заказывать за баллы';
    const name = (s.settings && s.settings.rewardName) || tw.rewardTitle || 'Заказать музыку';
    const cost = (s.settings && s.settings.rewardCost) || (tw.settings && tw.settings.cost) || 1;
    $('#rewardPublicText').textContent = tw.enabled
      ? `Зрители канала ${tw.login || ''} выкупают награду «${name}» за ${cost} баллов со ссылкой на YouTube.`
      : `После подключения канала зрители смогут выкупать «${name}» за ${cost} баллов в чате Twitch.`;
    // Одна кнопка: либо подключить, либо отключить — никогда не две сразу.
    // Но переподключение доступно и уже подключённому каналу: только так
    // Twitch снова покажет окно прав (простой вход/выход его не показывает).
    $('#btnTwitchLink').style.display = tw.enabled ? 'none' : '';
    $('#btnTwitchUnlink').hidden = !tw.enabled;
    const relink = $('#btnTwitchRelink');
    if (relink) {
      relink.hidden = !tw.enabled;
      relink.textContent = tw.chattersNeedsLink ? 'Обновить права (монитор зрителей)' : 'Переподключить канал';
      relink.className = tw.chattersNeedsLink ? 'sm primary' : 'sm';
    }
    $('#twitchLoginName').textContent = tw.login ? '@' + tw.login : '';
    $('#chatScopeHint').hidden = !tw.chatNeedsLink;
    $('#btnTwitchLink').textContent = tw.chatNeedsLink ? 'Переподключить канал (для чата)' : 'Подключить Twitch-канал';
  }
}

/* Монотонный токен: поздний ответ старого запроса не перезапишет свежий UI.
   WS-события и 5-секундный опрос проходят через одну Debounce-очередь. */
async function load() {
  if (loadInFlight) return;
  loadInFlight = true;
  const token = ++loadToken;
  try {
    const s = await api('/api/queue');
    if (token !== loadToken) return;
    const nid = s.now ? s.now.id : null;
    if (nid && nid !== prevNowId && prevNowId !== null)
      toast('Теперь играет: ' + (s.now.title || s.now.youtubeId));
    prevNowId = nid;
    // Ошибка отрисовки одного блока не должна оставлять панель пустой молча.
    try { render(s); } catch (e) { console.error('[render]', e); }
  } catch {
    // 401 уже обработан централизованно в api(); остальное тихо дождётся следующего опроса.
  } finally {
    loadInFlight = false;
  }
}
function scheduleLoad() {
  // Ответ, который уже летит, может быть снят до сохранения настроек —
  // помечаем его устаревшим, чтобы он не перезаписал только что сохранённое.
  loadToken++;
  clearTimeout(loadTimer);
  loadTimer = setTimeout(function tick() {
    if (loadInFlight) { loadTimer = setTimeout(tick, 200); return; }
    load();
  }, 180);
}

async function act(action, id, kind, btn) {
  if (actionBusy) return;
  actionBusy = true;
  if (btn) btn.disabled = true;
  try {
    await api('/api/queue/' + (id ? encodeURIComponent(id) + '/' + action : action), {
      method: 'POST',
      body: action === 'kind' ? JSON.stringify({ kind }) : undefined
    });
    toast(action === 'skip' ? 'Трек пропущен' : action === 'approve' ? 'Заказ одобрен'
      : action === 'reject' ? 'Заказ отклонён' : action === 'cancel' ? 'Заказ отменён'
      : action === 'kind' ? 'Режим изменён' : 'Готово');
    scheduleLoad();
  } catch (e) {
    toast(e.message, true);
  } finally {
    actionBusy = false;
    if (btn && btn.isConnected) btn.disabled = false;
  }
}

document.addEventListener('click', e => {
  const b = e.target.closest('[data-act]');
  if (b) return act(b.dataset.act, b.dataset.id || '', b.dataset.kind, b);
  const g = e.target.closest('[data-go]');
  if (g) {
    showTab(g.dataset.go);
    if (g.dataset.scroll === 'viewerOrderCard') setCabTab('cab-overview');
    const target = g.dataset.scroll && document.getElementById(g.dataset.scroll);
    if (target) setTimeout(() => target.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100);
  }
});

// Переключение вкладок: видна только активная секция.
function showTab(id) {
  const titles = {
    'sec-queue': 'Очередь', 'sec-settings': 'Настройки', 'sec-obs': 'OBS', 'sec-cabinet': 'Кабинет',
    'sec-shop': 'Инструменты', 'sec-search': 'Поиск', 'sec-owner': 'Админ'
  };
  if (!titles[id]) id = 'sec-queue';
  document.querySelectorAll('.wrap > section').forEach(s => s.classList.toggle('on', s.id === id));
  document.querySelectorAll('[data-go]').forEach(b => b.classList.toggle('on', b.dataset.go === id));
  $('#pageTitle').textContent = titles[id];
  document.body.classList.remove('menu-open');
  window.scrollTo(0, 0);
  if (id === 'sec-shop') { loadShop(); loadLibrary(); }
  if (id === 'sec-cabinet') loadViewerOrder();
  if (id === 'sec-queue') loadStreamSummary();
}
async function loadStreamSummary() {
  const box = $('#streamSummary');
  if (!box) return;
  box.textContent = 'Загрузка…';
  try {
    const d = await api('/api/stream/summary');
    const top = arr => {
      const list = (arr || []).slice(0, 3);
      if (!list.length) return '<span class="sum-none">пока нет</span>';
      return list.map(x => `<span class="sum-item"><b>${esc(x.name)}</b><i>${num(x.n)}</i></span>`).join('');
    };
    box.innerHTML = `<div class="summary-grid">
      <div class="sum-cell"><b>${num(d.orders)}</b><span>заказов</span></div>
      <div class="sum-cell"><b>${num(d.played)}</b><span>сыграно</span></div>
      <div class="sum-cell"><b>${num(d.viewers)}</b><span>зрителей</span></div>
    </div>
    <div class="sum-tops">
      <div class="sum-row"><span class="sum-k">Топ треков</span><div class="sum-v">${top(d.tracks)}</div></div>
      <div class="sum-row"><span class="sum-k">Активные заказчики</span><div class="sum-v">${top(d.requesters)}</div></div>
      <div class="sum-row"><span class="sum-k">Больше всего потратили</span><div class="sum-v">${top(d.spenders)}</div></div>
    </div>`;
  } catch { box.textContent = 'Не удалось загрузить статистику'; }
}
// Вкладки кабинета: обзор, широкая история заказов и аналитика.
function setCabTab(id) {
  if (!document.getElementById(id)) id = 'cab-overview';
  document.querySelectorAll('#cabTabs button').forEach(x => x.classList.toggle('on', x.dataset.cab === id));
  document.querySelectorAll('#sec-cabinet .cab-block').forEach(b => { b.hidden = b.id !== id; });
}
$('#cabTabs').addEventListener('click', e => {
  const b = e.target.closest('button[data-cab]');
  if (b) setCabTab(b.dataset.cab);
});
document.addEventListener('click', e => {
  const b = e.target.closest('[data-cab-go]');
  if (b) setCabTab(b.dataset.cabGo);
});

// Вкладки внутри экрана настроек: одна активная секция вместо простыни.
function setSettingsTab(id) {
  document.querySelectorAll('#setTabs button').forEach(x => x.classList.toggle('on', x.dataset.set === id));
  document.querySelectorAll('#allSettings .settings-block').forEach(s => { s.hidden = s.id !== id; });
}
$('#setTabs').addEventListener('click', e => {
  const b = e.target.closest('button[data-set]');
  if (b) setSettingsTab(b.dataset.set);
});
// Единый поиск каналов и зрителей живёт в common.js (initNickSearch) —
// тот же код работает на отдельной странице /search. В панели клик открывает
// окно профиля поверх вкладки, а не уводит со страницы.
initNickSearch();
document.addEventListener('click', e => {
  const hit = e.target.closest('[data-search-profile]');
  if (hit) { e.preventDefault(); openProfile(hit.dataset.searchProfile); }
});

// Вкладки Админа: Обзор · Поддержка · Пользователи · Система.
(function initOwnerTabs() {
  const nav = $('#ownerTabs');
  if (!nav) return;
  const apply = id => {
    nav.querySelectorAll('[data-owner-tab]').forEach(b => b.classList.toggle('on', b.dataset.ownerTab === id));
    document.querySelectorAll('#sec-owner [data-owner-pane]').forEach(p => { p.hidden = p.dataset.ownerPane !== id; });
  };
  let botLogTimer = null;
  let botLogFilter = 'all';
  let botLogLines = [];
  function paintBotLog() {
    const box = $('#botLog');
    if (!box) return;
    const match = x => {
      const t = x.text.toLowerCase();
      if (botLogFilter === 'check') return /взял|итог|вердикт|провер|кадр|глаза|слух/.test(t);
      if (botLogFilter === 'cancel') return /отмен|скип|снят|возвращ|reject|refund|вернул/.test(t);
      if (botLogFilter === 'ai') return /ая|avatar|ai-chat|нvidia|nvidia|ответ/.test(t);
      if (botLogFilter === 'error') return /ошибк|err|fail|warn|не удал|503|429|403/.test(t);
      return true;
    };
    const list = botLogLines.filter(match);
    box.innerHTML = list.length ? list.map(x =>
      `<div class="bot-log-line"><time>${esc(x.at)}</time><span class="bot-log-src">${esc(x.src)}</span><span>${esc(x.text)}</span></div>`
    ).join('') : '<div class="empty">Строк по этому фильтру пока нет.</div>';
    box.scrollTop = box.scrollHeight;
  }
  async function loadBotLog() {
    const box = $('#botLog');
    if (!box) return;
    try {
      const d = await api('/api/owner/bot-log?n=160');
      botLogLines = Array.isArray(d.lines) ? d.lines : [];
      paintBotLog();
    } catch (e) { box.innerHTML = `<div class="empty">Не удалось загрузить журнал: ${esc(e.message)}</div>`; }
  }
  const filters = $('#botLogFilters');
  if (filters) filters.addEventListener('click', e => {
    const b = e.target.closest('button[data-blog]');
    if (!b) return;
    botLogFilter = b.dataset.blog;
    filters.querySelectorAll('button').forEach(x => x.classList.toggle('primary', x === b));
    paintBotLog();
  });
  const refresh = $('#btnBotLogRefresh');
  if (refresh) refresh.addEventListener('click', loadBotLog);

  nav.addEventListener('click', e => {
    const b = e.target.closest('[data-owner-tab]');
    if (!b) return;
    apply(b.dataset.ownerTab);
    clearInterval(botLogTimer);
    if (b.dataset.ownerTab === 'bots') {
      loadBotLog();
      botLogTimer = setInterval(loadBotLog, 5000);
    }
  });
  if (location.hash === '#owner-bots') {
    apply('bots');
    loadBotLog();
    botLogTimer = setInterval(loadBotLog, 5000);
  }
  // Счётчик непрочитанных обращений дублируем на вкладку «Поддержка», чтобы
  // его было видно, даже когда открыта другая вкладка админки.
  const src = $('#supportBadge');
  const dst = $('#ownerSupBadge');
  if (src && dst) {
    const sync = () => { dst.hidden = src.hidden || !Number(src.textContent); dst.textContent = src.textContent; };
    new MutationObserver(sync).observe(src, { attributes: true, childList: true, characterData: true, subtree: true });
    sync();
  }
  apply('overview');
})();

// Магазин инструментов: витрина открыта всем, подключение — только стримерам.
// Живёт прямо в панели отдельной вкладкой, отдельная страница /shop осталась
// для гостей и прямых ссылок.
let shopMe = null;
let shopLoaded = false;
const SHOP_DETAILS = { rating: '#shopDetail-rating', frames: '#shopDetail-frames', packs: '#shopDetail-packs' };
function shopSay(text, isErr) {
  for (const id of ['#shopMsg', '#shopMsg2']) {
    const el = $(id);
    if (!el) continue;
    el.className = 'msg' + (text && !isErr ? ' ok' : '');
    el.textContent = text || '';
  }
}
function shopStreamer() {
  return !!(shopMe && shopMe.user && shopMe.user.accountType === 'streamer');
}
function paintShopRole() {
  const box = $('#shopRole');
  if (!box) return;
  if (shopStreamer()) {
    box.textContent = 'Стример';
  } else if (shopMe && shopMe.user) {
    box.textContent = 'Зритель · только для стримеров';
  } else {
    box.textContent = 'Войди как стример';
  }
  document.querySelectorAll('#sec-shop .shop-tile button, #sec-shop #libList button').forEach(b => {
    b.disabled = !shopStreamer() || b.classList.contains('primary');
  });
}
function setShopLinks() {
  const user = (shopMe && shopMe.user) || {};
  const name = shopStreamer() ? (user.channel || user.username || '') : '';
  const link = location.origin + '/widget/rating' +
    (name ? '?channel=' + encodeURIComponent(name) + '&theme=dark' : '');
  const wu = $('#widgetUrl');
  if (wu) wu.value = link;
  const pi = $('#panelImg');
  if (pi) pi.value = location.origin + '/panels/rating-panel.png';
  const pm = $('#panelMd');
  if (pm) pm.value = '[Рейтинг заказов 4555](' + link + ')';
  const ot = $('#shopOpenTwitch');
  if (ot) ot.href = name ? 'https://www.twitch.tv/' + encodeURIComponent(name) : 'https://www.twitch.tv/';
}
async function loadShop() {
  if (shopLoaded) { setShopLinks(); return; }
  shopLoaded = true;
  try { shopMe = await api('/api/shop/me', { noRedirect: true }); }
  catch { shopMe = null; }
  paintShopRole();
  setShopLinks();
}
function openShopDetail(id, fromHistory) {
  const sheet = $('#shopSheet');
  const target = SHOP_DETAILS[id];
  if (!sheet || !target) return;
  const wasHidden = sheet.hidden;
  Object.values(SHOP_DETAILS).forEach(sel => {
    const el = $(sel);
    if (el) el.hidden = sel !== target;
  });
  sheet.hidden = false;
  sheet.classList.toggle('wide', id === 'packs');
  document.body.classList.add('pm-open');
  shopSay('');
  const x = sheet.querySelector('.ss-x');
  if (x && wasHidden) x.focus();
  if (id === 'packs') loadPacks();
  if (wasHidden && !fromHistory) {
    try { history.pushState({ shopDetail: id }, ''); shopDetailInHistory = true; } catch {}
  }
}
function closeShopDetail(fromHistory) {
  const sheet = $('#shopSheet');
  if (!sheet || sheet.hidden) return;
  sheet.hidden = true;
  sheet.classList.remove('wide');
  Object.values(SHOP_DETAILS).forEach(sel => { const el = $(sel); if (el) el.hidden = true; });
  document.body.classList.remove('pm-open');
  shopSay('');
  if (shopDetailInHistory) {
    shopDetailInHistory = false;
    if (!fromHistory) { try { history.back(); } catch {} }
  }
}
window.addEventListener('popstate', () => {
  const sheet = $('#shopSheet');
  if (sheet && !sheet.hidden) closeShopDetail(true);
  const pm = $('#pModal');
  if (pm && !pm.hidden) closeProfile(true);
});
async function copyShopField(input, okText) {
  if (!input || !input.value) return;
  try { await navigator.clipboard.writeText(input.value); }
  catch {
    input.select();
    document.execCommand('copy');
  }
  shopSay(okText);
  toast(okText);
}
async function connectShopTool(raw, btn) {
  if (!shopStreamer()) { shopSay('Эти инструменты пока только для стримеров.', true); return; }
  const id = String(raw || '').replace(/^frame:/, '');
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Подключаю…';
  try {
    await api('/api/shop/connect', { method: 'POST', body: JSON.stringify({ id }) });
    btn.textContent = 'Подключено';
    btn.classList.add('ok');
    shopSay('Инструмент подключён');
    await loadLibrary();
  } catch (err) {
    shopSay(err.message || 'Не удалось подключить', true);
    btn.disabled = false;
    btn.textContent = old;
  }
}
// --- рандом-награды: пачки загружает и меняет только владелец канала ---
let packsCache = [];
function renderPacks(packs) {
  packsCache = Array.isArray(packs) ? packs : [];
  const box = $('#packList');
  if (!box) return;
  if (!packsCache.length) {
    box.innerHTML = '<div class="empty">Пачек пока нет. Создай первую и привяжи к награде Twitch.</div>';
    return;
  }
  box.innerHTML = packsCache.map(p => {
    const files = p.items.length ? p.items.map(i => `
      <div class="pack-item" title="${esc(i.name || i.kind)}">
        ${i.kind === 'video'
          ? `<video src="${esc(i.url)}" muted preload="metadata"></video>`
          : `<img src="${esc(i.url)}" alt="">`}
        <button type="button" data-pack-item-del="${esc(p.id)}|${esc(i.id)}" aria-label="Удалить файл">×</button>
      </div>`).join('') : '<div class="pack-empty">Файлов пока нет — добавь первый арт</div>';
    return `
    <div class="pack-card" data-pack-id="${esc(p.id)}">
      <div class="pack-head">
        <b>${esc(p.name)}</b>
        <span class="pack-chip">${esc(p.rewardTitle || p.rewardId || 'награда не задана')}</span>
        ${p.enabled ? '' : '<span class="pack-off">выключена</span>'}
        <button class="sm" type="button" data-pack-toggle="${esc(p.id)}">${p.enabled ? 'Выключить' : 'Включить'}</button>
        <button class="sm" type="button" data-pack-del="${esc(p.id)}">Удалить</button>
      </div>
      <div class="pack-items">${files}</div>
      <div class="pack-add">
        <label>Тип <select data-pack-kind><option value="image">Картинка</option><option value="gif">GIF</option><option value="video">Видео</option></select></label>
        <label>Файл <input type="file" data-pack-file accept="image/png,image/jpeg,image/webp,image/avif,image/gif,video/mp4,video/webm"></label>
        <label>Музыка (кроме видео) <input type="file" data-pack-audio accept="audio/mpeg,audio/mp4,audio/ogg,audio/wav,audio/webm"></label>
        <label>Секунд без музыки <input type="number" data-pack-duration min="1" max="3600" placeholder="5"></label>
        <button class="sm" type="button" data-pack-add="${esc(p.id)}">Добавить</button>
      </div>
    </div>`;
  }).join('');
}
async function loadPacks() {
  try {
    const d = await api('/api/reward-packs');
    renderPacks(d.packs);
  } catch (e) {
    shopSay(e.message || 'Не удалось загрузить пачки', true);
  }
}
function readFileData(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(new Error('Не удалось прочитать файл'));
    r.readAsDataURL(file);
  });
}
async function packCreate() {
  if (!shopStreamer()) { shopSay('Пачки создаёт только стример.', true); return; }
  const name = ($('#packName') || {}).value || '';
  const reward = ($('#packReward') || {}).value || '';
  try {
    await api('/api/reward-packs', {
      method: 'POST',
      body: JSON.stringify({ name, rewardId: reward, rewardTitle: reward })
    });
    $('#packName').value = '';
    $('#packReward').value = '';
    shopSay('Пачка создана — теперь добавь файлы');
    await loadPacks();
  } catch (e) { shopSay(e.message || 'Не удалось создать пачку', true); }
}
async function packAdd(btn) {
  if (!shopStreamer()) { shopSay('Файлы загружает только стример.', true); return; }
  const card = btn.closest('.pack-card');
  if (!card) return;
  const file = card.querySelector('[data-pack-file]').files[0];
  if (!file) { shopSay('Выбери файл', true); return; }
  const kind = card.querySelector('[data-pack-kind]').value;
  const sound = card.querySelector('[data-pack-audio]').files[0];
  const duration = card.querySelector('[data-pack-duration]').value;
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Загружаю…';
  try {
    const body = { kind, data: await readFileData(file), duration, name: file.name };
    if (sound && kind !== 'video') body.audioData = await readFileData(sound);
    const d = await api(`/api/reward-packs/${encodeURIComponent(card.dataset.packId)}/items`, {
      method: 'POST', body: JSON.stringify(body)
    });
    shopSay(`Добавлено файлов: ${d.pack.items.length}`);
    await loadPacks();
  } catch (e) {
    shopSay(e.message || 'Загрузка не удалась', true);
    btn.disabled = false;
    btn.textContent = old;
  }
}
document.addEventListener('click', e => {
  const open = e.target.closest('[data-shop-open]');
  if (open) { openShopDetail(open.dataset.shopOpen); return; }
  if (e.target.closest('[data-shop-close]')) { closeShopDetail(); return; }
  const cat = e.target.closest('[data-shop-cat]');
  if (cat) {
    $('#shopCats').querySelectorAll('button').forEach(b => b.classList.toggle('on', b === cat));
    document.querySelectorAll('#sec-shop .shop-tile').forEach(tile => {
      tile.hidden = cat.dataset.shopCat !== 'all' && tile.dataset.cat !== cat.dataset.shopCat;
    });

    return;
  }
  const copy = e.target.closest('[data-shop-copy]');
  if (copy) {
    const input = document.getElementById(copy.dataset.shopCopy);
    copyShopField(input, copy.dataset.shopCopy === 'panelImg'
      ? 'Адрес картинки скопирован — вставь в «Ссылка-изображения на»'
      : copy.dataset.shopCopy === 'panelMd'
        ? 'Ссылка скопирована — вставь в «Описание» панели'
        : 'Ссылка скопирована');
    return;
  }
  const conn = e.target.closest('[data-shop-connect]');
  if (conn) { connectShopTool(conn.dataset.shopConnect, conn); return; }

  if (e.target.closest('[data-pack-create]')) { packCreate(); return; }
  const packAddBtn = e.target.closest('[data-pack-add]');
  if (packAddBtn) { packAdd(packAddBtn); return; }
  const packDel = e.target.closest('[data-pack-del]');
  if (packDel) {
    if (!shopStreamer()) { shopSay('Удаляет только стример.', true); return; }
    if (!confirm('Удалить пачку и все её файлы?')) return;
    api(`/api/reward-packs/${encodeURIComponent(packDel.dataset.packDel)}`, { method: 'DELETE' })
      .then(loadPacks).catch(err => shopSay(err.message || 'Не удалось удалить', true));
    return;
  }
  const packToggle = e.target.closest('[data-pack-toggle]');
  if (packToggle) {
    const p = packsCache.find(x => x.id === packToggle.dataset.packToggle);
    if (!p) return;
    api('/api/reward-packs', {
      method: 'POST',
      body: JSON.stringify({
        id: p.id, name: p.name, rewardId: p.rewardId, rewardTitle: p.rewardTitle,
        enabled: !p.enabled
      })
    }).then(loadPacks).catch(err => shopSay(err.message || 'Не удалось изменить пачку', true));
    return;
  }
  const itemDel = e.target.closest('[data-pack-item-del]');
  if (itemDel) {
    const [packId, itemId] = String(itemDel.dataset.packItemDel || '').split('|');
    api(`/api/reward-packs/${encodeURIComponent(packId)}/items/${encodeURIComponent(itemId)}`, { method: 'DELETE' })
      .then(loadPacks).catch(err => shopSay(err.message || 'Не удалось удалить файл', true));
  }
});

// Переключение «стример / зритель»: только владелец, роль и админка не меняются.
const roleModeSeg = $('#roleModeSeg');
if (roleModeSeg) roleModeSeg.addEventListener('click', async e => {
  const btn = e.target.closest('[data-mode]');
  if (!btn || btn.classList.contains('on') || btn.disabled) return;
  const type = btn.dataset.mode;
  roleModeSeg.querySelectorAll('button').forEach(b => { b.disabled = true; });
  try {
    await api('/api/account/type', { method: 'POST', body: JSON.stringify({ accountType: type }) });
    toast(type === 'viewer' ? 'Режим зрителя — админка осталась на месте' : 'Режим стримера включён');
    setTimeout(() => location.reload(), 500);
  } catch (err) {
    toast(err.message || 'Не удалось переключить режим', true);
    roleModeSeg.querySelectorAll('button').forEach(b => { b.disabled = false; });
  }
});
$('#btnMenu').addEventListener('click', () => document.body.classList.toggle('menu-open'));
$('#scrim').addEventListener('click', () => document.body.classList.remove('menu-open'));

function currentLight() {
  const saved = document.documentElement.dataset.theme;
  return saved ? saved === 'light' : window.matchMedia('(prefers-color-scheme: light)').matches;
}
function paintTheme() { $('#btnTheme').innerHTML = ic(currentLight() ? 'moon' : 'sun'); }
$('#btnTheme').addEventListener('click', () => {
  const next = currentLight() ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('theme', next); } catch {}
  paintTheme();
});

$('#orderForm').addEventListener('submit', e => {
  e.preventDefault();
  const msg = $('#orderMsg');
  msg.className = 'msg';
  msg.textContent = '';
  const url = $('#url').value.trim();
  if (!url) return;
  withButton(submitButton(e) || $('#orderBtn'), async () => {
    try {
      const res = await api('/api/queue', { method: 'POST', body: JSON.stringify({
        url, priority: $('#priorityOrder').checked
      }) });
      $('#priorityOrder').checked = false;
      $('#url').value = '';
      msg.className = 'msg ok';
      msg.textContent = res.item && res.item.status === 'pending'
        ? 'Заказ отправлен на одобрение'
        : 'Добавлено в очередь';
      loadCoins(true);
      scheduleLoad();
    } catch (err) {
      msg.className = 'msg';
      msg.textContent = err.message;
    }
  });
});

$('#rewardForm').addEventListener('submit', e => {
  e.preventDefault();
  withButton(submitButton(e), async () => {
    await api('/api/rewards/settings', {
      method: 'POST',
      body: JSON.stringify({
        rewardName: $('#rewardName').value.trim(),
        rewardCost: Number($('#rewardCost').value),
        sync: true
      })
    });
    dirtyForms.delete('rewardForm');
    toast('Настройки баллов сохранены и отправлены в Twitch');
    scheduleLoad();
  });
});

$('#skipRewardForm').addEventListener('submit', e => {
  e.preventDefault();
  withButton(submitButton(e), async () => {
    await api('/api/rewards/settings', {
      method: 'POST',
      body: JSON.stringify({
        skipRewardEnabled: $('#skipRewardEnabled').checked,
        skipRewardName: $('#skipRewardName').value.trim(),
        skipRewardCost: Number($('#skipRewardCost').value),
        sync: true
      })
    });
    dirtyForms.delete('skipRewardForm');
    toast('Награда «Скип трека» сохранена и отправлена в Twitch');
    scheduleLoad();
  });
});

$('#btnRewardSync').addEventListener('click', () => withButton($('#btnRewardSync'), async () => {
  await api('/api/rewards/sync', { method: 'POST' });
  toast('Награда синхронизирована с Twitch');
  scheduleLoad();
}));

// --- Автоподключение OBS Studio (локально через сервер или напрямую из браузера по obs-websocket v5) ---
function obsPlayerUrl() {
  const p = (lastState && lastState.obsPlayerPath) || '/player?obs=1&transparent=1';
  return location.origin + p;
}

async function sha256B64(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  let bin = '';
  new Uint8Array(buf).forEach(b => { bin += String.fromCharCode(b); });
  return btoa(bin);
}

function connectBrowserObs(target, password) {
  return new Promise((resolve, reject) => {
    let ws;
    try { ws = new WebSocket(target); }
    catch (e) { return reject(e); }
    let id = 0, settled = false;
    const pending = new Map();
    const fail = e => {
      for (const p of pending.values()) p.reject(e);
      pending.clear();
      if (!settled) { settled = true; reject(e); }
    };
    const timer = setTimeout(() => { try { ws.close(); } catch {} fail(new Error('Не удалось достучаться до OBS: ' + target)); }, 6000);
    ws.onerror = () => fail(new Error('OBS не отвечает по адресу ' + target + ' (проверь, что OBS запущен и WebSocket включён)'));
    ws.onclose = ev => {
      clearTimeout(timer);
      if (!settled) fail(new Error(ev.code === 4009 ? 'Неверный пароль OBS WebSocket' : 'Соединение с OBS закрыто'));
    };
    ws.onmessage = async ev => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.op === 0) {
        const h = m.d || {};
        let auth;
        if (h.authentication) {
          if (!password) {
            clearTimeout(timer);
            try { ws.close(); } catch {}
            return fail(new Error('OBS требует пароль WebSocket — скопируй его в OBS → Инструменты → Настройки веб-сокета'));
          }
          auth = await sha256B64((await sha256B64(password + h.authentication.salt)) + h.authentication.challenge);
        }
        ws.send(JSON.stringify({ op: 1, d: { rpcVersion: 1, ...(auth ? { authentication: auth } : {}) } }));
      } else if (m.op === 2) {
        clearTimeout(timer);
        settled = true;
        resolve({
          request(type, data = {}) {
            return new Promise((res, rej) => {
              const rid = String(++id);
              pending.set(rid, { res, rej });
              ws.send(JSON.stringify({ op: 6, d: { requestType: type, requestId: rid, requestData: data } }));
              setTimeout(() => { if (pending.delete(rid)) rej(new Error('Таймаут OBS: ' + type)); }, 6000);
            });
          },
          close: () => ws.close()
        });
      } else if (m.op === 7) {
        const p = pending.get(m.d.requestId);
        if (!p) return;
        pending.delete(m.d.requestId);
        if (m.d.requestStatus && m.d.requestStatus.result) p.res(m.d.responseData || {});
        else p.rej(new Error((m.d.requestType || 'OBS') + ': ' + ((m.d.requestStatus && m.d.requestStatus.comment) || 'ошибка')));
      }
    };
  });
}

function setObsConnected(on, scene) {
  obsConnected = !!on;
  const pill = $('#obsPill');
  const reload = $('#btnPlayerReload');
  if (pill) {
    pill.className = 'pill ' + (on ? 'on' : 'off');
    pill.textContent = on ? 'OBS: подключён' : 'OBS: ошибка';
    pill.title = on && scene ? 'Сцена: ' + scene : '';
  }
  if (reload) reload.hidden = !on;
}

// Показать/скрыть значение поля-секрета (ссылка с ключом, пароль, wss-адрес).
function wireSecretEye(btnSel, inputSel, label) {
  const b = $(btnSel), inp = $(inputSel);
  if (!b || !inp) return;
  b.addEventListener('click', () => {
    const show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    b.setAttribute('aria-pressed', show ? 'true' : 'false');
    b.title = (show ? 'Скрыть ' : 'Показать ') + label;
    b.setAttribute('aria-label', b.title);
    const use = b.querySelector('use');
    if (use) use.setAttribute('href', show ? '#i-eye-off' : '#i-eye');
  });
}
wireSecretEye('#btnObsLinkReveal', '#obsLink', 'ссылку');
wireSecretEye('#btnObsPassReveal', '#obsPass', 'пароль');
wireSecretEye('#btnObsUrlReveal', '#obsUrl', 'адрес');

// Два сценария подключения не смешиваются: «Ссылка» и «Автопривязка».
function setObsMode(mode) {
  const auto = mode === 'auto';
  document.querySelectorAll('#obsModeTabs button').forEach(b => {
    const on = b.dataset.obsMode === (auto ? 'auto' : 'link');
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  const linkBox = $('#obsModeLink');
  const autoBox = $('#obsModeAuto');
  if (linkBox) linkBox.hidden = auto;
  if (autoBox) autoBox.hidden = !auto;
}
document.querySelectorAll('#obsModeTabs button').forEach(b =>
  b.addEventListener('click', () => setObsMode(b.dataset.obsMode)));

async function bindObs() {
  if (obsBusy) return;
  obsBusy = true;
  const msg = $('#obsMsg');
  const btn = $('#btnObsConnect');
  const port = Math.max(1, Math.min(65535, Number($('#obsPort').value) || 4455));
  const netUrl = ($('#obsUrl').value || '').trim();
  const target = netUrl || `ws://127.0.0.1:${port}`;
  obsPassword = $('#obsPass').value || ''; // только в памяти страницы
  const password = obsPassword;
  try {
    localStorage.setItem('obs_port', String(port));
    localStorage.setItem('obs_url', netUrl);
    // Пароль OBS намеренно НЕ сохраняется в localStorage.
  } catch {}

  msg.className = 'msg';
  msg.textContent = 'Подключаюсь к OBS…';
  btn.disabled = true;
  try {
    // 1. Если сервер запущен локально на том же ПК — пробуем через сервер без ввода пароля
    const srv = netUrl ? { ok: false, fallbackBrowser: true } : await api('/api/obs/connect', {
      method: 'POST',
      body: JSON.stringify({ origin: location.origin })
    }).catch(() => ({ ok: false, fallbackBrowser: true }));

    if (srv && srv.ok) {
      setObsConnected(true, srv.scene);
      msg.className = 'msg ok';
      msg.textContent = `Готово: источник «${srv.source}» в сцене «${srv.scene}» ${srv.action === 'created' ? 'создан' : 'обновлён'}.`;
      toast('OBS подключён');
      return;
    }

    // 2. Сервер удалённый (туннель/Render) — подключаемся напрямую из браузера к ws://127.0.0.1:<port>
    const url = obsPlayerUrl();
    const obs = await connectBrowserObs(target, password);
    try {
      const list = await obs.request('GetSceneList');
      const scenes = Array.isArray(list.scenes) ? list.scenes : [];
      const scene = (scenes.find(s => s.sceneName === 'Плеер 4555') || {}).sceneName || list.currentProgramSceneName;
      const items = (await obs.request('GetSceneItemList', { sceneName: scene })).sceneItems || [];
      const found = items.find(i => /player|widget|4555|плеер/i.test(i.sourceName));
      let source = found && found.sourceName;
      let action = 'обновлён';
      if (!source) {
        source = '4555 — плеер';
        action = 'создан';
        await obs.request('CreateInput', {
          sceneName: scene, inputName: source, inputKind: 'browser_source',
          inputSettings: { url, width: 1920, height: 1080, reroute_audio: true },
          sceneItemEnabled: true
        });
      } else {
        await obs.request('SetInputSettings', {
          inputName: source, inputSettings: { url, width: 1920, height: 1080, reroute_audio: true }, overlay: true
        });
        await obs.request('SetSceneItemEnabled', { sceneName: scene, sceneItemId: found.sceneItemId, sceneItemEnabled: true });
      }
      try { await obs.request('RefreshBrowserSource', { inputName: source }); } catch {}
      setObsConnected(true, scene);
      msg.className = 'msg ok';
      msg.textContent = `Готово: источник «${source}» в сцене «${scene}» ${action}.`;
      toast('OBS подключён');
    } finally {
      obs.close();
    }
  } catch (err) {
    setObsConnected(false);
    msg.className = 'msg';
    msg.textContent = err.message;
    if (/пароль/i.test(err.message)) $('#obsPass').focus();
  } finally {
    btn.disabled = false;
    obsBusy = false;
  }
}

$('#btnObsConnect').addEventListener('click', bindObs);
function quickObsConnect() {
  showTab('sec-obs');
  setObsMode('auto');
  bindObs();
}
$('#btnObsCopy').addEventListener('click', async () => {
  const url = obsPlayerUrl();
  try {
    await navigator.clipboard.writeText(url);
    toast('Ссылка для OBS скопирована');
  } catch {
    prompt('Скопируй ссылку для OBS:', url);
  }
});
function openPlayerWindow() { window.open(obsPlayerUrl(), '_blank'); }
for (const sel of ['#btnPlayerPreview', '#btnPlayerPreview2', '#playerPill']) {
  const b = $(sel);
  if (b) b.addEventListener('click', openPlayerWindow);
}
// Мягкое обновление: не трогает OBS и не рвёт эфир, страница плеера
// перезагрузится сама при следующем снимке состояния. Кнопок две: в разделе
// OBS и в быстрых действиях очереди — обе шлют одну команду.
function reloadPlayer(btn) {
  withButton(btn, async () => {
    const r = await api('/api/player/reload', { method: 'POST' });
    toast(r.players
      ? `Плеер обновляется (онлайн: ${r.players})`
      : 'Команда отправлена — плеер не в сети, обновится при подключении');
  });
}
document.querySelectorAll('[data-player-reload]').forEach(btn => {
  btn.addEventListener('click', () => reloadPlayer(btn));
});

$('#queueSettingsForm').addEventListener('submit', e => {
  e.preventDefault();
  withButton(submitButton(e), async () => {
    await api('/api/settings', { method: 'POST', body: JSON.stringify({
      cooldownSec: Number($('#setCooldown').value),
      maxQueue: Number($('#setMaxQueue').value),
      allowDuplicates: $('#setDuplicates').checked
    }) });
    dirtyForms.delete('queueSettingsForm');
    toast('Настройки очереди сохранены');
    scheduleLoad();
  });
});

$('#chatSettingsForm').addEventListener('submit', e => {
  e.preventDefault();
  withButton(submitButton(e), async () => {
    await api('/api/settings', { method: 'POST', body: JSON.stringify({
      chatEnabled: $('#setChatEnabled').checked,
      chatPrefix: $('#setChatPrefix').value || '!',
      chatMinRole: $('#setChatMinRole').value,
      voteSkipNeed: Number($('#setVoteSkip').value),
      aiChatEnabled: $('#setAiChat').checked,
      aiKeywords: $('#setAiKeywords').value,
      aiActions: $('#setAiActions').value,
      aiAdult: $('#setAiAdult').checked,
      customCommands: ($('#setCustomCommands').value || '').split('\n').map(l => {
        const [n, t, c] = l.split('|'); return { name: n, text: t, cooldownSec: Number(c) || 0 };
      }).filter(c => c.name && c.text),
      chatTimers: ($('#setChatTimers').value || '').split('\n').map(l => {
        const i = l.lastIndexOf('|'); return i > 0 ? { text: l.slice(0, i), seconds: Number(l.slice(i + 1)) || 600 } : null;
      }).filter(Boolean),
      welcomeEnabled: $('#setWelcomeEnabled').checked,
      greetings: ($('#setGreetings').value || '').split('\n').map(x => x.trim()).filter(Boolean),
      alertsEnabled: $('#setAlertsEnabled').checked,
      alertText: $('#setAlertText').value,
      alertSound: $('#setAlertSound').value,
      ttsEnabled: $('#setTtsEnabled').checked,
    ttsReadChat: $('#setTtsReadChat').checked,
      ttsVoice: $('#setTtsVoice').value,
      ttsCooldownSec: Number($('#setTtsCooldown').value),
      goals: ($('#setGoals').value || '').split('\n').map(l => {
        const [n, cur, tgt] = l.split('|'); return { name: n, current: Number(cur) || 0, target: Number(tgt) || 100 };
      }).filter(g => g.name),
      discordWebhook: $('#setDiscordWebhook').value,
      discordNotifyOrders: $('#setDiscordNotifyOrders').checked,
      maxPerUser: Number($('#setMaxPerUser').value),
      maxDurationSec: Number($('#setMaxDur').value),
      announceNowPlaying: $('#setAnnounce').checked
    }) });
    dirtyForms.delete('chatSettingsForm');
    toast('Настройки чат-бота сохранены');
    scheduleLoad();
  });
});

$('#extraSettingsForm').addEventListener('submit', e => {
  e.preventDefault();
  withButton(submitButton(e), async () => {
    await api('/api/settings', { method: 'POST', body: JSON.stringify({
      publicOrders: $('#setPublicOrders').checked,
      fallbackUrls: ($('#setFallback').value || '').split('\n'),
      earnPerTrack: Number($('#setEarn').value),
      priorityCost: Number($('#setPriorityCost').value),
      dailyBonus: Number($('#setDaily').value),
      orderPrice: ($('#setOrderPrice').value || '').trim() === '' ? null : Number($('#setOrderPrice').value)
    }) });
    dirtyForms.delete('extraSettingsForm');
    toast('Сохранено');
    loadViewerOrder();
    scheduleLoad();
  });
});

$('#banForm').addEventListener('submit', e => {
  e.preventDefault();
  const lines = id => ($('#' + id).value || '').split('\n');
  withButton(submitButton(e), async () => {
    await api('/api/settings', { method: 'POST', body: JSON.stringify({
      bannedWords: lines('banWords'), bannedDomains: lines('banDomains'),
      bannedUsers: lines('banUsers'), bannedArtists: lines('banArtists')
    }) });
    dirtyForms.delete('banForm');
    toast('Баны сохранены');
    scheduleLoad();
  });
});

$('#setPlayerFrame').addEventListener('change', () => { frameDirty = true; paintFramePreview(); });
$('#setFrameUrl').addEventListener('input', () => { frameDirty = true; paintFramePreview(); });

$('#frameSettingsForm').addEventListener('submit', e => {
  e.preventDefault();
  const sel = $('#setPlayerFrame').value;
  const custom = $('#setFrameUrl').value.trim();
  if (sel === 'custom' && !safeCustomFrame(custom)) {
    toast('Нужна прямая https-ссылка на png/jpg/webp/svg', true);
    return;
  }
  withButton(submitButton(e), async () => {
    await api('/api/settings', { method: 'POST', body: JSON.stringify({
      playerFrame: sel === 'custom' ? custom : sel
    }) });
    dirtyForms.delete('frameSettingsForm');
    toast('Рамка сохранена — плеер подхватит её при следующем обновлении');
    frameDirty = false;
    scheduleLoad();
  });
});

// Drag-n-drop вместо нативного input file: зона кликабельна, файл попадает
// в тот же скрытый input, а имя показываем рядом.
const frameDrop = $('#frameDrop');
const frameInput = $('#frameFile');
const setFrameFile = file => {
  if (!file || !frameInput) return;
  const dt = new DataTransfer();
  dt.items.add(file);
  frameInput.files = dt.files;
  const label = $('#frameFileName');
  if (label) label.textContent = file.name;
  dirtyForms.add('frameSettingsForm');
  frameDirty = true;
};
if (frameDrop && frameInput) {
  frameDrop.addEventListener('click', () => frameInput.click());
  frameDrop.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); frameInput.click(); } });
  frameDrop.addEventListener('dragover', e => { e.preventDefault(); frameDrop.classList.add('over'); });
  frameDrop.addEventListener('dragleave', () => frameDrop.classList.remove('over'));
  frameDrop.addEventListener('drop', e => {
    e.preventDefault();
    frameDrop.classList.remove('over');
    setFrameFile(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]);
  });
  frameInput.addEventListener('change', () => setFrameFile(frameInput.files && frameInput.files[0]));
}

const btnStreamSummary = $('#btnStreamSummary');
if (btnStreamSummary) btnStreamSummary.addEventListener('click', loadStreamSummary);

// Одна плашка сохранения вместо десятка кнопок: собирает все изменённые формы.
const saveBar = $('#saveBar');
const updateSaveBar = () => { if (saveBar) saveBar.hidden = dirtyForms.size === 0; };
setInterval(updateSaveBar, 400);
$('#btnSaveAll').addEventListener('click', () => {
  for (const id of [...dirtyForms]) {
    const f = document.getElementById(id);
    if (f) f.requestSubmit();
  }
  setTimeout(updateSaveBar, 600);
});

// Загрузка с ПК или из галереи телефона: сервер кладёт файл в облако и
// возвращает прямую https-ссылку, которую сохраняем как обычную свою рамку.
$('#btnUploadFrame').addEventListener('click', () => withButton($('#btnUploadFrame'), async () => {
  const input = $('#frameFile');
  const file = input && input.files && input.files[0];
  if (!file) { toast('Сначала выбери файл рамки', true); return; }
  if (file.size > 2 * 1024 * 1024) { toast('Файл больше 2 МБ — уменьши картинку', true); return; }
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Не удалось прочитать файл'));
    reader.readAsDataURL(file);
  });
  const res = await api('/api/frame/upload', {
    method: 'POST', body: JSON.stringify({ data: dataUrl })
  });
  $('#setPlayerFrame').value = 'custom';
  $('#setFrameUrl').value = res.url;
  frameDirty = true;
  dirtyForms.add('frameSettingsForm');
  paintFramePreview();
  toast('Рамка загружена — нажми «Сохранить рамку»');
}));

// Фильтры модерации: что бот считает нарушением в ТВОЁМ канале.
$('#modFiltersForm').addEventListener('change', () => { filtersDirty = true; });
$('#modFiltersStrict').addEventListener('click', () => {
  for (const el of modFilterInputs()) el.checked = true;
  filtersDirty = true;
  dirtyForms.add('modFiltersForm');
});
$('#modFiltersSoft').addEventListener('click', () => {
  const keep = ['adult', 'extremism', 'hate'];
  for (const el of modFilterInputs()) el.checked = keep.includes(el.getAttribute('data-mod-cat'));
  filtersDirty = true;
  dirtyForms.add('modFiltersForm');
});
$('#modFiltersForm').addEventListener('submit', e => {
  e.preventDefault();
  const disabled = modFilterInputs()
    .filter(el => !el.checked)
    .map(el => el.getAttribute('data-mod-cat'));
  withButton(submitButton(e), async () => {
    await api('/api/settings', { method: 'POST', body: JSON.stringify({ modDisabled: disabled }) });
    dirtyForms.delete('modFiltersForm');
    filtersDirty = false;
    toast(disabled.length
      ? 'Фильтры сохранены: ' + disabled.length + ' тем бот больше не блокирует'
      : 'Фильтры сохранены: бот проверяет всё');
    scheduleLoad();
  });
});

$('#btnTwitchUnlink').addEventListener('click', () => withButton($('#btnTwitchUnlink'), async () => {
  if (!confirm('Отключить Twitch-канал? Выкупы за баллы перестанут работать.')) return;
  await api('/api/twitch/disconnect', { method: 'POST' });
  toast('Канал отключён');
  scheduleLoad();
}));

// Ежедневный бонус: календарь на 7 дней, каждый следующий выгоднее.
async function loadDaily() {
  const card = $('#dailyCard');
  if (!card) return;
  try {
    renderDaily(await api('/api/currency/daily'));
  } catch { /* бонус не критичен для панели */ }
}
function renderDaily(d) {
  const card = $('#dailyCard');
  if (!card) return;
  if (!d || !d.enabled) { card.hidden = true; return; }
  card.hidden = false;
  const day = Math.min(7, Math.max(1, Number(d.streak) + 1));
  $('#dailyDay').textContent = `День ${day} из 7`;
  $('#dailyHint').textContent = d.streak > 0
    ? `Серия: ${d.streak} из 7 · пропустишь день — начнётся заново`
    : 'Заходи каждый день — награда растёт';
  const cal = Array.isArray(d.calendar) ? d.calendar : [];
  const next = cal.find(x => !x.claimed && !x.today) || cal[day - 1];
  $('#dailyNext').textContent = d.claimedToday
    ? 'Бонус получен — приходи завтра'
    : next ? `Завтра: +${num(next.reward)}` : '';
  $('#dailyGrid').innerHTML = cal.map(x =>
    `<div class="daily-day${x.claimed ? ' claimed' : ''}${x.today ? ' today' : ''}">` +
    `<span class="dd-n">День ${x.day}</span>` +
    `<span class="dd-r">+${num(x.reward)}</span>` +
    `<span class="dd-s">${x.claimed ? 'получено' : x.today ? 'сегодня' : ''}</span></div>`
  ).join('');
  const grid = $('#dailyGrid');
  if (grid) grid.hidden = !$('#dailyMore')?.open;
  const btn = $('#btnDailyClaim');
  if (btn) {
    btn.disabled = !d.canClaim;
    btn.textContent = d.claimedToday
      ? 'Бонус получен'
      : `Забрать +${num(d.rewardToday)}`;
  }
}
{
  const more = $('#dailyMore');
  if (more) more.addEventListener('toggle', () => {
    const grid = $('#dailyGrid');
    if (grid) grid.hidden = !more.open;
  });
  const btn = $('#btnDailyClaim');
  if (btn) btn.addEventListener('click', () => withButton(btn, async () => {
    try {
      const d = await api('/api/currency/daily', { method: 'POST' });
      renderDaily(d);
      toast(`+${num(d.bonus)} монет — баланс ${num(d.balance)}`);
      loadCoins(true);
    } catch (e) {
      toast(e.message || 'Не удалось получить бонус', true);
      loadDaily();
    }
  }));
}

// Заказ зрителя на чужом канале: выбираешь стримера и платишь монетами.
// Карточка доступна и стримерам: свой канал в выбор не попадает, но видно,
// что зрители его в этом списке видят (self).
let voChannels = [];
let voSelf = null;
let voSource = 'youtube';
const VO_SOURCE_HINTS = {
  youtube: ['Ссылка на YouTube', 'https://youtu.be/…'],
  tiktok: ['Ссылка на TikTok', 'https://www.tiktok.com/@…/video/…'],
  rutube: ['Ссылка на Рутуб', 'https://rutube.ru/video/…'],
  vk: ['Ссылка на VK', 'https://vk.com/video…'],
  soundcloud: ['Ссылка на SoundCloud', 'https://soundcloud.com/…'],
  bandcamp: ['Ссылка на Bandcamp', 'https://…bandcamp.com/track/…'],
  dzen: ['Ссылка на Дзен', 'https://dzen.ru/video/watch/…'],
  telegram: ['Ссылка на Telegram', 'https://t.me/…'],
  dailymotion: ['Ссылка на Dailymotion', 'https://www.dailymotion.com/video/…'],
  vimeo: ['Ссылка на Vimeo', 'https://vimeo.com/…'],
  coub: ['Ссылка на Coub', 'https://coub.com/view/…']
};
function voSetSource(next) {
  voSource = next;
  const tabs = document.querySelectorAll('#voSources [data-vo-source]');
  for (const b of tabs) b.dataset.active = b.dataset.voSource === next ? '1' : '0';
  const urlWrap = $('#voUrlWrap'), fileWrap = $('#voFileWrap');
  if (urlWrap) urlWrap.hidden = next === 'file';
  if (fileWrap) fileWrap.hidden = next !== 'file';
  const url = $('#voUrl');
  if (url) {
    const hint = VO_SOURCE_HINTS[next] || VO_SOURCE_HINTS.youtube;
    url.required = next !== 'file';
    url.placeholder = hint[1];
    url.labels && (url.labels[0].firstChild.textContent = hint[0]);
  }
  const file = $('#voFile');
  if (file) file.required = next === 'file' && !file.files.length;
}
// Большой файл грузим кусками по 16 МБ: 1 ГБ не помещается ни в JSON, ни в RAM.
async function uploadBlobFile(file) {
  const start = await api('/api/upload/start', {
    method: 'POST', body: JSON.stringify({
      name: file.name, size: file.size, mime: file.type || 'application/octet-stream'
    })
  });
  const chunkSize = Number(start.chunkSize) || 16 * 1024 * 1024;
  for (let index = 0, offset = 0; offset < file.size; index++, offset += chunkSize) {
    const part = file.slice(offset, Math.min(file.size, offset + chunkSize));
    const r = await fetch(`/api/upload/chunk?id=${encodeURIComponent(start.id)}&index=${index}`, {
      method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: part
    });
    if (!r.ok) {
      let err = '';
      try { err = (await r.json()).error || ''; } catch {}
      throw new Error(err || 'Не удалось загрузить часть файла');
    }
  }
  const done = await api('/api/upload/finish', {
    method: 'POST', body: JSON.stringify({ id: start.id })
  });
  return done.url;
}
// Кнопка «Показать арт в эфире» — только владелец. Файл с компьютера уходит
// как base64 (до 8 МБ) или любая https-ссылка; сервер ставит приоритетный
// заказ show-art в очередь выбранного канала.
function paintOwnerArt(show) {
  const panel = $('#ownerArtPanel');
  if (panel) panel.hidden = !show;
}
(function initOwnerArt() {
  const btn = $('#btnOwnerArt');
  if (!btn) return;
  const readAsData = file => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(new Error('Не удалось прочитать файл'));
    r.readAsDataURL(file);
  });
  btn.addEventListener('click', () => withButton(btn, async () => {
    const file = ($('#ownerArtFile') && $('#ownerArtFile').files || [])[0];
    const url = String(($('#ownerArtUrl') || {}).value || '').trim();
    const channel = String(($('#ownerArtChannel') || {}).value || '').trim() || 'enenot_';
    const dur = Math.max(3, Math.min(120, Number(($('#ownerArtDur') || {}).value) || 10));
    const now = !!(($('#ownerArtNow') || {}).checked);
    let body;
    if (file) {
      if (file.size > 8 * 1024 * 1024) return toast('Файл до 8 МБ — гиф/картинка поменьше', true);
      const data = await readAsData(file);
      const kind = file.type.startsWith('video/') ? 'video'
        : (file.type === 'image/gif' ? 'gif' : 'image');
      body = { channel, data, artKind: kind, durationSec: dur, now };
    } else if (url) {
      const kind = /\.(mp4|webm|mov)(\?|#|$)/i.test(url) ? 'video' : (/\.(gif)(\?|#|$)/i.test(url) ? 'gif' : 'image');
      body = { channel, url, artKind: kind, durationSec: dur, now };
    } else {
      return toast('Выбери файл или вставь ссылку на арт', true);
    }
    const d = await api('/api/admin/show-art', { method: 'POST', body: JSON.stringify(body) });
    if ($('#ownerArtFile')) $('#ownerArtFile').value = '';
    toast(d.ok
      ? (d.wasPlaying ? 'Арт пошёл в эфир прямо сейчас 🎨' : 'Арт в очереди — покажется следующим 🎨')
      : (d.error || 'Не получилось'), !d.ok);
  }));
})();
function voPaintCost() {
  const sel = $('#voChannel');
  if (!sel) return;
  const cur = voChannels.find(x => x.name === sel.value);
  const cost = cur ? num(cur.cost) : 0;
  $('#voCost').textContent = num(cost);
  $('#voCostLine').textContent = cur ? `@${cur.name} · ${cost > 0 ? cost + ' монет' : 'бесплатно'}` : '';
  const selfOn = voSelf
    ? ` Твой канал @${voSelf.name} есть в списке — зрители видят его точно так же.`
    : '';
  $('#voHint').textContent = cur
    ? `Заказ на канале @${cur.name} · ${cost > 0 ? cost + ' монет' : 'бесплатно'} · ${cur.rewardName || 'Заказ трека'}`
    : voChannels.length
      ? 'Выбери стримера из списка.' + selfOn
      : voSelf
        ? `Ты принимаешь заказы с сайта — @${voSelf.name} в списке. Выбери его, чтобы проверить заказ.`
        : (typeof me !== 'undefined' && me && me.accountType === 'streamer')
          ? 'Твой канал пока не принимает заказы с сайта — включи «Публичная страница заказа для зрителей» в настройках.'
          : 'Ни один стример пока не включил заказы с сайта. Заказы за баллы Twitch работают отдельно — награду выкупают в Twitch на канале стримера.';
}
async function loadViewerOrder() {
  const card = $('#viewerOrderCard');
  if (!card || card.hidden) return;
  const sel = $('#voChannel');
  try {
    const d = await api('/api/viewer/order');
    voChannels = Array.isArray(d.channels) ? d.channels : [];
    voSelf = d.self || null;
    sel.innerHTML = voChannels.length
      ? voChannels.map(c => `<option value="${esc(c.name)}">@${esc(c.name)} · ${num(c.cost)} монет</option>`).join('')
      : `<option value="">${voSelf ? 'Ты принимаешь заказы с сайта' : 'Пока никто не принимает заказы'}</option>`;
    sel.disabled = !voChannels.length;
    $('#voGo').disabled = !voChannels.length;
    voPaintCost();
  } catch {
    sel.innerHTML = '<option value="">Не удалось загрузить каналы</option>';
    sel.disabled = true;
    $('#voGo').disabled = true;
  }
}
{
  const sel = $('#voChannel');
  if (sel) sel.addEventListener('change', voPaintCost);
  for (const tab of document.querySelectorAll('#voSources [data-vo-source]')) {
    tab.addEventListener('click', () => voSetSource(tab.dataset.voSource));
  }
  voSetSource('youtube');
  const form = $('#viewerOrderForm');
  if (form) form.addEventListener('submit', e => {
    e.preventDefault();
    const channel = $('#voChannel').value;
    const url = $('#voUrl').value.trim();
    if (!channel) return toast('Пока не у кого заказать', true);
    if (voSource === 'file') {
      const f = $('#voFile') && $('#voFile').files[0];
      if (!f) return toast('Выбери аудио или видео с устройства', true);
      const btn = $('#voGo');
      withButton(btn, async () => {
        try {
          const url = await uploadBlobFile(f);
          const d = await api('/api/viewer/order', {
            method: 'POST', body: JSON.stringify({ channel, url, source: 'file' })
          });
          $('#voFile').value = '';
          toast(`Файл ушёл на проверку ботом, затем в очередь @${channel}${d.cost ? ' · −' + num(d.cost) + ' монет' : ''}`);
          loadCoins(true); loadMyOrders(); loadDaily();
        } catch (err) {
          toast(err.message || 'Не удалось заказать', true);
          if (err.status === 402) loadViewerOrder();
        }
      });
      return;
    }
    if (!url) return toast(`Вставь ${(VO_SOURCE_HINTS[voSource] || VO_SOURCE_HINTS.youtube)[0].toLowerCase()}`, true);
    const btn = $('#voGo');
    withButton(btn, async () => {
      try {
        const d = await api('/api/viewer/order', {
          method: 'POST', body: JSON.stringify({ channel, url, source: voSource })
        });
        $('#voUrl').value = '';
        toast(`${voSource === 'youtube' ? 'Трек ушёл в очередь' : 'Трек ушёл на проверку ботом'} @${channel}${d.cost ? ' · −' + num(d.cost) + ' монет' : ''}`);
        loadCoins(true);
        loadMyOrders();
        loadDaily();
      } catch (err) {
        toast(err.message || 'Не удалось заказать', true);
        if (err.status === 402) loadViewerOrder();
      }
    });
  });
}


function renderSub(d, box) {
  const perk = id => id === 'free' ? [
    ['Заказы с проверкой модератора', true],
    ['Монеты за сыгранные треки', true],
    ['Чат-бот и публичная страница', true],
    ['Приоритет и ×N монет', false]
  ] : [
    ['Заказы без проверки', true],
    [`×${id === 'elite' ? 3 : 2} монет за треки`, true],
    ['Приоритет бесплатно', true],
    ['Значок в чате', id === 'elite']
  ];
  const plan = esc(d.plan);
  const days = esc(d.daysLeft);
  const balance = esc(d.balance);
  const costOf = id => esc((d.plans && d.plans[id] && d.plans[id].cost) || 0);
  const cardSub = (id, nm, price, hot) => `
    <div class="sub-card${hot ? ' hot' : ''}">
      ${hot ? '<span class="sub-badge">ВЫГОДНО</span>' : ''}
      <div class="nm">${esc(nm)}</div>
      <div class="pr">${esc(price)}</div>
      <ul>${perk(id).map(([t, ok]) => `<li class="${ok ? '' : 'no'}">${esc(t)}</li>`).join('')}</ul>
      ${id === 'free'
        ? `<button class="sm" disabled style="opacity:.6">${plan === 'free' ? 'Текущий план' : 'Бесплатно'}</button>`
        : plan === id
          ? `<button class="sm" disabled style="opacity:.6">Активна · ${days} дн.</button>`
          : `<button class="sm ${hot ? 'primary' : ''}" data-buy="${esc(id)}">Купить за ${costOf(id)} монет</button>`}
    </div>`;
  box.innerHTML = `
    <div class="admin-title" style="margin-bottom:8px">Подписка за монеты · баланс ${balance} монет</div>
    <div class="sub-grid">
      ${cardSub('free', 'Free', '0 монет', false)}
      ${cardSub('pro', 'Pro', `${costOf('pro')} монет/мес`, true)}
      ${cardSub('elite', 'Elite', `${costOf('elite')} монет/мес`, false)}
    </div>
    <div class="hint" style="margin-top:10px">Подписка действует 30 дней, при повторной покупке срок продлевается. Монеты зарабатываются за сыгранные треки и ежедневный бонус.</div>`;
  box.querySelectorAll('[data-buy]').forEach(b => b.addEventListener('click', () => withButton(b, async () => {
    const r = await api('/api/sub/buy', { method: 'POST', body: JSON.stringify({ plan: b.dataset.buy }) });
    toast(`Подписка ${String(r.plan || '').toUpperCase()} активна! −${r.cost} монет`);
    loadCoins(true);
    // Переоткрыть с новыми данными: один клик — одна загрузка.
    subOpen = false;
    box.hidden = true;
    $('#btnSub').click();
  })));
}

$('#btnSub').addEventListener('click', () => withButton($('#btnSub'), async () => {
  const box = $('#subBox');
  if (subOpen) { box.hidden = true; subOpen = false; return; }
  subOpen = true;
  box.hidden = false;
  box.innerHTML = '<div class="hint">Загрузка…</div>';
  try {
    renderSub(await api('/api/sub'), box);
  } catch (e) {
    subOpen = false;
    box.innerHTML = `<div class="hint">${esc(e.message)}</div>`;
  }
}));

$('#btnRefresh').addEventListener('click', () => { scheduleLoad(); toast('Обновлено'); });
// --- Модерация: два понятных режима вместо трёх переключателей ---
// «Автоматически»: бот проверяет и сам пропускает чистые заказы.
// «С моим одобрением»: после проверки заказ ждёт решения стримера.
// На сервере это существующие флаги requireModeration + botManualApprove.
function modModeOf(s) {
  const st = (s && s.settings) || {};
  const botOn = !!(s && s.bot && s.bot.enabled);
  if (st.botManualApprove) return 'manual';
  if (!botOn && st.requireModeration) return 'manual';
  return 'auto';
}
function paintBotControl(on, globalOff) {
  const sw = $('#btnBotToggle');
  const active = !!on && !globalOff;
  if (sw) {
    sw.classList.toggle('on', active);
    sw.setAttribute('aria-checked', active ? 'true' : 'false');
    sw.disabled = !!globalOff;
    sw.title = globalOff ? 'Бот выключен администратором' : active ? 'Выключить бота' : 'Включить бота';
  }
  const pill = $('#botPill');
  if (pill) {
    pill.textContent = globalOff ? 'Недоступен' : active ? 'Вкл' : 'Выкл';
    pill.classList.toggle('on', active);
  }
  const hint = $('#botHint');
  if (hint) {
    hint.textContent = globalOff
      ? 'Выключен администратором для всех каналов.'
      : active
        ? 'Проверяет заказы в твоём канале.'
        : (modModeOf(lastState) === 'manual'
          ? 'Выключен — заказы ждут твоего подтверждения.'
          : 'Выключен — заказы идут в очередь без проверки.');
  }
}
function paintModMode(mode) {
  document.querySelectorAll('#sp-moder [data-mod-mode]').forEach(r => {
    r.checked = r.dataset.modMode === mode;
    const card = r.closest('.mod-mode');
    if (card) card.classList.toggle('on', r.checked);
  });
  // Общий блок «Ждут твоего одобрения» живёт во вкладке «Очередь» и не зависит
  // от личного режима модерации владельца — его рисует paintAdminPending().
  if (lastState && lastState.bot) paintBotControl(!!lastState.bot.enabled, lastState.bot.globalEnabled === false);
}
let modBusy = false;
async function saveModMode(mode) {
  if (modBusy) return;
  modBusy = true;
  const s = lastState || {};
  const botOn = !!(s.bot && s.bot.enabled);
  const body = mode === 'manual'
    ? { requireModeration: true, botManualApprove: true }
    : { requireModeration: botOn, botManualApprove: false };
  try {
    await api('/api/settings', { method: 'POST', body: JSON.stringify(body) });
    if (s.settings) Object.assign(s.settings, body);
    paintModMode(mode);
    toast(mode === 'manual'
      ? 'Заказы ждут твоего одобрения'
      : botOn ? 'Бот проверяет заказы автоматически' : 'Заказы сразу попадают в очередь');
    scheduleLoad();
  } catch (e) {
    toast(e.message, true);
    paintModMode(modModeOf(lastState));
  } finally { modBusy = false; }
}
document.querySelectorAll('#sp-moder [data-mod-mode]').forEach(r =>
  r.addEventListener('change', () => { if (r.checked) saveModMode(r.dataset.modMode); }));
$('#btnBotToggle').addEventListener('click', async () => {
  if (modBusy) return;
  modBusy = true;
  try {
    const cur = await api('/api/bot/status');
    if (!cur.globalEnabled) { toast('Бот выключен администратором', true); return; }
    const next = !cur.channelEnabled;
    const d = await api('/api/bot/toggle', { method: 'POST', body: JSON.stringify({ enabled: next }) });
    const mode = modModeOf(lastState);
    // В автоматическом режиме выключенный бот не должен оставлять заказы висеть:
    // без бота заказы сразу идут в очередь, с ботом — снова проверяются.
    if (mode === 'auto') {
      await api('/api/settings', { method: 'POST', body: JSON.stringify({ requireModeration: next }) });
      if (lastState && lastState.settings) lastState.settings.requireModeration = next;
    }
    if (lastState && lastState.bot) {
      lastState.bot.enabled = !!next && !!d.globalEnabled;
      lastState.bot.channelEnabled = !!next;
    }
    toast(next ? 'Бот включён в твоём канале'
      : mode === 'manual' ? 'Бот выключен: заказы ждут твоего одобрения' : 'Бот выключен: заказы сразу попадают в очередь');
    paintModMode(modModeOf(lastState));
    await loadBotStatus();
    scheduleLoad();
  } catch (e) { toast(e.message, true); }
  finally { modBusy = false; }
});
$('#btnBotGlobal').addEventListener('click', () => withButton($('#btnBotGlobal'), async () => {
  const cur = await api('/api/bot/status');
  const warn = cur.globalEnabled
    ? 'Выключить бота сразу для ВСЕХ каналов? Заказы через бота и команды модерации перестанут работать у всех стримеров, пока ты не включишь его обратно.'
    : 'Включить бота обратно для всех каналов?';
  if (!confirm(warn)) return;
  const d = await api('/api/bot/global-toggle', { method: 'POST', body: JSON.stringify({ enabled: !cur.globalEnabled }) });
  toast(d.globalEnabled ? 'Бот включён для всех каналов' : 'Бот выключен для всех каналов');
  loadBotStatus();
  scheduleLoad();
}));

// Общий бан-лист владельца: один список на все каналы.
const BL_FIELDS = { bannedArtists: '#blArtists', bannedWords: '#blWords', bannedDomains: '#blDomains', bannedUsers: '#blUsers' };
async function loadBlocklist() {
  try {
    const d = await api('/api/admin/blocklist');
    for (const [k, sel] of Object.entries(BL_FIELDS)) {
      const el = $(sel);
      if (el) el.value = (Array.isArray(d[k]) ? d[k] : []).join('\n');
    }
  } catch {}
}
$('#btnBlSave').addEventListener('click', () => withButton($('#btnBlSave'), async () => {
  const body = {};
  for (const [k, sel] of Object.entries(BL_FIELDS)) {
    body[k] = String($(sel).value || '').split('\n').map(s => s.trim()).filter(Boolean);
  }
  const d = await api('/api/admin/blocklist', { method: 'PUT', body: JSON.stringify(body) });
  toast(`Список сохранён: артистов ${d.bannedArtists.length}, слов ${d.bannedWords.length}`);
}));

const logout = async () => {
  try {
    await api('/api/auth/logout', { method: 'POST', noRedirect: true });
  } catch (e) {
    toast(e.message, true);
    return; // уходим только после успешного выхода
  }
  location.href = '/';
};
$('#btnOut').addEventListener('click', logout);

// --- админ-панель и аналитика ---
async function loadBotStatus() {
  try {
    const d = await api('/api/bot/status');
    if (lastState) {
      lastState.bot = Object.assign({}, lastState.bot, {
        enabled: !!d.enabled, globalEnabled: !!d.globalEnabled, channelEnabled: d.channelEnabled !== false
      });
    }
    paintBotControl(!!d.enabled, !d.globalEnabled);
    if (lastState && lastState.settings) paintModMode(modModeOf(lastState));

    // Глобальный блок — только у владельца (сама секция скрыта для остальных).
    const gp = $('#botGlobalPill');
    if (gp) {
      gp.textContent = d.globalEnabled ? 'бот: включён' : 'бот: выключен';
      gp.className = 'pill ' + (d.globalEnabled ? 'on' : 'off');
      $('#botGlobalHint').textContent = d.globalEnabled
        ? 'работает во всех каналах, где его не отключили'
        : 'выключен для всех каналов, служебный ключ не действует';
      $('#btnBotGlobal').textContent = d.globalEnabled ? 'Выключить бота для всех' : 'Включить бота для всех';
    }
  } catch {
    const sw = $('#btnBotToggle');
    if (sw) sw.disabled = true;
    const pill = $('#botPill');
    if (pill) pill.textContent = 'нет доступа';
  }
}

let adminPendingTimer = null;
let adminPendingSig = null;
let adminPendingPrimed = false;
const knownAdminPendingIds = new Set();

function paintAdminPending() {
  const show = !!(me && me.role === 'owner');
  const wrap = $('#adminPendingWrap');
  if (wrap) wrap.hidden = !show;
  paintOwnerArt(show);
  if (!show) {
    const nav = $('#navPending');
    if (nav) nav.hidden = true;
    if (adminPendingTimer) { clearInterval(adminPendingTimer); adminPendingTimer = null; }
    return;
  }
  if (!adminPendingTimer) adminPendingTimer = setInterval(loadAdminPending, 4000);
  loadAdminPending();
}

const PENDING_WHY = {
  bot: 'на проверке бота', 'bot-review': 'вопрос от бота', auto: 'флаг автопроверки',
  sight: 'нужен взгляд', deep: 'после досмотра'
};

async function loadAdminPending() {
  if (!me || me.role !== 'owner') return;
  try {
    const d = await api('/api/admin/pending');
    const items = Array.isArray(d.items) ? d.items : [];
    const count = $('#adminPendingCount');
    if (count) count.textContent = String(items.length);
    const wrap = $('#adminPendingWrap');
    if (wrap) wrap.classList.toggle('is-empty', !items.length);

    // Счётчик в меню «Очередь» видно из любого раздела — сразу заметно,
    // что кто-то ждёт одобрения.
    const nav = $('#navPending');
    if (nav) {
      nav.hidden = items.length === 0;
      nav.textContent = String(items.length);
    }

    // Сигналим только о НОВЫХ заказах (при первой загрузке страницы не пищим).
    const fresh = [];
    for (const i of items) {
      if (!knownAdminPendingIds.has(i.id)) {
        knownAdminPendingIds.add(i.id);
        if (adminPendingPrimed) fresh.push(i);
      }
    }
    if (fresh.length) {
      toast(`На модерации новый заказ (${fresh.length}) — ждёт в «Очереди»`);
      try { beep('review'); } catch {}
    }
    adminPendingPrimed = true;

    // Перерисовываем список только при изменении состава/статуса, чтобы
    // кнопки под курсором не прыгали и не мешали нажатию.
    const sig = items.map(i => [i.id, i.status, i.needsReview, i.deep && i.deep.state].join(':')).join('|');
    if (sig === adminPendingSig) return;
    adminPendingSig = sig;
    const box = $('#adminPendingBox');
    if (!box) return;
    box.innerHTML = items.length ? items.map(i => {
      const deepState = i.deep && i.deep.state;
      const why = (deepState && deepState !== 'clean')
        ? 'проверка: ' + ({ flagged: 'флаг', error: 'ошибка', checking: 'идёт досмотр' }[deepState] || deepState)
        : (PENDING_WHY[i.needsReview] || 'на проверке');
      return `
      <div class="card">
        <div class="info">
          <div class="t">${esc(i.title || i.youtubeId)}</div>
          <div class="m"><span>канал: @${esc(i.owner)}</span><span>от: ${esc(i.requester)}</span><span>${esc(why)}</span></div>
        </div>
        <div class="acts">
          ${ytButton(i.youtubeId)}
          <button class="sm ok" type="button" data-amod="approve" data-id="${esc(i.id)}">Одобрить</button>
          <button class="sm bad" type="button" data-amod="reject" data-id="${esc(i.id)}">Отклонить</button>
        </div>
      </div>`;
    }).join('') : '<div class="mod-pending-empty">Сейчас ничего не ждёт — новые заказы появятся здесь сами.</div>';
  } catch (e) { /* не владелец или сбой сети — повторим на следующем опросе */ }
}
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-amod]');
  if (!b || actionBusy) return;
  actionBusy = true;
  b.disabled = true;
  try {
    await api('/api/admin/moderate', { method: 'POST', body: JSON.stringify({ id: b.dataset.id, action: b.dataset.amod }) });
    toast(b.dataset.amod === 'approve' ? 'Заказ одобрен и встал в очередь' : 'Заказ отклонён');
    loadAdminPending();
  } catch (err) { toast(err.message, true); }
  finally {
    actionBusy = false;
    if (b.isConnected) b.disabled = false;
  }
});
let cwChannel = '';
let cwSig = '';
let cwBusy = false;
let cwSummary = null;
let cwSummaryAt = 0;
const cwTime = ts => {
  const n = Number(ts);
  if (!n) return '—';
  return new Date(n).toLocaleString('ru-RU', {
    day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
  });
};
// Аватар показываем только с CDN Twitch; иначе — кружок с первой буквой.
const cwAvatarOk = u => /^https:\/\/static-cdn\.jtvnw\.net\//.test(String(u || ''));
const cwInitial = name => String(name || '?').replace(/^@/, '').slice(0, 1).toUpperCase() || '?';
function cwCard(v) {
  const name = v.name || v.login || '?';
  const avatar = cwAvatarOk(v.avatar)
    ? `<img class="cw-av" src="${esc(v.avatar)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
    : `<span class="cw-av cw-av-ph" aria-hidden="true">${esc(cwInitial(name))}</span>`;
  return `<div class="cw-card${v.here ? ' here' : ''}">
    ${avatar}
    <div class="cw-body">
      <div class="cw-name">${esc(name)}</div>
      <div class="cw-login">@${esc(v.login || '')}</div>
      <div class="cw-when">зашёл ${esc(cwTime(v.first))} · был ${esc(cwTime(v.last))}</div>
    </div>
    ${v.here ? '<span class="pill on cw-badge">в чате</span>' : ''}
  </div>`;
}
async function loadChatWatch() {
  if (cwBusy) return;
  cwBusy = true;
  try {
    // Список каналов (select) перезапрашиваем раз в 5 с; карточки — каждую
    // секунду, но данные всё равно берутся из памяти сервера.
    if (!cwSummary || Date.now() - cwSummaryAt > 5000) {
      cwSummary = await api('/api/admin/chatwatch');
      cwSummaryAt = Date.now();
    }
    const s = cwSummary;
    const channels = Array.isArray(s.channels) ? s.channels : [];
    if (!channels.some(c => c.login === cwChannel)) cwChannel = channels.length ? channels[0].login : '';
    // Пересобираем select только при реальном изменении, иначе открытый
    // список каналов закрывался бы каждую секунду.
    const sig = channels.map(c => `${c.login}:${c.total}:${c.present || 0}:${c.error ? 1 : 0}`).join('|');
    if (sig !== cwSig) {
      cwSig = sig;
      const sel = $('#cwChannel');
      sel.innerHTML = '<option value="">— выбери канал —</option>' + channels.map(c =>
        `<option value="${esc(c.login)}">@${esc(c.login)} · ${num(c.present || 0)} в чате · ${num(c.total)} в истории${c.error ? ' ⚠' : ''}</option>`).join('');
      sel.value = cwChannel;
    }
    if (!cwChannel) {
      $('#cwStatus').textContent = channels.length ? 'Нет данных по каналам' : 'Нет подключённых каналов';
      $('#cwList').innerHTML = '';
      return;
    }
    const d = await api('/api/admin/chatwatch/detail?channel=' + encodeURIComponent(cwChannel) + '&limit=500');
    // Пока шли запросы, могли переключить канал — устаревший ответ не рисуем.
    if (cwChannel.toLowerCase() !== String(d.login || cwChannel).toLowerCase()) return;
    const meta = channels.find(c => c.login === cwChannel) || {};
    const live = meta.live || {};
    const presentNow = Array.isArray(d.viewers) ? d.viewers.filter(v => v.here).length : 0;
    $('#cwStatus').textContent =
      (live.on ? `стрим LIVE · ${num(live.viewers)} зрителей` : 'стрим оффлайн')
      + ` · в чате сейчас ${num(presentNow)} · в истории ${num(d.viewers && d.viewers.length)}`
      + ` · опрос Twitch раз в ${num(s.pollMs / 1000)} с · обновление карточек 1 с`
      + (d.error ? ` · ${d.error} — переподключи канал с новым правом` : '');
    const viewers = (Array.isArray(d.viewers) ? d.viewers : []).slice()
      .sort((a, b) => (b.here ? 1 : 0) - (a.here ? 1 : 0) || (b.last || 0) - (a.last || 0));
    $('#cwList').innerHTML = viewers.length
      ? viewers.map(cwCard).join('')
      : '<div class="empty">Пока никто не заходил в чат</div>';
  } catch (e) { $('#cwStatus').textContent = e.message; }
  finally { cwBusy = false; }
}
$('#cwChannel').addEventListener('change', e => {
  cwChannel = e.target.value;
  cwSig = '';
  loadChatWatch();
});
$('#cwRefresh').addEventListener('click', () => withButton($('#cwRefresh'), async () => {
  await api('/api/admin/chatwatch/refresh', { method: 'POST' });
  cwSummary = null;
  cwSig = '';
  await loadChatWatch();
  toast('Монитор обновлён');
}));
$('#cwClear').addEventListener('click', () => withButton($('#cwClear'), async () => {
  await api('/api/admin/chatwatch/clear', {
    method: 'POST', body: JSON.stringify({ channel: cwChannel })
  });
  toast('Убраны из истории все, кого нет в чате');
  cwSummary = null;
  cwSig = '';
  loadChatWatch();
}));

async function loadEconomy() {
  try {
    const d = await api('/api/admin/economy');
    setField('#ecoPrice', d.defaultPrice ?? 20);
    setField('#ecoStreamer', d.streamerShare ?? 70);
    setField('#ecoSite', d.siteShare ?? 24);
    setField('#ecoCashback', d.viewerCashback ?? 6);
    setField('#ecoPoints', d.pointsPercent ?? 6);
    const box = $('#ecoStreamers');
    const list = Array.isArray(d.streamers) ? d.streamers : [];
    box.innerHTML = list.map(st => `<div class="card adm-row" data-eco-id="${esc(st.id)}">
      <div class="info">
        <div class="t">${esc(st.username)} ${st.login ? '<span class="tag">@' + esc(st.login) + '</span>' : ''}</div>
        <div class="m"><span>своя цена: ${st.ownPrice === null ? '—' : esc(num(st.ownPrice))}</span><span>сейчас: ${esc(num(st.effectivePrice))} монет</span></div>
      </div>
      <div class="acts">
        <input type="number" min="0" max="1000000" placeholder="цена сайта" data-eco-input value="${st.override === null || st.override === undefined ? '' : esc(st.override)}">
        <button class="sm primary" type="button" data-eco-save>Сохранить</button>
        ${st.override === null || st.override === undefined ? '' : '<button class="sm" type="button" data-eco-clear>Сброс</button>'}
      </div>
    </div>`).join('') || '<div class="empty">Стримеров пока нет</div>';
  } catch (e) {
    $('#ecoStreamers').innerHTML = '<div class="msg err">' + esc(e.message) + '</div>';
  }
}
if ($('#economyForm')) $('#economyForm').addEventListener('submit', e => {
  e.preventDefault();
  withButton(submitButton(e), async () => {
    await api('/api/admin/economy', { method: 'POST', body: JSON.stringify({
      defaultPrice: Number($('#ecoPrice').value),
      streamerShare: Number($('#ecoStreamer').value),
      siteShare: Number($('#ecoSite').value),
      viewerCashback: Number($('#ecoCashback').value),
      pointsPercent: Number($('#ecoPoints').value)
    }) });
    toast('Экономика сохранена');
    loadEconomy();
  });
});
if ($('#ecoStreamers')) $('#ecoStreamers').addEventListener('click', async e => {
  const row = e.target.closest('[data-eco-id]');
  if (!row) return;
  const clear = e.target.closest('[data-eco-clear]');
  const save = e.target.closest('[data-eco-save]');
  if (!save && !clear) return;
  const input = row.querySelector('[data-eco-input]');
  const val = clear || (input.value || '').trim() === '' ? null : Number(input.value);
  try {
    await api('/api/admin/economy', { method: 'POST', body: JSON.stringify({ overrides: { [row.dataset.ecoId]: val } }) });
    toast(val === null ? 'Цена снова общая' : 'Цена стримера обновлена');
    loadEconomy();
  } catch (err) { toast(err.message, true); }
});

async function loadUptime() {
  try {
    const d = await api('/api/admin/uptime');
    const ok = d.ok === true, bad = d.ok === false;
    const pill = $('#uptimePill');
    if (pill) {
      pill.textContent = ok ? 'сайт: онлайн' : bad ? 'сайт: упал' : 'нет данных';
      pill.className = 'pill' + (ok ? ' on' : bad ? ' bad' : '');
    }
    const ago = d.at ? new Date(d.at).toLocaleString('ru-RU') : 'никогда';
    const site = d.site ? `${d.site.ok ? 'онлайн' : 'недоступен'}${d.site.status ? ' (' + d.site.status + ')' : ''}` : '—';
    const bot = d.bot ? (d.bot.ok ? 'на связи' : 'нет ответа') : '—';
    const local = d.running === true ? 'запущен' : d.running === false ? 'не запущен' : '—';
    $('#uptimeStatus').textContent =
      `Сайт: ${site} · Twitch-бот: ${bot} · локальный агент: ${local} · проверка: ${ago}` +
      (d.fails ? ` · провалов подряд: ${d.fails}` : '') +
      (d.action ? ` · последнее действие: ${d.action}` : '');
  } catch (e) {
    $('#uptimeStatus').textContent = 'Не удалось получить статус: ' + e.message;
  }
}
$('#btnUptimeRefresh').addEventListener('click', () => loadUptime());
$('#btnUptimeRestartBot').addEventListener('click', e => withButton(e.currentTarget, async () => {
  await api('/api/admin/uptime/restart-bot', { method: 'POST' });
  toast('Запрос на перезапуск бота отправлен');
  setTimeout(loadUptime, 3000);
}));

async function loadAdminChatChannels() {
  const sel = $('#adminChatChannel');
  if (!sel) return;
  try {
    const d = await api('/api/admin/chat/channels');
    const list = Array.isArray(d.channels) ? d.channels : [];
    const old = sel.value;
    sel.innerHTML = '<option value="">— выбери канал —</option>' + list.map(ch =>
      `<option value="${esc(ch.id)}">@${esc(ch.login || ch.username)}</option>`).join('');
    if (list.some(ch => ch.id === old)) sel.value = old;
  } catch (e) { /* панель останется пустой, сайт не падает */ }
  loadAdminChatLog();
}
async function loadAdminChatLog() {
  const box = $('#adminChatLog');
  if (!box) return;
  try {
    const d = await api('/api/admin/chat/log');
    const acc = $('#adminChatAccount');
    if (acc) acc.textContent = d.account || '4555_bot';
    const rows = Array.isArray(d.items) ? d.items : [];
    box.innerHTML = rows.map(r => `<div class="card adm-row">
      <div class="info">
        <div class="t">@${esc(r.login || r.channel)} <span class="muted">${esc(new Date(r.at).toLocaleString('ru-RU'))}</span></div>
        <div class="m">${esc(r.text)}</div>
      </div>
      <span class="tag ${r.ok ? '' : 'pending'}">${r.ok ? 'отправлено' : 'не отправлено'}</span>
    </div>`).join('') || '<div class="empty">Сообщений пока нет</div>';
  } catch (e) {
    box.innerHTML = '<div class="empty">Лог недоступен</div>';
  }
}
$('#btnAdminChatSend').addEventListener('click', e => withButton(e.currentTarget, async () => {
  const userId = $('#adminChatChannel').value;
  const text = $('#adminChatText').value.trim();
  if (!userId || !text) { toast('Выбери канал и напиши текст', true); return; }
  const r = await api('/api/admin/chat/send', {
    method: 'POST', body: JSON.stringify({ userId, text })
  });
  if (r.ok === false) throw new Error('Twitch не принял сообщение');
  $('#adminChatText').value = '';
  toast('Сообщение отправлено в чат');
  loadAdminChatLog();
}));

function fillAuditUsers(users) {
  const sel = $('#auditUser');
  if (!sel) return;
  const old = sel.value;
  sel.innerHTML = '<option value="">— выбери аккаунт —</option>' + (Array.isArray(users) ? users : [])
    .map(u => `<option value="${esc(u.id)}">@${esc(u.username)}${u.role === 'owner' ? ' · owner' : ''}</option>`).join('');
  if (old && (Array.isArray(users) ? users : []).some(u => u.id === old)) sel.value = old;
}
async function loadAudit() {
  const box = $('#auditList');
  const id = $('#auditUser') ? $('#auditUser').value : '';
  if (!box) return;
  if (!id) { box.innerHTML = '<div class="empty">Выбери аккаунт выше</div>'; return; }
  box.innerHTML = '<div class="empty">Загрузка…</div>';
  try {
    const d = await api('/api/admin/account/audit?userId=' + encodeURIComponent(id));
    const when = t => t ? new Date(t).toLocaleString('ru-RU') : '—';
    const sessions = Array.isArray(d.sessions) ? d.sessions : [];
    const chat = Array.isArray(d.chat) ? d.chat : [];
    const ai = Array.isArray(d.ai) ? d.ai : [];
    const human = Array.isArray(d.human) ? d.human : [];
    box.innerHTML = `
      <div class="card adm-row"><div class="info">
        <div class="t">@${esc(d.user && d.user.login || '')} <span class="muted">${esc(d.user && d.user.username || '')}</span></div>
        <div class="m">входов: ${esc(sessions.length)} · сам писал в чате: ${esc(human.length)} · бот по его словам: ${esc(ai.length)} · боту писали: ${esc(chat.length)}</div>
      </div></div>
      ${sessions.map(s => `<div class="card adm-row"><div class="info">
        <div class="t">Вход ${esc(when(s.at))} <span class="muted">до ${esc(when(s.exp))}</span></div>
        <div class="m">IP: ${esc(s.ip || 'не сохранён')} · сессия: ${esc(s.hash)}…</div>
      </div></div>`).join('') || '<div class="empty">Входов не записано</div>'}
      ${chat.map(r => `<div class="card adm-row"><div class="info">
        <div class="t">В чат канала @${esc(r.login || r.channel)} <span class="muted">${esc(when(r.at))}</span></div>
        <div class="m">${esc(r.text)}</div>
      </div><span class="tag ${r.ok ? '' : 'pending'}">${r.ok ? 'отправлено' : 'не отправлено'}</span></div>`).join('')}
      ${ai.map(r => `<div class="card adm-row"><div class="info">
        <div class="t">${esc(r.who)} · ${esc(r.trigger)} <span class="muted">${esc(when(r.at))}</span></div>
        <div class="m">${esc(r.answer)}</div>
      </div></div>`).join('')}
      ${human.map(r => `<div class="card adm-row"><div class="info">
        <div class="t">Сам писал в @${esc(r.channelLogin || r.channel)} <span class="muted">${esc(when(r.at))}</span></div>
        <div class="m">${esc(r.text)}</div>
      </div></div>`).join('') || '<div class="empty">Сообщений человека в наших каналах не записано</div>'}`;
  } catch (e) {
    box.innerHTML = '<div class="empty">Не удалось загрузить активность: ' + esc(e.message) + '</div>';
  }
}
$('#btnAuditLoad').addEventListener('click', loadAudit);
$('#auditUser').addEventListener('change', loadAudit);

async function loadGiveaway() {
  const box = $('#gaStatus');
  if (!box) return;
  try {
    const d = await api('/api/giveaway');
    const a = d.active;
    box.textContent = a
      ? `Активен: «${esc(a.prize)}» · участников: ${Object.keys(a.entries || {}).length} · до ${new Date(a.endsAt).toLocaleTimeString('ru-RU')}`
      : 'Активного розыгрыша нет';
    const rows = Array.isArray(d.history) ? d.history : [];
    $('#gaHistory').innerHTML = rows.slice().reverse().slice(0, 10).map(r =>
      `<div class="card adm-row"><div class="info">
        <div class="t">${esc(r.prize)} <span class="muted">${esc(new Date(r.at).toLocaleString('ru-RU'))}</span></div>
        <div class="m">участников: ${esc(r.entries)} · победитель: ${r.winner ? '@' + esc(r.winner) : 'не был выбран'}</div>
      </div></div>`).join('') || '<div class="empty">Розыгрышей пока не было</div>';
  } catch (e) { box.textContent = 'Не удалось загрузить'; }
}
$('#btnGaStart').addEventListener('click', e => withButton(e.currentTarget, async () => {
  await api('/api/giveaway/start', { method: 'POST', body: JSON.stringify({
    prize: $('#gaPrize').value, durationSec: Number($('#gaDuration').value) || 120
  }) });
  toast('Розыгрыш запущен');
  loadGiveaway();
}));
$('#btnGaStop').addEventListener('click', e => withButton(e.currentTarget, async () => {
  const r = await api('/api/giveaway/stop', { method: 'POST', body: '{}' });
  toast(r.winner ? `Победитель: @${r.winner}` : 'Розыгрыш завершён');
  loadGiveaway();
}));

async function loadAdmin() {
  loadAdminPending();
  loadBotStatus();
  loadUptime();
  loadAdminChatChannels();
  loadGiveaway();
  loadBlocklist();
  loadChatWatch();
  loadEconomy();
  try {
    const d = await api('/api/admin/overview');
    const users = Array.isArray(d.users) ? d.users : [];
    fillAuditUsers(users);
    const obsTag = u => u.obsOnline
      ? '<span class="tag playing">Плеер в эфире</span>'
      : u.obsRecent ? '<span class="tag pending">Плеер был недавно</span>' : '<span class="tag">Плеер не подключён</span>';
    const channels = users.filter(u => u.accountType === 'streamer' || u.playerKeySet || u.obsOnline || u.obsRecent || u.queueTotal > 0);
    $('#adminObsList').innerHTML = channels.map(u => {
      const seen = u.obsLastSeenMs === null || u.obsLastSeenMs === undefined
        ? '' : `<span>был ${esc(Math.round(u.obsLastSeenMs / 1000))} с назад</span>`;
      const now = u.obsNow ? `<span>играет: ${esc(u.obsNow)}</span>` : '';
      const url = u.playerUrl ? location.origin + u.playerUrl : '';
      return `<div class="card adm-row">
        <div class="info">
          <div class="t">${esc(u.username)} ${obsTag(u)}</div>
          <div class="m"><span>очередь ${esc(num(u.queueActive))}/${esc(num(u.queueTotal))}</span>${seen}${now}</div>
        </div>
        <div class="acts">${url ? `<button class="sm" data-copy-player="${esc(url)}">Ссылка</button>` : ''}</div>
      </div>`;
    }).join('') || '<div class="empty">Каналов с плеером нет</div>';
    // «Каналы»: статистика заказов зрителей по каждому каналу.
    const statChannels = users
      .filter(u => u.accountType === 'streamer' || u.queueTotal > 0)
      .sort((a, b) => (b.queueTotal || 0) - (a.queueTotal || 0));
    $('#adminChannelsList').innerHTML = statChannels.map(u => {
      const total = num(u.queueTotal), done = num(u.queueDone), viewers = num(u.orderViewers);
      return `<div class="card adm-row">
        <div class="info">
          <div class="t">@${esc(u.username)} ${obsTag(u)}</div>
          <div class="m"><span>заказов всего: ${esc(total)}</span><span>сыграно: ${esc(done)}</span><span>зрителей заказывали: ${esc(viewers)}</span></div>
        </div>
      </div>`;
    }).join('') || '<div class="empty">Каналов пока нет</div>';
    const obsHint = $('#adminObsHint');
    if (obsHint) {
      const bad = d.badKeyAt ? Date.now() - Number(d.badKeyAt) : null;
      obsHint.hidden = false;
      obsHint.textContent = bad !== null && bad < 30 * 60e3
        ? `OBS приходил с чужим/старым ключом ${Math.max(1, Math.round(bad / 60000))} мин назад — в источнике старая ссылка. Скопируй «Ссылка» и вставь в OBS: она вечная, при ротации ключа не сломается.`
        : 'Кнопка «Ссылка» даёт вечную ссылку плеера: вставь один раз в OBS, при ротации ключа она не сломается.';
    }
    $('#adminUsers').innerHTML = users.map(u => `<div class="card adm-row">
      <div class="info">
        <div class="t">${esc(u.username)} ${u.banned ? '<span class="tag pending">бан</span>' : ''} ${u.role === 'owner' ? '<span class="tag">owner</span>' : ''} ${obsTag(u)}</div>
        <div class="m"><span>монет ${esc(num(u.balance))}</span><span>очередь: ${esc(num(u.queueActive))}/${esc(num(u.queueTotal))}</span><span>${esc(u.provider)}</span></div>
      </div>
      <div class="acts">
        <button class="sm" data-adm="ban" data-user="${esc(u.username)}" data-val="${u.banned ? 0 : 1}">${u.banned ? 'Разбанить' : 'Бан'}</button>
      </div>
    </div>`).join('') || '<div class="empty">Пользователей нет</div>';
  } catch (e) { $('#adminUsers').innerHTML = '<div class="msg err">' + esc(e.message) + '</div>'; }
}
$('#adminObsList').addEventListener('click', async e => {
  const b = e.target.closest('[data-copy-player]');
  if (!b || !b.dataset.copyPlayer) return;
  try { await navigator.clipboard.writeText(b.dataset.copyPlayer); toast('Вечная ссылка скопирована'); }
  catch { prompt('Скопируй ссылку для OBS:', b.dataset.copyPlayer); }
});
$('#adminUsers').addEventListener('click', async e => {
  const b = e.target.closest('[data-adm]');
  if (!b || actionBusy) return;
  actionBusy = true;
  b.disabled = true;
  try {
    await api('/api/admin/user', { method: 'POST', body: JSON.stringify({ username: b.dataset.user, banned: b.dataset.val === '1' }) });
    toast('Готово');
    loadAdmin();
  } catch (err) { toast(err.message, true); }
  finally {
    actionBusy = false;
    if (b.isConnected) b.disabled = false;
  }
});
$('#btnObsOverviewRefresh').addEventListener('click', () => loadAdmin());
$('#adminCoinsForm').addEventListener('submit', e => {
  e.preventDefault();
  withButton(submitButton(e), async () => {
    const d = await api('/api/admin/coins', { method: 'POST', body: JSON.stringify({
      username: $('#admUser').value.trim(), amount: Number($('#admAmount').value)
    }) });
    toast(`${d.username}: ${d.before} → ${d.after} монет`);
    $('#admAmount').value = '';
    loadAdmin();
  });
});

/* Кабинет авторизуется cookie-сессией: ключ в hello не передаётся. */
// На бесплатном Render WebSocket то не поднимается, то рвётся; браузер при
// этом пишет красную ошибку в консоль, хотя панель продолжает работать через
// опрос. Не открываем сокет вообще — опрос раз в 5 с даёт те же данные без
// ошибок. Турнир realtime можно включить вручную добавив ?ws=1 к /app.
const WS_ON_RENDER = new URLSearchParams(location.search).has('ws');
const SKIP_WS = location.hostname.endsWith('.onrender.com') && !WS_ON_RENDER;
function connectApp() {
  if (wsStopped || SKIP_WS) return;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.onopen = () => {
    wsRetries = 0;
    // Сокет жив — события приходят сами, редкий опрос остаётся страховкой.
    setPoll(20000);
    try { ws.send(JSON.stringify({ type: 'hello', role: 'app' })); }
    catch { /* соединение могло закрыться между onopen и send */ }
  };
  ws.onmessage = () => scheduleLoad();
  ws.onerror = () => { try { ws.close(); } catch {} };
  ws.onclose = () => {
    if (wsStopped) return;
    // Без сокета опрос снова частый, чтобы панель не замирала.
    setPoll(5000);
    const delay = Math.min(1000 * 2 ** wsRetries++, 30000);
    setTimeout(connectApp, delay);
  };
}
window.addEventListener('beforeunload', () => { wsStopped = true; });

// Аватар пользователя от Twitch; без него — прежняя буква в кружке.
function paintUserAvatar(el, user) {
  if (!el) return;
  const url = String((user && user.avatar) || '');
  if (/^https:\/\/static-cdn\.jtvnw\.net\//.test(url)) {
    el.innerHTML = `<img src="${esc(url)}" alt="" referrerpolicy="no-referrer">`;
    el.classList.add('has-img');
  } else {
    el.textContent = String((user && user.username) || '?').slice(0, 1).toUpperCase() || '?';
    el.classList.remove('has-img');
  }
}

async function init() {
  // Текст чекбоксов заворачиваем в span — иначе flex не даёт ему перенестись и буквы вылезают
  document.querySelectorAll('label.check').forEach(l => {
    if (l.querySelector('.check-txt')) return;
    const s = document.createElement('span');
    s.className = 'check-txt';
    [...l.childNodes].filter(n => n.nodeType !== 1 || !n.matches('input')).forEach(n => s.appendChild(n));
    l.appendChild(s);
  });
  let d;
  try { d = await api('/api/auth/me'); } catch { return redirectToLogin(); }
  if (!d.user) return redirectToLogin();
  me = d.user;
  const isAdmin = me.role === 'owner';
  paintAdminPending();
  // Режим выбирается в кабинете: владелец может стать зрителем для примерки,
  // при этом роль owner и админка остаются.
  const streamer = me.accountType === 'streamer';
  const who = isAdmin ? (streamer ? 'админ · стример' : 'админ · зритель') : streamer ? 'стример' : 'зритель';
  $('#meName').textContent = me.username;
  $('#meRole').textContent = who;
  paintUserAvatar($('#ava'), me);
  $('#meName2').textContent = me.username;
  $('#meRole2').textContent = who;
  paintUserAvatar($('#avaBig'), me);
  paintTheme();
  loadMyOrders();
  loadDaily();
  loadCoins(true);
  // Инструменты канала — только стримерам. Зритель видит кабинет, поиск,
  // заказ музыки, ежедневный бонус и админку (если он владелец).
  // Магазин зрителям пока не нужен: он вернётся при переключении на стримера.
  for (const id of ['navQueue', 'navSettings', 'navObs', 'navShop']) {
    const el = document.getElementById(id);
    if (el) el.hidden = !streamer;
  }
  const navOrder = document.getElementById('navOrder');
  if (navOrder) navOrder.hidden = streamer;
  for (const id of ['allSettings', 'sec-obs', 'sec-shop']) {
    const el = document.getElementById(id);
    if (el) el.hidden = !streamer;
  }
  const viewerNote = document.getElementById('viewerNote');
  if (viewerNote) viewerNote.hidden = streamer;
  const subBtn = document.getElementById('btnSub');
  if (subBtn) subBtn.hidden = !streamer;
  // Карточку «Быстрый заказ» показываем всем: стример так видит, что его
  // канал реально есть в списке у зрителей (свой канал в выборе не показываем).
  const viewerOrderCard = document.getElementById('viewerOrderCard');
  if (viewerOrderCard) viewerOrderCard.hidden = false;
  setCabTab('cab-overview');
  loadViewerOrder();
  if (streamer) loadLibrary();
  const roleModeWrap = document.getElementById('roleModeWrap');
  if (roleModeWrap && isAdmin) {
    roleModeWrap.hidden = false;
    roleModeWrap.querySelectorAll('[data-mode]').forEach(b =>
      b.classList.toggle('on', b.dataset.mode === (streamer ? 'streamer' : 'viewer')));
  }
  // Глобальный выключатель бота admin-only; обычный зритель его не трогает.
  if (isAdmin) {
    $('#navOwner').hidden = false;
    $('#sec-owner').hidden = false;
    const mfaCard = document.getElementById('mfaCard');
    if (mfaCard) mfaCard.hidden = false;
    loadAdmin();
    loadMfaStatus();
  }
  // В настройках при входе открыта только «Модерация», а не все блоки подряд.
  const firstSetTab = document.querySelector('#setTabs button.on') || document.querySelector('#setTabs button[data-set]');
  if (firstSetTab) setSettingsTab(firstSetTab.dataset.set);
  showTab(streamer ? 'sec-queue' : 'sec-cabinet');
  // Статус нужен всем: у обычного стримера — свой переключатель канала,
  // у владельца дополнительно глобальный.
  loadBotStatus();

  try {
    const p = localStorage.getItem('obs_port');
    if (p) $('#obsPort').value = p;
    const ou = localStorage.getItem('obs_url');
    if (ou) $('#obsUrl').value = ou;
    // Пароль OBS намеренно не восстанавливается: только память страницы.
  } catch {}
  // Адрес сетевого туннеля к OBS обновляет tools/obs-tunnel.cjs.
  // Маршрут админский — обычному зрителю он не нужен.
  if (me.role === 'owner') {
    api('/api/obs/tunnel').then(r => {
      if (r && r.url && !$('#obsUrl').value) $('#obsUrl').value = r.url;
    }).catch(() => {});
  }

  load();

  if (new URLSearchParams(location.search).get('twitch') === 'linked') {
    toast('Twitch-канал подключён — настрой награду ниже');
    history.replaceState(null, '', '/app');
  }

  // Пока WebSocket жив, опрос редкий (20 с); без него — 5 с.
  setPoll(5000);
  connectApp();
  // Монитор зрителей обновляем только когда открыт раздел «Админ».
  // Карточки перерисовываем раз в секунду (данные берутся из памяти сервера),
  // а сам Twitch опрашивается реже и по кнопке «Обновить».
  setInterval(() => {
    if (document.hidden) return;
    if (me && me.role === 'owner' && $('#sec-owner').classList.contains('on')) loadChatWatch();
  }, 1000);
}
// 2FA владельца: настройка TOTP и резервные ключи показываются один раз.
async function loadMfaStatus() {
  try {
    const s = await api('/api/mfa/status');
    $('#mfaStatus').textContent = s.enabled
      ? `Включена. Резервных ключей осталось: ${s.recoveryLeft}`
      : 'Выключена. Владелец может включить код из приложения аутентификации.';
    $('#btnMfaSetup').textContent = s.enabled ? 'Сменить секрет' : 'Настроить';
    $('#btnMfaDisable').hidden = !s.enabled;
  } catch (e) { $('#mfaStatus').textContent = e.message; }
}

$('#btnMfaSetup').addEventListener('click', async () => {
  try {
    const s = await api('/api/mfa/setup', { method: 'POST' });
    $('#mfaSetupWrap').hidden = false;
    $('#mfaUrl').textContent = s.url;
    $('#mfaSecret').textContent = 'Секрет: ' + s.secret;
    $('#mfaRecovery').textContent = '';
    $('#mfaSetupCode').focus();
  } catch (e) { toast(e.message); }
});

$('#btnMfaEnable').addEventListener('click', async () => {
  try {
    const s = await api('/api/mfa/enable', {
      method: 'POST', body: JSON.stringify({ code: $('#mfaSetupCode').value.trim() })
    });
    $('#mfaRecovery').textContent = 'Сохрани резервные ключи (показ один раз): ' + s.recovery.join(' ');
    $('#mfaSetupCode').value = '';
    loadMfaStatus();
    toast('2FA включена');
  } catch (e) { toast(e.message); }
});

$('#btnMfaDisable').addEventListener('click', async () => {
  const code = prompt('Введи код из приложения аутентификации или резервный ключ:');
  if (!code) return;
  try {
    await api('/api/mfa/disable', {
      method: 'POST', body: JSON.stringify({ code: code.trim() })
    });
    $('#mfaSetupWrap').hidden = true;
    loadMfaStatus();
    toast('2FA выключена');
  } catch (e) { toast(e.message); }
});

init();

// Прямая ссылка из витрины /shop? -> /app?open=packs открывает нужный
// раздел магазина сразу, а не оставляет стримера искать плитку.
if (new URLSearchParams(location.search).get('open') === 'packs') {
  showTab('sec-shop');
  setTimeout(() => openShopDetail('packs'), 0);
}
