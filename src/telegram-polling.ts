import { setTimeout as sleep } from "node:timers/promises";
import { GrammyError, type Bot } from "grammy";
import type { Logger } from "./logger.js";
import { telegramSignal, type TelegramErrorFields } from "./telegram-errors.js";

const pollTimeoutSeconds = 30;
const pollDeadlineMs = 45_000;
const heartbeatMs = 300_000;

export class TelegramPolling {
  private readonly controller = new AbortController();
  private running?: Promise<void>;
  private offset?: number;
  private confirmedOffset?: number;

  public constructor(
    private readonly bot: Bot,
    private readonly logger: Logger,
    private readonly errorFields: TelegramErrorFields,
  ) {}

  public start(): Promise<void> {
    return this.running ??= this.run(this.controller.signal);
  }

  public async stop(): Promise<void> {
    this.controller.abort();
    await this.running?.catch(() => undefined);
  }

  private async run(signal: AbortSignal): Promise<void> {
    this.logger.info("Telegram polling starting", { pollTimeoutSeconds, deadlineMs: pollDeadlineMs });
    try {
      this.bot.botInfo = await this.request("getMe", signal, (attempt) => this.bot.api.getMe(telegramSignal(attempt)));
      await this.request("deleteWebhook", signal, (attempt) =>
        this.bot.api.deleteWebhook({ drop_pending_updates: false }, telegramSignal(attempt)));
      this.logger.info("Telegram bot started", { username: this.bot.botInfo.username });

      let nextHeartbeat = performance.now() + heartbeatMs;
      let batches = 0;
      let received = 0;
      while (!signal.aborted) {
        const offset = this.offset;
        const updates = await this.request("getUpdates", signal, (attempt) => this.bot.api.getUpdates({
          offset,
          timeout: pollTimeoutSeconds,
          allowed_updates: ["message", "callback_query"],
        }, telegramSignal(attempt)), pollDeadlineMs);
        this.confirmedOffset = offset;
        batches += 1;
        received += updates.length;
        this.logger.debug("Telegram getUpdates completed", { updates: updates.length, offset });
        if (performance.now() >= nextHeartbeat) {
          this.logger.info("Telegram polling healthy", { batches, updates: received, offset });
          nextHeartbeat = performance.now() + heartbeatMs;
          batches = 0;
          received = 0;
        }
        for (const update of updates) {
          if (signal.aborted) break;
          this.offset = update.update_id + 1;
          try {
            await this.bot.handleUpdate(update);
          } catch (error) {
            this.logger.error("Telegram update failed", { updateId: update.update_id, ...this.errorFields(error) });
          }
        }
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      if (signal.aborted && this.offset !== undefined && this.offset !== this.confirmedOffset) {
        try {
          await withDeadline("getUpdates", undefined, 3_000, (attempt) =>
            this.bot.api.getUpdates({ offset: this.offset, timeout: 0, limit: 1 }, telegramSignal(attempt)));
        } catch (error) {
          this.logger.warn("Telegram final offset confirmation failed", this.errorFields(error));
        }
      }
      this.logger.info("Telegram polling stopped", { offset: this.offset });
    }
  }

  private async request<T>(
    method: string,
    signal: AbortSignal,
    request: (attempt: AbortSignal) => Promise<T>,
    deadlineMs = 20_000,
  ): Promise<T> {
    let failures = 0;
    let firstFailureAt = 0;
    while (true) {
      signal.throwIfAborted();
      const started = performance.now();
      if (failures) this.logger.info("Telegram API retry started", { method, attempt: failures + 1 });
      else this.logger.debug("Telegram API polling request started", { method });
      try {
        const result = await withDeadline(method, signal, deadlineMs, request);
        if (failures) {
          this.logger.info("Telegram API recovered", {
            method, failures, recoveryMs: Math.round(performance.now() - firstFailureAt),
          });
        }
        return result;
      } catch (error) {
        signal.throwIfAborted();
        if (failures === 0) firstFailureAt = started;
        failures += 1;
        const retryInMs = retryDelay(error, failures);
        this.logger.warn(
          error instanceof PollingDeadline ? "Telegram polling watchdog aborted a request" : "Telegram API polling request failed",
          { method, attempt: failures, durationMs: Math.round(performance.now() - started), retryInMs, ...this.errorFields(error) },
        );
        await sleep(retryInMs, undefined, { signal });
      }
    }
  }
}

class PollingDeadline extends Error {
  public constructor(method: string, ms: number) {
    super(`${method} exceeded its ${ms} ms deadline`);
    this.name = "PollingDeadline";
  }
}

async function withDeadline<T>(
  method: string,
  signal: AbortSignal | undefined,
  ms: number,
  request: (attempt: AbortSignal) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(new PollingDeadline(method, ms)), ms);
  let onAbort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(controller.signal.reason);
    controller.signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([cancelled, request(controller.signal)]);
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener("abort", onAbort);
    signal?.removeEventListener("abort", abort);
  }
}

function retryDelay(error: unknown, failures: number): number {
  if (error instanceof GrammyError) {
    if (error.error_code === 401 || error.error_code === 404) return 60_000;
    if (error.error_code === 409) return 30_000;
    if (error.error_code === 429 && error.parameters.retry_after) {
      return error.parameters.retry_after * 1_000;
    }
  }
  return Math.min(30_000, 1_000 * 2 ** (failures - 1));
}
