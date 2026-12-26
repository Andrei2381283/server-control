import { describe, expect, it, vi } from "vitest";
import { TelegramGateway } from "../src/bot.js";
import { codexEfforts, type CodexModel } from "../src/codex-model.js";
import { loadConfig } from "../src/config.js";
import { Logger } from "../src/logger.js";

type Button = { text: string; callback_data: string; style?: string };
type Message = { text: string; reply_markup?: { inline_keyboard: Button[][] } };

function fixture(provider = "codex") {
  const config = loadConfig({
    USED_PROVIDER: provider,
    TELEGRAM_BOT_TOKEN: "test",
    TELEGRAM_ALLOWED_USER_ID: "1",
    CURSOR_API_KEY: "test",
  });
  const catalog: CodexModel[] = [
    { model: "first", displayName: "First", efforts: codexEfforts },
    { model: "second", displayName: "Second", efforts: ["medium", "xhigh"] },
  ];
  const list = vi.fn(async () => catalog);
  const save = vi.fn();
  const onPrompt = vi.fn();
  const { bot } = new TelegramGateway(config, new Logger("error"), {
    codexModels: provider === "codex" ? { list, current: () => ({ model: "first" }), save } : undefined,
    onPrompt,
    onNewSession: async () => {},
    onStatus: async () => {},
    onCancel: async () => {},
    getApprovalDetails: () => undefined,
    onApproval: async () => false,
  });
  bot.botInfo = {
    id: 2, is_bot: true, first_name: "Test", username: "test_bot",
    can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false,
  };
  const sent: Message[] = [];
  const edited: Message[] = [];
  const answers: (string | undefined)[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === "sendMessage") {
      sent.push(payload as Message);
      return { ok: true, result: { message_id: sent.length } };
    }
    if (method === "editMessageText") {
      edited.push(payload as Message);
      return { ok: true, result: { message_id: 1 } };
    }
    if (method === "answerCallbackQuery") {
      answers.push((payload as { text?: string }).text);
      return { ok: true, result: true };
    }
    throw new Error("Unexpected API method " + method);
  });
  const chat = { id: 1, type: "private" as const, first_name: "Test" };
  const from = { id: 1, is_bot: false, first_name: "Test" };
  let updateId = 0;
  const command = () => bot.handleUpdate({
    update_id: ++updateId,
    message: {
      date: 1, message_id: updateId, chat, from, text: "/model",
      entities: [{ type: "bot_command", offset: 0, length: 6 }],
    },
  });
  const click = (button: Button, messageId = 1) => bot.handleUpdate({
    update_id: ++updateId,
    callback_query: {
      id: "callback-" + updateId, data: button.callback_data, chat_instance: "test", from,
      message: { date: 1, message_id: messageId, chat, text: "Выберите модель Codex" },
    },
  });
  return { catalog, list, save, onPrompt, sent, edited, answers, command, click };
}

function rows(message: Message): Button[][] {
  return message.reply_markup!.inline_keyboard;
}

describe("Telegram model picker", () => {
  it("replaces only the selected row with green effort buttons and saves on confirmation", async () => {
    const { save, sent, edited, answers, click, command, onPrompt } = fixture();
    await command();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const [[first], [second]] = rows(sent[0]!) as [Button[], Button[]];
    expect(first?.text).toBe("✓ First");
    expect(second?.text).toBe("Second");

    await click(first!);
    await vi.waitFor(() => expect(edited).toHaveLength(1));
    const firstOptions = rows(edited[0]!)[0]!;
    expect(firstOptions.map(({ text, style }) => [text, style])).toEqual([
      ["Low", "success"], ["Medium", "success"], ["High", "success"], ["XHigh", "success"],
    ]);
    expect(rows(edited[0]!)[1]).toEqual([second]);
    expect(save).not.toHaveBeenCalled();

    await click(second!);
    await vi.waitFor(() => expect(edited).toHaveLength(2));
    const switched = rows(edited[1]!);
    expect(switched[0]).toEqual([first]);
    expect(switched[1]?.map(({ text, style }) => [text, style])).toEqual([
      ["Medium", "success"], ["XHigh", "success"],
    ]);
    await click(firstOptions[0]!);
    await vi.waitFor(() => expect(answers.at(-1)).toMatch(/устарел/));
    expect(save).not.toHaveBeenCalled();

    const chosen = switched[1]![1]!;
    await click(chosen);
    await vi.waitFor(() => expect(edited).toHaveLength(3));
    expect(save).toHaveBeenCalledExactlyOnceWith({ model: "second", effort: "xhigh" });
    expect(edited[2]?.text).toMatch(/Second[\s\S]*XHigh/);
    expect(rows(edited[2]!)).toEqual([]);
    await click(chosen);
    await vi.waitFor(() => expect(answers.at(-1)).toMatch(/устарел/));
    expect(save).toHaveBeenCalledTimes(1);
    expect(onPrompt).not.toHaveBeenCalled();
  });

  it("rejects expired menus and preserves settings if an effort becomes unavailable", async () => {
    const { catalog, list, save, sent, edited, answers, click, command } = fixture();
    await command();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await command();
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    await click(rows(sent[0]!)[0]![0]!);
    await vi.waitFor(() => expect(answers.at(-1)).toMatch(/устарел/));

    await click(rows(sent[1]!)[0]![0]!, 2);
    await vi.waitFor(() => expect(edited).toHaveLength(1));
    list.mockResolvedValueOnce(catalog.slice(1));
    await click(rows(edited[0]!)[0]![0]!, 2);
    await vi.waitFor(() => expect(sent.at(-1)?.text).toMatch(/больше недоступны/));
    expect(save).not.toHaveBeenCalled();
  });

  it("handles Cursor mode without forwarding the command as a prompt", async () => {
    const { list, sent, onPrompt, command } = fixture("cursor");
    await command();
    await vi.waitFor(() => expect(sent[0]?.text).toMatch(/доступна в режиме Codex/));
    expect(list).not.toHaveBeenCalled();
    expect(onPrompt).not.toHaveBeenCalled();
  });

  it("reports a list error and lets the user reopen the picker", async () => {
    const { list, save, sent, command } = fixture();
    list.mockRejectedValueOnce(new Error("Codex CLI не ответил на model/list."));
    await command();
    await vi.waitFor(() => expect(sent[0]?.text).toMatch(/Не удалось получить список моделей/));
    await command();
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(rows(sent[1]!)).toHaveLength(2);
    expect(save).not.toHaveBeenCalled();
  });
});
