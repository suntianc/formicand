import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import * as files from "../kit/memory/memory-store.js";
import { MemoryError, type MemoryInput, type MemoryRecord } from "../kit/memory/memory-store.js";
import { atomicWrite } from "../storage/atomic-file.js";

/**
 * Main's memory across sessions.
 *
 * Two scopes: `user` follows the person across projects, `project` belongs to
 * one project. Both live in Formicand's data home, never in the user's
 * repository; the files themselves are the kit's memory store.
 */
export type MemoryTarget = { scope: "user" } | { scope: "project"; projectId: string };

const PROJECT_ID = /^[A-Za-z0-9._-]{1,200}$/;
const SETTINGS = "settings.json";

export function memoryDirectory(home: string, target: MemoryTarget): string {
  if (target.scope === "user") return join(home, "memory", "user");
  if (!PROJECT_ID.test(target.projectId)) throw new MemoryError("项目 ID 不合法", "memory_project_invalid");
  return join(home, "memory", "projects", target.projectId);
}

export async function listMemories(home: string, target: MemoryTarget) {
  return files.listMemories(memoryDirectory(home, target));
}

export async function readMemory(home: string, target: MemoryTarget, name: string) {
  return files.readMemory(memoryDirectory(home, target), name);
}

export async function writeMemory(
  home: string,
  target: MemoryTarget,
  input: MemoryInput,
  options: { previousName?: string; now?: Date } = {}
): Promise<MemoryRecord> {
  return files.writeMemory(memoryDirectory(home, target), input, { ...options, write: atomicWrite });
}

export async function deleteMemory(home: string, target: MemoryTarget, name: string) {
  return files.deleteMemory(memoryDirectory(home, target), name);
}

/** A project's memory is on unless the user switched it off. */
export async function projectMemoryEnabled(home: string, projectId: string): Promise<boolean> {
  const file = join(memoryDirectory(home, { scope: "project", projectId }), SETTINGS);
  try {
    return (JSON.parse(await readFile(file, "utf8")) as { enabled?: unknown }).enabled !== false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

export async function setProjectMemoryEnabled(
  home: string,
  projectId: string,
  enabled: boolean
): Promise<void> {
  const directory = memoryDirectory(home, { scope: "project", projectId });
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await atomicWrite(join(directory, SETTINGS), `${JSON.stringify({ enabled }, null, 2)}\n`, { mode: 0o600 });
}
