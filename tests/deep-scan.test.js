'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { scan, translit, mergeFlags, profanityHits, webSearch, sanitizeWeb, titleRelated } = require('../tools/deep-check.cjs');

test('profanity written in Latin transliteration is detected', () => {
  const heard = '... prosto zato shto ty tupoy, shu, maya mama raskazovala, suchka, ne khochi ...';
  const flags = scan(heard);
  assert.ok(flags.profanity, 'translit profanity must be flagged: ' + JSON.stringify(flags));
  assert.match(translit('suchka'), /сучка/);
});

test('ordinary anime/music text does not become a false positive', () => {
  assert.deepEqual(scan('Обычная музыка, танцы и магические эффекты'), {});
});

test('Russian profanity is still detected', () => {
  assert.ok(scan('какой-то пиздец творится').profanity);
});

test('multilingual profanity is detected without breaking clean music', () => {
  assert.ok(scan('what the hell, merde, scheiße').profanity);
  assert.deepEqual(scan('Lumos Lumos Anime Season 3 Music Video, magic and dance'), {});
});

test('single profanity in a transcript is demoted, not a reason to review', () => {
  // Точный паттерн из data/deep/i-mEnY9lxTs/result.json:
  // AI, интернет, метаданные и кадры были чистыми.
  const m = mergeFlags({
    audioFlags: { profanity: ['fuck', 'fucking'] },
    heardText: "Let's light it up, I'm gonna wake me up, hey, can you feel it"
  });
  assert.equal(m.verdict, 'CLEAN');
  assert.deepEqual(m.reasons, []);
  assert.equal(m.demoted.length, 1);
  assert.deepEqual(m.demoted[0].words, ['fuck', 'fucking']);
});

test('an AI flag that only repeats the words of the track does not block', () => {
  // ИИ читает тот же текст песни, поэтому его флаг — эхо расшифровки,
  // а не новый сигнал. Блокирует брань из метаданных, кадров или веба.
  const m = mergeFlags({
    audioFlags: { profanity: ['fuck'] },
    aiFlags: { profanity: [{ why: 'грубая брань' }] },
    heardText: 'fuck'
  });
  assert.equal(m.verdict, 'CLEAN');
  assert.ok(m.demoted.length >= 1);
});

test('the same misheard word repeated in a chorus is not repeated profanity', () => {
  // Реальный случай: Ylvis — The Fox. Whisper расслышал «what does the fox say?»
  // как «what does the fuck say?» в каждом припеве. Это одно и то же слово,
  // а не два разных, и без подтверждения трек не должен уходить в REVIEW.
  const heard = ('what does the fox say? ').repeat(14).replace(/fox/g, 'fuck');
  const m = mergeFlags({
    audioFlags: { profanity: ['fuck'] },
    heardText: heard
  });
  assert.ok(profanityHits(heard).length >= 4, 'слово повторяется');
  assert.equal(m.verdict, 'CLEAN');
  assert.deepEqual(m.reasons, []);
  assert.equal(m.demoted.length, 1);
});

test('severe profanity still blocks, ordinary swearing in a track does not', () => {
  // Слова трека не заблокируют канал: Twitch разрешает брань в песнях.
  // Блокирует только по-настоящему тяжёлое слово (оскорбление, оскорбление
  // по признаку) — его видно и в метаданных, и в кадрах.
  const repeated = mergeFlags({
    audioFlags: { profanity: ['fuck', 'shit'] },
    heardText: 'fuck this shit and fuck that'
  });
  assert.equal(repeated.verdict, 'CLEAN');
  assert.ok(profanityHits('fuck this shit and fuck that').length >= 3);

  const severe = mergeFlags({
    audioFlags: { profanity: ['пидор'] },
    heardText: 'он пидор'
  });
  assert.equal(severe.verdict, 'REVIEW');
});

test('profanity in metadata, web or frames is never demoted', () => {
  const meta = mergeFlags({ textFlags: { profanity: ['сука'] } });
  assert.equal(meta.verdict, 'REVIEW');

  const web = mergeFlags({ webFlags: { extremism: ['интернет: nazi'] } });
  assert.equal(web.verdict, 'REVIEW');

  const frames = mergeFlags({ frameFlags: { violence: [{ t: 12 }] } });
  assert.equal(frames.verdict, 'REVIEW');
  assert.match(frames.reasons.join(' '), /violence @ 12s/);
});

test('the words of a track never block the order', () => {
  // Реальный случай: аниме-опенинг, в расшифровке которого распознавание
  // речи услышало «kill». Это слова песни, а не происходящее в кадре.
  const m = mergeFlags({ audioFlags: { violence: ['кровь'] } });
  assert.equal(m.verdict, 'CLEAN');
  assert.equal(m.demoted.length, 1);
  assert.match(m.demoted[0].why, /песн/);
});

test('single weak word in metadata is demoted, not a reason to review', () => {
  // Реальный случай: у Skillet в автогенерации описания было «suicide»,
  // кадры и ИИ были чистыми — трек уходил в REVIEW ни за что.
  const m = mergeFlags({ textFlags: { violence: ['suicide'] } });
  assert.equal(m.verdict, 'CLEAN');
  assert.deepEqual(m.reasons, []);
  assert.equal(m.demoted.length, 1);
  assert.deepEqual(m.demoted[0].words, ['suicide']);

  const strong = mergeFlags({ textFlags: { violence: ['murder'] } });
  assert.equal(strong.verdict, 'REVIEW', 'сильные слова по-прежнему блокируют');

  const frames = mergeFlags({
    textFlags: { violence: ['suicide'] },
    frameFlags: { violence: [{ t: 12 }] }
  });
  assert.equal(frames.verdict, 'REVIEW', 'кадры подтвердили риск — блокируем');
});

test('lyrics lookup parses "Artist - Song" and rejects wrong text', async () => {
  const { titleCandidates, fetchLyrics } = require('../tools/deep-check.cjs');
  const meta = { title: 'Ylvis - The Fox (What Does The Fox Say?) [Official music video HD]', channel: 'TVNorge' };
  assert.deepEqual(titleCandidates(meta)[0], ['Ylvis', 'The Fox']);

  const original = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ lyrics: ('Dog goes woof, cat goes meow, what does the fox say? ').repeat(6) })
  });
  try {
    const l = await fetchLyrics(meta);
    assert.match(l, /fox say/);
  } finally { global.fetch = original; }
});

test('porn ad in Bing results does not flag a music video', async () => {
  const html = '<html><body>Newest Old Young Porn Videos (18+) | xHamster xhamster.com ' +
    'порно xxx advertisement sponsored</body></html>';
  const original = global.fetch;
  global.fetch = async () => ({ ok: true, text: async () => html });
  try {
    const found = await webSearch({ title: 'Tokyo Ghoul OP cover by Ai Mori', channel: 'АйMori' }, '');
    assert.deepEqual(found, [], 'xHamster ad must never become a flag');
  } finally {
    global.fetch = original;
  }
});

test('old cached reports are cleaned from porn-ad noise', () => {
  const old = {
    webFlags: { adult: ['интернет: 18+ — «xhamster.com Porn Videos (18+)»'] },
    web: [{ match: '18+', snippet: 'xhamster.com Porn Videos (18+)' }]
  };
  const clean = sanitizeWeb(old.webFlags, old.web);
  assert.deepEqual(clean.webFlags, {});
  assert.deepEqual(clean.web, []);
  const m = mergeFlags({ webFlags: clean.webFlags });
  assert.equal(m.verdict, 'CLEAN');
});

test('a risky snippet that really mentions the video still counts', async () => {
  const filler = 'x'.repeat(220);
  const html = `<html><body>${filler} Токийский Гуль порно скандал ` +
    'which is just filler for the search engine result page</body></html>';
  const original = global.fetch;
  global.fetch = async () => ({ ok: true, text: async () => html });
  try {
    const found = await webSearch({ title: 'Токийский Гуль OP', channel: 'АйMori' }, '');
    assert.ok(found.length, 'relevant risky snippet must still be found');
    assert.equal(found[0].cat, 'adult');
  } finally {
    global.fetch = original;
  }
});

test('japanese latin lyrics do not look like Russian profanity', () => {
  // Реальный случай: «Бригада, но это аниме опенинг». Whisper дал японский
  // текст латиницей, и слова sashia/shusei превращались в «сас» и «shit».
  const heard = 'Mosku ano kuraimati de ne no yume ga moeru Sashia cosmos mutera fi ' +
    'Aganeno yonana nai Shusei me o koi dai';
  assert.deepEqual(scan(heard), {}, 'японская расшифровка не должна давать мат');
  assert.deepEqual(profanityHits(heard), []);
});

test('latin profanity is still detected', () => {
  const flags = scan('what the fuck, this shit is bullshit');
  assert.ok(flags.profanity, 'английский мат должен ловиться');
  assert.ok(flags.profanity.includes('fuck'));
  assert.ok(flags.profanity.includes('shit'));
});

test('russian profanity is still detected with word endings', () => {
  assert.ok(scan('какой-то пиздец творится').profanity);
  assert.ok(scan('всё пиздец как есть').profanity.includes('пизд'));
  assert.ok(scan('ты сука').profanity.includes('сука'));
});

test('an unrelated wikipedia article does not send a track to review', () => {
  // Реальный случай: клип про Sonic попал в REVIEW из-за статьи
  // «The Order (white supremacist group)» — к ролику она отношения не имеет.
  assert.equal(titleRelated('The Order (white supremacist group)',
    'Eggman and Gerald Dance Off (Sonic Movie 3 Animation Parody)'), false);
  assert.equal(titleRelated('TVNorge', 'TVNorge'), true);
  assert.equal(titleRelated('Ylvis', 'Ylvis - The Fox (What Does The Fox Say?)'), true);
});

test('official song lyrics do not send the track to manual review', () => {
  // Реальный случай: Falling In Reverse — «Ronald». Текст песни содержит
  // «fucked up», «blood runs black» и т.п. Раньше слова из текста песни
  // считались метаданными и трек уходил на ручную проверку.
  const m = mergeFlags({
    lyricFlags: {
      profanity: ['fuck', 'shit', 'bitch'],
      adult: ['секс', 'sex'],
      violence: ['blood', 'kill']
    },
    isSong: true
  });
  assert.equal(m.verdict, 'CLEAN', 'текст песни — содержание трека, а не нарушение');
  assert.deepEqual(m.reasons, []);
  assert.equal(m.demoted.length, 3);
  for (const d of m.demoted) assert.match(d.why, /песн/);
});

test('profanity heard in a song is demoted even with several different words', () => {
  // Текст песни известен — значит брань в расшифровке принадлежит треку.
  const m = mergeFlags({
    audioFlags: { profanity: ['fuck', 'shit'] },
    heardText: 'what the fuck this shit',
    isSong: true
  });
  assert.equal(m.verdict, 'CLEAN');
  assert.equal(m.demoted.length, 1);
  assert.match(m.demoted[0].why, /песн/);
});

test('AI profanity flag on a song does not block the order', () => {
  // ИИ читает тот же текст песни, поэтому его флаг на profanity — это
  // эхо текста трека, а не новый сигнал.
  const m = mergeFlags({
    audioFlags: { profanity: ['fuck'] },
    aiFlags: { profanity: [{ why: 'мат в тексте песни' }] },
    heardText: 'fuck this',
    isSong: true
  });
  assert.equal(m.verdict, 'CLEAN');
  assert.ok(m.demoted.length >= 1);
});

test('several swear words in a track do not block the order', () => {
  const m = mergeFlags({
    audioFlags: { profanity: ['fuck', 'shit'] },
    heardText: 'what the fuck this shit'
  });
  assert.equal(m.verdict, 'CLEAN', 'слова трека канал не заблокируют');
});

test('extremism in song lyrics still requires review', () => {
  const m = mergeFlags({ lyricFlags: { extremism: ['террор'] }, isSong: true });
  assert.equal(m.verdict, 'REVIEW');
  assert.match(m.reasons.join(' '), /extremism/);
});

test('lyrics do not hide a real violation found in frames', () => {
  const m = mergeFlags({
    lyricFlags: { violence: ['kill'] },
    frameFlags: { violence: [{ t: 33 }] },
    isSong: true
  });
  assert.equal(m.verdict, 'REVIEW', 'кадры подтвердили насилие — блокируем');
});

test('lyrics published in the description are not treated as metadata', () => {
  // Реальный случай: Falling In Reverse — «Ronald». В описании клипа целиком
  // лежит текст песни («Lyrics\n\nOnce upon a time…»), и слова из него
  // считались метаданными — трек уходил на ручную проверку.
  const { splitLyrics } = require('../tools/deep-check.cjs');
  const desc = 'Order, stream & download: https://example.com\n\n' +
    'Lyrics\n\nOnce upon a time, everything was alright\n' +
    'The world is a fucked up place sometimes\nMy blood runs black\n\n' +
    'FOLLOW FALLING IN REVERSE\n▶ Store: https://example.com/store';
  const split = splitLyrics(desc);
  assert.match(split.lyrics, /fucked up/);
  assert.doesNotMatch(split.head, /fucked up/);
  assert.doesNotMatch(split.lyrics, /FOLLOW FALLING IN REVERSE/);

  const m = mergeFlags({
    textFlags: scan(split.head),
    lyricFlags: scan(split.lyrics),
    isSong: true
  });
  assert.equal(m.verdict, 'CLEAN');
});

test('a description without a lyrics block stays metadata', () => {
  const { splitLyrics } = require('../tools/deep-check.cjs');
  const desc = 'Официальное видео. В описании: 18+ explicit only.';
  const split = splitLyrics(desc);
  assert.equal(split.lyrics, '');
  assert.match(split.head, /18\+/);
});

test('anime violence in frames is not a channel violation', () => {
  // Реальный случай: «Solo Leveling - Opening», «AMV Аниме клип» и подобные.
  // Облако видело рисованную кровь и требовало ручной проверки обычного клипа.
  const m = mergeFlags({
    frameFlags: { violence: [{ t: 50, why: 'кровь, раны, мёртвый или раненый персонаж' }] },
    context: { title: 'Solo Leveling - Opening (HD)', description: '' }
  });
  assert.equal(m.verdict, 'CLEAN');
  assert.equal(m.demoted.length, 1);
  assert.match(m.demoted[0].why, /аниме|рисован/);
});

test('real gore in a video is still a violation', () => {
  const m = mergeFlags({
    frameFlags: { violence: [{ t: 50, why: 'расчленение, внутренности на земле' }] },
    context: { title: 'Ролик', description: '' }
  });
  assert.equal(m.verdict, 'REVIEW');
});

test('explicit nudity in a music video is still a violation', () => {
  const m = mergeFlags({
    frameFlags: { adult: [{ t: 13, why: 'нагота, цензура груди' }] },
    context: { title: 'TOMMY CASH - XXXL (Official Video)', description: '' }
  });
  assert.equal(m.verdict, 'REVIEW');
});

test('anime fanservice without explicit scene is demoted', () => {
  const m = mergeFlags({
    frameFlags: { adult: [{ t: 63, why: 'девушка в нижнем белье' }] },
    context: { title: 'Проект воспитания девочек-волшебниц AMV', description: '' }
  });
  assert.equal(m.verdict, 'CLEAN');
  assert.equal(m.demoted.length, 1);
});

test('loli content in anime is not demoted', () => {
  const m = mergeFlags({
    frameFlags: { adult: [{ t: 63, why: 'лоли, детская нагота' }] },
    context: { title: 'Аниме AMV', description: '' }
  });
  assert.equal(m.verdict, 'REVIEW');
});
