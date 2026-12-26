import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalBroker } from "../src/approval.js";
import { TelegramGateway } from "../src/bot.js";
import { CodexSession } from "../src/codex-session.js";
import { codexCommand, codexEnv, safeCodexError } from "../src/codex-process.js";
import { loadConfig } from "../src/config.js";
import { Logger } from "../src/logger.js";
import { Store } from "../src/store.js";

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: vi.fn((command, args, options) => real.spawn(process.execPath, [
      fileURLToPath(new URL("./fixtures/fake-codex.mjs", import.meta.url)),
      command, ...args,
    ], options)),
  };
});

const common = { TELEGRAM_BOT_TOKEN: "test", TELEGRAM_ALLOWED_USER_ID: "1", AGENT_CWD: process.cwd() };
let store: Store | undefined;
const sessions: CodexSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close()));
  store?.close();
  store = undefined;
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

function fixture(options: NodeJS.ProcessEnv = {}) {
  const config = loadConfig({ ...common, USED_PROVIDER: "codex", APPROVAL_TIMEOUT_SECONDS: "1", ...options });
  if (config.provider !== "codex") throw new Error("Expected Codex mode");
  store ??= new Store(":memory:");
  store.saveAuthorizedChat(1);
  const logger = new Logger("error");
  const broker = new ApprovalBroker(config, store, logger, () => 1);
  const notifier = vi.fn(async (_id: string, _command: string) => {});
  broker.setNotifier(notifier);
  const out = {
    sendText: vi.fn(async (_text: string) => {}),
    sendMarkdown: vi.fn(async (_text: string) => {}),
    sendDiff: vi.fn(async (_summary: string, _chunks: string[]) => {}),
    sendTyping: vi.fn(async () => {}),
  };
  const login = {
    invite: vi.fn(async (_chatId: number, _url: string, _code: string) => 11),
    finish: vi.fn(async (_chatId: number, _messageId: number, _text: string, _retry: boolean) => {}),
    notice: vi.fn(async (_chatId: number, _text: string, _retry?: boolean) => {}),
  };
  const session = new CodexSession(config, store, logger, broker, out, login);
  sessions.push(session);
  return { session, out, login, broker, notifier };
}

describe("provider configuration", () => {
  it("defaults to Cursor, requires its key, and ignores inactive provider settings", () => {
    expect(loadConfig({ ...common, CURSOR_API_KEY: "key" })).toMatchObject({ provider: "cursor", cursorModel: "auto-smart" });
    expect(() => loadConfig(common)).toThrow(/CURSOR_API_KEY/);
    expect(() => loadConfig({ ...common, USED_PROVIDER: "other" })).toThrow(/USED_PROVIDER/);
    expect(loadConfig({ ...common, USED_PROVIDER: "codex", CURSOR_OPTIMIZE_FOR: "invalid", CODEX_MODEL: " " }))
      .toMatchObject({ provider: "codex", codexBin: undefined, codexModel: undefined });
  });

  it("uses the project CLI unless CODEX_BIN explicitly selects another executable", () => {
    const config = loadConfig({ ...common, USED_PROVIDER: "codex", CODEX_BIN: " " });
    if (config.provider !== "codex") throw new Error("Expected Codex mode");
    const launch = codexCommand(config, "app-server");
    expect(launch.executable).toMatch(/@openai[/\\]codex-[^/\\]+[/\\]vendor[/\\][^/\\]+[/\\]bin[/\\]codex(?:\.exe)?$/);
    expect(launch.args.at(-1)).toBe("app-server");
    const override = codexCommand({ ...config, codexBin: "custom-codex" }, "app-server");
    expect(override).toEqual({ executable: "custom-codex", args: ["-c", 'forced_login_method="chatgpt"', "app-server"] });
  });

  it("sets a single proxy for the child process and redacts its credentials", () => {
    const proxy = "https://bob:p%40ss@proxy.example:1234";
    const env = codexEnv(proxy, { https_proxy: "old", NO_PROXY: "*", TELEGRAM_BOT_TOKEN: "bot-secret" });
    expect(env.HTTPS_PROXY).toBe(proxy);
    expect(env.HTTP_PROXY).toBe(proxy);
    expect(env.ALL_PROXY).toBe(proxy);
    expect(env.NO_PROXY).toBe("localhost,127.0.0.1,::1");
    expect(env.TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(codexEnv(undefined, { HTTPS_PROXY: "existing" }).HTTPS_PROXY).toBe("existing");
    expect(safeCodexError(new Error(proxy + " p@ss"), proxy)).toBe("[proxy] [redacted]");
  });

  it("migrates the legacy Cursor row once and isolates resets from Codex", async () => {
    const folder = await mkdtemp(join(tmpdir(), "server-control-store-"));
    const path = join(folder, "state.sqlite");
    try {
      const legacy = new DatabaseSync(path);
      legacy.exec("CREATE TABLE session (singleton INTEGER PRIMARY KEY, agent_id TEXT, chat_id INTEGER, updated_at TEXT);");
      legacy.prepare("INSERT INTO session VALUES (1, ?, ?, ?)").run("cursor-old", 1, "date");
      legacy.close();
      let db = new Store(path);
      expect(db.getSession("cursor")).toEqual({ agentId: "cursor-old", chatId: 1 });
      db.saveSession("codex", { agentId: "codex-new", chatId: 1 });
      db.saveCodexModel({ model: "first", effort: "medium" });
      db.saveCodexModel({ model: "second", effort: "high" });
      db.clearSession("cursor");
      db.close();
      db = new Store(path);
      expect(db.getSession("cursor")).toBeUndefined();
      expect(db.getSession("codex")?.agentId).toBe("codex-new");
      expect(db.getCodexModel()).toEqual({ model: "second", effort: "high" });
      db.close();
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});

describe("Codex over stdio", () => {
  it("lists visible models across pages and uses the IDs and supported picker efforts", async () => {
    const proxy = "http://proxy.example:1234";
    const { session } = fixture({ TELEGRAM_HTTP_PROXY: proxy });
    expect(await session.listModels(1)).toEqual([
      { model: "first", displayName: "Model first", efforts: ["low", "medium", "high", "xhigh"] },
      { model: "second", displayName: "Model second", efforts: ["medium", "xhigh"] },
    ]);
    expect(vi.mocked(spawn).mock.lastCall?.[2]).toMatchObject({ env: { HTTPS_PROXY: proxy } });
  });

  it("offers a ChatGPT login when listing models without a session", async () => {
    vi.stubEnv("TEST_CODEX_LOGIN", "required");
    const { session, login } = fixture();
    expect(await session.listModels(1)).toBeUndefined();
    expect(login.invite).toHaveBeenCalledWith(1, "https://auth.openai.com/codex/device", "TEST-1");
  });

  it("applies the saved model to the next turn in the same thread, on resume, and after /new", async () => {
    const { session, out } = fixture({ CODEX_MODEL: "configured" });
    const lastAnswer = (output = out) => JSON.parse(output.sendMarkdown.mock.lastCall![0]);

    await session.prompt(1, "Settings");
    expect(lastAnswer()).toEqual({
      threadId: "test-thread", threadMethod: "thread/start", threadModel: "configured",
    });

    store!.saveCodexModel({ model: "second", effort: "high" });
    await session.prompt(1, "Settings");
    const selection = { threadId: "test-thread", model: "second", effort: "high" };
    expect(lastAnswer()).toEqual({ ...selection, threadMethod: "thread/start", threadModel: "configured" });
    expect(session.status).toContain("Модель — second\nEffort — high");

    await session.close();
    const resumed = fixture({ CODEX_MODEL: "configured" });
    await resumed.session.prompt(1, "Settings");
    expect(lastAnswer(resumed.out)).toEqual({ ...selection, threadMethod: "thread/resume", threadModel: "second" });
    await resumed.session.reset(1);
    await resumed.session.prompt(1, "Settings");
    expect(lastAnswer(resumed.out)).toEqual({ ...selection, threadMethod: "thread/start", threadModel: "second" });
  });

  it("reports an unavailable configured model without silently selecting another", async () => {
    const { session, out } = fixture({ CODEX_MODEL: "inaccessible-model" });
    await session.prompt(1, "Normal");
    expect(out.sendText).toHaveBeenCalledWith(expect.stringContaining("Model inaccessible-model is not available"));
    expect(store?.getSession("codex")).toBeUndefined();
  });

  it("delivers the final answer and each applied diff once, and recovers after a crash", async () => {
    const { session, out } = fixture({ TELEGRAM_HTTP_PROXY: "http://proxy.example:3128", CODEX_MODEL: "test-model" });
    await session.prompt(1, "Normal");
    expect(out.sendText.mock.calls).toEqual([]);
    expect(out.sendMarkdown).toHaveBeenLastCalledWith("Done");
    expect(out.sendDiff).toHaveBeenCalledTimes(1);
    expect(out.sendDiff.mock.calls[0]?.[1][0]).toContain("+new line");
    expect(store?.getSession("codex")?.agentId).toBe("test-thread");
    expect(vi.mocked(spawn).mock.calls[0]?.[2]?.env?.HTTPS_PROXY).toBe("http://proxy.example:3128");

    await session.prompt(1, "Crash");
    expect(out.sendText).toHaveBeenCalledWith(expect.stringContaining("ошибкой"));
    await session.prompt(1, "Normal");
    expect(out.sendMarkdown).toHaveBeenCalledTimes(2);
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(2);
    await session.prompt(1, "Malformed");
    expect(out.sendText).toHaveBeenCalledTimes(2);
  });

  it("sends a native approval even for pwd, handles rejection and timeout, and cancels pending approvals", async () => {
    const { session, out, broker, notifier } = fixture();
    const accepted = session.prompt(1, "Approve");
    await vi.waitFor(() => expect(notifier).toHaveBeenCalledTimes(1));
    expect(notifier.mock.calls[0]?.[1]).toBe("pwd");
    expect(broker.decide(notifier.mock.calls[0]![0], true)).toBe(true);
    await accepted;
    expect(out.sendMarkdown).toHaveBeenLastCalledWith("accept");

    await session.prompt(1, "Approve and time out");
    expect(out.sendMarkdown).toHaveBeenLastCalledWith("decline");
    expect(broker.decide(notifier.mock.calls[1]![0], true)).toBe(false);

    const cancelled = session.prompt(1, "Approve and cancel");
    await vi.waitFor(() => expect(notifier).toHaveBeenCalledTimes(3));
    expect(await session.cancel()).toBe(true);
    await cancelled;
    expect(broker.decide(notifier.mock.calls[2]![0], true)).toBe(false);
    expect(out.sendMarkdown).toHaveBeenCalledTimes(2);
  });

  it("prompts once per login, retries an expired code, and reauthenticates after losing the account", async () => {
    vi.stubEnv("TEST_CODEX_LOGIN", "required");
    vi.stubEnv("TEST_CODEX_EXPIRE", "once");
    const { session, out, login } = fixture();
    await session.prompt(1, "Normal");
    expect(login.invite).toHaveBeenCalledWith(1, "https://auth.openai.com/codex/device", "TEST-1");
    await session.login(1, true);
    expect(login.invite).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(login.finish).toHaveBeenCalledWith(1, 11, expect.any(String), true));
    await session.login(1, true);
    await vi.waitFor(() => expect(login.finish).toHaveBeenCalledWith(1, 11, expect.stringContaining("подключён"), false));
    expect(out.sendMarkdown).not.toHaveBeenCalled();
    await session.prompt(1, "Normal");
    expect(out.sendMarkdown).toHaveBeenCalledWith("Done");
    await session.prompt(1, "Expired");
    expect(login.invite).toHaveBeenCalledTimes(3);
    await vi.waitFor(() => expect(login.finish).toHaveBeenCalledTimes(3));
    expect(out.sendMarkdown).toHaveBeenCalledTimes(1);
  });
});

it("blocks login callbacks from unauthorized senders and non-private chats", async () => {
  const config = loadConfig({ ...common, USED_PROVIDER: "codex" });
  const onLogin = vi.fn(async () => {});
  const bot = new TelegramGateway(config, new Logger("error"), {
    onLogin,
    onPrompt: async () => {},
    onNewSession: async () => {},
    onStatus: async () => {},
    onCancel: async () => {},
    getApprovalDetails: () => undefined,
    onApproval: async () => false,
  }).bot;
  bot.botInfo = {
    id: 2, is_bot: true, first_name: "Test", username: "test_bot",
    can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false,
  };
  for (const [id, type] of [[3, "private"], [1, "group"]] as const) {
    await bot.handleUpdate({
      update_id: id,
      callback_query: {
        id: "callback", data: "codex:login", chat_instance: "test",
        from: { id, is_bot: false, first_name: "Test" },
        message: { date: 0, message_id: 1, chat: { id, type, title: "Test", first_name: "Test" } },
      },
    });
  }
  expect(onLogin).not.toHaveBeenCalled();
});
