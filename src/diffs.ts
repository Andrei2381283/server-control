import { readFile } from "node:fs/promises";
import { createTwoFilesPatch } from "diff";
import { basename, isAbsolute, resolve } from "node:path";
import type { Config } from "./config.js";

type Snapshot = { readonly path: string; readonly content: string | undefined };

export type FileDiff = {
  readonly path: string;
  readonly unified: string;
  readonly omittedReason?: string;
};

export class DiffCollector {
  private readonly before = new Map<string, Snapshot>();

  public constructor(private readonly config: Config) {}

  public async beforeToolCall(name: string, args: unknown): Promise<void> {
    if (!isFileEdit(name)) return;
    for (const path of pathsFromArgs(args, this.config.agentCwd)) {
      if (this.before.has(path)) continue;
      this.before.set(path, { path, content: await readText(path, this.config.telegramDiffFileThreshold) });
    }
  }

  public async afterToolCall(name: string, args: unknown): Promise<FileDiff[]> {
    if (!isFileEdit(name)) return [];
    const changes: FileDiff[] = [];
    for (const path of pathsFromArgs(args, this.config.agentCwd)) {
      const before = this.before.get(path);
      if (!before) continue;
      this.before.delete(path);
      const after = await readText(path, this.config.telegramDiffFileThreshold);
      if (before.content === after) continue;
      if (before.content === undefined || after === undefined) {
        changes.push({ path, unified: "", omittedReason: "Файл двоичный, нечитаемый или превышает лимит размера." });
        continue;
      }
      const unified = makeUnifiedDiff(path, before.content, after);
      changes.push({ path, unified });
    }
    return changes;
  }
}

function isFileEdit(name: string): boolean {
  return /(?:edit|write|create|delete|replace)/i.test(name) && !/shell|terminal|command/i.test(name);
}

function pathsFromArgs(args: unknown, cwd: string): string[] {
  if (!args || typeof args !== "object" || Array.isArray(args)) return [];
  const record = args as Record<string, unknown>;
  const candidate = record.path ?? record.file_path ?? record.filePath ?? record.target_file;
  if (typeof candidate !== "string" || !candidate.trim()) return [];
  return [isAbsolute(candidate) ? candidate : resolve(cwd, candidate)];
}

async function readText(path: string, maxBytes: number): Promise<string | undefined> {
  try {
    const contents = await readFile(path);
    if (contents.length > maxBytes || contents.includes(0)) return undefined;
    return contents.toString("utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    return undefined;
  }
}

function makeUnifiedDiff(path: string, before: string, after: string): string {
  const name = basename(path);
  return createTwoFilesPatch(`a/${name}`, `b/${name}`, before, after);
}
