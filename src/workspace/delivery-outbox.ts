import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { deliveryReceipt, type DeliveryReceipt } from "../domain/development-delivery.js";
import { ProjectDataInvalidError } from "../domain/project-ledger.js";

/**
 * The execution host's small, durable delivery outbox.
 *
 * A merge updates the target branch before the shared store records it. If the
 * shared service is unreachable at that moment, the real Git fact must not exist
 * only in memory: this file keeps the merged operation's identity and the
 * expected target until the merge row and its ledger/board delivery are
 * accepted. It is per project, written atomically, and read back on start and
 * on the next delivery read, so a restart retries instead of re-developing,
 * re-merging or asking Main to describe what happened. It holds only non-secret
 * identity and evidence (commits, branch, ids); no credential is copied here.
 */
export interface DeliveryIntent extends DeliveryReceipt {
  /** The shared project the operation belongs to. */
  projectId: string;
  /** The target the operation expected before publishing; reconciliation input. */
  expectedTarget?: string;
  /** The combined base it staged, kept for a readable retry. */
  combinedBase?: string;
  /** When this host published the target. */
  publishedAt: string;
  /** The last shared-write error, kept so the UI can show why sync is waiting. */
  error?: string;
  /** How many shared-write attempts this host made. */
  attempts?: number;
}

interface OutboxFile {
  version: 1;
  projectId: string;
  entries: DeliveryIntent[];
}

const MAX_ENTRIES = 200;
const FILE_VERSION = 1;

function projectKey(projectId: string): string {
  return createHash("sha256").update(projectId).digest("hex").slice(0, 32);
}

/**
 * Read one stored entry.
 *
 * A damaged file is preserved under a `.corrupt-<timestamp>` name instead of
 * being overwritten or silently discarded: the shared merged row remains the
 * primary recovery path, and the original bytes stay available for diagnosis.
 */
function intentOf(value: unknown, projectId: string): DeliveryIntent | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  try {
    const receipt = deliveryReceipt(input);
    if (typeof input.projectId !== "string" || input.projectId !== projectId) return undefined;
    return {
      ...receipt,
      projectId,
      expectedTarget:
        typeof input.expectedTarget === "string" && /^[0-9a-f]{7,64}$/.test(input.expectedTarget)
          ? input.expectedTarget
          : undefined,
      combinedBase:
        typeof input.combinedBase === "string" && /^[0-9a-f]{7,64}$/.test(input.combinedBase)
          ? input.combinedBase
          : undefined,
      publishedAt:
        typeof input.publishedAt === "string" && input.publishedAt.trim()
          ? input.publishedAt
          : new Date().toISOString(),
      ...(typeof input.error === "string" && input.error.trim() ? { error: input.error.slice(0, 2000) } : {}),
      ...(Number.isSafeInteger(input.attempts) && Number(input.attempts) >= 0
        ? { attempts: Number(input.attempts) }
        : {})
    };
  } catch (error) {
    // One invalid entry is dropped; the rest of the file still syncs.
    if (error instanceof ProjectDataInvalidError) return undefined;
    throw error;
  }
}

export class DeliveryOutbox {
  constructor(private readonly root: string) {}

  private pathFor(projectId: string): string {
    return join(this.root, `${projectKey(projectId)}.json`);
  }

  /** Projects with a local pending fact, so a restart can resume without a request. */
  async projects(): Promise<string[]> {
    let files: string[];
    try {
      files = await readdir(this.root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const projects = new Set<string>();
    for (const file of files.filter((name) => name.endsWith(".json"))) {
      try {
        const parsed = JSON.parse(await readFile(join(this.root, file), "utf8")) as unknown;
        const { projectId, entries } = (parsed ?? {}) as Partial<OutboxFile>;
        // remove() leaves an empty marker behind, and nothing in it is pending.
        if (Array.isArray(entries) && !entries.length) continue;
        if (typeof projectId === "string" && projectId) projects.add(projectId);
      } catch (error) {
        // A file removed meanwhile has nothing pending; a damaged one is
        // preserved and reported by list(), which cannot be reached by project
        // ID from here. Either way one file must not hold back every project.
        if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") continue;
        console.error(
          `[formicand] 交付待同步记录无法读取，本轮跳过 ${join(this.root, file)}：${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    return [...projects];
  }

  async list(projectId: string): Promise<DeliveryIntent[]> {
    if (!projectId) throw new ProjectDataInvalidError("交付待同步记录需要项目 ID");
    let raw: string;
    try {
      raw = await readFile(this.pathFor(projectId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      await this.preserve(projectId);
      return [];
    }
    const file = parsed as Partial<OutboxFile>;
    if (
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- 文件内容来自 JSON.parse，顶层可能是 null 或非对象
      !file ||
      typeof file !== "object" ||
      file.version !== FILE_VERSION ||
      file.projectId !== projectId ||
      !Array.isArray(file.entries)
    ) {
      await this.preserve(projectId);
      return [];
    }
    return file.entries
      .map((entry) => intentOf(entry, projectId))
      .filter((entry): entry is DeliveryIntent => Boolean(entry));
  }

  async put(intent: DeliveryIntent): Promise<void> {
    const projectId = intent.projectId;
    const entries = await this.list(projectId);
    const next = entries.filter((entry) => entry.mergeId !== intent.mergeId);
    next.push(intent);
    await this.write(projectId, next.slice(-MAX_ENTRIES));
  }

  /** Keep a failed synchronization readable on the local fact; retry clears it. */
  async fail(projectId: string, mergeId: string, message: string): Promise<void> {
    const entries = await this.list(projectId);
    const index = entries.findIndex((entry) => entry.mergeId === mergeId);
    if (index < 0) return;
    const entry = entries[index];
    entries[index] = {
      ...entry,
      error: message.slice(0, 2000),
      attempts: (entry.attempts ?? 0) + 1
    };
    await this.write(projectId, entries);
  }

  async remove(projectId: string, mergeId: string): Promise<void> {
    const entries = await this.list(projectId);
    const next = entries.filter((entry) => entry.mergeId !== mergeId);
    if (next.length === entries.length) return;
    await this.write(projectId, next);
  }

  /** Drop a deleted project's pending deliveries: there is no ledger left to write them to. */
  async discard(projectId: string): Promise<void> {
    await rm(this.pathFor(projectId), { force: true });
  }

  private async write(projectId: string, entries: DeliveryIntent[]): Promise<void> {
    const path = this.pathFor(projectId);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    if (!entries.length) {
      // Keep the directory; an empty file is a readable marker, not a record.
      await writeFile(
        path,
        `${JSON.stringify({ version: FILE_VERSION, projectId, entries: [] }, null, 2)}\n`,
        {
          mode: 0o600
        }
      );
      return;
    }
    const file: OutboxFile = { version: FILE_VERSION, projectId, entries };
    const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(temporary, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  }

  /** Set a damaged file aside so the next write starts clean, and say where it went. */
  private async preserve(projectId: string): Promise<void> {
    const path = this.pathFor(projectId);
    const kept = `${path}.corrupt-${Date.now()}`;
    try {
      await rename(path, kept);
    } catch (error) {
      // Another reader set the same file aside first.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      // The next write replaces the damaged file; say so, since its bytes go with it.
      console.error(
        `[formicand] 交付待同步记录已损坏，另存失败，下次写入会覆盖 ${path}：${error instanceof Error ? error.message : String(error)}`
      );
      return;
    }
    console.error(`[formicand] 交付待同步记录已损坏，已另存为 ${kept}`);
  }
}
