/** Match local drive paths independently of the system hosting the renderer. */
export const isDrivePath = (path) => /^[a-z]:[\\/]/i.test(path);

export function normalizeDrivePath(path) {
  return isDrivePath(path) ? path[0].toUpperCase() + path.slice(1).replaceAll("\\", "/") : path;
}
