/* 4555 news — кнопка «Новости» (на главной и в панели) с лентой новостей
   и графиком обновлений. Список лежит в /news.json, прочитанное запоминается
   в localStorage, поэтому значок загорается только когда появилась новость. */
'use strict';
(() => {
  const K_SEEN = 'news_seen';
  const store = {
    get(k, d = '') { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, String(v)); } catch {} }
  };
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const day = at => {
    const d = new Date(at);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
  };

  const host = document.createElement('div');
  host.className = 'news-host';
  host.innerHTML = `
    <button class="news-fab" id="newsFab" type="button" aria-label="Новости сайта">
      <span class="news-bell" aria-hidden="true"><img src="/news-bell.svg" alt=""></span><i id="newsDot" data-news-dot hidden></i>
    </button>
    <section class="news-panel" id="newsPanel" hidden aria-label="Новости сайта">
      <header class="sup-head">
        <div><div class="sup-title">Новости сайта</div><div class="sup-sub">Что нового и что это меняет для тебя</div></div>
        <button class="sup-x" id="newsClose" type="button" aria-label="Закрыть">×</button>
      </header>
      <div class="news-timeline" id="newsTimeline"></div>
      <div class="news-list" id="newsList"><div class="empty">Загрузка…</div></div>
    </section>`;
  // В кабинете колокольчик живёт в верхней шапке, а не плавает над текстом.
  const slot = document.getElementById('newsHeaderSlot');
  (slot || document.body).appendChild(host);

  const fab = document.getElementById('newsFab');
  const panel = document.getElementById('newsPanel');
  const list = document.getElementById('newsList');
  const timeline = document.getElementById('newsTimeline');
  let items = [];
  let versionText = '';
  let seen = Number(store.get(K_SEEN, '0')) || 0;

  function unread() {
    return items.filter(i => Number(i.id) > seen).length;
  }
  const triggers = [...document.querySelectorAll('[data-news-open]')];
  const dots = [...document.querySelectorAll('[data-news-dot]')];
  function drawBadge() {
    const n = unread();
    const label = n > 9 ? '9+' : String(n);
    for (const d of dots) { d.textContent = label; d.hidden = n === 0; }
    fab.classList.toggle('has-new', n > 0);
    for (const t of triggers) t.classList.toggle('has-new', n > 0);
  }
  if (triggers.length) {
    // Есть отдельная кнопка «Новости» — плавающий колокольчик не дублируем.
    fab.hidden = true;
    for (const t of triggers) t.addEventListener('click', e => {
      e.stopPropagation();
      setOpen(panel.hidden);
    });
  }
  function render() {
    if (!items.length) {
      list.innerHTML = '<div class="empty">Пока нет новостей.</div>';
      return;
    }
    // График обновлений: группы по дням, каждая точка — релиз.
    const byDay = new Map();
    for (const i of items) {
      const d = day(i.at) || 'без даты';
      if (!byDay.has(d)) byDay.set(d, []);
      byDay.get(d).push(i);
    }
    if (timeline) {
      timeline.innerHTML = '<div class="tl-head"><b>График обновлений</b>' +
        '<a href="/updates">Вся история ↗</a></div>' +
        '<div class="tl-ver" id="newsVersion">версия…</div>' +
        [...byDay.entries()].map(([d, arr]) => `
          <div class="tl-day"><span class="tl-date">${esc(d)}</span><span class="tl-dots">${
            arr.map(i => `<span class="tl-dot" title="${esc(i.title)}"></span>`).join('')
          }</span><span class="tl-count">${arr.length} обн.</span></div>`).join('');
      drawVersion();
    }
    list.innerHTML = items.map(i => `
      <article class="news-item ${Number(i.id) > seen ? 'is-new' : ''}">
        <div class="news-meta"><span class="news-tag">${esc(i.tag || 'Новость')}</span><time>${esc(day(i.at))}</time></div>
        <div class="news-title">${esc(i.title)}</div>
        <div class="news-text">${esc(i.text)}</div>
      </article>`).join('');
  }
  // Текущая версия живого сервера — чтобы «отвалилось» можно было проверить за секунду.
  function drawVersion() {
    const el = document.getElementById('newsVersion');
    if (el && versionText) el.textContent = versionText;
  }
  fetch('/api/health', { cache: 'no-store' })
    .then(r => r.ok ? r.json() : null)
    .then(h => {
      if (h && h.v) { versionText = 'сейчас на сайте: v ' + h.v + ' · всё работает'; drawVersion(); }
    })
    .catch(() => {});
  function setOpen(open) {
    panel.hidden = !open;
    fab.setAttribute('aria-expanded', open ? 'true' : 'false');
    for (const t of triggers) t.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open && items.length) {
      // Открыл панель — считаем всё прочитанным.
      seen = Math.max(...items.map(i => Number(i.id) || 0));
      store.set(K_SEEN, seen);
      render();
      drawBadge();
    }
  }
  // Один раз при первом заходе: не пугаем значком со старыми новостями —
  // показываем его только для новостей, появившихся после первого визита.
  function firstVisit() {
    try { return localStorage.getItem(K_SEEN) === null; } catch { return false; }
  }

  fab.addEventListener('click', () => setOpen(panel.hidden));
  document.getElementById('newsClose').addEventListener('click', () => setOpen(false));
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !panel.hidden) setOpen(false); });
  document.addEventListener('click', e => {
    if (panel.hidden || host.contains(e.target) || triggers.some(t => t.contains(e.target))) return;
    setOpen(false);
  });

  fetch('/news.json', { cache: 'no-store' })
    .then(r => r.ok ? r.json() : null)
    .then(d => {
      const fresh = Array.isArray(d && d.items) ? d.items : [];
      fresh.sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));
      // Админ-заметки видны только владельцу: гости и стримеры их не получают.
      return fetch('/api/me/role', { cache: 'no-store' })
        .then(r => r.ok ? r.json() : { role: '' })
        .catch(() => ({ role: '' }))
        .then(me => {
          items = me.role === 'owner' ? fresh : fresh.filter(i => i.audience !== 'owner');
          if (firstVisit() && items.length) {
            seen = Math.max(...items.map(i => Number(i.id) || 0));
            store.set(K_SEEN, seen);
          }
          render();
          drawBadge();
        });
    })
    .catch(() => { list.innerHTML = '<div class="empty">Не удалось загрузить новости. Попробуй позже.</div>'; });
})();
