// 4555 uptime — внешний монитор Render.
//
// Зачем: бесплатный инстанс Render засыпает после ~15 минут без запросов, и
// первый зритель ждёт 30–50 секунд холодного старта. Раньше его будил
// локальный Планировщик (tools/ping.cjs), то есть пока компьютер включён.
// Cron Trigger Cloudflare работает без машины владельца.
//
// Что делает: каждые 5 минут дергает ORIGIN/api/health, пишет в KV последний
// результат и историю смен состояния. У бесплатного KV лимит 1000 записей в
// сутки, поэтому «здоровые» проверки в историю не попадают: только смена
// состояния и часовой heartbeat.

const KEY_LAST = 'uptime:last';
const KEY_EVENTS = 'uptime:events';
const TIMEOUT_MS = 20000;
const HEARTBEAT_MS = 3600e3;
const EVENTS_MAX = 40;

function originOf(env) {
  return String(env.ORIGIN || 'https://four555-music.onrender.com').replace(/\/+$/, '');
}

async function probe(origin) {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(origin + '/api/health', {
      signal: ctrl.signal,
      cf: { cacheTtl: 0 }
    });
    let v = null;
    try {
      const j = await r.json();
      v = (j && j.v) || null;
    } catch {}
    return { ok: r.ok, status: r.status, ms: Date.now() - started, v, at: Date.now() };
  } catch (e) {
    return {
      ok: false, status: 0, ms: Date.now() - started, v: null, at: Date.now(),
      error: String((e && e.message) || e).slice(0, 200)
    };
  } finally {
    clearTimeout(timer);
  }
}

async function check(env) {
  const origin = originOf(env);
  const res = await probe(origin);
  const kv = env.UPTIME;
  if (kv) {
    try {
      const prev = await kv.get(KEY_LAST, 'json');
      const changed = !prev || Boolean(prev.ok) !== Boolean(res.ok);
      const stale = !prev || res.at - Number(prev.at || 0) > HEARTBEAT_MS;
      // Пишем историю редко: сбои и восстановления видны, а суточный лимит KV цел.
      if (changed || stale) {
        const events = (await kv.get(KEY_EVENTS, 'json')) || [];
        events.unshift(res);
        await kv.put(KEY_EVENTS, JSON.stringify(events.slice(0, EVENTS_MAX)));
      }
      await kv.put(KEY_LAST, JSON.stringify(res));
    } catch (e) {
      console.log('[uptime] kv error: ' + ((e && e.message) || e));
    }
  }
  console.log(`[uptime] ${res.ok ? 'ok' : 'fail'} status=${res.status} ${res.ms}ms v=${res.v || '-'}`);
  return res;
}

function page(last, events, origin) {
  const ok = last && last.ok;
  const color = last ? (ok ? '#3ddc84' : '#ff5c5c') : '#8b8b8b';
  const label = last ? (ok ? 'Render отвечает' : 'Render не отвечает') : 'Проверок ещё не было';
  const rows = (events || []).slice(0, 12).map(e => {
    const when = new Date(e.at).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
    const mark = e.ok ? 'ok' : 'fail';
    return `<tr><td>${when}</td><td class="${mark}">${mark}</td><td>${e.status || '—'}</td><td>${e.ms} ms</td><td>${e.v || '—'}</td></tr>`;
  }).join('');
  const lastAt = last ? new Date(last.at).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }) : '—';
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="30">
<title>4555 uptime</title>
<style>
:root{color-scheme:dark}
body{margin:0;padding:32px 20px;background:#111214;color:#e8e8e8;font:15px/1.5 system-ui,Segoe UI,Roboto,sans-serif}
.wrap{max-width:720px;margin:0 auto}
h1{font-size:18px;font-weight:600;margin:0 0 4px}
.sub{color:#8b8b8b;font-size:13px;margin-bottom:24px}
.badge{display:inline-flex;align-items:center;gap:10px;padding:14px 18px;border-radius:12px;background:#1a1c1f;border:1px solid #26292d;font-size:16px;font-weight:600}
.dot{width:10px;height:10px;border-radius:50%;background:${color};box-shadow:0 0 12px ${color}}
dl{display:grid;grid-template-columns:auto 1fr;gap:8px 16px;margin:24px 0;font-size:14px}
dt{color:#8b8b8b}
dd{margin:0;font-variant-numeric:tabular-nums}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #23262a}
th{color:#8b8b8b;font-weight:500}
.ok{color:#3ddc84}.fail{color:#ff5c5c}
code{color:#b9c4ff}
</style></head><body><div class="wrap">
<h1>4555 — монитор Render</h1>
<div class="sub">Проверка каждые 5 минут по Cron Trigger Cloudflare · <code>${origin}/api/health</code></div>
<div class="badge"><span class="dot"></span>${label}</div>
<dl>
<dt>Последняя проверка</dt><dd>${lastAt}</dd>
<dt>Ответ</dt><dd>${last ? (last.status || '—') + ' · ' + last.ms + ' ms' : '—'}</dd>
<dt>Версия сервера</dt><dd>${(last && last.v) || '—'}</dd>
<dt>Страница обновляется</dt><dd>каждые 30 с</dd>
</dl>
${rows ? `<table><thead><tr><th>Когда</th><th>Итог</th><th>Код</th><th>Время</th><th>Версия</th></tr></thead><tbody>${rows}</tbody></table>` : '<div class="sub">История пуста: сбоев не было.</div>'}
</div></body></html>`;
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(check(env));
  },

  async fetch(request, env) {
    const u = new URL(request.url);
    const origin = originOf(env);
    const kv = env.UPTIME;

    // Живая проверка по запросу: cron не умеет запускаться вручную, а проверить
    // монитор сразу после деплоя нужно.
    if (u.pathname === '/status' || u.pathname === '/' || u.pathname === '/probe') {
      const live = u.searchParams.get('probe') === '1' || u.pathname === '/probe';
      const last = live ? await check(env) : (kv ? await kv.get(KEY_LAST, 'json') : null);
      const events = kv ? await kv.get(KEY_EVENTS, 'json') : [];
      if (u.pathname === '/status' || u.pathname === '/probe') {
        return new Response(JSON.stringify({ origin, last, events: events || [] }, null, 2), {
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
        });
      }
      return new Response(page(last, events || [], origin), {
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }
      });
    }

    return new Response('4555 uptime\n', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
};
