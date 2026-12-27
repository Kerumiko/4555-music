'use strict';
// Быстрые smoke-проверки: синтаксис, CSP-совместимость разметки и отсутствие
// захардкоженных секретов в исходниках. Реальный интеграционный прогон требует
// живых учёток Twitch/Cloudflare и поэтому здесь не запускается.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const jsFiles = [
  'server.js',
  ...fs.readdirSync(path.join(ROOT, 'lib')).filter(f => f.endsWith('.js')).map(f => 'lib/' + f),
  ...fs.readdirSync(path.join(ROOT, 'tools')).filter(f => f.endsWith('.cjs')).map(f => 'tools/' + f),
  ...fs.readdirSync(path.join(ROOT, 'public/js')).filter(f => f.endsWith('.js')).map(f => 'public/js/' + f)
];

test('all JavaScript files parse', () => {
  for (const rel of jsFiles) {
    execFileSync(process.execPath, ['--check', path.join(ROOT, rel)], { stdio: 'pipe' });
  }
});

test('no inline scripts or event handlers in HTML', () => {
  const pages = ['welcome.html', 'app.html', 'player.html', 'order.html'];
  for (const page of pages) {
    const html = fs.readFileSync(path.join(ROOT, 'public', page), 'utf8');
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i, `${page}: inline script`);
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${page}: inline event handler`);
    assert.doesNotMatch(html, /javascript:/i, `${page}: javascript: URL`);
  }
});

test('no known hardcoded secret markers in tracked sources', () => {
  const sources = ['server.js', 'render.yaml', 'tools/ping.cjs', 'lib/store-cloud.js'];
  for (const rel of sources) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(text, /4555-state-[0-9a-f]{8}/i, `${rel}: state key`);
    assert.doesNotMatch(text, /cfat_[A-Za-z0-9]{20,}/i, `${rel}: cloudflare token`);
  }
});

test('external styles and scripts are linked on every page', () => {
  const pages = ['welcome.html', 'app.html', 'player.html', 'order.html'];
  for (const page of pages) {
    const html = fs.readFileSync(path.join(ROOT, 'public', page), 'utf8');
    assert.match(html, /\/css\/theme\.css/, `${page}: theme.css`);
    assert.match(html, /\/js\/common\.js/, `${page}: common.js`);
  }
});

test('one WebSocket socket stays bound to one tenant', () => {
  const q = fs.readFileSync(path.join(ROOT, 'lib/queue.js'), 'utf8');
  assert.match(q, /if \(bound\) \{[\s\S]{0,180}ws\.close\(1008/, 'second hello must close socket');
  assert.match(q, /if \(u && !u\.banned\) ukey = u\.id/, 'banned user must not subscribe via WS');
  const p = fs.readFileSync(path.join(ROOT, 'public/js/player.js'), 'utf8');
  assert.match(p, /if \(m\.key !== boundTenant\) return/, 'client must ignore other tenant state');
});

test('player overlay keeps the requester nickname readable', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public/css/theme.css'), 'utf8');
  assert.match(css, /body\.page-player \.who b \{[\s\S]{0,420}background: rgba\(124, 101, 216, \.55\)/,
    'card requester nick needs a contrast chip');
  assert.match(css, /body\.page-player #caption b \{[\s\S]{0,420}-webkit-text-fill-color: #fff/,
    'caption nick must be solid instead of a transparent gradient');
  assert.match(css, /body\.page-player #caption b \{[\s\S]{0,420}animation: garland 3\.2s linear infinite/,
    'caption nick must twinkle through garland colors');
  assert.match(css, /body\.page-player \.v-who \{[\s\S]{0,320}border-radius: 999px/,
    'visual-mode requester needs a readable pill');
  assert.match(css, /body\.page-player\.frame-on \.stage \{ padding-bottom: 88px; \}/,
    'the track card must clear the caption strip');
  assert.match(css, /@keyframes garland \{[\s\S]{0,700}rgba\(157, 255, 176, \.95\)/,
    'requester nick must twinkle through festive garland colors');
  assert.match(css, /body\.page-player \.gl \{[\s\S]{0,320}animation-delay: calc\(var\(--i, 0\) \* -0\.22s\)/,
    'each letter must blink out of phase like a garland');
  assert.match(css, /prefers-reduced-motion: reduce[\s\S]{0,260}body\.page-player \.gl \{ animation: none;/,
    'garland animation must respect reduced motion');
  const pjs = fs.readFileSync(path.join(ROOT, 'public/js/player.js'), 'utf8');
  assert.match(pjs, /function garlandName\(name\)/, 'player must build the per-letter garland');
  assert.match(pjs, /ch === ' ' \? ' ' : `<i class="gl" style="--i:\$\{i\}">\$\{esc\(ch\)\}<\/i>`/,
    'garland letters must be escaped and indexed');
  assert.match(pjs, /\$\('#who'\)\.innerHTML = `заказал <b>\$\{garlandName\(cur\.requester\)\}<\/b>`/,
    'track card must render the garland nick');
  assert.match(pjs, /\$\('#vwho'\)\.innerHTML = 'заказал ' \+ garlandName\(t\.requester\)/,
    'visual mode must render the garland nick');
});

test('bad player key is rejected instead of showing an empty player', () => {
  const q = fs.readFileSync(path.join(ROOT, 'lib/queue.js'), 'utf8');
  assert.match(q, /app\.get\('\/api\/player\/state'[\s\S]{0,600}res\.status\(403\)/, 'state must 403');
  assert.match(q, /if \(raw\) \{[\s\S]{0,220}res\.status\(403\)/, 'playerAuth must not fall back to session');
  const p = fs.readFileSync(path.join(ROOT, 'public/js/player.js'), 'utf8');
  assert.match(p, /Ключ плеера недействителен/, 'player must show a visible error');
  assert.ok(!p.includes('PLAYER_KEY'), 'stale global key name in player UI');
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(srv, /app\.get\('\/api\/health'/, 'health endpoint required');
  const yaml = fs.readFileSync(path.join(ROOT, 'render.yaml'), 'utf8');
  assert.match(yaml, /healthCheckPath: \/api\/health/, 'Render healthcheck must not require a key');
});

test('no global player key and no legacy shared state', () => {
  const q = fs.readFileSync(path.join(ROOT, 'lib/queue.js'), 'utf8');
  assert.ok(!q.includes('ENV_PLAYER_KEY'), 'global ENV_PLAYER_KEY still present');
  assert.ok(!/store\.(get|set)\('twitchSecrets'/.test(q), 'legacy twitchSecrets still read');
  assert.ok(!q.includes("store.get('settings'"), 'global ban lists still applied to all tenants');
  assert.match(q, /process\.env\.OWNER_USERNAME/, 'owner must be resolved by OWNER_USERNAME');
  // Дефолты должны не только создаваться, но и доливаться в уже существующий
  // объект настроек: иначе у старых арендаторов модерация читается как
  // undefined, то есть выключена (именно так фильтры «не работали»).
  assert.match(q, /if \(s\[k\] === undefined\) \{[\s\S]{0,120}defaults\[k\]/,
    'existing tenants must receive missing defaults');
  assert.match(q, /for \(const section of \['queue', 'settings', 'twitchSecrets'\]\) store\.drop\(section\)/,
    'legacy sections must be dropped at startup');
  const s = fs.readFileSync(path.join(ROOT, 'lib/store-cloud.js'), 'utf8');
  assert.match(s, /function drop\(section\)/, 'store.drop must exist');
});

test('local state file cannot overwrite KV in production', () => {
  const s = fs.readFileSync(path.join(ROOT, 'lib/store-cloud.js'), 'utf8');
  assert.match(s, /const LOCAL_STATE = /, 'local state gate missing');
  assert.match(s, /if \(!LOCAL_STATE\) return null/, 'readLocal must be gated');
  assert.match(s, /отказываюсь стартовать с пустым состоянием/, 'must fail instead of wiping KV');
});

test('fallback URLs and tracker URLs are canonicalized to YouTube', () => {
  const q = fs.readFileSync(path.join(ROOT, 'lib', 'queue.js'), 'utf8');
  assert.ok(/ytId\(String\(u \|\| ''\)\.trim\(\)\)/.test(q),
    'only the 11-character YouTube id may survive into a stored URL');
  assert.ok(/\.map\(id => `https:\/\/www\.youtube\.com\/watch\?v=\$\{id\}`\)/.test(q),
    'fallback and tracker must receive youtube.com/watch?v=<id>, not a raw string');
});

test('spoofed CF headers are ignored when ORIGIN_SECRET is configured', () => {
  const s = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(s, /if \(ORIGIN_SECRET\) \{[\s\S]{0,600}return String\(direct \|\| req\.ip \|\| ''\)/,
    'unsigned requests must fall back to the socket IP, not cf-connecting-ip');
});

test('stale verdict does not resurrect after a page reload', () => {
  const a = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.match(a, /VERDICT_ALERT_TTL_MS = 5 \* 60 \* 1000/, 'verdict alert must have a freshness window');
  assert.match(a, /const freshVerdict = v && v\.at && \(num\(s\.serverNow\) - num\(v\.at\)\) < VERDICT_ALERT_TTL_MS/,
    'panel must ignore old verdicts from queue history');
  assert.match(a, /sessionStorage\.setItem\('verdictDismissed', lastAlertKey\)/,
    'manually closed banner must not reappear after F5');
  assert.match(a, /freshVerdict && v\.state === 'flagged' && dismissed !== key/,
    'stale or dismissed rejection must be skipped');
  const p = fs.readFileSync(path.join(ROOT, 'public', 'js', 'player.js'), 'utf8');
  assert.match(p, /\(n\(s\.serverNow\) - n\(s\.verdict\.at\)\) < 5 \* 60 \* 1000/,
    'player overlay must ignore old verdicts on OBS source reload');
});

test('a dropped GET is retried, a write is never duplicated', () => {
  const c = fs.readFileSync(path.join(ROOT, 'public', 'js', 'common.js'), 'utf8');
  assert.match(c, /const idempotent = !fetchOpts\.method \|\| String\(fetchOpts\.method\)\.toUpperCase\(\) === 'GET'/,
    'only idempotent calls may be retried');
  assert.match(c, /catch \(e\) \{\s*if \(!idempotent\) throw e;[\s\S]{0,160}r = await request\(\);/,
    'network failure must retry the GET once');
  assert.match(c, /setTimeout\(resolve, 350\)/, 'retry should be quick, not a full poll tick');
});

test('скип/ошибка возвращают баллы, FULFILLED — только после полного проигрывания', () => {
  const q = fs.readFileSync(path.join(ROOT, 'lib/queue.js'), 'utf8');
  // Хук onTrackDone обязан доходить до очереди, иначе выкуп навсегда останется
  // UNFULFILLED, а завершённый трек никогда не подтвердится в Twitch.
  assert.match(q, /onTrackStarted, onTrackDone, onTrackFailed/, 'mountQueue must accept onTrackDone');
  assert.match(q, /trackHooks = \{ onTrackStarted, onTrackDone, onTrackFailed, onTrackRejected \}/,
    'trackHooks must include onTrackDone');
  // done — отдельная ветка; скип/ошибка/удаление — CANCELED (возврат баллов).
  assert.match(q, /if \(status === 'done'\) \{[\s\S]{0,120}onTrackDone[\s\S]{0,220}\['failed', 'interrupted', 'skipped', 'removed'\]/,
    'done must confirm, skip must fail');
  // Сайтовые монеты за приоритет возвращаются на любом не-успешном исходе.
  assert.match(q, /status !== 'done' && !cur\.refunded && Number\(cur\.paid\) > 0/,
    'paid coins must be refunded on skip');
  const t = fs.readFileSync(path.join(ROOT, 'lib/twitch-rewards.js'), 'utf8');
  assert.match(t, /const onTrackStarted = \(ctx, id\) => announceNowPlaying\(ctx, id\);/,
    'starting a track must not FULFILL the redemption');
  assert.match(t, /const onTrackDone = \(ctx, id\) => resolveRedemption\(id, 'FULFILLED'\);/,
    'only a fully played track may be FULFILLED');
  assert.match(t, /const onTrackFailed = \(ctx, id\) => resolveRedemption\(id, 'CANCELED'\);/,
    'skipped track must be CANCELED');
  // Награда-скип за баллы обрабатывается ДО музыкальной и не попадает в очередь.
  assert.match(t, /if \(isSkipRedemption\(\{[\s\S]{0,220}await handleSkipRedemption\(userKey, event\);[\s\S]{0,40}return;/,
    'skip redemption must be routed before the music check');
  assert.match(t, /try \{ await ensureSkipReward\(userKey, true\); \}/,
    'reward sync must create/update the skip reward');
});

test('uptime guard exposes owner status and keeps the bot alive', () => {
  const q = fs.readFileSync(path.join(ROOT, 'lib', 'queue.js'), 'utf8');
  assert.match(q, /\/api\/admin\/uptime/, 'owner status endpoint must exist');
  assert.match(q, /sessidx:uptime/, 'status must use a KV key the Worker accepts');
  assert.match(q, /\/api\/admin\/uptime\/restart-bot/, 'soft bot restart endpoint must exist');
  const g = fs.readFileSync(path.join(ROOT, 'tools', 'uptime-guard.cjs'), 'utf8');
  assert.match(g, /checkSite/, 'guard must check the site');
  assert.match(g, /checkBot/, 'guard must check Twitch bot');
  assert.match(g, /restartBot/, 'guard must be able to revive the local agent');
  assert.ok(fs.existsSync(path.join(ROOT, 'tools', 'uptime-guard.vbs')), 'hidden task wrapper must exist');
});

test('Twitch chat bot ignores its own messages to avoid double replies', () => {
  const t = fs.readFileSync(path.join(ROOT, 'lib', 'twitch-rewards.js'), 'utf8');
  assert.match(t, /const BOT_MARK = '\\u200B'/, 'bot messages carry an invisible marker');
  assert.match(t, /if \(text\.includes\(BOT_MARK\) \|\| isOwnBotEcho\(/, 'own messages must not trigger AI replies');
  assert.match(t, /rememberBotText\(userKey, sent\)/, 'sendChat must remember sent text for echo detection');
  assert.match(t, /BOT_MARK \+ String\(text\)/, 'sendChat must add the marker');
});

test('Twitch avatar is exposed and rendered in the account card', () => {
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(srv, /avatar: u\.provider === 'twitch' \? \(u\.avatar \|\| ''\) : ''/,
    'public user object must carry the avatar only for Twitch logins');
  assert.match(srv, /profile\.profile_image_url/, 'Twitch profile image must be saved');
  const ui = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.match(ui, /function paintUserAvatar/, 'account card must render the avatar');
  assert.match(ui, /paintUserAvatar\(\$\('#ava'\), me\)/, 'top bar avatar must use it');
  assert.match(ui, /paintUserAvatar\(\$\('#avaBig'\), me\)/, 'cabinet avatar must use it');
});

test('public profile opens inside the cabinet instead of a separate page', () => {
  const ui = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.match(ui, /async function openProfile\(name(?:, fromHistory)?\)/, 'profile modal loader must exist');
  assert.match(ui, /openProfile\(b\.dataset\.profile\)/, 'profile buttons must open the modal');
  assert.match(ui, /openProfile\(row\.dataset\.profile\)/, 'order rows must open the modal');
  assert.match(ui, /\/api\/public\/profile\//, 'modal must reuse the public profile API');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  assert.match(html, /id="pModal"/, 'cabinet page must contain the profile dialog');
  assert.match(html, /data-pm-tab="requesters"/, 'dialog must keep the rating tabs');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'theme.css'), 'utf8');
  assert.match(css, /\.pm-card/, 'dialog styles must exist');
});

test('the tools shop lives inside the panel, not only on a separate page', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  assert.match(html, /<section id="sec-shop">/, 'shop section must be in the panel');
  assert.match(html, /id="shopSheet"/, 'shop item dialog must be in the panel');
  assert.match(html, /data-shop-connect="rating"/, 'connect buttons must stay available');
  assert.match(html, /data-go="sec-shop"[^>]*title="Инструменты и оформление канала"/, 'nav item must switch the tab');
  const ui = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.match(ui, /function loadShop\(\)/, 'shop loader must exist');
  assert.match(ui, /function openShopDetail\(id(?:, fromHistory)?\)/, 'detail dialog opener must exist');
  assert.match(ui, /'\/api\/shop\/connect'/, 'shop connect must reuse the API');
  assert.match(ui, /'sec-shop': 'Инструменты'/, 'tab title must be registered');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'theme.css'), 'utf8');
  assert.match(css, /\.shop-tile/, 'shop tile styles must exist');
  assert.match(css, /\.ss-card/, 'shop dialog styles must exist');
});

test('tab sections hide only inside the panel wrap, not modal content', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'theme.css'), 'utf8');
  assert.match(css, /body\.page-app \.wrap > section \{ display: none; \}/, 'tab hiding must be scoped to panel sections');
  assert.ok(!/body\.page-app section \{ display: none; \}/.test(css), 'a global section rule blanks out the shop detail cards');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  assert.match(html, /<section class="ss-detail" id="shopDetail-frames" hidden>/, 'shop details live inside the modal');
});

test('browser Back closes shop cards and the profile dialog instead of leaving the page', () => {
  const ui = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.match(ui, /history\.pushState\(\{ shopDetail: id \}/, 'opening a shop card must add a history entry');
  assert.match(ui, /history\.pushState\(\{ profile: name \}/, 'opening a profile must add a history entry');
  assert.match(ui, /addEventListener\('popstate'/, 'Back must be handled');
  assert.match(ui, /if \(sheet && !sheet\.hidden\) closeShopDetail\(true\)/, 'Back must close the shop card');
  assert.match(ui, /if \(pm && !pm\.hidden\) closeProfile\(true\)/, 'Back must close the profile dialog');
  const shop = fs.readFileSync(path.join(ROOT, 'public', 'js', 'shop.js'), 'utf8');
  assert.match(shop, /history\.pushState\(\{ shopSheet: id \}/, 'standalone shop must add a history entry');
  assert.match(shop, /addEventListener\('popstate'/, 'standalone shop must handle Back');
  assert.match(shop, /openSheet\(initialOpen, true\)/, 'deep link must not push a duplicate history entry');
});

test('people search opens inside the panel too', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  assert.match(html, /<section id="sec-search">/, 'search section must be in the panel');
  assert.match(html, /id="findResults"/, 'search results container must exist');
  assert.match(html, /data-go="sec-search"/, 'nav must switch to the search tab');
  assert.match(html, /placeholder="Ник канала или зрителя"/, 'search input has a single clear placeholder');
  assert.ok(!html.slice(html.indexOf('<section id="sec-search">'), html.indexOf('<section id="sec-cabinet">')).includes('Почта'),
    'search tab must not mention email or tokens');
  const ui = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  const common = fs.readFileSync(path.join(ROOT, 'public', 'js', 'common.js'), 'utf8');
  assert.match(ui, /initNickSearch\(\)/, 'panel search reuses the shared search helper');
  assert.match(common, /data-search-profile=/, 'results must be clickable');
  assert.match(common, /Каналы[\s\S]*Зрители/, 'results are split into channels and viewers');
  assert.match(ui, /openProfile\(hit\.dataset\.searchProfile\)/, 'results must open the profile dialog');
  assert.match(ui, /'sec-search': 'Поиск'/, 'tab title must be registered');
  assert.ok(!/location\.href = '\/search'/.test(ui), 'search must not leave the panel');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'theme.css'), 'utf8');
  assert.match(css, /\.search-hit/, 'search result styles must exist');
});

test('queue and settings got the livelier layout', () => {
  const ui = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.match(ui, /now-head/, 'playing card must have its own caption');
  assert.match(ui, /live-dot/, 'playing caption must carry the live dot');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'theme.css'), 'utf8');
  assert.match(css, /#queueBox \.card \{[^}]*counter-increment: qpos/, 'queue rows must be numbered');
  assert.match(css, /#queueBox \.thumb::after/, 'queue number badge must be drawn on the thumb');
  assert.match(css, /#nowBox \.card\.now/, 'playing card must stand out');
  assert.match(css, /\.sb-ic \{/, 'settings sections need their icon chip');
  assert.match(css, /#allSettings \.settings-block \{/, 'settings must be their own cards');
  assert.match(css, /#allSettings \.admin-block \{[\s\S]*?border-radius: 12px/, 'inner settings blocks must be cards');
  assert.match(css, /#modFiltersForm label\.field\.check:has\(input:checked\)/, 'moderation filters must be chips');
  assert.match(css, /#queueBox \{[\s\S]*?gap: 8px/, 'queue must be a stack of cards');
  assert.match(ui, /empty-ic/, 'empty queue must carry an icon');
});

test('worker exposes only session keys on the per-key KV route', () => {
  const w = fs.readFileSync(path.join(ROOT, 'worker', 'worker.js'), 'utf8');
  assert.match(w, /u\.pathname\.startsWith\("\/kv\/"\)/, 'worker must route /kv/');
  assert.match(w, /sess:\[a-f0-9\]\{64\}/, 'session key format must be validated');
  assert.match(w, /sessidx:/, 'per-user session index must be allowed');
  assert.match(w, /expirationTtl/, 'PUT must support TTL');
});

test('owner can preview the viewer mode without losing admin', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  assert.match(html, /id="roleModeWrap"/, 'mode switch must sit in the cabinet');
  assert.match(html, /id="sec-owner"[\s\S]*?id="roleModeWrap"/, 'mode switch must also live in the admin section');
  assert.match(html, /id="roleModeSeg"[\s\S]*?data-mode="streamer"[\s\S]*?data-mode="viewer"/,
    'both modes must be selectable');
  assert.match(html, /id="viewerNote"/, 'viewer mode needs its own hint');
  assert.match(html, /id="pmOrder"/, 'streamer profiles need a viewer order link');
  assert.match(html, /id="navOrder"[\s\S]{0,200}data-scroll="viewerOrderCard"/,
    'viewers need a direct order shortcut in the nav');
  assert.match(html, /id="viewerOrderCard"[\s\S]{0,1600}id="voChannel"[\s\S]{0,2200}id="voUrl"/,
    'viewers pick a streamer and paste a link right in the cabinet');
  assert.match(html, /id="dailyCard"[\s\S]{0,2000}id="dailyGrid"[\s\S]{0,400}id="btnDailyClaim"/,
    'daily bonus needs a seven-day calendar and a claim button');
  const ui = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.match(ui, /api\('\/api\/account\/type'/, 'mode switch must call the API');
  assert.match(ui, /const streamer = me\.accountType === 'streamer'/, 'mode must follow accountType');
  assert.match(ui, /const isAdmin = me\.role === 'owner'/, 'admin rights must survive viewer mode');
  assert.match(ui, /'navQueue'/, 'viewers must not see the streamer queue nav');
  assert.match(ui, /'navShop'/, 'viewers must not see the shop nav');
  assert.match(ui, /api\('\/api\/viewer\/order'/, 'viewer order must choose a streamer and pay coins');
  assert.match(ui, /function renderDaily/, 'daily bonus calendar must be rendered');
  assert.match(ui, /api\('\/api\/currency\/daily'/, 'daily bonus must be claimed through the API');
  assert.match(ui, /ord\.href = '\/u\/'/, 'profile order link must point to the public order page');
  const orderJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'order.js'), 'utf8');
  assert.match(orderJs, /\/api\/auth\/me/, 'order page must link orders to the signed-in viewer');
  assert.match(orderJs, /input\.readOnly = true/, 'signed-in viewers must not overwrite their account name');
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(srv, /app\.post\('\/api\/account\/type'/, 'mode API must exist');
  assert.match(srv, /Переключать режим может только владелец/, 'mode switch is owner-only');
  const welcome = fs.readFileSync(path.join(ROOT, 'public', 'welcome.html'), 'utf8');
  assert.match(welcome, /Зритель — заказываю музыку и видео на каналах/, 'viewer sign-up must be advertised');
  assert.doesNotMatch(welcome, /скоро полноценные заказы/);
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'theme.css'), 'utf8');
  assert.match(css, /\.seg button\.on/, 'segmented switch styles must exist');
  assert.match(css, /\.viewer-note/, 'viewer hint styles must exist');
  assert.match(css, /body\.page-app \.viewer-order \{/, 'viewer order card needs styles');
  assert.match(css, /body\.page-app \.daily-grid \{[\s\S]{0,160}repeat\(7/, 'daily calendar is a seven-day grid');
  assert.match(css, /\.pm-order \{/, 'profile order button needs styles');
});

test('obs, admin, shop and search got the unified finish', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  assert.match(html, /class="panel obs-hero"/, 'OBS section must carry the hero card');
  assert.match(html, /obs-hero-ic/, 'OBS hero needs its icon');
  assert.match(html, /id="adminObsList"/, 'owner must see the OBS status overview');
  assert.match(html, /id="btnObsOverviewRefresh"/, 'OBS overview must be refreshable');
  const ui = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.match(ui, /class="card adm-row"/, 'admin users must use the dedicated row class');
  assert.match(ui, /users\.map\(u => `<div class="card adm-row">/, 'admin users must not keep inline spacing');
  assert.match(ui, /obsOnline/, 'admin rows must show whether the player is connected');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'theme.css'), 'utf8');
  assert.match(css, /\.obs-hero \{/, 'OBS hero styles must exist');
  assert.match(css, /#sec-owner \.panel-title::before/, 'admin titles need the accent dot');
  assert.match(css, /#adminUsers \.card\.adm-row/, 'admin rows must be styled');
  assert.match(css, /\.ss-frame:hover/, 'shop frame tiles must react to hover');
  assert.match(css, /\.search-hit:hover/, 'search results must react to hover');
  assert.match(css, /#sec-queue #orderForm #orderBtn/, 'order button must share the taller field');
});

test('support chat is reachable from public pages and owner has an inbox', () => {
  for (const page of ['app.html', 'welcome.html', 'shop.html', 'order.html', 'search.html', 'profile.html']) {
    const html = fs.readFileSync(path.join(ROOT, 'public', page), 'utf8');
    assert.match(html, /\/js\/support\.js/, `${page} must load the support chat`);
  }
  const appHtml = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  assert.match(appHtml, /id="supportPanelAdmin"/);
  assert.match(appHtml, /id="supportInbox"/);
  const js = fs.readFileSync(path.join(ROOT, 'public', 'js', 'support.js'), 'utf8');
  assert.match(js, /\/api\/support\/thread/);
  assert.match(js, /\/api\/admin\/support/);
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'theme.css'), 'utf8');
  assert.match(css, /\.sup-fab \{/, 'support button must be styled');
});

test('news bell is on public pages and news list is well-formed', () => {
  const pages = ['welcome.html', 'app.html', 'order.html', 'shop.html', 'search.html', 'profile.html'];
  for (const p of pages) {
    const html = fs.readFileSync(path.join(ROOT, 'public', p), 'utf8');
    assert.match(html, /\/js\/news\.js\?v=__ASSET_VERSION__/, `${p} must include news.js`);
  }
  const js = fs.readFileSync(path.join(ROOT, 'public', 'js', 'news.js'), 'utf8');
  assert.match(js, /fetch\('\/news\.json'/, 'news list is fetched from news.json');
  assert.match(js, /news-bell\.svg/, 'bell button uses the custom icon instead of an emoji');
  assert.match(js, /id="newsDot"/, 'unread counter is kept');
  assert.match(js, /newsTimeline/, 'news panel includes an update timeline');
  assert.match(js, /api\/health/, 'timeline shows the live server version');
  assert.ok(fs.existsSync(path.join(ROOT, 'public', 'news-bell.svg')), 'bell icon file exists');
  const news = require('../public/news.json');
  assert.ok(news.items.some(i => i.title.includes('График обновлений')), 'update schedule is announced');
  assert.ok(fs.existsSync(path.join(ROOT, 'public', 'updates.html')), 'full update timeline page exists');
  const upd = fs.readFileSync(path.join(ROOT, 'public', 'js', 'updates.js'), 'utf8');
  assert.match(upd, /api\/health/, 'update page shows live server status');
  assert.match(upd, /news\.json/, 'update page reads the release list');
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(srv, /app\.get\('\/updates'/, 'updates page is routed');
  assert.match(srv, /\/api\/me\/role/, 'news button can learn the viewer role');
  assert.match(js, /news_seen/, 'read state is kept in localStorage');
  assert.match(js, /i\.audience !== 'owner'/, 'admin-only notes are filtered out for everyone else');
  assert.match(js, /\[data-news-open\]/, 'dedicated news buttons open the panel');
  assert.match(js, /e\.stopPropagation\(\)/, 'news button click does not self-close the panel');
  assert.match(js, /drawVersion\(\)/, 'live version survives health/news fetch race');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'theme.css'), 'utf8');
  assert.match(css, /\.news-host \{ position: fixed; right: 18px; bottom: 82px;/, 'bell sits above the support button');
  assert.match(css, /\.tb-news-btn \{/, 'topbar news button is styled');
  assert.match(css, /\.news-open-btn \{/, 'welcome news button is styled');

  const welcome = fs.readFileSync(path.join(ROOT, 'public', 'welcome.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  assert.match(welcome, /id="btnNewsWelcome" data-news-open/, 'main page has a dedicated news button');
  assert.match(welcome, /<symbol id="i-bell"/, 'main page has the bell icon');
  assert.match(app, /id="btnNewsTop" data-news-open/, 'cabinet has a dedicated news button');

  assert.ok(Array.isArray(news.items) && news.items.length >= 1, 'news.json has items');
  const ids = news.items.map(i => i.id);
  assert.equal(new Set(ids).size, ids.length, 'news ids are unique');
  for (const i of news.items) {
    assert.ok(Number.isInteger(i.id) && i.id > 0, 'news id is a positive integer');
    assert.ok(i.title && i.text && i.at, `news ${i.id} has title, text and date`);
    assert.ok(!/[<>]/.test(i.title + i.text), `news ${i.id} is plain text (rendered with esc)`);
  }
  const plans = news.items.find(i => i.id === 15);
  assert.ok(plans && !plans.audience, 'plans announcement is public');
  for (const phrase of ['YouTube', 'TikTok', 'Рейтинг заказов', 'закрытом доступе', 'мем-алерт', 'плановые работы']) {
    assert.ok(plans.text.includes(phrase), `plans announcement mentions ${phrase}`);
  }
  const privateAya = news.items.find(i => i.id === 13);
  assert.ok(privateAya && privateAya.audience === 'owner', 'owner-only Aya notes stay hidden from viewers');
});

test('admin panel has the per-channel stats section fed by the overview', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  assert.match(html, /<div class="panel-title">Каналы<\/div>[\s\S]{0,500}id="adminChannelsList"/, 'channels panel exists');
  const js = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.match(js, /#adminChannelsList'[\s\S]{0,600}queueDone[\s\S]{0,200}orderViewers/, 'panel renders done and viewers');
  const q = fs.readFileSync(path.join(ROOT, 'lib', 'queue.js'), 'utf8');
  assert.match(q, /queueDone: ctx\.q\.items\.filter\(i => i\.status === 'done'\)\.length/, 'overview counts played orders');
  assert.match(q, /orderViewers: new Set\(/, 'overview counts distinct ordering viewers');
});

test('owner can send a manual chat message from the admin panel', () => {
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(srv, /\/api\/admin\/chat\/channels/, 'connected channels endpoint exists');
  assert.match(srv, /\/api\/admin\/chat\/send/, 'manual send endpoint exists');
  assert.match(srv, /adminChatLast\.get\(u\.id\)/, 'owner messages are rate limited');
  const tw = fs.readFileSync(path.join(ROOT, 'lib', 'twitch-rewards.js'), 'utf8');
  assert.match(tw, /sendChat, getHumanChat/, 'sendChat and human chat log must be exposed to the server');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  assert.match(html, /id="adminChatChannel"[\s\S]{0,300}id="adminChatText"/, 'chat composer exists');
  const ui = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.match(ui, /\/api\/admin\/chat\/send/, 'composer posts to the owner-only endpoint');
});

test('OBS player chrome is hidden so only the video and frame show', () => {
  const js = fs.readFileSync(path.join(ROOT, 'public', 'js', 'player.js'), 'utf8');
  assert.match(js, /else document\.body\.classList\.add\('obs'\)/, 'transparent OBS source is marked');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'theme.css'), 'utf8');
  assert.match(css, /body\.page-player\.obs \.stage[\s\S]{0,260}display: none !important;/,
    'idle card, queue and captions must be hidden in OBS');
  assert.match(css, /body\.page-player\.obs \.card\.idle \{ display: none !important; \}/,
    'idle card is hidden in OBS');
});

test('verified media survives a Render restart via Supabase Storage', () => {
  const m = fs.readFileSync(path.join(ROOT, 'lib', 'media.js'), 'utf8');
  assert.match(m, /async function persistBlob\(/, 'checked file is copied to the cloud');
  assert.match(m, /async function streamStored\(/, 'missing local blob falls back to storage');
  assert.match(m, /if \(await streamStored\(req, res, req\.params\.id\)\) return;/,
    'player must receive /media even after a deploy');
  const q = fs.readFileSync(path.join(ROOT, 'lib', 'queue.js'), 'utf8');
  assert.match(q, /const out = await finishBlob\(/, 'upload response waits for the cloud copy');
  assert.ok(q.replace(/\\\//g, '/').includes('storage/v1/object/public/media'),
    'owner result accepts a permanent public media URL');
  const agent = fs.readFileSync(path.join(ROOT, 'tools', 'deep-agent.cjs'), 'utf8');
  assert.ok(agent.includes('object/public/media'), 'agent uploads checked files to permanent storage');
});

test('owner can review every manual chat message sent through the bot', () => {
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(srv, /\/api\/admin\/chat\/log/, 'chat log endpoint exists');
  assert.match(srv, /store\.set\('adminChatLog'/, 'sent messages are persisted');
  assert.match(srv, /login: String\(\(st\.twitch/, 'log records which channel received the message');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  assert.match(html, /id="adminChatLog"/, 'log panel exists');
  const ui = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.match(ui, /loadAdminChatLog\(\)/, 'panel loads the log');
});

test('settings is a separate screen with horizontal tabs and no nested cards', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  assert.match(html, /id="navSettings" data-go="sec-settings"/, 'nav opens its own screen');
  assert.match(html, /<section id="sec-settings">/, 'settings screen exists');
  assert.match(html, /class="set-tabs" id="setTabs"/, 'horizontal settings tabs exist');
  assert.match(html, /class="mod-chips"/, 'compact filter chips replace checkbox cards');
  assert.match(html, /id="newsHeaderSlot"/, 'bell lives in the header');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'theme.css'), 'utf8');
  assert.match(css, /--acc: #9146ff/, 'Twitch accent replaced default violet');
  assert.match(css, /#newsHeaderSlot \.news-host \{ position: static/, 'bell is no longer floating over content');
  const news = fs.readFileSync(path.join(ROOT, 'public', 'js', 'news.js'), 'utf8');
  assert.match(news, /newsHeaderSlot/, 'news script mounts into the header when present');
  assert.match(css, /#allSettings \.field\.check input\[type="checkbox"\]/, 'settings checkboxes render as switches');
  assert.match(html, /class="drop-zone" id="frameDrop"/, 'frame upload uses a drop zone');
  assert.match(html, /id="saveBar"/, 'one save bar for unsaved forms');
  const ui = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.match(html, /Перетащи PNG\/SVG/, 'drop zone copy');
  assert.match(html, /id="playerPill"/, 'player pill exists in the header');
  assert.match(ui, /Плеер не подключён · Открыть окно плеера/, 'offline pill opens the player window');
  assert.match(ui, /openPlayerWindow/, 'player preview buttons share one opener');
});

test('OBS screen is split into link and auto modes with hidden secrets', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  assert.match(html, /id="obsModeTabs"/, 'OBS has explicit mode tabs');
  assert.match(html, /id="obsModeLink"[\s\S]*?id="obsLink" type="password"/, 'OBS link is hidden by default');
  assert.match(html, /id="obsModeAuto"[\s\S]*?id="btnObsConnect"/, 'auto binding lives in its own scenario');
  assert.match(html, /<details class="obs-adv">[\s\S]*?id="obsUrl" type="password"/, 'wss tunnel is a spoiler with hidden address');
  assert.match(html, /id="btnPlayerReload"[^>]*hidden/, 'reload button waits for a connected OBS');
  const ui = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.match(ui, /setObsMode\('auto'\)/, 'OBS quick connect opens the auto scenario');
  assert.match(ui, /setObsConnected\(true/, 'OBS success reflects in the pill');
  assert.match(ui, /reload\.hidden = !on/, 'reload button appears only after connection');
  assert.match(ui, /wireSecretEye\('#btnObsLinkReveal'/, 'link reveal toggles the password field');
  assert.match(html, /id="supportHeaderSlot"/, 'support question mark moved to the header');
  const support = fs.readFileSync(path.join(ROOT, 'public', 'js', 'support.js'), 'utf8');
  assert.match(support, /supportHeaderSlot/, 'support mounts into the header slot');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'theme.css'), 'utf8');
  assert.match(css, /grid-template-columns: minmax\(0, 1\.5fr\) minmax\(280px, 1fr\)/, 'OBS uses two columns on wide screens');
  assert.ok(!/border-left: 3px solid var\(--acc\)/.test(css), 'the purple stripe inner card is gone');
  assert.match(html, /<section id="sec-queue">[\s\S]*?id="streamSummary"[\s\S]*?<\/section>/, 'stream summary lives in the queue screen');
  assert.ok(!/id="sec-obs"[\s\S]{0,2500}id="streamSummary"/.test(html), 'stream summary is not in OBS');
  assert.match(css, /\.summary-grid \{[\s\S]{0,100}repeat\(3, minmax\(0, 1fr\)\)/, 'stream metrics take three equal columns');
});

test('moderation is a flat two-mode screen and 2FA lives in cabinet security', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  const modStart = html.indexOf('<div class="settings-block" id="sp-moder">');
  const modEnd = html.indexOf('<div class="settings-block" id="sp-twitch">');
  assert.ok(modStart > 0 && modEnd > modStart, 'moderation block is present');
  const mod = html.slice(modStart, modEnd);
  assert.match(mod, /<h2 class="mod-title">Модерация<\/h2>/, 'one clear moderation heading');
  assert.match(mod, /data-mod-mode="auto"/, 'automatic mode radio exists');
  assert.match(mod, /data-mod-mode="manual"/, 'manual approval mode radio exists');
  assert.match(mod, /Автоматически[\s\S]*Бот проверяет заказ, чистые треки сразу попадают в очередь\./,
    'automatic mode description fits one line');
  assert.match(mod, /С моим одобрением[\s\S]*После проверки ботом заказ ждёт твоего подтверждения\./,
    'manual mode description fits one line');
  assert.match(mod, /id="botBlock"[\s\S]*id="btnBotToggle"/, 'bot toggle is a separate switch row');
  assert.match(mod, /id="modFiltersForm"[\s\S]*class="mod-chips"/, 'blocked categories stay compact chips');
  assert.ok(!mod.includes('id="adminPendingWrap"'), 'global pending queue is not buried in moderation settings');
  assert.match(html, /<section id="sec-queue">[\s\S]*?id="adminPendingWrap"[\s\S]*?id="adminPendingBox"/,
    'cross-channel pending approvals live in the Queue tab');
  for (const gone of ['qAdminWrap', 'btnAdminMod', 'btnMod', 'setManualApprove', 'adminModMode', 'modHint']) {
    assert.ok(!mod.includes(gone), `duplicated moderation control ${gone} is gone`);
  }
  assert.ok(!mod.includes('mfa'), '2FA is not in moderation anymore');

  const cabStart = html.indexOf('<section id="sec-cabinet">');
  const cabEnd = html.indexOf('</section>', cabStart);
  assert.ok(cabStart > 0 && cabEnd > cabStart, 'cabinet section exists');
  const cab = html.slice(cabStart, cabEnd);
  assert.match(cab, /id="mfaCard"[\s\S]*Безопасность[\s\S]*id="mfaStatus"[\s\S]*id="btnMfaSetup"[\s\S]*id="mfaSetupWrap"[\s\S]*id="btnMfaEnable"/,
    '2FA moved into cabinet under security');

  const ui = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.match(ui, /function modModeOf\(s\)/, 'two modes map onto existing server flags');
  assert.match(ui, /function paintModMode\(mode\)/, 'moderation mode is rendered from state');
  assert.match(ui, /async function saveModMode\(mode\)/, 'mode switch saves moderation flags');
  assert.match(ui, /mode === 'manual'[\s\S]*requireModeration: true, botManualApprove: true/,
    'manual mode requires approval after bot check');
  assert.match(ui, /requireModeration: botOn, botManualApprove: false/,
    'automatic mode lets the bot queue clean tracks');
  assert.match(ui, /if \(wrap\) wrap\.hidden = !show/, 'pending queue visibility follows owner role only');
  assert.match(ui, /setInterval\(loadAdminPending, 4000\)/, 'pending queue auto-refreshes every 4s');
  assert.match(ui, /classList\.toggle\('is-empty', !items\.length\)/, 'pending empty state is compact');
  assert.ok(!/toggleModeration|#btnAdminMod|#setManualApprove|#qAdminWrap/.test(ui),
    'old duplicated moderation handlers are gone');
  assert.match(ui, /mfaCard\.hidden = false/, 'owner sees security card in cabinet');
  assert.match(ui, /function setSettingsTab\(id\)[\s\S]*?s\.hidden = s\.id !== id/,
    'settings show only the selected tab block');
  assert.match(ui, /if \(firstSetTab\) setSettingsTab\(firstSetTab\.dataset\.set\)/,
    'settings tabs are applied on first load too');

  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'theme.css'), 'utf8');
  assert.match(css, /#sec-settings:not\(#sec-obs\):not\(#sec-queue\) \{ max-width: 1080px; \}/,
    'settings workspace is 1000–1100px wide');
  assert.match(css, /#allSettings \.settings-block#sp-moder \{[\s\S]*?border: 0;/, 'moderation has no outer card');
  assert.match(css, /#sp-moder \.mod-switch\.on \{ background: var\(--acc\)/, 'bot switch uses accent for active state');
  assert.match(css, /#sp-moder #modFiltersForm label\.field\.check:has\(input:checked\)/,
    'active filter chips use accent state');
  assert.match(css, /#sp-moder \.mod-pending\.is-empty \{ display: flex/, 'empty pending state is one line');
});

test('cabinet is split into three tabs with a two-column overview and wide history', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  const cabStart = html.indexOf('<section id="sec-cabinet">');
  const cabEnd = html.indexOf('</section>', cabStart);
  const cab = html.slice(cabStart, cabEnd);
  assert.match(cab, /id="cabTabs"[\s\S]*data-cab="cab-overview"[\s\S]*data-cab="cab-orders"[\s\S]*data-cab="cab-analytics"/,
    'cabinet has three tabs');
  assert.match(cab, /id="cabBalance"[\s\S]*id="stCoins"/, 'balance is shown once in the cabinet header');
  assert.ok(!cab.includes('id="voBalance"') && !cab.includes('id="dailyBalance"'),
    'balance is not duplicated in the order and bonus cards');
  assert.match(cab, /class="cab-grid"[\s\S]*id="viewerOrderCard"[\s\S]*id="dailyCard"[\s\S]*id="dailyGrid"[\s\S]*id="btnDailyClaim"/,
    'order and compact bonus sit side by side with a collapsible calendar');
  assert.match(cab, /Мой канал[\s\S]*Что заказывали у меня[\s\S]*Моя активность[\s\S]*Что я заказывал на других каналах/,
    'channel and viewer statistics are explicitly separated');
  assert.match(cab, /data-mo-filter="interrupted"/, 'interrupted orders have their own filter');
  for (const gone of ['btnAddTrack', 'btnSkip', 'btnPlayerReloadQuick', 'btnObsQuick', 'btnPlayer"', 'moSpent', 'moTips']) {
    assert.ok(!cab.includes(gone), `duplicated cabinet control ${gone} is gone`);
  }
  const ui = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.match(ui, /function setCabTab\(id\)/, 'cabinet tabs switch between blocks');
  assert.match(ui, /interrupted: 'Прервано'/, 'status labels are unified');
  assert.match(ui, /dailyMore/, 'daily calendar expands on demand');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'theme.css'), 'utf8');
  assert.match(css, /section#sec-cabinet[^\n]*\n[^\n]*\n[^\n]*\n[^\n]*max-width: 1240px/,
    'cabinet uses the wider content grid');
  assert.match(css, /\.cab-grid \{[\s\S]{0,120}grid-template-columns: minmax\(0, 1\.6fr\) minmax\(280px, 1fr\)/,
    'overview is two columns');
});

test('library and shop are merged into one tools screen with frame previews', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  assert.match(html, /id="navShop"[^>]*>[\s\S]{0,120}Инструменты/, 'one nav item replaces Library and Shop');
  assert.ok(!html.includes('id="navLibrary"') && !html.includes('id="sec-library"'),
    'the duplicated library screen is gone');
  assert.ok(!html.includes('class="soon">free'), 'the free badge next to the nav item is gone');
  const shopStart = html.indexOf('<section id="sec-shop">');
  const shopEnd = html.indexOf('<section id="sec-search">', shopStart);
  const shop = html.slice(shopStart, shopEnd);
  assert.match(shop, /Все инструменты бесплатны/, 'one free line replaces repeated badges');
  assert.match(shop, /id="toolsConnected"[\s\S]*id="libList"/, 'connected tools section exists');
  assert.match(shop, /id="toolsCatalog"[\s\S]*class="tool-preview"/, 'catalog has real previews');
  assert.match(shop, /data-tool-frame="gold"[\s\S]*frame-gold\.svg/, 'frames preview their images');
  assert.match(shop, /data-shop-open="packs"[\s\S]*panels\/random-reward-preview\.svg/, 'widget preview uses a real screenshot');
  assert.ok(!shop.includes('data-shop-open="rating"'), 'the rating widget stays disabled until it is fixed');
  assert.ok(!/shop-tile-logo|покупка не нужна|Подключение в один клик/.test(shop),
    'placeholder letters and repeated free copy are gone');
  const ui = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.match(ui, /function activeFrameOf\(s\)/, 'active frame is separated from added items');
  assert.match(ui, /используется в плеере/, 'active frame status is explicit');
  assert.match(ui, /btn\.textContent = active \? 'Используется' : 'Выбрать'/, 'only one frame is active at a time');
  assert.match(ui, /async function chooseLib\(id, btn\)/, 'catalog uses the same API as connected tools');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'theme.css'), 'utf8');
  assert.match(css, /\.tool-preview \{[\s\S]{0,120}aspect-ratio: 16 \/ 9/, 'frame previews are 16:9');
});

test('avatar brain has persona, memory, safe web lookup and emotion commands', () => {
  const brain = require('../lib/avatar-brain.cjs');
  assert.ok(brain.DEFAULT_PERSONA.length > 40, 'neutral test persona exists before character is chosen');
  assert.equal(brain.safeUrl('https://ru.wikipedia.org/w/api.php?a=1'), 'https://ru.wikipedia.org/w/api.php?a=1');
  assert.equal(brain.safeUrl('http://ru.wikipedia.org/'), null, 'plain http is refused');
  assert.equal(brain.safeUrl('https://127.0.0.1/admin'), null, 'internal hosts are refused');
  assert.equal(brain.safeUrl('https://evil.example/x'), null, 'unknown hosts are refused');
  assert.equal(brain.parseTool('{"tool":"search","query":"аниме"}'), 'search');
  assert.equal(brain.parseTool('просто фраза'), null);
  assert.equal(brain.emotionOf('хахаха 😂'), 'laugh');
  assert.equal(brain.emotionOf('ого, невероятно!'), 'surprised');
  assert.equal(brain.emotionOf('привет', 'order'), 'excited');
  assert.equal(brain.sanitize('"Привет, чат! https://evil.test !giveaway"'), 'Привет, чат!');
  brain.clearMemory('t1');
  brain.remember('t1', 'user', 'привет');
  brain.remember('t1', 'assistant', 'привет-привет');
  assert.equal(brain.memoryOf('t1').length, 2);
  const ui = fs.readFileSync(path.join(ROOT, 'lib', 'queue.js'), 'utf8');
  assert.match(ui, /app\.post\('\/api\/avatar\/think'/, 'think endpoint is registered');
  assert.match(ui, /function broadcastAvatar\(ctx, cmd\)/, 'avatar commands are broadcast to the tenant only');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'avatar.html'), 'utf8');
  assert.match(html, /src="\/js\/avatar\.js"/, 'overlay uses an external script');
  assert.ok(brain.CHARACTER.name && brain.DEFAULT_PERSONA.includes(brain.CHARACTER.name), 'character has a name and persona');
  assert.equal(typeof brain.describeScene, 'function', 'eyes describe the frame');
  assert.equal(typeof brain.describeAudio, 'function', 'ears describe the audio');
  const disc = fs.readFileSync(path.join(ROOT, 'lib', 'avatar-discord.cjs'), 'utf8');
  assert.match(disc, /DISCORD_BOT_TOKEN/, 'discord bot uses a bot token, never a user token');
  assert.match(disc, /VOICE_STATE_UPDATE/, 'discord bot reads voice channel members');
  const appUi = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.match(appUi, /setAvatarEnabled/, 'tools screen has an avatar toggle');
  assert.match(appUi, /btnAvatarTest/, 'tools screen can test a line');
  assert.match(appUi, /btnAvatarSay/, 'tools screen can talk to Aya directly');
  const appHtml = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  assert.match(appHtml, /id="avatarSayInput"/, 'Aya dialog has a message input');
  const catalog = appHtml.slice(appHtml.indexOf('id="toolsCatalogGrid"'), appHtml.indexOf('id="toolsConnected"') > 0 ? appHtml.indexOf('id="toolsCatalogGrid"') + 6000 : appHtml.length);
  assert.ok(!catalog.includes('data-shop-open="rating"'), 'disabled rating widget is not offered in tools catalog');
  const mem = fs.readFileSync(path.join(ROOT, 'lib', 'avatar-memory.cjs'), 'utf8');
  assert.match(mem, /SUPABASE_SERVICE_ROLE_KEY/, 'avatar memory uses Supabase superbase');
  assert.match(mem, /avatar:mem:/, 'dialogue memory is stored per channel');
  assert.match(mem, /avatar:fact:/, 'internet facts are cached');
});

test('owner has a private live bot log screen', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  assert.match(html, /data-owner-tab="bots"/, 'admin has a bot log tab');
  assert.match(html, /id="botLog"/, 'bot log panel exists');
  const ui = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.match(ui, /\/api\/owner\/bot-log/, 'owner log is loaded from a dedicated endpoint');
  assert.match(ui, /setInterval\(loadBotLog, 5000\)/, 'log refreshes automatically');
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(srv, /app\.get\('\/api\/owner\/bot-log'/, 'owner bot log route exists');
  assert.match(srv, /u\.role !== 'owner'.*403/, 'only owner can read the bot log');
  const store = fs.readFileSync(path.join(ROOT, 'lib', 'store-cloud.js'), 'utf8');
  assert.match(store, /DIRECT_SUPA/, 'direct Supabase backend keeps state and sessions alive');
});

test('owner can audit an account sessions and messages', () => {
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(srv, /\/api\/admin\/account\/audit/, 'audit endpoint exists');
  assert.match(srv, /ip: String\(ip \|\| ''\)\.slice\(0, 80\)/, 'new sessions record the IP');
  assert.match(srv, /store\.kvGet\('sess:' \+ s\.h\)/, 'audit reads session metadata');
  const tw = fs.readFileSync(path.join(ROOT, 'lib', 'twitch-rewards.js'), 'utf8');
  assert.match(tw, /store\.set\('aiChatLog'/, 'AI replies are logged for audit');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  assert.match(html, /id="auditUser"[\s\S]{0,300}id="auditList"/, 'audit panel exists');
  const ui = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.match(ui, /\/api\/admin\/account\/audit/, 'panel queries the audit endpoint');
  assert.match(tw, /rememberHumanChat\(/, 'human chat messages are recorded');
  assert.match(srv, /getHumanChat\(\)/, 'audit includes what the person wrote themselves');
  assert.match(ui, /Сам писал в @/, 'panel shows the human messages');
});

test('show-art: кнопка владельца, endpoint и полноэкранный показ в плеере', () => {
  const appHtml = fs.readFileSync(path.join(ROOT, 'public', 'app.html'), 'utf8');
  assert.match(appHtml, /id="ownerArtPanel" hidden/, 'панель арта скрыта по умолчанию');
  assert.match(appHtml, /id="ownerArtFile"/, 'загрузка файла с компьютера');
  assert.match(appHtml, /id="btnOwnerArt"/, 'кнопка показа');
  assert.match(appHtml, /только для тебя/);

  const appJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.match(appJs, /\/api\/admin\/show-art/, 'кнопка должна звать endpoint');
  assert.match(appJs, /function paintOwnerArt\(show\)/, 'панель видна только владельцу');
  assert.match(appJs, /readAsDataURL/, 'файл уходит как base64');

  const queueJs = fs.readFileSync(path.join(ROOT, 'lib', 'queue.js'), 'utf8');
  assert.match(queueJs, /app\.post\('\/api\/admin\/show-art'/, 'endpoint существует');
  assert.match(queueJs, /Только для владельца/, 'доступ только владельцу или боту-исполнителю');
  assert.match(queueJs, /kind: 'showcase'/, 'заказ помечается как showcase');
  assert.match(queueJs, /priority: true/, 'арт идёт с приоритетом');
  assert.match(queueJs, /registerBlob\(buffer, m\[1\], 'show-art'\)/, 'файл сохраняется как /media/');
  assert.match(queueJs, /\(i\.kind === 'random' \|\| i\.kind === 'showcase'\) \? \(i\.thumb \|\| ''\)/,
    'pubItem не подставляет YouTube-превью арту');

  const serverJs = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(serverJs, /\/api\/admin\/show-art' \? jsonUpload/, 'арт-файлы требуют увеличенного лимита тела');

  const playerJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'player.js'), 'utf8');
  assert.match(playerJs, /kind === 'showcase'/, 'плеер различает showcase');
  assert.match(playerJs, /function startShowcase\(t\)/, 'есть старт показа арта');
  assert.match(playerJs, /'showcase-on'/, 'CSS-класс показа ставится и снимается');

  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'theme.css'), 'utf8');
  assert.match(css, /showcase-on #showcaseArt/, 'арт-«наклейка» показывается в том же плеере');
  assert.match(css, /showcase-on #showcaseArt { display: block; }/, 'показ включается классом showcase-on');
  assert.ok(!css.includes('obs.showcase-on #visual'), 'арт не должен открывать скрытый в OBS #visual');

  const playerHtml = fs.readFileSync(path.join(ROOT, 'public', 'player.html'), 'utf8');
  assert.match(playerHtml, /id="showcaseArt"/, 'в плеере есть элемент для арта');
});
