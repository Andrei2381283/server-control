import { Bot, Context, InlineKeyboard, InputFile } from "grammy";
import { HttpsProxyAgent } from "https-proxy-agent";
import type { ApprovalDetails } from "./approval.js";
import type { Config } from "./config.js";
import type { Logger } from "./logger.js";

export type BotHandlers = {
  onAuthorizedChat?: (chatId: number) => void;
  onStart?: (chatId: number) => Promise<void>;
  onLogin?: (chatId: number) => Promise<void>;
  onPrompt: (chatId: number, text: string) => Promise<void>;
  onNewSession: (chatId: number) => Promise<void>;
  onStatus: (chatId: number) => Promise<void>;
  onCancel: (chatId: number) => Promise<void>;
  getApprovalDetails: (id: string, chatId: number) => ApprovalDetails | undefined;
  onApproval: (id: string, allowed: boolean) => Promise<boolean>;
};

export class TelegramGateway {
  public readonly bot: Bot;
  private readonly sendingApprovalDetails = new Set<string>();

  public constructor(
    private readonly config: Config,
    private readonly logger: Logger,
    handlers: BotHandlers,
  ) {
    this.bot = new Bot(config.telegramToken, config.telegramHttpProxy ? {
      client: {
        baseFetchConfig: {
          agent: new HttpsProxyAgent(config.telegramHttpProxy),
        },
      },
    } : undefined);
    if (config.telegramHttpProxy) {
      const proxy = new URL(config.telegramHttpProxy);
      this.logger.info("Telegram API uses HTTP proxy", { host: proxy.host });
    }
    this.bot.use(async (ctx, next) => {
      if (!this.isAuthorized(ctx)) {
        this.logger.warn("Rejected Telegram update from unauthorized sender", {
          fromId: ctx.from?.id,
          chatId: ctx.chat?.id,
        });
        return;
      }
      handlers.onAuthorizedChat?.(ctx.chat!.id);
      await next();
    });

    this.bot.command("start", async (ctx) => {
      const name = config.provider === "codex" ? "Codex" : "Cursor";
      const login = config.provider === "codex" ? "\n/login — вход в ChatGPT" : "";
      await this.retry("start reply", () => ctx.reply(name + " Agent. Отправьте задачу текстом.\n/new — новая сессия\n/status — состояние\n/cancel — отменить текущую задачу" + login));
      void this.runUpdate("start check", async () => { await handlers.onStart?.(ctx.chat.id); });
    });
    if (handlers.onLogin) {
      const login = handlers.onLogin;
      this.bot.command("login", (ctx) => {
        void this.runUpdate("Codex login", () => login(ctx.chat.id));
      });
      this.bot.callbackQuery("codex:login", (ctx) => {
        void this.runUpdate("Codex login callback", async () => {
          await ctx.answerCallbackQuery();
          await login(ctx.chat!.id);
        });
      });
    }
    this.bot.command("new", (ctx) => {
      void this.runUpdate("new session", () => handlers.onNewSession(ctx.chat.id));
    });
    this.bot.command("status", (ctx) => {
      void this.runUpdate("status", () => handlers.onStatus(ctx.chat.id));
    });
    this.bot.command("cancel", (ctx) => {
      void this.runUpdate("cancel", () => handlers.onCancel(ctx.chat.id));
    });
    this.bot.callbackQuery(/^approval:more:([a-zA-Z0-9-]+)$/, (ctx) => {
      void this.runUpdate("approval details", async () => {
        const [, id] = ctx.match;
        const chatId = ctx.chat!.id;
        const details = handlers.getApprovalDetails(id, chatId);
        if (!details) {
          await ctx.answerCallbackQuery({ text: "Запрос уже закрыт или истёк" });
          return;
        }
        if (this.sendingApprovalDetails.has(id)) {
          await ctx.answerCallbackQuery({ text: "Продолжение уже отправляется" });
          return;
        }
        this.sendingApprovalDetails.add(id);
        try {
          await ctx.answerCallbackQuery({ text: "Отправляю продолжение" });
          const parts = this.approvalParts(details.command, details.cwd);
          for (let index = 1; index < parts.length; index += 1) {
            await this.sendApprovalPart(chatId, `Подтверждение • часть ${index + 1} из ${parts.length}\n\n`, parts[index]!);
          }
        } finally {
          this.sendingApprovalDetails.delete(id);
        }
      });
    });
    this.bot.callbackQuery(/^approval:(allow|deny):([a-zA-Z0-9-]+)$/, (ctx) => {
      void this.runUpdate("approval callback", async () => {
        const [, decision, id] = ctx.match;
        const handled = await handlers.onApproval(id, decision === "allow");
        const status = handled ? (decision === "allow" ? "Принято" : "Отклонено") : "Запрос уже истёк";
        await this.retry("answerCallbackQuery", () => ctx.answerCallbackQuery({ text: status }));
        const message = ctx.callbackQuery.message;
        const source = message && "text" in message ? message.text : "Подтверждение команды";
        const entities = message && "entities" in message ? message.entities : undefined;
        await this.retry("edit approval message", () => ctx.editMessageText(`${source}\n\n${status}`, {
          entities,
          reply_markup: { inline_keyboard: [] },
        }));
      });
    });
    this.bot.on("message:text", (ctx) => {
      void this.runUpdate("prompt", () => handlers.onPrompt(ctx.chat.id, ctx.message.text));
    });
    this.bot.catch((error) => this.logger.error("Telegram update failed", { error: String(error.error) }));
  }

  public async start(): Promise<void> {
    await this.retry("deleteWebhook", () => this.bot.api.deleteWebhook({ drop_pending_updates: false }));
    void this.bot.start({
      onStart: (info) => this.logger.info("Telegram bot started", { username: info.username }),
    });
  }

  public async stop(): Promise<void> {
    await this.bot.stop();
  }

  public async sendText(chatId: number, text: string, options?: { parseMode?: "HTML" | "Markdown" | "MarkdownV2" }): Promise<void> {
    try {
      await this.retry(
        "sendMessage",
        () => this.bot.api.sendMessage(chatId, text, options?.parseMode ? { parse_mode: options.parseMode } : {}),
        (error) => !options?.parseMode || !isTelegramParseError(error),
      );
    } catch (error) {
      if (!options?.parseMode || !isTelegramParseError(error)) throw error;
      this.logger.warn("Telegram markup was invalid; sent plain-text fallback", { parseMode: options.parseMode });
      await this.retry("sendMessage plain fallback", () => this.bot.api.sendMessage(chatId, text));
    }
  }

  public async sendTyping(chatId: number): Promise<void> {
    await this.retry("sendChatAction", () => this.bot.api.sendChatAction(chatId, "typing"));
  }

  public async sendApproval(chatId: number, id: string, command: string, cwd: string): Promise<void> {
    const heading = this.config.provider === "codex" ? "Требуется подтверждение Codex" : "Требуется подтверждение команды";
    const parts = this.approvalParts(command, cwd);
    const keyboard = new InlineKeyboard()
      .text("Принять", `approval:allow:${id}`)
      .text("Отклонить", `approval:deny:${id}`);
    let prefix = `${heading}\n\n`;
    if (parts.length > 1) {
      keyboard.row().text("Показать полностью", `approval:more:${id}`);
      prefix += `Часть 1 из ${parts.length}. Посмотрите продолжение перед подтверждением.\n\n`;
    }
    await this.sendApprovalPart(chatId, prefix, parts[0]!, keyboard);
  }

  private approvalParts(command: string, cwd: string): string[] {
    const text = `cwd: ${cwd}\n${command}`;
    // Reserve room for the header, part number, and the decision added by editMessageText.
    const limit = this.config.telegramTextLimit - 128;
    const parts: string[] = [];
    for (let start = 0; start < text.length;) {
      let end = Math.min(start + limit, text.length);
      if (end < text.length) {
        const last = text.charCodeAt(end - 1);
        if (last >= 0xd800 && last <= 0xdbff) end -= 1;
      }
      parts.push(text.slice(start, end));
      start = end;
    }
    return parts;
  }

  private async sendApprovalPart(chatId: number, prefix: string, part: string, keyboard?: InlineKeyboard): Promise<void> {
    await this.retry("send approval part", () => this.bot.api.sendMessage(chatId, prefix + part, {
      entities: [{ type: "pre", offset: prefix.length, length: part.length }],
      reply_markup: keyboard,
    }));
  }

  public async sendLogin(chatId: number, url: string, code: string): Promise<number> {
    const keyboard = new InlineKeyboard()
      .url("Войти в ChatGPT", url)
      .row()
      .copyText("Скопировать код", code);
    const message = await this.bot.api.sendMessage(chatId,
      `Для подключения Codex откройте ссылку и введите одноразовый код <code>${escapeHtml(code)}</code>. Не отправляйте код в чат.`,
      { parse_mode: "HTML", reply_markup: keyboard }, telegramDeadline(10_000));
    return message.message_id;
  }

  public async finishLogin(chatId: number, messageId: number, text: string, retry: boolean): Promise<void> {
    await this.bot.api.editMessageText(chatId, messageId, text, { reply_markup: loginKeyboard(retry) }, telegramDeadline(5_000));
  }

  public async sendLoginNotice(chatId: number, text: string, retry = false): Promise<void> {
    await this.bot.api.sendMessage(chatId, text, { reply_markup: loginKeyboard(retry) }, telegramDeadline(10_000));
  }

  public async sendDocument(chatId: number, name: string, content: string): Promise<void> {
    await this.retry("sendDocument", () => this.bot.api.sendDocument(chatId, new InputFile(Buffer.from(content, "utf8"), name)));
  }

  private isAuthorized(ctx: Context): boolean {
    return ctx.from?.id === this.config.allowedUserId && ctx.chat?.type === "private";
  }

  private async runUpdate(operation: string, action: () => Promise<void>): Promise<void> {
    try {
      await action();
    } catch (error) {
      this.logger.error("Telegram update action failed", { operation, error: String(error) });
    }
  }

  private async retry<T>(
    operation: string,
    request: () => Promise<T>,
    shouldRetry: (error: unknown) => boolean = () => true,
  ): Promise<T> {
    const retryDelaysMs = [15_000, 30_000, 45_000, 30_000];
    let lastError: unknown;
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
      try {
        return await request();
      } catch (error) {
        lastError = error;
        const delay = retryDelaysMs[attempt];
        if (delay === undefined || !shouldRetry(error)) break;
        this.logger.warn("Telegram API request failed; retrying", {
          operation,
          attempt: attempt + 1,
          retryInSeconds: delay / 1_000,
          error: String(error),
        });
        await wait(delay);
      }
    }
    throw lastError;
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;",
  })[character]!);
}

function loginKeyboard(retry: boolean): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  return retry ? keyboard.text("Получить новый код", "codex:login") : keyboard;
}

function telegramDeadline(ms: number): Parameters<Bot["api"]["sendMessage"]>[3] {
  // grammY's types use the AbortController polyfill, but its API also accepts native signals at runtime.
  return AbortSignal.timeout(ms) as unknown as Parameters<Bot["api"]["sendMessage"]>[3];
}

function isTelegramParseError(error: unknown): boolean {
  return error instanceof Error && /parse entities|can't parse entities/i.test(error.message);
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
