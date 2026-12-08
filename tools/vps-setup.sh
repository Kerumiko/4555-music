#!/usr/bin/env bash
# Установка локального агента досмотра на чистый Ubuntu VPS.
# Запуск: bash vps-setup.sh   (нужен root или sudo)
# Секреты в файл не пишутся: .env создаётся отдельно, см. подсказку в конце.
set -euo pipefail

REPO="${REPO:-https://github.com/Kerumiko/4555-music.git}"
DIR="${DIR:-/opt/4555}"
SERVICE_USER="${SERVICE_USER:-4555}"

echo "== пакеты =="
apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ffmpeg git curl ca-certificates >/dev/null

if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -lt 22 ]; then
  echo "== node 22 =="
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs >/dev/null
fi
echo "node: $(node -v) | npm: $(npm -v) | ffmpeg: $(ffmpeg -version | head -1 | cut -d' ' -f1-3)"

echo "== код =="
mkdir -p "$DIR"
if [ ! -d "$DIR/.git" ]; then
  git clone --depth 1 "$REPO" "$DIR"
else
  git -C "$DIR" pull --ff-only
fi

echo "== зависимости агента =="
# Агенту нужны только эти пакеты: полный npm ci тянет sharp и 500 МБ моделей,
# которые при наличии NVIDIA_API_KEY не используются.
cd "$DIR"
npm install --no-audit --no-fund --no-save dotenv yt-dlp-exec ws >/dev/null
echo "ok"

id -u "$SERVICE_USER" >/dev/null 2>&1 || useradd -r -m -d /var/lib/4555 -s /bin/bash "$SERVICE_USER"
mkdir -p "$DIR/data"
chown -R "$SERVICE_USER:$SERVICE_USER" "$DIR/data"

cat <<EOT

== дальше руками ==

1) Создайте $DIR/.env (права 600, владелец $SERVICE_USER):

   PUBLIC_URL=https://my-site.erikassov00.workers.dev
   BOT_KEY=<ключ агента: его печатает сервер при старте, см. лог Render>
   NVIDIA_API_KEY=<ваш ключ>
   # если YouTube на этом IP требует вход:
   # YT_COOKIES_FILE=/opt/4555/data/cookies.txt

2) Проверьте, что YouTube вообще доступен с этого IP:

   cd $DIR && node -e "require('yt-dlp-exec')('https://www.youtube.com/watch?v=dQw4w9WgXcQ',{dumpSingleJson:true,skipDownload:true,noWarnings:true}).then(i=>console.log('OK',i.title)).catch(e=>console.log('FAIL',e.message.slice(0,200)))"

   Если FAIL с «Sign in to confirm» — нужны cookies, без них агент качать не сможет.

3) Запуск как службы:

   cat >/etc/systemd/system/4555-agent.service <<'UNIT'
   [Unit]
   Description=4555 deep-check agent
   After=network-online.target

   [Service]
   WorkingDirectory=/opt/4555
   EnvironmentFile=/opt/4555/.env
   ExecStart=/usr/bin/node /opt/4555/tools/deep-agent.cjs
   Restart=always
   RestartSec=10
   User=4555

   [Install]
   WantedBy=multi-user.target
   UNIT

   systemctl daemon-reload && systemctl enable --now 4555-agent
   journalctl -u 4555-agent -f

EOT
