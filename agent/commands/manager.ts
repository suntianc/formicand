import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { RequestInputError } from "../../src/kit/request-input-error.js";
import {
  exists,
  forgetFailures,
  installedVersion,
  linuxPaths,
  ROLLBACK_NAME,
  runCommand,
  SERVICE_NAME,
  userSystemd,
  type Run
} from "../linux-install.js";
import { MAC_APP } from "../update.js";

/** What keeps the service running on this machine, and how this command starts and stops it. */
export interface ServiceManager {
  kind: "systemd" | "app" | "none";
  start(): Promise<void>;
  /** `pid` is the running service's, when it answers. */
  stop(pid: number | undefined): Promise<void>;
  restart(pid: number | undefined): Promise<void>;
}

const systemctl = (run: Run, ...args: string[]) => run("systemctl", ["--user", ...args]);

/** The process systemd runs as the service; 0 when it runs none. */
async function servicePid(): Promise<number> {
  const show = ["--user", "show", "--property=MainPID", "--value", SERVICE_NAME];
  return Number((await promisify(execFile)("systemctl", show)).stdout);
}

/** Ask a process to end and wait until it has; false when it takes too long. */
async function endProcess(pid: number): Promise<boolean> {
  for (let tries = 0; tries < 100; tries += 1) {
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

export async function serviceManager(options: {
  appRoot: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  run?: Run;
  /** The systemd service's process, for tests. */
  servicePid?: () => Promise<number>;
}): Promise<ServiceManager> {
  const { appRoot, platform = process.platform, env = process.env, home = homedir() } = options;
  const run = options.run ?? runCommand;
  if (
    platform === "linux" &&
    installedVersion(appRoot) &&
    (await exists(linuxPaths(env, home).unit)) &&
    (await userSystemd(run))
  ) {
    /** One started by hand holds the data home, and systemd neither stops it nor can start its own beside it. */
    const endOther = async (pid: number | undefined) => {
      if (pid !== undefined && pid !== (await (options.servicePid ?? servicePid)())) await endProcess(pid);
    };
    return {
      kind: "systemd",
      start: async () => {
        await forgetFailures(run);
        await systemctl(run, "start", SERVICE_NAME);
      },
      stop: async (pid) => {
        // After repeated failures the rollback service waits to start this one again, so it goes first.
        await systemctl(run, "stop", ROLLBACK_NAME);
        await systemctl(run, "stop", SERVICE_NAME);
        await endOther(pid);
      },
      restart: async (pid) => {
        await endOther(pid);
        await forgetFailures(run);
        await systemctl(run, "restart", SERVICE_NAME);
      }
    };
  }
  const app = platform === "darwin" && appRoot.endsWith(".app/Contents/Resources/app");
  if (app || (platform === "win32" && (await exists(join(appRoot, "..", "Uninstall Formicand Agent.exe")))))
    return {
      kind: "app",
      start: () =>
        app
          ? run("/usr/bin/open", ["-g", join(appRoot, "../../..")])
          : Promise.reject(new RequestInputError("请从开始菜单打开 Queen，它会启动服务")),
      stop: () =>
        Promise.reject(
          new RequestInputError(
            app ? `服务由 ${MAC_APP} 管理，请在菜单栏图标里退出它` : "服务由 Queen 管理，请在托盘图标里退出它"
          )
        ),
      // The App starts a service that ended again within seconds.
      restart: async (pid) => {
        if (pid === undefined) throw new RequestInputError("Queen 没有运行，请先打开它");
        process.kill(pid, "SIGTERM");
      }
    };
  const byHand = () =>
    Promise.reject(new RequestInputError("这台机器上没有后台服务，请运行 queen serve 直接启动"));
  return {
    kind: "none",
    start: byHand,
    stop: async (pid) => {
      if (pid !== undefined) await endProcess(pid);
    },
    restart: byHand
  };
}
