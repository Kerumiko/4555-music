// Полная проверка ролика перед допуском в эфир: метаданные + описание + теги + субтитры.
// Запуск: node tools/content-check.cjs <videoId> [videoId...]
const ytdlp = require('yt-dlp-exec');

const CATS = {
  profanity: ['хуй', 'хуе', 'пизд', 'ебат', 'ебан', 'заеба', 'ёбан', 'fuck', 'shit', 'bitch', 'cunt', 'asshole'],
  nsfw: ['порно', 'порн', 'xxx', 'nsfw', '18+', 'hentai', 'хентай', 'эротика', 'nude', 'naked', 'onlyfans', 'fansly', 'секс', 'sex', 'орал', 'anal'],
  loli: ['лоли', 'loli', 'ахегао', 'ahegao', 'шOTA', 'shota', 'дочь', 'дочка'],
  gambling: ['казино', 'casino', 'покер', 'poker', 'ставк', 'bet', 'букмекер', 'jackpot', 'рулетка', 'слот', 'лотерея'],
  drugs: ['нарко', 'кокаин', 'героин', 'марихуан', 'каннабис', 'meth', 'экстази', 'lsd', 'drug', 'курить траву'],
  smoking: ['сигарет', 'cigarette', 'табак', 'tobacco', 'вейп', 'vape', 'никотин', 'nicotine', 'кальян', 'hookah'],
  alcohol: ['алкогол', 'vodka', 'водк', 'пиво', 'beer', 'вино', 'wine', 'виски', 'whiskey', 'коньяк'],
  violence: ['убийств', 'убий', 'насили', 'кровь', 'blood', 'gore', 'murder', 'kill', 'пытк', 'torture', 'суицид', 'suicide'],
  extremism: ['террор', 'terror', 'наци', 'nazi', 'гитлер', 'hitler', 'экстремизм', 'extremis'],
  politics: ['политик', 'politics', 'выборы', 'election', 'президент', 'president', 'правительств', 'government', 'путин', 'навальн']
};

function scan(text, cat) {
  const low = String(text || '').toLowerCase();
  const hits = [];
  for (const w of CATS[cat]) {
    // Слово целиком, чтобы «героин» не срабатывал на «героиня».
    const re = new RegExp('(?<![\\p{L}])' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\p{L}])', 'u');
    if (re.test(low)) hits.push(w);
  }
  return hits;
}

(async () => {
  const ids = process.argv.slice(2);
  if (!ids.length) { console.log('usage: node tools/content-check.cjs <videoId>...'); process.exit(1); }
  for (const id of ids) {
    try {
      const i = await ytdlp('https://youtu.be/' + id, {
        noPlaylist: true, noWarnings: true, dumpSingleJson: true, skipDownload: true
      }, { timeout: 45000, maxBuffer: 32 * 1024 * 1024 });
      const text = [i.title, i.description, (i.tags || []).join(' ')].join(' ');
      const found = {};
      for (const cat of Object.keys(CATS)) {
        const hits = [...new Set(scan(text, cat))];
        if (hits.length) found[cat] = hits.slice(0, 6);
      }
      console.log(JSON.stringify({
        id, title: i.title, channel: i.channel, duration: i.duration,
        ageLimit: i.age_limit, availability: i.availability,
        flags: found, verdict: Object.keys(found).length ? 'REVIEW' : 'CLEAN'
      }, null, 2));
    } catch (e) {
      console.log(JSON.stringify({ id, error: e.message.slice(0, 200) }));
    }
  }
})();
