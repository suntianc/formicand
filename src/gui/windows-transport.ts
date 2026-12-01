import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { ComputerUseError } from "./computer-action.js";

type Pending = {
  acting: boolean;
  resolve(value: unknown): void;
  reject(error: Error): void;
  cleanup(): void;
};
type Generation = {
  child: ChildProcessWithoutNullStreams;
  pending: Map<number, Pending>;
  discarded: number;
};
const maximum = 12 * 1024 * 1024;
// Matches the Rust RPC worker's sync_channel capacity, including reads awaiting late replies.
const nativeQueueCapacity = 16;

export class WindowsComputerTransport {
  private current?: Generation;
  private nextId = 0;
  onInterruption?: (reason: string) => void;
  onTargetClosed?: (sessionId: string) => void;
  onUserStop?: (sessionId: string) => void;
  constructor(
    private readonly executable: string,
    private readonly args = ["--rpc"]
  ) {}

  private stop(instance: Generation, code: string, interrupt: boolean) {
    if (this.current !== instance) return;
    this.current = undefined;
    instance.child.kill();
    for (const pending of instance.pending.values()) {
      pending.cleanup();
      pending.reject(
        new ComputerUseError(
          503,
          "Windows 窗口驱动连接已中断",
          code,
          pending.acting ? "unknown" : "not_sent",
          pending.acting
        )
      );
    }
    instance.pending.clear();
    if (interrupt) this.onInterruption?.(code);
  }

  reset() {
    if (this.current) this.stop(this.current, "cancelled", false);
  }
  get connected() {
    return this.current !== undefined;
  }
  get generation() {
    return this.current?.child;
  }

  private start(): Generation {
    if (this.current) return this.current;
    const child = spawn(this.executable, this.args, { windowsHide: true, stdio: "pipe" });
    const instance = {
      child,
      pending: new Map<number, Pending>(),
      discarded: 0
    };
    this.current = instance;
    let chunks: Buffer[] = [],
      size = 0;
    const closed = () => this.stop(instance, "driver_disconnected", true);
    child.once("error", closed);
    child.once("close", closed);
    child.stdin.on("error", closed);
    child.stderr.resume();
    child.stdout.on("data", (bytes: Buffer) => {
      let offset = 0;
      while (offset < bytes.length && this.current === instance) {
        const newline = bytes.indexOf(10, offset);
        const end = newline < 0 ? bytes.length : newline;
        size += end - offset;
        if (size > maximum) {
          this.stop(instance, "invalid_driver_response", true);
          return;
        }
        chunks.push(bytes.subarray(offset, end));
        if (newline < 0) break;
        try {
          const message: unknown = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
          this.receive(instance, message);
        } catch (error) {
          this.stop(
            instance,
            error instanceof SyntaxError ? "invalid_driver_json" : "invalid_driver_response",
            true
          );
          return;
        }
        size = 0;
        chunks = [];
        offset = end + 1;
      }
    });
    return instance;
  }

  private receive(instance: Generation, input: unknown) {
    if (!input || typeof input !== "object") throw new Error("Invalid native message");
    const message = input as Record<string, unknown>;
    if (message.event === "target_closed" || message.event === "user_stop") {
      if (typeof message.sessionId !== "string" || !/^[\w-]{1,80}$/.test(message.sessionId))
        throw new Error("Invalid native session");
      if (message.event === "user_stop") this.onUserStop?.(message.sessionId);
      else this.onTargetClosed?.(message.sessionId);
      return;
    }
    if (message.event === "desktop_interrupted") {
      if (message.reason !== "desktop_unavailable") throw new Error("Invalid native interruption");
      this.stop(instance, "desktop_unavailable", true);
      return;
    }
    const pending = typeof message.id === "number" && instance.pending.get(message.id);
    if (!pending || typeof message.id !== "number") throw new Error("Unmatched native reply");
    if ("errorCode" in message) {
      const code = message.errorCode;
      if (typeof code !== "string" || !/^[a-z_]{1,64}$/.test(code)) throw new Error("Invalid native error");
      const delivery =
        pending.acting && message.dispatchStatus !== "not_sent"
          ? message.dispatchStatus === "sent"
            ? "sent"
            : "unknown"
          : "not_sent";
      instance.pending.delete(message.id);
      pending.cleanup();
      pending.reject(new ComputerUseError(409, code, code, delivery, pending.acting));
      if (code === "desktop_unavailable" || code === "cua_disconnected") this.stop(instance, code, true);
    } else {
      if (!("result" in message)) throw new Error("Missing native result");
      instance.pending.delete(message.id);
      pending.cleanup();
      pending.resolve(message.result);
    }
  }

  async request(body: Record<string, unknown>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const instance = this.start();
    const id = ++this.nextId;
    if (instance.pending.size - instance.discarded >= 8 || instance.pending.size >= nativeQueueCapacity)
      throw new ComputerUseError(409, "Windows 窗口驱动正忙", "driver_busy");
    const line = JSON.stringify({ ...body, id }) + "\n";
    if (Buffer.byteLength(line) > 1024 * 1024)
      throw new ComputerUseError(400, "Windows 驱动请求过大", "invalid_argument");
    return new Promise<unknown>((resolve, reject) => {
      let discarded = false;
      const timedOut = () => this.stop(instance, "driver_timeout", true);
      let timer = setTimeout(timedOut, 15000);
      const abort = () => {
        // A closed target cannot receive new actions. Keep the outstanding native
        // receipt (or its timeout), which alone knows whether this one was sent.
        if (
          body.operation === "act" &&
          signal?.reason instanceof ComputerUseError &&
          signal.reason.errorCode === "target_closed"
        )
          return;
        if (["status", "observe", "bind", "target"].some((operation) => operation === body.operation)) {
          clearTimeout(timer);
          discarded = true;
          instance.discarded++;
          // A late serial reply is harmless. A permanently blocked worker still has a recovery deadline.
          timer = setTimeout(timedOut, 120000);
          reject(signal?.reason);
        } else this.stop(instance, "cancelled", true);
      };
      instance.pending.set(id, {
        acting: body.operation === "act",
        resolve,
        reject,
        cleanup: () => {
          if (discarded) instance.discarded--;
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
        }
      });
      signal?.addEventListener("abort", abort, { once: true });
      instance.child.stdin.write(line);
    });
  }
}
