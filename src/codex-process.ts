import type { CodexConfig } from "./config.js";

const proxyNames = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"];
const privateNames = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_HTTP_PROXY", "CURSOR_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"];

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

export function codexArgs(config: CodexConfig, ...command: string[]): string[] {
  return [
    "-c", 'forced_login_method="chatgpt"',
    ...(config.telegramHttpProxy ? ["-c", "features.respect_system_proxy=false"] : []),
    ...command,
  ];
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
