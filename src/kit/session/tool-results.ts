import type { SessionEntry, SessionManager, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { copyFile, link, mkdir, open, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { truncateToolText } from "../tool-output.js";
import { computerPreview } from "./computer-preview.js";
import { LARGE_RESULT_CHARS, textTokens } from "./context-budget.js";

/** Page refetchable results before the archive replaces their continuation cursor. */
export { LARGE_RESULT_CHARS };

const ARCHIVE_DIRECTORY = "tool-results";
const ARCHIVE_REFERENCE =
  /^Output too large \(\d+ KB\)\. Full output saved to: (tool-results\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json)(?:\n|$)/;

/** The line that stands in for a large result in the model's context. */
export const archiveNotice = (path: string, kilobytes: number) =>
  `Output too large (${kilobytes} KB). Full output saved to: ${path}`;

export type ArchivedToolResult = Pick<
  ToolResultEvent,
  "toolName" | "toolCallId" | "content" | "structuredContent" | "isError"
>;

export function sessionDataDirectory(
  session: Pick<SessionManager, "getSessionFile" | "getSessionDir">
): string {
  const file = session.getSessionFile();
  return file ? dirname(file) : session.getSessionDir();
}

/**
 * Decide and size the exact model-facing preview before any asynchronous I/O.
 * Pi sends text but can also supply a parallel structured version to archive.
 * A missing budget retains the original character-based safety limit.
 */
export function prepareToolResult(event: ToolResultEvent, allowance: number | undefined) {
  const { toolName, toolCallId, content, structuredContent, isError, details } = event;
  const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
  const structured = structuredContent === undefined ? "" : JSON.stringify(structuredContent);
  const tokens = textTokens(text);
  const largest = Math.max(tokens, textTokens(structured));
  const fits =
    allowance === undefined
      ? Math.max(text.length, structured.length) <= LARGE_RESULT_CHARS
      : largest <= allowance;
  if (fits) return { tokens };

  const path = `${ARCHIVE_DIRECTORY}/${randomUUID()}.json`;
  const source = text || structured;
  const notice = archiveNotice(
    path,
    Math.ceil(Math.max(Buffer.byteLength(text), Buffer.byteLength(structured)) / 1024)
  );
  const header = notice + "\n\nPreview:\n";
  const bytes = allowance === undefined ? Infinity : allowance * 4 - Buffer.byteLength(header);
  const trusted = computerPreview(toolName, details, path, bytes);
  let preview = trusted ?? truncateToolText(source, 1000);
  if (trusted === undefined && Buffer.byteLength(preview) > bytes) {
    // Leave room for the truncation marker and up to three bytes per UTF-16 unit.
    preview = bytes >= 60 ? truncateToolText(source, Math.floor(bytes / 3)) : "";
  }
  const visible = preview ? header + preview : notice;
  const cost = textTokens(visible);
  if (cost >= largest && allowance !== undefined) return { tokens };
  return {
    tokens: cost,
    replacement: {
      content: [
        { type: "text" as const, text: visible },
        ...content.filter((block) => block.type === "image")
      ],
      // A view of the conversation shows the original; only the model sees the preview.
      details: {
        ...(details && typeof details === "object" ? details : {}),
        archivedOutput: { content, structuredContent }
      }
    },
    save: (directory: string) =>
      saveArchive(directory, path, { toolName, toolCallId, content, structuredContent, isError })
  };
}

/** The archive appears whole or not at all: written aside, synced, then linked into place. */
async function saveArchive(directory: string, path: string, result: ArchivedToolResult) {
  const target = join(directory, path);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.tmp-${String(process.pid)}`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(result), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function archivedToolResultPath(entry: SessionEntry): string | undefined {
  if (entry.type !== "message" || entry.message.role !== "toolResult") return;
  const first = entry.message.content.at(0);
  if (first?.type === "text") return ARCHIVE_REFERENCE.exec(first.text)?.[1];
}

export async function readArchivedToolResult(
  directory: string,
  entry: SessionEntry
): Promise<ArchivedToolResult | undefined> {
  if (entry.type !== "message" || entry.message.role !== "toolResult") return;
  const path = archivedToolResultPath(entry);
  if (!path) return;
  const result = JSON.parse(await readFile(join(directory, path), "utf8")) as ArchivedToolResult;
  if (result.toolName !== entry.message.toolName || result.toolCallId !== entry.message.toolCallId)
    throw new Error(`Tool result archive does not match history entry ${entry.id}.`);
  return result;
}

/** A conversation fork carries only archives referred to by its copied entries. */
export async function copyToolResultArchives(
  sourceDirectory: string,
  targetDirectory: string,
  entries: readonly SessionEntry[]
) {
  const paths = new Set(entries.map(archivedToolResultPath).filter((path) => path !== undefined));
  if (!paths.size) return;
  await mkdir(join(targetDirectory, ARCHIVE_DIRECTORY), { recursive: true, mode: 0o700 });
  for (const path of paths) await copyFile(join(sourceDirectory, path), join(targetDirectory, path));
}
