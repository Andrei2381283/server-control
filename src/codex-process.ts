import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { CodexConfig } from "./config.js";

const proxyNames = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"];
const privateNames = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_HTTP_PROXY", "CURSOR_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"];
const codexTargets: Record<string, string> = {
  linux: "unknown-linux-musl",
  darwin: "apple-darwin",
  win32: "pc-windows-msvc",
};

export function codexEnv(proxy?: string, source = process.env): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(source).filter(([name]) => {
    const upper = name.toUpperCase();
    return !privateNames.includes(upper) && !(proxy && proxyNames.includes(upper));
  }));
  if (proxy) {
    for (const name of proxyNames) {
      const value = name === "NO_PROXY" ? "localhost,127.0.0.1,::1" : proxy;
      env[name] = value;
      // Windows process environment keys are case insensitive.
      if (process.platform !== "win32") env[name.toLowerCase()] = value;
    }
  }
  return env;
}

export function codexCommand(config: CodexConfig, ...command: string[]): { executable: string; args: string[] } {
  const args = [
    "-c", 'forced_login_method="chatgpt"',
    ...(config.telegramHttpProxy ? ["-c", "features.respect_system_proxy=false"] : []),
    ...command,
  ];
  if (config.codexBin) return { executable: config.codexBin, args };

  // Resolve the native binary from the pinned npm package. Starting it directly
  // keeps shutdown tied to the app-server process on Windows as well as Linux.
  const { platform, arch } = process;
  const target = codexTargets[platform];
  if (!target || (arch !== "x64" && arch !== "arm64")) {
    throw new Error("На этой платформе укажите путь к Codex CLI через CODEX_BIN.");
  }
  const packageName = "@openai/codex-" + platform + "-" + arch;
  let manifest: string;
  const require = createRequire(import.meta.resolve("@openai/codex/package.json"));
  try {
    manifest = require.resolve(packageName + "/package.json");
  } catch {
    throw new Error("Пакет Codex CLI для этой платформы отсутствует. Выполните npm ci --include=optional или задайте CODEX_BIN.");
  }
  const triple = (arch === "x64" ? "x86_64" : "aarch64") + "-" + target;
  const binary = platform === "win32" ? "codex.exe" : "codex";
  return { executable: join(dirname(manifest), "vendor", triple, "bin", binary), args };
}

export function safeCodexError(value: unknown, proxy?: string): string {
  let text = value instanceof Error ? value.message : String(value);
  if (proxy) {
    text = text.replaceAll(proxy, "[proxy]");
    const { username, password } = new URL(proxy);
    for (const secret of [username, password]) {
      if (!secret) continue;
      text = text.replaceAll(secret, "[redacted]");
      try { text = text.replaceAll(decodeURIComponent(secret), "[redacted]"); } catch { /* Invalid percent encoding. */ }
    }
  }
  return text.replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .slice(0, 1000);
}
