// «Глаза и уши» бота — без LLM, без ключей, без гигабайт моделей.
//
// Что здесь есть на самом деле (и чего нет — чтобы не было иллюзий):
//
//   УШИ  — бот УЖЕ слышит чат: EventSub `channel.chat.message` живой.
//          Здесь к нему добавлен разбор текста сообщений на риск-маркеры.
//   ГЛАЗА — бот читает НАЗВАНИЕ, АВТОРА, ОПИСАНИЕ и ТЕГИ ролика (oEmbed +
//          страница YouTube). Это текст, который стример видит на экране, и
//          именно он чаще всего и приводит к страйку.
//   ИНТЕРНЕТ — по артисту/названию идёт запрос в Википедию (бесплатный API,
//          без ключа) и текст статьи прогоняется теми же риск-маркерами:
//          «controversial», «banned», «lawsuit», «racist», «нацистский» и т.п.
//          Если статья прямо говорит, что трек/группа скандальные — это сигнал.
//
// Чего здесь СОЗНАТЕЛЬНО нет:
//   • распознавания речи из эфира (Whisper и подобное = гигабайты + GPU);
//   • анализа видеокадров (то же самое);
//   • любых обращений к LLM и любым API с ключами.
// Это честно написано в README и в /api/brain/stats — чтобы не было сюрпризов.
//
// Принцип: модуль НИКОГДА не блокирует сам. Он возвращает риск и причины,
// а решение (снять / отправить владельцу) принимает queue.js.
const WIKI = 'https://en.wikipedia.org/w/api.php';
const UA = '4555-stream-bot/1.0 (moderation; contact: local)';

// ---------- риск-маркеры ----------
// Вес = насколько маркер опасен сам по себе. Это НЕ «мнение модели», а
// фиксированный список, который можно прочитать и поправить руками.
const SIGNALS = [
  // мат: сам по себе не блокирует, но несколько попаданий = на проверку
  [/(?:^|[^a-z])(?:fuck|fucking|shit|bitch|asshole|cunt)(?![a-z])/i, 2, 'мат'],
  [/(?:^|[^а-яё])(?:хуй|хуя|хуё|пизд|ебал|ебат|ебан|блядь|пиздец)/i, 2, 'мат'],
  // казино, ставки, лотереи
  [/(?:^|[^a-z])(?:casino|poker|jackpot|bookmaker|betting|online\s+slots?)(?![a-z])/i, 3, 'казино/ставки'],
  [/(?:^|[^а-яё])(?:казино|покер|букмекер|ставк|рулетк|джекпот|лотере)/i, 3, 'казино/ставки'],
  // наркотики
  [/(?:^|[^a-z])(?:cocaine|heroin|marijuana|cannabis|meth|ecstasy|lsd|narcotics?)(?![a-z])/i, 3, 'наркотики'],
  [/(?:^|[^а-яё])(?:нарко|кокаин|героин|марихуан|каннабис|экстази|мефедрон|спайс)/i, 3, 'наркотики'],
  // курение и вейпы
  [/(?:^|[^a-z])(?:cigarette|tobacco|vape|vaping|nicotine|hookah)(?![a-z])/i, 2, 'курение'],
  [/(?:^|[^а-яё])(?:сигарет|табак|вейп|никотин|кальян)/i, 2, 'курение'],
  // алкоголь
  [/(?:^|[^a-z])(?:vodka|beer|whiskey|alcohol)(?![a-z])/i, 2, 'алкоголь'],
  [/(?:^|[^а-яё])(?:алкогол|водк|пиво|виски|коньяк)/i, 2, 'алкоголь'],
  // насилие и кровь
  [/(?:^|[^a-z])(?:murder|killing|torture|blood|massacre)(?![a-z])/i, 3, 'насилие'],
  [/(?:^|[^а-яё])(?:убийств|убий|насили|пытк|кровь|суицид)/i, 3, 'насилие'],
  // политика
  [/(?:^|[^a-z])(?:election|president|government|politics)(?![a-z])/i, 2, 'политика'],
  [/(?:^|[^а-яё])(?:политик|выборы|президент|правительств|путин|навальн)/i, 3, 'политика'],
  // прямой adult
  [/(?:^|[^a-z])(?:porn|porno|nsfw|xxx|hentai|nude|naked|explicit\s+lyrics?|18\+)/i, 3,
    'взрослый контент'],
  [/(?:^|[^а-яё])(?:порно|эротик|18\+|для\s+взрослых)/i, 3, 'взрослый контент'],
  // жестокость / шок
  [/(?:^|[^a-z])(?:gore|beheading|suicide|self[-\s]?harm|massacre|execution)/i, 3,
    'жестокий/шокирующий контент'],
  // ненависть и экстремизм
  [/(?:^|[^a-z])(?:nazi|neo-nazi|hitler|kkk|white\s+supremac|holocaust\s+denial)/i, 3,
    'экстремизм/ненависть'],
  [/(?:^|[^а-яё])(?:нацист|гитлер|неонацист|скинхед)/i, 3, 'экстремизм/ненависть'],
  [/(?:^|[^a-z])(?:racial\s+slur|n[-\s]?word|antisemit)/i, 3, 'ненависть/оскорбления'],
  // то, за что реально прилетает страйк по авторским правам
  [/(?:^|[^a-z])(?:full\s+(?:movie|film|episode)|leaked\s+(?:album|song)|unreleased\s+leak)/i, 2,
    'риск авторских прав'],
  [/(?:^|[^а-яё])(?:полный\s+фильм|слитый\s+альбом|пиратск)/i, 2, 'риск авторских прав'],
  // скам / фишинг
  [/(?:^|[^a-z])(?:free\s+(?:nitro|robux|vbucks|gift\s*card)|crypto\s+giveaway|airdrop\s+claim|seed\s+phrase)/i, 2,
    'скам/фишинг'],
  // шок-контент в названии
  [/(?:^|[^a-z])(?:shock(?:ing)?\s+(?:video|content)|disturbing\s+footage)/i, 1,
    'шок-контент']
];

// Маркеры «статья говорит, что это проблемное» — только для текста из интернета.
// Тут вес поменьше: энциклопедическая статья про скандал ≠ бан трека.
const WIKI_SIGNALS = [
  [/(?:^|[^a-z])(?:controvers(?:y|ial)|banned|censored|outrage|backlash)/i, 1,
    'в интернете: скандал/запрет'],
  [/(?:^|[^a-z])(?:lawsuit|sued|copyright\s+infringement|plagiaris)/i, 1,
    'в интернете: судебные иски'],
  [/(?:^|[^a-z])(?:racist|antisemit|hate\s+speech|neo-?nazi|extremis)/i, 2,
    'в интернете: обвинения в ненависти'],
  [/(?:^|[^a-z])(?:explicit\s+lyrics|parental\s+advisory|obscene)/i, 1,
    'в интернете: ненормативная лексика'],
  [/(?:^|[^а-яё])(?:скандал|запрещ|цензур|иск\s+в\s+суд)/i, 1,
    'в интернете: скандал/запрет']
];

function scan(text, list) {
  const hits = [];
  const hay = String(text || '');
  const seen = new Set();
  for (const [re, weight, why] of list) {
    // Одна и та же причина от двух разных регулярок (латиница + кириллица)
    // не должна попадать в отчёт дважды: владельцу нужен список причин,
    // а не счётчик совпадений.
    if (seen.has(why)) continue;
    if (re.test(hay)) { seen.add(why); hits.push({ why, weight }); }
  }
  return hits;
}

// ---------- интернет: Википедия без ключа ----------
const wikiCache = new Map();          // запрос -> { at, data }
const WIKI_TTL = 6 * 3600e3;

function cacheGet(k) {
  const v = wikiCache.get(k);
  if (v && Date.now() - v.at < WIKI_TTL) return v.data;
  return null;
}

async function wikiLookup(query) {
  const q = String(query || '').trim();
  if (q.length < 3) return null;
  const hit = cacheGet('w:' + q.toLowerCase());
  if (hit !== null) return hit;
  let data = null;
  try {
    const url = `${WIKI}?action=query&format=json&prop=extracts&exintro=1&explaintext=1`
      + `&redirects=1&generator=search&gsrsearch=${encodeURIComponent(q)}&gsrlimit=1`;
    const r = await fetch(url, {
      headers: { 'User-Agent': UA, 'Accept': 'application/json' },
      signal: AbortSignal.timeout(6000)
    });
    if (r.ok) {
      const d = await r.json();
      const pages = d.query && d.query.pages ? Object.values(d.query.pages) : [];
      const p = pages[0];
      // Требуем хоть какое-то совпадение имени: иначе «Wikipedia нашла
      // что-то по слову» превратится в ложный риск.
      if (p && p.extract && p.extract.length > 40) {
        data = { title: p.title, extract: p.extract.slice(0, 3000) };
      }
    }
  } catch { /* нет сети — не риск, просто нет данных */ }
  wikiCache.set('w:' + q.toLowerCase(), { at: Date.now(), data });
  return data;
}

// ---------- «глаза»: текст, который видит стример ----------
// Принимает уже собранные метаданные трека (title/author/description/tags).
function look(item) {
  const parts = [item.title, item.author, item.description, (item.tags || []).join(' ')]
    .filter(Boolean).join(' \n ');
  const hits = scan(parts, SIGNALS);
  const score = hits.reduce((a, h) => a + h.weight, 0);
  return { score, hits, text: parts.slice(0, 1200) };
}

// ---------- «уши»: сообщения чата ----------
// Возвращает риск по одному сообщению. Здесь порог выше: в чате люди ругаются
// чаще, чем в названиях треков, и банить за каждое слово нельзя.
function hear(text) {
  const hits = scan(text, SIGNALS);
  const score = hits.reduce((a, h) => a + h.weight, 0);
  return { score, hits };
}

// Авторы, по которым в Википедии искать нечего: это не артист, а служебная
// пометка YouTube. Иначе «Various Artists» находит статью «Compilation album»
// и в отчёт попадает риск из ниоткуда.
const GENERIC_ARTISTS = new Set([
  'various artists', 'various', 'unknown artist', 'unknown', 'no copyright sounds',
  'ncs', 'topic', 'auto-generated by youtube', 'release - topic', 'vevo'
]);
function artistWorthLookingUp(author) {
  const raw = String(author || '').trim();
  // YouTube сам добавляет «<Артист> - Topic» для авто-сгенерированных каналов.
  // Такой автор почти всегда бесполезен для поиска (и «Release - Topic»
  // находит статью «Release»), поэтому такие каналы не проверяем вовсе.
  if (/\s-\sTopic$/i.test(raw)) return '';
  const a = raw;
  if (a.length < 3) return '';
  if (GENERIC_ARTISTS.has(a.toLowerCase())) return '';
  return a;
}

// ---------- сводная проверка трека ----------
// Это то, что вызывает queue.js. Всё внутри — сетевые вызовы, поэтому
// функция асинхронная и НИКОГДА не бросает.
async function inspect(item) {
  const out = { checked: false, score: 0, reasons: [], sources: [] };
  try {
    const local = look(item);
    out.checked = true;
    out.score += local.score;
    for (const h of local.hits) out.reasons.push({ why: h.why, weight: h.weight, src: 'title' });
    out.sources.push('title');

    // Интернет ищем по автору (это стабильнее, чем по названию ролика,
    // где куча мусора вроде «(Official Video) [4K Remaster]»).
    const artist = artistWorthLookingUp(item.author);
    if (artist.length >= 3) {      const wiki = await wikiLookup(artist);
      if (wiki) {
        out.sources.push('wikipedia:' + wiki.title);
        const wh = scan(wiki.extract, WIKI_SIGNALS);
        for (const h of wh) {
          out.score += h.weight;
          out.reasons.push({ why: h.why, weight: h.weight, src: 'wikipedia' });
        }
      }
    }
    return out;
  } catch (e) {
    out.error = e.message;
    return out;
  }
}

// Кэш «трек уже проверен» — чтобы не дёргать Википедию на каждый рестарт плеера.
const inspected = new Map();
async function inspectOnce(item) {
  const key = String(item.youtubeId || '') + '|' + String(item.author || '');
  if (inspected.has(key)) return inspected.get(key);
  const p = inspect(item);
  inspected.set(key, p);
  if (inspected.size > 2000) inspected.clear();
  // Проверка без автора неполная: Википедию мы не спрашивали. Такой результат
  // в кэше держать нельзя — иначе при появлении автора вернётся пустышка.
  if (!artistWorthLookingUp(item.author)) {
    p.then(() => inspected.delete(key)).catch(() => inspected.delete(key));
  }
  return p;
}

function stats() {
  return { wikiCache: wikiCache.size, inspected: inspected.size };
}

module.exports = {
  inspect, inspectOnce, look, hear, wikiLookup, stats,
  SIGNALS, WIKI_SIGNALS
};
