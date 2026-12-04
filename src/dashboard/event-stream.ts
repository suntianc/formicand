import { createHash, type Hash } from "node:crypto";
import { open, readFile, stat, type FileHandle } from "node:fs/promises";
import { type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { runtimeEventRecord, viewRuntimeEvent } from "../runtime/conversation-history.js";
import { readHeartbeat } from "../runtime/main-heartbeat.js";
import { liveRuntimeOutput, RuntimeLogPositions, type PositionedEvent } from "../runtime/runtime-output.js";

export async function readJsonFile<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    // Not created yet, or caught mid-rewrite: the caller's fallback is the value when absent.
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
}

/** Include one extra complete line so a range beginning inside a record can
 * discard that prefix without losing a requested record or splitting UTF-8. */
async function readTailBytes(
  handle: FileHandle,
  size: number,
  limit: number,
  isClosed = () => false
): Promise<Buffer> {
  let position = size;
  const chunks: Buffer[] = [];
  let complete = 0;
  let terminated = false;
  let hasText = false;
  while (position > 0) {
    const length = Math.min(position, 65_536);
    position -= length;
    const chunk = Buffer.allocUnsafe(length);
    let filled = 0;
    while (filled < length) {
      if (isClosed()) return Buffer.alloc(0);
      const { bytesRead } = await handle.read(chunk, filled, length - filled, position + filled);
      if (isClosed()) return Buffer.alloc(0);
      if (!bytesRead) break;
      filled += bytesRead;
    }
    chunks.push(chunk.subarray(0, filled));
    for (let index = filled - 1; index >= 0; index--) {
      const byte = chunk[index];
      if (byte === 10) {
        if (terminated && hasText) complete++;
        terminated = true;
        hasText = false;
      } else if (byte !== 13) hasText = true;
    }
    if (complete >= limit && position > 0) break;
  }
  const tail = Buffer.concat(chunks.reverse());
  return position > 0 ? tail.subarray(tail.indexOf(10) + 1) : tail;
}

export async function readJsonLines(path: string, limit: number): Promise<Array<Record<string, unknown>>> {
  if (limit <= 0) return [];
  try {
    const handle = await open(path, "r");
    try {
      const tail = await readTailBytes(handle, (await handle.stat()).size, limit);
      return tail
        .toString("utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-limit)
        .flatMap((line) => {
          try {
            return [JSON.parse(line) as Record<string, unknown>];
            // eslint-disable-next-line no-restricted-syntax -- JSONL 末行可能只写了一半，跳过该行并保留它前面的完整记录
          } catch {
            return [];
          }
        });
    } finally {
      await handle.close();
    }
  } catch (error) {
    // The file does not exist yet, or its Task folder was removed: no history, and the caller keeps polling.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

interface JsonlReadCursor {
  offset: number;
  pending: string;
  decoder: StringDecoder;
  identity?: string;
  prefixHash?: Hash;
  /** Set for a runtime log, whose lines are read with their positions. */
  positions?: RuntimeLogPositions;
}

async function matchesReadPrefix(handle: FileHandle, cursor: JsonlReadCursor, isClosed: () => boolean) {
  if (!cursor.offset) return true;
  const hash = createHash("sha256");
  let bytes = 0;
  const stream = handle.createReadStream({ start: 0, end: cursor.offset - 1, autoClose: false });
  for await (const chunk of stream) {
    if (isClosed()) return false;
    hash.update(chunk);
    bytes += (chunk as Buffer).length;
  }
  return bytes === cursor.offset && hash.digest("hex") === cursor.prefixHash?.copy().digest("hex");
}

/** Read only bytes appended since the previous poll, preserving an incomplete
 * final JSON line until the next chunk arrives. This keeps a long streaming
 * run from reparsing its entire runtime-output.log on each streaming tick. */
async function readRuntimeEventsSince(
  path: string,
  cursor: JsonlReadCursor,
  { initialLimit, isClosed = () => false }: { initialLimit?: number; isClosed?: () => boolean } = {}
): Promise<Array<Record<string, unknown>>> {
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  if (isClosed()) return [];
  if (info.size === cursor.offset && (!cursor.identity || cursor.identity === `${info.dev}:${info.ino}`))
    return [];
  const handle = await open(path, "r");
  const parsed: Array<Record<string, unknown>> = [];
  try {
    if (isClosed()) return [];
    // The path can be atomically replaced between stat and open. Bind the
    // identity, range and cursor to the same handle that supplies the bytes.
    info = await handle.stat();
    if (isClosed()) return [];
    const identity = `${info.dev}:${info.ino}`;
    const firstRead = cursor.identity === undefined;
    const replaced = cursor.identity !== undefined && cursor.identity !== identity;
    // Atomic replacement can retain the complete prefix plus an append. Check
    // that prefix only on replacement so it cannot replay old token deltas.
    const preserved =
      replaced && cursor.prefixHash && info.size >= cursor.offset
        ? await matchesReadPrefix(handle, cursor, isClosed)
        : false;
    if (isClosed()) return [];
    if (info.size < cursor.offset || (replaced && !preserved)) {
      cursor.offset = 0;
      cursor.pending = "";
      cursor.decoder = new StringDecoder("utf8");
      if (cursor.prefixHash) cursor.prefixHash = createHash("sha256");
      if (cursor.positions) cursor.positions = new RuntimeLogPositions();
    }
    cursor.identity = identity;
    const decode = (chunk: Buffer) => {
      // A long line arrives over many chunks; only the new text is searched,
      // so its cost does not grow with the part already held.
      const text = cursor.decoder.write(chunk);
      const end = text.lastIndexOf("\n") + 1;
      if (!end) {
        cursor.pending += text;
        return;
      }
      const lines = (cursor.pending + text.slice(0, end)).split(/\r?\n/);
      lines.pop();
      cursor.pending = text.slice(end);
      for (const line of lines) {
        if (cursor.positions) {
          parsed.push(...(cursor.positions.read(line) as unknown as Array<Record<string, unknown>>));
          continue;
        }
        try {
          const value = JSON.parse(line);
          if (value && typeof value === "object") parsed.push(value as Record<string, unknown>);
          // eslint-disable-next-line no-restricted-syntax -- 运行日志的一行可能在写入中途被读到，跳过它不能中断整条流
        } catch {
          /* retain the stream; malformed lines are not UI-fatal */
        }
      }
    };
    if (firstRead && initialLimit !== undefined) {
      const bytes = await readTailBytes(handle, info.size, initialLimit, isClosed);
      if (isClosed()) return [];
      decode(bytes);
      cursor.offset = info.size;
      return parsed.slice(-initialLimit);
    }
    if (info.size === cursor.offset) return [];
    const stream = handle.createReadStream({ start: cursor.offset, end: info.size - 1, autoClose: false });
    for await (const chunk of stream) {
      if (isClosed()) return [];
      // Appends can end inside a UTF-8 code point. Retain its undecoded bytes
      // across polls rather than flushing a new decoder at every range's end.
      decode(chunk as Buffer);
      cursor.prefixHash?.update(chunk);
      cursor.offset += (chunk as Buffer).length;
    }
  } finally {
    await handle.close();
  }
  return parsed;
}

/**
 * A stream record saying whether the Run's Main is in a turn.
 *
 * It is sent on connect and whenever the heartbeat's turn changes. The page
 * re-reads the Task when it disagrees with what it shows: the end of a turn
 * is written after every event this stream otherwise carries.
 */
export const TURN_STATE = "main.turn_state";

export function streamRunEvents(
  request: IncomingMessage,
  response: ServerResponse,
  taskId: string,
  runId: string,
  taskWorkspace: string,
  { runtimeAfter = 0 }: { runtimeAfter?: number } = {}
): void {
  const eventsPath = join(taskWorkspace, taskId, "runs", runId, "run_events.jsonl");
  const runtimePath = join(taskWorkspace, taskId, "runs", runId, "runtime-output.log");
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive"
  });
  response.write(": formicand event stream connected\n\n");
  // Replay a bounded ledger tail, then follow appended bytes. Event identities
  // also suppress recent duplicates after file replacement or truncation.
  const sentEventKeys = new Set<string>();
  const runtimeReadCursor: JsonlReadCursor = {
    offset: 0,
    pending: "",
    decoder: new StringDecoder("utf8"),
    prefixHash: createHash("sha256"),
    positions: new RuntimeLogPositions()
  };
  const ledgerReadCursor: JsonlReadCursor = {
    offset: 0,
    pending: "",
    decoder: new StringDecoder("utf8")
  };
  let ledgerStarted = false;
  // The highest log position sent; a delta of the message being written is
  // sent from memory before the log notes it was left out.
  let runtimeSent = runtimeAfter - 1;
  // A replaced or truncated log starts its positions again; the connection's
  // ids continue after what it already sent instead of repeating them.
  let runtimePositions = runtimeReadCursor.positions;
  let runtimeBase = 0;
  let closed = false;
  let emitting = false;
  // The last read failure reported for this connection, so a lasting one is logged once.
  let reportedFailure: string | undefined;
  let ledgerReadAt = -Infinity;
  // The turn state last sent. Main records a turn's end in its heartbeat
  // after the boundary events, so nothing else in this stream follows it.
  let turnSent: string | undefined;
  let interval = 40;
  let timer: NodeJS.Timeout;
  const emit = async (): Promise<void> => {
    const previousPosition = runtimeSent;
    const previousLedger = ledgerReadCursor.offset;
    if (closed || emitting) return;
    emitting = true;
    try {
      // Durable task state changes less often than token deltas. Keep its
      // existing cadence while tailing the runtime log at interactive latency.
      const now = performance.now();
      if (now - ledgerReadAt >= 250) {
        ledgerReadAt = now;
        const events = await readRuntimeEventsSince(eventsPath, ledgerReadCursor, {
          initialLimit: ledgerStarted ? undefined : 500,
          isClosed: () => closed
        });
        ledgerStarted = true;
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- closed 由 close() 在 request/response 的 close 监听里置位，TS 看不到这次写入
        if (closed) return;
        for (const event of events) {
          const eventId = typeof event.eventId === "string" ? event.eventId : "";
          const eventKey =
            eventId || `${event.occurredAt ?? ""}:${event.type ?? ""}:${JSON.stringify(event.payload ?? {})}`;
          if (sentEventKeys.has(eventKey)) continue;
          response.write(`id: ${eventId}\ndata: ${JSON.stringify(event)}\n\n`);
          sentEventKeys.add(eventKey);
        }
        // Appended ranges never replay old keys. Keep a bounded recent set for
        // a file replacement or truncation while the connection remains open.
        if (sentEventKeys.size > 6_000) {
          for (const key of sentEventKeys) {
            if (sentEventKeys.size <= 6_000) break;
            sentEventKeys.delete(key);
          }
        }
        const beat = await readHeartbeat(taskWorkspace, taskId);
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- the stream can close during the read
        if (closed) return;
        // Only this Run's Main has a turn to report.
        const turn =
          beat?.runId === runId ? `${beat.turnId ?? ""}:${String(beat.turnActive === true)}` : undefined;
        if (beat && turn !== undefined && turn !== turnSent) {
          turnSent = turn;
          response.write(
            `data: ${JSON.stringify({ type: TURN_STATE, runId, active: beat.turnActive === true })}\n\n`
          );
        }
      }
      const runtimeEvents = await readRuntimeEventsSince(runtimePath, runtimeReadCursor, {
        isClosed: () => closed
      });
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- closed 由 close() 在 request/response 的 close 监听里置位，读取运行日志期间连接可能已断开
      if (closed) return;
      if (runtimeReadCursor.positions !== runtimePositions) {
        runtimePositions = runtimeReadCursor.positions;
        runtimeBase = runtimeSent + 1;
      }
      const open = liveRuntimeOutput(runtimePath)?.openDeltas(runtimeReadCursor.positions!.next) ?? [];
      for (const entry of [...(runtimeEvents as unknown as PositionedEvent[]), ...open]) {
        const index = runtimeBase + entry.index;
        const { event } = entry;
        if (index <= runtimeSent) continue;
        runtimeSent = index;
        const record = viewRuntimeEvent(runtimeEventRecord(taskId, runId, index, event));
        response.write(`id: ${record.eventId}\ndata: ${JSON.stringify(record)}\n\n`);
      }
    } catch (error) {
      // The run file may not exist until the first event is committed; this
      // tick has nothing new and the next one reads again. Anything else is
      // reported once and retried the same way, so the stream stays open.
      const failure = error instanceof Error ? error.message : String(error);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && failure !== reportedFailure) {
        reportedFailure = failure;
        console.error(`[formicand] 运行事件流读取失败 ${taskId}/${runId}：${failure}`);
      }
    } finally {
      emitting = false;
      interval =
        runtimeSent !== previousPosition || previousLedger !== ledgerReadCursor.offset
          ? 40
          : Math.min(interval * 2, 400);
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- the stream can close during either awaited read
      if (!closed) timer = setTimeout(() => void emit(), interval);
    }
  };
  const keepAlive = setInterval(() => {
    if (!closed) response.write(": keep-alive\n\n");
  }, 15_000);
  const timeout = setTimeout(() => response.end(), 30 * 60_000);
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    clearInterval(keepAlive);
    clearTimeout(timeout);
  };
  request.once("close", close);
  response.once("close", close);
  void emit();
}
