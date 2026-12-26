// Adapted from Paseo 41b6cfdc providers/acp-agent.ts (Apache-2.0,
// Copyright (c) 2025-present Mohamed Boudra). The Formicand process owns
// a single agy session. Only permission calls can overlap a prompt.
import type { AgentRequestParamsByMethod, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { isRecord } from "../../kit/is-record.js";
import { untilAborted } from "../probe.js";
import { ProviderLineReader } from "../provider-line-reader.js";
import { AgyFailure, agyError } from "./errors.js";

export type Frame = Record<string, unknown>;
type Method =
  | "initialize"
  | "session/new"
  | "session/resume"
  | "session/load"
  | "session/set_config_option"
  | "session/set_mode"
  | "session/prompt";
export const cancelled = { outcome: { outcome: "cancelled" } } satisfies RequestPermissionResponse;
type Pending = { id: number; resolve(value: Frame): void; reject(error: unknown): void };

export class AgyClient {
  private readonly failure = new AbortController();
  readonly signal: AbortSignal;
  private pending?: Pending;
  private serial = 0;
  private readonly commands = new Set<string>();
  private ready?: { sessionId: string; resolve(): void };
  private closing = false;
  operation: Method | "available_commands_update" | "tools/list" | "background" = "initialize";
  status?: number | null;
  update?: (id: string, value: Frame) => void;
  promptReturned?: (result: Frame) => void;
  permission?: (params: Frame) => Promise<RequestPermissionResponse>;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    signal: AbortSignal,
    private readonly model: string,
    stderr?: (text: string) => void
  ) {
    this.signal = AbortSignal.any([signal, this.failure.signal]);
    const reader = new ProviderLineReader(() => new AgyFailure("protocol"));
    child.stdout.on("data", (chunk: Buffer) => {
      if (this.closing || this.signal.aborted) return;
      try {
        reader.write(chunk, (data) => this.receive(data));
      } catch (error) {
        this.fail(error instanceof AgyFailure ? error : new AgyFailure("protocol"));
      }
    });
    let tail = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      tail = (tail + chunk).slice(-8192);
      stderr?.(chunk);
    });
    // Allow the final stderr bytes through, even when stdout closes first.
    // A descendant retaining a pipe must not keep the session alive.
    let timer: NodeJS.Timeout | undefined;
    const ended = () => {
      clearTimeout(timer);
      if (this.closing || this.signal.aborted) return;
      this.status = child.exitCode;
      this.fail(agyError(tail, this.model, "exit"));
    };
    const drain = () => {
      timer ??= setTimeout(ended, 100);
    };
    child.once("close", ended);
    child.once("exit", drain);
    child.stdout.once("end", drain);
    for (const source of [child, child.stdin, child.stdout, child.stderr]) source.on("error", drain);
  }

  fail(reason: unknown) {
    if (!this.closing) this.failure.abort(reason);
  }
  private send(value: Frame) {
    if (!this.closing && this.child.stdin.writable)
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
  }
  private receive(raw: unknown) {
    if (!isRecord(raw) || raw.jsonrpc !== "2.0") throw new AgyFailure("protocol");
    const { method, params, id } = raw;
    if (typeof method === "string") {
      if (id !== undefined) {
        if (typeof id !== "number" && typeof id !== "string") throw new AgyFailure("protocol");
        if (method !== "session/request_permission" || !isRecord(params)) {
          this.send({ id, error: { code: -32601, message: "Unsupported client request" } });
          return;
        }
        const answer = this.permission?.(params) ?? Promise.resolve(cancelled);
        void answer.then(
          (result) => this.send({ id, result }),
          (error: unknown) => {
            this.send({ id, result: cancelled });
            this.fail(error);
          }
        );
        return;
      }
      if (method !== "session/update") return;
      if (!isRecord(params) || typeof params.sessionId !== "string" || !isRecord(params.update))
        throw new AgyFailure("protocol");
      const { sessionId, update } = params;
      if (update.sessionUpdate === "available_commands_update" && Array.isArray(update.availableCommands)) {
        this.commands.add(sessionId);
        if (this.ready?.sessionId === sessionId) this.ready.resolve();
      }
      this.update?.(sessionId, update);
      return;
    }
    if (typeof id !== "number") throw new AgyFailure("protocol");
    const request = this.pending;
    if (request?.id !== id) return;
    this.pending = undefined;
    if (isRecord(raw.error)) {
      if (typeof raw.error.code === "number") this.status = raw.error.code;
      request.reject(
        agyError(
          raw.error,
          this.model,
          this.operation === "session/load" || this.operation === "session/resume" ? "session" : "unknown"
        )
      );
    } else if (isRecord(raw.result)) {
      // An end_turn reply and the last tool update can share one stdout
      // buffer. Observe their order before resolving the request promise.
      if (this.operation === "session/prompt") this.promptReturned?.(raw.result);
      request.resolve(raw.result);
    } else throw new AgyFailure("protocol");
  }
  async request<M extends Method>(method: M, params: AgentRequestParamsByMethod[M]) {
    this.signal.throwIfAborted();
    if (this.pending) throw new AgyFailure("protocol");
    const id = ++this.serial;
    this.operation = method;
    this.status = undefined;
    const result = new Promise<Frame>((resolve, reject) => {
      this.pending = { id, resolve, reject };
    });
    this.send({ id, method, params });
    try {
      return await this.wait(result, method === "session/prompt" ? undefined : "timeout");
    } finally {
      this.pending = undefined;
    }
  }
  private async wait<T>(work: Promise<T>, failure?: "timeout" | "commands" | "mcp" | "mode") {
    if (!failure) return untilAborted(work, this.signal);
    const deadline = AbortSignal.timeout(45_000);
    try {
      return await untilAborted(work, AbortSignal.any([this.signal, deadline]));
    } catch (error) {
      if (deadline.aborted) throw new AgyFailure(failure);
      throw error;
    }
  }
  async initialized(sessionId: string, listed?: Promise<void>) {
    this.operation = "available_commands_update";
    if (!this.commands.has(sessionId))
      await this.wait(
        new Promise<void>((resolve) => {
          this.ready = { sessionId, resolve };
        }),
        "commands"
      );
    if (listed) {
      this.operation = "tools/list";
      await this.wait(listed, "mcp");
    }
  }
  // A legacy set_mode response can be empty. In that case the matching
  // current_mode_update must confirm the change, before or after the reply.
  async setDefaultMode(sessionId: string) {
    let confirm!: (mode: unknown) => void;
    const change = new Promise<unknown>((resolve) => {
      confirm = resolve;
    });
    this.update = (id, update) => {
      if (id === sessionId && update.sessionUpdate === "current_mode_update") confirm(update.currentModeId);
    };
    try {
      const reply = await this.request("session/set_mode", { sessionId, modeId: "default" });
      if ((reply.currentModeId ?? (await this.wait(change, "mode"))) !== "default")
        throw new AgyFailure("mode");
    } finally {
      this.update = undefined;
    }
  }
  cancel(sessionId: string) {
    this.send({ method: "session/cancel", params: { sessionId } });
  }
  close() {
    this.closing = true;
    this.failure.abort();
    this.child.stdin.end();
  }
}
