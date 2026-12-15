import { directDirectory, directDrafts } from "./direct-draft-index.js";
import { HttpError } from "./http.js";
import { removeDevelopmentSites } from "../workspace/development-cleanup.js";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { basename, join, dirname, resolve } from "node:path";
import { atomicWriteDurable } from "../storage/atomic-file.js";
import { withFileLock } from "../storage/file-lock.js";
import { reviewChecks } from "../domain/development-review.js";
import { independentReviewReason, parseReviewRules } from "../domain/review-rules.js";
import { REGISTRY_FILE } from "../domain/project-documents.js";
import { ProjectDataInvalidError } from "../domain/project-ledger.js";
import { directOrigin, type DevelopmentRecord, type MergeConfig } from "../domain/project-development.js";
import {
  branchTip,
  fileAt,
  git,
  GitCommandError,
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
  draftId: string;
  directory: string;
  branch: string;
  commit: string;
  head: string;
  target: string;
}

type Ports = Pick<ProjectDevelopmentPorts, "developmentRoot" | "taskProject" | "workItems">;
function prefixFor(directory: string, target: string, length = 24) {
  const owner = basename(directory).slice(0, length);
  const targetHash = createHash("sha256").update(target).digest("hex").slice(0, length);
  return `formicand/direct/` + owner + "-" + targetHash + "-";
}

// Recognise both the short ref and checkouts created before the Windows path fix.
function directBranch(branch: string, directory?: string) {
  const match =
    /^formicand\/direct\/([0-9a-f]{24}|[0-9a-f]{64})-([0-9a-f]+)-([0-9a-f]{40}|[0-9a-f]{64})$/.exec(branch);
  if (
    !match ||
    match[1].length !== match[2].length ||
    (directory !== undefined && !basename(directory).startsWith(match[1]))
  )
    return undefined;
  return match;
}
export function originalCommit(directory: string | undefined, branch: string, target?: string) {
  const match = directBranch(branch, directory);
  if (!match) throw stale();
  if (
    target !== undefined &&
    (!directory || branch !== prefixFor(directory, target, match[1].length) + match[3])
  )
    throw stale();
  return match[3];
}
export async function readDirect(directory: string, owner: string, target: string) {
  const branch = await git(directory, ["branch", "--show-current"]);
  const commit = originalCommit(owner, branch, target);
  const head = await git(directory, ["rev-parse", "HEAD"]);
  if (
    head !== commit &&
    (await gitProbe(directory, ["merge-base", "--is-ancestor", commit, head])) === undefined
  )
    throw stale();
  return { directory, branch, commit, head, target };
}

export async function directoryExists(directory: string) {
  const stat = await lstat(directory).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return undefined;
    throw e;
  });
  if (stat && !stat.isDirectory()) throw stale();
  return Boolean(stat);
}
export interface DirectDeletion {
  mode: "ask" | "save" | "discard";
  saved: string[];
}

export const DIRECT_TRANSFER = "Direct 移交未完成";
export function transferPending(record: DevelopmentRecord) {
  return record.workspace?.state === "failed" && record.workspace.error?.startsWith(DIRECT_TRANSFER) === true;
}

/** Use the same decision for a draft in its original directory or in transit. */
function preserveDraft(directory: string, options?: DirectDeletion) {
  if (options?.mode === "save") return true;
  if (options?.mode === "discard") return false;
  throw new HttpError(
    400,
    "会话仍有未交付的 Direct 修改。请先交付、保留工作树或放弃修改：" + directory,
    "direct_changes"
  );
}

export async function directAdmin(directory: string) {
  // Only a missing Git administrative directory means the original repository
  // is gone. Permission errors, locks and timeouts must not authorize removal.
  const file = await readFile(join(directory, ".git"), "utf8").catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return undefined;
    throw e;
  });
  if (file === undefined) return undefined;
  if (!file.startsWith("gitdir: ")) throw stale();
  return resolve(directory, file.slice(8).trim());
}

export async function disconnected(directory: string) {
  const admin = await directAdmin(directory);
  return !admin || !(await directoryExists(admin));
}

async function archiveDraft(root: string, directory: string, options?: DirectDeletion, repository?: string) {
  const folder = join(root, "direct");
  if (!(await directoryExists(folder))) await mkdir(folder, { recursive: true, mode: 0o700 });
  const saved = await mkdtemp(join(folder, "saved-"));
  const destination = join(saved, basename(directory));
  if (repository) {
    await git(repository, ["worktree", "move", directory, destination], "utility");
    // A crash after the original rename left the formal branch checked out.
    // Free that name for reattachment without changing the saved revision.
    const branch = "formicand/development/" + basename(directory);
    try {
      if ((await git(destination, ["branch", "--show-current"])) === branch)
        await git(destination, ["branch", "-m", branch, "formicand/saved/" + randomUUID()]);
    } catch (error) {
      // The move already succeeded. Always return the recovery path.
      console.warn("[formicand] 草稿已保留，未能释放开发分支", destination, error);
    }
  } else await rename(directory, destination);
  options?.saved.push(destination);
}

/** A shared development may be reattached after its local workspace record is
 * released. Never leave a saved draft under that development's reusable id. */
export async function savePendingTransfer(root: string, developmentId: string, options?: DirectDeletion) {
  const directory = join(root, developmentId);
  if (!(await directoryExists(directory)) || !preserveDraft(directory, options)) return false;
  let repository: string | undefined;
  if (!(await disconnected(directory))) {
    repository = (await gitWorktrees(directory))[0]?.directory;
    if (!repository || !(await isRegisteredWorktree(repository, directory))) throw stale();
  }
  await archiveDraft(root, directory, options, repository);
  return true;
}

// The same data home can be used with several workspace indexes. An absent
// conversation alone never proves that its worktree was saved for cleanup.
export async function savedStamp(directory: string, storageRoot: string) {
  const info = await lstat(directory);
  return createHash("sha256")
    .update(JSON.stringify([storageRoot, directory, info.dev, info.ino, info.birthtimeMs]))
    .digest("hex");
}

export async function closeDirect(
  ports: Pick<Ports, "developmentRoot"> & { storageRoot: string },
  projectId: string,
  taskId: string,
  options?: DirectDeletion,
  preflight = false
) {
  await directDrafts(ports, projectId, taskId).close(preflight, async (directory, preflight) => {
    if (!(await directoryExists(dirname(directory))) || !(await directoryExists(directory))) return;
    const reachable = await withFileLock(directory, async () => {
      if (!(await directoryExists(dirname(directory))) || !(await directoryExists(directory))) return;
      if (await disconnected(directory)) {
        // Without Git, a clean checkout and the last copy of someone's edits
        // cannot be told apart. Preserve files unless the user chose discard.
        if (preflight) return;
        if (options?.mode === "discard") await rm(directory, { recursive: true, force: true, maxRetries: 3 });
        else await archiveDraft(ports.developmentRoot, directory, options);
        await rm(directory + ".saved", { force: true });
        return;
      }
      const branch = await git(directory, ["branch", "--show-current"]);
      const base = originalCommit(directory, branch);
      const repository = (await gitWorktrees(directory))[0]?.directory;
      if (!repository || !(await isRegisteredWorktree(repository, directory))) throw stale();
      const dirty =
        base !== (await git(directory, ["rev-parse", "HEAD"])) ||
        (await git(
          directory,
          ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"],
          "utility"
        ));
      if (dirty && preserveDraft(directory, options)) {
        if (!preflight) {
          await atomicWriteDurable(directory + ".saved", await savedStamp(directory, ports.storageRoot), {
            mode: 0o600
          });
          options?.saved.push(directory);
        }
        return preflight ? undefined : repository;
      }
      if (preflight) return;
      await removeDirectCheckout(repository, directory, branch);
      await rm(directory + ".saved", { force: true });
      return repository;
    });
    if (reachable) await pruneDirectLeftovers(ports.developmentRoot, reachable);
  });
}

async function present(path: string) {
  return Boolean(
    await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    })
  );
}

async function archivedCopy(root: string, name: string) {
  for (const bundle of await readdir(root, { withFileTypes: true }))
    if (
      bundle.isDirectory() &&
      bundle.name.startsWith("saved-") &&
      (await present(join(root, bundle.name, name)))
    )
      return true;
  return false;
}

/**
 * Clear Git registrations of Direct checkouts deleted or archived while their
 * repository was unreachable. Only a missing `direct/<hash>` path on its own
 * Direct branch qualifies, never while an archived copy still uses it. The
 * branch goes too unless it holds commits; `discarded` names the checkout the
 * user just chose to delete together with its commits.
 */
export async function pruneDirectLeftovers(developmentRoot: string, repository: string, discarded?: string) {
  const root = join(developmentRoot, "direct");
  if (!(await present(root))) return;
  // Git lists checkouts by their real path.
  const real = await realpath(root);
  for (const site of (await gitWorktrees(repository)).slice(1)) {
    const name = basename(site.directory);
    const branch = site.branch?.slice("refs/heads/".length) ?? "";
    const match = directBranch(branch, name);
    if (site.locked || !match || !/^[0-9a-f]{64}$/.test(name) || resolve(dirname(site.directory)) !== real)
      continue;
    // Existing checkouts, including one whose lock the caller holds, stay untouched.
    if (await present(site.directory)) continue;
    // Take the lock Direct holds for this checkout, then check again.
    await withFileLock(join(root, name), async () => {
      if ((await present(site.directory)) || (await archivedCopy(root, name))) return;
      try {
        await git(repository, ["worktree", "remove", "--force", site.directory]);
        if (name === discarded || (await branchTip(repository, branch)) === match[3])
          await removeDevelopmentSites(repository, { directories: [], branches: [branch] });
      } catch (error) {
        if (!(error instanceof GitCommandError)) throw error;
        console.warn("[formicand] 未能清理 Direct 残留登记", site.directory, error);
      }
    });
  }
}

export async function removeDirectCheckout(repository: string, directory: string, branch: string) {
  // A clean initialized submodule still needs --force. Give dependency
  // trees the longer maintenance timeout. Never force through a worktree lock.
  const remove = ["worktree", "remove", "--force", directory];
  const original = await lstat(directory);
  const path = await realpath(directory);
  try {
    await git(repository, remove, "utility");
  } catch (error) {
    if (!(error instanceof GitCommandError)) throw error;
    // Git can time out partway through a large dependency tree. Only finish
    // this checkout, never prune unrelated registrations or override a lock.
    const site = (await gitWorktrees(repository)).find((item) => resolve(item.directory) === path);
    if (!site || site.locked || site.branch !== "refs/heads/" + branch) throw error;
    if (await directoryExists(directory)) {
      const current = await lstat(directory);
      if (original.dev !== current.dev || original.ino !== current.ino) throw stale();
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    }
    await git(repository, remove, "utility");
  }
  await removeDevelopmentSites(repository, { directories: [], branches: [branch] });
}

function stale() {
  return conflict("Direct 工作树与原基线或所属仓库不一致。已保留现场，请先核对修改。", "direct_drift");
}

/** One local checkout per draft, independent of Runs and the shared requirements database.
 * The branch encodes the owner and original commit, so reopening never trusts a caller's path. */
export function createDirectWorkspaceService(
  ports: Ports,
  configFor: (projectId: string) => Promise<MergeConfig>,
  promote: (
    taskId: string,
    projectId: string,
    input: Record<string, unknown>,
    site: DirectCheckout
  ) => Promise<DevelopmentRecord>,
  resume?: (
    taskId: string,
    projectId: string,
    requirementId: unknown,
    draftId: string
  ) => Promise<DevelopmentRecord | undefined>
) {
  return async function directForTask(taskId: string, input: Record<string, unknown>) {
    const project = await ports.taskProject(taskId);
    if (!project) throw new ProjectDataInvalidError("Direct 需要项目会话");
    const { projectId } = project;
    return directDrafts(ports, projectId, taskId).use(input, async (directory, draft, creating) => {
      return withFileLock(directory, async () => {
        const { repository, targetBranch: target } = await configFor(projectId);
        const prefix = prefixFor(directory, target);
        const exists = await directoryExists(directory);
        if (!exists) {
          if (input.action === "promote_direct" && resume) {
            const development = await resume(taskId, projectId, input.requirementId, draft.draftId);
            if (development) return { development };
          }
          if (!creating) throw conflict("当前会话没有可接续的 Direct 工作树", "direct_missing");
          const { commit } = await resolveDevelopmentBaseline({ repository, branch: target });
          await prepareDevelopmentWorkspace({ repository, branch: prefix + commit, commit, directory });
          // A new checkout means the repository is reachable. Clear what earlier
          // deletions could not reach; this checkout itself now exists.
          await pruneDirectLeftovers(ports.developmentRoot, repository);
        } else if (!(await isRegisteredWorktree(repository, directory))) throw stale();
        const site = await readDirect(directory, directory, target);
        const { commit } = site;
        if (input.action === "promote_direct") {
          const outstanding = (await ports.workItems?.(taskId))?.find(
            (item) => item.draftId === draft.draftId && !item.finished
          );
          if (outstanding)
            throw conflict("Direct 草稿仍有子代理在运行：" + outstanding.callId, "direct_busy");
          if (!(await workingPreview(directory, commit)).files.length)
            throw new ProjectDataInvalidError("Direct 没有待交付的改动");
          const development = await promote(taskId, projectId, input, { ...site, draftId: draft.draftId });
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
            direct: {
              ...draft,
              directory,
              branch: site.branch,
              baseCommit: commit,
              head: site.head,
              target,
              reused: exists
            },
            next: "Edit only this checkout. Do not commit. Run relevant checks and use preview_direct with checks to show the change in this conversation."
          };
        const checks = reviewChecks(input.checks);
        const { files, patch, truncated } = await workingPreview(directory, commit);
        const reviewReason = independentReviewReason(
          parseReviewRules(await fileAt(directory, commit, REGISTRY_FILE)),
          files
        );
        return {
          direct: {
            ...draft,
            directory,
            branch: site.branch,
            head: site.head,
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
    (await git(site.directory, ["rev-parse", "HEAD"])) !== site.head
  )
    throw stale();
  if (await directoryExists(directory)) throw stale();
  await mkdir(dirname(directory), { recursive: true, mode: 0o700 });
  await git(repository, ["worktree", "move", site.directory, directory]);
  try {
    await git(directory, ["branch", "-m", branch]);
  } catch (error) {
    try {
      await git(repository, ["worktree", "move", directory, site.directory]);
    } catch (rollback) {
      throw new Error(
        `分支改名和移回都失败，修改已保留在 ` + directory + "。解除占用后重试 promote_direct。",
        { cause: new AggregateError([error, rollback]) }
      );
    }
    throw error;
  }
}

export async function verifyPromotion(
  site: Pick<DirectCheckout, "target" | "directory" | "commit">,
  repository: string,
  baseline: { branch: string; commit: string }
) {
  if (
    site.target !== baseline.branch ||
    (await gitProbe(repository, ["merge-base", "--is-ancestor", site.commit, baseline.commit])) === undefined
  )
    throw stale();
}

/** Resume between the worktree move and branch rename, including a failed rollback. */
export async function finishDirectTransfer(
  ports: Pick<Ports, "developmentRoot">,
  record: DevelopmentRecord,
  config: MergeConfig
) {
  const workspace = record.workspace;
  if (
    !workspace ||
    !record.taskId ||
    workspace.directory !== join(ports.developmentRoot, record.developmentId) ||
    workspace.branch !== "formicand/development/" + record.developmentId ||
    record.baseline.branch !== config.targetBranch
  )
    throw stale();
  const owner = directDirectory(ports, record.projectId, record.taskId, directOrigin(workspace.workspaceId));
  if (!(await directoryExists(workspace.directory))) throw stale();
  const sourceBranch = await git(workspace.directory, ["branch", "--show-current"]);
  if (!directBranch(sourceBranch, owner)) throw stale();
  if (await directoryExists(owner))
    throw conflict(workspace.error ?? "重试 promote_direct", "direct_transfer_failed");
  if (!(await isRegisteredWorktree(config.repository, workspace.directory))) throw stale();
  const site = await readDirect(workspace.directory, owner, config.targetBranch);
  if (site.commit !== record.baseline.commit) throw stale();
  await verifyPromotion(
    site,
    config.repository,
    await resolveDevelopmentBaseline({ repository: config.repository, branch: config.targetBranch })
  );
  await git(workspace.directory, ["branch", "-m", workspace.branch]);
}
