import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { relative } from "node:path";
import { RuntimeLogPositions, orderedRuntimeLog, type PositionedEvent } from "./runtime-output.js";
import { conversationMessages } from "./conversation-view.js";

/** Read the exact regular file below the canonical workspace, through the
 * same handle we checked, including on platforms without O_NOFOLLOW. */
export async function withVerifiedLog<T>(name: string, read: (file: FileHandle) => Promise<T>) {
  if (relative(name, await realpath(name))) return;
  const info = await lstat(name, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n) return;
  const file = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await file.stat({ bigint: true });
    if (
      opened.nlink !== 1n ||
      opened.dev !== info.dev ||
      opened.ino !== info.ino ||
      relative(name, await realpath(name))
    )
      return;
    return await read(file);
  } finally {
    await file.close();
  }
}

interface Boundary {
  offset: number;
  index: number;
  time: number;
}
interface Index {
  key: string;
  boundaries: Boundary[];
}
const indexes = new Map<string, Index>();
const MAX_BOUNDARIES = 1024;

export async function visitLines(
  handle: FileHandle,
  start: number,
  size: number,
  line: (bytes: Buffer) => boolean | void,
  includeTail = true
) {
  let fragments: Buffer[] = [];
  for await (const chunk of handle.createReadStream({ start, end: size - 1, autoClose: false })) {
    const bytes = chunk as Buffer;
    let from = 0;
    for (let nl = bytes.indexOf(10); nl >= 0; nl = bytes.indexOf(10, from)) {
      const part = bytes.subarray(from, nl);
      if (fragments.length) {
        fragments.push(part);
        if (line(Buffer.concat(fragments)) === false) return;
        fragments = [];
      } else {
        if (line(part) === false) return;
      }
      from = nl + 1;
    }
    if (from < bytes.length) fragments.push(bytes.subarray(from));
  }
  if (includeTail && fragments.length) line(Buffer.concat(fragments));
}

/** Absolute byte offsets and event ordinals let a suffix keep the same SSE identities as full replay. */
async function indexTurns(handle: FileHandle, size: number): Promise<Boundary[]> {
  const positions = new RuntimeLogPositions();
  const boundaries: Boundary[] = [];
  let offset = 0;
  let lastTime = -Infinity;
  function line(bytes: Buffer) {
    const index = positions.next;
    const entries = positions.read(bytes.toString("utf8"));
    for (const { event } of entries) {
      if (event.type !== "message_start" && event.type !== "message_end") continue;
      const message = event.message as { role?: string } | undefined;
      if (message?.role !== "user" && message?.role !== "custom") continue;
      const user = conversationMessages([message]).at(0);
      if (user?.role !== "user") continue;
      const time = user.timestamp;
      if (typeof time !== "number" || !Number.isFinite(time) || time < lastTime) {
        // An out-of-order legacy log cannot be trimmed by time.
        lastTime = Infinity;
        boundaries.length = 0;
        continue;
      }
      if (lastTime === time) continue;
      lastTime = time;
      boundaries.push({ offset, index, time });
      if (boundaries.length === 2 * MAX_BOUNDARIES) boundaries.splice(0, MAX_BOUNDARIES);
    }
    offset += bytes.length + 1;
  }
  await visitLines(handle, 0, size, line);
  return boundaries.slice(-MAX_BOUNDARIES);
}

export interface LogWindow {
  limit: number;
  oldestTime?: number;
}

/** Large resident logs are indexed once for an unchanged file. The index contains no message contents. */
export async function runtimeLogWindow(
  path: string,
  key: string,
  size: number,
  window: LogWindow,
  exceedsCache: boolean,
  project: (event: Record<string, unknown>) => Record<string, unknown>
) {
  // Small logs share the parsed-log cache when a suffix cannot be selected.
  if (size < 1024 * 1024 || (!exceedsCache && window.limit + 1 >= MAX_BOUNDARIES)) return;
  const handle = await open(path, "r");
  try {
    let index = indexes.get(path);
    if (index?.key !== key) {
      index = { key, boundaries: await indexTurns(handle, size) };
      indexes.delete(path);
      indexes.set(path, index);
      if (indexes.size > 32) indexes.delete(indexes.keys().next().value!);
    }
    const bounds = index.boundaries;
    let from = bounds.length - window.limit - 1;
    if (window.oldestTime) {
      const anchor = bounds.findIndex((b) => b.time >= window.oldestTime!);
      if (anchor >= 0) from = Math.min(from, anchor - 1);
    }
    if (from <= 0 && !exceedsCache) return;
    const boundary = from > 0 ? bounds[from] : { offset: 0, index: 0 };
    const positions = new RuntimeLogPositions();
    positions.next = boundary.index;
    const events: PositionedEvent[] = [];
    await visitLines(handle, boundary.offset, size, (bytes) => {
      for (const { event, index } of positions.read(bytes.toString("utf8"))) {
        events.push({ index, event: project(event) });
      }
    });
    return orderedRuntimeLog(events, positions.next);
  } finally {
    await handle.close();
  }
}
