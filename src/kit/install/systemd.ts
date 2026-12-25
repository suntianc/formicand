import { rm } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { endProcess, type Supervisor, type SupervisorOptions } from "./supervisor.js";
import {
  type InstallPaths,
  PREVIOUS,
  type Product,
  programOf,
  readOptional,
  replaceFile,
  shellQuote
} from "./versions.js";
import { pathExists } from "../path-exists.js";

/**
 * On Linux a systemd user service starts the program at login and again
 * whenever it exits, which is also how a new version takes over. If a new
 * version keeps failing to start, systemd gives up on the service and starts
 * the recovery service (recover.sh): with `previous` kept it runs that
 * version's `rollback` command, which goes back and starts the service again;
 * otherwise it waits half a minute and starts the service again, so a service
 * that fails for another reason keeps being retried.
 */

export const serviceName = ({ id }: Product) => `${id}.service`;
export const rollbackName = ({ id }: Product) => `${id}-rollback.service`;
const RECOVER = "recover.sh";

type Installed = Pick<InstallPaths, "root" | "product" | "platform">;

/** A path as a systemd setting reads it, with its specifiers kept literal. */
const unitPath = (value: string) => value.replaceAll("%", "%%");
/** One word of a systemd command line: quoted, with its specifiers, variables and escapes kept literal. */
const unitWord = (value: string) =>
  `"${unitPath(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("$", "$$$$")}"`;

/**
 * Five starts within two minutes and systemd gives up and starts the rollback
 * service. A command an Agent ran that takes too much memory ends alone,
 * without the service.
 */
export function serviceUnit(paths: Installed): string {
  const { node, entry } = programOf(paths);
  return `[Unit]
Description=${paths.product.description}
Documentation=https://github.com/suntianc/formicand
After=network-online.target graphical-session.target
StartLimitIntervalSec=120
StartLimitBurst=5
OnFailure=${rollbackName(paths.product)}

[Service]
Type=simple
ExecStart=${unitWord(node)} ${unitWord(entry)} serve
Restart=always
RestartSec=5
OOMPolicy=continue
${paths.product.leavesWork ? "KillMode=process\n" : ""}
[Install]
WantedBy=default.target
`;
}

/** Started by systemd when the service keeps failing; see recoverScript. */
export function rollbackUnit({ root, product }: Installed): string {
  return `[Unit]
Description=${product.description}: recover a service that keeps failing to start

[Service]
Type=oneshot
ExecStart=/bin/sh ${unitWord(join(root, RECOVER))}
`;
}

/**
 * Goes back with the previous version's own program while an update keeps
 * a working one; otherwise, or when that fails, starts the service again
 * after a pause.
 */
export function recoverScript({ root, product }: Installed): string {
  return `#!/bin/sh
root=${shellQuote(root)}
previous="$root/${PREVIOUS}"
if [ -x "$previous/node/bin/node" ] && "$previous/node/bin/node" "$previous/app/${product.entry}" rollback; then
  exit 0
fi
sleep 30
systemctl --user reset-failed ${serviceName(product)}
exec systemctl --user start ${serviceName(product)}
`;
}

export function systemd({
  paths,
  env,
  home,
  exec,
  cgroup = () => readOptional("/proc/self/cgroup")
}: SupervisorOptions): Supervisor {
  const service = serviceName(paths.product);
  const rollback = rollbackName(paths.product);
  const folder = join(env.XDG_CONFIG_HOME || join(home, ".config"), "systemd/user");
  const unit = join(folder, service);
  const rollbackFile = join(folder, rollback);
  const systemctl = (...args: string[]) => exec("systemctl", ["--user", ...args]);

  /**
   * Lets systemd start the service however often it failed or was started just
   * before. A unit it has not loaded yet, as on a first install, has nothing to
   * forget, which systemctl reports as an error.
   */
  async function forgetFailures() {
    try {
      await systemctl("reset-failed", service);
    } catch (error) {
      if (!(error as { stderr?: string }).stderr?.includes("not loaded")) throw error;
    }
  }

  /** One started by hand holds the data home, and systemd neither stops it nor can start its own beside it. */
  async function endOther(pid: number | undefined) {
    if (pid === undefined) return;
    // 0 when systemd runs none.
    const { stdout } = await systemctl("show", "--property=MainPID", "--value", service);
    if (pid !== Number(stdout)) await endProcess(pid);
  }

  async function endAll() {
    try {
      await systemctl("kill", service);
    } catch (error) {
      // systemctl fails when the service has no process.
      if (typeof (error as { code?: unknown }).code !== "number") throw error;
    }
  }

  async function available() {
    try {
      await systemctl("show-environment");
      return true;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      // No systemctl at all, or no user manager for this login.
      if (code === "ENOENT" || typeof code === "number") return false;
      throw error;
    }
  }

  return {
    available,
    installed: () => pathExists(unit),
    async write() {
      await replaceFile(join(paths.root, RECOVER), recoverScript(paths), 0o755);
      const changed = [
        await replaceFile(unit, serviceUnit(paths), 0o644),
        await replaceFile(rollbackFile, rollbackUnit(paths), 0o644)
      ];
      if (changed.includes(true)) await systemctl("daemon-reload");
    },
    startedThis: async () => (await cgroup())?.includes(`/${service}`) ?? false,
    async enable(pid) {
      await endOther(pid);
      await forgetFailures();
      await systemctl("enable", service);
      await systemctl("restart", service);
    },
    async start() {
      await forgetFailures();
      await systemctl("start", service);
    },
    async stop(pid) {
      // After repeated failures the rollback service waits to start this one again, so it goes first.
      await systemctl("stop", rollback);
      // Asked while the service still runs: once it has stopped its own process looks like another's,
      // and by then the number may be another program's.
      await endOther(pid);
      await systemctl("stop", service);
    },
    async restart(pid) {
      await endOther(pid);
      await forgetFailures();
      await systemctl("restart", service);
    },
    async remove() {
      const managed = (await pathExists(unit)) && (await available());
      if (managed) {
        // What it left at work goes as well, as its program is about to.
        if (paths.product.leavesWork) await endAll();
        await systemctl("disable", "--now", service);
      }
      await rm(unit, { force: true });
      await rm(rollbackFile, { force: true });
      if (managed) await systemctl("daemon-reload");
      return undefined;
    },
    logs: (lines, follow) => ({
      command: "journalctl",
      args: ["--user", "-u", service, "-n", String(lines), "--no-pager", ...(follow ? ["-f"] : [])]
    }),
    async unattended() {
      try {
        const { stdout } = await exec("loginctl", ["show-user", userInfo().username, "--property=Linger"]);
        return stdout.trim() === "Linger=yes";
      } catch (error) {
        const { code } = error as { code?: unknown };
        if (code === "ENOENT" || typeof code === "number") return undefined;
        throw error;
      }
    },
    allowUnattended: "执行 sudo loginctl enable-linger $USER"
  };
}
