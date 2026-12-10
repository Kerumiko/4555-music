/* Панель расширения: показывает топ-5 заказов канала.
   Расширение присылает channelId (opaque), поэтому сначала авторизация
   через Twitch Helper, потом запрос на наш публичный эндпоинт. */
(function () {
  'use strict';

  var REFRESH_MS = 15000;
  var state = { channelId: '', channel: '', timer: null, busy: false };

  function apiBase() {
    // В локальном превью панель открыта с нашего же сервера — берём свой origin.
    var h = location.hostname;
    if (h === 'localhost' || h === '127.0.0.1') return location.origin;
    return 'https://four555-music.onrender.com';
  }

  function el(id) { return document.getElementById(id); }

  function text(node, value) {
    if (node) node.textContent = value;
  }

  function rowHtml(item, i) {
    var rank = document.createElement('div');
    rank.className = 'rank';
    rank.textContent = String(i + 1);

    var name = document.createElement('div');
    name.className = 'name';
    name.textContent = item.name;

    var val = document.createElement('div');
    val.className = 'val';
    val.textContent = item.orders + ' зак.';

    var row = document.createElement('div');
    row.className = 'row';
    row.appendChild(rank);
    row.appendChild(name);
    row.appendChild(val);
    return row;
  }

  function render(data) {
    var list = el('list');
    if (!list) return;
    list.textContent = '';
    var top = Array.isArray(data.top) ? data.top : [];
    if (!top.length) {
      var empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = 'заказов пока нет';
      list.appendChild(empty);
    } else {
      for (var i = 0; i < top.length; i++) list.appendChild(rowHtml(top[i], i));
    }
    text(el('sub'), '@' + (data.channel || 'канал') + ' · ' + (data.total || 0) + ' заказов · ' + (data.unique || 0) + ' зр.');
    text(el('foot'), 'обновляется каждые 15 сек');
    var live = el('live');
    if (live) live.hidden = false;
  }

  function renderError(message, hint) {
    var list = el('list');
    if (list) {
      list.textContent = '';
      var box = document.createElement('div');
      box.className = 'empty';
      box.textContent = message;
      list.appendChild(box);
    }
    text(el('sub'), hint || '');
    text(el('foot'), '');
  }

  function load() {
    if (state.busy) return;
    if (!state.channelId && !state.channel) return;
    state.busy = true;
    var q = state.channelId
      ? 'broadcaster=' + encodeURIComponent(state.channelId)
      : 'channel=' + encodeURIComponent(state.channel);
    fetch(apiBase() + '/api/ext/rating?' + q, { cache: 'no-store' })
      .then(function (r) {
        if (r.status === 404) throw new Error('not-connected');
        if (!r.ok) throw new Error('http ' + r.status);
        return r.json();
      })
      .then(render)
      .catch(function (e) {
        if (e && e.message === 'not-connected') {
          renderError('канал не подключён к 4555', 'подключи инструмент в кабинете');
        } else {
          renderError('нет связи с сервером', 'попробуем ещё раз через 15 сек');
        }
      })
      .then(function () { state.busy = false; });
  }

  function start() {
    if (state.timer) return;
    load();
    state.timer = setInterval(load, REFRESH_MS);
  }

  function initFromQuery() {
    var p = new URLSearchParams(location.search);
    state.channel = (p.get('channel') || '').trim();
    if (state.channel) start();
  }

  if (window.Twitch && window.Twitch.ext && typeof window.Twitch.ext.onAuthorized === 'function') {
    window.Twitch.ext.onAuthorized(function (auth) {
      if (!auth || !auth.channelId) return;
      state.channelId = String(auth.channelId);
      start();
    });
  }

  initFromQuery();
})();
