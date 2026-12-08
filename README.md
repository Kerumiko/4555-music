# 4555

Веб-приложение для музыкальной/видеоочереди стрима: зрители добавляют YouTube-ссылки, владелец модерирует очередь, а OBS показывает отдельный плеер. Сервер — Node.js + Express; страницы лежат в `public/`, серверная логика — в `lib/`.

## Локальный запуск

Требуется Node.js 22 и npm.

```powershell
Copy-Item .env.example .env
npm ci
```

Заполните `.env` локальными значениями и запустите:

```powershell
npm start
```

Откройте `http://localhost:3000`. Для тестов без Twitch задайте `DISABLE_TWITCH=1`. Проверка доступности сервера: `http://localhost:3000/api/health`.

### Переменные окружения

| Переменная | Назначение |
|---|---|
| `PORT` | Порт HTTP-сервера, по умолчанию `3000` |
| `PUBLIC_URL` | Внешний базовый URL приложения; для локальной разработки — `http://localhost:3000` |
| `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET` | Twitch OAuth для входа и работы с каналом |
| `OWNER_USERNAME` | Twitch-логин владельца приложения |
| `STATE_URL`, `STATE_KEY` | URL и секрет доступа к Worker-хранилищу состояния; для постоянного продакшен-хранилища нужны оба |
| `STATE_NS` | Необязательное пространство имён состояния |
| `DISABLE_TWITCH=1` | Отключает запуск Twitch/EventSub-интеграции |
| `SKIP_YTDLP=1` | Отключает поиск через yt-dlp для локального превью |
| `BOT_PASSWORD`, `BOT_KEY` | Необязательные явные значения для служебного аккаунта; если не заданы, приложение создаёт их и сохраняет в состоянии. Паролем бот не входит — только `x-bot-key` |
| `TOKEN_KEY` | 32 байта в base64: ключ AES-256-GCM для Twitch-токенов в KV. Без него токены лежат открытым текстом |
| `ORIGIN_SECRET` | Общий секрет с Cloudflare Worker; по нему сервер верит заголовку `x-client-ip` |
| `YT_COOKIES_FILE`, `YT_COOKIES_FROM_BROWSER` | Необязательные cookies для `yt-dlp`, если YouTube стабильно требует вход. Файл или браузер из списка `yt-dlp --help` |

Для Twitch OAuth зарегистрируйте redirect URI, совпадающий с `PUBLIC_URL/auth/callback`. Никогда не добавляйте `.env`, токены, дампы или содержимое `data/` в Git.

## Безопасность входа

Владелец может включить TOTP-двухфакторную защиту в разделе «Модерация» на странице очереди: кнопка «Настроить» даёт `otpauth://` ссылку и секрет, после ввода кода выдаются 8 одноразовых резервных ключей. Код требуется и для входа по паролю, и после входа через Twitch. Выключение требует действующий код или резервный ключ. Секреты хранятся в том же state-документе KV, пароли и токены туда не пишутся в открытом виде.

`GET /api/mfa/status`, `POST /api/mfa/setup`, `/api/mfa/enable`, `/api/mfa/disable`, `/api/mfa/verify` — endpoints 2FA. Сервисный `x-bot-key` остаётся внутренним транспортом локальных агентов и сессию не создаёт. Бот не имеет доступа к 2FA и к админ-маршрутам владельца: `needOwner` пускает только `role === 'owner'`, а бот получает лишь `/api/deep/*` и `/api/obs/tunnel`.

### Настоящий IP за прокси

`clientIp()` верит `cf-connecting-ip` только вместе с `cf-ray` (Cloudflare), а `x-client-ip` — только если запрос пришёл от Worker с секретом `ORIGIN_SECRET`. Прямой заход на адрес Render с поддельным заголовком лимитер не обходит. Worker при проксировании должен добавлять:

```js
const ORIGIN_SECRET = env.ORIGIN_SECRET; // тот же секрет, что в env Render
const res = await fetch(target, {
  method: request.method,
  headers: {
    ...request.headers,
    'x-origin-auth': ORIGIN_SECRET,
    'x-client-ip': request.headers.get('cf-connecting-ip') || ''
  },
  body: request.body
});
```

Без `ORIGIN_SECRET` сервер работает как раньше (только `cf-ray` + `cf-connecting-ip`) — совместимо со старым Worker.

Версия статики вычисляется как SHA-256 содержимого всех JS/CSS (`lib/assets.cjs`) и подставляется в HTML при отдаче — вручную поднимать `?v=` больше не нужно.

## Хранилище

`lib/store-cloud.js` использует внешний Worker: `GET STATE_URL` читает JSON-состояние, `PUT STATE_URL` записывает его. Запросы авторизуются заголовком `x-state-key`; при заданном `STATE_NS` передаётся `x-state-ns`. Исходник Worker лежит в `worker/worker.js` (ES-модуль): `/state` и `/origin` — KV, остальное — прокси на Render вместе с WebSocket. Bindings: `ORIGIN` (text), `STATE` (KV namespace), `STATE_KEY` (text), при необходимости `ORIGIN_SECRET` (secret). Деплой: `wrangler deploy worker/worker.js --name 4555-site` с этими bindings.

Состояние может содержать учётные записи, сессии и Twitch-токены, поэтому `STATE_KEY` — чувствительный секрет. OAuth-токены и `client_secret` лежат не в `userSettings` (он уходит в панель), а в отдельной секции `secrets` и шифруются AES-256-GCM ключом `TOKEN_KEY` (`lib/secrets.cjs`). Без `TOKEN_KEY` значения пишутся открытым текстом — в продакшене ключ обязателен. Потеря ключа означает, что каналы придётся подключить заново. Без `STATE_URL` и `STATE_KEY` облачное хранилище отключено и локальный режим использует файл в `data/`. Не включайте `USE_LOCAL_STATE` и не задавайте `STATE_FILE` в продакшене: файл состояния не является заменой KV.

## Деплой на Render

Blueprint находится в `render.yaml`. Он рассчитан на Node.js 22, команду `npm ci` и health check `/api/health`. В настройках Render задайте секреты окружения, перечисленные в `render.yaml`, и проверьте:

- `PUBLIC_URL` указывает на адрес Render-сервиса;
- Twitch-приложение содержит redirect URI `${PUBLIC_URL}/auth/callback`;
- `STATE_URL` и `STATE_KEY` соответствуют настроенному Worker;
- секреты не записаны в `render.yaml` или Git.

Приложение рассчитано на один активный серверный процесс: EventSub WebSocket и часть оперативного состояния находятся в памяти процесса. `lib/instance.cjs` держит в KV аренду с проверкой раз в 5 минут; второй процесс с тем же state-документом подождёт до 20 секунд и выйдет, чтобы не разойтись по очередям. Для локальной отладки можно задать `DISABLE_INSTANCE_GUARD=1`. Не запускайте несколько реплик с одним хранилищем без отдельной координации событий.

## Проверки

```powershell
npm test
```

Тесты покрывают бизнес-логику очереди/фильтров, изоляцию пользователей, синтаксис JS и базовые защитные инварианты. Проверки с реальными Twitch OAuth, EventSub и Worker требуют действующих учётных данных и здесь автоматически не выполняются.

CI выполняет `npm ci` и `npm test` на Node.js 22 для каждого push и pull request.
