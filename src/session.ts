import type { Config } from "./config.js";
import type { Logger } from "./logger.js";
import { formatDiffSummary, splitDiff, splitPlainText } from "./render.js";

export type AgentOutput = {
  sendText(text: string): Promise<void>;
  sendMarkdown(text: string): Promise<void>;
  sendDiff(summary: string, chunks: string[], attachment?: { name: string; content: string }): Promise<void>;
  sendTyping(): Promise<void>;
};

export interface AgentSession {
  readonly chatId: number | undefined;
  readonly status: string;
  prompt(chatId: number, text: string): Promise<void>;
  reset(chatId: number): Promise<void>;
  cancel(): Promise<boolean>;
  close(): Promise<void>;
}

export class TelegramTurnOutput {
  private typingRequestActive = false;

  public constructor(
    private readonly config: Config,
    private readonly logger: Logger,
    private readonly output: AgentOutput,
  ) {}

  public startTyping(): () => void {
    void this.sendTypingSafely();
    const timer = setInterval(() => void this.sendTypingSafely(), 4_000);
    return () => clearInterval(timer);
  }

  public async sendTextChunked(text: string): Promise<void> {
    for (const chunk of splitPlainText(text, this.config.telegramTextLimit)) await this.output.sendMarkdown(chunk);
  }

  public async sendDiff(diff: import("./diffs.js").FileDiff): Promise<void> {
    const summary = formatDiffSummary(diff);
    if (diff.omittedReason) {
      await this.output.sendDiff(summary, []);
      return;
    }
    const chunks = splitDiff(diff.unified, this.config.telegramTextLimit);
    const attachment = diff.unified.length > this.config.telegramDiffFileThreshold
      ? { name: `${diff.path.split(/[/\\]/).pop() ?? "change"}.diff`, content: diff.unified }
      : undefined;
    await this.output.sendDiff(summary, attachment ? chunks.slice(0, 1) : chunks, attachment);
  }

  private async sendTypingSafely(): Promise<void> {
    if (this.typingRequestActive) return;
    this.typingRequestActive = true;
    try {
      await this.output.sendTyping();
    } catch (error) {
      this.logger.warn("Could not send Telegram typing action", { error: String(error) });
    } finally {
      this.typingRequestActive = false;
    }
  }
}

export function withTelegramFormattingInstruction(prompt: string): string {
  return `${prompt}

Ответ будет отправлен в Telegram. Оформляй итоговый текст в обычном Telegram Markdown: используй *жирный*, _курсив_, \`код\`, \`\`\`блоки кода\`\`\` и списки при необходимости. Не используй HTML и не экранируй обычные точки, дефисы, пути или IP-адреса как в MarkdownV2.`;
}
