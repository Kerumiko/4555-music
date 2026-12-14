'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { musicProfile, audioProfile, checkPlan, parseTitle } = require('../tools/deep-profile.cjs');

test('a normal music video is parsed as a song with lyrics and ears', () => {
  const p = musicProfile({
    title: 'Artist - Song Name (Official Video)',
    channel: 'Artist',
    categories: ['Music'],
    tags: ['music', 'pop', 'official video'],
    duration: 214,
    description: 'Official video'
  });
  assert.equal(p.isMusic, true, JSON.stringify(p));
  assert.equal(p.kind, 'song');
  assert.equal(p.needsLyrics, true);
  assert.equal(p.needsEars, true);
  assert.equal(p.artist, 'Artist');
  assert.equal(p.track, 'Song Name');
});

test('an instrumental does not need lyrics or voice checks', () => {
  const p = musicProfile({
    title: 'Some Track (Instrumental)',
    channel: 'Composer - Topic',
    categories: ['Music'],
    duration: 180
  });
  assert.equal(p.isMusic, true);
  assert.equal(p.kind, 'instrumental');
  assert.equal(p.needsLyrics, false);
  assert.equal(p.needsEars, false);
  assert.equal(checkPlan(p).ears, false);
  assert.equal(checkPlan(p).lyrics, false);
});

test('a podcast is not treated as music', () => {
  const p = musicProfile({
    title: 'Podcast #42 — разговор про музыку',
    channel: 'Talk Channel',
    description: 'Интервью с музыкантом',
    duration: 3600
  });
  assert.equal(p.isMusic, false);
  assert.ok(['podcast', 'talk'].includes(p.kind));
  assert.equal(p.needsLyrics, false);
  assert.equal(checkPlan(p).lyrics, false);
});

test('official audio is recognised as a static-visual track', () => {
  const p = musicProfile({
    title: 'Artist - Track (Official Audio)',
    channel: 'Artist - Topic',
    categories: ['Music'],
    duration: 200
  });
  assert.equal(p.isMusic, true);
  assert.equal(p.staticVisual, true);
});

test('a sing-along description does not turn an official video into karaoke', () => {
  const p = musicProfile({
    title: 'Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)',
    channel: 'Rick Astley',
    categories: ['Music'],
    tags: ['rick astley', 'never gonna give you up lyrics'],
    description: 'The official video. Sing along with the lyrics and follow the playlist.',
    duration: 213
  });
  assert.equal(p.isMusic, true);
  assert.equal(p.kind, 'song');
  assert.equal(p.needsLyrics, true);
  assert.equal(p.needsEars, true);
});

test('audio profile separates vocals from an instrumental / silence', () => {
  const song = audioProfile(
    'we were dancing in the moonlight all night long and every little star was singing our favorite song again and again until the morning came',
    45, { kind: 'song' });
  assert.equal(song.hasVocals, true);
  assert.equal(song.trustTranscript, true);

  const quiet = audioProfile('', 45, { kind: 'song' });
  assert.equal(quiet.hasVocals, false);
  assert.equal(quiet.trustTranscript, false);

  const inst = audioProfile('la la la', 45, { kind: 'instrumental' });
  assert.equal(inst.hasVocals, false);
  assert.equal(inst.instrumental, true);
});

test('title parser keeps artist and track but drops bracketed markers', () => {
  assert.deepEqual(parseTitle('A - B (Official Video)'), { artist: 'A', track: 'B' });
  assert.deepEqual(parseTitle('Just A Song'), { artist: '', track: 'Just A Song' });
});

test('learning remembers channel outcomes and human corrections', () => {
  const file = path.join(os.tmpdir(), `deep-learn-${process.pid}-${Date.now()}.json`);
  process.env.DEEP_LEARN_FILE = file;
  delete require.cache[require.resolve('../tools/deep-learn.cjs')];
  const learn = require('../tools/deep-learn.cjs');
  try {
    const profile = { kind: 'song', isMusic: true };
    learn.record({ youtubeId: 'aaa', channel: 'Artist - Topic', profile, verdict: 'FLAGGED', reasons: ['profanity: bad'] });
    let trust = learn.trustOf('Artist');
    assert.equal(trust.level, 'new');

    const n = learn.applyFeedback([
      { key: 'f1', youtubeId: 'aaa', channel: 'Artist', action: 'approve', previous: 'flagged', at: 1 }
    ]);
    assert.equal(n, 1);
    assert.equal(learn.stats().totals.falseAlarm, 1);
    // Повторная доставка того же решения не должна считаться дважды.
    assert.equal(learn.applyFeedback([
      { key: 'f1', youtubeId: 'aaa', channel: 'Artist', action: 'approve', previous: 'flagged', at: 1 }
    ]), 0);

    for (let i = 0; i < 6; i++) {
      learn.record({ youtubeId: 'ok' + i, channel: 'Artist', profile, verdict: 'CLEAN', reasons: [] });
    }
    trust = learn.trustOf('Artist');
    assert.ok(trust.score > 0);
    assert.equal(trust.level, 'high');
    assert.equal(trust.skipWeb, true);
    assert.equal(learn.stats().videos, 7);
  } finally {
    delete process.env.DEEP_LEARN_FILE;
    delete require.cache[require.resolve('../tools/deep-learn.cjs')];
    try { fs.rmSync(file, { force: true }); } catch {}
  }
});
