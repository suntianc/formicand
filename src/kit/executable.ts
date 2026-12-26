import { access, constants, stat } from "node:fs/promises";
import { delimiter, join } from "node:path";

/** The first executable of this name on PATH, or undefined. On Windows it has one of the extensions a terminal adds. */
export async function findExecutable(command: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const names =
    process.platform === "win32" && !/\.(?:exe|cmd|bat)$/i.test(command)
      ? [".exe", ".cmd", ".bat"].map((end) => command + end)
      : [command];
  // A copy of the environment on Windows has it as Path.
  for (const directory of (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean))
    for (const name of names) {
      const candidate = join(directory, name);
      try {
        await access(candidate, constants.X_OK);
        if ((await stat(candidate)).isFile()) return candidate;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "EACCES" && code !== "EPERM" && code !== "ENOTDIR") throw error;
      }
    }
  return undefined;
}
