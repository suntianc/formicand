import { readdir, readFile, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { atomicWriteDurable } from "../storage/atomic-file.js";
import { gitWorktrees } from "../workspace/development-workspace.js";
import { removeMergeSite } from "../workspace/project-merge.js";
import { SITE_NAME } from "../workspace/development-cleanup.js";
import type { ProjectDevelopmentPorts } from "./project-development-service.js";

type Ports = Pick<ProjectDevelopmentPorts, "developmentRoot" | "notifyTask" | "taskProject">;
const verification = /^verify[_-][0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
function receipt(root: string, attempt: string) {
  return join(root, "merges", attempt + ".json");
}

/** A Quick check has no accepted candidate or queued merge yet. Persist the obligation
 * to wake Main before returning pending. The same notice id makes replay idempotent. */
export async function recordCheck(
  root: string,
  attempt: string,
  taskId: string,
  projectId: string,
  developmentId: string
) {
  const path = receipt(root, attempt);
  await atomicWriteDurable(path, JSON.stringify({ taskId, projectId, developmentId }), {
    mode: 0o600,
    dirMode: 0o700
  });
  return async () => rm(path, { force: true });
}

async function interrupt(ports: Ports, attempt: string) {
  if (!ports.notifyTask) return;
  const path = receipt(ports.developmentRoot, attempt);
  const data: unknown = JSON.parse(await readFile(path, "utf8"));
  if (
    !data ||
    typeof data !== "object" ||
    !("taskId" in data) ||
    !("projectId" in data) ||
    !("developmentId" in data) ||
    typeof data.taskId !== "string" ||
    !SITE_NAME.test(data.taskId) ||
    typeof data.projectId !== "string" ||
    typeof data.developmentId !== "string" ||
    !SITE_NAME.test(data.developmentId)
  )
    throw new Error("无效的自查恢复记录");
  const project = await ports.taskProject(data.taskId);
  if (project?.projectId === data.projectId) {
    await ports.notifyTask(data.taskId, attempt, {
      type: "development.merge_interrupted",
      developmentId: data.developmentId,
      detail: "后端在自查或合入结果送达前重启。请核对开发记录与目标分支。",
      next: "Read the development and its merges first. Retry selfCheck only if no merge is pending or delivered."
    });
  }
  await rm(path, { force: true });
}

async function cleanCheckout(directory: string) {
  // Older versions left detached checkouts without a receipt. Never take a branch
  // checkout or the primary repository, even when its folder has the right name.
  const path = await realpath(directory);
  const [primary, ...others] = await gitWorktrees(path);
  if (others.some((entry) => !entry.branch && resolve(entry.directory) === path))
    await removeMergeSite(primary.directory, path);
}

/** Snapshot only the previous process's sites, before the backend accepts work. */
export async function recoverChecks(ports: Ports) {
  const directory = join(ports.developmentRoot, "merges");
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of entries) {
    try {
      if (entry.isFile() && entry.name.endsWith(".json") && verification.test(entry.name.slice(0, -5)))
        await interrupt(ports, entry.name.slice(0, -5));
      if (entry.isDirectory() && verification.test(entry.name))
        await cleanCheckout(join(directory, entry.name));
    } catch (error) {
      console.error("[formicand] 恢复未完成的检查失败", entry.name, error);
    }
  }
}
