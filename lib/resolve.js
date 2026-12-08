// Перенесено из TEST (lib/ytdlp.js + часть lib/resolvers.js): yt-dlp даёт
// прямые ссылки на поток, которые плеер играет через /media/<id> без YouTube iframe.
//
// yt-dlp-exec лежит в devDependencies, а прод ставится через `npm ci --omit=dev`.
// Поэтому подключаем его лениво: на сервере с SKIP_YTDLP=1 модуль не нужен вовсе,
// и старт не должен падать с MODULE_NOT_FOUND.
const { registerMedia } = require('./media');

let ytdlpModule = null;
function ytdlp(...args) {
  if (!ytdlpModule) {
    try {
      ytdlpModule = require('yt-dlp-exec');
    } catch {
      throw new Error('yt-dlp недоступен: установите devDependencies или задайте SKIP_YTDLP=1');
    }
  }
  return ytdlpModule(...args);
}

const TIMEOUT_MS = Number(process.env.YTDLP_TIMEOUT_MS) || 45000;
const proxy = String(process.env.YTDLP_PROXY || '').trim();

function flags(extra = {}) {
  return {
    noPlaylist: true,
    noWarnings: true,
    dumpSingleJson: true,
    skipDownload: true,
    ...(proxy ? { proxy } : {}),
    ...extra
  };
}

function byHeight(a, b) { return (b.height || 0) - (a.height || 0); }
function byAbr(a, b) { return (b.abr || 0) - (a.abr || 0); }

function pickAudio(info) {
  const list = (info.formats || []).filter(f =>
    f.url && f.protocol === 'https' && f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'));
  // М4А надёжнее в OBS, чем opus/webm
  const m4a = list.filter(f => f.ext === 'm4a' || /mp4a/.test(f.acodec || '')).sort(byAbr);
  const best = m4a[0] || list.sort(byAbr)[0];
  return best || null;
}

function pickVideo(info) {
  const list = (info.formats || []).filter(f =>
    f.url && f.protocol === 'https' && f.acodec && f.acodec !== 'none' &&
    f.vcodec && f.vcodec !== 'none' && !/\.m3u8|\.mpd/i.test(f.url));
  if (!list.length) return null;
  const hd = list.filter(f => (f.height || 0) <= 720).sort(byHeight);
  return hd[0] || list.sort((a, b) => (a.height || 0) - (b.height || 0))[0];
}

// Один и тот же ролик часто заказывают повторно — кэш убирает повторное
// ожидание yt-dlp (было 10–20 с). /media/<id> живёт 6 часов, кэш — 30 минут.
const cache = new Map();
const CACHE_MS = 30 * 60 * 1000;
function cacheKey(url) {
  // ID видео, а не «первая попавшаяся 11-символьная строка»:
  // старый регэксп [\w-]{11} ловил куски query-параметров и путал кэш.
  const m = String(url).match(/(?:youtu\.be\/|[?&]v=|\/shorts\/|\/embed\/|music\.youtube\.com\/watch\?v=)([\w-]{11})/);
  return m ? m[1] : String(url);
}

/** Возвращает метаданные и локальные пути потоков (/media/...). */
function resolveYoutube(url) {
  const key = cacheKey(url);
  const hit = cache.get(key);
  let base;
  if (hit && Date.now() - hit.at < CACHE_MS) {
    base = hit.promise;
  } else {
    // В кэше храним только метаданные и сырые ссылки. Путь /media/<id> должен
    // создаваться заново для каждого заказа: после окончания трека старый
    // путь освобождается и повтор заказа на него ломается (failed в плеере).
    base = (async () => {
      const info = await ytdlp(url, flags(), { timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
      const audio = pickAudio(info);
      const video = pickVideo(info);
      return {
        title: info.title || info.id || '',
        author: info.channel || info.uploader || '',
        duration: Math.round(info.duration || 0),
        thumb: (info.thumbnails || []).length ? info.thumbnails[info.thumbnails.length - 1].url : null,
        // Описание и теги нужны модератору: запрещённое часто спрятано там.
        description: String(info.description || ''),
        tags: Array.isArray(info.tags) ? info.tags.map(String) : [],
        audio: audio ? { url: audio.url, headers: audio.http_headers || {} } : null,
        video: video ? { url: video.url, headers: video.http_headers || {} } : null
      };
    })();
    cache.set(key, { at: Date.now(), promise: base });
    base.catch(() => cache.delete(key));
  }
  return base.then(m => ({
    title: m.title,
    author: m.author,
    duration: m.duration,
    thumb: m.thumb,
    description: m.description,
    tags: m.tags,
    audioUrl: m.audio ? registerMedia(m.audio.url, m.audio.headers) : null,
    videoUrl: m.video ? registerMedia(m.video.url, m.video.headers) : null
  }));
}

/** Поиск по YouTube по тексту выкупа — возвращает ссылку на первый результат. */
async function resolveQuery(text) {
  const q = String(text || '').trim();
  if (!q) return null;
  const info = await ytdlp(`ytsearch1:${q}`, flags(), { timeout: TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
  const id = info.id || info.display_id || (info.webpage_url || '').match(/(?:v=|youtu\.be\/)([\w-]{11})/)?.[1];
  return id ? `https://youtu.be/${id}` : null;
}

module.exports = { resolveYoutube, resolveQuery };
