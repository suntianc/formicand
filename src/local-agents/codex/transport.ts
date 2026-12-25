// Adapted from Paseo 41b6cfdc codex/app-server-transport.ts, jsonl-rpc-process.ts
// and the byte reader used by jsonl-frame-decoder.ts. Copyright (c) 2025-present
// Mohamed Boudra, Apache-2.0. Formicand owns the process group, not the provider.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { isRecord } from "../../kit/is-record.js";
import { localProgramCommand } from "../../platform/local-program-command.js";
import { stopLocalCommands } from "../../platform/local-program-owner.js";
import { LocalFailure } from "../launch.js";
import { untilAborted } from "../probe.js";
import { CodexExit, protocolError, RpcError } from "./errors.js";

type Frame = Record<string, unknown>;
type Pending = { method: string; resolve(value: Frame): void; reject(error: unknown): void };
const lineLimit = 128 * 1024 * 1024;

// Split on LF only. A multibyte code point may span buffers, and U+2028 and
// U+2029 are legal in JSON strings. Bound even an unterminated line before decoding.
class ProviderLineReader {
  private parts: Buffer[] = [];
  private bytes = 0;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  write(buffer: Buffer, receive: (value: unknown) => void) {
    let start = 0;
    while (start < buffer.byteLength) {
      const newline = buffer.indexOf(10, start);
      const end = newline === -1 ? buffer.byteLength : newline;
      this.bytes += end - start;
      if (this.bytes > lineLimit) throw protocolError();
      if (end > start) this.parts.push(buffer.subarray(start, end));
      if (newline === -1) return;
      const line = this.decoder.decode(Buffer.concat(this.parts, this.bytes));
      this.parts = [];
      this.bytes = 0;
      if (line.trim()) receive(JSON.parse(line));
      start = newline + 1;
    }
  }
}

export class CodexClient {
  private readonly pending = new Map<number, Pending>();
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly failed = new AbortController();
  readonly signal: AbortSignal;
  private nextId = 1;
  private closing = false;
  private stderr = "";
  private lastMethod?: string;
  private readonly exited: Promise<void>;

  constructor(
    file: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    signal: AbortSignal,
    private readonly observe: (method: string, params: Frame) => void,
    private readonly answer: (method: string, params: Frame) => Promise<unknown>
  ) {
    signal.throwIfAborted();
    this.signal = AbortSignal.any([signal, this.failed.signal]);
    const command = localProgramCommand(file, args, env);
    const child = (this.child = spawn(command.file, command.args, {
      cwd,
      env,
      windowsHide: true,
      windowsVerbatimArguments: command.batch,
      stdio: ["pipe", "pipe", "pipe"]
    }));
    const reader = new ProviderLineReader();
    child.stdout.on("data", (chunk: Buffer) => {
      if (this.closing || this.failed.signal.aborted) return;
      try {
        reader.write(chunk, (frame) => this.receive(frame));
      } catch (error) {
        this.fail(error instanceof LocalFailure ? error : protocolError());
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-8192);
    });
    // stdout EOF and exit can precede the last stderr bytes. Prefer close,
    // but a descendant holding a pipe must not keep a dead server alive.
    let drain: NodeJS.Timeout | undefined;
    const ended = () => {
      clearTimeout(drain);
      this.fail(new CodexExit(this.stderr, child.exitCode ?? child.signalCode, this.lastMethod));
    };
    const draining = () => {
      drain ??= setTimeout(ended, 100);
    };
    const fail = (error: Error) => this.fail(error);
    child.on("error", fail);
    child.stdin.on("error", (error: NodeJS.ErrnoException) =>
      error.code === "EPIPE" ? draining() : fail(error)
    );
    child.stdout.on("error", fail);
    child.stderr.on("error", fail);
    child.stdout.once("end", draining);
    this.exited = new Promise((resolve) => {
      child.once("exit", () => {
        resolve();
        draining();
      });
      child.once("close", () => {
        resolve();
        ended();
      });
    });
  }

  fail(reason: unknown) {
    if (!this.closing) this.failed.abort(reason);
  }

  private send(frame: Frame) {
    if (!this.closing && this.child.stdin.writable) this.child.stdin.write(JSON.stringify(frame) + "\n");
  }
  private receive(raw: unknown) {
    if (!isRecord(raw)) throw protocolError();
    const { id, method, params } = raw;
    if (typeof method === "string") {
      if (id === undefined) {
        if (isRecord(params)) this.observe(method, params);
        return;
      }
      if (typeof id !== "string" && typeof id !== "number") throw protocolError();
      // A permission check can be paused. Keep reading turn interrupts and RPC
      // responses even when the server uses the same id as an outbound request.
      void this.answer(method, isRecord(params) ? params : {}).then(
        (result) =>
          this.send(
            result === undefined
              ? { id, error: { code: -32601, message: "Unsupported client request" } }
              : { id, result }
          ),
        (error) => {
          this.send({ id, error: { code: -32603, message: "Permission check failed" } });
          this.fail(error);
        }
      );
      return;
    }
    if (typeof id !== "number") throw protocolError();
    const request = this.pending.get(id);
    if (!request) return;
    this.pending.delete(id);
    if (isRecord(raw.error)) request.reject(new RpcError(raw.error, request.method));
    else if (isRecord(raw.result)) request.resolve(raw.result);
    else request.reject(protocolError());
  }

  notify(method: string, params: Frame = {}) {
    this.send({ method, params });
  }

  async request(method: string, params: Frame, timeout = 45_000): Promise<Frame> {
    const timer = AbortSignal.timeout(timeout);
    const signal = AbortSignal.any([this.signal, timer]);
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const id = this.nextId++;
      this.lastMethod = method;
      const response = new Promise<Frame>((resolve, reject) =>
        this.pending.set(id, { method, resolve, reject })
      );
      this.send({ id, method, params });
      try {
        return await untilAborted(response, signal);
      } catch (error) {
        if (timer.aborted)
          throw new LocalFailure("Codex " + method + " 超时，请检查程序和 MCP 配置后重新派活。");
        // -32001 means the app-server rejected the request before dispatch.
        // Never replay an accepted turn, a quota failure, or a lost response.
        if (!(error instanceof RpcError && error.error.code === -32001 && attempt < 3)) throw error;
        await delay(150 * 2 ** attempt + Math.random() * 75, undefined, { signal });
      } finally {
        this.pending.delete(id);
      }
    }
  }

  async close(interrupt?: { threadId: string; turnId: string }) {
    if (interrupt) this.send({ id: this.nextId++, method: "turn/interrupt", params: interrupt });
    this.closing = true;
    this.failed.abort();
    this.pending.clear();
    stopLocalCommands();
    this.child.stdin.end();
    const child = this.child;
    const running = () => child.pid && child.exitCode === null && child.signalCode === null;
    if (running()) await Promise.race([this.exited, delay(500, undefined, { ref: false })]);
    if (running()) {
      child.kill("SIGKILL");
      await this.exited;
    }
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }
}
