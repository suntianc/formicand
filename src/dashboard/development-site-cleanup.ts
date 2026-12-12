import { access, readdir } from "node:fs/promises";
import { join, basename } from "node:path";
import type { DevelopmentRecord } from "../domain/project-development.js";
import { ProjectDataNotFoundError } from "../domain/project-ledger.js";
import { withFileLock } from "../storage/file-lock.js";
import { appBranches, removeDevelopmentSites, SITE_NAME } from "../workspace/development-cleanup.js";
import type { ProjectDataGateway } from "../workspace/project-data-service.js";
import type { ProjectDevelopmentPorts } from "./project-development-service.js";

const DEVELOPMENT_BRANCH = "formicand/development/";
const WORK_BRANCH = "formicand/work/";

async function names(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

const open = (record: DevelopmentRecord) => record.status === "active" || record.status === "paused";

/**
 * Removes the checkouts and branches of developments that are over.
 *
 * A merged development's commits are on the target branch and a withdrawn one
 * was dropped by the user, so neither keeps its requirement checkout, its work
 * items' checkouts or their branches. A paused one keeps everything to resume.
 * Only this backend's checkouts are touched, every path and branch comes from
 * the development's own ids and its Task's queue, and a work item that may
 * still run keeps the whole development for a later pass. The workspace is
 * recorded `removed` before anything is deleted, so readers turn to the
 * repository first; a deletion cut short is finished by a later pass.
 *
 * Passes run in the background, one at a time per project: closing a
 * development must not wait for Git to delete gigabytes, and a pass that
 * fails is retried by the next one (at the latest, the next start).
 */
export function createDevelopmentSiteCleanup({
  gateway,
  ports
}: {
  gateway: () => Promise<ProjectDataGateway>;
  ports: Pick<ProjectDevelopmentPorts, "backendId" | "developmentRoot" | "project" | "workItems">;
}) {
  const workItemsRoot = join(ports.developmentRoot, "work-items");
  const passes = new Map<string, Promise<void>>();

  /** The development's work items in its Task's queue. */
  async function itemsOf(record: DevelopmentRecord) {
    if (!record.taskId || !ports.workItems) return [];
    return (await ports.workItems(record.taskId)).filter(
      (item) => item.developmentId === record.developmentId && SITE_NAME.test(item.callId)
    );
  }

  /** Work-item checkout names: dispatched items by call, legacy checkouts by prefix. */
  async function workItemNames(record: DevelopmentRecord, repository: string, calls: string[]) {
    const prefix = `main-${record.developmentId}-`;
    const present = (await names(workItemsRoot)).filter((name) => name.startsWith(prefix));
    const branched = (await appBranches(repository, [`${WORK_BRANCH}${prefix}`])).map((branch) =>
      branch.slice(WORK_BRANCH.length)
    );
    return [...new Set([...calls, ...present, ...branched])].filter(
      (name) => SITE_NAME.test(name) && !record.unintegratedWorkspaces?.includes(join(workItemsRoot, name))
    );
  }

  async function removeClosed(
    projectId: string,
    record: DevelopmentRecord,
    repository: string,
    listed: string[]
  ) {
    const workspace = record.workspace;
    if (open(record) || !workspace || !SITE_NAME.test(record.developmentId)) return;
    const directory = join(ports.developmentRoot, record.developmentId);
    const branch = `${DEVELOPMENT_BRANCH}${record.developmentId}`;
    if (workspace.state === "removed" && !listed.includes(branch) && !(await exists(directory))) return;
    // The requirement checkout's lock: integration may still hold it.
    await withFileLock(directory, async () => {
      const items = await itemsOf(record);
      if (items.some((item) => !item.finished)) return;
      if (workspace.state !== "removed")
        await (
          await gateway()
        ).recordDevelopmentWorkspace(projectId, record.developmentId, {
          workspaceId: workspace.workspaceId,
          backendId: workspace.backendId,
          directory: workspace.directory,
          branch: workspace.branch,
          baseCommit: workspace.baseCommit,
          state: "removed"
        });
      const named = await workItemNames(
        record,
        repository,
        items.map((item) => item.callId)
      );
      await removeDevelopmentSites(repository, {
        directories: [directory, ...named.map((name) => join(workItemsRoot, name))],
        branches: [branch, ...named.map((name) => `${WORK_BRANCH}${name}`)]
      });
    });
  }

  /**
   * The app's branches no checkout uses and no open development owns: left by
   * checkouts deleted before this pass existed or by records that are gone.
   * A branch some worktree still has checked out is kept by the removal itself.
   */
  async function removeOrphanBranches(
    repository: string,
    listed: string[],
    developments: DevelopmentRecord[]
  ) {
    const kept = new Set<string>();
    const keptPrefixes: string[] = [];
    for (const record of developments) {
      for (const path of record.unintegratedWorkspaces ?? []) kept.add(WORK_BRANCH + basename(path));
      if (!open(record)) continue;
      kept.add(`${DEVELOPMENT_BRANCH}${record.developmentId}`);
      keptPrefixes.push(`${WORK_BRANCH}main-${record.developmentId}-`);
      for (const item of await itemsOf(record)) kept.add(`${WORK_BRANCH}${item.callId}`);
    }
    const branches = listed.filter(
      (branch) => !kept.has(branch) && !keptPrefixes.some((prefix) => branch.startsWith(prefix))
    );
    if (branches.length) await removeDevelopmentSites(repository, { directories: [], branches });
  }

  async function pass(projectId: string) {
    const service = await gateway();
    let repository: string | undefined;
    try {
      repository = (await service.mergeConfig(projectId))?.repository;
    } catch (error) {
      if (error instanceof ProjectDataNotFoundError) return;
      throw error;
    }
    repository ??= (await ports.project(projectId))?.projectDirectory;
    if (!repository) return;
    // Listed before the records are read: a development is recorded before its
    // branch is made and a work item is queued before its own, so a branch made
    // while this pass runs always finds its owner below.
    const listed = await appBranches(repository, [WORK_BRANCH, DEVELOPMENT_BRANCH]);
    let developments: DevelopmentRecord[];
    try {
      developments = await service.queryDevelopments(projectId, ports.backendId);
    } catch (error) {
      if (error instanceof ProjectDataNotFoundError) return;
      throw error;
    }
    let failure: unknown;
    for (const record of developments)
      try {
        await removeClosed(projectId, record, repository, listed);
      } catch (error) {
        // One development that cannot be removed now does not keep the rest.
        failure ??= error;
      }
    if (failure !== undefined) throw failure;
    await removeOrphanBranches(repository, listed, developments);
  }

  /** Queue a pass for the project after any pass already running for it. */
  function clean(projectId: string): Promise<void> {
    const previous = passes.get(projectId) ?? Promise.resolve();
    const next = previous.then(() => pass(projectId));
    const settled = next.then(
      () => undefined,
      () => undefined
    );
    passes.set(projectId, settled);
    void settled.then(() => {
      if (passes.get(projectId) === settled) passes.delete(projectId);
    });
    return next;
  }

  return {
    clean,
    /** Every queued pass has finished. */
    async idle() {
      while (passes.size) await Promise.all(passes.values());
    }
  };
}
