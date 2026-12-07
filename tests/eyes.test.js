// «Глаза и уши»: тесты без сети.
//
// Сетевую часть (Википедия) тестировать нельзя — тест не должен падать, когда
// у Википедии техработы. Поэтому проверяем локальный слой: риск-маркеры по
// тексту трека и по сообщениям чата, плюс фильтр «это не артист, а служебный
// канал YouTube».
const test = require('node:test');
const assert = require('node:assert');
const eyes = require('../lib/eyes');

test('чистый трек не даёт риска', () => {
  const r = eyes.look({ title: 'Rick Astley - Never Gonna Give You Up', author: 'Rick Astley' });
  assert.equal(r.score, 0);
  assert.deepEqual(r.hits, []);
});

test('взрослый контент в названии ловится', () => {
  const r = eyes.look({ title: 'porn mix 18+' });
  assert.ok(r.score >= 3, `score=${r.score}`);
  assert.ok(r.hits.some(h => h.why === 'взрослый контент'));
});

test('кириллица: «порно» в названии ловится', () => {
  // Регрессия: \b в JS не работает с кириллицей, поэтому границы заданы явно.
  const r = eyes.look({ title: 'Порно видео для взрослых' });
  assert.ok(r.score >= 3, `score=${r.score}`);
});

test('пиратский полный фильм помечается', () => {
  const r = eyes.look({ title: 'Full movie HD бесплатно' });
  assert.ok(r.hits.some(h => h.why === 'риск авторских прав'));
});

test('описание и теги тоже просматриваются', () => {
  const r = eyes.look({ title: 'song', description: 'explicit lyrics inside' });
  assert.ok(r.score >= 3, `score=${r.score}`);
});

test('одна причина не дублируется в отчёте', () => {
  // «porn» и «18+» — две разные регулярки, но причина у них одна.
  // Владельцу нужен список причин, а не счётчик совпадений.
  const r = eyes.look({ title: 'Hot porn compilation 18+' });
  const whys = r.hits.map(h => h.why);
  assert.equal(new Set(whys).size, whys.length, `дубли: ${whys.join(', ')}`);
});

test('чат: явная ненависть срабатывает, обычная болтовня — нет', () => {
  assert.ok(eyes.hear('ты нацист').score >= 3);
  assert.equal(eyes.hear('закажи мне трек пожалуйста').score, 0);
  assert.equal(eyes.hear('привет как дела').score, 0);
});

test('без автора не ходим в интернет', async () => {
  const r = await eyes.inspect({ title: 'track', author: '' });
  assert.equal(r.sources.filter(s => s.startsWith('wikipedia')).length, 0);
});

test('служебные каналы YouTube не считаются артистами', async () => {
  // «Release - Topic» — авто-канал, по нему в Википедии нашлась бы статья
  // «Release» и принесла бы риск из ниоткуда.
  for (const author of ['Release - Topic', 'Various Artists', 'Unknown Artist']) {
    const r = await eyes.inspect({ title: 'x', author });
    assert.equal(r.sources.filter(s => s.startsWith('wikipedia')).length, 0,
      `«${author}» не должен идти в Википедию`);
  }
});
