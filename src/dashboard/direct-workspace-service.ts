import { RequestInputError } from "../kit/request-input-error.js";
import { removeDevelopmentSites } from "../workspace/development-cleanup.js";
import { createHash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { basename, join, dirname } from "node:path";
import { withFileLock } from "../storage/file-lock.js";
import { reviewChecks } from "../domain/development-review.js";
import { independentReviewReason, parseReviewRules } from "../domain/review-rules.js";
import { REGISTRY_FILE } from "../domain/project-documents.js";
import { ProjectDataInvalidError } from "../domain/project-ledger.js";
import type { DevelopmentRecord, MergeConfig } from "../domain/project-development.js";
import {
  fileAt,
  git,
  gitProbe,
  gitWorktrees,
  isRegisteredWorktree,
  prepareDevelopmentWorkspace,
  resolveDevelopmentBaseline,
  workingPreview
} from "../workspace/development-workspace.js";
import { conflict } from "./development-errors.js";
import type { ProjectDevelopmentPorts } from "./project-development-service.js";

export interface DirectCheckout {
  directory: string;
  branch: string;
  commit: string;
  target: string;
}

type Ports = Pick<ProjectDevelopmentPorts, "developmentRoot" | "taskProject">;
function directDirectory(ports: Pick<Ports, "developmentRoot">, projectId: string, taskId: string) {
  const key = createHash("sha256")
    .update(JSON.stringify([projectId, taskId]))
    .digest("hex");
  return join(ports.developmentRoot, "direct", key);
}
function prefixFor(directory: string, target: string) {
  return (
    "formicand/direct/" + basename(directory) + "-" + createHash("sha256").update(target).digest("hex") + "-"
  );
}
async function directoryExists(directory: string) {
  const stat = await lstat(directory).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return undefined;
    throw e;
  });
  if (stat && !stat.isDirectory()) throw stale();
  return Boolean(stat);
}
export async function closeDirect(ports: Pick<Ports, "developmentRoot">, projectId: string, taskId: string) {
  const directory = directDirectory(ports, projectId, taskId);
  if (!(await directoryExists(directory))) return;
  await withFileLock(directory, async () => {
    if (!(await directoryExists(directory))) return;
    const branch = await git(directory, ["branch", "--show-current"]);
    const commit = await git(directory, ["rev-parse", "HEAD"]);
    if (
      !branch.startsWith("formicand/direct/" + basename(directory) + "-") ||
      !branch.endsWith("-" + commit) ||
      (await git(directory, ["status", "--porcelain", "--untracked-files=normal"]))
    ) {
      throw new RequestInputError("会话仍有未交付的 Direct 修改。请先交付或另存并清理工作树：" + directory);
    }
    const repository = (await gitWorktrees(directory))[0]?.directory;
    if (!repository || !(await isRegisteredWorktree(repository, directory))) throw stale();
    await git(repository, ["worktree", "remove", directory]);
    await removeDevelopmentSites(repository, { directories: [], branches: [branch] });
  });
}
function stale() {
  return conflict("Direct 工作树与原基线或所属仓库不一致。已保留现场，请先核对修改。", "direct_drift");
}

/** One local checkout per Task, independent of Runs and the shared requirements database.
 * The branch encodes the owner and original commit, so reopening never trusts a caller's path. */
export function createDirectWorkspaceService(
  ports: Ports,
  configFor: (projectId: string) => Promise<MergeConfig>,
  promote: (
    taskId: string,
    projectId: string,
    input: Record<string, unknown>,
    site: DirectCheckout
  ) => Promise<DevelopmentRecord>
) {
  return async function directForTask(taskId: string, input: Record<string, unknown>) {
    const project = await ports.taskProject(taskId);
    if (!project) throw new ProjectDataInvalidError("Direct 需要项目会话");
    const { projectId } = project;
    const directory = directDirectory(ports, projectId, taskId);
    return withFileLock(directory, async () => {
      const { repository, targetBranch: target } = await configFor(projectId);
      const prefix = prefixFor(directory, target);
      const exists = await directoryExists(directory);
      if (!exists) {
        if (input.action !== "direct") throw conflict("当前会话没有可接续的 Direct 工作树", "direct_missing");
        const { commit } = await resolveDevelopmentBaseline({ repository, branch: target });
        await prepareDevelopmentWorkspace({ repository, branch: prefix + commit, commit, directory });
      } else if (!(await isRegisteredWorktree(repository, directory))) throw stale();
      const commit = await git(directory, ["rev-parse", "HEAD"]);
      const branch = await git(directory, ["branch", "--show-current"]);
      if (branch !== prefix + commit) throw stale();
      const site = { directory, branch, commit, target };
      if (input.action === "promote_direct") {
        if (typeof input.request !== "string" || !input.request.trim())
          throw new ProjectDataInvalidError("升级需要用户原话");
        if (!(await git(directory, ["status", "--porcelain", "--untracked-files=normal"])))
          throw new ProjectDataInvalidError("Direct 没有待交付的改动");
        const development = await promote(taskId, projectId, input, site);
        if (development.workspace?.state !== "ready") {
          const recovery = (await directoryExists(directory))
            ? "重试 promote_direct"
            : "用 create 接续开发记录 " + development.developmentId;
          throw conflict(
            "移交未完成，" + recovery + "。" + (development.workspace?.error ?? ""),
            "direct_transfer_failed"
          );
        }
        return { development };
      }
      if (input.action === "direct")
        return {
          direct: { directory, baseCommit: commit, target, reused: exists },
          next: "Edit only this checkout. Do not commit. Run relevant checks and use preview_direct with checks to show the change in this conversation."
        };
      const checks = reviewChecks(input.checks);
      const { files, patch, truncated } = await workingPreview(directory);
      const reviewReason = independentReviewReason(
        parseReviewRules(await fileAt(directory, commit, REGISTRY_FILE)),
        files
      );
      return {
        direct: {
          directory,
          baseCommit: commit,
          target,
          files: files.slice(0, 100),
          fileCount: files.length,
          patch,
          truncated,
          checks,
          reviewReason
        },
        next: reviewReason
          ? "This change needs independent review before delivery. Preserve any preview-only instruction. When delivering, use promote_direct and freeze_candidate."
          : "Report the preview and checks. Keep this checkout for further edits. On formal delivery use promote_direct."
      };
    });
  };
}

/** Move the registered worktree, including ignored dependencies and unsaved edits.
 * No patch application, index rewrite or user-branch switch is involved. */
export async function adoptDirect(
  repository: string,
  site: DirectCheckout,
  directory: string,
  branch: string
) {
  if (
    !(await isRegisteredWorktree(repository, site.directory)) ||
    (await git(site.directory, ["branch", "--show-current"])) !== site.branch ||
    (await git(site.directory, ["rev-parse", "HEAD"])) !== site.commit
  )
    throw stale();
  if (await directoryExists(directory)) throw stale();
  await mkdir(dirname(directory), { recursive: true, mode: 0o700 });
  await git(repository, ["worktree", "move", site.directory, directory]);
  try {
    await git(directory, ["branch", "-m", branch]);
  } catch (error) {
    await git(repository, ["worktree", "move", directory, site.directory]);
    throw error;
  }
}

export async function verifyPromotion(
  site: DirectCheckout,
  repository: string,
  baseline: { branch: string; commit: string }
) {
  if (
    site.target !== baseline.branch ||
    (await gitProbe(repository, ["merge-base", "--is-ancestor", site.commit, baseline.commit])) === undefined
  )
    throw stale();
}
