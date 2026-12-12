import { Agent } from "@cursor/sdk";
import type { CursorConfig } from "./config.js";
import type { Logger } from "./logger.js";
import type { Store } from "./store.js";
import { DiffCollector } from "./diffs.js";
import { TelegramTurnOutput, withTelegramFormattingInstruction, type AgentOutput, type AgentSession } from "./session.js";

type CursorAgent = Awaited<ReturnType<typeof Agent.create>>;
type CancelableRun = { cancel(): Promise<void> };

export class CursorSession implements AgentSession {
  private agent?: CursorAgent;
  private activeRun?: CancelableRun;
  private busy = false;
  private readonly turnOutput: TelegramTurnOutput;
  private closing = false;
  private forceNextRun = false;
  private currentChatId?: number;

  public constructor(
    private readonly config: CursorConfig,
    private readonly store: Store,
    private readonly logger: Logger,
    private readonly output: AgentOutput,
  ) {
    this.turnOutput = new TelegramTurnOutput(config, logger, output);
  }

  public get chatId(): number | undefined {
    const chatId = this.currentChatId ?? this.store.getSession("cursor")?.chatId;
    return chatId === this.config.allowedUserId ? chatId : undefined;
  }

  public get status(): string {
    const saved = this.store.getSession("cursor");
    const id = this.agent?.agentId ?? (saved?.chatId === this.config.allowedUserId ? saved.agentId : undefined);
    if (!id) return this.busy ? "Cursor запускает задачу." : "Сессия Cursor ещё не создана.";
    return `Cursor ${id}: ${this.busy ? "выполняет задачу" : "ожидает задачу"}.`;
  }

  public async reset(chatId: number): Promise<void> {
    if (this.busy) throw new Error("Нельзя создать сессию, пока агент выполняет задачу.");
    this.agent = undefined;
    this.store.clearSession("cursor");
    this.currentChatId = chatId;
  }

  public async cancel(): Promise<boolean> {
    if (!this.activeRun) return false;
    await this.activeRun.cancel();
    return true;
  }

  public async close(): Promise<void> {
    this.closing = true;
    await this.cancel();
  }

  public async prompt(chatId: number, text: string): Promise<void> {
    if (this.closing) return;
    if (this.busy) {
      await this.output.sendText("Агент уже выполняет задачу. Используйте /cancel либо дождитесь результата.");
      return;
    }
    this.busy = true;
    this.currentChatId = chatId;
    const stopTyping = this.turnOutput.startTyping();
    try {
      const agent = await this.getAgent(chatId);
      if (this.closing) return;
      const run = await agent.send(withTelegramFormattingInstruction(text), {
        local: { force: this.forceNextRun },
      });
      this.forceNextRun = false;
      this.activeRun = run;
      if (this.closing) {
        await run.cancel();
        return;
      }
      const diffs = new DiffCollector(this.config);
      for await (const event of run.stream()) {
        const eventRecord = event as unknown as Record<string, unknown>;
        if (eventRecord.type === "tool_call") {
          const name = typeof eventRecord.name === "string" ? eventRecord.name : "";
          const args = eventRecord.args;
          if (eventRecord.status === "running") await diffs.beforeToolCall(name, args);
          if (eventRecord.status === "completed") {
            for (const diff of await diffs.afterToolCall(name, args)) await this.turnOutput.sendDiff(diff);
          }
        }
      }
      const result = await run.wait();
      if (result.result) await this.turnOutput.sendTextChunked(result.result);
    } catch (error) {
      this.logger.error("Cursor turn failed", { error: String(error) });
      await this.output.sendText(`Задача Cursor завершилась ошибкой: ${String(error)}`);
    } finally {
      stopTyping();
      this.activeRun = undefined;
      this.busy = false;
    }
  }

  private async getAgent(chatId: number): Promise<CursorAgent> {
    if (this.agent) return this.agent;
    const saved = this.store.getSession("cursor");
    const previous = saved?.chatId === chatId ? saved : undefined;
    const options: Parameters<typeof Agent.create>[0] = {
      apiKey: this.config.cursorApiKey,
      model: {
        id: this.config.cursorModel,
        params: this.config.cursorModel === "auto-smart"
          ? [{ id: "optimize_for", value: this.config.cursorOptimizeFor }]
          : undefined,
      },
      local: { cwd: this.config.agentCwd, settingSources: ["user", "project"] },
    };
    this.agent = previous
      ? await Agent.resume(previous.agentId, options)
      : await Agent.create(options);
    this.forceNextRun = Boolean(previous);
    this.store.saveSession("cursor", { agentId: this.agent.agentId, chatId });
    return this.agent;
  }
}
