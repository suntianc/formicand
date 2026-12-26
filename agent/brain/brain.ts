import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { RequestInputError } from "../../src/kit/request-input-error.js";
import { readAgentModel, readModelConnection } from "../model.js";
import { brainSearch } from "../search.js";
import type { SecretStore } from "../secrets.js";
import { envelope, type MessageChoice, type MessageSource } from "./incoming.js";
import { withoutMcpSecrets } from "../../src/kit/mcp/mcp-secrets.js";
import { MCP_SECRETS_KEY, mcpSecretValues, parseMcpSecrets } from "./installed.js";
import { brainLaunch, brainModel, credentialsLine, type BrainModel } from "./launch.js";
import { TurnImages } from "./tool-images.js";
import type { ToolImageQuery } from "../../src/kit/tool-image.js";
import { activityRecord, type ActivityRecord } from "./activity.js";
import { PiRpc, type PiRecord } from "./pi-rpc.js";
import { Transcript, type KeptEvent, type TurnEvent } from "./transcript.js";
import type { MessageFile } from "./uploads.js";

export type BrainState = "unconfigured" | "starting" | "ready" | "restarting" | "stopped";

export interface BrainStatus {
  state: BrainState;
  /** A turn is running. */
  busy: boolean;
  /** Messages waiting for the running turn to end. */
  queued: number;
  /** Choices accepted while a previous turn is still running, before the transcript takes over. */
  pendingChoices?: MessageChoice[];
  /** Why the last start or run failed, while it is restarting. */
  problem?: string;
  /** The brain process, while one runs. */
  pid?: number;
}

/**
 * What subscribers see: the brain's state, the pieces of a message as it is
 * written (unnumbered: the message's kept ending replaces them), and each
 * message's turn by message id, numbered as the transcript keeps it.
 */
export type BrainEvent =
  ({ type: "state" } & BrainStatus) | { type: "activity"; id: string; record: ActivityRecord } | KeptEvent;

interface Waiting {
  id: string;
  text: string;
  files: MessageFile[];
  source: MessageSource;
  at: Date;
  /** The failed turn taken up again, under its own id. */
  retry?: true;
  /** Told once whether the message got into Pi's session: false when its turn ended before it did. */
  taken?: (taken: boolean) => void;
}

/** What the brain is told when the owner retries a turn that broke off. */
const RETRY_TEXT = "上一轮没有完成就中断了（见上面的错误）。请从中断的地方接着完成上一条消息。";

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
  /** The turn the owner asked to stop, until it settles. */
  private stopping: string | undefined;
  private retryMs = FIRST_RETRY_MS;
  private retryTimer: NodeJS.Timeout | undefined;
  private reloadAfterTurn = false;
  /** The model the running process was started with. */
  private launched: BrainModel | undefined;
  private closing = false;
  private readonly transcript: Transcript;
  private readonly images = new TurnImages();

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

  toolImage(query: ToolImageQuery) {
    return this.images.get(this.history(), query);
  }

  status(): BrainStatus {
    const pendingChoices = this.queue.flatMap(({ source }) =>
      source.from === "owner" && source.choice ? [source.choice] : []
    );
    return {
      state: this.state,
      busy: this.current !== undefined,
      queued: this.queue.length,
      ...(pendingChoices.length ? { pendingChoices } : {}),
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
    const [{ model, key }, mcpSecrets = ""] = await Promise.all([
      readModelConnection(this.home, this.store),
      this.store.get(MCP_SECRETS_KEY)
    ]);
    if (!model || key === undefined) {
      this.setState("unconfigured");
      return;
    }
    const declared = brainModel(model);
    const search = await brainSearch(this.home, this.store, model, key);
    const launch = brainLaunch(this.home, declared);
    await Promise.all(
      Object.values(launch.paths).map((path) => mkdir(path, { recursive: true, mode: 0o700 }))
    );
    await writeFile(join(launch.paths.piDirectory, "settings.json"), PI_SETTINGS, { mode: 0o600 });
    if (this.state !== "starting") this.setState("starting");
    const child = spawn(process.execPath, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      windowsHide: true
    });
    const credentials = child.stdio[3] as Writable;
    // A process that died takes its pipes with it; the close below reports why.
    credentials.on("error", () => undefined);
    credentials.end(credentialsLine({ key, mcpSecrets, search }));
    const rpc = new PiRpc(child);
    this.child = child;
    this.rpc = rpc;
    this.launched = declared;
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
    this.launched = undefined;
    const lost = this.current;
    this.current = undefined;
    this.stopping = undefined;
    if (lost) {
      this.tell(lost, false);
      this.keep({ type: "error", id: lost.id, message: reason });
      this.keep({ type: "settled", id: lost.id, at: new Date().toISOString() });
    }
    if (this.closing) {
      this.setState("stopped");
      return;
    }
    if (this.reloadAfterTurn) {
      this.reloadAfterTurn = false;
      this.retryMs = FIRST_RETRY_MS;
      // The previous process is gone while launch reads the new settings.
      this.setState("starting");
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

  /** A retry of an accepted click gets the same id. A competing choice must not run. */
  private previousChoice(choice: MessageChoice, text: string): string | undefined {
    const matches = (source: MessageSource) => {
      const prior = source.from === "owner" ? source.choice : undefined;
      return prior?.turnId === choice.turnId && prior.block === choice.block && prior.group === choice.group;
    };
    const entries = this.history();
    const previous =
      this.queue.find((item) => matches(item.source)) ??
      entries.find((item) => item.type === "message" && matches(item.source));
    if (previous && "source" in previous && previous.source.from === "owner") {
      if (previous.source.choice?.path === choice.path && previous.text === text) return previous.id;
      throw new RequestInputError("该选择已提交");
    }
    if (!entries.some((entry) => entry.id === choice.turnId))
      throw new RequestInputError("找不到这次选择对应的回复");
    return undefined;
  }

  /** Take a message into the session's queue; it runs when the turns before it end. */
  send(
    text: string,
    source: MessageSource,
    files: MessageFile[] = [],
    taken?: (taken: boolean) => void
  ): { id: string } {
    if (this.closing) throw new Error("personal Agent 正在退出");
    if (this.state === "unconfigured") throw new RequestInputError("还没有设置模型连接");
    if (source.from === "owner" && source.choice) {
      const id = this.previousChoice(source.choice, text);
      if (id) return { id };
    }
    const waiting: Waiting = { id: randomUUID(), text, files, source, at: new Date(), taken };
    this.queue.push(waiting);
    this.publish({ type: "state", ...this.status() });
    this.pump();
    return { id: waiting.id };
  }

  /**
   * Take up the latest turn again after it failed. The session keeps what the
   * turn did before it broke off, so the brain is asked to go on from there
   * rather than given the message twice.
   */
  retry(id: string, source: MessageSource): { id: string } {
    if (this.closing) throw new Error("personal Agent 正在退出");
    if (this.state === "unconfigured") throw new RequestInputError("还没有设置模型连接");
    const entries = this.transcript.list();
    let start = entries.length - 1;
    while (start >= 0 && entries[start]?.type !== "message" && entries[start]?.type !== "retry") start--;
    const failed =
      start >= 0 &&
      entries[start]?.id === id &&
      !this.current &&
      this.queue.length === 0 &&
      entries.at(-1)?.type === "settled" &&
      entries.slice(start).some((entry) => entry.type === "error");
    if (!failed) throw new RequestInputError("只能重试最近一轮没有完成的对话");
    this.queue.push({ id, text: RETRY_TEXT, files: [], source, at: new Date(), retry: true });
    this.publish({ type: "state", ...this.status() });
    this.pump();
    return { id };
  }

  private pump() {
    const rpc = this.rpc;
    if (this.state !== "ready" || this.current || this.reloadAfterTurn || !rpc) return;
    const next = this.queue.shift();
    if (!next) return;
    this.current = next;
    if (next.retry) this.keep({ type: "retry", id: next.id, at: next.at.toISOString() });
    else
      this.keep({
        type: "message",
        id: next.id,
        source: next.source,
        text: next.text,
        ...(next.files.length ? { files: next.files } : {}),
        at: next.at.toISOString()
      });
    // Clients show the turn running (the sidebar's spinner, the stop key) from this state.
    this.publish({ type: "state", ...this.status() });
    rpc.command("prompt", { message: envelope(next.text, next.source, next.at, next.files) }).then(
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

  /** Say once whether the message got into the session; its turn may end before it does. */
  private tell(message: Waiting, taken: boolean) {
    const { taken: tell } = message;
    message.taken = undefined;
    tell?.(taken);
  }

  private settled(id: string) {
    if (this.current?.id !== id) return;
    this.tell(this.current, false);
    this.current = undefined;
    const stopped = this.stopping === id;
    this.stopping = undefined;
    this.keep({ type: "settled", id, at: new Date().toISOString(), ...(stopped ? { stopped: true } : {}) });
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
    if (record.type === "agent_settled") {
      this.settled(current.id);
      return;
    }
    const message = record.message as Record<string, unknown> | undefined;
    if (record.type === "message_end" && message?.role === "user") this.tell(current, true);
    const activity = activityRecord(record);
    if (!activity) return;
    if (record.type === "tool_execution_end") this.images.remember(activity.record, record.result);
    if (activity.keep) this.keep({ type: "activity", id: current.id, record: activity.record });
    else this.publish({ type: "activity", id: current.id, record: activity.record });
    if (record.type === "message_end" && message?.role === "assistant" && message.stopReason === "error")
      this.keep({
        type: "error",
        id: current.id,
        message: typeof message.errorMessage === "string" ? message.errorMessage : "模型请求失败"
      });
  }

  /**
   * Stop the running turn: the model request or command in progress ends and
   * the turn settles; messages queued behind it still run.
   */
  async stop(): Promise<{ stopped: boolean }> {
    const rpc = this.rpc;
    if (!this.current || !rpc) return { stopped: false };
    this.stopping = this.current.id;
    await rpc.command("abort");
    return { stopped: true };
  }

  /**
   * The owner chose another thinking level. A running brain takes it from its
   * next request; one whose model was declared without reasoning, or with it
   * where the new level is off, starts again with the new declaration.
   */
  async rethink(): Promise<void> {
    const model = await readAgentModel(this.home);
    const rpc = this.rpc;
    const launched = this.launched;
    const next = model && brainModel(model);
    if (!next || !rpc || !launched || next.supportsReasoningEffort !== launched.supportsReasoningEffort) {
      this.reload();
      return;
    }
    await rpc.command("set_thinking_level", { level: next.thinking });
    this.launched = next;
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
