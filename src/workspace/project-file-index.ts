import { execFile } from "node:child_process";
import { readdir, realpath } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { containedDirectory, containedFile, pathParts, UnsafePath } from "./contained-path.js";

const run = promisify(execFile);

const FILE_LIMIT = 50_000;
const FILE_CACHE_MS = 15_000;
const SKIPPED_FOLDERS = new Set([
  ".git",
  "node_modules",
  ".formicand",
  "dist",
  "build",
  ".next",
  "target",
  ".venv"
]);

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const PAGE_SIZE = 30;

// Keep the browser's sorted view for the lifetime of the same immutable Git/walk listing.
// Do not reorder the shared listing used by mentions and reference resolution.
const listings = new WeakMap<readonly string[], readonly string[]>();
function browsePaths(files: readonly string[]) {
  const cached = listings.get(files);
  if (cached) return cached;
  const paths = files
    .filter((path) => {
      try {
        return (
          path.length <= 4096 && !pathParts(path).some((part) => part === ".git" || part === ".formicand")
        );
      } catch (error) {
        if (error instanceof UnsafePath) return false;
        throw error;
      }
    })
    .sort(byName.compare);
  listings.set(files, paths);
  return paths;
}

/** Browse one level of the existing project index, or search names and paths across the project. */
export function projectFilePage(files: readonly string[], folder: string, query: string, offset: number) {
  const term = query.trim().toLowerCase();
  const prefix = folder ? folder + "/" : "";
  const directories = new Map<string, number>();
  const paths: string[] = [];
  for (const path of browsePaths(files)) {
    if (term ? !path.toLowerCase().includes(term) : !path.startsWith(prefix)) continue;
    const slash = term ? -1 : path.indexOf("/", prefix.length);
    if (slash < 0) paths.push(path);
    else {
      const name = path.slice(0, slash);
      directories.set(name, (directories.get(name) ?? 0) + 1);
    }
  }
  const total = directories.size + paths.length;
  const start = Math.min(offset, total);
  const rows = [...Array.from(directories.keys()).sort(byName.compare), ...paths]
    .slice(start, start + PAGE_SIZE)
    .map((path) => ({ path, count: directories.get(path) }));
  return { rows, total, offset: start, pageSize: PAGE_SIZE, limited: files.length >= FILE_LIMIT };
}

/** Subsequence match: lower is better, undefined when the letters are not all there in order. */
export function fuzzyScore(path: string, query: string): number | undefined {
  if (!query) return path.split("/").length * 10 + path.length / 100;
  const haystack = path.toLowerCase();
  const needle = query.toLowerCase();
  const name = basename(haystack);
  if (name.startsWith(needle)) return name.length / 100;
  const inName = name.indexOf(needle);
  if (inName >= 0) return 1 + inName / 100;
  const inPath = haystack.indexOf(needle);
  if (inPath >= 0) return 2 + inPath / 1000;
  let at = 0;
  let gaps = 0;
  for (const char of needle) {
    const next = haystack.indexOf(char, at);
    if (next < 0) return undefined;
    gaps += next - at;
    at = next + 1;
  }
  return 3 + gaps / 100;
}

/**
 * The files of a project folder, as Git sees them (tracked plus untracked,
 * ignored ones left out), or a bounded walk when the folder is not a
 * repository. One short-lived listing per folder serves the composer's `@`
 * menu and file-reference lookup alike.
 */
export function createProjectFileIndex() {
  const cache = new Map<string, { at: number; files: Promise<string[]> }>();

  async function walk(root: string): Promise<string[]> {
    const files: string[] = [];
    const queue = [root];
    while (queue.length && files.length < FILE_LIMIT) {
      const folder = queue.shift()!;
      let entries;
      try {
        entries = await readdir(folder, { withFileTypes: true });
      } catch (error) {
        // A folder the user cannot read is left out of the list, as git would.
        if (["EACCES", "EPERM", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
        throw error;
      }
      for (const entry of entries) {
        if (files.length >= FILE_LIMIT) break;
        if (entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name)) queue.push(join(folder, entry.name));
        else if (entry.isFile()) files.push(relative(root, join(folder, entry.name)).split(sep).join("/"));
      }
    }
    return files;
  }

  async function listFiles(root: string): Promise<string[]> {
    try {
      const { stdout } = await run("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
        cwd: root,
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024
      });
      return stdout.split("\0").filter(Boolean).slice(0, FILE_LIMIT);
      // eslint-disable-next-line no-restricted-syntax -- 不是 Git 仓库或没装 git 时改为直接遍历目录
    } catch {
      return walk(root);
    }
  }

  function files(root: string): Promise<string[]> {
    const cached = cache.get(root);
    if (cached && Date.now() - cached.at < FILE_CACHE_MS) return cached.files;
    const listed = listFiles(root);
    cache.set(root, { at: Date.now(), files: listed });
    // A failed listing is not kept, so the next call tries again; the caller sees the error.
    // eslint-disable-next-line no-restricted-syntax -- 错误由等待 listed 的调用方收到，这里只清掉缓存
    listed.catch(() => cache.delete(root));
    return listed;
  }

  // Git also indexes links, submodules and tracked files missing from the worktree.
  // Check only the visible page. Keeping unavailable rows preserves pagination.
  async function browse(root: string, folder: string, query: string, offset: number) {
    const page = projectFilePage(await files(root), folder, query, offset);
    const base = await realpath(root);
    const rows = await Promise.all(
      page.rows.map(async (row) => {
        try {
          if (row.count !== undefined) {
            await containedDirectory(base, pathParts(row.path));
            return row;
          }
          const { stat } = await containedFile(base, row.path);
          return { ...row, size: stat.size, mtimeMs: stat.mtimeMs };
        } catch (error) {
          if (
            error instanceof UnsafePath ||
            ["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")
          )
            return { path: row.path, unavailable: true };
          throw error;
        }
      })
    );
    return { ...page, rows };
  }

  return {
    files,
    browse,

    /** Files whose path matches the query, best first. */
    async search(root: string, query: string, limit: number): Promise<string[]> {
      const scored = (await files(root)).flatMap((path) => {
        const score = fuzzyScore(path, query);
        return score === undefined ? [] : [{ path, score }];
      });
      scored.sort((a, b) => a.score - b.score || a.path.localeCompare(b.path));
      return scored.slice(0, limit).map((entry) => entry.path);
    },

    /**
     * The listed files a partial reference can mean: those ending in the whole
     * reference, else those with its file name. A reply often names a file by
     * a shortened path or by its name alone.
     */
    async candidates(root: string, reference: string, limit: number): Promise<string[]> {
      const listed = await files(root);
      const tail = listed.filter((path) => path === reference || path.endsWith(`/${reference}`));
      const name = basename(reference);
      const found = tail.length ? tail : listed.filter((path) => basename(path) === name);
      return found.sort((a, b) => a.length - b.length || a.localeCompare(b)).slice(0, limit);
    }
  };
}

export type ProjectFileIndex = ReturnType<typeof createProjectFileIndex>;
