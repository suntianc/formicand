import { access, realpath, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { branchTip, git, GitCommandError, gitWorktrees } from "./development-workspace.js";
import { removeMergeSite } from "./project-merge.js";

/** The prefix of every branch the app creates for its own checkouts. */
const APP_BRANCH = "formicand/";

/** A checkout name the app derives from one of its ids: one path segment, never `.` or `..`. */
export const SITE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Whether the directory is a Git repository; a folder that is gone or no longer one is not. */
async function isRepository(directory: string): Promise<boolean> {
  if (!(await exists(directory))) return false;
  try {
    await git(directory, ["rev-parse", "--git-dir"]);
    return true;
  } catch (error) {
    if (error instanceof GitCommandError) return false;
    throw error;
  }
}

/**
 * The app's branches in a repository under the given `formicand/…` prefixes,
 * by short name. A repository that is gone or no longer one has none.
 */
export async function appBranches(repository: string, prefixes: string[]): Promise<string[]> {
  if (!(await isRepository(repository))) return [];
  const patterns = prefixes
    .filter((prefix) => prefix.startsWith(APP_BRANCH))
    .map((prefix) => `refs/heads/${prefix}*`);
  if (!patterns.length) return [];
  // Full names: a short one is qualified when a tag shares it.
  const listing = await git(repository, ["for-each-ref", "--format=%(refname)", ...patterns]);
  return listing
    .split("\n")
    .filter(Boolean)
    .map((ref) => ref.slice("refs/heads/".length));
}

/**
 * Remove the app's own checkouts of a repository and the branches they were
 * made on.
 *
 * The caller derives every directory and branch from its own ids. A branch is
 * deleted only when the app creates it (`formicand/…`), and not while some
 * other checkout — the user's own folder included — has it checked out. A
 * directory Git does not list is deleted as a plain folder, so the user's other
 * worktree registrations are left alone. A repository that is gone or no longer
 * one leaves only the directories to delete: its branches went with it.
 */
export async function removeDevelopmentSites(
  repository: string,
  sites: { directories: string[]; branches: string[] }
): Promise<void> {
  const tracked = await isRepository(repository);
  const registered = tracked ? await gitWorktrees(repository) : [];
  const branches = new Set(sites.branches);
  for (const directory of sites.directories) {
    const present = await exists(directory);
    // Git lists a checkout by its real path; the caller may name it through a link.
    const path = present ? await realpath(directory) : resolve(directory);
    const worktree = registered.find((entry) => resolve(entry.directory) === path);
    if (worktree?.branch?.startsWith("refs/heads/"))
      branches.add(worktree.branch.slice("refs/heads/".length));
    if (worktree) await removeMergeSite(repository, directory);
    else if (present) await rm(directory, { recursive: true, force: true });
  }
  if (!tracked) return;
  const checkedOut = new Set((await gitWorktrees(repository)).map((entry) => entry.branch));
  for (const branch of branches)
    if (
      branch.startsWith(APP_BRANCH) &&
      !checkedOut.has(`refs/heads/${branch}`) &&
      (await branchTip(repository, branch))
    )
      await git(repository, ["branch", "-D", branch]);
}
