import { resolve } from "node:path";
import "dotenv/config";
import { z } from "zod";

const commonSchema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(1),
  TELEGRAM_ALLOWED_USER_ID: z.coerce.number().int().positive(),
  AGENT_CWD: z.string().min(1).default("/"),
  APPROVAL_TIMEOUT_SECONDS: z.coerce.number().int().positive().max(3600).default(300),
  TELEGRAM_TEXT_LIMIT: z.coerce.number().int().min(512).max(4096).default(3900),
  TELEGRAM_DIFF_FILE_THRESHOLD: z.coerce.number().int().min(4096).default(50_000),
  DATA_DIR: z.string().min(1).default("./data"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  TELEGRAM_HTTP_PROXY: z.preprocess(
    (value) => typeof value === "string" && value.trim() === "" ? undefined : value,
    z.string().url().regex(/^https?:\/\//, "TELEGRAM_HTTP_PROXY must start with http:// or https://").optional(),
  ),
});

export type Provider = "cursor" | "codex";

type CommonConfig = Readonly<{
  telegramToken: string;
  allowedUserId: number;
  agentCwd: string;
  approvalTimeoutMs: number;
  telegramTextLimit: number;
  telegramDiffFileThreshold: number;
  dataDir: string;
  logLevel: "debug" | "info" | "warn" | "error";
  telegramHttpProxy?: string;
}>;

const cursorSchema = z.object({
  CURSOR_API_KEY: z.string().trim().min(1),
  CURSOR_MODEL: z.string().trim().min(1).default("auto-smart"),
  CURSOR_OPTIMIZE_FOR: z.enum(["cost", "balanced", "intelligence"]).default("balanced"),
});
const codexSchema = z.object({
  CODEX_BIN: z.string().trim().optional(),
  CODEX_MODEL: z.string().trim().optional(),
});
const providerSchema = z.object({ USED_PROVIDER: z.enum(["cursor", "codex"]).default("cursor") });

export type CursorConfig = CommonConfig & Readonly<{
  provider: "cursor";
  cursorApiKey: string;
  cursorModel: string;
  cursorOptimizeFor: "cost" | "balanced" | "intelligence";
}>;
export type CodexConfig = CommonConfig & Readonly<{
  provider: "codex";
  codexBin?: string;
  codexModel?: string;
}>;
export type Config = CursorConfig | CodexConfig;

export function loadConfig(env = process.env): Config {
  const { USED_PROVIDER: provider } = providerSchema.parse(env);
  const parsed = commonSchema.parse(env);
  const common: CommonConfig = {
    telegramToken: parsed.TELEGRAM_BOT_TOKEN,
    allowedUserId: parsed.TELEGRAM_ALLOWED_USER_ID,
    agentCwd: resolve(parsed.AGENT_CWD),
    approvalTimeoutMs: parsed.APPROVAL_TIMEOUT_SECONDS * 1_000,
    telegramTextLimit: parsed.TELEGRAM_TEXT_LIMIT,
    telegramDiffFileThreshold: parsed.TELEGRAM_DIFF_FILE_THRESHOLD,
    dataDir: resolve(parsed.DATA_DIR),
    logLevel: parsed.LOG_LEVEL,
    telegramHttpProxy: parsed.TELEGRAM_HTTP_PROXY,
  };
  if (provider === "cursor") {
    const cursor = cursorSchema.parse(env);
    return {
      ...common, provider,
      cursorApiKey: cursor.CURSOR_API_KEY,
      cursorModel: cursor.CURSOR_MODEL,
      cursorOptimizeFor: cursor.CURSOR_OPTIMIZE_FOR,
    };
  }
  const codex = codexSchema.parse(env);
  return { ...common, provider, codexBin: codex.CODEX_BIN || undefined, codexModel: codex.CODEX_MODEL || undefined };
}
