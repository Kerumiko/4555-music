/* Настройка расширения 4555: отдельный файл без inline-кода (CSP Twitch). */
(function () {
  'use strict';
  var foot = document.getElementById('foot');
  if (!foot) return;
  if (window.Twitch && window.Twitch.ext && typeof window.Twitch.ext.onAuthorized === 'function') {
    window.Twitch.ext.onAuthorized(function (auth) {
      if (auth && auth.channelId) foot.textContent = 'Канал подключён. Настройки — на сайте 4555.';
    });
  }
})();
