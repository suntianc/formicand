import type { Exec, InstallPaths } from "./versions.js";
import { systemd } from "./systemd.js";

/** What this system keeps an installed service running with. */
export interface Supervisor {
  kind: "systemd";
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
  /** Stop the service for good and delete what `write` wrote. */
  remove(): Promise<void>;
  /** The program that prints the last lines of its log, or the file it goes to. */
  logs(lines: number, follow: boolean): { command: string; args: string[] } | { file: string };
  /** Whether it also runs the service while nobody is logged in; undefined when that cannot be told. */
  unattended(): Promise<boolean | undefined>;
  /** What the owner types to have it so. */
  allowUnattended: string;
}

export interface SupervisorOptions {
  paths: InstallPaths;
  env: NodeJS.ProcessEnv;
  home: string;
  exec: Exec;
  /** This process's control groups, which name the systemd unit that started it; read from /proc by default. */
  cgroup?: () => Promise<string | undefined>;
}

/** The supervisor of a system, or undefined where the service is only run by hand. */
export function supervisorFor(platform: NodeJS.Platform, options: SupervisorOptions): Supervisor | undefined {
  return platform === "linux" ? systemd(options) : undefined;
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
