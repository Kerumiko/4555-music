// Категории глубокой проверки и их названия. Один список на сервер,
// агента и панель — чтобы баны и галочки не разъезжались.
'use strict';

const CATEGORIES = Object.freeze([
  'adult', 'violence', 'smoking', 'alcohol', 'drugs', 'gambling',
  'politics', 'extremism', 'profanity', 'hate'
]);

const LABELS = Object.freeze({
  adult: '18+ / сексуальный контент',
  violence: 'Насилие и кровь',
  smoking: 'Курение и вейпы',
  alcohol: 'Алкоголь',
  drugs: 'Наркотики',
  gambling: 'Казино и ставки',
  politics: 'Политика',
  extremism: 'Экстремизм',
  profanity: 'Грубая брань',
  hate: 'Оскорбления и ненависть'
});

function normalizeDisabled(raw) {
  if (Array.isArray(raw)) raw = raw.join(',');
  const parts = String(raw || '').toLowerCase().split(/[\s,;]+/).filter(Boolean);
  return [...new Set(parts.filter(c => CATEGORIES.includes(c)))].slice(0, CATEGORIES.length);
}

function categoryOf(reason) {
  const m = /^([a-z]+)/i.exec(String(reason || ''));
  return m ? m[1].toLowerCase() : '';
}

function filterReasons(reasons, disabled = []) {
  const off = new Set(normalizeDisabled(disabled));
  if (!off.size) return Array.isArray(reasons) ? reasons : [];
  return (Array.isArray(reasons) ? reasons : []).filter(r => !off.has(categoryOf(r)));
}

module.exports = { CATEGORIES, LABELS, normalizeDisabled, categoryOf, filterReasons };
