import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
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

/** Tool selection is additive within one work item. Permissions are checked separately on every refresh. */
export async function selectTaskToolGroups(
  taskDirectory: string,
  additions: readonly string[],
  workId?: string
): Promise<string[]> {
  const root = join(taskDirectory, "sessions", "main");
  const path = workId
    ? join(root, "tool-groups", createHash("sha256").update(workId).digest("hex") + ".json")
    : join(root, filename);
  const saved = await readGroups(path);
  if (!additions.length) return saved ?? [];
  if (saved && additions.every((group) => saved.includes(group))) return saved;

  return withFileLock(path, async () => {
    const current = await readGroups(path);
    const selected = new Set(current);
    for (const group of additions) selected.add(group);
    const groups = [...selected];
    if (!current || current.length !== groups.length)
      await atomicWrite(path, JSON.stringify({ version: 1, groups }));
    return groups;
  });
}
