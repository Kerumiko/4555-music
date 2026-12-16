// Публичный каталог магазина 4555. Один источник правды для API и UI:
// что бесплатно, что можно подключить, и какая рамка принадлежит Еноту.
'use strict';

const { BUILTIN } = require('./player-frame.cjs');

const ITEMS = Object.freeze([
  { id: 'rating', kind: 'widget', name: 'Рейтинг заказов', free: true,
    desc: 'Топ заказов, обновляется раз в 5 секунд.', link: '/widget/rating' },
  { id: 'enot', kind: 'frame', name: 'Енот', free: true, exclusive: true,
    owner: 'enenot_', image: BUILTIN.enot,
    desc: 'Уникальная рамка канала enenot_.' },
  { id: 'enotNewYear', kind: 'frame', name: 'Енот: Новый год', free: true, exclusive: true,
    owner: 'enenot_', image: BUILTIN.enotNewYear,
    desc: 'Новогодняя рамка с енотом в Santa-шапке — только для канала enenot_.' },
  { id: 'neon', kind: 'frame', name: 'Неон', free: true, image: BUILTIN.neon,
    desc: 'Бесплатная рамка для любого канала.' },
  { id: 'gold', kind: 'frame', name: 'Золото', free: true, image: BUILTIN.gold,
    desc: 'Бесплатная рамка для любого канала.' },
  { id: 'ice', kind: 'frame', name: 'Лёд', free: true, image: BUILTIN.ice,
    desc: 'Бесплатная рамка для любого канала.' },
  { id: 'fantasy', kind: 'frame', name: 'Фэнтези', free: true, image: BUILTIN.fantasy,
    desc: 'Бесплатная рамка в духе средневековой книги: щит, лавровые ветви и раскрытая книга.' },
  { id: 'none', kind: 'frame', name: 'Без рамки', free: true, image: '',
    desc: 'Чистое видео без обрамления.' }
]);

const BY_ID = new Map(ITEMS.map(x => [x.id, x]));

function byId(id) { return BY_ID.get(String(id || '')) || null; }
function ids() { return ITEMS.map(x => x.id); }

// Енот-рамка доступна только владельцу канала enenot_.
function canUse(id, user) {
  const item = byId(id);
  if (!item) return false;
  if (!item.exclusive) return true;
  const names = [user && user.username, user && user.lower, user && user.twitchLogin]
    .filter(Boolean).map(x => String(x).trim().toLowerCase());
  return names.includes(String(item.owner || '').toLowerCase());
}

function publicList() {
  // Пока весь каталог — инструменты стримеров. Зрительские функции будут
  // отдельной категорией, когда появятся.
  return ITEMS.map(x => ({ ...x, audience: 'streamer' }));
}

module.exports = { ITEMS, byId, ids, canUse, publicList };
