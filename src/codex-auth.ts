import type { CodexRpc, RpcObject } from "./codex-rpc.js";
import { record, string } from "./codex-rpc.js";

export type LoginOutput = {
  invite(chatId: number, url: string, code: string): Promise<number>;
  finish(chatId: number, messageId: number, text: string, retry: boolean): Promise<void>;
  notice(chatId: number, text: string, retry?: boolean): Promise<void>;
};

type LoginAttempt = {
  id: string;
  chatId: number;
  message: Promise<number>;
  completion?: Promise<void>;
};

export class CodexAuth {
  private signedIn?: boolean;
  private attempt?: LoginAttempt;
  private pendingCheck?: Promise<boolean>;
  private loginChat?: number;
  private closed = false;

  public constructor(private readonly rpc: CodexRpc, private readonly output: LoginOutput) {}

  public get status(): string {
    if (this.attempt) return "ожидает входа в ChatGPT";
    if (this.signedIn === undefined) return "вход ещё не проверен";
    return this.signedIn ? "вход в ChatGPT выполнен" : "требуется вход в ChatGPT";
  }

  public check(chatId?: number, refresh = false): Promise<boolean> {
    if (this.attempt) return Promise.resolve(false);
    if (chatId !== undefined) this.loginChat = chatId;
    this.pendingCheck ??= this.checkAccount(refresh).finally(() => {
      this.pendingCheck = undefined;
      this.loginChat = undefined;
    });
    return this.pendingCheck;
  }

  public async reauthenticate(chatId: number): Promise<void> {
    if (this.attempt || this.closed) return;
    this.signedIn = false;
    this.pendingCheck ??= this.offerLogin(chatId).then(() => false).finally(() => { this.pendingCheck = undefined; });
    await this.pendingCheck;
  }

  public onUpdated(params: RpcObject): boolean {
    const lost = this.signedIn === true && params.authMode === null;
    this.signedIn = params.authMode === "chatgpt";
    return lost;
  }

  public onCompleted(params: RpcObject): void {
    const attempt = this.attempt;
    if (!attempt || attempt.id !== params.loginId) return;
    attempt.completion ??= this.complete(attempt, params.success === true);
  }

  public close(): Promise<void> {
    this.closed = true;
    const attempt = this.attempt;
    if (!attempt) return Promise.resolve();
    if (attempt.completion) return attempt.completion;
    this.attempt = undefined;
    return this.finish(attempt, "Попытка входа завершилась. Запросите новый код.", true);
  }

  private async checkAccount(refresh: boolean): Promise<boolean> {
    const result = await this.rpc.request("account/read", { refreshToken: refresh });
    if (this.closed) return false;
    this.signedIn = record(result.account).type === "chatgpt";
    if (this.signedIn || this.loginChat === undefined) return this.signedIn;
    await this.offerLogin(this.loginChat);
    return false;
  }

  private async offerLogin(chatId: number): Promise<void> {
    let login: RpcObject;
    try {
      login = await this.rpc.request("account/login/start", { type: "chatgptDeviceCode" });
    } catch {
      if (!this.closed) {
        await this.output.notice(chatId,
          "Не удалось получить код ChatGPT. Проверьте подключение и разрешение входа по коду устройства в настройках ChatGPT.", true);
      }
      return;
    }
    const id = string(login.loginId);
    const code = string(login.userCode);
    const url = string(login.verificationUrl);
    if (this.closed) return;
    if (login.type !== "chatgptDeviceCode" || !id || !code || !url || !isVerificationUrl(url)) {
      if (id) void this.rpc.request("account/login/cancel", { loginId: id }).catch(() => undefined);
      await this.output.notice(chatId, "Codex вернул неподдерживаемый ответ при входе. Проверьте версию CLI.", true);
      return;
    }
    const attempt: LoginAttempt = {
      id, chatId,
      message: Promise.resolve().then(() => this.output.invite(chatId, url, code)),
    };
    this.attempt = attempt;
    try {
      await attempt.message;
    } catch {
      if (this.attempt === attempt) {
        this.attempt = undefined;
        void this.rpc.request("account/login/cancel", { loginId: id }).catch(() => undefined);
        throw new Error("Не удалось отправить ссылку для входа в Telegram.");
      }
    }
  }

  private async complete(attempt: LoginAttempt, completed: boolean): Promise<void> {
    let confirmed = false;
    try {
      if (completed) {
        const result = await this.rpc.request("account/read", { refreshToken: false });
        confirmed = record(result.account).type === "chatgpt";
      }
    } catch { /* The connection closed before the login could be verified. */ }
    if (this.attempt !== attempt) return;
    this.attempt = undefined;
    this.signedIn = confirmed;
    await this.finish(attempt, confirmed
      ? "Codex подключён. Можно отправлять задачи. Если задача не запустилась, отправьте её снова."
      : "Вход в ChatGPT не завершён. Запросите новый код.", !confirmed);
  }

  private async finish(attempt: LoginAttempt, text: string, retry: boolean): Promise<void> {
    try {
      await this.output.finish(attempt.chatId, await attempt.message, text, retry);
    } catch {
      // The Telegram message may have been deleted, or Telegram may be unavailable.
      await this.output.notice(attempt.chatId, text, retry).catch(() => undefined);
    }
  }
}

function isVerificationUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.origin === "https://auth.openai.com" && url.pathname === "/codex/device" && !url.username && !url.password;
  } catch {
    return false;
  }
}
