import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { CodexConfig } from "./config.js";
import { codexCommand, codexEnv } from "./codex-process.js";

export type RpcId = string | number;
export type RpcObject = Record<string, unknown>;

export function record(value: unknown): RpcObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RpcObject : {};
}

export function string(value: unknown): string | undefined {
  return typeof value === "string" && value.length ? value : undefined;
}

export class RpcError extends Error {
  public constructor(message: string, readonly data?: unknown, readonly code?: number) {
    super(message);
  }
}

type Pending = {
  resolve: (value: RpcObject) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

export class CodexRpc {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, Pending>();
  private readonly exited: Promise<void>;
  private nextId = 0;
  private error?: Error;
  private stopPromise?: Promise<void>;

  public constructor(
    config: CodexConfig,
    private readonly onMessage: (method: string, params: RpcObject, id?: RpcId) => void,
    private readonly onClose: (error: Error) => void,
  ) {
    const { executable, args } = codexCommand(config, "app-server");
    this.child = spawn(executable, args, {
      cwd: config.agentCwd,
      env: codexEnv(config.telegramHttpProxy),
      stdio: "pipe",
      windowsHide: true,
    });
    this.exited = new Promise((resolve) => this.child.once("close", () => resolve()));
    this.child.on("error", (error: NodeJS.ErrnoException) => {
      this.fail(new Error(error.code === "ENOENT"
        ? "Codex CLI не найден. Установите его, проверьте AGENT_CWD и путь CODEX_BIN."
        : "Не удалось запустить Codex CLI. Проверьте CODEX_BIN и права пользователя сервиса."));
    });
    this.child.on("exit", (code) => this.fail(new Error("Codex CLI завершился (код " + (code ?? "сигнал") + ").")));
    this.child.stdin.on("error", () => this.fail(new Error("Соединение с Codex CLI прервано.")));
    // Raw CLI diagnostics can contain credentials and request data.
    this.child.stderr.resume();
    void this.read();
  }

  public request(method: string, params: RpcObject = {}): Promise<RpcObject> {
    if (this.error) return Promise.reject(this.error);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(new Error("Codex CLI не ответил на " + method + ". Проверьте подключение и прокси."));
      }, 60_000);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }

  public notify(method: string): void {
    this.send({ method });
  }

  public respond(id: RpcId, result: RpcObject): void {
    this.send({ id, result });
  }

  public reject(id: RpcId): void {
    this.send({ id, error: { code: -32601, message: "Unsupported request by the Telegram client" } });
  }

  public close(): Promise<void> {
    this.fail(new Error("Соединение с Codex CLI закрыто."));
    return this.stopPromise!;
  }

  private send(message: RpcObject): void {
    if (!this.error) this.child.stdin.write(JSON.stringify(message) + "\n");
  }

  private async read(): Promise<void> {
    try {
      for await (const line of createInterface({ input: this.child.stdout, crlfDelay: Infinity })) {
        if (this.error) return;
        const message = record(JSON.parse(line));
        const method = string(message.method);
        const id = typeof message.id === "number" || typeof message.id === "string" ? message.id : undefined;
        if (method) {
          this.onMessage(method, record(message.params), id);
          continue;
        }
        if (id === undefined || !("error" in message || "result" in message)) throw new Error("Invalid response");
        const pending = typeof id === "number" ? this.pending.get(id) : undefined;
        if (!pending) continue;
        clearTimeout(pending.timer);
        this.pending.delete(id as number);
        if (message.error) {
          const error = record(message.error);
          pending.reject(new RpcError(string(error.message) ?? "Ошибка Codex.", error.data,
            typeof error.code === "number" ? error.code : undefined));
        } else {
          pending.resolve(record(message.result));
        }
      }
      this.fail(new Error("Поток событий Codex CLI закрыт."));
    } catch {
      this.fail(new Error("Некорректный ответ Codex CLI. Проверьте версию Codex."));
    }
  }

  private fail(error: Error): void {
    if (this.error) return;
    this.error = error;
    this.stopPromise = this.stopChild();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.onClose(error);
  }

  private async stopChild(): Promise<void> {
    this.child.stdin.end();
    if (this.child.pid && this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
    const force = setTimeout(() => {
      if (this.child.pid && this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGKILL");
    }, 3_000);
    try { await this.exited; } finally { clearTimeout(force); }
  }
}
