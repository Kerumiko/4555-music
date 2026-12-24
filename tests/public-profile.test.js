'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function freePort() {
  const net = require('node:net');
  return new Promise(resolve => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function boot(t, seed) {
  const port = await freePort();
  const stateFile = path.join(os.tmpdir(), `prof-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  if (seed) fs.writeFileSync(stateFile, JSON.stringify({ ...seed, _meta: { savedAt: Date.now() } }));
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), PUBLIC_URL: base,
      STATE_URL: '', STATE_KEY: '', STATE_NS: '', STATE_FILE: stateFile,
      USE_LOCAL_STATE: '1', DISABLE_TWITCH: '1', DISABLE_INSTANCE_GUARD: '1',
      SKIP_YTDLP: '1', OWNER_USERNAME: 'owner_test',
      BOT_PASSWORD: 'p', BOT_KEY: 'k'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  t.after(() => {
    try { child.kill('SIGKILL'); } catch {}
    try { fs.unlinkSync(stateFile); } catch {}
    try { fs.unlinkSync(stateFile + '.sessions.json'); } catch {}
  });

  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/api/health')).ok) { ready = true; break; } } catch {}
    await sleep(150);
  }
  assert.equal(ready, true, 'сервер должен подняться: ' + log.slice(-500));
  return { base, stateFile, child };
}

test('роль при регистрации и публичный профиль работают без публичных заказов', async t => {
  const { base } = await boot(t);
  const register = async (username, accountType) => {
    const r = await fetch(base + '/api/auth/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password: 'pass12345', accountType })
    });
    assert.equal(r.status, 200);
    const cookie = (r.headers.getSetCookie?.() || []).join(';').match(/sid=[^;]+/)[0];
    const me = await (await fetch(base + '/api/auth/me', { headers: { cookie } })).json();
    return { cookie, user: me.user };
  };

  const s = await register('prof_streamer', 'streamer');
  assert.equal(s.user.accountType, 'streamer');
  const v = await register('prof_viewer', 'viewer');
  assert.equal(v.user.accountType, 'viewer');

  const page = await fetch(base + '/p/prof_streamer');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /profile\.js/);
  assert.ok(!html.includes('__ASSET_VERSION__'), 'версия ассетов должна быть подставлена');

  const pubProf = await (await fetch(base + '/api/public/profile/prof_viewer')).json();
  assert.equal(pubProf.username, 'prof_viewer');
  assert.equal(pubProf.accountType, 'viewer');
  assert.ok(Array.isArray(pubProf.requesters));
  assert.ok(Array.isArray(pubProf.tracks));
  assert.ok(Array.isArray(pubProf.spenders));

  // Публичные заказы у нового пользователя выключены по умолчанию, но
  // рейтинг и профиль всё равно должны быть доступны.
  const board = await fetch(base + '/api/public/leaderboard/prof_streamer');
  assert.equal(board.status, 200);
  const b = await board.json();
  assert.ok(Array.isArray(b.tracks));

  // Из рейтинга должен быть переход на публичный профиль.
  const orderJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'order.js'), 'utf8');
  assert.match(orderJs, /href="\/p\/\$\{encodeURIComponent\(name\)\}"/,
    'leaderboard rows must link to public profiles');
});

test('старые аккаунты получают роль по подключённому каналу', async t => {
  const seed = {
    users: {
      users: [
        { id: 'old_streamer', username: 'old_streamer', lower: 'old_streamer', role: 'user', provider: 'twitch', createdAt: 1 },
        { id: 'old_viewer', username: 'old_viewer', lower: 'old_viewer', role: 'user', provider: 'local', createdAt: 1 }
      ],
      sessions: []
    },
    userSettings: { old_streamer: { twitch: { broadcasterId: '42', login: 'old_streamer' } } }
  };
  const { base, stateFile } = await boot(t, seed);
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const byId = Object.fromEntries((saved.users.users || []).map(u => [u.id, u]));
  assert.equal(byId.old_streamer.accountType, 'streamer');
  assert.equal(byId.old_viewer.accountType, 'viewer');

  const p = await (await fetch(base + '/api/public/profile/old_streamer')).json();
  assert.equal(p.accountType, 'streamer');
  assert.equal(p.channel, 'old_streamer');
});

test('зритель без аккаунта находится по Twitch-нику из заказов', async t => {
  const seed = {
    queues: {
      owner: { items: [
        { id: 'a', requester: 'Тётя_Мотя', twitchId: '555', twitchLogin: 'tetia_motia',
          youtubeId: 'aaaaaaaaaaa', title: 'Трек 1', status: 'done', via: 'twitch', paid: 0 }
      ] }
    }
  };
  const { base } = await boot(t, seed);
  const r = await fetch(base + '/api/public/profile/' + encodeURIComponent('тётя_мотя'));
  assert.equal(r.status, 200);
  const p = await r.json();
  assert.equal(p.accountType, 'viewer');
  assert.equal(p.username, 'Тётя_Мотя');
  assert.equal(p.total, 1);
  assert.equal(p.tracks[0].title, 'Трек 1');
  // Twitch-личность сохранена даже без регистрации: по логину и id находится
  // тот же зритель, а баллы считаются по стоимости награды канала.
  assert.equal(p.twitchLogin, 'tetia_motia');
  assert.ok(p.points >= 100, 'выкуп за баллы Twitch идёт в рейтинг зрителя');
  for (const nick of ['tetia_motia', '555']) {
    const byTwitch = await (await fetch(base + '/api/public/profile/' + encodeURIComponent(nick))).json();
    assert.equal(byTwitch.username, 'Тётя_Мотя');
    assert.equal(byTwitch.total, 1);
  }

  const missing = await fetch(base + '/api/public/profile/nobody_here');
  assert.equal(missing.status, 404);
});

test('поиск по нику, магазин и история заказов Twitch связаны', async t => {
  const salt = '0123456789abcdef0123456789abcdef';
  const passHash = 'scrypt$' + salt + '$' + crypto.scryptSync('pass12345', salt, 64).toString('hex');
  const seed = {
    users: { users: [
      { id: 'dem_id', username: 'demonesa_site', lower: 'demonesa_site', role: 'user', provider: 'twitch',
        accountType: 'viewer', twitchId: '777', twitchLogin: 'demonesa_fox', passHash, createdAt: 1 },
      { id: 'enot_id', username: 'enenot_', lower: 'enenot_', role: 'user', provider: 'twitch',
        accountType: 'streamer', twitchId: '42', twitchLogin: 'enenot_', passHash, createdAt: 1 }
    ], sessions: [] },
    userSettings: { enot_id: { twitch: { login: 'enenot_', broadcasterId: '42' }, publicOrders: true, rewardCost: 50 } },
    queues: { enot_id: { items: [
      { id: 'tw1', requester: 'Demonesa_Fox', userId: 'ch:enot_id:twitch:777', youtubeId: 'aaaaaaaaaaa',
        title: 'Песня с канала Енота', status: 'done', via: 'twitch', paid: 0, createdAt: 1000 },
      { id: 'web1', requester: 'Another', userId: 'ch:enot_id:twitch:999', youtubeId: 'bbbbbbbbbbb',
        title: 'Чужой заказ', status: 'done', via: 'web', createdAt: 900 }
    ] } }
  };
  const { base } = await boot(t, seed);

  // Поиск находит и канал, и зрителя по текущему Twitch-логину.
  const s1 = await (await fetch(base + '/api/public/search?q=dem')).json();
  assert.ok([...s1.channels, ...s1.viewers].some(x => x.name.toLowerCase() === 'demonesa_fox'));
  const s2 = await (await fetch(base + '/api/public/search?q=enen')).json();
  const enotHit = s2.channels.find(x => x.name === 'enenot_');
  assert.ok(enotHit, 'канал enenot_ должен быть в группе Каналы, а не отфильтрован дедупликацией');
  assert.equal(typeof enotHit.cost, 'number', 'у канала в поиске должна быть цена заказа');

  // Профиль по логину Twitch показывает, кому зритель заказывал.
  const prof = await (await fetch(base + '/api/public/profile/demonesa_fox')).json();
  assert.equal(prof.accountType, 'viewer');
  assert.equal(prof.to[0].name, 'enenot_');
  assert.equal(prof.to[0].orders, 1);

  // Выкуп с аккаунта Demonesa на канале Енота находится в кабинете по twitchId.
  const login = await fetch(base + '/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'demonesa_site', password: 'pass12345' })
  });
  assert.equal(login.status, 200);
  const cookie = (login.headers.getSetCookie?.() || []).join(';').match(/sid=[^;]+/)[0];
  const mine = await (await fetch(base + '/api/my/orders', { headers: { cookie } })).json();
  assert.equal(mine.stats.total, 1);
  assert.equal(mine.orders[0].channel, 'enenot_');
  assert.equal(mine.orders[0].via, 'twitch');
  assert.equal(mine.rating.nick, 'demonesa_fox');
  assert.ok(mine.rating.place > 0);

  // Магазин и виджет — публичные страницы, версия ассетов уже подставлена.
  for (const [route, script] of [['/shop', 'shop.js'], ['/widget/rating', 'widget.js']]) {
    const page = await fetch(base + route);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, new RegExp(script.replace('.', '\\.')));
    assert.ok(!html.includes('__ASSET_VERSION__'));
  }
  const shopHtml = await (await fetch(base + '/shop')).text();
  assert.match(shopHtml, /В разработке/);
  assert.match(shopHtml, /Рейтинг заказов/);
  assert.ok(!/Supabase/.test(shopHtml), 'база — внутренняя часть сайта, не товар магазина');
  assert.ok(!shopHtml.includes('SUPABASE_SERVICE_ROLE_KEY'));
  assert.ok(!shopHtml.includes('data-cat="infra"'));
  assert.match(shopHtml, /Редактор стилей/);
  assert.match(shopHtml, /data-cat="widget"/);
  assert.match(shopHtml, /data-cat="frame"/);
  assert.match(shopHtml, /data-connect="rating"/);
  assert.match(shopHtml, /data-connect="frame:enot"/);
  assert.match(shopHtml, /data-connect="frame:fantasy"/);
  assert.match(shopHtml, /data-open="rating"/);
  assert.match(shopHtml, /data-open="frames"/);
  assert.match(shopHtml, /id="shopSheet"/);
  assert.ok(!shopHtml.includes('id="shopChannel"'), 'поиск по нику не должен быть внутри карточки');
  assert.ok(!shopHtml.includes('id="shopPreview"'), 'кнопка поиска не должна быть внутри карточки');
  assert.match(shopHtml, /id="widgetUrl"/);
  assert.match(shopHtml, /\/panels\/rating-panel\.png/);
  assert.match(shopHtml, /\/panels\/rating-panel-red\.png/);
  assert.ok(!shopHtml.includes('id="copyPanel"'));
  assert.match(shopHtml, /id="panelImg"/, 'адрес картинки панели копируется отдельно');
  assert.match(shopHtml, /id="panelMd"/, 'ссылка для описания панели копируется отдельно');
  assert.ok(!/загрузи файл/i.test(shopHtml), 'Twitch-панель принимает ссылку, а не загруженный файл');
  assert.ok(!shopHtml.includes('data-twitch'), 'Twitch API не меняет описание и панели канала');
  assert.ok(!shopHtml.includes('channel:manage:broadcast'));
  assert.ok(!shopHtml.includes('card dev-card'), 'редактор стилей — часть карточки рейтинга');
  const ratingAt = shopHtml.indexOf('id="detail-rating"');
  const editorAt = shopHtml.indexOf('Редактор стилей');
  const framesAt = shopHtml.indexOf('id="detail-frames"');
  assert.ok(ratingAt > -1 && editorAt > ratingAt && editorAt < framesAt,
    'редактор должен быть внутри карточки рейтинга');
  const catalog = await (await fetch(base + '/api/shop/catalog')).json();
  assert.ok(catalog.items.some(x => x.id === 'rating' && x.free === true));
  assert.ok(catalog.items.some(x => x.id === 'enot' && x.exclusive === true));
  assert.ok(catalog.items.every(x => x.kind === 'widget' || x.kind === 'frame'));
  assert.ok(catalog.items.every(x => x.audience === 'streamer'));
  assert.ok(!catalog.items.some(x => x.id === 'supabase'));

  // Инструменты витрины пока доступны только стримерам.
  const viewerMe = await (await fetch(base + '/api/shop/me', { headers: { cookie } })).json();
  assert.equal(viewerMe.user.accountType, 'viewer');
  const denied = await fetch(base + '/api/shop/connect', {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'rating' })
  });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).needStreamer, true);
  const reg = await fetch(base + '/api/auth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'shop_streamer', password: 'pass12345', accountType: 'streamer' })
  });
  assert.equal(reg.status, 200);
  const sCookie = (reg.headers.getSetCookie?.() || []).join(';').match(/sid=[^;]+/)[0];
  const streamerMe = await (await fetch(base + '/api/shop/me', { headers: { cookie: sCookie } })).json();
  assert.equal(streamerMe.user.accountType, 'streamer');
  const allowed = await fetch(base + '/api/shop/connect', {
    method: 'POST', headers: { cookie: sCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'rating' })
  });
  assert.equal(allowed.status, 200);
  const searchPage = await fetch(base + '/search');
  assert.equal(searchPage.status, 200);
  assert.match(await searchPage.text(), /search\.js/);
  const profileHtml = await (await fetch(base + '/p/demonesa_fox')).text();
  assert.ok(!profileHtml.includes('findName'), 'поиск вынесен со страницы профиля');

  const widgetJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'widget.js'), 'utf8');
  assert.match(widgetJs, /setInterval\(loadWidget, 5000\)/);
  const profileJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'profile.js'), 'utf8');
  assert.match(profileJs, /\$\('#pTo'\)/);
});

test('заказ зрителя с сайта привязывается к кабинету и профилю', async t => {
  const { base } = await boot(t);
  const register = async (username, accountType) => {
    const r = await fetch(base + '/api/auth/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password: 'pass12345', accountType })
    });
    assert.equal(r.status, 200);
    const cookie = (r.headers.getSetCookie?.() || []).join(';').match(/sid=[^;]+/)[0];
    return { cookie };
  };
  const streamer = await register('order_chan', 'streamer');
  const viewer = await register('order_viewer', 'viewer');

  const enable = await fetch(base + '/api/settings', {
    method: 'POST', headers: { cookie: streamer.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ publicOrders: true })
  });
  assert.equal(enable.status, 200);

  const page = await fetch(base + '/u/order_chan');
  assert.equal(page.status, 200, 'страница заказа открыта после включения');

  const placed = await fetch(base + '/api/public/order', {
    method: 'POST', headers: { cookie: viewer.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ user: 'order_chan', name: 'кто-то другой', url: 'https://youtu.be/dQw4w9WgXcQ' })
  });
  assert.equal(placed.status, 200);
  const mine = await (await fetch(base + '/api/my/orders', { headers: { cookie: viewer.cookie } })).json();
  assert.equal(mine.stats.total, 1, 'заказ должен появиться в кабинете');
  assert.equal(mine.orders[0].channel, 'order_chan');
  assert.equal(mine.rating.accountType, 'viewer');
  const prof = await (await fetch(base + '/api/public/profile/order_viewer')).json();
  assert.equal(prof.accountType, 'viewer');
  assert.equal(prof.total, 1, 'публичный профиль видит тот же заказ');
  assert.equal(prof.to[0].name, 'order_chan');
});

test('ежедневный бонус и заказ музыки у выбранного стримера', async t => {
  const { base } = await boot(t);
  const register = async (username, accountType) => {
    const r = await fetch(base + '/api/auth/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password: 'pass12345', accountType })
    });
    assert.equal(r.status, 200);
    const cookie = (r.headers.getSetCookie?.() || []).join(';').match(/sid=[^;]+/)[0];
    return { cookie };
  };
  const streamer = await register('bonus_chan', 'streamer');
  const viewer = await register('bonus_viewer', 'viewer');

  const set = await fetch(base + '/api/settings', {
    method: 'POST', headers: { cookie: streamer.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ publicOrders: true, rewardCost: 1, orderPrice: 1 })
  });
  assert.equal(set.status, 200);

  // Календарь бонуса: семь дней, награда растёт, сегодняшний день отмечен.
  const before = await (await fetch(base + '/api/currency/daily', { headers: { cookie: viewer.cookie } })).json();
  assert.equal(before.enabled, true);
  assert.equal(before.canClaim, true);
  assert.equal(before.calendar.length, 7);
  assert.equal(before.calendar[0].today, true);
  assert.ok(before.calendar[6].reward > before.calendar[0].reward, 'седьмой день выгоднее первого');

  const claim = await fetch(base + '/api/currency/daily', { method: 'POST', headers: { cookie: viewer.cookie } });
  assert.equal(claim.status, 200);
  const got = await claim.json();
  assert.equal(got.bonus, before.calendar[0].reward);
  assert.equal(got.streak, 1);
  assert.equal(got.claimedToday, true);
  const again = await fetch(base + '/api/currency/daily', { method: 'POST', headers: { cookie: viewer.cookie } });
  assert.equal(again.status, 429, 'второй раз за день бонус не выдаётся');
  const after = await (await fetch(base + '/api/currency', { headers: { cookie: viewer.cookie } })).json();
  assert.equal(after.balance, got.balance);

  // Зритель видит список стримеров с ценой и может выбрать, кому заказать.
  const list = await (await fetch(base + '/api/viewer/order', { headers: { cookie: viewer.cookie } })).json();
  const chan = list.channels.find(x => x.name === 'bonus_chan');
  assert.ok(chan, 'канал с публичными заказами должен быть в списке');
  assert.equal(chan.cost, 1);
  assert.ok(list.balance >= 1);

  const placed = await fetch(base + '/api/viewer/order', {
    method: 'POST', headers: { cookie: viewer.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ channel: 'bonus_chan', url: 'https://youtu.be/dQw4w9WgXcQ' })
  });
  assert.equal(placed.status, 200);
  const res = await placed.json();
  assert.equal(res.cost, 1);
  const mine = await (await fetch(base + '/api/my/orders', { headers: { cookie: viewer.cookie } })).json();
  assert.equal(mine.stats.total, 1);
  assert.equal(mine.orders[0].channel, 'bonus_chan');

  // Стример в режиме зрителя видит СВОЙ канал в выпадающем списке и может
  // на нём же проверить заказ — именно этого Лиса просила («моего канала нет»).
  const own = await (await fetch(base + '/api/viewer/order', { headers: { cookie: streamer.cookie } })).json();
  assert.equal(own.self && own.self.name, 'bonus_chan', 'streamer sees own channel as listed for viewers');
  assert.ok(own.channels.some(x => x.name === 'bonus_chan'), 'own channel must be selectable in the viewer dropdown');
  await fetch(base + '/api/currency/daily', { method: 'POST', headers: { cookie: streamer.cookie } });
  const selfOrder = await fetch(base + '/api/viewer/order', {
    method: 'POST', headers: { cookie: streamer.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ channel: 'bonus_chan', url: 'https://youtu.be/dQw4w9WgXcQ' })
  });
  assert.equal(selfOrder.status, 200, 'owner can test an order on their own channel');
});

test('владелец переключает режим стример/зритель, админка остаётся', async t => {
  const salt = '0123456789abcdef0123456789abcdef';
  const passHash = 'scrypt$' + salt + '$' + crypto.scryptSync('pass12345', salt, 64).toString('hex');
  const seed = {
    users: { users: [
      { id: 'own_id', username: 'owner_site', lower: 'owner_site', role: 'owner',
        provider: 'local', accountType: 'streamer', passHash, createdAt: 1 }
    ], sessions: [] }
  };
  const { base } = await boot(t, seed);
  const login = await fetch(base + '/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner_site', password: 'pass12345' })
  });
  assert.equal(login.status, 200);
  const cookie = (login.headers.getSetCookie?.() || []).join(';').match(/sid=[^;]+/)[0];
  const switchTo = async type => fetch(base + '/api/account/type', {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ accountType: type })
  });

  const toViewer = await switchTo('viewer');
  assert.equal(toViewer.status, 200);
  assert.equal((await toViewer.json()).user.accountType, 'viewer');
  const me = await (await fetch(base + '/api/auth/me', { headers: { cookie } })).json();
  assert.equal(me.user.accountType, 'viewer');
  assert.equal(me.user.role, 'owner', 'роль админа не должна меняться');
  const shopViewer = await (await fetch(base + '/api/shop/me', { headers: { cookie } })).json();
  assert.equal(shopViewer.user.accountType, 'viewer', 'витрина тоже показывает режим зрителя');
  // Свежий пинг плеера должен быть виден владельцу в админке, но сам ключ
  // плеера наружу не отдаётся.
  const q = await (await fetch(base + '/api/queue', { headers: { cookie } })).json();
  const playerKey = new URL(q.obsPlayerPath, base).searchParams.get('key');
  assert.ok(playerKey, 'у канала должен быть ключ плеера');
  await fetch(base + '/api/player/ping?key=' + encodeURIComponent(playerKey), { method: 'POST' });
  const admin = await fetch(base + '/api/admin/overview', { headers: { cookie } });
  assert.equal(admin.status, 200, 'админские права остаются');
  const overview = await admin.json();
  const row = overview.users.find(u => u.username === 'owner_site');
  assert.equal(row.obsOnline, true, 'подключённый плеер должен быть виден в админке');
  assert.equal(typeof row.playerKeySet, 'boolean');
  assert.equal(typeof row.queueDone, 'number', 'админка видит, сколько сыграно');
  assert.equal(typeof row.orderViewers, 'number', 'админка видит число зрителей, заказывавших на канале');
  assert.ok(!('playerKey' in row), 'ключ плеера не должен утекать в админку');

  const back = await switchTo('streamer');
  assert.equal(back.status, 200);
  assert.equal((await back.json()).user.accountType, 'streamer');
  assert.equal((await fetch(base + '/api/account/type', {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ accountType: 'moderator' })
  })).status, 400);

  const reg = await fetch(base + '/api/auth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'plain_viewer', password: 'pass12345', accountType: 'viewer' })
  });
  assert.equal(reg.status, 200);
  const vCookie = (reg.headers.getSetCookie?.() || []).join(';').match(/sid=[^;]+/)[0];
  const denied = await fetch(base + '/api/account/type', {
    method: 'POST', headers: { cookie: vCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ accountType: 'streamer' })
  });
  assert.equal(denied.status, 403, 'переключать режим может только владелец');
});

test('кабинет показывает рабочий лимит трека и объясняет авто-профиль', () => {
  const appHtml = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  assert.match(appHtml, /id="setMaxDur"/);
  assert.match(appHtml, /id="maxDurHint"/, 'под полем должен быть объясняющий подсказка');

  const appJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.match(appJs, /setField\('#setMaxDur', s\.settings\.maxDurationSec/,
    'поле должно показывать рабочий лимит из /api/settings, а не сырую настройку');
  assert.match(appJs, /s\.profile\.sources\.maxDurationSec/);
  assert.match(appJs, /durHint\.hidden = false/);
  assert.match(appJs, /Сейчас работает авто-лимит/);
  assert.match(appJs, /задано вручную/);
  assert.match(appJs, /profile\.why \|\| \[\]/,
    'подсказка должна брать причину из ответа авто-профиля');
});

test('show-art: владелец кидает арт в очередь канала, остальные — нет', async t => {
  const salt = '0123456789abcdef0123456789abcdef';
  const passHash = 'scrypt$' + salt + '$' + crypto.scryptSync('pass12345', salt, 64).toString('hex');
  const seed = {
    users: { users: [
      { id: 'own_id', username: 'own', lower: 'own', role: 'owner', provider: 'local', passHash, createdAt: 1 },
      { id: 'enot_id', username: 'enenot_', lower: 'enenot_', role: 'user', provider: 'twitch',
        accountType: 'streamer', twitchId: '42', twitchLogin: 'enenot_', passHash, createdAt: 1 },
      { id: 'view_id', username: 'prof_viewer', lower: 'prof_viewer', role: 'user', provider: 'local',
        accountType: 'viewer', passHash, createdAt: 1 }
    ], sessions: [] },
    userSettings: { enot_id: { twitch: { login: 'enenot_', broadcasterId: '42' }, publicOrders: true } }
  };
  const { base } = await boot(t, seed);
  const login = async username => {
    const r = await fetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password: 'pass12345' })
    });
    assert.equal(r.status, 200, 'логин ' + username);
    return (r.headers.getSetCookie?.() || []).join(';').match(/sid=[^;]+/)[0];
  };
  const ownerCookie = await login('own');
  const enotCookie = await login('enenot_');
  const viewerCookie = await login('prof_viewer');
  const post = (cookie, body) => fetch(base + '/api/admin/show-art', {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });

  // Не-владелец не может.
  const denied = await post(viewerCookie, { channel: 'enenot_', url: 'https://x.test/a.gif' });
  assert.equal(denied.status, 403);
  const deniedStream = await post(enotCookie, { channel: 'enenot_', url: 'https://x.test/a.gif' });
  assert.equal(deniedStream.status, 403, 'стример не владелец сайта');

  // Плохой канал и плохая ссылка.
  assert.equal((await post(ownerCookie, { channel: 'net_takogo', url: 'https://x.test/a.gif' })).status, 404);
  assert.equal((await post(ownerCookie, { channel: 'enenot_', url: 'http://x.test/a.gif' })).status, 400);

  // Владелец кидает арт: сервер сам понимает gif по расширению и ставит priority.
  const ok = await post(ownerCookie, { channel: 'enenot_', url: 'https://x.test/feya.gif', durationSec: 12 });
  assert.equal(ok.status, 200);
  const okBody = await ok.json();
  assert.equal(okBody.ok, true);
  assert.equal(okBody.item.kind, 'showcase');
  assert.equal(okBody.item.artKind, 'gif');
  assert.equal(okBody.item.duration, 12);
  assert.equal(okBody.item.artUrl, 'https://x.test/feya.gif');

  // Арт виден в очереди канала: метаданные/проверки пропущены, ждёт плеер
  // или уже показывается (в /api/queue он в queue[] или в now).
  const q = await (await fetch(base + '/api/queue', { headers: { cookie: enotCookie } })).json();
  const items = [...(Array.isArray(q.queue) ? q.queue : []), ...(q.now ? [q.now] : [])];
  const art = items.find(i => i.kind === 'showcase');
  assert.ok(art, 'арт должен быть в очереди канала');
  assert.ok(['queued', 'starting', 'playing'].includes(art.status));
  assert.equal(art.artUrl, 'https://x.test/feya.gif');
});
