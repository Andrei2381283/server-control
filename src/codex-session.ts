import { createTwoFilesPatch } from "diff";
import type { ApprovalBroker } from "./approval.js";
import { CodexAuth, type LoginOutput } from "./codex-auth.js";
import { codexEfforts, formatCodexModel, type CodexModel, type CodexModelChoice } from "./codex-model.js";
import { safeCodexError } from "./codex-process.js";
import { CodexRpc, record, RpcError, string, type RpcId, type RpcObject } from "./codex-rpc.js";
import type { CodexConfig } from "./config.js";
import type { Logger } from "./logger.js";
import { TelegramTurnOutput, withTelegramFormattingInstruction, type AgentOutput, type AgentSession } from "./session.js";
import type { Store } from "./store.js";

type Connection = { rpc: CodexRpc; auth: CodexAuth; threadId?: string };
type Work = { abort: AbortController; turn?: Turn };
type Turn = {
  threadId: string;
  turnId?: string;
  interrupt?: Promise<void>;
  done: boolean;
  finish: (result?: RpcObject) => void;
  result: Promise<RpcObject | undefined>;
  final?: string;
  fallback?: string;
  error?: RpcObject;
  items: Map<string, RpcObject>;
  diffs: Set<string>;
  approvals: Map<RpcId, AbortController>;
  sending: Promise<void>;
};

const commandApproval = "item/commandExecution/requestApproval";
const fileApproval = "item/fileChange/requestApproval";
const permissionsApproval = "item/permissions/requestApproval";

export class CodexSession implements AgentSession {
  private connection?: Connection;
  private connecting?: Promise<Connection>;
  private closing = false;
  private work?: Work;
  private readonly turnOutput: TelegramTurnOutput;

  public constructor(
    private readonly config: CodexConfig,
    private readonly store: Store,
    private readonly logger: Logger,
    private readonly broker: ApprovalBroker,
    private readonly output: AgentOutput,
    private readonly loginOutput: LoginOutput,
  ) {
    this.turnOutput = new TelegramTurnOutput(config, logger, output);
  }

  public get chatId(): number | undefined {
    const known = this.store.getAuthorizedChat() ?? this.store.getSession("cursor")?.chatId;
    return known === this.config.allowedUserId ? known : undefined;
  }

  public get status(): string {
    const saved = this.store.getSession("codex");
    const thread = saved?.chatId === this.config.allowedUserId ? saved.agentId : undefined;
    return [
      "Codex: " + (this.connection?.auth.status ?? "CLI не подключён") + ".",
      formatCodexModel(this.modelSettings),
      thread ? "Сессия: " + thread : "Сессия ещё не создана.",
      this.work ? "Выполняется задача." : "Нет активной задачи.",
    ].join("\n");
  }

  public get modelSettings(): Partial<CodexModelChoice> {
    return this.store.getCodexModel() ?? { model: this.config.codexModel };
  }

  public async listModels(chatId: number): Promise<CodexModel[] | undefined> {
    let conn: Connection | undefined;
    try {
      conn = await this.connect();
      if (!await conn.auth.check(chatId)) return undefined;
      const models = new Map<string, CodexModel>();
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await conn.rpc.request("model/list", { cursor, limit: 50, includeHidden: false });
        if (!Array.isArray(page.data)) throw new Error("Codex вернул некорректный список моделей.");
        for (const value of page.data) {
          const entry = record(value);
          const model = string(entry.model);
          if (!model || entry.hidden === true) continue;
          const available = Array.isArray(entry.supportedReasoningEfforts)
            ? entry.supportedReasoningEfforts.map((option) => record(option).reasoningEffort)
            : [];
          models.set(model, {
            model,
            displayName: string(entry.displayName) ?? model,
            efforts: codexEfforts.filter((effort) => available.includes(effort)),
          });
        }
        cursor = string(page.nextCursor);
        if (cursor && seenCursors.has(cursor)) throw new Error("Codex повторил страницу списка моделей.");
        if (cursor) seenCursors.add(cursor);
      } while (cursor);
      return [...models.values()];
    } catch (error) {
      if (conn && isAuthError(error)) {
        await conn.auth.reauthenticate(chatId);
        return undefined;
      }
      throw new Error(this.errorText(error));
    }
  }

  public async login(chatId = this.chatId, reportReady = false): Promise<void> {
    try {
      const conn = await this.connect();
      if (await conn.auth.check(chatId) && chatId !== undefined && reportReady) {
        await this.loginOutput.notice(chatId, "Codex уже подключён к ChatGPT.");
      }
    } catch (error) {
      if (this.closing) return;
      const message = this.errorText(error);
      if (chatId !== undefined) await this.loginOutput.notice(chatId, message, true);
      else this.logger.warn("Codex startup check failed", { error: message });
    }
  }

  public async reset(chatId: number): Promise<void> {
    if (this.work) throw new Error("Нельзя создать сессию, пока Codex выполняет задачу.");
    const conn = this.connection;
    const threadId = conn?.threadId;
    if (conn) conn.threadId = undefined;
    this.store.clearSession("codex");
    this.store.saveAuthorizedChat(chatId);
    if (conn && threadId) void conn.rpc.request("thread/unsubscribe", { threadId }).catch(() => undefined);
  }

  public async cancel(): Promise<boolean> {
    const work = this.work;
    if (!work || work.turn?.done) return false;
    work.abort.abort();
    if (this.connection && work.turn?.turnId) await this.interrupt(this.connection, work.turn);
    return true;
  }

  public async close(): Promise<void> {
    this.closing = true;
    this.work?.abort.abort();
    const conn = this.connection;
    if (!conn) return;
    const turn = this.work?.turn;
    if (turn?.turnId && !turn.done) {
      let timeout: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          this.interrupt(conn, turn).catch(() => undefined),
          new Promise<void>((resolve) => { timeout = setTimeout(resolve, 2_000); }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    }
    await Promise.allSettled([conn.auth.close(), conn.rpc.close()]);
  }

  public async prompt(chatId: number, text: string): Promise<void> {
    if (this.closing) return;
    if (this.work) {
      await this.output.sendText("Codex уже выполняет задачу. Используйте /cancel либо дождитесь результата.");
      return;
    }
    const work: Work = { abort: new AbortController() };
    this.work = work;
    const stopTyping = this.turnOutput.startTyping();
    let conn: Connection | undefined;
    try {
      const settings = this.store.getCodexModel();
      conn = await this.connect();
      if (work.abort.signal.aborted) return;
      const signedIn = await conn.auth.check(chatId);
      if (!signedIn || work.abort.signal.aborted) return;
      const threadId = await this.getThread(conn, chatId, settings?.model ?? this.config.codexModel);
      if (work.abort.signal.aborted) return;
      const turn = createTurn(threadId);
      work.turn = turn;
      const started = await conn.rpc.request("turn/start", {
        threadId, input: [{ type: "text", text: withTelegramFormattingInstruction(text) }],
        ...settings,
      });
      turn.turnId ??= string(record(started.turn).id);
      if (!turn.turnId) {
        await conn.rpc.close();
        throw new Error("Codex не вернул ID задачи. Проверьте версию CLI.");
      }
      if (work.abort.signal.aborted && !turn.done) await this.interrupt(conn, turn);
      const completed = await turn.result;
      await turn.sending;
      if (!completed) throw new Error("Соединение с Codex прервано. Проверьте подключение и прокси.");
      if (completed.status === "interrupted" || work.abort.signal.aborted) return;
      if (completed.status !== "completed") {
        const error = completed.error ? record(completed.error) : turn.error ?? {};
        throw new RpcError(string(error.message) ?? "Codex не завершил задачу.", error);
      }
      const answer = turn.final ?? turn.fallback;
      if (answer) await this.turnOutput.sendTextChunked(answer);
    } catch (error) {
      if (work.abort.signal.aborted || this.closing) return;
      if (conn && isAuthError(error)) {
        await this.output.sendText("Задача остановилась из-за авторизации ChatGPT. После входа отправьте её снова.");
        try {
          if (await conn.auth.check(chatId, true)) {
            await this.loginOutput.notice(chatId, "Вход в ChatGPT проверен. Если ошибка повторится, проверьте аккаунт и доступ к модели.");
          }
        } catch (refreshError) {
          if (isAuthError(refreshError)) await conn.auth.reauthenticate(chatId);
          else await this.output.sendText(this.errorText(refreshError));
        }
      } else {
        const message = this.errorText(error);
        this.logger.warn("Codex turn failed", { error: message });
        await this.output.sendText("Задача Codex завершилась ошибкой: " + message);
      }
    } finally {
      work.abort.abort();
      stopTyping();
      this.work = undefined;
    }
  }

  private connect(): Promise<Connection> {
    if (this.closing) return Promise.reject(new Error("Бот завершает работу."));
    if (this.connecting) return this.connecting;
    if (this.connection) return Promise.resolve(this.connection);

    const rpc = new CodexRpc(this.config,
      (method, params, id) => this.onRpc(conn, method, params, id),
      () => {
        if (this.connection !== conn) return;
        this.connection = undefined;
        this.work?.turn?.finish();
        void conn.auth.close();
      });
    const conn: Connection = { rpc, auth: new CodexAuth(rpc, this.loginOutput) };
    this.connection = conn;
    this.connecting = rpc.request("initialize", {
      clientInfo: { name: "telegram_server_control", title: "Telegram Server Control", version: "0.1.0" },
    }).then(() => {
      rpc.notify("initialized");
      return conn;
    }).catch(async (error: unknown) => {
      await rpc.close();
      throw error;
    }).finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private async getThread(conn: Connection, chatId: number, model?: string): Promise<string> {
    if (conn.threadId) return conn.threadId;
    const saved = this.store.getSession("codex");
    const previous = saved?.chatId === chatId ? saved.agentId : undefined;
    const options = { cwd: this.config.agentCwd, model };
    let result: RpcObject;
    try {
      result = previous
        ? await conn.rpc.request("thread/resume", { ...options, threadId: previous, excludeTurns: true })
        : await conn.rpc.request("thread/start", options);
    } catch (error) {
      if (previous && error instanceof RpcError && !isAuthError(error)) {
        throw new Error("Не удалось восстановить сессию Codex. Если история недоступна, используйте /new. " + this.errorText(error));
      }
      throw error;
    }
    const threadId = string(record(result.thread).id);
    if (!threadId) throw new Error("Codex не вернул ID сессии.");
    this.store.saveSession("codex", { agentId: threadId, chatId });
    conn.threadId = threadId;
    return threadId;
  }

  private interrupt(conn: Connection, turn: Turn): Promise<void> {
    turn.interrupt ??= conn.rpc.request("turn/interrupt", { threadId: turn.threadId, turnId: turn.turnId })
      .then(() => undefined)
      .catch(async (error: unknown) => {
        if (turn.done) return;
        await conn.rpc.close();
        throw new Error(this.errorText(error));
      });
    return turn.interrupt;
  }

  private onRpc(conn: Connection, method: string, params: RpcObject, id?: RpcId): void {
    if (this.connection !== conn) return;
    if (this.closing) {
      if (id !== undefined) this.deny(conn.rpc, method, id);
      return;
    }
    if (method === "account/updated") {
      const lost = conn.auth.onUpdated(params);
      if (lost && !this.work && this.chatId !== undefined) {
        void this.login().catch(() => this.logger.warn("Could not send Codex login notice"));
      }
      return;
    }
    if (method === "account/login/completed") {
      conn.auth.onCompleted(params);
      return;
    }

    const work = this.work;
    const turn = work?.turn;
    if (turn && method === "serverRequest/resolved" && params.threadId === turn.threadId) {
      const requestId = params.requestId;
      if (typeof requestId === "number" || typeof requestId === "string") {
        const pending = turn.approvals.get(requestId);
        turn.approvals.delete(requestId);
        pending?.abort();
      }
      return;
    }
    const eventTurn = record(params.turn);
    const turnId = string(params.turnId) ?? string(eventTurn.id);
    // turn/started may precede the response to turn/start.
    if (turn && !turn.turnId && method === "turn/started" && params.threadId === turn.threadId) turn.turnId = turnId;
    const current = turn && !turn.done && turnId && turnId === turn.turnId && params.threadId === turn.threadId;
    if (id !== undefined) {
      if (current && !work.abort.signal.aborted) {
        void this.approve(conn, turn, method, params, id, work.abort.signal).catch(() => {
          this.deny(conn.rpc, method, id);
          this.logger.warn("Codex approval could not be processed", { method });
        });
      } else {
        this.deny(conn.rpc, method, id);
      }
      return;
    }
    if (!current) return;
    if (method === "turn/completed") {
      turn.finish(eventTurn);
    } else if (method === "error" && params.willRetry === false) {
      turn.error = record(params.error);
    } else if (method === "item/started") {
      const item = record(params.item);
      const itemId = string(item.id);
      if (itemId && (item.type === "fileChange" || item.type === "commandExecution")) turn.items.set(itemId, item);
    } else if (method === "item/completed") {
      this.onItem(turn, record(params.item), work.abort.signal);
    }
  }

  private onItem(turn: Turn, item: RpcObject, signal: AbortSignal): void {
    const id = string(item.id);
    if (!id) return;
    turn.items.delete(id);
    if (item.type === "agentMessage") {
      const text = string(item.text);
      if (item.phase === "final_answer") turn.final = text;
      else if (text && item.phase !== "commentary") turn.fallback = text;
    }
    if (item.type !== "fileChange" || item.status !== "completed" || turn.diffs.has(id) || !Array.isArray(item.changes)) return;
    turn.diffs.add(id);
    for (const raw of item.changes) {
      const { path, kind, diff } = record(raw);
      if (typeof path !== "string" || typeof diff !== "string" || !path) continue;
      const change = record(kind).type;
      const previous = string(record(kind).move_path) ?? string(record(kind).movePath);
      const unified = change === "add" ? createTwoFilesPatch("/dev/null", "b/" + path, "", diff)
        : change === "delete" ? createTwoFilesPatch("a/" + path, "/dev/null", diff, "")
        : diff;
      const title = previous ? previous + " → " + path : path;
      turn.sending = turn.sending.then(async () => {
        if (!this.closing && !signal.aborted) await this.turnOutput.sendDiff({ path: title, unified });
      }).catch(() => { this.logger.warn("Could not deliver Codex diff"); });
    }
  }

  private async approve(conn: Connection, turn: Turn, method: string, params: RpcObject, id: RpcId, signal: AbortSignal): Promise<void> {
    if (turn.approvals.has(id)) return;
    const item = turn.items.get(string(params.itemId) ?? "");
    const cwd = string(params.cwd) ?? string(item?.cwd) ?? this.config.agentCwd;
    const preview = approvalPreview(method, params, item);
    if (!preview) {
      this.deny(conn.rpc, method, id);
      void this.output.sendText("Codex запросил действие, которое бот не может показать для подтверждения. Запрос отклонён.")
        .catch(() => undefined);
      return;
    }
    const approval = new AbortController();
    turn.approvals.set(id, approval);
    try {
      const approved = await this.broker.requestApproval(preview, cwd, AbortSignal.any([signal, approval.signal]));
      if (turn.approvals.get(id) !== approval) return;
      const allowed = approved && !turn.done && !signal.aborted;
      if (method === permissionsApproval) {
        conn.rpc.respond(id, { permissions: allowed ? record(params.permissions) : {}, scope: "turn" });
      } else {
        conn.rpc.respond(id, { decision: allowed ? "accept" : "decline" });
      }
    } finally {
      turn.approvals.delete(id);
    }
  }

  private deny(rpc: CodexRpc, method: string, id: RpcId): void {
    if (method === commandApproval || method === fileApproval) rpc.respond(id, { decision: "decline" });
    else if (method === permissionsApproval) rpc.respond(id, { permissions: {}, scope: "turn" });
    else rpc.reject(id);
  }

  private errorText(error: unknown): string {
    return safeCodexError(error, this.config.telegramHttpProxy);
  }
}

function createTurn(threadId: string): Turn {
  let resolve!: (result?: RpcObject) => void;
  const result = new Promise<RpcObject | undefined>((done) => { resolve = done; });
  const turn: Turn = {
    threadId, result, done: false, items: new Map(), diffs: new Set(), approvals: new Map(),
    sending: Promise.resolve(),
    finish(completed) {
      if (turn.done) return;
      turn.done = true;
      for (const approval of turn.approvals.values()) approval.abort();
      resolve(completed);
    },
  };
  return turn;
}

function isAuthError(error: unknown): boolean {
  if (!(error instanceof RpcError)) return false;
  const data = record(error.data);
  const info = data.codexErrorInfo ?? data.type;
  return info === "unauthorized" || info === "reauthenticationRequired" || error.code === 401
    || ["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected"]
      .some((key) => record(record(info)[key]).httpStatusCode === 401)
    || /\b(?:401 Unauthorized|refresh token (?:has expired|was already used)|auth(?:entication)? (?:is )?required|requires (?:re-authentication|sign-in|login)|not (?:logged|signed) in)\b/i.test(error.message);
}

function approvalPreview(method: string, params: RpcObject, item?: RpcObject): string | undefined {
  const reason = string(params.reason);
  const details = reason ? "\n\nПричина: " + reason : "";
  if (method === commandApproval) {
    const network = record(params.networkApprovalContext);
    const host = string(network.host);
    if (host) return "Сетевой доступ: " + (string(network.protocol) ?? "сеть") + " " + host + details;
    const command = string(params.command) ?? string(item?.command);
    if (command) {
      const extra = record(params.additionalPermissions);
      return command + (Object.keys(extra).length ? "\n\nРазрешения:\n" + JSON.stringify(extra, null, 2) : "") + details;
    }
  }
  if (method === fileApproval) {
    const root = string(params.grantRoot);
    const changes = Array.isArray(item?.changes) ? item.changes : [];
    const paths = changes.map((change: unknown) => string(record(change).path)).filter(Boolean);
    if (paths.length || root) return "Изменение файлов:\n" + paths.join("\n") + (root ? "\nРазрешить доступ к: " + root : "") + details;
  }
  if (method === permissionsApproval) {
    const permissions = record(params.permissions);
    if (Object.keys(permissions).length) return "Разрешения до конца задачи:\n" + JSON.stringify(permissions, null, 2) + details;
  }
  return undefined;
}
