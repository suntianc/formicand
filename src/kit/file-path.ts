import { isAbsolute, relative, sep } from "node:path";

/** Whether `path` is `root` or lies inside it, compared as written (no links resolved). */
export function containsFilePath(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
