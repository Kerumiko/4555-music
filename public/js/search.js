/* 4555 — отдельный поиск людей и каналов. */
'use strict';

initNickSearch();

const sq = new URLSearchParams(location.search);
const initial = String(sq.get('q') || '').trim();
if (initial.length >= 2) {
  const input = $('#findName');
  input.value = initial.slice(0, 40);
  input.dispatchEvent(new Event('input'));
}
