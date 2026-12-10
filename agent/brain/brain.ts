import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RequestInputError } from "../../src/kit/request-input-error.js";
import { MODEL_KEY, readAgentModel } from "../model.js";
import type { SecretStore } from "../secrets.js";
import { envelope, type MessageSource } from "./incoming.js";
import { withoutMcpSecrets } from "../../src/kit/mcp/mcp-secrets.js";
import { MCP_SECRETS_KEY, mcpSecretValues, parseMcpSecrets } from "./installed.js";
import { brainLaunch, brainModel } from "./launch.js";
import { PiRpc, type PiRecord } from "./pi-rpc.js";
import { Transcript, type KeptEvent, type TurnEvent } from "./transcript.js";

export type BrainState = "unconfigured" | "starting" | "ready" | "restarting" | "stopped";

export interface BrainStatus {
  state: BrainState;
  /** A turn is running. */
  busy: boolean;
  /** Messages waiting for the running turn to end. */
  queued: number;
  /** Why the last start or run failed, while it is restarting. */
  problem?: string;
  /** The brain process, while one runs. */
  pid?: number;
}

/**
 * What subscribers see: the brain's state, the reply as it is written, and
 * each message's turn by message id, numbered as the transcript keeps it.
 */
export type BrainEvent =
  ({ type: "state" } & BrainStatus) | { type: "text"; id: string; delta: string } | KeptEvent;

interface Waiting {
  id: string;
  text: string;
  source: MessageSource;
  at: Date;
}

/**
 * Pi's own settings for the brain, written at each start: retry a failed
 * model request five times, and prepare the smallest cut when the window
 * fills, so the extension's handoff decides what stays.
 */
const PI_SETTINGS = `${JSON.stringify({ retry: { maxRetries: 5 }, compaction: { keepRecentTokens: 1 } }, null, 2)}\n`;

const FIRST_RETRY_MS = 1_000;
const LAST_RETRY_MS = 5 * 60_000;
/** A process that stayed up this long starts the backoff over when it next fails. */
const STABLE_MS = 60_000;
const STOP_GRACE_MS = 10_000;
const STDERR_TAIL = 4_000;
const TOOL_TARGET_CHARS = 200;

/** What a tool call works on, in one line: its command, path or pattern. */
function toolTarget(args: unknown): string {
  const fields = (args ?? {}) as Record<string, unknown>;
  const value = [fields.command, fields.path, fields.pattern].find((item) => typeof item === "string");
  const line = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return line.length > TOOL_TARGET_CHARS ? `${line.slice(0, TOOL_TARGET_CHARS)}…` : line;
}

function assistantText(message: Record<string, unknown>): string {
  const content = message.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: "text"; text: string } => {
      const value = block as { type?: unknown; text?: unknown };
      return value.type === "text" && typeof value.text === "string";
    })
    .map((block) => block.text)
    .join("");
}

/**
 * The brain: one Pi process with one long session, which every message joins
 * in turn. The service owns it; when the process dies it is started again
 * and continues from its session file.
 */
export class Brain extends EventEmitter<{ event: [BrainEvent] }> {
  private child: ChildProcessWithoutNullStreams | undefined;
  private rpc: PiRpc | undefined;
  private state: BrainState = "stopped";
  private problem: string | undefined;
  private readonly queue: Waiting[] = [];
  private current: Waiting | undefined;
  private retryMs = FIRST_RETRY_MS;
  private retryTimer: NodeJS.Timeout | undefined;
  private reloadAfterTurn = false;
  private closing = false;
  private readonly transcript: Transcript;

  constructor(
    private readonly home: string,
    private readonly store: SecretStore
  ) {
    super();
    // Each open event stream is one listener.
    this.setMaxListeners(0);
    this.transcript = new Transcript(join(home, "brain", "transcript.jsonl"));
  }

  /** Read the transcript an earlier run kept. */
  async open(): Promise<void> {
    await mkdir(join(this.home, "brain"), { recursive: true, mode: 0o700 });
    await this.transcript.open();
  }

  /** The recent turns, oldest first, for a client that has just opened the conversation. */
  history(): KeptEvent[] {
    return this.transcript.list();
  }

  status(): BrainStatus {
    return {
      state: this.state,
      busy: this.current !== undefined,
      queued: this.queue.length,
      ...(this.problem ? { problem: this.problem } : {}),
      ...(this.child?.pid === undefined ? {} : { pid: this.child.pid })
    };
  }

  private publish(event: BrainEvent) {
    this.emit("event", event);
  }

  /** A turn event: kept in the transcript, then published with its number. */
  private keep(event: TurnEvent) {
    this.publish(this.transcript.add(event));
  }

  private setState(state: BrainState, problem?: string) {
    this.state = state;
    this.problem = problem;
    this.publish({ type: "state", ...this.status() });
  }

  /** Start with the saved model, or wait unconfigured until one is saved. */
  private async launch(): Promise<void> {
    if (this.closing || this.child) return;
    clearTimeout(this.retryTimer);
    const [model, key, mcpSecrets] = await Promise.all([
      readAgentModel(this.home),
      this.store.get(MODEL_KEY),
      this.store.get(MCP_SECRETS_KEY)
    ]);
    if (!model || key === undefined) {
      this.setState("unconfigured");
      return;
    }
    const launch = brainLaunch(this.home, brainModel(model), key, mcpSecrets);
    await Promise.all(
      Object.values(launch.paths).map((path) => mkdir(path, { recursive: true, mode: 0o700 }))
    );
    await writeFile(join(launch.paths.piDirectory, "settings.json"), PI_SETTINGS, { mode: 0o600 });
    this.setState("starting");
    const child = spawn(process.execPath, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });
    const rpc = new PiRpc(child);
    this.child = child;
    this.rpc = rpc;
    const startedAt = Date.now();
    let stderr = "";
    // Pi's MCP errors can echo a server's secret; the log and the exit reason never show it.
    const secretValues = mcpSecretValues(parseMcpSecrets(mcpSecrets));
    child.stderr.setEncoding("utf8").on("data", (raw: string) => {
      const chunk = withoutMcpSecrets(raw, secretValues);
      stderr = (stderr + chunk).slice(-STDERR_TAIL);
      for (const line of chunk.split("\n")) if (line.trim()) console.error(`[brain] ${line}`);
    });
    rpc.on("event", (record) => this.event(record));
    // A process that died takes its pipe with it; the close below reports why.
    child.stdin.on("error", () => undefined);
    // Close also follows a process that could not start at all, which has no exit.
    child.once("close", (code, signal) => {
      const reason = `大脑进程退出（${signal ?? `退出码 ${String(code)}`}）${stderr.trim() ? `：${stderr.trim().split("\n").at(-1) ?? ""}` : ""}`;
      rpc.close(new Error(reason));
      this.exited(reason, Date.now() - startedAt);
    });
    child.once("error", (error) => {
      stderr = error.message;
    });
    try {
      // Pi answers only once its session and extension are loaded.
      await rpc.command("get_state");
    } catch (error) {
      // The exit handler has already scheduled the next start.
      if (this.child === child) child.kill("SIGKILL");
      console.error(`[brain] ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (this.child !== child) return;
    this.setState("ready");
    this.pump();
  }

  private exited(reason: string, uptime: number) {
    this.child = undefined;
    this.rpc = undefined;
    const lost = this.current;
    this.current = undefined;
    if (lost) {
      this.keep({ type: "error", id: lost.id, message: reason });
      this.keep({ type: "settled", id: lost.id });
    }
    if (this.closing) {
      this.setState("stopped");
      return;
    }
    if (this.reloadAfterTurn) {
      this.reloadAfterTurn = false;
      this.retryMs = FIRST_RETRY_MS;
      void this.start();
      return;
    }
    if (uptime >= STABLE_MS) this.retryMs = FIRST_RETRY_MS;
    console.error(`[brain] ${reason}；${String(this.retryMs / 1000)} 秒后重启`);
    this.setState("restarting", reason);
    this.retryTimer = setTimeout(() => void this.start(), this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, LAST_RETRY_MS);
  }

  /** Start now; a failure is logged and the next attempt scheduled. */
  start(): Promise<void> {
    return this.launch().catch((error: unknown) => {
      console.error("[brain] 启动失败", error);
      this.setState("restarting", error instanceof Error ? error.message : String(error));
      this.retryTimer = setTimeout(() => void this.start(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, LAST_RETRY_MS);
    });
  }

  /** Take a message into the session's queue; it runs when the turns before it end. */
  send(text: string, source: MessageSource): { id: string } {
    if (this.closing) throw new Error("personal Agent 正在退出");
    if (this.state === "unconfigured") throw new RequestInputError("还没有设置模型连接");
    const waiting: Waiting = { id: randomUUID(), text, source, at: new Date() };
    this.queue.push(waiting);
    this.publish({ type: "state", ...this.status() });
    this.pump();
    return { id: waiting.id };
  }

  private pump() {
    const rpc = this.rpc;
    if (this.state !== "ready" || this.current || this.reloadAfterTurn || !rpc) return;
    const next = this.queue.shift();
    if (!next) return;
    this.current = next;
    this.keep({
      type: "message",
      id: next.id,
      source: next.source,
      text: next.text,
      at: next.at.toISOString()
    });
    rpc.command("prompt", { message: envelope(next.text, next.source, next.at) }).then(
      (data) => {
        // A prompt Pi handled itself starts no run and never settles.
        if ((data as { disposition?: unknown } | undefined)?.disposition === "handled") this.settled(next.id);
      },
      (error: unknown) => {
        if (this.current !== next) return;
        this.keep({
          type: "error",
          id: next.id,
          message: error instanceof Error ? error.message : String(error)
        });
        this.settled(next.id);
      }
    );
  }

  private settled(id: string) {
    if (this.current?.id !== id) return;
    this.current = undefined;
    this.keep({ type: "settled", id });
    if (this.reloadAfterTurn) {
      this.stopChild();
      return;
    }
    this.publish({ type: "state", ...this.status() });
    this.pump();
  }

  private event(record: PiRecord) {
    const current = this.current;
    if (record.type === "extension_error") {
      console.error(`[brain] 扩展出错：${String(record.error)}`);
      return;
    }
    if (!current) return;
    if (record.type === "message_update") {
      const update = record.assistantMessageEvent as { type?: unknown; delta?: unknown } | undefined;
      if (update?.type === "text_delta" && typeof update.delta === "string")
        this.publish({ type: "text", id: current.id, delta: update.delta });
    } else if (record.type === "tool_execution_start") {
      this.keep({
        type: "tool",
        id: current.id,
        name: String(record.toolName),
        target: toolTarget(record.args)
      });
    } else if (record.type === "message_end") {
      const message = record.message as Record<string, unknown>;
      if (message.role !== "assistant") return;
      if (message.stopReason === "error") {
        const reason = typeof message.errorMessage === "string" ? message.errorMessage : "模型请求失败";
        this.keep({ type: "error", id: current.id, message: reason });
        return;
      }
      const text = assistantText(message);
      if (text) this.keep({ type: "reply", id: current.id, text });
    } else if (record.type === "auto_retry_start") {
      this.keep({
        type: "notice",
        id: current.id,
        text: `模型请求失败，第 ${String(record.attempt)} 次重试：${String(record.errorMessage)}`
      });
    } else if (record.type === "agent_settled") this.settled(current.id);
  }

  /**
   * Stop the running turn: the model request or command in progress ends and
   * the turn settles; messages queued behind it still run.
   */
  async stop(): Promise<{ stopped: boolean }> {
    const rpc = this.rpc;
    if (!this.current || !rpc) return { stopped: false };
    await rpc.command("abort");
    return { stopped: true };
  }

  /** The saved model, skills or MCP servers changed: start again with them once the running turn ends. */
  reload() {
    if (this.closing) return;
    if (!this.child) {
      this.retryMs = FIRST_RETRY_MS;
      void this.start();
      return;
    }
    this.reloadAfterTurn = true;
    if (!this.current) this.stopChild();
  }

  /** Ask Pi to finish and exit; kill it if it does not. */
  private stopChild() {
    const child = this.child;
    if (!child) return;
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS);
    child.once("exit", () => clearTimeout(timer));
  }

  async close(): Promise<void> {
    this.closing = true;
    clearTimeout(this.retryTimer);
    const child = this.child;
    if (child) {
      const exited = once(child, "close");
      this.stopChild();
      await exited;
    } else this.setState("stopped");
    await this.transcript.flush();
  }
}
