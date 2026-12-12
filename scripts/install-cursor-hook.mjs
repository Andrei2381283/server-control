import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import "dotenv/config";

const enabled = platform() === "linux" && (process.env.USED_PROVIDER ?? "cursor") === "cursor";
if (enabled) install();

function install() {
  const hooksPath = resolve(process.env.CURSOR_HOOKS_FILE ?? `${homedir()}/.cursor/hooks.json`);
  const hookScript = fileURLToPath(new URL("../dist/hook.js", import.meta.url));
  const approvalTimeoutSeconds = readApprovalTimeoutSeconds();
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  const command = `APPROVAL_HOOK_TIMEOUT_MS=${(approvalTimeoutSeconds + 15) * 1000} ${quote(process.execPath)} ${quote(hookScript)}`;
  const hookDefinition = { command, timeout: approvalTimeoutSeconds + 30, failClosed: true };

  let config = { version: 1, hooks: {} };
  if (existsSync(hooksPath)) {
    try {
      const value = JSON.parse(readFileSync(hooksPath, "utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("root must be an object");
      config = {
        ...value,
        version: typeof value.version === "number" ? value.version : 1,
        hooks: value.hooks && typeof value.hooks === "object" && !Array.isArray(value.hooks) ? value.hooks : {},
      };
    } catch (error) {
      throw new Error(`Cannot safely update ${hooksPath}: ${String(error)}`);
    }
  }

  const existing = Array.isArray(config.hooks.beforeShellExecution)
    ? config.hooks.beforeShellExecution
    : [];
  config.hooks.beforeShellExecution = [
    ...existing.filter((hook) => !(hook && typeof hook === "object" && typeof hook.command === "string"
      && (hook.command.includes(hookScript) || hook.command.endsWith(quote(hookScript))))),
    hookDefinition,
  ];

  function readApprovalTimeoutSeconds() {
    const configured = process.env.APPROVAL_TIMEOUT_SECONDS;
    const value = Number(configured ?? 300);
    return Number.isInteger(value) && value > 0 && value <= 3600 ? value : 300;
  }

  const formatted = `${JSON.stringify(config, null, 2)}\n`;
  if (existsSync(hooksPath) && readFileSync(hooksPath, "utf8") === formatted) return;
  mkdirSync(dirname(hooksPath), { recursive: true });
  writeFileSync(hooksPath, formatted, { mode: 0o600 });
  console.log(`Cursor shell approval hook installed: ${hooksPath}`);
}
