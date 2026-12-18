import { join } from "node:path";
import { readdir, readFile, rm } from "node:fs/promises";
import { atomicWrite } from "../storage/atomic-file.js";
import { matchProcessIdentity, readProcessIdentity, type ProcessIdentity } from "./process-identity.js";

/**
 * A result the backend still owes a Task's Main.
 *
 * Merge checks run in the backend after the tool that started them has
 * returned; their outcome arrives later as an Inbox notice. Until it does, a
 * turn can end with nothing queued, which looks exactly like a finished Task.
 * The backend records each owed result before the tool returns and removes it
 * once the notice is durable, so the completion gate can tell "quiet" from
 * "done". The record names the backend process that owes it: one that has
 * exited will never deliver, and its record no longer holds the Task open.
 */
interface OwedNotice {
  /** What the notice will report, for a person reading the directory. */
  subject: string;
  owedAt: string;
  owner: ProcessIdentity;
}

const NOTICE_KEY = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

function owedDirectory(workspaceRoot: string, taskId: string): string {
  return join(workspaceRoot, taskId, "agents", "main", "owed-notices");
}

let backend: Promise<ProcessIdentity | undefined> | undefined;

/** Record an owed notice. The returned function removes it once the notice is delivered. */
export async function oweNotice(
  workspaceRoot: string,
  taskId: string,
  key: string,
  subject: string
): Promise<() => Promise<void>> {
  if (!NOTICE_KEY.test(key)) throw new Error(`无效的待送达通知标识：${key}`);
  backend ??= readProcessIdentity(process.pid);
  const identity = await backend;
  if (!identity) backend = undefined;
  // Without a start time the record falls back to the pid alone, which
  // still tells a running backend from one that has exited.
  const owner = identity ?? { pid: process.pid, startedAt: "" };
  const path = join(owedDirectory(workspaceRoot, taskId), `${key}.json`);
  const record: OwedNotice = { subject, owedAt: new Date().toISOString(), owner };
  await atomicWrite(path, `${JSON.stringify(record, null, 2)}\n`);
  return () => rm(path, { force: true });
}

/** How many notices a live backend still owes this Task. */
export async function countOwedNotices(workspaceRoot: string, taskId: string): Promise<number> {
  const directory = owedDirectory(workspaceRoot, taskId);
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  let owed = 0;
  for (const name of names.filter((entry) => entry.endsWith(".json"))) {
    const owner = await readOwner(join(directory, name));
    // A record the owner removed in the meantime, or one too damaged to name
    // an owner, holds nothing open.
    if (!owner) continue;
    // An owner whose start time cannot be read right now may still deliver.
    if ((await matchProcessIdentity(owner)) !== false) owed += 1;
    else await rm(join(directory, name), { force: true });
  }
  return owed;
}

async function readOwner(path: string): Promise<ProcessIdentity | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const owner = (value as Partial<OwedNotice> | null)?.owner;
  return typeof owner?.pid === "number" && typeof owner.startedAt === "string"
    ? { pid: owner.pid, startedAt: owner.startedAt }
    : undefined;
}
