import { appendFile, readFile } from "node:fs/promises";
import { replaceFile } from "../../src/kit/replace-file.js";
import type { ActivityRecord } from "./activity.js";
import type { MessageSource } from "./incoming.js";
import type { MessageFile } from "./uploads.js";

const TURN_TYPES = new Set(["message", "retry", "activity", "error", "settled"]);

/** A line the service wrote: an object with a known type, a turn id and a number. */
function isKept(value: unknown): value is KeptEvent {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.type === "string" &&
    TURN_TYPES.has(entry.type) &&
    typeof entry.id === "string" &&
    typeof entry.seq === "number" &&
    Number.isSafeInteger(entry.seq) &&
    entry.seq > 0
  );
}

/**
 * What a turn leaves behind: the message, each step the brain took (what it
 * thought, called and said, as Pi recorded it), and that it ended, stopped by
 * the owner or not. A turn that failed can be taken up again (`retry`): it
 * runs on from where it broke off and ends again.
 */
export type TurnEvent =
  | { type: "message"; id: string; source: MessageSource; text: string; files?: MessageFile[]; at: string }
  | { type: "retry"; id: string; at: string }
  | { type: "activity"; id: string; record: ActivityRecord }
  | { type: "error"; id: string; message: string }
  | { type: "settled"; id: string; at: string; stopped?: true };

/** A turn event as it was kept, numbered in the order it happened. */
export type KeptEvent = TurnEvent & { seq: number };

/** How many recent events a client is shown: a turn takes a few for each step. */
const KEPT_EVENTS = 3_000;
/** Past this size the file is written again with only the recent events. */
const REWRITE_BYTES = 4 * 1024 * 1024;

/**
 * The conversation as the owner's clients see it: the brain's session file is
 * Pi's, holds the envelopes and handoff pages, and starts over at a handoff,
 * so the service keeps its own record of each turn, one JSON event per line.
 */
export class Transcript {
  private entries: KeptEvent[] = [];
  private seq = 0;
  private bytes = 0;
  private writing = Promise.resolve();

  constructor(private readonly file: string) {}

  /**
   * Read what an earlier run kept. A turn the run never finished (killed,
   * power lost) is closed here, and a file with cut-short or foreign lines, or
   * past its size, is written again with only what stands.
   */
  async open(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const entries: KeptEvent[] = [];
    let unreadable = false;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
        // eslint-disable-next-line no-restricted-syntax -- a crash can cut the last line short; the lines before it still stand
      } catch {
        unreadable = true;
        continue;
      }
      if (!isKept(entry) || entry.seq <= (entries.at(-1)?.seq ?? 0)) {
        unreadable = true;
        continue;
      }
      entries.push(entry);
    }
    this.entries = entries;
    this.seq = entries.at(-1)?.seq ?? 0;
    const open = new Set<string>();
    for (const entry of entries) {
      if (entry.type === "message" || entry.type === "retry") open.add(entry.id);
      else if (entry.type === "settled") open.delete(entry.id);
    }
    for (const id of open) {
      this.push({ type: "error", id, message: "上次运行在这一轮结束前退出了" });
      this.push({ type: "settled", id, at: new Date().toISOString() });
    }
    if (unreadable || open.size || !text.endsWith("\n") || Buffer.byteLength(text) > REWRITE_BYTES) {
      this.rewrite();
      await this.writing;
    } else {
      this.entries = this.entries.slice(-KEPT_EVENTS);
      this.bytes = Buffer.byteLength(text);
    }
  }

  /** Number and keep an event; the file is written in the order events arrive. */
  add(event: TurnEvent): KeptEvent {
    const entry = this.push(event);
    const line = `${JSON.stringify(entry)}\n`;
    this.bytes += Buffer.byteLength(line);
    if (this.bytes > REWRITE_BYTES) this.rewrite();
    else this.chain(() => appendFile(this.file, line, { mode: 0o600 }));
    return entry;
  }

  private push(event: TurnEvent): KeptEvent {
    const entry = { ...event, seq: ++this.seq };
    this.entries.push(entry);
    if (this.entries.length > KEPT_EVENTS) this.entries.splice(0, this.entries.length - KEPT_EVENTS);
    return entry;
  }

  /** Write the recent events alone, dropping the oldest until they fill half the limit. */
  private rewrite() {
    const lines = this.entries.map((entry) => `${JSON.stringify(entry)}\n`);
    let bytes = lines.reduce((total, line) => total + Buffer.byteLength(line), 0);
    let drop = 0;
    while (bytes > REWRITE_BYTES / 2 && drop < lines.length - 1) bytes -= Buffer.byteLength(lines[drop++]);
    this.entries.splice(0, drop);
    const kept = lines.slice(drop).join("");
    this.bytes = bytes;
    this.chain(() => replaceFile(this.file, kept, { mode: 0o600 }));
  }

  private chain(write: () => Promise<void>) {
    // A failed write only costs the record; the next write tries again from where the chain stands.
    this.writing = this.writing.then(write).catch((error: unknown) => {
      console.error("[brain] 没能写下对话记录：", error);
    });
  }

  /** The recent events, oldest first. */
  list(): KeptEvent[] {
    return [...this.entries];
  }

  /** Wait for the writes so far. */
  flush(): Promise<void> {
    return this.writing;
  }
}
