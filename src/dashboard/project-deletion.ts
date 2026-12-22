import {
  closeDirect,
  savePendingTransfer,
  transferPending,
  type DirectDeletion
} from "./direct-workspace-service.js";
import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { ProjectDataNotFoundError } from "../domain/project-ledger.js";
import type { DevelopmentRecord } from "../domain/project-development.js";
import { memoryDirectory } from "../runtime/memory-store.js";
import { DeliveryOutbox } from "../workspace/delivery-outbox.js";
import { removeDevelopmentSites, SITE_NAME } from "../workspace/development-cleanup.js";
import type { ProjectRecord } from "../workspace/project-catalog.js";
import type { ProjectDataRuntime } from "../workspace/project-data-service.js";
import type { createWorkspaceDirectory } from "./workspace-directory.js";
import type { MainCapacityService } from "./main-capacity-service.js";
import type { RunService } from "./run-service.js";

type WorkspaceDirectory = ReturnType<typeof createWorkspaceDirectory>;

/** A conversation in one of these may still be working; the others are records. */
const WORKING = new Set(["running", "waiting", "paused"]);
/** The checkout root's own folders, which no id may name. */
const RESERVED = new Set(["work-items", "merges", "direct"]);
/** An id that names exactly one directory entry of its own. */
const NAME = { test: (id: string) => SITE_NAME.test(id) && !RESERVED.has(id) };
const CALL_ID = /call-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

async function entries(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/**
 * The delegated work items a project's conversations started. Each one's
 * checkout is named by its call id, which its Pi session directory and its
 * Run's queue both record.
 */
async function projectCalls(storageRoot: string, taskIds: string[]): Promise<Set<string>> {
  const calls = new Set<string>();
  for (const taskId of taskIds) {
    const task = join(storageRoot, taskId);
    for (const agent of await entries(join(task, "sessions")))
      for (const name of await entries(join(task, "sessions", agent, "pi")))
        if (name.startsWith("call-")) calls.add(name);
    for (const run of await entries(join(task, "runs"))) {
      let queue: string;
      try {
        queue = await readFile(join(task, "runs", run, "queue.json"), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      for (const [callId] of queue.matchAll(CALL_ID)) calls.add(callId);
    }
  }
  return calls;
}

/**
 * Deleting a project: everything the app keeps for it, never its folder.
 *
 * Its conversations are closed first, then held idle while the project's
 * development checkouts and branches, its memory, its pending deliveries and
 * this backend's share of the project ledger are removed. The conversations
 * and the project's record go last.
 */
export function createProjectDeletion(ports: {
  workspaces: WorkspaceDirectory;
  runs: Pick<RunService, "cancelTask" | "withIdleProjectTasks">;
  mainCapacity: Pick<MainCapacityService, "cancelProject">;
  /** Drop what is kept of the jobs a paired Queen sent to the project. */
  forgetJobs(projectId: string): Promise<void>;
  projectData: ProjectDataRuntime;
  backendId: string;
  /** Where this backend keeps its conversations. */
  storageRoot: string;
  home: string;
  developmentRoot: string;
  deliveryRoot: string;
}) {
  /** This backend's development checkouts of the project, their work items and merge sites. */
  async function removeDevelopments(project: ProjectRecord, taskIds: string[], options?: DirectDeletion) {
    const service = await ports.projectData.service();
    let developments: DevelopmentRecord[];
    let mergeIds: string[];
    let repository: string | undefined;
    try {
      developments = await service.queryDevelopments(project.projectId, ports.backendId);
      mergeIds = (await service.queryMerges(project.projectId)).map((merge) => merge.mergeId);
      repository = (await service.mergeConfig(project.projectId))?.repository;
    } catch (error) {
      // A project that never used the ledger has no developments to remove.
      if (error instanceof ProjectDataNotFoundError) return;
      throw error;
    }
    // Every path is derived from an id, never taken from a record: a record
    // naming another directory or branch cannot widen what is removed.
    // A crash or failed rollback may leave the only draft under the new id.
    // Derive its location locally, never from a remote workspace path.
    const pending = developments.filter(
      (record) =>
        transferPending(record) &&
        NAME.test(record.developmentId) &&
        record.workspace?.backendId === ports.backendId
    );
    const saved = new Set<string>();
    for (const record of pending)
      if (await savePendingTransfer(ports.developmentRoot, record.developmentId, options))
        saved.add(record.developmentId);
    developments = developments.filter((record) => !saved.has(record.developmentId));
    const ids = developments.map((development) => development.developmentId).filter((id) => NAME.test(id));
    const calls = await projectCalls(ports.storageRoot, taskIds);
    const legacyPrefixes = ids.map((id) => `main-${id}-`);
    const workItems = join(ports.developmentRoot, "work-items");
    const merges = join(ports.developmentRoot, "merges");
    const directories = [
      ...ids.map((id) => join(ports.developmentRoot, id)),
      ...(await entries(workItems))
        .filter(
          (name) =>
            NAME.test(name) && (calls.has(name) || legacyPrefixes.some((prefix) => name.startsWith(prefix)))
        )
        .map((name) => join(workItems, name)),
      ...mergeIds.filter((id) => NAME.test(id)).map((id) => join(merges, id))
    ];
    // A development branch is this backend's only when it made the checkout.
    const branches = developments
      .filter(
        (development) =>
          development.workspace?.backendId === ports.backendId && NAME.test(development.developmentId)
      )
      .map((development) => `formicand/development/${development.developmentId}`);
    await removeDevelopmentSites(repository ?? project.projectDirectory, { directories, branches });
  }

  async function purge(project: ProjectRecord, taskIds: string[], options?: DirectDeletion) {
    // Ask about all drafts before removing even the first clean checkout.
    if (!options || options.mode === "ask")
      for (const taskId of taskIds) await closeDirect(ports, project.projectId, taskId, options, true);
    // Left in line, each would fail to start and keep its place there for good.
    await ports.mainCapacity.cancelProject(project.projectId);
    await removeDevelopments(project, taskIds, options);
    for (const taskId of taskIds) await closeDirect(ports, project.projectId, taskId, options);
    await new DeliveryOutbox(ports.deliveryRoot).discard(project.projectId);
    await rm(memoryDirectory(ports.home, { scope: "project", projectId: project.projectId }), {
      recursive: true,
      force: true
    });
    await (await ports.projectData.service()).releaseProject(project.projectId, ports.backendId);
  }

  return async function deleteProject(projectId: string, options?: DirectDeletion) {
    // Close what may be working before the idle check, which would refuse it;
    // closing takes each conversation's own queue, as the check does after it.
    for (const taskId of await ports.workspaces.projectTaskIds(projectId)) {
      const { task } = await ports.workspaces.locateTask(taskId);
      if (WORKING.has(task.status)) await ports.runs.cancelTask(taskId);
    }
    const deleted = await ports.workspaces.deleteProject(
      projectId,
      (taskIds, action) => ports.runs.withIdleProjectTasks(taskIds, action, "删除项目"),
      (project, taskIds) => purge(project, taskIds, options)
    );
    await ports.forgetJobs(projectId);
    return deleted;
  };
}
