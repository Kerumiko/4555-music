'use strict';
// Генерация обязательных PNG-материалов дляExpansion Twitch panel.
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const OUT = path.join(__dirname, '..', 'public', 'ext', 'assets');
fs.mkdirSync(OUT, { recursive: true });

const bg = '#0e0b17';
const purple = '#7b5cff';
const gold = '#ffd76a';

const svg = (w, h, body) =>
  Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#8a6bff"/><stop offset="1" stop-color="#4b2fd6"/>
  </linearGradient></defs>
  <rect width="100%" height="100%" fill="${bg}"/>
  ${body}
</svg>`);

const logoBody = (w, h) => `
  <rect x="6%" y="6%" width="88%" height="88%" rx="22%" fill="url(#g)"/>
  <text x="50%" y="58%" font-family="Arial,sans-serif" font-size="${Math.round(w * 0.3)}" font-weight="bold" fill="#fff" text-anchor="middle">4555</text>
  <circle cx="${w * 0.5}" cy="${h * 0.23}" r="${w * 0.05}" fill="${gold}"/>`;

const recBody = `
  <rect x="0" y="0" width="100%" height="8" fill="url(#g)"/>
  <text x="24" y="58" font-family="Arial,sans-serif" font-size="30" font-weight="bold" fill="#fff">4555</text>
  <text x="24" y="92" font-family="Arial,sans-serif" font-size="20" fill="#c9c2e8">ORDER RATING</text>
  <rect x="24" y="118" width="252" height="54" rx="10" fill="#1b1630"/>
  <circle cx="50" cy="145" r="13" fill="${gold}"/>
  <rect x="72" y="134" width="110" height="9" rx="4" fill="#8f86b8"/>
  <rect x="72" y="150" width="70" height="6" rx="3" fill="#5c557d"/>
  <text x="244" y="150" font-family="Arial,sans-serif" font-size="13" fill="#8a6bff" text-anchor="end">12</text>`;

const shotRows = [1, 2, 3, 4, 5].map((i, n) => {
  const y = 250 + n * 92;
  return `<rect x="80" y="${y}" width="864" height="74" rx="12" fill="#1b1630"/>
    <circle cx="126" cy="${y + 37}" r="22" fill="${n < 3 ? gold : '#2b2545'}"/>
    <text x="126" y="${y + 44}" font-family="Arial,sans-serif" font-size="18" font-weight="bold" fill="${n < 3 ? '#2a1b00' : '#b9b1d8'}" text-anchor="middle">${i}</text>
    <rect x="166" y="${y + 22}" width="230" height="12" rx="5" fill="#b9b1d8"/>
    <rect x="166" y="${y + 43}" width="150" height="8" rx="4" fill="#6e6691"/>
    <text x="910" y="${y + 44}" font-family="Arial,sans-serif" font-size="20" fill="#8a6bff" text-anchor="end">${40 - n * 6}</text>`;
}).join('');

const shotBody = `
  <rect x="0" y="0" width="100%" height="8" fill="url(#g)"/>
  <text x="80" y="90" font-family="Arial,sans-serif" font-size="40" font-weight="bold" fill="#fff">4555 Order rating</text>
  <text x="80" y="130" font-family="Arial,sans-serif" font-size="22" fill="#a89fd0">Live leaderboard in your stream panel</text>
  <rect x="80" y="170" width="864" height="60" rx="12" fill="#241d40"/>
  <text x="110" y="210" font-family="Arial,sans-serif" font-size="20" fill="#fff">TOP ORDERS</text>
  <text x="900" y="210" font-family="Arial,sans-serif" font-size="16" fill="#8a6bff" text-anchor="end">updated 5s</text>
  ${shotRows}`;

(async () => {
  const jobs = [
    ['logo.png', 100, 100, logoBody(100, 100)],
    ['icon.png', 24, 24, logoBody(24, 24)],
    ['recommendation.png', 300, 200, recBody],
    ['screenshot.png', 1024, 768, shotBody]
  ];
  for (const [name, w, h, body] of jobs) {
    await sharp(svg(w, h, body)).png().toFile(path.join(OUT, name));
    console.log(name, w + 'x' + h);
  }
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
