import type { CompactionEntryDraft, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { truncateToolText } from "../tool-output.js";

/**
 * The page that opens a new context window: the model's summary of the window
 * left behind, the application's own records, and the user's messages
 * verbatim. Pi stores it as a compaction entry; the details mark it as ours.
 */

export const CONTEXT_CAPACITY_NOTICE = "formicand-context-capacity";
export const CONTEXT_WINDOW_REQUEST = "formicand-context-window-request";
export const MAX_HANDOFF_CHARS = 60_000;
const MAX_EMERGENCY_CHARS = 6_000;
/** The most the summary may take of the page; what it leaves goes to the records and messages. */
const SUMMARY_SHARE = 0.4;

type SessionMessage = ReturnType<
  ExtensionContext["sessionManager"]["buildSessionProjection"]
>["messages"][number];

const RECENT_TOKENS = 2_000;
const RECENT_ENTRIES = 8;

export function recentContextTail(
  projection: ReturnType<ExtensionContext["sessionManager"]["buildSessionProjection"]>,
  estimateTokens: (message: SessionMessage) => number,
  window: number | undefined
): string | null {
  let firstKeptEntryId: string | null = null;
  let tokens = 0;
  let count = 0;
  const maxTokens = Math.min(RECENT_TOKENS, Math.floor((window ?? 20_000) * 0.1));
  for (const { sourceEntry, messages } of [...projection.entries].reverse()) {
    if (sourceEntry.type === "compaction") break;
    if (sourceEntry.type === "custom_message" && sourceEntry.customType === CONTEXT_CAPACITY_NOTICE) break;
    const visible = messages.filter((message) => message.role !== "system");
    if (!visible.length) continue;
    tokens += visible.reduce((total, message) => total + estimateTokens(message), 0);
    count++;
    if (tokens > maxTokens || count > RECENT_ENTRIES) break;
    // Cut only before a user or assistant. Retaining an assistant's tool call
    // also retains its result, and a tool result can never start the tail.
    if (visible.some((message) => message.role === "user" || message.role === "assistant"))
      firstKeptEntryId = sourceEntry.id;
  }
  return firstKeptEntryId;
}

export interface WindowDetails {
  kind: "formicand-context-window";
  reason: "manual" | "threshold" | "overflow";
  requestId?: string;
}

export function windowDetails(details: unknown): WindowDetails | undefined {
  if (!details || typeof details !== "object") return;
  const { kind, reason, requestId } = details as Partial<WindowDetails>;
  if (
    kind === "formicand-context-window" &&
    (reason === "manual" || reason === "threshold" || reason === "overflow")
  )
    return { kind, reason, ...(typeof requestId === "string" ? { requestId } : {}) };
}

export function latestWindow(entries: readonly SessionEntry[]) {
  return entries.filter((entry) => entry.type === "compaction").at(-1);
}

export function conversationWindows(entries: unknown) {
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry) => {
    if (!entry || entry.type !== "compaction" || !windowDetails(entry.details)) return [];
    const { id, timestamp } = entry;
    if (typeof id !== "string" || typeof timestamp !== "string") return [];
    return [{ id, timestamp: Date.parse(timestamp) }];
  });
}

/** A user message's text as stored by Pi; applications that store more kinds pass their own reader. */
export function plainUserText(entry: SessionEntry): string | undefined {
  if (entry.type !== "message" || entry.message.role !== "user") return;
  const { content } = entry.message;
  if (typeof content === "string") return content;
  return content.flatMap((block) => (block.type === "text" ? [block.text] : ["[image]"])).join("\n");
}

/** Pick a contiguous suffix of whole messages, keeping their original reading order. */
export function userMessages(
  users: readonly { id: string; text: string }[],
  budget: number,
  label: "number" | "entry" = "number"
): string {
  const lines: string[] = [];
  for (let i = users.length - 1; i >= 0; i--) {
    const heading = label === "entry" ? `Entry ${users[i].id}` : `User #${i + 1}`;
    const line = `${heading}\n${users[i].text}`;
    const size = line.length + (lines.length ? 2 : 0);
    if (size > budget) break;
    lines.push(line);
    budget -= size;
  }
  // Make room for the range without splitting a retained message or an ID.
  while (lines.length < users.length) {
    const hidden = users.length - lines.length;
    const range = `${hidden} omitted (oldest ${users[0].id}, newest ${users[hidden - 1].id})`;
    if (range.length + (lines.length ? 2 : 0) <= budget) {
      lines.push(range);
      break;
    }
    const removed = lines.pop();
    if (removed === undefined) return "";
    budget += removed.length + (lines.length ? 2 : 0);
  }
  return lines.reverse().join("\n\n");
}

function section(heading: string, text: HandoffSection["text"], limit: number): string {
  const label = `\n\n## ${heading}\n`;
  const budget = limit - label.length;
  if (budget <= 0) return "";
  const body = typeof text === "function" ? text(budget) : text;
  return body ? label + truncateToolText(body, budget) : "";
}

/** One of the application's records on the page, after the summary and before the user's messages. */
export interface HandoffSection {
  heading: string;
  /** Source references and quotes must fit whole, even on a small window. */
  text: string | ((budget: number) => string);
  /** Its initial share of the page. What it leaves goes to the user's messages. */
  share: number;
  /** Can use space left after the summary, records and user messages all fit. */
  expand?: boolean;
  /** A cap in characters, whatever the share. */
  maxChars?: number;
}

export function sessionHandoff(input: {
  entries: readonly SessionEntry[];
  /** The page's first paragraph: what it is and where the earlier conversation can be found. */
  intro: string;
  /** The application's records, already read; an overflow handoff gets little room for them. */
  sections: readonly HandoffSection[];
  userText?: (entry: SessionEntry) => string | undefined;
  contextWindow?: number;
  reason: WindowDetails["reason"];
  firstKeptEntryId: string | null;
  requestId?: string;
  /** The model's summary of the window being left; absent when none could be written. */
  summary?: string;
}): CompactionEntryDraft {
  const { entries, reason, firstKeptEntryId, requestId, summary } = input;
  const emergency = reason === "overflow";
  const capacity = input.contextWindow ?? MAX_HANDOFF_CHARS;
  const budget = emergency
    ? Math.max(512, Math.min(MAX_EMERGENCY_CHARS, Math.floor(capacity / 4)))
    : Math.max(512, Math.min(MAX_HANDOFF_CHARS, capacity));
  const title = `# Context window handoff\n\n${input.intro}`;
  const available = budget - title.length;
  const summaryText = emergency
    ? ""
    : (summary ??
      "No summary could be written for this window; rely on the records below and the session history.");
  const records = input.sections.map(({ heading, text, share, maxChars }) =>
    section(heading, text, Math.min(maxChars ?? Infinity, Math.floor(available * share)))
  );
  const remaining = available - records.reduce((size, record) => size + record.length, 0);
  const overview = section(
    "Summary",
    summaryText,
    Math.min(remaining, Math.floor(available * SUMMARY_SHARE))
  );
  const userText = input.userText ?? plainUserText;
  const messages = entries.flatMap((entry) => {
    const text = userText(entry);
    return text === undefined ? [] : [{ id: entry.id, text }];
  });
  const users = section(
    "User messages",
    (limit) => {
      // An overflow on the first input has no summary or recent tail to recover from.
      if (messages.length === 1 && messages[0].text.length > limit) {
        const { id, text } = messages[0];
        const hint = `User #1 (entry ${id}, ${text.length} characters) is too long to show here.`;
        if (hint.length <= limit) return hint;
      }
      return userMessages(messages, limit);
    },
    remaining - overview.length
  );
  let spare = remaining - overview.length - users.length;
  for (const [i, record] of input.sections.entries()) {
    if (!record.expand || spare <= 0) continue;
    const limit = Math.min(record.maxChars ?? Infinity, records[i].length + spare);
    const expanded = section(record.heading, record.text, limit);
    spare -= expanded.length - records[i].length;
    records[i] = expanded;
  }
  const details: WindowDetails = {
    kind: "formicand-context-window",
    reason,
    ...(requestId && { requestId })
  };
  return {
    type: "compaction",
    summary: title + overview + records.join("") + users,
    firstKeptEntryId,
    details
  };
}
