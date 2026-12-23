import { readTemporaryWorkspace } from "./temporary-workspaces.js";
import { normalizeReasoningEffort } from "../kit/model/model-settings.js";
import { appendFile, mkdir, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { SqlTransaction } from "../storage/project-data/database.js";
import { withExistingLocalIndex, withLocalIndex } from "../storage/local-index.js";
import {
  id,
  now,
  transitionTask,
  type RunPause,
  type TaskCapabilities,
  type TaskCompletion,
  type TaskRecord,
  type TaskStatus
} from "../domain/types.js";
import { publishTaskArtifact, type Artifact } from "./artifact-store.js";

export type { Artifact } from "./artifact-store.js";

export type TaskMetadata = Pick<
  TaskRecord,
  | "goal"
  | "title"
  | "dispatchedBy"
  | "browserSession"
  | "model"
  | "constraints"
  | "successCriteria"
  | "projectId"
  | "temporaryWorkspaceRoot"
  | "projectDirectory"
> & {
  completion?: Partial<TaskCompletion>;
};
export type TaskPatch = Partial<
  Pick<
    TaskRecord,
    | "goal"
    | "title"
    | "slotKind"
    | "pinned"
    | "archived"
    | "model"
    | "mainSelection"
    | "browserSession"
    | "temporaryWorkspaceRoot"
    | "projectDirectory"
    | "projectId"
    | "constraints"
    | "successCriteria"
    | "capabilities"
    | "activeRunId"
    | "pause"
  >
> & { completion?: Partial<TaskCompletion> };

export interface TaskUpdateOptions {
  preserveUpdatedAt?: boolean;
}

export interface WorkspaceStore {
  createTask(taskId: string, metadata?: TaskMetadata): Promise<string>;
  createRun(taskId: string, runId: string): Promise<string>;
  readTask(taskId: string): Promise<TaskRecord>;
  listTasks(): Promise<TaskRecord[]>;
  deleteTask(taskId: string): Promise<void>;
  updateTask(taskId: string, patch: TaskPatch, options?: TaskUpdateOptions): Promise<TaskRecord>;
  transitionTask(
    taskId: string,
    status: TaskStatus,
    details?: { runId?: string; error?: string; reason?: string; completion?: Partial<TaskCompletion> }
  ): Promise<TaskRecord>;
  agentWorkDir(taskId: string, runId: string, agentId: string): string;
  prepareAgentWorkDir(taskId: string, runId: string, agentId: string): Promise<string>;
  publishArtifact(
    input: Omit<Artifact, "artifactId" | "sha256" | "size" | "createdAt"> & {
      content: string | Uint8Array;
    }
  ): Promise<Artifact>;
  publishArtifactFile(
    input: Omit<Artifact, "artifactId" | "sha256" | "size" | "createdAt">,
    sourcePath: string
  ): Promise<Artifact>;
}

function segment(value: string): string {
  if (!/^[a-zA-Z0-9._-]+$/.test(value)) throw new Error(`unsafe workspace segment: ${value}`);
  return value;
}

async function validateTemporaryRoot(
  value: Pick<TaskRecord, "temporaryWorkspaceRoot" | "projectDirectory" | "projectId">
) {
  if (value.temporaryWorkspaceRoot === undefined) return;
  if (
    typeof value.temporaryWorkspaceRoot !== "string" ||
    !isAbsolute(value.temporaryWorkspaceRoot) ||
    value.temporaryWorkspaceRoot.includes("\0")
  )
    throw new Error("invalid temporary workspace root");
  if (!(await readTemporaryWorkspace(value.temporaryWorkspaceRoot)))
    throw new Error("missing temporary workspace record");
  if (
    typeof value.projectDirectory !== "string" ||
    value.projectId ||
    resolve(value.projectDirectory) !== resolve(value.temporaryWorkspaceRoot)
  )
    throw new Error("temporary workspace cannot override project assignment");
}

export class TaskNotFound extends Error {}

export class LocalWorkspaceStore implements WorkspaceStore {
  constructor(private readonly root: string) {}

  async createTask(taskId: string, metadata: TaskMetadata = {}): Promise<string> {
    await validateTemporaryRoot(metadata);
    const path = this.taskPath(taskId);
    // One insert opens a Task. Its layout and context files are created before
    // the record, not repaired for a record that already exists.
    if (await this.find(taskId)) return path;
    await prepareTaskDirectory(path);
    await this.insert(taskId, metadata);
    return path;
  }

  /** Publish a newly allocated project Task only after its creation event is durable. */
  async createNewTask(taskId: string, metadata: TaskMetadata): Promise<void> {
    await validateTemporaryRoot(metadata);
    const path = this.taskPath(taskId);
    await mkdir(this.root, { recursive: true });
    // A fresh id owns its directory; an existing one is refused here.
    await mkdir(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") throw new Error(`task already exists: ${taskId}`);
      throw error;
    });
    try {
      await prepareTaskDirectory(path);
      if (!(await this.insert(taskId, metadata))) throw new Error(`task already exists: ${taskId}`);
    } catch (error) {
      await rm(path, { recursive: true, force: true });
      throw error;
    }
  }

  /** Insert the record and its creation event; false when another process opened the Task first. */
  private async insert(taskId: string, metadata: TaskMetadata): Promise<boolean> {
    const createdAt = now();
    const completion = normalizeCompletion(metadata.completion, "created");
    const record = {
      taskId,
      layoutVersion: 3,
      status: "created",
      version: 1,
      createdAt,
      updatedAt: createdAt,
      ...stored(metadata),
      completion
    };
    return withLocalIndex(
      this.root,
      async (index) => {
        const inserted = await index.execute("INSERT OR IGNORE INTO tasks (task_id, record) VALUES (?, ?)", [
          taskId,
          JSON.stringify(record)
        ]);
        if (!inserted) return false;
        await appendFile(
          join(this.taskPath(taskId), "task_events.jsonl"),
          `${JSON.stringify({ eventId: id("task-event"), type: "task.created", taskId, occurredAt: now(), payload: { goal: metadata.goal, completion } })}\n`,
          "utf8"
        );
        return true;
      },
      "write"
    );
  }

  async readTask(taskId: string): Promise<TaskRecord> {
    const task = await this.find(taskId);
    if (!task) throw new TaskNotFound(`unknown task: ${taskId}`);
    return task;
  }

  private async find(taskId: string): Promise<TaskRecord | undefined> {
    const rows = await withExistingLocalIndex(this.root, (index) => queryTasks(index, taskId));
    return rows?.length ? taskRecord(rows[0]) : undefined;
  }

  /** Include archived projects and avoid loading messages or skipping an unreadable task. */
  async projectTaskKeys() {
    return (
      (await withExistingLocalIndex(this.root, (index) =>
        index.query<{ taskId: string; projectId: string }>(
          "SELECT task_id AS taskId, json_extract(record, '$.projectId') AS projectId FROM tasks WHERE json_type(record, '$.projectId') = 'text'",
          []
        )
      )) ?? []
    );
  }

  /** Conversations, for the sidebar, newest first. */
  async listTasks(): Promise<TaskRecord[]> {
    const rows = (await withExistingLocalIndex(this.root, (index) => queryTasks(index))) ?? [];
    const tasks: TaskRecord[] = [];
    // A temporary workspace removed or damaged outside the app hides only its
    // own conversation; reading that conversation alone still reports why.
    for (const row of rows)
      try {
        tasks.push(await taskRecord(row));
      } catch (error) {
        console.warn(
          `会话 ${row.taskId} 无法读取，已从列表中略过：${error instanceof Error ? error.message : String(error)}`
        );
      }
    return tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async updateTask(taskId: string, patch: TaskPatch, options: TaskUpdateOptions = {}): Promise<TaskRecord> {
    return this.rewrite(taskId, async (current) => {
      const next: TaskRecord = {
        ...current,
        ...patch,
        completion: patch.completion
          ? normalizeCompletion({ ...current.completion, ...patch.completion }, current.status)
          : current.completion,
        updatedAt: options.preserveUpdatedAt ? current.updatedAt : now(),
        catalogOnlyVersion: Object.keys(patch).every((field) =>
          ["title", "pinned", "archived"].includes(field)
        )
          ? current.version + 1
          : undefined,
        version: current.version + 1
      };
      await validateTemporaryRoot(next);
      return {
        next,
        event: { type: "task.metadata_updated", taskId, fields: Object.keys(patch) }
      };
    });
  }

  async deleteTask(taskId: string): Promise<void> {
    await this.readTask(taskId);
    // The directory goes first, so a removal that fails part way leaves the
    // Task listed and the user can delete it again.
    await rm(this.taskPath(taskId), { recursive: true, force: true });
    await withLocalIndex(
      this.root,
      (index) => index.execute("DELETE FROM tasks WHERE task_id = ?", [taskId]),
      "write"
    );
  }

  async transitionTask(
    taskId: string,
    status: TaskStatus,
    details: { runId?: string; error?: string; reason?: string; completion?: Partial<TaskCompletion> } = {}
  ): Promise<TaskRecord> {
    return this.rewrite(taskId, async (current) => {
      const next = transitionTask(current, status);
      if (status === "running" && !details.completion) {
        // A new Main turn or a late callback reopens the task. Never carry a
        // previous finish signal into the next execution generation.
        next.completion = { policy: current.completion?.policy ?? "natural", signal: "none" };
      } else if (details.completion) {
        next.completion = {
          ...current.completion,
          policy: current.completion?.policy ?? "natural",
          signal: current.completion?.signal ?? "none",
          ...details.completion
        };
      }
      if (details.runId) next.activeRunId = details.runId;
      if (details.error) next.lastError = details.error;
      if (status === "running") next.completedAt = undefined;
      return {
        next,
        event: {
          type: "task.status_changed",
          taskId,
          status,
          previousStatus: current.status,
          runId: details.runId ?? current.activeRunId,
          reason: details.reason,
          error: details.error,
          completion: next.completion
        }
      };
    });
  }

  /**
   * Read, change and write one Task record in a single index transaction.
   *
   * The event is appended before the commit: a Task whose directory was
   * removed fails here and keeps its record. A commit that fails afterwards
   * leaves one event without its change; nothing replays the event log.
   */
  private async rewrite(
    taskId: string,
    change: (current: TaskRecord) => Promise<{ next: TaskRecord; event: Record<string, unknown> }>
  ): Promise<TaskRecord> {
    return withLocalIndex(
      this.root,
      async (index) => {
        const rows = await queryTasks(index, taskId);
        if (!rows.length) throw new TaskNotFound(`unknown task: ${taskId}`);
        const { next, event } = await change(await taskRecord(rows[0]));
        await index.execute("UPDATE tasks SET record = ? WHERE task_id = ?", [
          JSON.stringify(stored(next)),
          taskId
        ]);
        await appendFile(
          join(this.taskPath(taskId), "task_events.jsonl"),
          `${JSON.stringify({ eventId: id("task-event"), ...event, occurredAt: now() })}\n`,
          "utf8"
        );
        return next;
      },
      "write"
    );
  }

  async createRun(taskId: string, runId: string): Promise<string> {
    await this.createTask(taskId);
    await this.transitionTask(taskId, "running", { runId, reason: "run_started" });
    return this.ensureRunDirectory(taskId, runId);
  }

  /**
   * Create a Run's directories without claiming it as the Task's active Run.
   *
   * An auxiliary Run is a place to file events, not a generation of Main's work.
   * Claiming it would repoint activeRunId, and every reader that resolves Main's
   * Inbox through the Task would follow it to a directory Main never opens.
   */
  async ensureRunDirectory(taskId: string, runId: string): Promise<string> {
    const taskPath = await this.createTask(taskId);
    const runPath = join(taskPath, "runs", segment(runId));
    for (const agent of ["main", "coordinator"]) {
      await mkdir(join(runPath, "agents", agent), { recursive: true });
      await appendFile(join(runPath, "agents", agent, "inbox.jsonl"), "", "utf8");
    }
    await appendFile(join(runPath, "run_events.jsonl"), "", "utf8");
    try {
      await writeFile(
        join(runPath, "run.json"),
        `${JSON.stringify({ taskId, runId, createdAt: new Date().toISOString() }, null, 2)}\n`,
        { flag: "wx" }
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    return runPath;
  }

  agentWorkDir(taskId: string, _runId: string, agentId: string): string {
    const safeAgent = segment(agentId);
    const base =
      safeAgent === "main" || safeAgent === "coordinator"
        ? join(this.root, segment(taskId), "agents", safeAgent)
        : join(this.root, segment(taskId), "agents", "subagents", safeAgent);
    return resolve(base);
  }

  async prepareAgentWorkDir(taskId: string, runId: string, agentId: string): Promise<string> {
    const workDir = this.agentWorkDir(taskId, runId, agentId);
    await mkdir(workDir, { recursive: true });
    return workDir;
  }

  /** Explicitly publish a user file at its chosen path under Task/artifacts. */
  async publishArtifact(
    input: Omit<Artifact, "artifactId" | "sha256" | "size" | "createdAt"> & {
      content: string | Uint8Array;
    }
  ): Promise<Artifact> {
    return publishTaskArtifact({ ...input, workspaceRoot: this.root });
  }

  async publishArtifactFile(
    input: Omit<Artifact, "artifactId" | "sha256" | "size" | "createdAt">,
    sourcePath: string
  ): Promise<Artifact> {
    return publishTaskArtifact({ ...input, workspaceRoot: this.root, sourcePath });
  }

  private taskPath(taskId: string): string {
    return join(this.root, segment(taskId));
  }
}

/** A project Task's folder is read from the local index, never stored with the Task. */
function stored<T extends Pick<TaskRecord, "projectId" | "projectDirectory">>(
  task: T
): Omit<T, "projectDirectory"> {
  if (!task.projectId) return task;
  const { projectDirectory: _directory, ...rest } = task;
  return rest;
}

interface TaskRow {
  taskId: string;
  record: string;
  projectDirectory: string | null;
}

/** A project Task's folder comes from its project in the same index. */
function queryTasks(index: SqlTransaction, taskId?: string): Promise<TaskRow[]> {
  return index.query<TaskRow>(
    `SELECT t.task_id AS taskId, t.record, p.project_directory AS projectDirectory
       FROM tasks t LEFT JOIN projects p ON p.project_id = json_extract(t.record, '$.projectId')
     ${taskId === undefined ? "" : "WHERE t.task_id = ?"}`,
    taskId === undefined ? [] : [taskId]
  );
}

async function taskRecord(row: TaskRow): Promise<TaskRecord> {
  const value = JSON.parse(row.record) as Partial<TaskRecord> & { createdAt?: string };
  const createdAt = value.createdAt ?? new Date(0).toISOString();
  await validateTemporaryRoot(value);
  const projectId = typeof value.projectId === "string" ? value.projectId : undefined;
  return {
    taskId: row.taskId,
    layoutVersion: value.layoutVersion ?? 2,
    status: value.status ?? "created",
    goal: value.goal,
    title: typeof value.title === "string" ? value.title : undefined,
    ...(value.dispatchedBy === "queen" ? { dispatchedBy: value.dispatchedBy } : {}),
    ...(value.browserSession ? { browserSession: value.browserSession } : {}),
    ...(value.slotKind === "regular" || value.slotKind === "continuation"
      ? { slotKind: value.slotKind }
      : {}),
    catalogOnlyVersion: value.catalogOnlyVersion === value.version ? value.catalogOnlyVersion : undefined,
    pinned: value.pinned === true,
    archived: value.archived === true,
    model: value.model,
    ...(value.mainSelection
      ? {
          mainSelection: {
            profileId: value.mainSelection.profileId,
            thinkingLevel: normalizeReasoningEffort(
              value.mainSelection.thinkingLevel,
              "mainSelection.thinkingLevel"
            )
          }
        }
      : {}),
    temporaryWorkspaceRoot: value.temporaryWorkspaceRoot,
    projectId,
    projectDirectory: projectId
      ? (row.projectDirectory ?? undefined)
      : typeof value.projectDirectory === "string"
        ? value.projectDirectory
        : undefined,
    constraints: value.constraints,
    successCriteria: value.successCriteria,
    capabilities: normalizeCapabilities(value.capabilities),
    activeRunId: value.activeRunId,
    pause: normalizeRunPause(value.pause),
    lastError: value.lastError,
    createdAt,
    updatedAt: value.updatedAt ?? createdAt,
    completedAt: value.completedAt,
    completion: normalizeCompletion(value.completion, value.status),
    version: value.version ?? 1
  };
}

/** A Task's directories and empty Main context, created before its record. */
async function prepareTaskDirectory(path: string): Promise<void> {
  for (const directory of [
    "artifacts",
    join("agents", "main", "work"),
    join("agents", "main", "context"),
    join("agents", "coordinator"),
    join("agents", "subagents"),
    "sessions",
    "runs"
  ])
    await mkdir(join(path, directory), { recursive: true });
  for (const [file, content] of [
    ["messages.json", "[]\n"],
    ["state.json", `${JSON.stringify({ version: 1, contextEpoch: 0 }, null, 2)}\n`]
  ])
    try {
      await writeFile(join(path, "agents", "main", "context", file), content, { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
}

/**
 * Read a capability grant defensively.
 *
 * A grant widens what Agents may do, so an unreadable or partially written
 * record must narrow to the safe default rather than be trusted as written.
 * Absent capabilities mean the sandbox, which is what an ungranted Task gets.
 */
function normalizeCapabilities(value: unknown): TaskCapabilities | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Partial<TaskCapabilities>;
  const maxAttempts =
    Number.isFinite(candidate.maxAttempts) && (candidate.maxAttempts as number) > 0
      ? Math.floor(candidate.maxAttempts as number)
      : undefined;
  return {
    projectWrite: candidate.projectWrite === true,
    shell: candidate.shell === true,
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
    grantedBy: candidate.grantedBy === "operator" ? "operator" : "user",
    ...(typeof candidate.grantedAt === "string" ? { grantedAt: candidate.grantedAt } : {}),
    ...(typeof candidate.reason === "string" ? { reason: candidate.reason } : {})
  };
}

function normalizeRunPause(value: unknown): RunPause | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Partial<RunPause>;
  if (typeof candidate.requestedAt !== "string") return undefined;
  return {
    requestedAt: candidate.requestedAt,
    requestedBy: "user",
    ...(typeof candidate.pausedAt === "string" ? { pausedAt: candidate.pausedAt } : {})
  };
}

function normalizeCompletion(value: unknown, status: unknown): TaskCompletion {
  const candidate = value && typeof value === "object" ? (value as Partial<TaskCompletion>) : {};
  const policy = candidate.policy === "explicit" ? "explicit" : "natural";
  const signal =
    candidate.signal === "finish_task" ||
    candidate.signal === "natural_stop" ||
    candidate.signal === "interrupted"
      ? candidate.signal
      : status === "completed"
        ? "natural_stop"
        : "none";
  const summary = typeof candidate.summary === "string" ? candidate.summary : undefined;
  const verifiedAt = typeof candidate.verifiedAt === "string" ? candidate.verifiedAt : undefined;
  return {
    policy,
    signal,
    ...(summary === undefined ? {} : { summary }),
    ...(verifiedAt === undefined ? {} : { verifiedAt })
  };
}
