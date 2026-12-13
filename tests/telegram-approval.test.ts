import { describe, expect, it } from "vitest";
import { ApprovalBroker } from "../src/approval.js";
import { TelegramGateway } from "../src/bot.js";
import { loadConfig } from "../src/config.js";
import { Logger } from "../src/logger.js";
import { Store } from "../src/store.js";

function fixture() {
  const config = loadConfig({
    USED_PROVIDER: "codex",
    TELEGRAM_BOT_TOKEN: "test",
    TELEGRAM_ALLOWED_USER_ID: "1",
    TELEGRAM_TEXT_LIMIT: "4096",
  });
  const logger = new Logger("error");
  const store = new Store(":memory:");
  const broker = new ApprovalBroker(config, store, logger, () => 1);
  const telegram = new TelegramGateway(config, logger, {
    onPrompt: async () => {},
    onNewSession: async () => {},
    onStatus: async () => {},
    onCancel: async () => {},
    getApprovalDetails: (id, chatId) => broker.getPendingDetails(id, chatId),
    onApproval: async (id, allowed) => broker.decide(id, allowed),
  });
  const { bot } = telegram;
  bot.botInfo = {
    id: 2, is_bot: true, first_name: "Test", username: "test_bot",
    can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false,
  };
  const sent: {
    text: string;
    entities: { offset: number; length: number }[];
    reply_markup?: { inline_keyboard: { callback_data?: string }[][] };
  }[] = [];
  const answers: string[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === "sendMessage") {
      sent.push(payload as typeof sent[number]);
      return { ok: true, result: { message_id: sent.length } };
    }
    if (method === "answerCallbackQuery") {
      answers.push(String((payload as { text?: string }).text));
      return { ok: true, result: true };
    }
    if (method === "editMessageText") return { ok: true, result: { message_id: 1 } };
    throw new Error("Unexpected API method " + method);
  });
  let notified!: (id: string) => void;
  const prompt = new Promise<string>((resolve) => { notified = resolve; });
  broker.setNotifier(async (id, command, cwd) => {
    await telegram.sendApproval(1, id, command, cwd);
    notified(id);
  });
  let updateId = 0;
  function click(data: string) {
    return bot.handleUpdate({
      update_id: ++updateId,
      callback_query: {
        id: "callback-" + updateId, data, chat_instance: "test",
        from: { id: 1, is_bot: false, first_name: "Test" },
        message: { date: 1, message_id: 1, chat: { id: 1, type: "private", first_name: "Test" }, text: sent[0]!.text },
      },
    });
  }
  return {
    broker, prompt, sent, answers, click,
    close() {
      broker.denyAll();
      store.close();
    },
  };
}

describe("Telegram approval previews", () => {
  it("sends an opening preview, delivers every remaining part on request, and keeps the decision pending", async () => {
    const { broker, prompt, sent, click, close } = fixture();
    const cwd = "/tmp/project";
    // Put an emoji across the proposed boundary and include text that looks like markup.
    const command = "x".repeat(3967 - ("cwd: " + cwd + "\n").length) + "🙂" + "<&>\n".repeat(1800);
    try {
      const decision = broker.requestApproval(command, cwd, new AbortController().signal);
      const id = await prompt;
      expect(sent).toHaveLength(1);
      expect(sent[0]!.reply_markup?.inline_keyboard.flat().map((button) => button.callback_data))
        .toEqual(["approval:allow:" + id, "approval:deny:" + id, "approval:more:" + id]);
      expect(broker.getPendingDetails(id, 1)).toEqual({ command, cwd });
      expect(broker.getPendingDetails(id, 2)).toBeUndefined();

      await click("approval:more:" + id);
      await expect.poll(() => sent.length).toBe(3);
      let text = "";
      for (const message of sent) {
        expect(message.text.length).toBeLessThanOrEqual(4096);
        const [entity] = message.entities;
        const part = message.text.slice(entity!.offset, entity!.offset + entity!.length);
        expect(part.isWellFormed()).toBe(true);
        text += part;
      }
      expect(text).toBe("cwd: " + cwd + "\n" + command);
      await click("approval:allow:" + id);
      await expect(decision).resolves.toBe(true);
    } finally {
      close();
    }
  });

  it("keeps a short preview in one message and does not send details for a closed request", async () => {
    const { broker, prompt, sent, answers, click, close } = fixture();
    try {
      const decision = broker.requestApproval("echo test", "/tmp", new AbortController().signal);
      const id = await prompt;
      expect(sent[0]!.reply_markup?.inline_keyboard.flat().map((button) => button.callback_data))
        .toEqual(["approval:allow:" + id, "approval:deny:" + id]);
      broker.decide(id, true);
      await expect(decision).resolves.toBe(true);
      await click("approval:more:" + id);
      await expect.poll(() => answers.length).toBe(1);
      expect(sent).toHaveLength(1);
    } finally {
      close();
    }
  });
});
