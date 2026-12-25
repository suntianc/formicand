import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { RequestInputError } from "../kit/request-input-error.js";
import { LARGE_RESULT_CHARS } from "../kit/session/tool-results.js";
import { whenMissing } from "../platform/missing-file.js";
import { atomicWrite } from "../storage/atomic-file.js";

export const partHash = z.string().regex(/^[a-f0-9]{64}$/);
const snapshotId = z.string().regex(/^[a-f0-9]{24}$/);
export const snapshotSchema = z.object({ id: snapshotId, count: z.int().positive() });
const indexSchema = z.object({
  version: z.literal(1),
  page: partHash,
  parts: z.array(z.object({ chunk: partHash, count: z.int().positive() })).min(1)
});

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
function directory(taskRoot: string) {
  return join(taskRoot, "sessions", "main", "browser-pages");
}
function partPath(taskRoot: string, chunk: string) {
  return join(directory(taskRoot), "parts", partHash.parse(chunk) + ".txt");
}
function indexPath(taskRoot: string, id: string) {
  return join(directory(taskRoot), "index", snapshotId.parse(id) + ".json");
}

export async function hasBrowserSnapshots(taskRoot: string) {
  const files = await readdir(join(directory(taskRoot), "index")).catch(whenMissing([]));
  return files.some((name) => /^[a-f0-9]{24}\.json$/.test(name));
}

// A part may be retried on a new native port. The hash is scoped to this Task,
// and only a complete, verified index makes the page readable by Maestro.
export async function saveBrowserPart(taskRoot: string, text: string) {
  const chunk = digest(text);
  await atomicWrite(partPath(taskRoot, chunk), text, { mode: 0o600 });
  return { chunk };
}

async function readPart(taskRoot: string, chunk: string) {
  const text = await readFile(partPath(taskRoot, chunk), "utf8").catch(whenMissing(undefined));
  if (!text || digest(text) !== chunk) throw new RequestInputError("网页内容不完整，请重新发送网页");
  return text;
}

// Preserve every character across range boundaries. The versioned index and
// this splitter determine stable passage numbers, including after a restart.
export function passages(text: string) {
  const pieces: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 600, text.length);
    const section = text.slice(start, end);
    const paragraph = section.indexOf("\n", 36);
    if (paragraph >= 0) end = start + paragraph + 1;
    else if (end < text.length) {
      const boundary = Math.max(...["。", "！", "？", ". ", " "].map((s) => section.lastIndexOf(s)));
      if (boundary > 240) end = start + boundary + 1;
      if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    }
    pieces.push(text.slice(start, end));
    start = end;
  }
  return pieces;
}

export async function saveBrowserSnapshot(taskRoot: string, page: object, chunks: string[]) {
  const parts = [];
  let count = 0;
  const preview = new Map<number, string>();
  let last = "";
  for (const chunk of chunks) {
    const pieces = passages(await readPart(taskRoot, chunk));
    parts.push({ chunk, count: pieces.length });
    for (const text of pieces) {
      count++;
      if (count === 1 || (preview.size < 5 && /^(?:#{1,6}\s|第.{1,12}[章节篇]|chapter\s+\d)/im.test(text)))
        preview.set(count, text);
      last = text;
    }
  }
  preview.set(count, last);
  const index = JSON.stringify({ version: 1, page: digest(JSON.stringify(page)), parts });
  const id = digest(index).slice(0, 24);
  await atomicWrite(indexPath(taskRoot, id), index, { mode: 0o600 });
  return {
    snapshot: { id, count },
    passages: [...preview].map(([number, text]) => ({ id: id + "-" + number, text }))
  };
}

async function readIndex(taskRoot: string, id: string) {
  const raw = await readFile(indexPath(taskRoot, id), "utf8").catch(whenMissing(undefined));
  if (!raw || digest(raw).slice(0, 24) !== id) throw new RequestInputError("当前会话中找不到这份网页快照");
  return indexSchema.parse(JSON.parse(raw));
}

export async function copyBrowserSnapshot(source: string, target: string, id: string) {
  const index = await readIndex(source, id);
  for (const { chunk } of index.parts) await saveBrowserPart(target, await readPart(source, chunk));
  await atomicWrite(indexPath(target, id), JSON.stringify(index), { mode: 0o600 });
}

const readOptions = z.object({
  id: snapshotId,
  start: z.int().positive().default(1),
  limit: z.int().min(1).max(40).default(24),
  query: z.string().trim().min(1).max(256).optional()
});

export async function readBrowserPage(taskRoot: string, options: z.input<typeof readOptions>) {
  const { id, start, limit, query } = readOptions.parse(options);
  const { parts } = await readIndex(taskRoot, id);
  const count = parts.reduce((total, part) => total + part.count, 0);
  const result: { id: string; text: string }[] = [];
  // Pi would archive a large result and give the model only a preview without
  // its cursor. Reserve the largest envelope and charge each serialized passage,
  // including escaped characters, before advancing to the next one.
  const envelope = { id, count, passages: [], range: { start, end: count }, nextStart: count };
  let remaining = LARGE_RESULT_CHARS - JSON.stringify(envelope).length;
  function response(nextStart?: number) {
    const last = result.at(-1);
    return {
      id,
      count,
      passages: result,
      ...(!query && last && { range: { start, end: start + result.length - 1 } }),
      ...(nextStart && { nextStart })
    };
  }
  const normalize = (text: string) => text.toLowerCase().replace(/\s/gu, " ");
  const needle = query && normalize(query);
  let number = 0;
  let emitted = start - 1;
  // Keep enough overlap to find a literal split across passages or uploads.
  const tail: { number: number; text: string; value: string }[] = [];
  let overlap = "";
  for (const part of parts) {
    if (number + part.count < start - (needle?.length ?? 0)) {
      number += part.count;
      continue;
    }
    const pieces = passages(await readPart(taskRoot, part.chunk));
    for (const text of pieces) {
      number++;
      const value = needle ? normalize(text) : "";
      tail.push({ number, text, value });
      const index = needle
        ? (overlap + value).indexOf(needle, Math.max(0, overlap.length - needle.length + 1))
        : 0;
      if (index >= 0) {
        let position = index;
        for (const entry of tail) {
          position -= entry.value.length;
          if (entry.number <= emitted || (needle && position >= 0)) continue;
          const passage = { id: id + "-" + entry.number, text: entry.text };
          const cost = JSON.stringify(passage).length + (result.length ? 1 : 0);
          if (result.length === limit || cost > remaining) return response(entry.number);
          remaining -= cost;
          result.push(passage);
          emitted = entry.number;
          if (!needle && result.length === limit) return response(number < count ? number + 1 : undefined);
        }
      }
      overlap += value;
      while (tail.length && overlap.length - tail[0].value.length >= (needle?.length ?? 0) - 1) {
        overlap = overlap.slice(tail.shift()!.value.length);
      }
    }
  }
  return response();
}
