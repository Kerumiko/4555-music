/* График обновлений сайта: день → карточки релизов, статус живого сервера. */
'use strict';
(() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const dayFull = at => {
    const d = new Date(at);
    if (Number.isNaN(d.getTime())) return 'Без даты';
    return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
  };
  const status = document.getElementById('updStatus');
  const box = document.getElementById('updTimeline');
  const filters = document.getElementById('updFilters');
  let items = [], filter = 'all';

  function kindOf(i) {
    const t = String(i.tag || '').toLowerCase();
    if (/сайт|модерац|bots?|бот/.test(t)) return 'site';
    return 'feature';
  }
  function render() {
    const list = items.filter(i => filter === 'all' || kindOf(i) === filter);
    if (!list.length) { box.innerHTML = '<div class="empty">По этому фильтру обновлений нет.</div>'; return; }
    const days = new Map();
    for (const i of list) {
      const d = dayFull(i.at);
      if (!days.has(d)) days.set(d, []);
      days.get(d).push(i);
    }
    box.innerHTML = [...days.entries()].map(([d, arr]) => `
      <section class="upd-day">
        <div class="upd-day-h"><span class="upd-date">${esc(d)}</span><span class="muted">${arr.length} ${arr.length === 1 ? 'обновление' : 'обновления'}</span></div>
        <div class="upd-cards">
          ${arr.map(i => `
            <article class="panel upd-card">
              <div class="upd-meta"><span class="news-tag">${esc(i.tag || 'Новость')}</span><span class="muted">#${esc(i.id)}</span></div>
              <div class="upd-title">${esc(i.title)}</div>
              <p class="upd-text">${esc(i.text)}</p>
            </article>`).join('')}
        </div>
      </section>`).join('');
  }
  filters.addEventListener('click', e => {
    const b = e.target.closest('button[data-upd-filter]');
    if (!b) return;
    filter = b.dataset.updFilter;
    filters.querySelectorAll('button').forEach(x => x.classList.toggle('primary', x === b));
    render();
  });
  fetch('/api/health', { cache: 'no-store' })
    .then(r => r.ok ? r.json() : null)
    .then(h => {
      if (status && h && h.ok) status.innerHTML = `<b class="upd-ok">● Сайт работает</b><span>v ${esc(h.v)}</span>`;
      else if (status) status.innerHTML = '<b class="upd-bad">● Проверка недоступна</b>';
    })
    .catch(() => { if (status) status.innerHTML = '<b class="upd-bad">● Проверка недоступна</b>'; });
  Promise.all([
    fetch('/news.json', { cache: 'no-store' }).then(r => r.ok ? r.json() : null),
    fetch('/api/me/role', { cache: 'no-store' }).then(r => r.ok ? r.json() : { role: '' }).catch(() => ({ role: '' }))
  ]).then(([d, me]) => {
    const all = Array.isArray(d && d.items) ? d.items : [];
    all.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')) || (Number(b.id) || 0) - (Number(a.id) || 0));
    items = me.role === 'owner' ? all : all.filter(i => i.audience !== 'owner');
    render();
  }).catch(() => { box.innerHTML = '<div class="empty">Не удалось загрузить график.</div>'; });
})();
