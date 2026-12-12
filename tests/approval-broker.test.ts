import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalBroker } from "../src/approval.js";
import type { Config } from "../src/config.js";
import type { Store } from "../src/store.js";
import { Logger } from "../src/logger.js";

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

let broker: ApprovalBroker | undefined;
afterEach(async () => broker?.stop());

describe("approval broker", () => {
  it("waits for the Telegram decision and returns it to the Cursor hook", async () => {
    const store = {
      addPendingApproval: () => undefined,
      removePendingApproval: () => undefined,
    } as unknown as Store;
    broker = new ApprovalBroker(config, store, new Logger("error"), () => 1);
    broker.setNotifier(async (id) => {
      queueMicrotask(() => broker!.decide(id, true));
    });
    await broker.start(18787);
    const response = await fetch("http://127.0.0.1:18787/approve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "touch /tmp/approved", cwd: "/" }),
    });
    await expect(response.json()).resolves.toEqual({ permission: "allow" });
  });

  it("rejects a late decision after the Cursor hook disconnects", async () => {
    const store = {
      addPendingApproval: () => undefined,
      removePendingApproval: () => undefined,
    } as unknown as Store;
    broker = new ApprovalBroker(config, store, new Logger("error"), () => 1);
    let approvalId = "";
    broker.setNotifier(async (id) => {
      approvalId = id;
    });
    await broker.start(18788);
    const controller = new AbortController();
    const response = fetch("http://127.0.0.1:18788/approve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "pm2 restart cursor-bot", cwd: "/" }),
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(approvalId).not.toBe(""));
    controller.abort();
    await expect(response).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(broker.decide(approvalId, true)).toBe(false);
  });
});
