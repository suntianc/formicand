import { GitCommandError } from "./development-workspace.js";
import { mergedPaths } from "./project-merge.js";
import type { ProjectDataGateway } from "./project-data-gateway.js";

interface MissingPaths {
  mergeId: string;
  mergeCommit: string;
  revision: number;
}

/**
 * One background pass per local project binding. Never run Git on a directory supplied by a remote backend.
 * Opening a project does not wait for it: a failed pass is logged and retried at the next opening.
 */
export class MergePathBackfill {
  private readonly passes = new Map<string, Promise<void>>();
  private stopped = false;
  /** Resolves when every pass started so far has finished; for tests. */
  settled() {
    return Promise.all(this.passes.values()).then(() => undefined);
  }
  /** Stops each pass after its current merge; what is left is filled at the next opening. */
  stop() {
    this.stopped = true;
    return this.settled();
  }
  open(
    service: ProjectDataGateway,
    projectId: string,
    directory: string,
    backendId: string,
    missing: () => Promise<MissingPaths[]>
  ) {
    const key = JSON.stringify([projectId, directory, backendId]);
    const running = this.passes.get(key);
    if (running) return running;
    if (this.stopped) return Promise.resolve();
    const pass = this.fill(service, projectId, directory, backendId, missing).catch((error: unknown) => {
      this.passes.delete(key);
      console.error(
        `[formicand] 合入改动文件补录失败，下次打开项目重试 ${projectId}：${error instanceof Error ? error.message : String(error)}`
      );
    });
    this.passes.set(key, pass);
    return pass;
  }

  private async fill(
    service: ProjectDataGateway,
    projectId: string,
    directory: string,
    backendId: string,
    missing: () => Promise<MissingPaths[]>
  ) {
    const pending = await missing();
    if (!pending.length) return;
    const config = await service.mergeConfig(projectId);
    const repositories = new Set([directory]);
    if (config?.executionBackendId === backendId) repositories.add(config.repository);
    for (const row of pending) {
      if (this.stopped) return;
      for (const repository of repositories) {
        let changedPaths: string[];
        try {
          changedPaths = await mergedPaths(repository, row.mergeCommit);
        } catch (error) {
          // Deleted, offline and shallow checkouts can lack the commit. Leave it NULL for another opening.
          if (error instanceof GitCommandError) continue;
          throw error;
        }
        await service.updateMerge(projectId, row.mergeId, { expectedRevision: row.revision, changedPaths });
        break;
      }
    }
  }
}
