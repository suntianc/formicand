import { constants } from "node:buffer";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWrite } from "../storage/atomic-file.js";
import { writeJsonSnapshot } from "../storage/snapshot-file.js";
import { withFileLock } from "../storage/file-lock.js";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { latestWindow, windowDetails } from "../kit/session/context-handoff.js";

/**
 * The current Task state Main's runtime adds as a text block to the newest
 * message of each model request. It is never recorded, so it is no part of
 * the conversation when two requests are compared.
 */
export const MAIN_RUNTIME_CONTEXT_OPEN = "<formicand_main_context>\n";
export const MAIN_RUNTIME_CONTEXT_CLOSE = "\n</formicand_main_context>";

export function isMainRuntimeContextText(text: string): boolean {
  return text.startsWith(MAIN_RUNTIME_CONTEXT_OPEN) && text.endsWith(MAIN_RUNTIME_CONTEXT_CLOSE);
}

export interface MainContextState {
  version: 1;
  contextEpoch: number;
  lastClearReason?: string;
  lastClearAt?: string;
  messagesSavedAt?: string;
  runtimeGoal?: string;
  runtimePhase?: "active" | "waiting" | "completed" | "failed";
  runtimePendingDelegations?: number;
  runtimeRouting?: { strategy: string; reason?: string; updatedAt: string };
  runtimeLastEvent?: { type: string; summary?: string; updatedAt: string };
}

export interface MainRuntimeStatePatch {
  runtimeGoal?: string;
  runtimePhase?: MainContextState["runtimePhase"];
  runtimePendingDelegations?: number;
  runtimeRouting?: { strategy: string; reason?: string; updatedAt?: string };
  runtimeLastEvent?: { type: string; summary?: string; updatedAt?: string };
}

export interface MainContextPaths {
  directory: string;
  messages: string;
  state: string;
}

export function mainContextPaths(workspaceRoot: string, taskId: string): MainContextPaths {
  const directory = join(workspaceRoot, taskId, "agents", "main", "context");
  return {
    directory,
    messages: join(directory, "messages.json"),
    state: join(directory, "state.json")
  };
}

export async function ensureMainContext(paths: MainContextPaths): Promise<void> {
  await mkdir(paths.directory, { recursive: true });
  await ensureFile(paths.messages, "[]\n");
  await ensureFile(paths.state, `${JSON.stringify(emptyMainContextState(), null, 2)}\n`);
}

export function emptyMainContextState(): MainContextState {
  return { version: 1, contextEpoch: 0 };
}

export async function readMainContextState(paths: MainContextPaths): Promise<MainContextState> {
  try {
    const value = JSON.parse(await readFile(paths.state, "utf8")) as Partial<MainContextState>;
    if (value.version !== 1) return emptyMainContextState();
    return {
      version: 1,
      contextEpoch: Number.isFinite(value.contextEpoch) ? Math.max(0, value.contextEpoch as number) : 0,
      lastClearReason: typeof value.lastClearReason === "string" ? value.lastClearReason : undefined,
      lastClearAt: typeof value.lastClearAt === "string" ? value.lastClearAt : undefined,
      messagesSavedAt: typeof value.messagesSavedAt === "string" ? value.messagesSavedAt : undefined,
      runtimeGoal: typeof value.runtimeGoal === "string" ? value.runtimeGoal : undefined,
      runtimePhase:
        value.runtimePhase === "active" ||
        value.runtimePhase === "waiting" ||
        value.runtimePhase === "completed" ||
        value.runtimePhase === "failed"
          ? value.runtimePhase
          : undefined,
      runtimePendingDelegations: Number.isFinite(value.runtimePendingDelegations)
        ? Math.max(0, value.runtimePendingDelegations as number)
        : undefined,
      runtimeRouting:
        value.runtimeRouting && typeof value.runtimeRouting === "object" ? value.runtimeRouting : undefined,
      runtimeLastEvent:
        value.runtimeLastEvent && typeof value.runtimeLastEvent === "object"
          ? value.runtimeLastEvent
          : undefined
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyMainContextState();
    throw error;
  }
}

/** Update only the small machine-owned runtime fields of Main state. */
export async function updateMainContextRuntime(
  paths: MainContextPaths,
  patch: MainRuntimeStatePatch
): Promise<MainContextState> {
  await ensureMainContext(paths);
  return withFileLock(paths.state, async () => {
    const current = await readMainContextState(paths);
    const next: MainContextState = {
      ...current,
      runtimeGoal: patch.runtimeGoal ?? current.runtimeGoal,
      runtimePhase: patch.runtimePhase ?? current.runtimePhase,
      runtimePendingDelegations: patch.runtimePendingDelegations ?? current.runtimePendingDelegations,
      runtimeRouting: patch.runtimeRouting
        ? { ...patch.runtimeRouting, updatedAt: patch.runtimeRouting.updatedAt ?? new Date().toISOString() }
        : current.runtimeRouting,
      runtimeLastEvent: patch.runtimeLastEvent
        ? {
            ...patch.runtimeLastEvent,
            updatedAt: patch.runtimeLastEvent.updatedAt ?? new Date().toISOString()
          }
        : current.runtimeLastEvent
    };
    await atomicWrite(paths.state, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  });
}

// Keep the same compact JSON array and trailing newline. Serializing the whole
// branch at once widens every base64 image to UTF-16 when any entry contains CJK.
function* snapshotChunks(entries: readonly unknown[]) {
  const batchSize = 64 * 1024;
  let chunk = "[";
  let length = 2;
  for (const [index, entry] of entries.entries()) {
    if (index) chunk += ",";
    const json = JSON.stringify(entry) || "null";
    length += json.length + 1;
    // Recovery and message edits read a snapshot back as one string. Fail as serializing the whole
    // array would, so the previous snapshot stays instead of one they cannot read.
    if (length > constants.MAX_STRING_LENGTH)
      throw new RangeError("The session snapshot exceeds the maximum string length");
    if (chunk.length + json.length > batchSize) {
      yield Buffer.from(chunk);
      chunk = "";
    }
    // Avoid flattening an image into a second large string just to add a comma.
    if (json.length > batchSize) yield Buffer.from(json);
    else chunk += json;
  }
  yield Buffer.from(`${chunk}]\n`);
}

export async function persistMainContext(
  paths: MainContextPaths,
  entries: unknown,
  patch: Partial<MainContextState> = {}
): Promise<MainContextState> {
  await ensureMainContext(paths);
  return withFileLock(paths.state, async () => {
    const state = await readMainContextState(paths);
    const next: MainContextState = {
      ...state,
      ...patch,
      version: 1,
      messagesSavedAt: new Date().toISOString()
    };
    await writeJsonSnapshot(
      paths.messages,
      Array.isArray(entries) ? snapshotChunks(entries) : `${JSON.stringify(entries)}\n`
    );
    await atomicWrite(paths.state, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  });
}

export function persistMainSessionContext(
  paths: MainContextPaths,
  entries: SessionEntry[],
  patch: Partial<MainContextState> = {}
) {
  const latest = latestWindow(entries);
  return persistMainContext(paths, entries, {
    ...patch,
    contextEpoch: entries.filter((entry) => entry.type === "compaction").length,
    lastClearAt: latest?.timestamp,
    lastClearReason: windowDetails(latest?.details)?.reason
  });
}

async function ensureFile(path: string, initial: string): Promise<void> {
  try {
    await writeFile(path, initial, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}
