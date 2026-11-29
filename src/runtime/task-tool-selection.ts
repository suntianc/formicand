import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { atomicWrite } from "../storage/atomic-file.js";
import { withFileLock } from "../storage/file-lock.js";

const filename = "tool-capabilities.json";

async function readGroups(path: string): Promise<string[] | undefined> {
  try {
    const record = JSON.parse(await readFile(path, "utf8")) as { groups?: unknown } | null;
    return Array.isArray(record?.groups)
      ? record.groups.filter((group): group is string => typeof group === "string")
      : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

async function legacyGroups(taskDirectory: string): Promise<string[]> {
  const runs = join(taskDirectory, "runs");
  const entries = await readdir(runs, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const groups = new Set<string>();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    for (const group of (await readGroups(join(runs, entry.name, filename))) ?? []) groups.add(group);
  }
  return [...groups];
}

/** Tool selection is additive within a Task. Permissions are checked separately on every refresh. */
export async function selectTaskToolGroups(
  taskDirectory: string,
  additions: readonly string[]
): Promise<string[]> {
  const path = join(taskDirectory, "sessions", "main", filename);
  const saved = await readGroups(path);
  if (saved && additions.every((group) => saved.includes(group))) return saved;

  return withFileLock(path, async () => {
    const current = await readGroups(path);
    const selected = new Set(current ?? (await legacyGroups(taskDirectory)));
    for (const group of additions) selected.add(group);
    const groups = [...selected];
    if (!current || current.length !== groups.length)
      await atomicWrite(path, JSON.stringify({ version: 1, groups }));
    return groups;
  });
}
