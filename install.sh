#!/usr/bin/env bash
set -euo pipefail

# Все пути считаем от установщика, даже если его запустили из другой папки.
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
project=$(pwd -P)
app=telegram-cursor-agent
unit=$app.service
local_bin="$HOME/.local/bin"
node_dir="$HOME/.local/share/$app/node"
export PATH="$node_dir/bin:$local_bin:$PATH"

fail() {
    printf 'Ошибка: %s\n' "$*" >&2
    exit 1
}

[[ $(uname -s) == Linux ]] || fail "Установщик предназначен для Linux."
[[ -w . ]] || fail "Нужны права записи в $project."
[[ -f package-lock.json && -f .env.example ]] || fail "Нужен полный каталог проекта."
if (( EUID == 0 )); then
    echo "Внимание! Бот и его команды будут выполняться с правами root."
fi

# Временные файлы загрузки и конфигурацию службы удаляем и при ошибке.
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT

download() {
    if command -v curl >/dev/null; then
        curl -fsSL --retry 3 "$1" -o "$2"
    elif command -v wget >/dev/null; then
        wget -q -O "$2" "$1"
    else
        fail "Для загрузки Node.js установите curl или wget."
    fi
}

# Проект использует встроенный node:sqlite и требует Node.js от 22.13.
node_ready() {
    node -e 'const [major, minor] = process.versions.node.split(".").map(Number);
        process.exit(major > 22 || (major === 22 && minor >= 13) ? 0 : 1)' 2>/dev/null &&
        npm --version >/dev/null 2>&1
}

install_node() {
    local arch url archive tool
    case "$(uname -m)" in
        x86_64) arch=x64 ;;
        aarch64|arm64) arch=arm64 ;;
        *) fail "Для этой архитектуры установите Node.js 22.13+ и npm вручную." ;;
    esac

    # Берём последнюю сборку ветки 24 для Linux и проверяем SHA-256 до распаковки.
    echo "Загружаю Node.js 24 и npm для $arch..."
    url=https://nodejs.org/dist/latest-v24.x
    download "$url/SHASUMS256.txt" "$tmp/checksums"
    archive=$(awk -v arch="$arch" '$2 ~ ("^node-v24[.][0-9]+[.][0-9]+-linux-" arch "[.]tar[.]gz$") { print $2; exit }' "$tmp/checksums")
    [[ -n $archive ]] || fail "В списке Node.js отсутствует архив для $arch."
    download "$url/$archive" "$tmp/$archive"
    (cd "$tmp" && awk -v file="$archive" '$2 == file' checksums | sha256sum -c -)
    mkdir -p "$node_dir" "$local_bin"
    tar -xzf "$tmp/$archive" --strip-components=1 -C "$node_dir"
    # Устанавливаем для текущего пользователя, сохраняя системную версию Node.js.
    for tool in node npm npx; do
        if [[ ! -e $local_bin/$tool && ! -L $local_bin/$tool ]]; then
            ln -s "$node_dir/bin/$tool" "$local_bin/$tool"
        fi
    done
    hash -r
    node_ready || fail "Не удалось запустить Node.js и npm. Проверьте совместимость Linux с официальной сборкой."
    printf 'Для запуска вручную добавьте в PATH: export PATH="%s/bin:%s:$PATH"\n' "$node_dir" "$local_bin"
}

# Выбираем диспетчер процессов. На машине без systemd предлагаем PM2.
choose_manager() {
    local default=pm2 answer
    if [[ -d /run/systemd/system ]] && command -v systemctl >/dev/null; then
        default=systemd
    fi
    while true; do
        printf 'Как запускать бота? 1 — systemd, 2 — PM2 [%s]: ' "$default"
        IFS= read -r answer || fail "Ввод прерван."
        case "${answer:-$default}" in
            1|systemd)
                if [[ $default == systemd ]]; then
                    manager=systemd
                    return
                fi
                echo "В этой системе systemd не запущен. Выберите PM2."
                ;;
            2|pm2|PM2) manager=pm2; return ;;
            *) echo "Введите 1 или 2." ;;
        esac
    done
}

# Повышенные права нужны только для системной службы.
as_root() {
    if (( EUID == 0 )); then
        "$@"
    else
        sudo "$@"
    fi
}

start_systemd() {
    # Подставляем реальные пути и пользователя. Переменные из .env загружает
    # само приложение через dotenv, как и при запуске из терминала или PM2.
    local user service_path
    user=$(id -un)
    service_path="$(dirname "$node_bin"):$local_bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
    # В unit-файле знак процента обозначает подстановку systemd.
    if [[ $project$service_path == *$'\n'* || $project$service_path == *$'\r'* ||
          $service_path == *'"'* || $project$service_path == *'\'* ]]; then
        fail "Путь к проекту или Node.js содержит неподдерживаемые символы для systemd."
    fi
    cat > "$tmp/$unit" <<EOF
[Unit]
Description=Telegram Agent for Cursor and Codex
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$user
WorkingDirectory=${project//%/%%}
Environment=NODE_ENV=production
Environment="PATH=${service_path//%/%%}"
ExecStart="${node_bin//%/%%}" dist/index.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
    as_root install -m 0644 "$tmp/$unit" "/etc/systemd/system/$unit"
    as_root systemctl daemon-reload
    as_root systemctl enable "$unit"
    as_root systemctl restart "$unit"
    sleep 2
    systemctl is-active --quiet "$unit" || fail "Проверьте журнал: journalctl -u $unit -n 50"
    echo "Журнал бота: journalctl -u $unit -f"
}

start_pm2() {
    # PM2 устанавливаем в домашний каталог. Повторный запуск обновляет процесс.
    if ! command -v pm2 >/dev/null; then
        npm install --global --prefix "$HOME/.local" pm2
    fi
    if pm2 describe "$app" >/dev/null 2>&1; then
        NODE_ENV=production pm2 restart "$app" --update-env
    else
        # Относительный путь исключает разбор PM2 путей с пробелами как команд Bash.
        NODE_ENV=production pm2 start dist/index.js --name "$app" \
            --cwd "$project" --interpreter "$node_bin"
    fi
    sleep 2
    pm2 jlist | node -e '
        const apps = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
        const script = require("node:path").resolve("dist/index.js");
        const proc = apps.find(app => app.name === process.argv[1]);
        if (proc?.pm2_env.status !== "online" || proc.pm2_env.pm_exec_path !== script) process.exit(1);
    ' "$app" || fail "Проверьте состояние процесса: pm2 logs $app"
    pm2 save
    echo "Журнал бота: pm2 logs $app"
    echo "Для автозапуска PM2 после перезагрузки выполните pm2 startup и следуйте подсказке PM2."
}

choose_manager
if ! node_ready; then
    install_node
fi
node_bin=$(node -p 'process.execPath')
echo "Использую Node.js $(node -v) и npm $(npm -v)."

# Два экземпляра бота не могут одновременно получать обновления Telegram.
if [[ $manager == systemd ]]; then
    if (( EUID != 0 )) && ! command -v sudo >/dev/null; then
        fail "Для установки systemd-службы нужен sudo. Можно выбрать PM2."
    fi
    if command -v pm2 >/dev/null && [[ -f ${PM2_HOME:-$HOME/.pm2}/pm2.pid ]] && pm2 describe "$app" >/dev/null 2>&1; then
        fail "Бот уже зарегистрирован в PM2. Для перехода выполните pm2 delete $app и pm2 save."
    fi
elif [[ -d /run/systemd/system ]] && { systemctl is-active --quiet "$unit" || systemctl is-enabled --quiet "$unit" 2>/dev/null; }; then
    fail "Бот зарегистрирован в systemd. Для перехода выполните sudo systemctl disable --now $unit."
fi

# Для сборки нужен TypeScript, а для Codex — платформенный пакет CLI.
npm ci --include=dev --include=optional
npm run build

# Мастер читает шаблон, запрашивает настройки и проверяет их кодом проекта.
node scripts/configure-env.mjs
if [[ $manager == systemd ]]; then
    start_systemd
else
    start_pm2
fi
echo "Установка завершена. Отправьте боту /start в Telegram."
