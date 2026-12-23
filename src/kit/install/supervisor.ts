import { readdir, readlink, realpath } from "node:fs/promises";
import { sep } from "node:path";
import { userInfo } from "node:os";
import { launchd } from "./launchd.js";
import { systemd } from "./systemd.js";
import { endAllScript, keeper, powershell } from "./windows.js";
import type { Exec, InstallPaths, Launch } from "./versions.js";

/** What this system keeps an installed service running with. */
export interface Supervisor {
  /** Whether it can run the service for this login. */
  available(): Promise<boolean>;
  /** Write what it starts the service from, when a version changes it. */
  write(): Promise<void>;
  /** Whether that has been written. */
  installed(): Promise<boolean>;
  /** Whether this process is the service it started, and so comes back after exiting. */
  startedThis(): Promise<boolean>;
  /**
   * Run the service now, onto the current version, and at every login. `pid`
   * is the running service's, here and below, when it answers; it may have
   * been started by hand.
   */
  enable(pid: number | undefined): Promise<void>;
  start(): Promise<void>;
  stop(pid: number | undefined): Promise<void>;
  restart(pid: number | undefined): Promise<void>;
  /** Stop the service for good and delete what `write` wrote. Returns what only the owner can delete, if anything. */
  remove(): Promise<string | undefined>;
  /** The program that prints the last lines of its log, or the file it goes to. */
  logs(lines: number, follow: boolean): { command: string; args: string[] } | { file: string };
  /** Whether it also runs the service while nobody is logged in; undefined when that cannot be told. */
  unattended(): Promise<boolean | undefined>;
  /** What the owner does to have it so, after “请”. */
  allowUnattended: string;
}

export interface SupervisorOptions {
  paths: InstallPaths;
  env: NodeJS.ProcessEnv;
  home: string;
  exec: Exec;
  /** This process's control groups, which name the systemd unit that started it; read from /proc by default. */
  cgroup?: () => Promise<string | undefined>;
  /** Starts a program that outlives this one. */
  launch?: Launch;
  /** Ends the service on Windows, whose processes get no request to end; it is stopped short without this. */
  end?: (pid: number) => Promise<unknown>;
}

/** The supervisor of a system, or undefined where the service is only run by hand. */
export function supervisorFor(platform: NodeJS.Platform, options: SupervisorOptions): Supervisor | undefined {
  if (platform === "linux") return systemd(options);
  if (platform === "darwin") return launchd(options);
  return platform === "win32" ? keeper(options) : undefined;
}

/** Ask a process to end and wait until it has; false when it takes too long. */
export async function endProcess(pid: number): Promise<boolean> {
  for (let tries = 0; tries < 300; tries += 1) {
    try {
      process.kill(pid, tries ? 0 : "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

/** Every process of this user that the system names the program of. */
async function* programs(
  exec: Exec,
  platform: NodeJS.Platform
): AsyncGenerator<[pid: number, program: string]> {
  if (platform === "linux") {
    // A small server may have no ps, and the one it has cuts the name short.
    const names = await readdir("/proc").catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    for (const name of names) {
      if (!/^\d+$/.test(name)) continue;
      try {
        yield [Number(name), await readlink(`/proc/${name}/exe`)];
      } catch (error) {
        // Another user's, one of the kernel's, or gone meanwhile.
        if (!["EACCES", "EPERM", "ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? ""))
          throw error;
      }
    }
    return;
  }
  const { stdout } = await exec("ps", ["-U", String(userInfo().uid), "-o", "pid=,comm="]);
  for (const line of stdout.split("\n")) {
    const found = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (found) yield [Number(found[1]), found[2]];
  }
}

/** Ask everything of this user's that runs a program inside `root` to end, but not this command itself. */
export async function endProgramsIn(root: string, exec: Exec, platform: NodeJS.Platform): Promise<void> {
  if (platform === "win32") {
    await powershell(exec, endAllScript(root));
    return;
  }
  // A link to the folder shows in some of the names and not in others.
  const inside = [root, await realpath(root)].map((folder) => folder + sep);
  for await (const [pid, program] of programs(exec, platform))
    if (pid !== process.pid && inside.some((folder) => program.startsWith(folder))) await endProcess(pid);
}
