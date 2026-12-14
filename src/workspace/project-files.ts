import { fileURLToPath } from "node:url";
import type { Stats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { containedFile, inside, pathParts, UnsafePath } from "./contained-path.js";

/** The reference names no file in the project. */
export class ProjectFileMissing extends Error {}

const MISSING = ["ENOENT", "ENOTDIR"];

/**
 * An absolute local path: `/…` or a drive path. Network shares (`//host`,
 * `\\host`) are refused, so opening a reference never contacts another machine.
 */
export function localAbsolutePath(path: string): boolean {
  return /^(?:\/(?![/\\])|[a-zA-Z]:[/\\])/.test(path) && isAbsolute(path) && !/[\x00-\x1f\x7f]/.test(path);
}

/** A regular file anywhere on this machine, links followed, for a read-only preview. */
async function localFile(path: string): Promise<{ absolutePath: string; stat: Stats }> {
  let details: Stats;
  try {
    details = await stat(path);
  } catch (error) {
    if (MISSING.includes((error as NodeJS.ErrnoException).code ?? ""))
      throw new ProjectFileMissing(`找不到这个文件：${path}`);
    throw error;
  }
  if (!details.isFile()) throw new UnsafePath(`not a regular file: ${path}`);
  return { absolutePath: path, stat: details };
}

/**
 * A file to preview read-only. A relative path is a regular file of the
 * session's project folder, reached without links and never inside `.git`;
 * an absolute path is any regular file on this machine.
 */
export async function resolveProjectFile(
  projectDirectory: string,
  path: string
): Promise<{ absolutePath: string; stat: Stats }> {
  if (localAbsolutePath(path)) return localFile(path);
  if (pathParts(path).includes(".git")) throw new UnsafePath(`unsafe path: ${path}`);
  const root = await realpath(projectDirectory);
  try {
    return await containedFile(root, path);
  } catch (error) {
    if (MISSING.includes((error as NodeJS.ErrnoException).code ?? ""))
      throw new ProjectFileMissing(`项目里没有这个文件：${path}`);
    throw error;
  }
}

/** Changes whenever the file is replaced or rewritten. */
export function projectFileVersion(stat: Stats): string {
  return `${stat.ino}-${stat.size}-${Math.floor(stat.mtimeMs)}`;
}

function normalizeReference(reference: string): string | undefined {
  const trimmed = reference.trim();
  if (!/^file:\/\//i.test(trimmed)) return trimmed;
  const match = /^file:\/\/(?:localhost)?(\/(?![/\\]).*)$/i.exec(trimmed);
  if (!match) return undefined;
  const [raw] = trimmed.split("#");
  let local = raw;
  try {
    decodeURIComponent(raw);
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
    // Older replies can contain literal percent signs in filenames.
    local = raw.replaceAll("%", "%25");
  }
  try {
    const path = fileURLToPath(local.replaceAll("?", "%3F"));
    return /[\x00-\x1f\x7f]/.test(path) ? undefined : path;
  } catch (error) {
    if (error instanceof TypeError) return undefined;
    throw error;
  }
}

/**
 * The path a reply wrote, in the form `resolveProjectFile` takes: `./a` and
 * `a` and an absolute path inside the folder become project-relative; an
 * absolute path elsewhere stays absolute.
 */
export async function projectReference(
  projectDirectory: string,
  reference: string
): Promise<string | undefined> {
  const text = normalizeReference(reference);
  if (!text) return undefined;
  if (!isAbsolute(text)) {
    const clean = text.replace(/^(\.\/)+/, "");
    return clean || undefined;
  }
  const roots = [projectDirectory, await realpath(projectDirectory)];
  const root = roots.find((candidate) => inside(candidate, text));
  if (!root) return localAbsolutePath(text) ? text : undefined;
  const local = relative(root, text).split(sep).join("/");
  return local || undefined;
}
