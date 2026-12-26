import { join } from "node:path";
import { loadConfig } from "./config.js";
import { Logger } from "./logger.js";
import { Store } from "./store.js";
import { TelegramGateway } from "./bot.js";
import { CodexSession } from "./codex-session.js";
import type { AgentOutput, AgentSession } from "./session.js";
import { ApprovalBroker } from "./approval.js";
import { telegramErrorFormatter } from "./telegram-errors.js";

const config = loadConfig();
const logger = new Logger(config.logLevel);
const errorFields = telegramErrorFormatter(config);
const store = new Store(join(config.dataDir, "state.sqlite"));
const providerName = config.provider === "codex" ? "Codex" : "Cursor";

let telegram!: TelegramGateway;
let session: AgentSession;
const output: AgentOutput = {
  async sendText(text) {
    const chatId = session.chatId;
    if (chatId) await telegram.sendText(chatId, text);
  },
  async sendMarkdown(text) {
    const chatId = session.chatId;
    if (chatId) await telegram.sendText(chatId, text, { parseMode: "Markdown" });
  },
  async sendTyping() {
    const chatId = session.chatId;
    if (chatId) await telegram.sendTyping(chatId);
  },
  async sendDiff(summary, chunks, attachment) {
    const chatId = session.chatId;
    if (!chatId) return;
    await telegram.sendText(chatId, summary);
    for (const chunk of chunks) await telegram.sendText(chatId, chunk, { parseMode: "MarkdownV2" });
    if (attachment) await telegram.sendDocument(chatId, attachment.name, attachment.content);
  },
};

const broker = new ApprovalBroker(config, store, logger, () => session.chatId);
const codex = config.provider === "codex" ? new CodexSession(config, store, logger, broker, output, {
  async invite(chatId, url, code) {
    const messageId = await telegram.sendLogin(chatId, url, code);
    store.saveLoginMessage(chatId, messageId);
    return messageId;
  },
  async finish(chatId, messageId, text, retry) {
    await telegram.finishLogin(chatId, messageId, text, retry);
    store.clearLoginMessage(chatId, messageId);
  },
  notice: (chatId, text, retry) => telegram.sendLoginNotice(chatId, text, retry),
}) : undefined;
if (config.provider === "cursor") {
  if (config.telegramHttpProxy) {
    const { installCursorProxy } = await import("./cursor-proxy.js");
    installCursorProxy(config.telegramHttpProxy, logger);
    logger.info("Cursor API uses HTTP proxy", { host: new URL(config.telegramHttpProxy).host });
  }
  const { CursorSession } = await import("./agent.js");
  session = new CursorSession(config, store, logger, output);
} else {
  session = codex!;
}

telegram = new TelegramGateway(config, logger, {
  onAuthorizedChat: (chatId) => store.saveAuthorizedChat(chatId),
  onStart: codex ? (chatId) => codex.login(chatId) : undefined,
  onLogin: codex ? (chatId) => codex.login(chatId, true) : undefined,
  codexModels: codex ? {
    list: (chatId) => codex.listModels(chatId),
    current: () => codex.modelSettings,
    save: (choice) => store.saveCodexModel(choice),
  } : undefined,
  async onPrompt(chatId, text) {
    await session.prompt(chatId, text);
  },
  async onNewSession(chatId) {
    try {
      await session.reset(chatId);
      await telegram.sendText(chatId, `Создана новая сессия ${providerName}.`);
    } catch (error) {
      await telegram.sendText(chatId, String(error));
    }
  },
  async onStatus(chatId) {
    await telegram.sendText(chatId, session.status);
  },
  async onCancel(chatId) {
    try {
      const cancelled = await session.cancel();
      if (config.provider === "cursor" && cancelled) broker.denyAll();
      await telegram.sendText(chatId, cancelled ? "Отмена текущей задачи запрошена." : "Нет выполняющейся задачи.");
    } catch (error) {
      await telegram.sendText(chatId, "Не удалось отменить задачу: " + String(error));
    }
  },
  getApprovalDetails: (id, chatId) => broker.getPendingDetails(id, chatId),
  async onApproval(id, allowed) {
    return broker.decide(id, allowed);
  },
});
broker.setNotifier((id, command, cwd) => {
  const chatId = session.chatId;
  return chatId ? telegram.sendApproval(chatId, id, command, cwd) : Promise.reject(new Error("No active Telegram chat"));
});

async function main(): Promise<void> {
  logger.info("Starting service", { provider: config.provider, pid: process.pid });
  if (config.provider === "cursor") {
    const installer = new URL("../scripts/install-cursor-hook.mjs", import.meta.url).href;
    await import(installer);
    await broker.start();
  }
  const stale = store.getLoginMessage();
  if (stale?.chatId === config.allowedUserId) {
    try {
      await telegram.finishLogin(stale.chatId, stale.messageId, "Предыдущая попытка входа завершилась.", Boolean(codex));
      store.clearLoginMessage(stale.chatId, stale.messageId);
    } catch (error) {
      logger.warn("Could not clear previous Codex login message", errorFields(error));
    }
  }
  if (shuttingDown) return;
  const polling = telegram.start();
  void codex?.login().catch((error) => logger.warn("Could not send Codex startup notice", errorFields(error)));
  await polling;
}

let shuttingDown = false;
async function shutdown(signal: string, exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info("Stopping service", { signal });
  const deadline = setTimeout(() => {
    logger.warn("Service shutdown timed out");
    process.exit(exitCode);
  }, 8_000);
  broker.denyAll();
  const operations = ["agent session", "Telegram polling", "approval broker"];
  const results = await Promise.allSettled([session.close(), telegram.stop(), broker.stop()]);
  for (const [index, result] of results.entries()) {
    if (result.status === "rejected") {
      logger.warn("Service shutdown step failed", { operation: operations[index], ...errorFields(result.reason) });
    }
  }
  clearTimeout(deadline);
  store.close();
  process.exit(exitCode);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
void main().catch((error) => {
  logger.error("Service failed", errorFields(error));
  void shutdown("service failure", 1);
});
