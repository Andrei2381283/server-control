# Telegram Agent для Cursor и Codex

Бот даёт одному пользователю доступ к локальному агенту на Linux. Провайдер выбирается через `USED_PROVIDER` в проектном `.env`. Бот сохраняет отдельную историю для Cursor и Codex и продолжает её при обратном переключении.

## Важно о безопасности

- Бот принимает обновления только из **private chat** и только от numeric `TELEGRAM_ALLOWED_USER_ID`.
- `AGENT_CWD` задаёт рабочую директорию. Доступ Cursor определяется правами пользователя сервиса. Codex также применяет настройки sandbox и approvals этого пользователя. Запускайте сервис от отдельного пользователя с нужными правами.
- Подтверждение команды реализовано Cursor hook-ом и блокирует всё, кроме ограниченного read-only allowlist (`pwd`, `ls`, `find`, `cat`, `git status/diff/log/show` без shell-операторов).
- Codex отправляет в Telegram запросы подтверждения, предусмотренные его настройками. Действия, разрешённые самим Codex, выполняются без дополнительного запроса.
- Запросы подтверждения, на которые бот не получил ответ, отклоняются.
- Диффы отправляются для изменений, о которых сообщает провайдер. Правки через shell могут выполняться без события об изменении файла.

## Установка

На сервере нужен Node.js 22.13+:

```bash
git clone <repository-url> /opt/telegram-cursor-agent
cd /opt/telegram-cursor-agent
npm ci
cp .env.example .env
chmod 600 .env
```

Для Cursor заполните проектный `.env` так:

```dotenv
TELEGRAM_BOT_TOKEN=...
TELEGRAM_ALLOWED_USER_ID=123456789
USED_PROVIDER=cursor
CURSOR_API_KEY=...
CURSOR_MODEL=auto-smart
AGENT_CWD=/srv/project
TELEGRAM_HTTP_PROXY=
```

В режиме Codex бот использует [Codex CLI](https://learn.chatgpt.com/docs/codex/cli), который устанавливается вместе с зависимостями проекта через `npm ci`. Чтобы проверить версию, выполните `npm exec --offline -- codex --version` из каталога проекта. Пример настройки с прокси:

```dotenv
TELEGRAM_BOT_TOKEN=...
TELEGRAM_ALLOWED_USER_ID=123456789
USED_PROVIDER=codex
CODEX_BIN=
CODEX_MODEL=
AGENT_CWD=/srv/project
TELEGRAM_HTTP_PROXY=http://user:password@proxy.example:3128
```

`TELEGRAM_ALLOWED_USER_ID` — числовой ID аккаунта, а не username. Его можно получить через специального Telegram ID-бота или из лога временно запущенного бота.

Соберите и запустите:

```bash
npm run build
npm start
```

Для смены провайдера измените `USED_PROVIDER` и перезапустите сервис. Можно использовать ту же сборку и тот же `DATA_DIR`.

## Переменные окружения

| Переменная | Значение по умолчанию | Назначение |
| --- | --- | --- |
| `USED_PROVIDER` | `cursor` | `cursor` или `codex`. Выбирает провайдера при запуске. |
| `CODEX_BIN` | Пусто | Пустое значение использует CLI из зависимостей проекта. Укажите имя команды из `PATH` или абсолютный путь, если нужен отдельный CLI. |
| `CODEX_MODEL` | Пусто | ID модели Codex. Пустое значение использует модель из конфигурации Codex. |
| `CURSOR_API_KEY` | — | Ключ API. Требуется в режиме Cursor. |
| `CURSOR_MODEL` | `auto-smart` | ID модели Cursor. |
| `CURSOR_OPTIMIZE_FOR` | `balanced` | Приоритет маршрутизатора `auto-smart`. Допустимы `cost`, `balanced` и `intelligence`. |
| `TELEGRAM_HTTP_PROXY` | Пусто | HTTP(S)-прокси Telegram и выбранного провайдера. |
| `AGENT_CWD` | `/` | Рабочая директория агента. Укажите каталог, с которым он должен работать. |

Бот передаёт `TELEGRAM_HTTP_PROXY` напрямую процессу Codex для входа в ChatGPT, обновления токенов и запросов задач. Прокси должен пропускать HTTPS через CONNECT и потоковые ответы, включая WebSocket. В URL с авторизацией кодируйте специальные символы логина и пароля, например `@` как `%40`. При пустом значении клиенты используют свои обычные настройки сети. Некоторые версии Codex CLI имеют [известную проблему с Basic-аутентификацией прокси](https://github.com/openai/codex/issues/59889). Проверьте вход и выполнение задачи на вашей версии CLI через ваш прокси перед переключением сервиса.

## Модели

В `CODEX_MODEL` и `CURSOR_MODEL` указываются точные ID. Доступность зависит от аккаунта, версии CLI или SDK и настроек организации. Примеры сверены с документацией и пакетом Cursor SDK 1.4.2 на 12 декабря 2026 года.

| Провайдер | ID | Когда выбрать |
| --- | --- | --- |
| Codex | `gpt-6.2-sol`, `gpt-6.1-sol` | Повседневные задачи по коду |
| Codex | `gpt-6.3-astra`, `gpt-6.2-astra`, `gpt-6-astra` | Сложные изменения и исследования |
| Codex | `gpt-6.1-terra`, `gpt-6-luna` | Короткие и сфокусированные задачи |
| Cursor | `auto-smart` | Автоматический выбор модели при доступном Cursor Router |
| Cursor | `composer-2` | Модель Composer из примера локального агента в README пакета SDK |

Для Codex откройте `/model` в интерактивном CLI под аккаунтом сервиса или вызовите `model/list` через App Server. Смотрите [каталог Codex](https://learn.chatgpt.com/docs/models). Для Cursor используйте `Cursor.models.list()` с ключом вашего SDK. В установленном Cursor CLI доступен `agent models`, показывающий модели аккаунта CLI. Смотрите [описание Cursor SDK](https://cursor.com/docs/api/sdk/typescript) и [справку Cursor CLI](https://cursor.com/changelog/cli-jan-08-2026).

## Вход в ChatGPT для Codex

1. Разрешите вход по коду устройства в настройках безопасности ChatGPT или в настройках рабочей области.
2. Запустите бота и отправьте `/start` или `/login` в личном чате. Бот пришлёт кнопку **Войти в ChatGPT** и одноразовый код.
3. Нажмите **Скопировать код**, затем **Войти в ChatGPT** и вставьте код на странице OpenAI. Когда бот подтвердит вход, отправьте задачу. Если код истёк, используйте кнопку получения нового кода.

Когда Codex теряет авторизацию, бот предлагает войти повторно. Для входа из терминала остановите бота, выполните `npm run codex:login` из каталога проекта под тем же пользователем и с тем же `.env`, затем запустите бота. Codex сам хранит токены в своём хранилище. API-ключ OpenAI для входа через ChatGPT не нужен. [Документация авторизации](https://learn.chatgpt.com/docs/auth).

## Обязательная настройка подтверждений Cursor

Cursor SDK читает hooks из `~/.cursor/hooks.json`, если `settingSources` содержит `user`. Бот устанавливает hook при запуске на Linux только в режиме `USED_PROVIDER=cursor`. Запускайте бота под пользователем сервиса, у которого есть права обновить файл hooks.

Hook запускает текущий `dist/hook.js`, отправляет запрос только в `127.0.0.1:8787` и ждёт кнопки «Принять» или «Отклонить» в Telegram. Для нестандартного пути задайте `CURSOR_HOOKS_FILE=/путь/hooks.json` в окружении бота перед запуском.

Проверка конфигурации:

```bash
echo '{"command":"id","cwd":"/"}' | node /opt/telegram-cursor-agent/dist/hook.js
```

При работающем боте команда появится в Telegram. При остановленном боте ответ должен быть `deny`.

## Telegram-команды

- `/new` — создать пустую сессию выбранного провайдера.
- `/status` — показать ID и состояние сессии.
- `/cancel` — отменить текущую задачу.
- `/login` — проверить вход в ChatGPT и получить код при необходимости. Доступна в режиме Codex.
- Любое текстовое сообщение — следующая задача агента.

Ответы длиннее Telegram-лимита разрезаются на несколько сообщений. Диффы приходят в блоках `diff`; при большом диффе первая часть отправляется сообщением, полный вариант — как файл `.diff`.

## systemd

Скопируйте `deploy/telegram-cursor-agent.service` в `/etc/systemd/system/`, замените `User`, `Group` и путь при необходимости, затем:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now telegram-cursor-agent
sudo journalctl -u telegram-cursor-agent -f
```

Не выдавайте сервисному пользователю больше прав, чем необходимо для управляемого сервера.
