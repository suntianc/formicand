import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { createInterface } from "node:readline";
import type { Socket } from "node:net";
import { ComputerUseError } from "./computer-action.js";

export interface ToolReply {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: { type: string; data?: string; mimeType?: string; text?: string }[];
}

export interface StdioToolOptions {
  /** Shown in errors, such as "Cua Driver". */
  name: string;
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  /** Error codes the server reports before it delivers any input, and what they mean to ComputerUse. */
  refusals?: Record<string, string>;
}
interface Waiter {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/**
 * One resident MCP server over stdio that drives the desktop, such as Cua
 * Driver or computer-use-linux. Cancelling a call ends the process: a later
 * call starts a fresh one rather than queue behind input in flight.
 */
export class StdioToolClient {
  private child?: ChildProcessByStdio<Writable, Readable, null>;
  private ready?: Promise<void>;
  private sequence = 0;
  private readonly waiting = new Map<number, Waiter>();
  constructor(private readonly options: StdioToolOptions) {}

  private start() {
    const child = spawn(this.options.command, this.options.args, {
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...process.env, ...this.options.env }
    });
    this.child = child;
    // An idle driver never keeps the backend alive; a pending call holds its own timer.
    child.unref();
    (child.stdout as Socket).unref();
    (child.stdin as unknown as Socket).unref();
    child.stdin.on("error", () => {
      /* The exit handler rejects every pending call. */
    });
    child.once("error", (error) =>
      this.drop(child, new ComputerUseError(503, error.message, "driver_unavailable"))
    );
    child.once("exit", () =>
      this.drop(child, new ComputerUseError(502, `${this.options.name} 已退出`, "driver_disconnected"))
    );
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (this.child !== child) return;
      let message: { id?: unknown; result?: unknown; error?: { message?: unknown } };
      try {
        message = JSON.parse(line) as typeof message;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        child.kill("SIGKILL");
        return;
      }
      if (typeof message.id !== "number") return;
      const waiter = this.waiting.get(message.id);
      if (!waiter) return;
      this.waiting.delete(message.id);
      if (message.error || message.result === undefined)
        waiter.reject(
          new ComputerUseError(
            502,
            typeof message.error?.message === "string"
              ? message.error.message
              : `${this.options.name} 返回无效响应`,
            "invalid_driver_response"
          )
        );
      else waiter.resolve(message.result);
    });
    this.ready = this.send("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "Formicand", version: "1" }
    }).then(
      () => {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      },
      (error: unknown) => {
        // A driver that cannot finish the handshake is replaced on the next call.
        child.kill("SIGKILL");
        throw error;
      }
    );
    return this.ready;
  }

  private send(method: string, params: unknown) {
    const child = this.child;
    if (!child)
      return Promise.reject(new ComputerUseError(502, `${this.options.name} 已退出`, "driver_disconnected"));
    const id = ++this.sequence;
    return new Promise<unknown>((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  /**
   * Run one tool. A refusal reported as `effect: "refused"` sent nothing;
   * any other failure of an input tool leaves delivery unknown.
   */
  async call(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    acting: boolean,
    timeoutMs = 15_000
  ): Promise<ToolReply> {
    signal.throwIfAborted();
    const uncertain = acting ? "unknown" : "not_sent";
    const work = (async () => {
      await (this.ready ?? this.start());
      return (await this.send("tools/call", { name, arguments: args })) as ToolReply;
    })();
    let timer: NodeJS.Timeout | undefined;
    let stop: (() => void) | undefined;
    // Set before the driver is ended, so the caller sees why rather than the exit it caused.
    let failure: Error | undefined;
    const ended = new Promise<never>((_, reject) => {
      const end = (error: Error) => {
        failure = error;
        this.close();
        reject(error);
      };
      timer = setTimeout(
        () => end(new ComputerUseError(408, "Computer Use 操作超时", "driver_timeout", uncertain, acting)),
        timeoutMs
      );
      stop = () =>
        end(
          Object.assign(new DOMException("Computer Use 操作已取消", "AbortError"), {
            errorCode: "cancelled",
            dispatchStatus: uncertain,
            requiresObservation: acting
          })
        );
      signal.addEventListener("abort", stop, { once: true });
    });
    let reply: ToolReply;
    try {
      reply = await Promise.race([work, ended]);
    } catch (error) {
      if (failure) throw failure;
      if (error instanceof ComputerUseError && error.errorCode === "driver_disconnected")
        throw new ComputerUseError(502, error.message, error.errorCode, uncertain, acting);
      throw error;
    } finally {
      clearTimeout(timer);
      if (stop) signal.removeEventListener("abort", stop);
      // The race already reported the outcome; the loser must not surface as an unhandled rejection.
      void Promise.allSettled([work, ended]);
    }
    if (reply.isError === true) {
      const result = reply.structuredContent ?? {};
      const code = typeof result.code === "string" ? result.code : "";
      const refusals = this.options.refusals ?? {};
      const refused = result.effect === "refused" || !acting || code in refusals;
      const said = result.reason ?? result.message;
      const reason = typeof said === "string" ? said.slice(0, 300) : "";
      throw new ComputerUseError(
        409,
        `${this.options.name} 未完成操作` + (code ? `（${code}）` : "") + (reason ? "：" + reason : ""),
        refusals[code] ?? (code.startsWith("stale_") ? "stale_observation" : "native_rejected"),
        refused ? "not_sent" : "unknown",
        true
      );
    }
    return reply;
  }

  private drop(child: ChildProcessByStdio<Writable, Readable, null>, error: Error) {
    if (this.child !== child) return;
    this.child = undefined;
    this.ready = undefined;
    for (const waiter of this.waiting.values()) waiter.reject(error);
    this.waiting.clear();
  }

  /** End the current driver at once; the next call starts a new one. */
  close() {
    const child = this.child;
    if (!child) return;
    this.drop(child, new ComputerUseError(502, `${this.options.name} 已退出`, "driver_disconnected"));
    child.kill("SIGKILL");
  }
}
