/* 4555 — OBS / browser player. Uses $ / esc from common.js.
   Protocol: {type:'hello', role:'player', key: KEY} where KEY comes from ?key=. */
'use strict';

const fmt = s => {
  s = Math.max(0, Math.floor(s || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const validYt = id => YT_ID.test(String(id || '')) ? String(id) : '';
const n = v => { const x = Number(v); return Number.isFinite(x) ? x : 0; };

/* Media streams are same-origin /media/...; artwork may be HTTPS only.
   Rejects plain HTTP, script/data URLs, protocol-relative and injected URLs. */
function safeUrl(raw) {
  const s = String(raw || '').trim();
  if (/^\/media\/[A-Za-z0-9._~%-]+(?:\?[^\s"'<>]*)?$/.test(s)) return s;
  if (/^\/packs\/custom\/[a-f0-9]{64}\.[a-z0-9]+$/i.test(s)) return s;
  try {
    const u = new URL(s);
    if (u.protocol === 'https:') return s;
  } catch { /* relative or malformed */ }
  return '';
}

const QS = new URLSearchParams(location.search);
if (!QS.has('transparent')) document.body.classList.add('bg');
else document.body.classList.add('obs');
if (QS.get('fit') === '1') document.body.classList.add('fit-frame');
const KEY = QS.get('key') || '';

/* Ник заказчика мерцает как новогодняя гирлянда: каждая буква светится
   своим цветом, соседние — в противофазе. Буквы в отдельных <i>, чтобы
   анимация шла по одной, а не разом всей строкой. */
function garlandName(name) {
  return [...String(name || 'гость')].map((ch, i) =>
    ch === ' ' ? ' ' : `<i class="gl" style="--i:${i}">${esc(ch)}</i>`
  ).join('');
}

/* Автообновление OBS-источника. Версия ассетов — хеш всех CSS/JS, он же стоит
   в ссылке на player.js (?v=...). Сервер отдаёт текущий хеш в состоянии; как
   только он разошёлся с загруженным, страница перезагружается один раз сама.
   Так новый оверлей доезжает до эфира без действий стримера. */
const ASSET = (() => {
  const own = [...document.scripts].find(s => /\/js\/player\.js(?:[?#]|$)/.test(s.src || ''));
  try { return new URL(own.src, location.href).searchParams.get('v') || ''; } catch { return ''; }
})();
let assetReloading = false;
let pendingAsset = '';
// Ссылка на стили версионируется тем же хешем. Обновляем её на лету, чтобы
// новая вёрстка доехала до эфира сразу, не дожидаясь конца трека.
const cssLink = () => document.querySelector('link[rel="stylesheet"][href*="/css/"]');
let cssAsset = (() => {
  try { return new URL(cssLink().href, location.href).searchParams.get('v') || ''; } catch { return ''; }
})();
function swapStyles(serverAsset) {
  if (!serverAsset || serverAsset === cssAsset) return;
  cssAsset = serverAsset;
  const link = cssLink();
  if (!link) return;
  try {
    const u = new URL(link.href, location.href);
    u.searchParams.set('v', serverAsset);
    link.href = u.toString();
  } catch { /* оставим старые стили, полная перезагрузка всё равно сработает */ }
}
function reloadForAsset(serverAsset) {
  if (assetReloading || !serverAsset) return;
  // Если после перезагрузки версия та же (кэш), второй раз не дёргаемся.
  try {
    if (sessionStorage.getItem('assetReload') === serverAsset) return;
    sessionStorage.setItem('assetReload', serverAsset);
  } catch { /* приватный режим — обновимся один раз за сессию */ }
  assetReloading = true;
  const u = new URL(location.href);
  u.searchParams.set('_r', serverAsset);
  location.replace(u.toString());
}
function checkAsset(serverAsset) {
  if (assetReloading || !serverAsset || serverAsset === ASSET) return;
  // Стили подхватываем сразу: играющий трек не трогаем.
  swapStyles(serverAsset);
  // JS так не заменить — перезагрузка ждёт паузы между треками.
  if (cur) { pendingAsset = serverAsset; return; }
  reloadForAsset(serverAsset);
}
// OBS: transparent=1 / auto=1 / obs=1. Звук там разрешён без клика.
const OBS = QS.get('obs') === '1' || QS.has('transparent') || QS.has('auto');

// ?mode=video — все YouTube-треки этого источника идут на весь кадр
const FORCE_VIDEO = QS.get('mode') === 'video';
const isVideo = t => FORCE_VIDEO || t.kind === 'video';

{
  const box = $('#veq');
  for (let i = 0; i < 32; i++) {
    const b = document.createElement('i');
    b.style.setProperty('--vh', (25 + Math.random() * 75).toFixed(0) + '%');
    b.style.animationDuration = (0.45 + Math.random() * 0.8).toFixed(2) + 's';
    b.style.animationDelay = (-Math.random() * 1.2).toFixed(2) + 's';
    box.appendChild(b);
  }
}

const audio = new Audio();
audio.preload = 'auto';

// Основной движок — прямой поток через /media/<id> (yt-dlp), он же даёт
// нормальный `ended` в OBS. YouTube-эмбед остаётся запасным вариантом.
const media = document.createElement('video');
media.id = 'media';
media.playsInline = true;
media.preload = 'auto';
document.body.appendChild(media);

let yt = null, ytReady = false;
let cur = null, engine = null, loadedId = null, loadedYoutubeId = '';
let queue = [], skew = 0, noticeTimer = null;
// Картинка/гиф из рандом-награды живут по таймеру (или по окончании звука).
let artTimer = null, artHasAudio = false;
let lastAppliedAt = -Infinity, lastSig = null, lastVerdictAt = 0;
const sent = new Set();

/* Самообновление по кнопке из панели. Сервер увеличивает число reload в
   состоянии; плеер видит новое число и перезагружается. Первый снимок после
   загрузки только запоминается — иначе была бы петля перезагрузок. */
const RELOAD_KEY = '4555:playerReload:' + (KEY || 'anon');
let reloadPrimed = false;
let lastStateAt = Date.now();
function applyReload(seq) {
  seq = n(seq);
  if (!seq) return;
  let seen = 0;
  try { seen = n(localStorage.getItem(RELOAD_KEY)); } catch { /* приватный режим */ }
  if (!reloadPrimed) {
    // Первый снимок после загрузки страницы только запоминаем — иначе
    // перезагрузка по кнопке запускала бы себя по кругу. Раньше здесь
    // терялся и первый клик после перезагрузки: счётчик уже совпадал с
    // сохранённым, а флаг «прогрева» так и оставался снятым.
    reloadPrimed = true;
    if (seq !== seen) { try { localStorage.setItem(RELOAD_KEY, String(seq)); } catch {} }
    return;
  }
  if (seq === seen) return;
  try { localStorage.setItem(RELOAD_KEY, String(seq)); } catch { /* не критично */ }
  location.reload();
}

/* Сторож: если сервер молчит дольше 90 секунд (завис вкладка, отвалился
   интернет, умер WebSocket и HTTP), страница перезагружается сама. Повторно
   не чаще раза в 2 минуты, чтобы не устраивать шторм при падении сервера. */
function watchdogTick() {
  if (document.visibilityState === 'hidden' || !navigator.onLine) return;
  if (Date.now() - lastStateAt < 90 * 1000) return;
  try {
    const last = n(sessionStorage.getItem('4555:watchdogReload'));
    if (Date.now() - last < 120 * 1000) return;
    sessionStorage.setItem('4555:watchdogReload', String(Date.now()));
  } catch { /* без sessionStorage всё равно попробуем один раз */ }
  location.reload();
}

const RISK_RU = {
  adult: 'неприемлемый/сексуальный контент', profanity: 'мат и грубая брань',
  hate: 'ненависть и оскорбления', gambling: 'казино и ставки', violence: 'насилие и кровь',
  smoking: 'курение и табак', alcohol: 'алкоголь', drugs: 'наркотики',
  politics: 'политика', extremism: 'экстремизм'
};
const ruReason = s => String(s || '').replace(/\b(adult|profanity|hate|gambling|violence|smoking|alcohol|drugs|politics|extremism)\b/gi,
  m => RISK_RU[m.toLowerCase()] || m);

// Вердикт проверки прямо в эфире: что нашли и оценка риска.
function showVerdict(v) {
  let box = document.getElementById('verdictBox');
  if (!box) {
    box = document.createElement('div');
    box.id = 'verdictBox';
    box.style.cssText = 'position:fixed;left:28px;top:28px;z-index:90;max-width:640px;' +
      'padding:14px 20px;border-radius:14px;font:600 26px/1.35 system-ui,sans-serif;' +
      'background:rgba(8,10,18,.9);color:#dff;box-shadow:0 8px 30px rgba(0,0,0,.6)';
    document.body.appendChild(box);
  }
  const title = v.state === 'clean' ? '✓ ПРОВЕРКА: чисто' :
    v.state === 'flagged' ? '⚠ ОТКЛОНЕНО модератором' : '⚠ ПРОВЕРКА НЕ ЗАВЕРШЕНА';
  const why = v.reasons && v.reasons.length ? ' · ' + ruReason(v.reasons.join(', ')) : '';
  box.textContent = `${title}${why} · риск ~${v.risk || 0}% (оценка ИИ)`;
  box.style.border = v.state === 'clean' ? '2px solid #35d6a4' : '2px solid #ff6b6b';
  box.hidden = false;
  clearTimeout(box._t);
  box._t = setTimeout(() => { box.hidden = true; }, v.state === 'clean' ? 9000 : 18000);
}

// сообщаем серверу о старте/конце — иначе очередь не двигается
function report(action) {
  const id = loadedId;
  if (!id) return;
  const k = action + ':' + id;
  if (sent.has(k)) return;
  sent.add(k);
  fetch(`/api/player/${action}?key=${encodeURIComponent(KEY)}&id=${encodeURIComponent(id)}`, { method: 'POST' })
    .then(r => { if (r.status === 403) notice('Ключ плеера недействителен — обнови URL в OBS'); })
    .catch(() => sent.delete(k));
}

function reportMeta(dur) {
  if (!(dur > 0) || !loadedId) return;
  fetch(`/api/player/meta?key=${encodeURIComponent(KEY)}&id=${encodeURIComponent(loadedId)}&duration=${Math.round(dur)}`, { method: 'POST' }).catch(() => {});
}

function notice(text) {
  const el = $('#notice');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => el.classList.remove('show'), 4000);
}

/* Рамка приходит из настроек канала. Свои картинки — только по https,
   встроенные — свои же файлы /frames/, загруженные через панель — /frames/custom/.
   Всё остальное игнорируем: в <img> нельзя подсунуть script: или data: со
   встроенным HTML. */
// Свой файл лежит рядом с сайтом: /frames/<img> или /frames/custom/<hash>.<ext>.
const FRAME_PATH = /^\/frames\/(?:custom\/)?[A-Za-z0-9._-]+$/;
let appliedFrame = null;
let frameShownUrl = '';
let frameRetryTimer = null;
function safeFrameUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (FRAME_PATH.test(s)) return s;
  try {
    const u = new URL(s);
    if (u.protocol === 'https:' && u.username === '' && u.password === '') return s;
  } catch {}
  return '';
}
function applyFrame(raw) {
  if (raw === undefined) return;                 // старый снимок без рамки — не трогаем
  const url = safeFrameUrl(raw);
  const img = $('#raccoon');
  if (url === appliedFrame) {
    // Ссылка та же, но в img могла застрять старая картинка после сбоя —
    // возвращаем настроенную рамку.
    if (url && frameShownUrl !== url && !img.dataset.retrying) { frameShownUrl = url; img.src = url; }
    return;
  }
  appliedFrame = url;
  frameShownUrl = '';
  clearTimeout(frameRetryTimer);
  document.body.classList.toggle('frame-off', !url);
  if (!url) { img.onerror = null; img.onload = null; img.removeAttribute('src'); return; }
  // При сбое загрузки (рестарт сервера, обрыв сети) не подменяем рамку
  // старой «енотом» насовсем, а повторяем запрос настроенной картинки.
  const load = retry => {
    img.onload = () => { delete img.dataset.retrying; frameShownUrl = url; };
    img.onerror = () => {
      img.dataset.retrying = '1';
      clearTimeout(frameRetryTimer);
      frameRetryTimer = setTimeout(() => { if (appliedFrame === url) load(true); }, 5000);
    };
    img.src = retry ? url + (url.includes('?') ? '&' : '?') + 'retry=' + Date.now() : url;
  };
  load(false);
}

/* ---------- YouTube ---------- */
// Скрипт iframe_api подключён с defer ПОСЛЕ player.js — колбэк уже объявлен.
window.onYouTubeIframeAPIReady = () => {
  yt = new YT.Player('yt', {
    width: '320', height: '180',
    playerVars: { autoplay: 1, controls: 0, rel: 0, playsinline: 1, modestbranding: 1, origin: location.origin },
    events: {
      onReady: () => { ytReady = true; if (cur) startTrack(cur); },
      onStateChange: e => {
        const S = YT.PlayerState;
        if (e.data === S.PLAYING) {
          document.body.classList.add('frame-on');
          report('started');
          reportMeta(typeof yt.getDuration === 'function' ? yt.getDuration() : 0);
        } else if (e.data === S.ENDED) {
          report('next');
        }
      },
      onError: e => {
        notice(`YouTube не отдал видео (код ${e.data})`);
        report('failed');
      }
    }
  });
};

/* Старт трека. Ролик идёт с нуля, догоняем по времени только если страница
   открылась посреди него. Если серверный startedAt старше реального старта,
   даём 0, а не позицию за концом ролика. */
function startOffset(t) {
  if (!t.startedAt) return 0; // трек только запущен — всегда с нуля
  const pos = (Date.now() + skew - n(t.startedAt)) / 1000;
  const dur = n(t.duration);
  if (pos < 3 || (dur && pos > dur - 5)) return 0;
  return pos;
}

/* ---------- Воспроизведение ---------- */
function startTrack(t) {
  // Обновление, отложенное до конца трека, применяем на смене трека:
  // старый уже доиграл, новый после перезагрузки начнётся с начала.
  if (pendingAsset && loadedId && loadedId !== t.id) { reloadForAsset(pendingAsset); return; }
  clearTimeout(artTimer);
  artTimer = null;
  artHasAudio = false;
  document.body.classList.remove('art-mode', 'showcase-on');
  const showcaseImg = $('#showcaseArt');
  if (showcaseImg) showcaseImg.removeAttribute('src');
  cur = t;
  render();

  // Рандом-награда: картинка/гиф на весь экран + необязательная музыка.
  // Видео из пачки уже содержит звук, отдельную дорожку не создаём.
  if (t.kind === 'random') { startRandom(t); return; }

  // Арт от владельца: картинка/гиф/видео на весь экран, N секунд, без
  // карточки и подписи — «показать всем в эфире».
  if (t.kind === 'showcase') { startShowcase(t); return; }

  const video = isVideo(t);
  const direct = safeUrl(video ? t.videoUrl : (t.audioUrl || t.playUrl));
  const yid = validYt(t.youtubeId);

  // Тот же трек уже играет: обновляем метаданные, но не перезапускаем его.
  // Исключение — прямой поток оборвался (деплой/рестарт сервера убил
  // /media/<id>): элемент с ошибкой сам не оживёт, трек надо поднять заново.
  if (loadedId === t.id) {
    if (engine === 'media' && direct && !media.error) return;
    if (engine === 'yt' && yid && yid === loadedYoutubeId) return;
  }

  sent.clear();
  // Пока грузится новый трек, рамки нет — она появится вместе с картинкой.
  document.body.classList.remove('frame-on');

  if (!direct && yid) {
    // На Render yt-dlp ловит «not a bot», прямого потока может не быть.
    // Стартуем YouTube-эмбед сразу, а не ждём 12 секунд впустую.
    startYoutube(t, video);
    return;
  }

  // Прямой поток: HTML5-элемент причинно сообщает ended, в отличие от
  // YouTube IFrame API, который в OBS часто его не выдаёт.
  if (direct) {
    loadedId = t.id;
    loadedYoutubeId = '';
    engine = 'media';
    if (ytReady) yt.stopVideo();
    audio.pause();
    audio.removeAttribute('src');
    media.pause();
    media.removeAttribute('src');
    document.body.classList.remove('yt-full', 'vis-mode');
    document.body.classList.toggle('media-full', video);
    $('#visual').classList.remove('show', 'playing');

    if (!video) {
      document.body.classList.add('vis-mode');
      const v = $('#visual');
      v.hidden = false;
      v.classList.add('show');
      $('#vtitle').textContent = (t.title || 'Без названия')
        + (t.source && t.source !== 'youtube' ? ` · ${t.sourceLabel || t.source}` : '');
      $('#vwho').innerHTML = 'заказал ' + garlandName(t.requester);
      const vt = $('#vthumb');
      const thumb = safeUrl(t.thumb);
      if (thumb) vt.src = thumb; else vt.removeAttribute('src');
    }

    const myId = t.id;
    media.onloadedmetadata = () => {
      if (loadedId !== myId || engine !== 'media') return;
      const dur = media.duration || 0;
      reportMeta(dur);
      const off = Math.min(startOffset(t), Math.max(0, dur - 1));
      if (off > 0) { try { media.currentTime = off; } catch {} }
      media.play().catch(() => { if (!OBS) notice('Нажми на экран, чтобы включить звук'); });
    };
    media.onplaying = () => {
      if (loadedId !== myId) return;
      document.body.classList.add('frame-on');
      report('started');
    };
    media.onended = () => { if (loadedId === myId) report('next'); };
    media.onerror = () => {
      if (loadedId !== myId) return;
      notice('Не удалось воспроизвести поток');
      report('failed');
    };
    media.src = direct;
    media.load();
    return;
  }

  startYoutube(t, video);
}

/* Рандом-награда. Ассет уже лежит на нашем сайте, поэтому TikTok/YouTube
   резолвер и локальный досмотр тут не нужны. Картинка/гиф живут столько,
   сколько звучит прикреплённая музыка (или столько, сколько указал стример),
   видео — сколько идёт само видео со своим звуком. */
function startRandom(t) {
  const kind = String(t.artKind || 'image');
  const art = safeUrl(t.artUrl);
  const sound = safeUrl(t.audioUrl);
  if (!art) { notice('Не удалось показать награду'); report('failed'); return; }
  // Тот же выкуп уже в эфире — не перезапускаем его на каждый state-опрос.
  if (loadedId === t.id && (engine === 'art' || engine === 'media')) return;

  sent.clear();
  loadedId = t.id;
  loadedYoutubeId = '';
  if (ytReady) yt.stopVideo();
  audio.pause();
  audio.removeAttribute('src');
  media.pause();
  media.removeAttribute('src');
  document.body.classList.remove('yt-full', 'media-full', 'frame-on');
  const v = $('#visual');
  const myId = t.id;

  if (kind === 'video') {
    engine = 'media';
    document.body.classList.add('media-full');
    v.classList.remove('show');
    media.onloadedmetadata = () => {
      if (loadedId !== myId || engine !== 'media') return;
      const dur = media.duration || 0;
      reportMeta(dur);
      const off = Math.min(startOffset(t), Math.max(0, dur - 1));
      if (off > 0) { try { media.currentTime = off; } catch {} }
      media.play().catch(() => { if (!OBS) notice('Нажми на экран, чтобы включить звук'); });
    };
    media.onplaying = () => { if (loadedId === myId) { document.body.classList.add('frame-on'); report('started'); } };
    media.onended = () => { if (loadedId === myId) report('next'); };
    media.onerror = () => { if (loadedId === myId) { notice('Не удалось воспроизвести видео'); report('failed'); } };
    media.src = art;
    media.load();
    return;
  }

  engine = 'art';
  artHasAudio = !!sound;
  document.body.classList.add('vis-mode', 'art-mode');
  v.hidden = false;
  v.classList.add('show');
  $('#vtitle').textContent = t.packName || t.title || 'Рандом-награда';
  $('#vwho').innerHTML = 'выкупил ' + garlandName(t.requester);
  const vt = $('#vthumb');
  vt.removeAttribute('src');
  vt.src = art;

  if (sound) {
    // Длительность картинки = длительность музыки. Пока метаданные не пришли,
    // страхуемся пятью минутами, чтобы эфир не встал, если audio.onloadedmetadata
    // в OBS не сработал.
    artTimer = setTimeout(() => { if (loadedId === myId) report('next'); }, 300000);
    audio.onloadedmetadata = () => {
      if (loadedId !== myId || engine !== 'art') return;
      const dur = audio.duration || 0;
      if (!(dur > 0)) return;
      reportMeta(dur);
      clearTimeout(artTimer);
      artTimer = setTimeout(() => { if (loadedId === myId) report('next'); }, (dur + 15) * 1000);
    };
    audio.onplaying = () => { if (loadedId === myId) { document.body.classList.add('frame-on'); report('started'); } };
    audio.onended = () => { if (loadedId === myId) report('next'); };
    audio.onerror = () => { if (loadedId === myId) { notice('Не удалось воспроизвести музыку'); report('failed'); } };
    audio.src = sound;
    audio.load();
    audio.play().catch(() => { if (!OBS) notice('Нажми на экран, чтобы включить звук'); });
  } else {
    const dur = Math.max(1, n(t.duration) || 5);
    reportMeta(dur);
    report('started');
    document.body.classList.add('frame-on');
    const left = Math.max(1000, dur * 1000 - startOffset(t) * 1000);
    artTimer = setTimeout(() => { if (loadedId === myId) report('next'); }, left);
  }
}

// Арт от владельца. Гиф/картинка показывается «наклейкой» в том же плеере:
// по центру, небольшой, рамка канала остаётся как при обычном треке —
// ничего в OBS у стримера менять не нужно. Видео (mp4/webm) играет как
// обычное видео со своим звуком. Через заданное количество секунд
// report('next') возвращает эфир к обычной очереди.
function startShowcase(t) {
  const art = safeUrl(t.artUrl);
  if (!art) { notice('Не удалось показать арт'); report('failed'); return; }
  // Тот же арт уже показывается — не перезапускаем его на каждый опрос,
  // но восстанавливаем классы и картинку: снимок состояния мог обновиться
  // (мета/startedAt), и startTrack успел снести показ до этого возврата.
  if (loadedId === t.id && (engine === 'art' || engine === 'media')) {
    if (engine === 'art') {
      document.body.classList.add('showcase-on', 'frame-on');
      const img = $('#showcaseArt');
      if (img && !img.getAttribute('src')) img.src = art;
    } else {
      document.body.classList.add('media-full', 'showcase-on', 'frame-on');
    }
    return;
  }
  sent.clear();
  loadedId = t.id;
  loadedYoutubeId = '';
  if (ytReady) yt.stopVideo();
  audio.pause();
  audio.removeAttribute('src');
  media.pause();
  media.removeAttribute('src');
  document.body.classList.remove('yt-full', 'vis-mode', 'art-mode', 'media-full');
  const myId = t.id;
  const dur = Math.max(1, n(t.duration) || 15);

  if (t.artKind === 'video') {
    engine = 'media';
    document.body.classList.add('media-full', 'showcase-on', 'frame-on');
    media.onloadedmetadata = () => {
      if (loadedId !== myId || engine !== 'media') return;
      reportMeta(media.duration || dur);
      media.play().catch(() => {});
    };
    media.onplaying = () => { if (loadedId === myId) report('started'); };
    media.onended = () => { if (loadedId === myId) report('next'); };
    media.onerror = () => { if (loadedId === myId) { notice('Не удалось показать видео'); report('failed'); } };
    media.src = art;
    media.load();
    return;
  }

  engine = 'art';
  artHasAudio = false;
  document.body.classList.add('showcase-on', 'frame-on');
  $('#showcaseArt').src = art;
  reportMeta(dur);
  report('started');
  const left = Math.max(1000, dur * 1000 - startOffset(t) * 1000);
  artTimer = setTimeout(() => { if (loadedId === myId) report('next'); }, left);
}

// Запасной путь: YouTube IFrame API. Используется только если yt-dlp не дал
// прямой поток (или не ответил за 15 секунд).
function startYoutube(t, video) {
  const id = validYt(t.youtubeId);
  if (!id) { notice('У трека нет источника для воспроизведения'); return; }
  document.body.classList.remove('media-full', 'vis-mode');
  $('#visual').classList.remove('show', 'playing');
  document.body.classList.toggle('yt-full', video !== undefined ? video : isVideo(t));
  if (!ytReady) return;
  loadedId = t.id;
  loadedYoutubeId = id;
  engine = 'yt';
  audio.pause();
  audio.removeAttribute('src');
  try { yt.unMute(); yt.setVolume(100); } catch {}
  yt.loadVideoById({ videoId: id, startSeconds: startOffset(t) });
}

function stop() {
  clearTimeout(artTimer);
  artTimer = null;
  artHasAudio = false;
  cur = null;
  loadedId = null;
  loadedYoutubeId = '';
  engine = null;
  sent.clear();
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  media.pause();
  media.removeAttribute('src');
  media.load();
  if (ytReady) yt.stopVideo();
  $('#card').classList.add('idle');
  $('#title').textContent = 'Ожидание трека';
  $('#who').textContent = 'заказов пока нет';
  $('#thumb').removeAttribute('src');
  $('#fill').style.width = '0%';
  $('#pos').textContent = '0:00';
  $('#dur').textContent = '--:--';
  const cap = document.getElementById('caption');
  if (cap) {
    cap.classList.remove('marquee');
    cap.removeAttribute('data-key');
    cap.textContent = '';
  }
  $('#card').classList.remove('playing');
  document.body.classList.remove('vis-mode', 'yt-full', 'media-full', 'frame-on', 'art-mode', 'showcase-on');
  const showcaseImg = $('#showcaseArt');
  if (showcaseImg) showcaseImg.removeAttribute('src');
  const v = $('#visual');
  v.classList.remove('show', 'playing');
  setTimeout(() => { if (!cur) v.hidden = true; }, 500);
  // Вышло обновление, пока играл трек — применяем в паузе, а не на середине.
  if (pendingAsset) reloadForAsset(pendingAsset);
}

function expectedPos() {
  return cur ? Math.max(0, (Date.now() + skew - n(cur.startedAt)) / 1000) : 0;
}

function position() {
  if (engine === 'media') return media.currentTime || 0;
  if (engine === 'yt' && ytReady) return yt.getCurrentTime() || 0;
  if (engine === 'audio') return audio.currentTime || 0;
  if (engine === 'art') return artHasAudio ? (audio.currentTime || 0) : expectedPos();
  return 0;
}

function isPlaying() {
  if (engine === 'media') return !media.paused && !media.ended;
  if (engine === 'yt' && ytReady) return yt.getPlayerState() === 1;
  if (engine === 'audio') return !audio.paused;
  if (engine === 'art') return !!cur;
  return false;
}

/* Сверка только для аудио-файлов. YouTube и прямой поток ведут своё время:
   перематывать их по серверному startedAt нельзя, это и обрывало ролики.
   Сервер сам завершит трек по длительности, если ended не пришёл. */
function syncDrift() {
  if (!cur || engine !== 'audio' || !isPlaying()) return;
  const exp = expectedPos();
  if (Math.abs(audio.currentTime - exp) > 2.5) audio.currentTime = exp;
}

/* ---------- Отрисовка ---------- */
/* ---------- Текст на рамке ----------
   Полное название не должно обрезаться: если строка шире рамки, она плавно
   уезжает влево и возвращается (бегущая строка туда-обратно). Короткая
   строка остаётся по центру. Пересчитываем после смены трека и ресайза. */
let capFitRaf = 0;
function fitCaption() {
  const cap = document.getElementById('caption');
  const inner = cap && cap.firstElementChild;
  if (!cap || !inner) return;
  // Рамка (и подпись) скрыты до старта воспроизведения: у скрытого элемента
  // ширина нулевая, и сдвиг получился бы во всю длину строки. Дождёмся показа
  // через ResizeObserver ниже.
  if (!cap.clientWidth) return;
  cap.classList.remove('marquee');
  inner.style.removeProperty('--cap-shift');
  inner.style.removeProperty('--cap-dur');
  // Перезапуск измерения без оглядки на текущую анимацию.
  void inner.offsetWidth;
  // clientWidth включает горизонтальные отступы — их нужно вычесть,
  // иначе текст уедет чуть дальше, чем нужно.
  const cs = getComputedStyle(cap);
  const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
  const shift = Math.round(inner.scrollWidth - (cap.clientWidth - pad));
  if (shift < 8) return;
  inner.style.setProperty('--cap-shift', shift + 'px');
  // Тот же сдвиг при 45 px/с плюс пауза на краях, но не дольше 40 с.
  inner.style.setProperty('--cap-dur', Math.min(40, 7 + shift / 45) + 's');
  cap.classList.add('marquee');
}
function setCaption(html, key) {
  const cap = document.getElementById('caption');
  if (!cap) return;
  // Тот же трек — не перезапускаем бегущую строку с начала.
  if (key && cap.dataset.key === key && cap.firstElementChild) return;
  if (key) cap.dataset.key = key;
  cap.innerHTML = `<span class="cap-inner">${html}</span>`;
  cancelAnimationFrame(capFitRaf);
  // Ждём кадр, чтобы шрифт и ширина уже были посчитаны.
  capFitRaf = requestAnimationFrame(fitCaption);
}
window.addEventListener('resize', () => {
  cancelAnimationFrame(capFitRaf);
  capFitRaf = requestAnimationFrame(fitCaption);
});
/* Подпись показывается вместе с рамкой (класс frame-on) уже после старта
   трека — ловим этот момент и меряем строку, когда она реально видна. */
if (typeof ResizeObserver === 'function') {
  const cap = document.getElementById('caption');
  if (cap) {
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(capFitRaf);
      capFitRaf = requestAnimationFrame(fitCaption);
    });
    ro.observe(cap);
  }
}

function render() {
  if (!cur) return;
  const srcName = cur.source && cur.source !== 'youtube'
    ? ` · ${cur.sourceLabel || (cur.source === 'tiktok' ? 'TikTok' : 'файл зрителя')}` : '';
  $('#title').textContent = (cur.title || 'Без названия') + srcName;
  $('#who').innerHTML = `заказал <b>${garlandName(cur.requester)}</b>`;
  const thumb = $('#thumb');
  const src = safeUrl(cur.thumb);
  if (src) thumb.src = src; else thumb.removeAttribute('src');
  $('#card').classList.remove('idle');
  setCaption(
    `${esc(cur.title || 'Без названия')} · заказал <b>${garlandName(cur.requester || 'гость')}</b>`,
    `${cur.id}|${cur.title || ''}|${cur.requester || ''}`
  );
}

function renderQueue() {
  $('#queue').innerHTML = queue.map((t, i) => {
    const src = safeUrl(t.thumb);
    return `
    <div class="qi">
      <span>${i + 1}</span>
      ${src ? `<img src="${esc(src)}" alt="">` : ''}
      <div style="min-width:0">
        <div class="qt">${esc(t.title)}</div>
        <div class="qr">${esc(t.requester)}</div>
      </div>
    </div>`;
  }).join('');
}

function paint() {
  if (!cur) { $('#card').classList.add('idle'); return; }
  const dur = n(cur.duration);
  const pos = position();
  $('#fill').style.width = (dur ? Math.min(100, pos / dur * 100) : 0) + '%';
  $('#pos').textContent = fmt(pos);
  $('#dur').textContent = dur ? fmt(dur) : '--:--';
  const playing = isPlaying();
  $('#card').classList.toggle('playing', playing);
  $('#visual').classList.toggle('playing', playing);
}

/* ---------- Состояние с сервера ---------- */
/* Отвергаем повторные/старые снимки: иначе очередь перестраивается заново и
   тот же YouTube-ролик стартует второй раз. */
function stateSignature(boot, now, next) {
  const part = t => t ? [t.id, t.youtubeId, t.status, t.startedAt, t.duration, t.kind, t.artUrl] : null;
  // boot меняется при каждом рестарте сервера: плеер обязан перепроверить
  // текущий трек, даже если его поля не изменились.
  return JSON.stringify([boot || '', part(now), next.map(part)]);
}
function applyState(s) {
  if (!s) return;
  lastStateAt = Date.now();
  applyReload(s.reload);
  checkAsset(s.asset);
  if (s.settings) applyFrame(s.settings.frameUrl);
  // Вердикт живёт в истории очереди часами. При перезагрузке плеера (OBS
  // переподключил источник) старый «отклонён» всплывал бы снова — показываем
  // только свежие проверки.
  if (s.verdict && s.verdict.at && s.verdict.at !== lastVerdictAt &&
      (n(s.serverNow) - n(s.verdict.at)) < 5 * 60 * 1000) {
    lastVerdictAt = s.verdict.at;
    showVerdict(s.verdict);
  }
  const at = n(s.serverNow);
  if (at < lastAppliedAt) return;                    // устаревший снимок
  if (at > 0) skew = at - Date.now();
  const now = s.current || s.now || null;
  const raw = s.next || s.queue || [];
  // Дублируем фильтр сервера: пока трек проверяется, он не должен светиться
  // в OBS даже названием. Старые записи без полей считаем готовыми.
  // Глубокий досмотр ждём, только если агент жив: иначе на Render (агента нет)
  // очередь в OBS выглядела бы пустой вечно.
  const next = (Array.isArray(raw) ? raw : []).filter(t =>
    (!t.sight || t.sight.state === 'clean')
    && (!t.deep || t.deep.state === 'clean' || t.deep.agent === false));
  const sig = stateSignature(s.boot, now, next);
  if (sig === lastSig) {                             // ничего не изменилось
    lastAppliedAt = Math.max(lastAppliedAt, at);
    return;
  }
  lastSig = sig;
  lastAppliedAt = at;
  if (now) startTrack(now); else stop();
  queue = next;
  renderQueue();
}

document.addEventListener('click', () => {
  if (!cur) return;
  if (engine === 'yt' && ytReady) {
    try { yt.unMute(); yt.setVolume(100); } catch {}
    yt.playVideo();
  }
  if (engine === 'audio' && audio.paused) audio.play().catch(() => {});
  if (engine === 'art' && artHasAudio && audio.paused) audio.play().catch(() => {});
  if (engine === 'media' && media.paused) media.play().catch(() => {});
});

/* Экспоненциальный backoff вместо фиксированных двух секунд. */
let wsDelay = 1000;
// Первое состояние после hello привязывает сокет к одному арендатору.
// Сообщения с другим key игнорируются: один сокет не должен переключать
// плеер между очередями.
let boundTenant = null;
function connect() {
  boundTenant = null;
  let ws;
  try {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws`);
  } catch {
    const d = wsDelay;
    wsDelay = Math.min(wsDelay * 2, 30000);
    setTimeout(connect, d);
    return;
  }
  ws.onopen = () => {
    wsDelay = 1000;
    try { ws.send(JSON.stringify({ type: 'hello', role: 'player', key: KEY })); }
    catch { /* соединение закрылось до отправки */ }
  };
  ws.onmessage = e => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.key === '') return; // сервер шлёт пустой снимок до hello — он не наш
    if (m.type !== 'player' && m.type !== 'state') return;
    if (m.key) {
      if (boundTenant === null) boundTenant = m.key;
      else if (m.key !== boundTenant) return;
    }
    applyState(m.state);
  };
  ws.onerror = () => { try { ws.close(); } catch {} };
  ws.onclose = () => {
    const d = wsDelay;
    wsDelay = Math.min(wsDelay * 2, 30000);
    setTimeout(connect, d);
  };
}

// Резерв: через Cloudflare Worker WebSocket может не проходить, поэтому
// дополнительно опрашиваем сервер по HTTP. Заодно отмечаемся как «плеер онлайн».
async function poll() {
  try {
    const r = await fetch(`/api/player/ping?key=${encodeURIComponent(KEY)}`, { method: 'POST', cache: 'no-store' });
    if (r.ok) { const d = await r.json(); if (d.state) return applyState(d.state); }
  } catch {}
  try {
    const r = await fetch(`/api/player/state?key=${encodeURIComponent(KEY)}`, { cache: 'no-store' });
    if (r.ok) applyState(await r.json());
  } catch {}
}

/* В OBS событие PLAYING от YouTube приходит не всегда — тогда сервер так и не
   узнаёт, что трек начался, и снимает его через 2 минуты как «не стартовал».
   Пока движок реально играет, подтверждаем старт ещё раз: report()
   дедуплицирует по id, поэтому лишних запросов не будет. */
function confirmPlaying() {
  if (!cur || !loadedId) return;
  if (sent.has('started:' + loadedId)) return;
  if (!isPlaying()) return;
  report('started');
  reportMeta(engine === 'yt' && ytReady ? (yt.getDuration ? yt.getDuration() : 0) : 0);
}

async function boot() {
  if (!KEY) notice('В ссылке плеера нет ключа — открой ссылку из кабинета');
  try {
    const res = await fetch(`/api/player/state?key=${encodeURIComponent(KEY)}`, { cache: 'no-store' });
    if (res.ok) applyState(await res.json());
    else if (res.status === 403) notice('Ключ плеера недействителен — обнови URL в OBS');
  } catch { /* WS догонит */ }
  connect();
  setInterval(paint, 250);
  setInterval(syncDrift, 3000);
  setInterval(confirmPlaying, 1500);
  setInterval(poll, 4000);
  setInterval(watchdogTick, 15000);
  // Вкладка вернулась из фона — сразу возобновляем звук и сбрасываем сторож.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    lastStateAt = Date.now();
    if (!cur) return;
    if (engine === 'yt' && ytReady) { try { yt.playVideo(); } catch {} }
    if (engine === 'audio' && audio.paused) audio.play().catch(() => {});
    if (engine === 'art' && artHasAudio && audio.paused) audio.play().catch(() => {});
    if (engine === 'media' && media.paused) media.play().catch(() => {});
  });
  setTimeout(() => { if (!OBS && !isPlaying() && cur) notice('Нажми на экран, чтобы включить звук'); }, 2500);
}
boot();
