import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathExists } from "../kit/path-exists.js";
import { git, gitCommit, gitProbe, GitCommandError } from "./development-workspace.js";

/**
 * The files a conversation's Agents download, install and make on the way to a
 * result, which its owner may clear to get the space back.
 *
 * Only these folders qualify: Maestro's and the Subagents' `work`, and the
 * checkouts Reviewers read. Messages, records, attachments and what was
 * delivered are kept beside them and stay.
 */
const MAIN_WORK = join("agents", "main", "work");
/** What is being deleted. A deletion cut short leaves the rest here, to be listed and cleared again. */
const REMOVED = ".cleaning";

/** The folders in `path`; links to folders are not. */
async function folders(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw error;
  });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

/** The folder at `segments` below `root`, when none of them is a link that leads elsewhere. */
async function folderAt(root: string, ...segments: string[]): Promise<string | undefined> {
  let path = root;
  for (const segment of segments) {
    path = join(path, segment);
    const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
      throw error;
    });
    if (!stat?.isDirectory()) return undefined;
  }
  return path;
}

export async function taskScratch(task: string): Promise<string[]> {
  const places = [await folderAt(task, "agents", "main", "work"), await folderAt(task, REMOVED)];
  const subagents = await folderAt(task, "agents", "subagents");
  if (subagents)
    for (const agent of await folders(subagents)) places.push(await folderAt(subagents, agent, "work"));
  const runs = await folderAt(task, "runs");
  if (runs)
    for (const run of await folders(runs)) {
      const reviewers = await folderAt(runs, run, "agents", "subagents");
      if (reviewers)
        for (const agent of await folders(reviewers))
          places.push(await folderAt(reviewers, agent, "review-site"));
    }
  return places.filter((place) => place !== undefined);
}

const undecided = (message: string) => new GitCommandError(message, undefined, "", undefined);

/**
 * Git options for a checkout an Agent wrote: its configuration may name
 * programs, and only looking must not start them.
 */
async function inertOptions(checkout: string): Promise<string[]> {
  const options = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
  const filters = await gitProbe(checkout, [
    "config",
    "--name-only",
    "--get-regexp",
    "^filter\\..*\\.(clean|process|required)$"
  ]);
  for (const name of new Set(filters?.split("\n").filter(Boolean))) {
    // An option ends its name at the first `=`, so such a filter could not be switched off.
    if (name.includes("=")) throw undecided(`无法检查 ${checkout}`);
    options.push("-c", name.endsWith(".required") ? `${name}=false` : `${name}=`);
  }
  return options;
}

/**
 * Whether deleting this repository loses something: changes that are not
 * committed, or commits that no other repository has. Fails when Git cannot tell.
 */
async function holdsUnsavedWork(checkout: string): Promise<boolean> {
  const options = await inertOptions(checkout);
  const ask = (...args: string[]) => git(checkout, [...options, ...args]);
  if ((await ask("rev-parse", "--is-bare-repository")) === "true") {
    if (!(await ask("rev-list", "--max-count=1", "--all"))) return false;
    // Without remote branches it does not say which commits another repository has.
    throw undecided(`${checkout} 是裸仓库，无法确认提交是否都已推送`);
  }
  // With a broken `.git`, Git would answer for a repository around this folder.
  if ((await realpath(await ask("rev-parse", "--show-toplevel"))) !== (await realpath(checkout)))
    throw undecided(`${checkout} 不是 Git 工作树`);
  // Submodules are checkouts of their own here; which commit one stands at belongs to this one.
  if (await ask("status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=dirty"))
    return true;
  const folder = async (option: string) =>
    realpath(resolve(await realpath(checkout), await ask("rev-parse", option)));
  const head = (await gitCommit(checkout, "HEAD")) ? ["HEAD"] : [];
  // A linked worktree's branches stay in its repository; only a detached HEAD goes with the folder.
  if ((await folder("--git-dir")) !== (await folder("--git-common-dir")))
    return Boolean(
      head.length &&
      (await ask("rev-list", "--max-count=1", "HEAD", "--not", "--branches", "--tags", "--remotes"))
    );
  if ((await gitProbe(checkout, ["rev-parse", "--verify", "--quiet", "refs/stash"])) !== undefined)
    return true;
  return Boolean(
    await ask("rev-list", "--max-count=1", ...head, "--branches", "--tags", "--not", "--remotes")
  );
}

export interface UnsavedCheckouts {
  /** Checkouts that hold work that exists nowhere else. */
  unsaved: number;
  /** Checkouts that Git could not tell about. */
  unchecked: number;
}

export async function unsavedCheckouts(task: string, checkouts: string[]): Promise<UnsavedCheckouts> {
  const found = { unsaved: 0, unchecked: 0 };
  // The owner agreed to lose what an earlier deletion left behind.
  const removed = join(task, REMOVED) + sep;
  const waiting = checkouts.filter((checkout) => !checkout.startsWith(removed));
  const check = async () => {
    for (let checkout = waiting.pop(); checkout !== undefined; checkout = waiting.pop())
      try {
        if (await holdsUnsavedWork(checkout)) found.unsaved++;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!(error instanceof GitCommandError) && code !== "ENOENT") throw error;
        // Gone meanwhile, so there is nothing to lose.
        if (await pathExists(checkout)) found.unchecked++;
      }
  };
  await Promise.all([check(), check(), check(), check()]);
  return found;
}

/**
 * Take a moved worktree out of its repository's list, or its branch would
 * count as checked out for good. The branch and its commits stay.
 */
async function forgetWorktree(checkout: string, moved: string): Promise<void> {
  const file = await readFile(join(moved, ".git"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EISDIR" || error.code === "ENOENT") return "";
    throw error;
  });
  if (!file.startsWith("gitdir: ")) return;
  const admin = resolve(checkout, file.slice("gitdir: ".length).trim());
  const read = (name: string) =>
    readFile(join(admin, name), "utf8").then(
      (text) => text.trim(),
      (error: NodeJS.ErrnoException) => {
        // The repository is gone or went away with the same folders, or this is a submodule.
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
        throw error;
      }
    );
  const [common, listed] = [await read("commondir"), await read("gitdir")];
  if (common === undefined || listed === undefined) return;
  const real = await realPlace(checkout);
  // Only this folder's own entry, and never one that a new checkout took over.
  if (resolve(admin, listed) !== join(real, ".git") || (await pathExists(checkout))) return;
  try {
    // The second one is for a locked worktree: its folder is gone all the same.
    await git(resolve(admin, common), ["worktree", "remove", "--force", "--force", real]);
  } catch (error) {
    if (!(error instanceof GitCommandError)) throw error;
    console.warn(`[formicand] 未能注销已清理的工作树 ${checkout}`, error);
  }
}

/** The real path of a folder that was moved away: Git lists worktrees by it. */
async function realPlace(path: string): Promise<string> {
  let parent = dirname(path);
  while (!(await pathExists(parent))) parent = dirname(parent);
  return join(await realpath(parent), relative(parent, path));
}

/** A file in it is open, which Windows lets nobody move. */
const HELD = ["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"];

/**
 * Move a conversation's scratch files aside for deletion, at once and each
 * folder whole or not at all, so the conversation may go on while they are
 * deleted. Call it with the conversation idle. `repositories`: those among the
 * files. Returns what to delete and how many folders stayed in use.
 */
export async function setScratchAside(
  task: string,
  repositories: string[]
): Promise<{ removed: string; held: number }> {
  const removed = join(task, REMOVED);
  const places = (await taskScratch(task)).filter((place) => place !== removed);
  // An Agent may have put a link there, which would lead the files elsewhere.
  if (!(await folderAt(task, REMOVED))) await rm(removed, { force: true });
  const aside = () => join(removed, randomUUID());
  // Maestro is told its folder is there. Made first: on a full disk nothing has moved when this fails.
  const empty = aside();
  await mkdir(empty, { recursive: true });
  let held = 0;
  for (const place of places) {
    const moved = aside();
    try {
      await rename(place, moved);
    } catch (error) {
      if (!HELD.includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      held++;
      continue;
    }
    if (place === join(task, MAIN_WORK)) await rename(empty, place);
    for (const repository of repositories) {
      const inside = relative(place, repository);
      if (inside.split(sep)[0] !== ".." && !isAbsolute(inside))
        await forgetWorktree(repository, join(moved, inside));
    }
  }
  return { removed, held };
}
