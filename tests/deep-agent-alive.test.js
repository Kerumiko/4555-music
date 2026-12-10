'use strict';
// Агент глубокого досмотра должен подтверждать серверу, что он жив, даже когда
// все воркеры заняты.
//
// Баг: «живость» агента определялась только опросами очереди (/api/deep/next).
// Когда все воркеры уходили в длинную проверку, опросов не было — сервер
// считал агент мёртвым, снимал шлюз и выпускал в OBS ролик, который ещё
// проверялся. Теперь у агента отдельный таймер пинга живости.
const { test } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('агент пингует живость, пока все воркеры заняты', async () => {
  const hits = { alive: 0, next: 0, nextPending: 0, reset: 0 };
  // Отвечаем на «опрос очереди» с задержкой: воркер висит в запросе и
  // очередь не опрашивает — ровно та ситуация, в которой агент раньше
  // казался серверу мёртвым.
  const server = http.createServer((req, res) => {
    const url = req.url || '';
    res.setHeader('content-type', 'application/json');
    if (url === '/api/deep/next') {
      hits.next++;
      hits.nextPending++;
      setTimeout(() => {
        hits.nextPending--;
        try { res.end(JSON.stringify({ ok: true, item: null })); } catch {}
      }, 20000);
      return;
    }
    if (url === '/api/deep/alive') { hits.alive++; res.end(JSON.stringify({ ok: true })); return; }
    if (url === '/api/deep/reset') { hits.reset++; res.end(JSON.stringify({ ok: true, requeued: 0 })); return; }
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'deepagent-'));
  const child = spawn(process.execPath, ['tools/deep-agent.cjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DEEP_BASES: `http://127.0.0.1:${port}`,
      DEEP_RUNTIME_DIR: runtime,
      // Без ключа агент штатно завершается, и в CI (где нет .env) тест
      // проверял бы не пинг живости, а этот отказ. Локальному серверу-заглушке
      // ключ не нужен, поэтому подставляем фиктивный.
      BOT_KEY: 'test-key',
      DEEP_ALIVE_PING_MS: '1000',
      DEEP_PARALLEL: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  try {
    // Ждём, пока воркер зависнет на опросе очереди, а агент начнёт пинговать.
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && !(hits.nextPending > 0 && hits.alive >= 3)) await sleep(200);
    assert.ok(hits.nextPending > 0, 'воркер должен висеть на опросе очереди');
    assert.ok(hits.alive >= 3,
      `агент должен подтверждать живость, пока очередь не опрашивается (пингов: ${hits.alive})`);
  } finally {
    try { child.kill('SIGKILL'); } catch {}
    await new Promise(r => server.close(r));
    try { fs.rmSync(runtime, { recursive: true, force: true }); } catch {}
  }
});
