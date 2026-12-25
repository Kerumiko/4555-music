// Тестовый оверлей ИИ-аватара: слушает команды say/emotion по /ws
// и отдаёт их наружу через window.postMessage и CustomEvent для Warudo/OBS.
'use strict';
(() => {
  const stage = document.getElementById('avStage');
  const face = document.getElementById('avFace');
  const bubble = document.getElementById('avBubble');
  const meta = document.getElementById('avMeta');
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  let ws;
  let timer;

  function show(cmd) {
    if (!cmd) return;
    face.dataset.emotion = cmd.emotion || 'neutral';
    if (cmd.type === 'say' && cmd.text) {
      bubble.textContent = cmd.text;
      bubble.hidden = false;
      meta.textContent = 'реплика · ' + (cmd.emotion || 'neutral');
      clearTimeout(timer);
      timer = setTimeout(() => { bubble.hidden = true; }, 9000);
    }
    window.dispatchEvent(new CustomEvent('avatar-command', { detail: cmd }));
    try { window.parent.postMessage({ type: 'avatar-command', cmd }, '*'); } catch {}
  }

  function connect() {
    try { ws = new WebSocket(proto + '//' + location.host + '/ws'); } catch { return; }
    ws.addEventListener('open', () => {
      meta.textContent = 'Ждём реплик…';
      ws.send(JSON.stringify({ type: 'hello', role: 'app' }));
    });
    ws.addEventListener('message', ev => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === 'avatar' && m.cmd) show(m.cmd);
    });
    ws.addEventListener('close', () => {
      meta.textContent = 'Переподключение…';
      setTimeout(connect, 2000);
    });
  }
  connect();
})();
