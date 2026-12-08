const test = require('node:test');
const assert = require('node:assert');
const { resolvePublicUrl } = require('../lib/public-url.cjs');

test('адрес workers.dev заменяется адресом Render', () => {
  const url = resolvePublicUrl({
    PUBLIC_URL: 'https://my-site.erikassov00.workers.dev',
    RENDER_EXTERNAL_URL: 'https://four555-music.onrender.com'
  }, 3000);
  assert.equal(url, 'https://four555-music.onrender.com');
});

test('свой домен имеет приоритет над адресом Render', () => {
  const url = resolvePublicUrl({
    PUBLIC_URL: 'https://4555.example.ru',
    RENDER_EXTERNAL_URL: 'https://four555-music.onrender.com'
  }, 3000);
  assert.equal(url, 'https://4555.example.ru');
});

test('без RENDER_EXTERNAL_URL остаётся заданный адрес', () => {
  const url = resolvePublicUrl({ PUBLIC_URL: 'https://a.workers.dev' }, 3000);
  assert.equal(url, 'https://a.workers.dev');
});

test('пустой PUBLIC_URL на Render даёт адрес Render', () => {
  const url = resolvePublicUrl({ RENDER_EXTERNAL_URL: 'https://x.onrender.com' }, 3000);
  assert.equal(url, 'https://x.onrender.com');
});

test('локально без переменных — localhost', () => {
  assert.equal(resolvePublicUrl({}, 3000), 'http://localhost:3000');
});

test('хвостовой слэш убирается', () => {
  assert.equal(resolvePublicUrl({ PUBLIC_URL: 'https://a.example.ru/' }, 3000), 'https://a.example.ru');
});
