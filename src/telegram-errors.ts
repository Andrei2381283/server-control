import { BotError, GrammyError, HttpError, type Bot } from "grammy";
import type { Config } from "./config.js";

export type TelegramErrorFields = (error: unknown) => Record<string, unknown>;

export function telegramErrorFormatter(config: Config): TelegramErrorFields {
  const secrets = [config.telegramToken, encodeURIComponent(config.telegramToken)];
  if (config.telegramHttpProxy) {
    const { password } = new URL(config.telegramHttpProxy);
    if (password) {
      secrets.push(password);
      try { secrets.push(decodeURIComponent(password)); } catch { /* Invalid percent encoding. */ }
    }
  }

  function safeText(value: string): string {
    for (const secret of secrets) if (secret) value = value.replaceAll(secret, "[redacted]");
    return value.replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[redacted]@").slice(0, 500);
  }

  return (error) => {
    const detail = error instanceof BotError ? error.error : error;
    if (detail instanceof GrammyError) {
      const advice = detail.error_code === 409 ? "Check for another bot instance or a webhook"
        : detail.error_code === 401 || detail.error_code === 404 ? "Check TELEGRAM_BOT_TOKEN" : undefined;
      return {
        error: safeText(detail.description ?? detail.message),
        telegramCode: detail.error_code,
        retryAfterSeconds: detail.parameters.retry_after,
        advice,
      };
    }
    let cause: unknown = detail instanceof HttpError ? detail.error : detail;
    const messages: string[] = [];
    let networkCode: string | undefined;
    for (let depth = 0; cause instanceof Error && depth < 3; depth += 1) {
      messages.push(cause.message);
      const code = (cause as NodeJS.ErrnoException).code;
      if (typeof code === "string") networkCode = safeText(code);
      cause = cause.cause;
    }
    return {
      error: safeText(messages.join(" | ") || (detail instanceof Error ? detail.message : "Unknown error")),
      errorType: detail instanceof Error ? detail.name : undefined,
      networkCode,
    };
  };
}

export function telegramSignal(signal: AbortSignal): Parameters<Bot["api"]["sendMessage"]>[3] {
  // grammY's types use the AbortController polyfill, but it accepts native signals.
  return signal as unknown as Parameters<Bot["api"]["sendMessage"]>[3];
}
