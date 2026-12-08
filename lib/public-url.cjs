// Публичный адрес сайта — тот, что попадает в ссылки для браузера и OBS.
//
// Исторически в PUBLIC_URL был адрес Cloudflare Worker (*.workers.dev). Этот
// домен режут российские провайдеры на уровне DPI, а прямой адрес Render
// (RENDER_EXTERNAL_URL, его Render подставляет сам) у них открывается. Поэтому
// workers.dev больше не используется как публичный адрес: если PUBLIC_URL
// указывает на него, берём адрес Render.
//
// Свой домен задаётся через PUBLIC_URL и имеет приоритет — как только он
// появится, workers.dev-проверка перестанет срабатывать.
function hostOf(value) {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function resolvePublicUrl(env = process.env, port = 3000) {
  const clean = v => String(v || '').trim().replace(/\/+$/, '');
  const explicit = clean(env.PUBLIC_URL);
  const render = clean(env.RENDER_EXTERNAL_URL);
  const local = `http://localhost:${port}`;
  const onWorkersDev = /(^|\.)workers\.dev$/.test(hostOf(explicit));
  if (explicit && !onWorkersDev) return explicit;
  if (render) return render;
  return explicit || local;
}

module.exports = { resolvePublicUrl };
