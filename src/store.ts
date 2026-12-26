import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname } from "node:path";
import type { Provider } from "./config.js";
import type { CodexModelChoice } from "./codex-model.js";

export type PersistedSession = {
  readonly agentId: string;
  readonly chatId: number;
};

export class Store {
  private readonly db: DatabaseSync;

  public constructor(databasePath: string) {
    mkdirSync(dirname(databasePath), { recursive: true });
    this.db = new DatabaseSync(databasePath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS provider_session (
        provider TEXT PRIMARY KEY CHECK (provider IN ('cursor', 'codex')),
        agent_id TEXT NOT NULL,
        chat_id INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS authorized_chat (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        chat_id INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS login_message (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        chat_id INTEGER NOT NULL,
        message_id INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS codex_settings (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        model TEXT NOT NULL,
        effort TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pending_approval (
        id TEXT PRIMARY KEY,
        command TEXT NOT NULL,
        cwd TEXT NOT NULL,
        chat_id INTEGER NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
    `);
    this.migrateLegacySession();
    this.db.exec("DELETE FROM pending_approval");
  }

  private migrateLegacySession(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'session'").get()) {
        this.db.exec(`
          INSERT OR IGNORE INTO provider_session(provider, agent_id, chat_id, updated_at)
          SELECT 'cursor', agent_id, chat_id, updated_at FROM session WHERE singleton = 1;
          DROP TABLE session;
        `);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  public getSession(provider: Provider): PersistedSession | undefined {
    const row = this.db.prepare("SELECT agent_id, chat_id FROM provider_session WHERE provider = ?").get(provider) as
      | { agent_id: string; chat_id: number }
      | undefined;
    return row && { agentId: row.agent_id, chatId: row.chat_id };
  }

  public saveSession(provider: Provider, session: PersistedSession): void {
    this.db.prepare(`
      INSERT INTO provider_session(provider, agent_id, chat_id, updated_at) VALUES(?, ?, ?, ?)
      ON CONFLICT(provider) DO UPDATE SET agent_id = excluded.agent_id, chat_id = excluded.chat_id, updated_at = excluded.updated_at
    `).run(provider, session.agentId, session.chatId, new Date().toISOString());
  }

  public clearSession(provider: Provider): void {
    this.db.prepare("DELETE FROM provider_session WHERE provider = ?").run(provider);
  }

  public getCodexModel(): CodexModelChoice | undefined {
    return this.db.prepare("SELECT model, effort FROM codex_settings WHERE singleton = 1").get() as
      CodexModelChoice | undefined;
  }

  public saveCodexModel({ model, effort }: CodexModelChoice): void {
    this.db.prepare(`
      INSERT INTO codex_settings(singleton, model, effort) VALUES(1, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET model = excluded.model, effort = excluded.effort
    `).run(model, effort);
  }

  public getAuthorizedChat(): number | undefined {
    const row = this.db.prepare("SELECT chat_id FROM authorized_chat WHERE singleton = 1").get();
    return typeof row?.chat_id === "number" ? row.chat_id : undefined;
  }

  public saveAuthorizedChat(chatId: number): void {
    this.db.prepare(`
      INSERT INTO authorized_chat(singleton, chat_id) VALUES(1, ?)
      ON CONFLICT(singleton) DO UPDATE SET chat_id = excluded.chat_id
      WHERE authorized_chat.chat_id <> excluded.chat_id
    `).run(chatId);
  }

  public getLoginMessage(): { chatId: number; messageId: number } | undefined {
    const row = this.db.prepare("SELECT chat_id, message_id FROM login_message WHERE singleton = 1").get();
    if (typeof row?.chat_id === "number" && typeof row.message_id === "number") {
      return { chatId: row.chat_id, messageId: row.message_id };
    }
  }

  public saveLoginMessage(chatId: number, messageId: number): void {
    this.db.prepare(`
      INSERT INTO login_message(singleton, chat_id, message_id) VALUES(1, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET chat_id = excluded.chat_id, message_id = excluded.message_id
    `).run(chatId, messageId);
  }

  public clearLoginMessage(chatId: number, messageId: number): void {
    this.db.prepare("DELETE FROM login_message WHERE chat_id = ? AND message_id = ?").run(chatId, messageId);
  }

  public addPendingApproval(id: string, command: string, cwd: string, chatId: number): void {
    this.db.prepare("INSERT INTO pending_approval(id, command, cwd, chat_id, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, command, cwd, chatId, new Date().toISOString());
  }

  public removePendingApproval(id: string): void {
    this.db.prepare("DELETE FROM pending_approval WHERE id = ?").run(id);
  }

  public close(): void {
    this.db.close();
  }
}
