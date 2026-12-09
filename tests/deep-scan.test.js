'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { scan, translit, mergeFlags, profanityHits } = require('../tools/deep-check.cjs');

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
