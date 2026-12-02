import type { AXPageAnchor } from "./accessibility.js";
import { spawn } from "node:child_process";
import { ComputerUseError } from "./computer-action.js";
import type { ComputerFrame, ComputerWindow, RenderSampling } from "./computer-use.js";
import type { SharedTarget } from "./computer-sharing.js";

interface Reply {
  id?: number;
  result?: unknown;
  error?: string;
  errorCode?: string;
  closed?: number;
  userStopped?: boolean;
}

// macOS can hold a capture until the user answers a system permission notification, without showing it in front.
const captureStalled =
  "macOS 在限定时间内没有交出窗口画面，通常是系统在等用户处理一条权限通知。请告诉用户打开屏幕右上角的通知中心，处理其中的系统权限通知后告诉你；在用户处理前不要重复选择或观察窗口。";

/** ReplayKit associates captures with the client app. Keep observations and projections on one connection. */
class CaptureConnection {
  private readonly child;
  private readonly pending = new Map<number, (reply: Reply) => void>();
  private readonly projections = new Map<number, (userStopped: boolean) => void>();
  private failure = "窗口捕获进程已退出，请重新观察";
  private sequence = 0;
  private idle?: ReturnType<typeof setTimeout>;
  private buffer = "";
  readonly closed: Promise<void>;
  constructor(
    executable: string,
    private readonly disconnected: () => void,
    private readonly retire: () => void,
    private readonly timeoutMs: number
  ) {
    this.child = spawn(executable, ["--capture-host"], { stdio: ["pipe", "pipe", "ignore"] });
    this.closed = new Promise<void>((resolve) => {
      this.child.once("close", () => {
        clearTimeout(this.idle);
        this.disconnected();
        for (const reply of this.pending.values()) reply({ error: this.failure });
        for (const ended of this.projections.values()) ended(false);
        this.projections.clear();
        resolve();
      });
    });
    this.child.once("error", () => this.stop());
    this.child.stdin.on("error", () => this.stop());
    this.child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      this.buffer += chunk;
      let end: number;
      while ((end = this.buffer.indexOf("\n")) >= 0) {
        if (end > 13 * 1024 * 1024) return this.stop("窗口捕获响应超限");
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        let reply: Reply;
        try {
          const value: unknown = JSON.parse(line);
          if (!value || typeof value !== "object" || Array.isArray(value))
            return this.stop("窗口捕获响应格式无效");
          reply = value;
          if (
            reply.closed === undefined
              ? !Number.isSafeInteger(reply.id) || (!("result" in value) && typeof reply.error !== "string")
              : !Number.isSafeInteger(reply.closed) || typeof reply.userStopped !== "boolean"
          )
            return this.stop("窗口捕获响应字段无效");
        } catch (error) {
          return this.stop(
            error instanceof SyntaxError ? "窗口捕获响应不是有效 JSON" : "读取窗口捕获响应失败"
          );
        }
        if (reply.closed !== undefined) {
          this.projections.get(reply.closed)?.(reply.userStopped === true);
          this.projections.delete(reply.closed);
          this.checkIdle();
        } else if (reply.id !== undefined) this.pending.get(reply.id)?.(reply);
      }
      if (this.buffer.length > 13 * 1024 * 1024) this.stop();
    });
  }
  private checkIdle() {
    clearTimeout(this.idle);
    if (!this.pending.size && !this.projections.size && !this.child.killed)
      this.idle = setTimeout(this.retire, 1000).unref();
  }
  stop(reason?: string) {
    if (reason) this.failure = reason;
    clearTimeout(this.idle);
    this.child.kill("SIGKILL");
  }
  async request(
    message: Record<string, unknown>,
    signal: AbortSignal,
    ended?: (userStopped: boolean) => void
  ) {
    signal.throwIfAborted();
    clearTimeout(this.idle);
    const id = ++this.sequence;
    const close = () => {
      if (this.child.stdin.writable && !this.child.killed)
        this.child.stdin.write(JSON.stringify({ id, operation: "close" }) + "\n");
    };
    const finishProjection = (userStopped: boolean) => {
      signal.removeEventListener("abort", close);
      ended?.(userStopped);
    };
    if (ended) {
      this.projections.set(id, finishProjection);
      signal.addEventListener("abort", close, { once: true });
    }
    const deadline = AbortSignal.timeout(message.operation === "pick" ? 120_000 : this.timeoutMs);
    const bounded = AbortSignal.any([signal, deadline]);
    try {
      const result = await new Promise<unknown>((resolve, reject) => {
        const abort = () => {
          close();
          reject(
            message.operation !== "pick" && deadline.aborted && !signal.aborted
              ? new ComputerUseError(408, captureStalled, "driver_timeout")
              : bounded.reason
          );
        };
        this.pending.set(id, (reply) => {
          bounded.removeEventListener("abort", abort);
          if (reply.error) {
            const code =
              typeof reply.errorCode === "string" && /^[a-z_]{1,64}$/.test(reply.errorCode)
                ? reply.errorCode
                : "capture_failed";
            reject(new ComputerUseError(409, reply.error, code, "not_sent", code === "stale_cursor"));
          } else resolve(reply.result);
        });
        bounded.addEventListener("abort", abort, { once: true });
        this.child.stdin.write(JSON.stringify({ id, ...message }) + "\n");
      });
      if (!result && ended) {
        this.projections.delete(id);
        signal.removeEventListener("abort", close);
      }
      return result;
    } catch (error) {
      this.projections.delete(id);
      signal.removeEventListener("abort", close);
      throw error;
    } finally {
      this.pending.delete(id);
      this.checkIdle();
    }
  }
}

export class MacCaptureHost {
  private connection?: CaptureConnection;
  private retiring: Promise<void> = Promise.resolve();
  constructor(
    private readonly executable: string,
    private readonly timeoutMs = 15_000
  ) {}
  private async connect(signal: AbortSignal) {
    await this.retiring;
    signal.throwIfAborted();
    if (!this.connection) {
      const connection = new CaptureConnection(
        this.executable,
        () => {
          if (this.connection === connection) this.connection = undefined;
        },
        () => {
          if (this.connection === connection) this.stop();
        },
        this.timeoutMs
      );
      this.connection = connection;
    }
    return this.connection;
  }
  async observe(
    target: ComputerWindow,
    signal: AbortSignal,
    maxElements?: number,
    start?: AXPageAnchor,
    sampling?: RenderSampling
  ) {
    const host = await this.connect(signal);
    return (await host.request(
      { operation: "observe", target, maxElements, start, sampling },
      signal
    )) as ComputerFrame;
  }
  async project(
    signal: AbortSignal,
    slot: number,
    ended: (userStopped: boolean) => void,
    window?: ComputerWindow
  ) {
    const host = await this.connect(signal);
    const result = await host.request(
      window ? { operation: "open", slot, target: window } : { operation: "pick", slot },
      signal,
      ended
    );
    if (result === null) return null;
    const target = result as SharedTarget | undefined;
    if (
      !target ||
      !Number.isSafeInteger(target.pid) ||
      target.pid <= 0 ||
      typeof target.bundleId !== "string" ||
      !target.bundleId ||
      (target.windowId !== undefined && (!Number.isSafeInteger(target.windowId) || target.windowId <= 0)) ||
      (window &&
        (target.pid !== window.pid ||
          target.bundleId !== window.bundleId ||
          target.windowId !== window.windowId))
    ) {
      throw new ComputerUseError(502, "原生投影返回了无效窗口身份");
    }
    return target;
  }
  stop() {
    if (!this.connection) return;
    this.retiring = this.connection.closed;
    this.connection.stop();
    this.connection = undefined;
  }
}
