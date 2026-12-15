import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { ProjectDataConflictError } from "../domain/project-ledger.js";
import { withFileLock } from "../storage/file-lock.js";
import { LocalWorkspaceStore } from "../workspace/workspace-store.js";
import { git, gitWorktrees, workingPreview } from "../workspace/development-workspace.js";
import {
  directAdmin,
  disconnected,
  originalCommit,
  pruneDirectLeftovers,
  removeDirectCheckout,
  savedStamp
} from "./direct-workspace-service.js";
import { directDrafts } from "./direct-draft-index.js";
import { HttpError } from "./http.js";

const hash = /^[a-f0-9]{64}$/;
const bundle = /^saved-[a-zA-Z0-9]{6}$/;
const transfer = /^development_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const savedBranch = /^formicand\/saved\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const missing = () => new HttpError(404, "草稿不存在或已变更，请重新打开列表", "draft_missing");

async function stat(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}

/** Saved checkouts either stayed in place after their task was deleted or
 * moved into a saved-XXXXXX folder. Never accept a path from the renderer. */
export function createDirectDrafts(developmentRoot: string, workspaceRoot: string) {
  const root = join(developmentRoot, "direct");
  const store = new LocalWorkspaceStore(workspaceRoot);
  async function active() {
    const owners = await store.projectTaskKeys();
    const result = new Set<string>();
    for (let i = 0; i < owners.length; i += 16) {
      const paths = await Promise.all(
        owners
          .slice(i, i + 16)
          .map(({ projectId, taskId }) => directDrafts({ developmentRoot }, projectId, taskId).directories())
      );
      for (const directory of paths.flat()) result.add(directory);
    }
    return result;
  }

  async function identify(directory: string) {
    const info = await stat(directory);
    if (!info?.isDirectory()) return;
    if (dirname(directory) === root) {
      const marker = directory + ".saved";
      if (
        !(await stat(marker))?.isFile() ||
        (await readFile(marker, "utf8")) !== (await savedStamp(directory, workspaceRoot))
      )
        return;
    }
    const pointer = await stat(join(directory, ".git"));
    if (pointer && !pointer.isFile()) return;
    const admin = await directAdmin(directory);
    const name =
      admin && basename(dirname(dirname(admin))) === ".git"
        ? basename(dirname(dirname(dirname(admin))))
        : basename(directory).slice(0, 12);
    const head = admin && join(admin, "HEAD");
    const ref = head && (await stat(head))?.isFile() ? await readFile(head, "utf8") : undefined;
    const id = createHash("sha256")
      .update(JSON.stringify([directory, info.dev, info.ino, info.birthtimeMs, admin, ref]))
      .digest("hex");
    return { id, directory, name, modifiedAt: info.mtimeMs };
  }

  async function list() {
    if (!(await stat(root))?.isDirectory()) return [];
    const directories = [];
    const items = await readdir(root, { withFileTypes: true });
    const markers = new Set(items.filter((item) => item.isFile()).map((item) => item.name));
    for (const item of items) {
      if (!item.isDirectory()) continue;
      const parent = join(root, item.name);
      if (hash.test(item.name) && markers.has(item.name + ".saved")) directories.push(parent);
      if (bundle.test(item.name)) {
        for (const entry of await readdir(parent, { withFileTypes: true }))
          if (entry.isDirectory() && (hash.test(entry.name) || transfer.test(entry.name)))
            directories.push(join(parent, entry.name));
      }
    }
    if (!directories.length) return [];
    const owned = await active();
    const drafts = [];
    for (const directory of directories) {
      if (owned.has(directory)) continue;
      try {
        const draft = await identify(directory);
        if (draft) drafts.push(draft);
      } catch (error) {
        // A damaged Git pointer must neither authorize deletion nor hide the other drafts.
        if (error instanceof ProjectDataConflictError && error.code === "direct_drift") {
          console.warn("[formicand] 跳过 Git 登记损坏的草稿", directory);
          continue;
        }
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return drafts.sort((a, b) => b.modifiedAt - a.modifiedAt);
  }

  async function access(id: string, discard: boolean) {
    const draft = (await list()).find((entry) => entry.id === id);
    if (!draft) throw missing();
    const { directory } = draft;
    const parent = dirname(directory);
    const { result, repository } = await withFileLock(directory, async () => {
      // Recheck both ownership and identity under the same lock as Direct.
      if (
        !(await stat(root))?.isDirectory() ||
        !(await stat(parent))?.isDirectory() ||
        (await identify(directory))?.id !== id ||
        (await active()).has(directory)
      )
        throw missing();
      const entries = (await disconnected(directory)) ? [] : await gitWorktrees(directory);
      const here = await realpath(directory);
      const site = entries.slice(1).find((entry) => resolve(entry.directory) === here);
      if (!site) {
        // A disconnected checkout was moved out of its old path without Git.
        // Even after the repository returns, its registration names the old path.
        if (entries.length && parent === root) throw new HttpError(409, "草稿工作树登记已变更，请先核对文件");
        if (discard) await rm(directory, { recursive: true, force: true, maxRetries: 3 });
      } else {
        const branch = await git(directory, ["branch", "--show-current"]);
        if (site.branch !== "refs/heads/" + branch) throw missing();
        let base: string | undefined;
        if (hash.test(basename(directory))) base = originalCommit(directory, branch);
        else if (!savedBranch.test(branch) && branch !== "formicand/development/" + basename(directory))
          base = originalCommit(undefined, branch);
        if (discard) {
          if (site.locked) throw new HttpError(409, "工作树已锁定，请先解除 Git 锁");
          await removeDirectCheckout(entries[0].directory, directory, branch);
        } else if (base) {
          const { files, patch, truncated } = await workingPreview(directory, base);
          return {
            result: { files: files.slice(0, 100), patch, truncated: truncated || files.length > 100 }
          };
        }
      }
      if (discard && parent === root) await rm(directory + ".saved", { force: true });
      if (discard) return { result: { deleted: true }, repository: entries[0]?.directory };
      // The original Git history may be gone. Only list the surviving files.
      const files = (await readdir(directory)).filter((file) => file !== ".git");
      return { result: { files: files.slice(0, 100), truncated: files.length > 100 } };
    });
    if (discard && parent !== root) {
      await rmdir(parent).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY") throw error;
      });
    }
    // An archived copy moved without Git leaves its old registration behind.
    if (repository) {
      const name = basename(directory);
      await pruneDirectLeftovers(developmentRoot, repository, hash.test(name) ? name : undefined);
    }
    return result;
  }

  return { list, preview: (id: string) => access(id, false), discard: (id: string) => access(id, true) };
}
