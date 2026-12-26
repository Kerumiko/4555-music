// Служебный приёмник команд ИИ-аватара Аи: слушает /ws (role=avatar по токену
// из /api/avatar/token) и в браузере озвучивает реплики через speechSynthesis.
// В OBS этот оверлей не используется: модель даёт Warudo (Spout), а голос —
// локальный мост tools/aya-voice.py (Piper). Никаких CSS-морд и пузырей.
'use strict';
(() => {
  const status = document.getElementById('avStatus');
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  let ws;
  let timer;
  const params = new URLSearchParams(location.search);
  const avatarToken = String(params.get('token') || '');
  const voiceOn = params.get('voice') !== '0';
  const pitch = Number(params.get('pitch') || 1.3);
  const rate = Number(params.get('rate') || 1.05);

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
    if (cmd.type === 'say' && cmd.text) {
      if (status) status.textContent = 'Ая: ' + cmd.text;
      clearTimeout(timer);
      timer = setTimeout(() => { if (status) status.textContent = 'На связи'; }, 9000);
      speak(cmd.text);
    }
    window.dispatchEvent(new CustomEvent('avatar-command', { detail: cmd }));
    try { window.parent.postMessage({ type: 'avatar-command', cmd }, '*'); } catch {}
  }

  function connect() {
    try { ws = new WebSocket(proto + '//' + location.host + '/ws'); } catch { return; }
    ws.addEventListener('open', () => {
      if (status) status.textContent = 'На связи';
      ws.send(JSON.stringify(avatarToken
        ? { type: 'hello', role: 'avatar', token: avatarToken }
        : { type: 'hello', role: 'app' }));
    });
    ws.addEventListener('message', ev => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === 'avatar' && m.cmd) show(m.cmd);
    });
    ws.addEventListener('close', () => {
      if (status) status.textContent = 'Переподключение…';
      setTimeout(connect, 2000);
    });
  }
  connect();
})();
