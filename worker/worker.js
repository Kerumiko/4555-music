// Cloudflare Worker 4555-site: /state и /origin — KV-хранилище, остальное —
// прокси на Render (включая WebSocket). Bindings: ORIGIN (text), STATE (KV),
// STATE_KEY (text), ORIGIN_SECRET (secret, необязательный: тот же, что в env Render).
// Добавлено: x-client-ip из cf-connecting-ip + подпись x-origin-auth.
var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// worker.js
var DEFAULT_ORIGIN = "http://free.cloudblaze.org:13961";
async function resolveOrigin(env) {
  try {
    const o = await env.STATE.get("origin");
    if (o && /^https?:\/\//.test(o)) return o.replace(/\/$/, "");
  } catch {
  }
  return String(env.ORIGIN || DEFAULT_ORIGIN).replace(/\/$/, "");
}
__name(resolveOrigin, "resolveOrigin");
var worker_default = {
  async fetch(request, env) {
    const u = new URL(request.url);
    if (u.pathname === "/state") {
      if (request.headers.get("x-state-key") !== String(env.STATE_KEY || "")) {
        return new Response("forbidden", { status: 403 });
      }
      const ns = (request.headers.get("x-state-ns") || "").replace(/[^a-z0-9_-]/gi, "").slice(0, 32);
      const kvKey = "app" + (ns ? ":" + ns : "");
      const jsonHeaders = { "content-type": "application/json" };
      const ok = () => new Response('{"ok":true}', { headers: jsonHeaders });
      // Supabase (Postgres) — основной источник. У бесплатного KV лимит 1000
      // записей в сутки на аккаунт, его хватало на несколько часов работы.
      const supaUrl = String(env.SUPABASE_URL || "").replace(/\/$/, "");
      const supaKey = String(env.SUPABASE_SERVICE_ROLE_KEY || "");
      const supaH = () => ({ apikey: supaKey, authorization: "Bearer " + supaKey, "content-type": "application/json" });
      if (supaUrl && supaKey) {
        if (request.method === "GET") {
          try {
            const r = await fetch(`${supaUrl}/rest/v1/state?select=data&id=eq.${encodeURIComponent(kvKey)}`, { headers: supaH() });
            if (r.ok) {
              const rows = await r.json();
              if (rows.length && rows[0].data != null) {
                const data = rows[0].data;
                return new Response(typeof data === "string" ? data : JSON.stringify(data), { headers: jsonHeaders });
              }
              return new Response("{}", { headers: jsonHeaders });
            }
          } catch (e) { /* ниже запасной путь через D1/KV */ }
        }
        if (request.method === "PUT") {
          const body = await request.text();
          let data;
          try { data = JSON.parse(body); } catch (e) { data = body; }
          const r = await fetch(`${supaUrl}/rest/v1/state`, {
            method: "POST",
            headers: { ...supaH(), Prefer: "resolution=merge-duplicates,return=minimal" },
            body: JSON.stringify([{ id: kvKey, data, updated_at: new Date().toISOString() }])
          });
          if (!r.ok) return new Response(JSON.stringify({ error: "supabase HTTP " + r.status }), { status: 500, headers: jsonHeaders });
          return ok();
        }
      }
      // D1 — запасной путь, если секреты Supabase не заданы.
      // в сутки на аккаунт, и при наплыве заказов состояние переставало
      // сохраняться. KV оставляем только как запасной путь и для сессий.
      const d1 = env.DB && env.DB.prepare ? env.DB : null;
      const upsert = d1 && d1.prepare(
        "INSERT INTO state (id, data, updated_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at"
      );
      if (request.method === "GET") {
        let val = null;
        if (d1) {
          try {
            const row = await d1.prepare("SELECT data FROM state WHERE id = ?").bind(kvKey).first();
            if (row && row.data) val = row.data;
          } catch (e) { /* таблица ещё не создана — читаем KV */ }
        }
        if (!val) {
          val = await env.STATE.get(kvKey);
          // Первый запуск: переносим старый снимок из KV в D1, чтобы после
          // рестарта сервер не нашёл пустую базу.
          if (val && upsert) {
            try { await upsert.bind(kvKey, val, new Date().toISOString()).run(); } catch (e) { /* следующая запись всё равно перезапишет */ }
          }
        }
        return new Response(val || "{}", { headers: jsonHeaders });
      }
      if (request.method === "PUT") {
        const body = await request.text();
        if (upsert) {
          try {
            await upsert.bind(kvKey, body, new Date().toISOString()).run();
            return ok();
          } catch (e) {
            return new Response(JSON.stringify({ error: "D1: " + e.message }), { status: 500, headers: jsonHeaders });
          }
        }
        await env.STATE.put(kvKey, body);
        return ok();
      }
      return new Response("method not allowed", { status: 405 });
    }
    if (u.pathname === "/origin") {
      if (request.headers.get("x-state-key") !== String(env.STATE_KEY || "")) {
        return new Response("forbidden", { status: 403 });
      }
      if (request.method === "GET") {
        const o = await env.STATE.get("origin");
        return new Response(
          JSON.stringify({ origin: o || null, fallback: String(env.ORIGIN || "") }),
          { headers: { "content-type": "application/json" } }
        );
      }
      if (request.method === "PUT") {
        const body = (await request.text()).trim().replace(/\/$/, "");
        if (!/^https?:\/\//.test(body)) return new Response('{"error":"bad url"}', { status: 400 });
        await env.STATE.put("origin", body);
        return new Response(
          '{"ok":true,"origin":' + JSON.stringify(body) + "}",
          { headers: { "content-type": "application/json" } }
        );
      }
      return new Response("method not allowed", { status: 405 });
    }
    if (u.pathname === "/config/token-key") {
      // Ключ шифрования токенов лежит в Worker как secret (не виден в биндингах).
      // Отдаём его только тому, кто знает STATE_KEY — тем же, кто читает state.
      if (request.headers.get("x-state-key") !== String(env.STATE_KEY || "")) {
        return new Response("forbidden", { status: 403 });
      }
      const key = String(env.TOKEN_KEY || "");
      if (!key) return new Response("no key", { status: 404 });
      return new Response(key, { headers: { "content-type": "text/plain" } });
    }
    if (u.pathname.startsWith("/kv/")) {
      if (request.headers.get("x-state-key") !== String(env.STATE_KEY || "")) {
        return new Response("forbidden", { status: 403 });
      }
      const key = decodeURIComponent(u.pathname.slice(4));
      // Только сессии: этот маршрут не должен давать доступ к произвольным ключам KV.
      if (!/^(sess:[a-f0-9]{64}|sessidx:[A-Za-z0-9_-]{1,64})$/.test(key)) {
        return new Response("bad key", { status: 400 });
      }
      const sUrl = String(env.SUPABASE_URL || "").replace(/\/$/, "");
      const sKey = String(env.SUPABASE_SERVICE_ROLE_KEY || "");
      const sH = () => ({ apikey: sKey, authorization: "Bearer " + sKey, "content-type": "application/json" });
      if (sUrl && sKey) {
        if (request.method === "GET") {
          const r = await fetch(`${sUrl}/rest/v1/kv?select=value,exp&key=eq.${encodeURIComponent(key)}`, { headers: sH() });
          if (!r.ok) return new Response("supabase HTTP " + r.status, { status: 500 });
          const rows = await r.json();
          if (!rows.length) return new Response("null", { status: 404, headers: { "content-type": "application/json" } });
          const value = rows[0].value;
          return new Response(typeof value === "string" ? value : JSON.stringify(value), { headers: { "content-type": "application/json" } });
        }
        if (request.method === "PUT") {
          const body = await request.text();
          let value;
          try { value = JSON.parse(body); } catch (e) { value = body; }
          const ttl = Number(u.searchParams.get("ttl") || 0);
          const exp = ttl > 0 ? Date.now() + Math.max(60, Math.round(ttl)) * 1000 : 0;
          const r = await fetch(`${sUrl}/rest/v1/kv`, {
            method: "POST",
            headers: { ...sH(), Prefer: "resolution=merge-duplicates,return=minimal" },
            body: JSON.stringify([{ key, value, exp }])
          });
          if (!r.ok) return new Response("supabase HTTP " + r.status, { status: 500 });
          return new Response('{"ok":true}', { headers: { "content-type": "application/json" } });
        }
        if (request.method === "DELETE") {
          const r = await fetch(`${sUrl}/rest/v1/kv?key=eq.${encodeURIComponent(key)}`, { method: "DELETE", headers: sH() });
          if (!r.ok) return new Response("supabase HTTP " + r.status, { status: 500 });
          return new Response('{"ok":true}', { headers: { "content-type": "application/json" } });
        }
        return new Response("method not allowed", { status: 405 });
      }
      if (request.method === "GET") {
        const val = await env.STATE.get(key);
        return val === null
          ? new Response("null", { status: 404, headers: { "content-type": "application/json" } })
          : new Response(val, { headers: { "content-type": "application/json" } });
      }
      if (request.method === "PUT") {
        const body = await request.text();
        const ttl = Number(u.searchParams.get("ttl") || 0);
        await env.STATE.put(key, body, ttl > 0 ? { expirationTtl: Math.max(60, Math.round(ttl)) } : undefined);
        return new Response('{"ok":true}', { headers: { "content-type": "application/json" } });
      }
      if (request.method === "DELETE") {
        await env.STATE.delete(key);
        return new Response('{"ok":true}', { headers: { "content-type": "application/json" } });
      }
      return new Response("method not allowed", { status: 405 });
    }
    const origin = await resolveOrigin(env);
    const fallback = String(env.ORIGIN || "").replace(/\/$/, "");
    if (request.headers.get("Upgrade") === "websocket") {
      const target = new URL(u.pathname + u.search, origin);
      target.protocol = origin.startsWith("https:") ? "wss:" : "ws:";
      let upstream;
      try {
        upstream = new WebSocket(target.toString());
      } catch (e) {
        return new Response("WebSocket upstream error", { status: 502 });
      }
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      server.accept();
      upstream.addEventListener("message", (e) => {
        try {
          server.send(e.data);
        } catch {
        }
      });
      server.addEventListener("message", (e) => {
        try {
          upstream.send(e.data);
        } catch {
        }
      });
      upstream.addEventListener("close", () => {
        try {
          server.close();
        } catch {
        }
      });
      server.addEventListener("close", () => {
        try {
          upstream.close();
        } catch {
        }
      });
      upstream.addEventListener("error", () => {
        try {
          server.close();
        } catch {
        }
      });
      return new Response(null, { status: 101, webSocket: client });
    }
    async function proxy(originUrl) {
      const target = new URL(u.pathname + u.search, originUrl).toString();
      const headers = new Headers(request.headers);
      try {
        headers.set("Host", new URL(originUrl).host);
      } catch {
      }
      headers.set("User-Agent", "4555-worker");
      headers.set("bypass-tunnel-reminder", "true");
      headers.set("ngrok-skip-browser-warning", "true");
      // Настоящий IP зрителя: подписываем секретом, иначе заголовок можно подделать.
      headers.set("x-client-ip", request.headers.get("cf-connecting-ip") || "");
      if (env.ORIGIN_SECRET) headers.set("x-origin-auth", String(env.ORIGIN_SECRET));
      const res = await fetch(target, {
        method: request.method,
        headers,
        body: request.body,
        redirect: "manual"
      });
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers
      });
    }
    __name(proxy, "proxy");
    try {
      return await proxy(origin);
    } catch (e) {
      if (!fallback || fallback === origin) throw e;
      return await proxy(fallback);
    }
  }
};
export {
  worker_default as default
};
//# sourceMappingURL=worker.js.map
