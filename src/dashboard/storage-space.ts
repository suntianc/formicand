import { execFile, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { statfs } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { TaskRecord } from "../domain/types.js";
import { utilityCommand } from "../platform/utility-command.js";
import { stripReferencesBlock } from "../runtime/composer-references.js";
import type { DiskAnswer, DiskRequest } from "../workspace/disk-usage-process.js";
import type { DataUsage, FolderUsage } from "../workspace/disk-usage.js";
import { setScratchAside, unsavedCheckouts, type UnsavedCheckouts } from "../workspace/task-scratch.js";
import { HttpError } from "./http.js";

/**
 * Settings → Storage: what the data home takes, and clearing the files the
 * Agents of one conversation made for themselves. Nothing is cleared unless
 * its owner asks for that conversation.
 */
export interface StorageSession {
  taskId: string;
  title: string;
  projectName?: string;
  updatedAt: string;
  archived: boolean;
  /** Absent until the first count is in. */
  bytes?: number;
  state: "idle" | "working" | "clearing";
  /** Why the last clearing left something behind: folders in use by another program, or an error. */
  left?: { held: number } | { error: string };
}

export interface StorageOverview {
  /** Free space on the disk that holds the data home. */
  freeBytes: number;
  /** Absent until the first count is in. The parts add up to what the data takes. */
  usage?: { work: number; conversations: number; cache: number; other: number };
  measuring: boolean;
  error?: string;
  sessions: StorageSession[];
}

export interface StorageCheck extends UnsavedCheckouts {
  bytes: number;
}

interface StoragePorts {
  home: string;
  workspaceRoot: string;
  /** Every stored conversation, those of removed projects included. */
  conversations(): Promise<{ task: TaskRecord; projectName?: string }[]>;
  working(task: TaskRecord): Promise<boolean>;
  /** Runs `action` while nothing works in the conversation and nothing can start, or refuses. */
  whileIdle<T>(taskId: string, action: () => Promise<T>): Promise<T>;
}

const run = promisify(execFile);
const PROCESS = fileURLToPath(new URL("../workspace/disk-usage-process.js", import.meta.url));
/** Opening the page again within this time shows the same count. */
const FRESH_MS = 30_000;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createStorageSpace(ports: StoragePorts) {
  const stopping = new AbortController();
  const processes = new Set<ChildProcess>();
  let usage: DataUsage | undefined;
  let countedAt = 0;
  let counting: Promise<void> | undefined;
  let countError: string | undefined;
  /** What conversations cleared since the count under way began have left. */
  const recounted = new Map<string, number>();
  const clearing = new Set<string>();
  const failures = new Map<string, NonNullable<StorageSession["left"]>>();

  async function disk(request: DiskRequest, { background = false } = {}): Promise<unknown> {
    const args = [PROCESS, JSON.stringify(request)];
    const [command, argv] = background ? utilityCommand(process.execPath, args) : [process.execPath, args];
    const running = run(command, argv, {
      signal: stopping.signal,
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true
    });
    // One that never started does not close.
    if (running.child.pid !== undefined) {
      processes.add(running.child);
      running.child.once("close", () => processes.delete(running.child));
    }
    const { stdout } = await running.catch((error: unknown) => {
      // The error names the whole command line; the page only says what happened.
      throw new Error("读取磁盘的进程意外退出", { cause: error });
    });
    const answer = JSON.parse(stdout) as DiskAnswer;
    if ("error" in answer) throw new Error(answer.error);
    return answer.result;
  }

  async function count() {
    recounted.clear();
    const { home, workspaceRoot } = ports;
    const counted = (await disk({ home, workspaceRoot }, { background: true })) as DataUsage;
    usage = { ...counted, scratch: { ...counted.scratch, ...Object.fromEntries(recounted) } };
    countedAt = Date.now();
  }

  function startCount() {
    countError = undefined;
    counting ??= count()
      .catch((error: unknown) => {
        if (stopping.signal.aborted) return;
        countError = messageOf(error);
        console.error("[formicand] 统计存储空间失败", error);
      })
      .finally(() => {
        counting = undefined;
      });
  }

  async function find(taskId: string) {
    if (!(await ports.conversations()).some(({ task }) => task.taskId === taskId))
      throw new HttpError(404, "找不到这个会话，请重新打开这一页");
    return join(ports.workspaceRoot, taskId);
  }

  async function inspect(folder: string, { sizes }: { sizes: boolean }) {
    const { bytes, repositories } = (await disk({ task: folder, sizes })) as FolderUsage;
    return { bytes, repositories, ...(await unsavedCheckouts(folder, repositories)) };
  }

  async function remove(taskId: string, folder: string, removed: string, held: number) {
    try {
      await disk({ remove: removed }, { background: true });
      if (held) failures.set(taskId, { held });
    } catch (error) {
      if (stopping.signal.aborted) return;
      failures.set(taskId, { error: messageOf(error) });
      console.error(`[formicand] 清理会话 ${taskId} 的工作文件失败`, error);
    }
    try {
      const { bytes } = (await disk({ task: folder, sizes: true })) as FolderUsage;
      recounted.set(taskId, bytes);
      if (usage) usage.scratch[taskId] = bytes;
      if (!bytes) failures.delete(taskId);
    } catch (error) {
      if (stopping.signal.aborted) return;
      // The next count shows it.
      countedAt = 0;
      console.error(`[formicand] 重新统计会话 ${taskId} 失败`, error);
    }
  }

  return {
    /** What is known now; `count` also starts a new count when the last one is not recent. */
    async read({ count: fresh = false } = {}): Promise<StorageOverview> {
      if (fresh && Date.now() - countedAt > FRESH_MS) startCount();
      const [conversations, volume] = await Promise.all([ports.conversations(), statfs(ports.home)]);
      const working = await Promise.all(conversations.map(({ task }) => ports.working(task)));
      // No waiting from here on: a clearing or a count that ends meanwhile would change the sums.
      let work = 0;
      const sessions = conversations.map(({ task, projectName }, index): StorageSession => {
        const { taskId } = task;
        const bytes = usage && (usage.scratch[taskId] ?? 0);
        work += bytes ?? 0;
        const left = failures.get(taskId);
        return {
          taskId,
          title: (task.title ?? stripReferencesBlock(task.goal ?? "").trim()).split("\n")[0].slice(0, 200),
          ...(projectName ? { projectName } : {}),
          updatedAt: task.updatedAt,
          archived: task.archived === true,
          ...(bytes === undefined ? {} : { bytes }),
          state: clearing.has(taskId) ? "clearing" : working[index] ? "working" : "idle",
          ...(left ? { left } : {})
        };
      });
      return {
        freeBytes: volume.bavail * volume.bsize,
        ...(usage
          ? {
              usage: {
                work,
                conversations: usage.conversations,
                cache: usage.cache,
                // A folder whose conversation is gone is not listed.
                other:
                  usage.other + Object.values(usage.scratch).reduce((sum, bytes) => sum + bytes, 0) - work
              }
            }
          : {}),
        measuring: counting !== undefined,
        ...(countError ? { error: countError } : {}),
        sessions
      };
    },

    /** What clearing this conversation deletes, for the question that asks. */
    async check(taskId: string): Promise<StorageCheck> {
      const { bytes, unsaved, unchecked } = await inspect(await find(taskId), { sizes: true });
      return { bytes, unsaved, unchecked };
    },

    /**
     * Clear what the owner agreed to. Answers once the files are out of the
     * Agents' reach; deleting them goes on. `agreed` is what the question
     * said, so work saved nowhere else is never deleted unannounced.
     */
    async clear(taskId: string, agreed: UnsavedCheckouts): Promise<void> {
      const folder = await find(taskId);
      if (clearing.has(taskId)) throw new HttpError(409, "正在清理这个会话");
      clearing.add(taskId);
      let deleting: Promise<void> | undefined;
      try {
        const { removed, held } = await ports.whileIdle(taskId, async () => {
          const now = await inspect(folder, { sizes: false });
          if (now.unsaved > agreed.unsaved || now.unchecked > agreed.unchecked)
            throw new HttpError(409, "这个会话的文件刚有变化，请重新点「清理」确认");
          return setScratchAside(folder, now.repositories);
        });
        failures.delete(taskId);
        deleting = remove(taskId, folder, removed, held);
      } finally {
        if (!deleting) clearing.delete(taskId);
      }
      void deleting.finally(() => clearing.delete(taskId));
    },

    /** End the processes that count or delete. What was being deleted is listed again next time. */
    async stop() {
      stopping.abort();
      await Promise.all([...processes].map((child) => once(child, "close")));
    }
  };
}

export type StorageSpace = ReturnType<typeof createStorageSpace>;
