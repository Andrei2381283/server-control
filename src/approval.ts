import { createServer, type IncomingMessage, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import type { Config } from "./config.js";
import type { Logger } from "./logger.js";
import type { Store } from "./store.js";

export type ApprovalDetails = { readonly command: string; readonly cwd: string };

type PendingApproval = ApprovalDetails & {
  readonly chatId: number;
  readonly finish: (allowed: boolean) => void;
  readonly timer: NodeJS.Timeout;
};

export type ApprovalNotifier = (id: string, command: string, cwd: string) => Promise<void>;

export function isReadOnlyCommand(command: string): boolean {
  const normalized = command.trim();
  if (!normalized || /[|;&`>$<]|\$\(|\n|\r/.test(normalized)) return false;
  const [binary, ...arguments_] = normalized.split(/\s+/);
  if (!binary || arguments_.some((arg) => arg.startsWith("-o") || arg === "--output")) return false;
  if (binary === "pwd") return arguments_.length === 0;
  if (["ls", "find", "cat"].includes(binary)) return true;
  if (binary !== "git") return false;
  return ["status", "diff", "log", "show"].includes(arguments_[0] ?? "");
}

export class ApprovalBroker {
  private readonly pending = new Map<string, PendingApproval>();
  private server?: Server;
  private notify?: ApprovalNotifier;

  public constructor(
    private readonly config: Config,
    private readonly store: Store,
    private readonly logger: Logger,
    private readonly chatId: () => number | undefined,
  ) {}

  public setNotifier(notify: ApprovalNotifier): void {
    this.notify = notify;
  }

  public async start(port = 8787): Promise<void> {
    this.server = createServer((request, response) => void this.handleHttp(request, response));
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(port, "127.0.0.1", resolve);
    });
    this.logger.info("Approval broker listening", { host: "127.0.0.1", port });
  }

  public decide(id: string, allowed: boolean): boolean {
    const pending = this.pending.get(id);
    if (!pending) return false;
    pending.finish(allowed);
    return true;
  }

  public getPendingDetails(id: string, chatId: number): ApprovalDetails | undefined {
    const pending = this.pending.get(id);
    if (pending?.chatId === chatId) return { command: pending.command, cwd: pending.cwd };
  }

  public denyAll(): void {
    for (const id of this.pending.keys()) this.decide(id, false);
  }

  public async stop(): Promise<void> {
    this.denyAll();
    if (!this.server) return;
    await new Promise<void>((resolve, reject) => this.server!.close((error) => error ? reject(error) : resolve()));
  }

  private async handleHttp(request: IncomingMessage, response: import("node:http").ServerResponse): Promise<void> {
    if (request.method !== "POST" || request.url !== "/approve") {
      response.writeHead(404).end();
      return;
    }
    try {
      const body = await readJson(request);
      const command = typeof body.command === "string" ? body.command : "";
      const cwd = typeof body.cwd === "string" ? body.cwd : this.config.agentCwd;
      const disconnected = new AbortController();
      response.on("close", () => {
        if (!response.writableFinished) disconnected.abort();
      });
      const allowed = command.trim() !== "" && (isReadOnlyCommand(command)
        || await this.requestApproval(command, cwd, disconnected.signal));
      if (response.destroyed || response.writableEnded) return;
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ permission: allowed ? "allow" : "deny" }));
    } catch (error) {
      this.logger.error("Approval request failed", { error: String(error) });
      if (!response.destroyed && !response.writableEnded) {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ permission: "deny" }));
      }
    }
  }

  public async requestApproval(command: string, cwd: string, disconnected: AbortSignal): Promise<boolean> {
    const chatId = this.chatId();
    const notify = this.notify;
    if (!chatId || !notify || disconnected.aborted) return false;
    const id = randomUUID();
    this.store.addPendingApproval(id, command, cwd, chatId);
    const abort = () => this.decide(id, false);
    const result = new Promise<boolean>((resolve) => {
      const pending: PendingApproval = {
        chatId,
        command,
        cwd,
        timer: setTimeout(() => pending.finish(false), this.config.approvalTimeoutMs),
        finish: (allowed: boolean) => {
          if (!this.pending.has(id)) return;
          clearTimeout(pending.timer);
          disconnected.removeEventListener("abort", abort);
          this.pending.delete(id);
          try {
            this.store.removePendingApproval(id);
            resolve(allowed);
          } catch {
            this.logger.error("Could not remove pending approval", { approvalId: id });
            resolve(false);
          }
        },
      };
      this.pending.set(id, pending);
      disconnected.addEventListener("abort", abort, { once: true });
    });
    void Promise.resolve().then(() => {
      if (this.pending.has(id)) return notify(id, command, cwd);
    }).catch(() => {
      this.logger.error("Could not deliver approval request", { approvalId: id });
      this.decide(id, false);
    });
    return result;
  }
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  const value: unknown = JSON.parse(body);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid approval payload");
  return value as Record<string, unknown>;
}
