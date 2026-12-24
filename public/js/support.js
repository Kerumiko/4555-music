/* 4555 support — плавающий чат для зрителей и ящик техподдержки для владельца.
   Диалог привязан к секретному токену в localStorage; админ видит все обращения. */
'use strict';
(() => {
  const K_THREAD = 'support_thread';
  const K_TOKEN = 'support_token';
  const K_NAME = 'support_name';
  const K_SEEN = 'support_seen';
  const store = {
    get(k, d = '') { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, String(v)); } catch {} },
    del(k) { try { localStorage.removeItem(k); } catch {} }
  };

  let threadId = store.get(K_THREAD);
  let token = store.get(K_TOKEN);
  let name = store.get(K_NAME);
  let seen = Number(store.get(K_SEEN, '0')) || 0;
  let messages = [];
  let adminMode = false;
  let inbox = [];
  let activeId = '';
  let sending = false;

  const q = s => document.querySelector(s);
  const time = at => {
    const d = new Date(Number(at) || 0);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  };
  const headers = () => ({
    'Content-Type': 'application/json',
    'x-support-token': token
  });

  const host = document.createElement('div');
  host.className = 'sup-host';
  host.innerHTML = `
    <button class="sup-fab" id="supFab" type="button" aria-label="Техподдержка">
      <span>?</span><i id="supDot" hidden></i>
    </button>
    <section class="sup-panel" id="supPanel" hidden aria-label="Техподдержка 4555">
      <header class="sup-head">
        <div><div class="sup-title">Техподдержка 4555</div><div class="sup-sub" id="supSub">Ответим здесь же</div></div>
        <button class="sup-x" id="supClose" type="button" aria-label="Закрыть">×</button>
      </header>
      <label class="sup-name">Твоё имя<input id="supName" maxlength="40" placeholder="как к тебе обращаться" autocomplete="nickname"></label>
      <div class="sup-messages" id="supMessages"><div class="empty">Напиши первое сообщение — мы ответим здесь.</div></div>
      <form class="sup-form" id="supForm">
        <textarea id="supText" maxlength="2000" rows="3" placeholder="Опиши проблему или вопрос"></textarea>
        <button class="primary" id="supSend" type="submit">Отправить</button>
      </form>
    </section>`;
  // В панели знак вопроса живёт в верхней шапке рядом с темой и обновлением;
  // на публичных страницах без слота остаётся плавающей кнопкой.
  (document.getElementById('supportHeaderSlot') || document.body).appendChild(host);

  function renderMessages() {
    const box = q('#supMessages');
    if (!box) return;
    box.innerHTML = messages.length ? messages.map(m => `
      <div class="sup-msg ${m.from === 'admin' ? 'from-admin' : 'from-user'}">
        <div class="sup-meta">${esc(m.name || (m.from === 'admin' ? 'Поддержка' : 'Вы'))} · ${esc(time(m.at))}</div>
        <div class="sup-text">${esc(m.text)}</div>
      </div>`).join('') : '<div class="empty">Напиши первое сообщение — мы ответим здесь.</div>';
    box.scrollTop = box.scrollHeight;
  }
  function lastAt() {
    const last = messages[messages.length - 1];
    return Number(last && last.at) || 0;
  }
  function updateDot() {
    const dot = q('#supDot');
    if (!dot) return;
    const unread = lastAt() > seen;
    dot.hidden = !unread;
    dot.textContent = unread ? '1' : '';
    host.classList.toggle('has-unread', unread);
  }
  function markSeen() {
    seen = Date.now();
    store.set(K_SEEN, seen);
    updateDot();
  }
  async function loadThread(mark = false) {
    if (!threadId || !token) return;
    try {
      const d = await api('/api/support/thread?thread=' + encodeURIComponent(threadId), {
        headers: headers(), noRedirect: true
      });
      messages = Array.isArray(d.messages) ? d.messages : [];
      renderMessages();
      if (mark || !q('#supPanel').hidden) markSeen(); else updateDot();
    } catch (e) {
      if (e.status === 403 || e.status === 404) {
        threadId = ''; token = ''; messages = [];
        store.del(K_THREAD); store.del(K_TOKEN);
        renderMessages(); updateDot();
      }
    }
  }
  function setOpen(on) {
    q('#supPanel').hidden = !on;
    host.classList.toggle('is-open', on);
    if (on) {
      if (q('#supName') && name) q('#supName').value = name;
      loadThread(true);
    }
  }

  q('#supFab').addEventListener('click', () => setOpen(q('#supPanel').hidden));
  q('#supClose').addEventListener('click', () => setOpen(false));
  q('#supForm').addEventListener('submit', async e => {
    e.preventDefault();
    if (sending) return;
    const text = q('#supText').value.trim();
    if (!text) return;
    sending = true;
    q('#supSend').disabled = true;
    try {
      name = q('#supName').value.trim();
      if (name) store.set(K_NAME, name);
      const d = await api('/api/support/thread', {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ text, name }),
        noRedirect: true
      });
      threadId = d.threadId;
      token = d.token;
      messages = Array.isArray(d.messages) ? d.messages : [];
      store.set(K_THREAD, threadId);
      store.set(K_TOKEN, token);
      q('#supText').value = '';
      renderMessages();
      markSeen();
    } catch (err) {
      toast(err.message, true);
    } finally {
      sending = false;
      q('#supSend').disabled = false;
    }
  });

  // --- админский ящик ---
  function renderInbox() {
    const box = q('#supportInbox');
    if (!box) return;
    const open = inbox.filter(t => t.status !== 'closed');
    // Нет открытых обращений — показываем один компактный блок вместо двух пустых полей.
    const emptyBox = q('#supAdminEmpty');
    const wrapBox = q('#supAdminWrap');
    if (emptyBox && wrapBox) {
      emptyBox.hidden = open.length > 0;
      wrapBox.hidden = open.length === 0;
    }
    box.innerHTML = open.length ? open.map(t => `
      <button class="sup-thread ${t.id === activeId ? 'active' : ''}" type="button" data-id="${esc(t.id)}">
        <span class="sup-t-name">${esc(t.name)}</span>
        <span class="sup-t-last">${esc(t.lastText || 'Нет сообщений')}</span>
        <span class="sup-t-foot">${esc(time(t.updatedAt))}${t.unread ? `<b>${t.unread}</b>` : ''}</span>
      </button>`).join('') : '<div class="empty">Открытых обращений нет</div>';
  }
  async function loadInbox() {
    if (!adminMode || !q('#supportInbox')) return;
    try {
      const d = await api('/api/admin/support', { noRedirect: true });
      inbox = Array.isArray(d.threads) ? d.threads : [];
      renderInbox();
      const badge = q('#supportBadge');
      if (badge) { badge.textContent = String(d.unread || 0); badge.hidden = !d.unread; }
      if (activeId && inbox.some(t => t.id === activeId)) await openThread(activeId, false);
    } catch { /* сеть вернётся на следующем опросе */ }
  }
  async function openThread(id, mark = true) {
    activeId = id;
    renderInbox();
    const box = q('#supportThread');
    if (!box) return;
    try {
      const t = await api('/api/admin/support/' + encodeURIComponent(id), { noRedirect: true });
      box.innerHTML = `
        <div class="sup-detail-head">
          <div><b>${esc(t.name)}</b><span class="muted"> · ${esc(time(t.updatedAt))}</span></div>
          <button class="sm" type="button" id="supToggleStatus">${t.status === 'closed' ? 'Открыть' : 'Закрыть'}</button>
        </div>
        <div class="sup-messages">${(t.messages || []).map(m => `
          <div class="sup-msg ${m.from === 'admin' ? 'from-admin' : 'from-user'}">
            <div class="sup-meta">${esc(m.name || 'Вы')} · ${esc(time(m.at))}</div>
            <div class="sup-text">${esc(m.text)}</div>
          </div>`).join('')}</div>
        <form class="sup-form" id="supReplyForm">
          <textarea id="supReplyText" maxlength="2000" rows="3" placeholder="Ответить зрителю"></textarea>
          <button class="primary" type="submit">Ответить</button>
        </form>`;
      q('#supToggleStatus').addEventListener('click', async () => {
        await api('/api/admin/support/' + encodeURIComponent(id) + '/status', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: t.status === 'closed' ? 'open' : 'closed' })
        });
        loadInbox();
      });
      q('#supReplyForm').addEventListener('submit', async ev => {
        ev.preventDefault();
        const text = q('#supReplyText').value.trim();
        if (!text) return;
        try {
          await api('/api/admin/support/' + encodeURIComponent(id) + '/reply', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text })
          });
          q('#supReplyText').value = '';
          openThread(id, false);
          loadInbox();
        } catch (err) { toast(err.message, true); }
      });
      if (mark) loadInbox();
    } catch (err) {
      box.innerHTML = '<div class="msg err">' + esc(err.message) + '</div>';
    }
  }

  async function initAdmin() {
    if (!q('#supportPanelAdmin')) return;
    try {
      const me = await api('/api/auth/me', { noRedirect: true });
      if (!me.user || me.user.role !== 'owner') return;
      adminMode = true;
      q('#supportPanelAdmin').hidden = false;
      q('#supportInbox').addEventListener('click', e => {
        const b = e.target.closest('[data-id]');
        if (b) openThread(b.dataset.id);
      });
      loadInbox();
    } catch { /* не владелец — панель остаётся скрытой */ }
  }

  if (threadId && token) loadThread(false);
  updateDot();
  initAdmin();
  setInterval(async () => {
    if (document.hidden) return;
    if (threadId && token) await loadThread(false);
    if (adminMode) await loadInbox();
  }, 6000);
})();
