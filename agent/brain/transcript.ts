import { appendFile, readFile } from "node:fs/promises";
import { replaceFile } from "../../src/kit/replace-file.js";
import type { MessageSource } from "./incoming.js";

/** What a turn leaves behind: the message, what it did and said, and that it ended. */
export type TurnEvent =
  | { type: "message"; id: string; source: MessageSource; text: string; at: string }
  | { type: "tool"; id: string; name: string; target: string }
  | { type: "reply"; id: string; text: string }
  | { type: "notice"; id: string; text: string }
  | { type: "error"; id: string; message: string }
  | { type: "settled"; id: string };

/** A turn event as it was kept, numbered in the order it happened. */
export type KeptEvent = TurnEvent & { seq: number };

/** How many recent events a client is shown. */
const KEPT_EVENTS = 400;
/** Past this size the file is written again with only the recent events. */
const REWRITE_BYTES = 4 * 1024 * 1024;

/**
 * The conversation as the owner's clients see it: the brain's session file is
 * Pi's, holds the envelopes and handoff pages, and starts over at a handoff,
 * so the service keeps its own record of each turn. One JSON event per line;
 * a line cut short by a crash is skipped when the file is read again.
 */
export class Transcript {
  private entries: KeptEvent[] = [];
  private seq = 0;
  private bytes = 0;
  private writing = Promise.resolve();

  constructor(private readonly file: string) {}

  async open(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const entries: KeptEvent[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let entry: KeptEvent;
      try {
        entry = JSON.parse(line) as KeptEvent;
        // eslint-disable-next-line no-restricted-syntax -- a crash can cut the last line short; the lines before it still stand
      } catch {
        continue;
      }
      entries.push(entry);
    }
    this.entries = entries.slice(-KEPT_EVENTS);
    this.seq = entries.at(-1)?.seq ?? 0;
    this.bytes = Buffer.byteLength(text);
  }

  /** Number and keep an event; the file is written in the order events arrive. */
  add(event: TurnEvent): KeptEvent {
    const entry = { ...event, seq: ++this.seq };
    this.entries.push(entry);
    if (this.entries.length > KEPT_EVENTS) this.entries.splice(0, this.entries.length - KEPT_EVENTS);
    const line = `${JSON.stringify(entry)}\n`;
    this.bytes += Buffer.byteLength(line);
    const rewrite = this.bytes > REWRITE_BYTES;
    if (rewrite) {
      const kept = this.entries.map((kept) => `${JSON.stringify(kept)}\n`).join("");
      this.bytes = Buffer.byteLength(kept);
      this.writing = this.writing.then(() => replaceFile(this.file, kept, { mode: 0o600 }));
    } else this.writing = this.writing.then(() => appendFile(this.file, line, { mode: 0o600 }));
    // A failed write only costs the record; the next write tries again from where the chain stands.
    this.writing = this.writing.catch((error: unknown) => {
      console.error("[brain] 没能写下对话记录：", error);
    });
    return entry;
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
