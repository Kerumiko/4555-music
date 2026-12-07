// Принудительная перепроверка трека по youtubeId.
const KEY = 'nLvH3dADoIsDW0U_hSPgQt0MyOEmPFWS';
const BASE = 'https://my-site.erikassov00.workers.dev';
const VID = process.argv[2] || 'tLogrZi0P4w';

(async () => {
  const h = { 'x-bot-key': KEY, 'content-type': 'application/json' };
  const r = await fetch(BASE + '/api/deep/recheck', {
    method: 'POST', headers: h, body: JSON.stringify({ youtubeId: VID })
  });
  console.log('recheck', r.status, await r.text());
  const p = await (await fetch(BASE + '/api/player/state?key=8a4bd71b9aa024f4f6f041084d12699b3487')).json();
  console.log('player', JSON.stringify({ now: p.now && p.now.youtubeId, verdict: p.verdict }));
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
