import { fileURLToPath } from "node:url";
import { constants, type Stats } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { containedFile, inside, pathParts, UnsafePath } from "./contained-path.js";

/** The reference names no file in the project. */
export class ProjectFileMissing extends Error {}

/** A path that names no file: absent, through a file, a link loop, too long or malformed. */
const MISSING = ["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG", "EINVAL"];

function missing(error: unknown): boolean {
  return MISSING.includes((error as NodeJS.ErrnoException).code ?? "");
}

/**
 * An absolute local path: `/…` or a drive path. Network shares (`//host`,
 * `\\host`) are refused, so opening a reference never contacts another machine.
 */
export function localAbsolutePath(path: string): boolean {
  return /^(?:\/(?![/\\])|[a-zA-Z]:[/\\])/.test(path) && isAbsolute(path) && !/[\x00-\x1f\x7f]/.test(path);
}

/** The project-relative form of an absolute path inside the folder (`""` for the folder itself). */
async function projectRelative(projectDirectory: string, path: string): Promise<string | undefined> {
  const roots = [projectDirectory, await realpath(projectDirectory)];
  const root = roots.find((candidate) => inside(candidate, path));
  return root === undefined ? undefined : relative(root, path).split(sep).join("/");
}

/** A regular file of the project folder, reached without links and never inside `.git`. */
async function projectFile(root: string, path: string): Promise<{ absolutePath: string; stat: Stats }> {
  if (pathParts(path).includes(".git")) throw new UnsafePath(`unsafe path: ${path}`);
  try {
    return await containedFile(root, path);
  } catch (error) {
    if (missing(error)) throw new ProjectFileMissing(`项目里没有这个文件：${path}`);
    throw error;
  }
}

/**
 * A readable regular file anywhere on this machine, served from its real path
 * since files are opened without following links. A path that turns out to
 * be inside the project keeps the project's rules.
 */
async function localFile(root: string, path: string): Promise<{ absolutePath: string; stat: Stats }> {
  let real: string;
  try {
    real = await realpath(path);
  } catch (error) {
    if (missing(error)) throw new ProjectFileMissing(`找不到这个文件：${path}`);
    throw error;
  }
  if (inside(root, real)) return projectFile(root, relative(root, real).split(sep).join("/"));
  const details = await stat(real);
  if (!details.isFile()) throw new UnsafePath(`not a regular file: ${path}`);
  await access(real, constants.R_OK);
  return { absolutePath: real, stat: details };
}

/**
 * A file to preview read-only. A relative path, or an absolute one inside the
 * session's project folder, is a regular file of that folder, reached without
 * links and never inside `.git`; any other absolute path is a readable
 * regular file anywhere on this machine.
 */
export async function resolveProjectFile(
  projectDirectory: string,
  path: string
): Promise<{ absolutePath: string; stat: Stats }> {
  const root = await realpath(projectDirectory);
  if (!localAbsolutePath(path)) return projectFile(root, path);
  const local = await projectRelative(projectDirectory, path);
  return local === undefined ? localFile(root, path) : projectFile(root, local);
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
  const local = await projectRelative(projectDirectory, text);
  if (local === undefined) return localAbsolutePath(text) ? text : undefined;
  return local || undefined;
}
