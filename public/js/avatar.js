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
  // Аниме-тембр: высокий pitch и чуть быстрее обычной речи. Можно выключить
  // параметром ?voice=0 и подменить голос в Warudo через событие avatar-command.
  const params = new URLSearchParams(location.search);
  const voiceOn = params.get('voice') !== '0';
  const pitch = Number(params.get('pitch') || 1.45);
  const rate = Number(params.get('rate') || 1.12);

  function speak(text) {
    if (!voiceOn || !('speechSynthesis' in window) || !text) return;
    try {
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'ru-RU';
      u.pitch = Math.max(0.5, Math.min(2, pitch));
      u.rate = Math.max(0.5, Math.min(2, rate));
      const voices = speechSynthesis.getVoices();
      const female = voices.find(v => /ru/i.test(v.lang) && /female|милана|алина|irina|milena/i.test(v.name));
      if (female) u.voice = female;
      speechSynthesis.speak(u);
    } catch {}
  }

  function show(cmd) {
    if (!cmd) return;
    face.dataset.emotion = cmd.emotion || 'neutral';
    if (cmd.type === 'say' && cmd.text) {
      bubble.textContent = cmd.text;
      bubble.hidden = false;
      meta.textContent = 'реплика · ' + (cmd.emotion || 'neutral');
      clearTimeout(timer);
      timer = setTimeout(() => { bubble.hidden = true; }, 9000);
      speak(cmd.text);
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
