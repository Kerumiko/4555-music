'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { scan, translit, mergeFlags, profanityHits, webSearch, sanitizeWeb } = require('../tools/deep-check.cjs');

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

test('AI-confirmed profanity still blocks', () => {
  const m = mergeFlags({
    audioFlags: { profanity: ['fuck'] },
    aiFlags: { profanity: [{ why: 'грубая брань' }] },
    heardText: 'fuck'
  });
  assert.equal(m.verdict, 'REVIEW');
  assert.match(m.reasons.join(' '), /profanity/);
  assert.equal(m.demoted.length, 0);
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

test('repeated or severe profanity still blocks', () => {
  const repeated = mergeFlags({
    audioFlags: { profanity: ['fuck', 'shit'] },
    heardText: 'fuck this shit and fuck that'
  });
  assert.equal(repeated.verdict, 'REVIEW');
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

test('non-profanity audio flags are not demoted', () => {
  const m = mergeFlags({ audioFlags: { violence: ['кровь'] } });
  assert.equal(m.verdict, 'REVIEW');
  assert.deepEqual(m.demoted, []);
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
