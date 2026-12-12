import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DiffCollector } from "../src/diffs.js";
import type { Config } from "../src/config.js";

let directory = "";
afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

const config: Config = {
  provider: "cursor",
  telegramToken: "token",
  allowedUserId: 1,
  cursorApiKey: "key",
  agentCwd: "/",
  cursorModel: "auto-smart",
  cursorOptimizeFor: "balanced",
  approvalTimeoutMs: 1_000,
  telegramTextLimit: 3_900,
  telegramDiffFileThreshold: 50_000,
  dataDir: "/tmp",
  logLevel: "error",
};

describe("DiffCollector", () => {
  it("captures an agent file edit", async () => {
    directory = await mkdtemp(join(tmpdir(), "cursor-bot-"));
    const path = join(directory, "config.ini");
    await writeFile(path, "mode=old\n");
    const collector = new DiffCollector(config);
    const args = { path };
    await collector.beforeToolCall("edit_file", args);
    await writeFile(path, "mode=new\n");
    const diffs = await collector.afterToolCall("edit_file", args);
    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.unified).toContain("-mode=old");
    expect(diffs[0]?.unified).toContain("+mode=new");
  });
});
