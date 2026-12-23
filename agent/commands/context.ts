import { mkdir } from "node:fs/promises";
import {
  AgentNotRunningError,
  controlAddress,
  controlExchange,
  controlRequest,
  type ControlAddress
} from "../../src/kit/link/local.js";
import { keptModelsDev } from "../../src/kit/model/models-dev.js";
import { RequestInputError } from "../../src/kit/request-input-error.js";
import { catalogCopy } from "../environment.js";
import { openSecretStore } from "../secrets.js";
import { settingsAnswer, type SettingsAnswer, type SettingsHome } from "../settings.js";
import { Prompter, readHiddenLine } from "../../src/kit/terminal.js";

type Method = "GET" | "POST" | "PUT" | "DELETE";

/** What every command works with: the data home, the service that may be running, and the owner. */
export class CommandContext {
  readonly address: ControlAddress;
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

  /** Waits for something slow; Ctrl+C stops the wait, also once questions have been asked. */
  whileHere<T>(work: Promise<T>): Promise<T> {
    return this.opened ? this.opened.during(work) : work;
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
      this.files ??= this.openFiles();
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

  /** The data home as the service would have it: there, and with the model catalog it last fetched. */
  private async openFiles(): Promise<SettingsHome> {
    await mkdir(this.home, { recursive: true, mode: 0o700 });
    await keptModelsDev(catalogCopy(this.home));
    return { home: this.home, store: await openSecretStore(this.home, { env: this.env }) };
  }

  close() {
    this.opened?.close();
  }
}
