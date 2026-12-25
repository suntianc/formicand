// Read-only evidence from our own session, adapted from T3 Code 450315e7
// AntigravityProfilePaths.ts, AntigravityTurnOutcome.ts, AntigravityConfig.ts
// and AntigravityPromptFailure.ts (MIT). Never follow a path from a tool.
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { AgyFailure } from "./errors.js";

export async function managed(root: string, parts: string[], directory = false) {
  let path = root;
  for (let i = 0; i <= parts.length; i++) {
    if (i) {
      const part = parts[i - 1];
      if (!/^[a-z0-9_.-]+$/i.test(part) || part === "." || part.includes(".."))
        throw new AgyFailure("session");
      path = join(path, part);
    }
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info) return;
    if (directory || i < parts.length ? !info.isDirectory() : !info.isFile() || info.nlink > 1)
      throw new AgyFailure("session");
    if (i === parts.length) return { path, size: info.size };
  }
}
// Keep byte offsets even if a write splits a UTF-8 character. For transcripts
// read forward in blocks, never skip a start/finish record in a large burst.
export async function readBlock(root: string, parts: string[], offset: number | "tail", limit: number) {
  const file = await managed(root, parts);
  if (!file) return;
  const start = offset === "tail" ? Math.max(0, file.size - limit) : offset;
  if (file.size <= start) return;
  const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes = Buffer.alloc(Math.min(file.size - start, limit));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, start);
    const end = start + bytesRead;
    return { bytes: bytes.subarray(0, bytesRead), end, more: end < file.size };
  } finally {
    await handle.close();
  }
}

export async function boundedText(root: string, parts: string[], limit = 1024 * 1024) {
  return (await readBlock(root, parts, "tail", limit))?.bytes.toString("utf8") ?? "";
}

function protoFields(bytes: Uint8Array): ReadonlyArray<readonly [number, Uint8Array]> {
  const fields: Array<readonly [number, Uint8Array]> = [];
  let offset = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; shift < 64; shift += 7) {
      if (offset >= bytes.length) throw new Error("Truncated varint");
      const byte = bytes[offset++];
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw new Error("Overlong varint");
  };
  while (offset < bytes.length) {
    const key = varint();
    const wire = key % 8;
    const field = Math.floor(key / 8);
    if (wire === 0) varint();
    else if (wire === 1) offset += 8;
    else if (wire === 5) offset += 4;
    else if (wire === 2) {
      const length = varint();
      if (offset + length > bytes.length) throw new Error("Truncated field");
      fields.push([field, bytes.subarray(offset, offset + length)]);
      offset += length;
    } else throw new Error("Unsupported wire type");
  }
  if (offset > bytes.length) throw new Error("Truncated field");
  return fields;
}

// A DONE planner step that still contains tool calls is not the final reply.
function finalPlanner(payload: Uint8Array) {
  try {
    const planner = protoFields(payload).find(([field]) => field === 20)?.[1];
    if (planner) return !protoFields(planner).some(([field]) => field === 7);
  } catch (error) {
    if (error instanceof Error && /^(Truncated|Overlong|Unsupported)/.test(error.message)) return;
    throw error;
  }
}

export async function nativeStep(root: string, id: string, after?: number) {
  const db = await managed(root, ["conversations", id + ".db"]);
  if (!db?.size) return;
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(db.path, { readOnly: true });
  try {
    database.exec("PRAGMA busy_timeout = 100");
    const columns = database
      .prepare("SELECT name FROM pragma_table_info('steps')")
      .all()
      .map((row) => row.name);
    if (!columns.includes("idx")) return;
    const idx = database.prepare("SELECT MAX(idx) AS idx FROM steps").get()?.idx;
    if (typeof idx !== "number") return;
    if (
      after === undefined ||
      idx <= after ||
      !columns.includes("step_type") ||
      !columns.includes("step_payload")
    )
      return { idx };
    const status = columns.includes("status") ? "status" : "NULL";
    const format = columns.includes("step_format") ? "step_format" : "NULL";
    const row = database
      .prepare(
        "SELECT step_type AS type, " +
          status +
          " AS status, " +
          format +
          " AS format, " +
          "CASE WHEN step_type=17 THEN substr(step_payload,1,16384) WHEN step_type=15 AND length(step_payload)<=1048576 THEN step_payload END AS payload FROM steps WHERE idx=?"
      )
      .get(idx);
    if (!row) return { idx };
    const payload = row.payload;
    if (row.type === 17) {
      const error = payload instanceof Uint8Array ? new TextDecoder().decode(payload) : String(payload ?? "");
      return { idx, error };
    }
    if (row.type !== 15 || row.status !== 3) return { idx };
    const complete =
      row.format === null
        ? true
        : row.format === 0 && payload instanceof Uint8Array
          ? finalPlanner(payload)
          : undefined;
    return { idx, final: complete === true, pending: complete === false };
  } finally {
    database.close();
  }
}
