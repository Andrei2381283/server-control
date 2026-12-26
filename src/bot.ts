import { randomUUID } from "node:crypto";
import { Bot, Context, GrammyError, InlineKeyboard, InputFile } from "grammy";
import { HttpsProxyAgent } from "https-proxy-agent";
import type { ApprovalDetails } from "./approval.js";
import { codexEffortLabels, formatCodexModel, type CodexEffort, type CodexModel, type CodexModelChoice } from "./codex-model.js";
import type { Config } from "./config.js";
import type { Logger } from "./logger.js";
import { telegramErrorFormatter, telegramSignal, type TelegramErrorFields } from "./telegram-errors.js";
import { TelegramPolling } from "./telegram-polling.js";

export type BotHandlers = {
  onAuthorizedChat?: (chatId: number) => void;
  onStart?: (chatId: number) => Promise<void>;
  onLogin?: (chatId: number) => Promise<void>;
  codexModels?: {
    list(chatId: number): Promise<CodexModel[] | undefined>;
    current(): Partial<CodexModelChoice>;
    save(choice: CodexModelChoice): void;
  };
  onPrompt: (chatId: number, text: string) => Promise<void>;
  onNewSession: (chatId: number) => Promise<void>;
  onStatus: (chatId: number) => Promise<void>;
  onCancel: (chatId: number) => Promise<void>;
  getApprovalDetails: (id: string, chatId: number) => ApprovalDetails | undefined;
  onApproval: (id: string, allowed: boolean) => Promise<boolean>;
};

type ModelMenu = {
  id: string;
  chatId: number;
  messageId?: number;
  models: readonly CodexModel[];
  expanded?: number;
  busy?: boolean;
};

export class TelegramGateway {
  public readonly bot: Bot;
  private readonly polling: TelegramPolling;
  private readonly errorFields: TelegramErrorFields;
  private readonly sendingApprovalDetails = new Set<string>();
  private modelMenu?: ModelMenu;

  public constructor(
    private readonly config: Config,
    private readonly logger: Logger,
    handlers: BotHandlers,
  ) {
    this.bot = new Bot(config.telegramToken, {
      client: {
        timeoutSeconds: 60,
        baseFetchConfig: config.telegramHttpProxy ? {
          agent: new HttpsProxyAgent(config.telegramHttpProxy),
        } : undefined,
      },
    });
    this.errorFields = telegramErrorFormatter(config);
    this.polling = new TelegramPolling(this.bot, logger, this.errorFields);
    this.bot.api.config.use(async (next, method, payload, signal) => {
      // The polling loop logs these requests with their retry and recovery state.
      if (method === "getUpdates" || method === "getMe" || method === "deleteWebhook") {
        return next(method, payload, signal);
      }
      const start = performance.now();
      const failed = (error: unknown) => this.logger.warn("Telegram API request failed", {
        method, durationMs: Math.round(performance.now() - start), ...this.errorFields(error),
      });
      try {
        const result = await next(method, payload, signal);
        if (!result.ok) failed(new GrammyError(method, result, method, payload));
        return result;
      } catch (error) {
        failed(error);
        throw error;
      }
    });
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
      this.logger.debug("Telegram update accepted", { updateId: ctx.update.update_id, chatId: ctx.chat!.id });
      handlers.onAuthorizedChat?.(ctx.chat!.id);
      await next();
    });

    this.bot.command("start", (ctx) => {
      void this.runUpdate("start", async () => {
        const name = config.provider === "codex" ? "Codex" : "Cursor";
        const codexCommands = config.provider === "codex" ? "\n/login — вход в ChatGPT\n/model — выбрать модель и Effort" : "";
        await this.retry("start reply", () => ctx.reply(name + " Agent. Отправьте задачу текстом.\n/new — новая сессия\n/status — состояние\n/cancel — отменить текущую задачу" + codexCommands));
        await handlers.onStart?.(ctx.chat.id);
      });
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
    const models = handlers.codexModels;
    this.bot.command("model", (ctx) => {
      void this.runUpdate("model menu", () => this.openModelMenu(ctx.chat.id, models));
    });
    this.bot.callbackQuery(/^codex:model:([\da-f-]+):(\d+)(?::(low|medium|high|xhigh))?$/, (ctx) => {
      const [, id, index, effort] = ctx.match;
      void this.runUpdate("model callback", () => this.handleModelCallback(ctx, id!, Number(index), effort as CodexEffort | undefined, models));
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
  }

  public start(): Promise<void> {
    return this.polling.start();
  }

  public async stop(): Promise<void> {
    await this.polling.stop();
  }

  private async openModelMenu(chatId: number, handlers: BotHandlers["codexModels"]): Promise<void> {
    if (!handlers) {
      await this.sendText(chatId, "Команда /model доступна в режиме Codex.");
      return;
    }
    const menu: ModelMenu = { id: randomUUID(), chatId, models: [] };
    this.modelMenu = menu;
    const models = await this.loadModels(chatId, handlers);
    if (!models || this.modelMenu !== menu) return;
    if (!models.length) {
      await this.sendText(chatId, "Codex не вернул доступных моделей.");
      return;
    }
    menu.models = models;
    const current = handlers.current();
    const message = await this.bot.api.sendMessage(chatId, modelMenuText(current), {
      reply_markup: modelKeyboard(menu, current.model),
    }, telegramDeadline(10_000));
    menu.messageId = message.message_id;
  }

  private async handleModelCallback(
    ctx: Context,
    id: string,
    index: number,
    effort: CodexEffort | undefined,
    handlers: BotHandlers["codexModels"],
  ): Promise<void> {
    const menu = this.modelMenu;
    const model = menu?.models[index];
    if (!handlers || !menu || !model || menu.id !== id || menu.chatId !== ctx.chat?.id
      || menu.messageId !== ctx.callbackQuery?.message?.message_id
      || (effort && (index !== menu.expanded || !model.efforts.includes(effort)))) {
      await ctx.answerCallbackQuery({ text: "Этот выбор устарел. Откройте /model." });
      return;
    }
    if (menu.busy) {
      await ctx.answerCallbackQuery({ text: "Выбор уже обрабатывается." });
      return;
    }
    if (!model.efforts.length) {
      await ctx.answerCallbackQuery({ text: "Для этой модели нет поддерживаемых уровней Effort." });
      return;
    }
    menu.busy = true;
    try {
      await ctx.answerCallbackQuery();
      if (this.modelMenu !== menu) return;
      if (effort === undefined) {
        const current = handlers.current();
        await ctx.editMessageText(modelMenuText(current, model.displayName), {
          reply_markup: modelKeyboard(menu, current.model, index),
        }, telegramDeadline(10_000));
        menu.expanded = index;
        return;
      }

      const models = await this.loadModels(menu.chatId, handlers);
      if (!models || this.modelMenu !== menu) return;
      const available = models.find((entry) => entry.model === model.model);
      if (!available?.efforts.includes(effort)) {
        await this.sendText(menu.chatId, "Модель или уровень Effort больше недоступны. Откройте /model, чтобы обновить список.");
        return;
      }
      try {
        handlers.save({ model: model.model, effort });
      } catch (error) {
        this.logger.error("Could not save Codex model", this.errorFields(error));
        await this.sendText(menu.chatId, "Не удалось сохранить настройки Codex. Попробуйте ещё раз.");
        return;
      }
      this.modelMenu = undefined;
      const confirmation = `Настройки Codex сохранены.\n\nМодель — ${available.displayName}\nEffort — ${codexEffortLabels[effort]}\n\nВыбор применится со следующего запроса.`;
      try {
        await ctx.editMessageText(confirmation, { reply_markup: { inline_keyboard: [] } }, telegramDeadline(10_000));
      } catch {
        await this.sendText(menu.chatId, confirmation);
      }
    } finally {
      menu.busy = false;
    }
  }

  private async loadModels(
    chatId: number,
    handlers: NonNullable<BotHandlers["codexModels"]>,
  ): Promise<CodexModel[] | undefined> {
    try {
      return await handlers.list(chatId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.sendText(chatId, "Не удалось получить список моделей Codex. " + message);
      return undefined;
    }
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
    const start = performance.now();
    this.logger.debug("Telegram update action started", { operation });
    try {
      await action();
      this.logger.debug("Telegram update action completed", { operation, durationMs: Math.round(performance.now() - start) });
    } catch (error) {
      this.logger.error("Telegram update action failed", {
        operation, durationMs: Math.round(performance.now() - start), ...this.errorFields(error),
      });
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
        const result = await request();
        if (attempt > 0) this.logger.info("Telegram API request recovered", { operation, attempt: attempt + 1 });
        return result;
      } catch (error) {
        lastError = error;
        if (attempt === retryDelaysMs.length || !shouldRetry(error)) break;
        if (error instanceof GrammyError && error.error_code < 500 && error.error_code !== 429) break;
        const retryAfter = error instanceof GrammyError && error.error_code === 429
          ? error.parameters.retry_after : undefined;
        const delay = retryAfter === undefined ? retryDelaysMs[attempt]! : retryAfter * 1_000;
        this.logger.warn("Telegram API request retry scheduled", {
          operation,
          nextAttempt: attempt + 2,
          retryInSeconds: delay / 1_000,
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

function modelMenuText(current: Partial<CodexModelChoice>, expanded?: string): string {
  const heading = expanded ? `Выберите Effort для ${expanded}` : "Выберите модель Codex";
  return heading + "\n\n" + formatCodexModel(current);
}

function modelKeyboard(menu: ModelMenu, currentModel?: string, expanded?: number): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  for (const [index, model] of menu.models.entries()) {
    if (index > 0) keyboard.row();
    const action = `codex:model:${menu.id}:${index}`;
    if (index === expanded) {
      for (const effort of model.efforts) {
        keyboard.text(codexEffortLabels[effort], `${action}:${effort}`).success();
      }
    } else {
      keyboard.text((model.model === currentModel ? "✓ " : "") + model.displayName, action);
    }
  }
  return keyboard;
}

function loginKeyboard(retry: boolean): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  return retry ? keyboard.text("Получить новый код", "codex:login") : keyboard;
}

function telegramDeadline(ms: number): Parameters<Bot["api"]["sendMessage"]>[3] {
  return telegramSignal(AbortSignal.timeout(ms));
}

function isTelegramParseError(error: unknown): boolean {
  return error instanceof Error && /parse entities|can't parse entities/i.test(error.message);
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
