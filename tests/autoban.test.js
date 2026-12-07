// Авто-правила модерации: то, что стример не успел внести в свои списки.
// Правила намеренно консервативны — цена ложного срабатывания выше, чем
// цена пропуска, поэтому тест фиксирует и «ловит», и «не трогает лишнее».
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'lib', 'queue.js'), 'utf8');
const BODY = SRC.match(/const AUTO_BAN = \[([\s\S]*?)\n\];/)[1];
// eslint-disable-next-line no-eval
const AUTO_BAN = eval('const AUTO_BAN = [' + BODY + '\n]; AUTO_BAN');
const HARD = (SRC.match(/const AUTO_HARD = new Set\(\[([\s\S]*?)\]\)/) || [, ''])[1];

const hit = text => AUTO_BAN.find(([re]) => re.test(text)) || null;

test('авто-правила ловят явно запрещённое', () => {
  const must = [
    'ASMR porn compilation',
    'Порно видео 18+',
    'Pornhub top 10 music',
    'Gore compilation',
    'Free Nitro giveaway',
    'kill all jews song',
    'Нацистский гимн ремикс',
    'Ты пидор и хохол',
    'всех убить кто слушает',
    'Голые девушки на пляже'
  ];
  for (const t of must) assert.ok(hit(t), `должно срабатывать: ${t}`);
});

test('авто-правила не трогают обычную музыку', () => {
  const clean = [
    'Rick Astley - Never Gonna Give You Up',
    'Nirvana - Smells Like Teen Spirit',
    'Best music 2024',
    'Lofi hip hop radio',
    'Minecraft speedrun world record',
    'Happy hardcore mix',
    'Спокойная музыка для сна',
    'Мой друг пидорнул случайно',   // подстрока внутри слова — не оскорбление
    'Death metal compilation'      // «death» не путаем с gore
  ];
  for (const t of clean) assert.equal(hit(t), null, `не должно срабатывать: ${t}`);
});

test('жёсткими считаются только adult и шок-контент', () => {
  const soft = ['Free Nitro giveaway', 'kill all jews song', 'Нацистский гимн ремикс'];
  for (const t of soft) {
    const r = hit(t);
    assert.ok(r, `должно ловиться: ${t}`);
    assert.ok(!HARD.includes(r[1]), `должно быть мягким (на проверку), а не сниматься: ${t}`);
  }
  assert.ok(HARD.includes('взрослый контент в названии'));
  assert.ok(HARD.includes('жестокий/шокирующий контент'));
});

test('правила работают на кириллице без \\b', () => {
  // Классическая ловушка JS: \b не работает с кириллицей, и «\bпорно\b»
  // не срабатывает в «Порно видео». Проверяем именно этот случай.
  assert.ok(hit('Порно видео'));
  assert.ok(hit('порнография'));
  assert.equal(hit('беспорно хороший трек'), null);
});
