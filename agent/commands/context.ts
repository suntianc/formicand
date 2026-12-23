import {
  AgentNotRunningError,
  controlAddress,
  controlExchange,
  controlRequest
} from "../../src/kit/link/local.js";
import { RequestInputError } from "../../src/kit/request-input-error.js";
import { openSecretStore } from "../secrets.js";
import { settingsAnswer, type SettingsAnswer, type SettingsHome } from "../settings.js";
import { Prompter, readHiddenLine } from "../terminal.js";

type Method = "GET" | "POST" | "PUT" | "DELETE";

/** What every command works with: the data home, the service that may be running, and the owner. */
export class CommandContext {
  readonly address: string;
  /** Someone sits at this terminal and can be asked. */
  readonly interactive = process.stdin.isTTY;
  private opened: Prompter | undefined;
  private files: Promise<SettingsHome> | undefined;

  constructor(
    readonly home: string,
    readonly env: NodeJS.ProcessEnv = process.env
  ) {
    this.address = controlAddress(home);
  }

  /** What the command has to say, a line or more at a time. */
  print(this: void, text: string) {
    console.log(text);
  }

  /** Asks the owner; opened on first use, as it takes over the input. */
  get prompt(): Prompter {
    return (this.opened ??= new Prompter());
  }

  /** A secret typed without being shown, or the first line of piped input. */
  secret(question: string): Promise<string> {
    return this.interactive ? this.prompt.line(question, { hidden: true }) : readHiddenLine(question);
  }

  /** Something only the running service can do. */
  request<T>(path: string, method: Method = "GET", body?: Record<string, unknown>): Promise<T> {
    return controlRequest(this.address, path, method, body) as Promise<T>;
  }

  /** Whether the service answers here. */
  async running(): Promise<boolean> {
    try {
      await this.request("/status");
      return true;
    } catch (error) {
      if (error instanceof AgentNotRunningError) return false;
      throw error;
    }
  }

  /**
   * Read or change a setting. The running service does it, so the brain uses
   * a change at once; while none runs the same rules work on the files.
   */
  async settings<T>(path: string, method: Method = "GET", body?: Record<string, unknown>): Promise<T> {
    let answer: SettingsAnswer;
    try {
      const { status, text } = await controlExchange(this.address, path, method, body);
      answer = { status, body: JSON.parse(text) as unknown };
    } catch (error) {
      if (!(error instanceof AgentNotRunningError)) throw error;
      this.files ??= openSecretStore(this.home, { env: this.env }).then((store) => ({
        home: this.home,
        store
      }));
      const request = { method, path, body: () => Promise.resolve(body ?? {}) };
      const settled = await settingsAnswer(await this.files, request);
      if (!settled) throw new Error(`没有这个设置：${method} ${path}`, { cause: error });
      answer = settled;
    }
    if (answer.status === 200) return answer.body as T;
    const said = (answer.body as { error?: unknown }).error;
    const message = typeof said === "string" ? said : `Queen 返回 ${String(answer.status)}`;
    throw answer.status < 500 ? new RequestInputError(message) : new Error(message);
  }

  close() {
    this.opened?.close();
  }
}
