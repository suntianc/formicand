import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { archivedToolResultPath, readArchivedToolResult, type ArchivedToolResult } from "./tool-results.js";

/**
 * A session's original record, for what the model no longer sees: a result
 * cleared or archived to keep the window small, or a window left behind.
 * Each app says which of its entries are the owner's own words and what they
 * say (`userText`); a plain user message is, by default.
 */

export type HistoryRole = "user" | "assistant" | "toolResult" | "custom";
export const HISTORY_PAGE_CHARS = 16_000;
/** The owner's words in an entry, when the entry is one of theirs. */
export type HistoryUserText = (entry: SessionEntry) => string | undefined;

export const plainUserText: HistoryUserText = (entry) =>
  entry.type === "message" && entry.message.role === "user"
    ? historyContent(entry.message.content).text
    : undefined;

type HistoryContent =
  | string
  | readonly (
      | ImageContent
      | { type: "text"; text: string }
      | { type: "thinking"; thinking: string }
      | { type: "toolCall"; name: string; id: string; arguments: unknown }
    )[];

type HistoryBlock = Exclude<HistoryContent, string>[number];

function blockText(block: HistoryBlock, images: ImageContent[]) {
  switch (block.type) {
    case "text":
      return block.text;
    case "thinking":
      return block.thinking;
    case "toolCall":
      return `[${block.name} call ${block.id}]\n${JSON.stringify(block.arguments)}`;
    case "image":
      images.push(block);
      return `[Image ${images.length}: ${block.mimeType}]`;
  }
}

export function historyContent(content: HistoryContent) {
  const images: ImageContent[] = [];
  const text =
    typeof content === "string" ? content : content.map((block) => blockText(block, images)).join("\n");
  return { text, images };
}

async function contentForEntry(
  directory: string,
  entry: SessionEntry,
  userText: HistoryUserText
): Promise<{ text: string; images: ImageContent[]; structured?: ArchivedToolResult["structuredContent"] }> {
  const original = await readArchivedToolResult(directory, entry);
  if (original) {
    const { text, images } = historyContent(original.content);
    return { text, images, structured: original.structuredContent };
  }
  if (entry.type === "custom_message") {
    return historyContent(userText(entry) ?? entry.content);
  }
  if (entry.type === "message") {
    const message = entry.message;
    switch (message.role) {
      case "user": {
        const content = historyContent(message.content);
        return { ...content, text: userText(entry) ?? content.text };
      }
      case "assistant":
      case "custom":
      case "toolResult":
        return historyContent(message.content);
    }
  }
  throw new Error(`History entry ${entry.id} has no conversation content.`);
}

/** A read the entry cannot satisfy: a range, image or field it does not have. */
export class HistoryReadError extends Error {}

export function historyPage(text: string, start = 0, end = text.length) {
  if (end < start || start > text.length) throw new HistoryReadError("Invalid history range.");
  let limit = Math.min(end, text.length, start + HISTORY_PAGE_CHARS);
  if (limit < end && /[\uDC00-\uDFFF]/.test(text[limit]) && /[\uD800-\uDBFF]/.test(text[limit - 1])) limit--;
  return { text: text.slice(start, limit), start, end: limit, length: text.length };
}

function pageContent(start: number, text: string, length: number): TextContent[] {
  return [
    { type: "text", text: `Characters ${start}–${start + text.length} of ${length}.` },
    { type: "text", text }
  ];
}

/**
 * Local and project reads arrive at the result hook in the same two-block
 * wire format. Shrink this page only, keeping its original UTF-16 offsets.
 * Even with no headroom the cursor and one whole code point must survive.
 */
export function fitHistoryPage(content: (TextContent | ImageContent)[], tokens: number) {
  const [header, body] = content;
  if (content.length !== 2 || header.type !== "text" || body.type !== "text") return;
  let bytes = tokens * 4 - Buffer.byteLength(header.text + "\n");
  if (Buffer.byteLength(body.text) <= bytes || !body.text) return;
  const range = /^Characters (\d+)–(\d+) of (\d+)\.$/.exec(header.text);
  if (!range || Number(range[2]) - Number(range[1]) !== body.text.length) return;
  let length = 0;
  for (const point of body.text) {
    bytes -= Buffer.byteLength(point);
    if (bytes < 0 && length) break;
    length += point.length;
  }
  return pageContent(Number(range[1]), body.text.slice(0, length), Number(range[3]));
}

export interface HistorySearch {
  query: string;
  role?: HistoryRole;
  /** Match calls with role=assistant, otherwise restrict to tool results. */
  tool?: string;
  limit: number;
  /** Exclusive search boundary. Result lookup still uses the complete history. */
  before?: number;
}

interface CallMatch {
  tool: string;
  offset: number;
  snippet: string;
  resultId?: string;
}

export interface HistoryMatch {
  id: string;
  /** When the matched phrase is inside a tool call, its unique result on that branch. */
  resultId?: string;
  /** Multiple matching calls share one entry and therefore one pagination cursor. */
  calls?: CallMatch[];
  timestamp: string;
  role: HistoryRole;
  tool?: string;
  field?: "structured";
  offset: number;
  snippet: string;
}

/** Index only the suffix needed by the hits, once per search. Never cross a new turn. */
function resultLookup(entries: readonly SessionEntry[]) {
  const children = new Map<string, SessionEntry[]>();
  let cursor = entries.length;
  return (index: number) => {
    while (cursor > index + 1) {
      const child = entries[--cursor];
      if (
        !child.parentId ||
        (child.type === "message" && (child.message.role === "assistant" || child.message.role === "user"))
      )
        continue;
      const siblings = children.get(child.parentId);
      if (siblings) siblings.push(child);
      else children.set(child.parentId, [child]);
    }
    const results = new Map<string, { name: string; id: string } | null>();
    const pending = [entries[index].id];
    for (const parent of pending) {
      for (const child of children.get(parent) ?? []) {
        pending.push(child.id);
        if (child.type !== "message" || child.message.role !== "toolResult") continue;
        const { toolCallId, toolName } = child.message;
        results.set(toolCallId, results.has(toolCallId) ? null : { name: toolName, id: child.id });
      }
    }
    return results;
  };
}

function snippet(text: string, offset: number, length: number) {
  return text.slice(Math.max(0, offset - 80), offset + length + 160);
}

/** Prefer literal hits in calls over mentions in accompanying text or thinking. */
function assistantMatch(
  content: readonly HistoryBlock[],
  query: RegExp,
  tool: string | undefined,
  lookup: ReturnType<typeof resultLookup>,
  index: number
) {
  const parts: string[] = [];
  const calls: CallMatch[] = [];
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  const images: ImageContent[] = [];
  let start = 0;
  let results: ReturnType<typeof lookup> | undefined;
  for (const block of content) {
    const text = blockText(block, images);
    parts.push(text);
    if (block.type === "toolCall") {
      if (seen.has(block.id)) duplicates.add(block.id);
      seen.add(block.id);
    }
  }
  for (const [i, block] of content.entries()) {
    const text = parts[i];
    if (block.type === "toolCall" && (!tool || tool === block.name)) {
      const hit = query.exec(text);
      if (hit) {
        results ??= lookup(index);
        const result = results.get(block.id);
        calls.push({
          tool: block.name,
          offset: start + hit.index,
          snippet: snippet(text, hit.index, hit[0].length),
          ...(result?.name === block.name && !duplicates.has(block.id) && { resultId: result.id })
        });
      }
    }
    start += text.length + 1;
  }
  if (calls.length === 1) return calls[0];
  if (calls.length > 1) return { offset: calls[0].offset, snippet: calls[0].snippet, calls };
  if (tool) return;
  const text = parts.join("\n");
  const hit = query.exec(text);
  if (hit) return { offset: hit.index, snippet: snippet(text, hit.index, hit[0].length) };
}

/** Literal, case-insensitive matches in `entries`, newest first, at most `limit`. */
async function searchEntries(
  directory: string,
  entries: readonly SessionEntry[],
  search: HistorySearch,
  userText: HistoryUserText,
  signal?: AbortSignal
): Promise<HistoryMatch[]> {
  const matches: HistoryMatch[] = [];
  if (search.limit <= 0) return matches;
  const query = new RegExp(search.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  const lookup = resultLookup(entries);
  for (let index = (search.before ?? entries.length) - 1; index >= 0; index--) {
    signal?.throwIfAborted();
    const entry = entries[index];
    const role = roleOf(entry, userText);
    if (!role || (search.role && search.role !== role)) continue;
    if (entry.type === "message" && entry.message.role === "assistant") {
      if (search.tool && search.role !== "assistant") continue;
      const hit = assistantMatch(entry.message.content, query, search.tool, lookup, index);
      if (hit) matches.push({ id: entry.id, timestamp: entry.timestamp, role, ...hit });
      if (matches.length >= search.limit) break;
      continue;
    }
    const tool =
      entry.type === "message" && entry.message.role === "toolResult" ? entry.message.toolName : undefined;
    if (search.tool && search.tool !== tool) continue;
    const original = await contentForEntry(directory, entry, userText);
    const structured = original.structured === undefined ? "" : JSON.stringify(original.structured);
    const textMatch = query.exec(original.text);
    const value = textMatch ? original.text : structured;
    const match = textMatch ?? query.exec(structured);
    if (!match) continue;
    const offset = match.index;
    matches.push({
      id: entry.id,
      timestamp: entry.timestamp,
      role,
      ...(tool === undefined ? {} : { tool }),
      ...(!textMatch && { field: "structured" as const }),
      offset,
      snippet: snippet(value, offset, match[0].length)
    });
    if (matches.length >= search.limit) break;
  }
  return matches;
}

/** The entry `id` names, or the entry whose archived tool result is at that displayed path. */
function entryById(
  entries: readonly SessionEntry[],
  id: string,
  userText: HistoryUserText
): SessionEntry | undefined {
  const entry =
    entries.find((candidate) => candidate.id === id) ??
    entries.find((candidate) => archivedToolResultPath(candidate) === id);
  return entry && roleOf(entry, userText) ? entry : undefined;
}

export interface HistoryRead {
  start?: number;
  end?: number;
  field?: "structured";
  /** One-based image number. */
  image?: number;
}

/** One page of an entry's original content, or one of its images. */
async function readEntry(
  directory: string,
  entry: SessionEntry,
  read: HistoryRead,
  userText: HistoryUserText
): Promise<Array<ImageContent | { type: "text"; text: string }>> {
  const original = await contentForEntry(directory, entry, userText);
  if (read.image !== undefined) {
    const image = original.images.at(read.image - 1);
    if (!image) throw new HistoryReadError("No image with that number in this entry.");
    return [image];
  }
  if (read.field === "structured" && original.structured === undefined)
    throw new HistoryReadError("This entry has no structured result.");
  const value = read.field === "structured" ? JSON.stringify(original.structured) : original.text;
  const page = historyPage(value, read.start, read.end);
  return pageContent(page.start, page.text, page.length);
}

function roleOf(entry: SessionEntry, userText: HistoryUserText): HistoryRole | undefined {
  if (entry.type === "custom_message") return userText(entry) === undefined ? "custom" : "user";
  if (entry.type !== "message") return;
  switch (entry.message.role) {
    case "user":
    case "assistant":
    case "toolResult":
    case "custom":
      return entry.message.role;
  }
}

/** Searching and reading one app's sessions, its owner's words as `userText` finds them. */
export interface SessionHistory {
  role(entry: SessionEntry): HistoryRole | undefined;
  content(
    directory: string,
    entry: SessionEntry
  ): Promise<{ text: string; images: ImageContent[]; structured?: ArchivedToolResult["structuredContent"] }>;
  search(
    directory: string,
    entries: readonly SessionEntry[],
    search: HistorySearch,
    signal?: AbortSignal
  ): Promise<HistoryMatch[]>;
  entryById(entries: readonly SessionEntry[], id: string): SessionEntry | undefined;
  read(
    directory: string,
    entry: SessionEntry,
    read: HistoryRead
  ): Promise<Array<ImageContent | { type: "text"; text: string }>>;
}

export function sessionHistory(userText: HistoryUserText = plainUserText): SessionHistory {
  return {
    role: (entry) => roleOf(entry, userText),
    content: (directory, entry) => contentForEntry(directory, entry, userText),
    search: (directory, entries, search, signal) =>
      searchEntries(directory, entries, search, userText, signal),
    entryById: (entries, id) => entryById(entries, id, userText),
    read: (directory, entry, read) => readEntry(directory, entry, read, userText)
  };
}
