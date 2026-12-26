import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { parse } from "dotenv";
import { loadConfig } from "../dist/config.js";

// Значения по умолчанию берём из шаблона, затем учитываем настройки предыдущей установки.
const template = readFileSync(".env.example", "utf8");
const defaults = parse(template);
const original = existsSync(".env") ? readFileSync(".env", "utf8") : template;
const values = { ...defaults, ...parse(original) };
const secrets = new Set(["TELEGRAM_BOT_TOKEN", "CURSOR_API_KEY", "TELEGRAM_HTTP_PROXY"]);
const hints = {
  TELEGRAM_BOT_TOKEN: "Токен бота от BotFather",
  TELEGRAM_ALLOWED_USER_ID: "Числовой ID пользователя Telegram",
  USED_PROVIDER: "Провайдер (codex / cursor)",
  CURSOR_API_KEY: "Ключ API Cursor",
  CURSOR_MODEL: "Модель Cursor",
  CURSOR_OPTIMIZE_FOR: "Приоритет Cursor (cost / balanced / intelligence)",
  CODEX_BIN: "Путь к Codex CLI (пусто — встроенный CLI)",
  CODEX_MODEL: "Модель Codex (пусто — настройки CLI)",
  AGENT_CWD: "Рабочий каталог агента",
  APPROVAL_TIMEOUT_SECONDS: "Время на подтверждение, секунд (1–3600)",
  TELEGRAM_TEXT_LIMIT: "Лимит сообщения (512–4096)",
  TELEGRAM_DIFF_FILE_THRESHOLD: "Порог отправки изменений файлом (от 4096)",
  DATA_DIR: "Каталог данных бота",
  LOG_LEVEL: "Уровень логов (debug / info / warn / error)",
  TELEGRAM_HTTP_PROXY: "HTTP(S)-прокси для Telegram и агента",
};

// В терминале отключаем отображение вводимых секретов. В журнал выводим только подсказки.
let hidden = false;
const terminal = Boolean(process.stdin.isTTY);
const output = new Writable({
  write(chunk, encoding, done) {
    if (!hidden) process.stdout.write(chunk);
    done();
  },
});
const reader = createInterface({ input: process.stdin, output, terminal, crlfDelay: Infinity });
const lines = reader[Symbol.asyncIterator]();
reader.on("SIGINT", () => reader.close());

async function ask(key) {
  const secret = secrets.has(key);
  const current = values[key];
  const label = current ? (secret ? "сохранено" : current) : "пусто";
  process.stdout.write(`${hints[key] ?? key} — ${key} [${label}]: `);
  hidden = secret;
  const line = await lines.next();
  hidden = false;
  if (secret || !terminal) console.log();
  if (line.done) throw new Error("Ввод прерван. Файл .env сохранён в исходном состоянии.");
  const answer = line.value.trim();
  values[key] = answer === "-" ? "" : answer || current;
}

// Проверяем результат тем же парсером, что использует бот. Символы #, кавычки
// и пробелы в паролях или путях должны сохраниться буквально.
function serialize(key) {
  const value = values[key];
  for (const quote of ["", "'", '"', "`"]) {
    const line = key + "=" + quote + value + quote;
    if (parse(line)[key] === value) return line;
  }
  throw new Error(`Не удалось записать ${key} в формате dotenv. Проверьте кавычки.`);
}

function save() {
  // Сохраняем комментарии и дополнительные переменные, дописываем новые поля шаблона.
  const missing = new Set(Object.keys(defaults));
  let text = original.replace(/^[ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*=.*$/gm, (line, key) => {
    if (!Object.hasOwn(defaults, key)) return line;
    missing.delete(key);
    return parse(line)[key] === values[key] ? line : serialize(key);
  });
  if (!text.endsWith("\n")) text += "\n";
  for (const key of missing) text += serialize(key) + "\n";
  const parsed = parse(text);
  if (Object.keys(parsed).length !== Object.keys(values).length ||
      Object.keys(values).some((key) => parsed[key] !== values[key])) {
    throw new Error("Проверьте многострочные значения в .env. Исходный файл сохранён.");
  }

  // Файл доступен только владельцу. Заменяем его целиком после успешной проверки.
  const temp = ".env." + randomUUID();
  writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
  try {
    renameSync(temp, ".env");
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

try {
  console.log("Enter — принять значение в скобках. Введите - для очистки необязательного поля.");
  await ask("USED_PROVIDER");
  while (!["cursor", "codex"].includes(values.USED_PROVIDER)) {
    console.log("Выберите codex или cursor.");
    await ask("USED_PROVIDER");
  }
  for (const key of Object.keys(defaults)) {
    if (key === "USED_PROVIDER") continue;
    if (key.startsWith("CURSOR_") && values.USED_PROVIDER !== "cursor") continue;
    if (key.startsWith("CODEX_") && values.USED_PROVIDER !== "codex") continue;
    await ask(key);
  }

  // Применяем ту же схему, что при запуске бота. Повторяем только ошибочные вопросы.
  while (true) {
    try {
      const config = loadConfig(values);
      if (statSync(config.agentCwd, { throwIfNoEntry: false })?.isDirectory()) break;
      console.log("Укажите существующий рабочий каталог.");
      await ask("AGENT_CWD");
    } catch (error) {
      const key = error.issues?.[0]?.path?.[0];
      if (!Object.hasOwn(defaults, key)) throw error;
      console.log(`Проверьте значение ${key}. Обязательное поле должно быть заполнено в указанном формате.`);
      await ask(key);
    }
  }
  save();
  console.log("Настройки сохранены в .env.");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  reader.close();
}
