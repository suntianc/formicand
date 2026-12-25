import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ImageContent } from "@earendil-works/pi-ai";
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

export function historyContent(content: HistoryContent) {
  const images: ImageContent[] = [];
  if (typeof content === "string") return { text: content, images };
  const text = content
    .map((block) => {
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
    })
    .join("\n");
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
  const limit = Math.min(end, text.length, start + HISTORY_PAGE_CHARS);
  return { text: text.slice(start, limit), start, end: limit, length: text.length };
}

export interface HistorySearch {
  query: string;
  role?: HistoryRole;
  /** Exact tool name; restricts the search to its results. */
  tool?: string;
  limit: number;
}

export interface HistoryMatch {
  id: string;
  /** When the matched phrase is inside a tool call, its unique result on that branch. */
  resultId?: string;
  timestamp: string;
  role: HistoryRole;
  tool?: string;
  field?: "structured";
  offset: number;
  snippet: string;
}

/** A provider may reuse call IDs. Follow parent links only within this assistant turn. */
function matchedResultId(entries: readonly SessionEntry[], index: number, offset: number, length: number) {
  const entry = entries[index];
  if (entry.type !== "message" || entry.message.role !== "assistant") return;
  let start = 0;
  for (const block of entry.message.content) {
    const end = start + historyContent([block]).text.length;
    if (offset >= end) {
      start = end + 1;
      continue;
    }
    if (block.type !== "toolCall" || offset < start || offset + length > end) return;
    const calls = entry.message.content.filter((part) => part.type === "toolCall" && part.id === block.id);
    if (calls.length !== 1) return;
    const parents = new Set([entry.id]);
    let resultId: string | undefined;
    for (let i = index + 1; i < entries.length; i++) {
      const next = entries[i];
      if (!next.parentId || !parents.has(next.parentId)) continue;
      if (next.type === "message") {
        const message = next.message;
        if (message.role === "assistant" || message.role === "user") continue;
        if (message.role === "toolResult" && message.toolCallId === block.id) {
          if (resultId || message.toolName !== block.name) return;
          resultId = next.id;
        }
      }
      parents.add(next.id);
    }
    return resultId;
  }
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
  for (let index = entries.length - 1; index >= 0; index--) {
    signal?.throwIfAborted();
    const entry = entries[index];
    const role = roleOf(entry, userText);
    if (!role || (search.role && search.role !== role)) continue;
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
    const resultId = matchedResultId(entries, index, offset, match[0].length);
    matches.push({
      id: entry.id,
      ...(resultId && { resultId }),
      timestamp: entry.timestamp,
      role,
      ...(tool === undefined ? {} : { tool }),
      ...(!textMatch && { field: "structured" as const }),
      offset,
      snippet: value.slice(Math.max(0, offset - 80), offset + match[0].length + 160)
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
  return [
    { type: "text", text: `Characters ${page.start}–${page.end} of ${page.length}.` },
    { type: "text", text: page.text }
  ];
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
