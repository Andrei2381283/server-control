import { Bot, HttpError } from "grammy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TelegramGateway } from "../src/bot.js";
import { loadConfig } from "../src/config.js";
import { Logger } from "../src/logger.js";
import { telegramErrorFormatter } from "../src/telegram-errors.js";
import { TelegramPolling } from "../src/telegram-polling.js";

vi.mock("node:timers/promises", () => ({
  setTimeout: (ms: number, _: undefined, { signal }: { signal: AbortSignal }) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", abort);
        resolve();
      }, ms);
      function abort() {
        clearTimeout(timer);
        reject(signal.reason);
      }
      signal.addEventListener("abort", abort, { once: true });
    }),
}));

const config = loadConfig({
  USED_PROVIDER: "codex",
  TELEGRAM_BOT_TOKEN: "123456:example-token",
  TELEGRAM_ALLOWED_USER_ID: "1",
  TELEGRAM_HTTP_PROXY: "http://login:example-password@localhost:1234",
});
const botInfo = { id: 2, is_bot: true, first_name: "Test", username: "test_bot" };
const chat = { id: 1, type: "private" as const, first_name: "Test" };
const from = { ...chat, is_bot: false };
const pending = () => new Promise<never>(() => {});

function fixture() {
  const bot = new Bot(config.telegramToken);
  const logger = new Logger("error");
  const info = vi.spyOn(logger, "info");
  const warn = vi.spyOn(logger, "warn");
  return { bot, info, warn, polling: new TelegramPolling(bot, logger, telegramErrorFormatter(config)) };
}

afterEach(() => vi.useRealTimers());

describe("Telegram polling", () => {
  it("aborts a hung getUpdates, retries, and logs recovery after an empty response", async () => {
    vi.useFakeTimers();
    const { bot, polling, info, warn } = fixture();
    const calls: { aborted: boolean }[] = [];
    bot.api.config.use(async (_next, method, _payload, signal) => {
      if (method === "getMe") return { ok: true, result: botInfo };
      if (method === "deleteWebhook") return { ok: true, result: true };
      calls.push(signal!);
      if (calls.length === 2) return { ok: true, result: [] };
      return pending();
    });

    const run = polling.start();
    try {
      await vi.advanceTimersByTimeAsync(44_999);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls[0]?.aborted).toBe(true);
      expect(warn).toHaveBeenCalledWith("Telegram polling watchdog aborted a request", expect.objectContaining({
        method: "getUpdates", attempt: 1, retryInMs: 1_000,
      }));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(info).toHaveBeenCalledWith("Telegram API retry started", { method: "getUpdates", attempt: 2 });
      expect(info).toHaveBeenCalledWith("Telegram API recovered", expect.objectContaining({ method: "getUpdates", failures: 1 }));
      expect(calls).toHaveLength(3);
    } finally {
      await polling.stop();
    }
    await run;
    expect(calls.at(-1)?.aborted).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("preserves the offset on a rate limit and logs the server retry delay", async () => {
    vi.useFakeTimers();
    const { bot, polling, warn } = fixture();
    const offsets: (number | undefined)[] = [];
    const handle = vi.fn();
    bot.on("message:text", (ctx) => { handle(ctx.message.text); });
    bot.api.config.use(async (_next, method, payload) => {
      if (method === "getMe") return { ok: true, result: botInfo };
      if (method === "deleteWebhook") return { ok: true, result: true };
      const { offset, timeout } = payload as { offset?: number; timeout?: number };
      if (timeout === 0) return { ok: true, result: [] };
      offsets.push(offset);
      if (offsets.length === 1) return {
        ok: true, result: [{ update_id: 23, message: { date: 1, message_id: 1, chat, from, text: "hello" } }],
      };
      if (offsets.length === 2) return {
        ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 7 },
      };
      return pending();
    });

    void polling.start();
    try {
      await vi.advanceTimersByTimeAsync(6_999);
      expect(offsets).toEqual([undefined, 24]);
      expect(warn).toHaveBeenCalledWith("Telegram API polling request failed", expect.objectContaining({
        method: "getUpdates", telegramCode: 429, retryInMs: 7_000,
      }));
      await vi.advanceTimersByTimeAsync(1);
      expect(offsets).toEqual([undefined, 24, 24]);
      expect(handle).toHaveBeenCalledExactlyOnceWith("hello");
    } finally {
      await polling.stop();
    }
  });

  it("continues polling while the reply to /start is pending", async () => {
    vi.useFakeTimers();
    const onStatus = vi.fn(async () => {});
    const gateway = new TelegramGateway(config, new Logger("error"), {
      onPrompt: async () => {},
      onNewSession: async () => {},
      onStatus,
      onCancel: async () => {},
      getApprovalDetails: () => undefined,
      onApproval: async () => false,
    });
    let replyStarted = false;
    gateway.bot.api.config.use(async (_next, method, payload) => {
      if (method === "getMe") return { ok: true, result: botInfo };
      if (method === "deleteWebhook") return { ok: true, result: true };
      if (method === "sendMessage") {
        replyStarted = true;
        return pending();
      }
      const { offset, timeout } = payload as { offset?: number; timeout?: number };
      if (timeout === 0) return { ok: true, result: [] };
      if (offset === undefined || offset === 2) {
        const text = offset === undefined ? "/start" : "/status";
        const id = offset === undefined ? 1 : 2;
        return { ok: true, result: [{
          update_id: id,
          message: { date: 1, message_id: id, chat, from, text, entities: [{ type: "bot_command", offset: 0, length: text.length }] },
        }] };
      }
      return pending();
    });

    void gateway.start();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(replyStarted).toBe(true);
      expect(onStatus).toHaveBeenCalledExactlyOnceWith(1);
    } finally {
      await gateway.stop();
    }
  });

  it("reports network details with bot tokens and proxy credentials removed", () => {
    const cause = Object.assign(new Error(
      "request to https://api.telegram.org/bot123456:example-token/getUpdates via http://login:example-password@localhost:1234",
    ), { code: "ECONNRESET" });
    const fields = telegramErrorFormatter(config)(new HttpError("Network error", cause));
    expect(fields).toMatchObject({ errorType: "HttpError", networkCode: "ECONNRESET" });
    expect(fields.error).toContain("localhost:1234");
    expect(fields.error).not.toMatch(/login|example-password|example-token/);
  });
});
