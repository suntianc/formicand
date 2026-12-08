import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";

/** One record Pi writes on stdout in RPC mode: a command's response or a session event. */
export type PiRecord = { type: string } & Record<string, unknown>;

interface PendingCommand {
  resolve(data: unknown): void;
  reject(error: Error): void;
}

/**
 * Commands and events over a Pi child's stdin and stdout, one JSON object per
 * line. Records split on LF only: JSON strings may carry U+2028 and U+2029,
 * which Node's readline would take for line ends.
 */
export class PiRpc extends EventEmitter<{ event: [PiRecord] }> {
  private buffer = "";
  private next = 0;
  private readonly pending = new Map<string, PendingCommand>();
  private closed: Error | undefined;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    super();
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => this.read(chunk));
  }

  private read(chunk: string) {
    this.buffer += chunk;
    let end: number;
    while ((end = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, end).replace(/\r$/, "");
      this.buffer = this.buffer.slice(end + 1);
      if (line) this.record(line);
    }
  }

  private record(line: string) {
    let record: PiRecord;
    try {
      record = JSON.parse(line) as PiRecord;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      console.error(`[brain] Pi 输出了无法解析的一行：${line.slice(0, 200)}`);
      return;
    }
    if (record.type !== "response") {
      this.emit("event", record);
      return;
    }
    const id = typeof record.id === "string" ? record.id : undefined;
    const waiting = id === undefined ? undefined : this.pending.get(id);
    if (!waiting || id === undefined) {
      console.error(`[brain] Pi 的回应对不上命令：${line.slice(0, 200)}`);
      return;
    }
    this.pending.delete(id);
    if (record.success === true) waiting.resolve(record.data);
    else waiting.reject(new Error(typeof record.error === "string" ? record.error : "Pi 拒绝了命令"));
  }

  /** Send one command and wait for its response. */
  command(type: string, fields: Record<string, unknown> = {}): Promise<unknown> {
    if (this.closed) return Promise.reject(this.closed);
    const id = `c${String(++this.next)}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify({ ...fields, id, type })}\n`);
    });
  }

  /** The child is gone: every command still waiting fails with this reason. */
  close(reason: Error) {
    this.closed = reason;
    for (const waiting of this.pending.values()) waiting.reject(reason);
    this.pending.clear();
  }
}
