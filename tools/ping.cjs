// Держит бесплатный Render-инстанс в бодром состоянии: пинг каждые 4 минуты.
const URL = 'https://four555-music.onrender.com/api/player/state';
setInterval(() => {
  fetch(URL).catch(() => {});
}, 4 * 60 * 1000);
fetch(URL).catch(() => {});
