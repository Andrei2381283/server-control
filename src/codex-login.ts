import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { loadConfig } from "./config.js";
import { codexCommand, codexEnv, safeCodexError } from "./codex-process.js";

const config = loadConfig();
if (config.provider !== "codex") {
  console.error("Укажите USED_PROVIDER=codex в .env.");
  process.exitCode = 1;
} else {
  const { executable, args } = codexCommand(config, "login", "--device-auth");
  const child = spawn(executable, args, {
    cwd: config.agentCwd,
    env: codexEnv(config.telegramHttpProxy),
    stdio: ["inherit", "inherit", "pipe"],
  });
  createInterface({ input: child.stderr }).on("line", (line) => {
    process.stderr.write(safeCodexError(line, config.telegramHttpProxy) + "\n");
  });
  child.on("error", () => {
    console.error("Не удалось запустить Codex CLI. Проверьте CODEX_BIN и AGENT_CWD.");
    process.exitCode = 1;
  });
  child.on("exit", (code) => {
    if (code !== 0) console.error("Вход в ChatGPT не завершён. Проверьте доступность прокси и разрешение входа по коду устройства.");
    process.exitCode = code ?? 1;
  });
}
