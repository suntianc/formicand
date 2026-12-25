import { rm } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { endProcess, type Supervisor, type SupervisorOptions } from "./supervisor.js";
import { type InstallPaths, PREVIOUS, type Product, programOf, replaceFile, shellQuote } from "./versions.js";
import { pathExists } from "../path-exists.js";

/**
 * On a Mac a launch agent starts the program when its user logs in and again
 * whenever it exits. launchd never gives up on it, so run.sh counts the starts
 * of a version an update just put in place: at the fifth within two minutes it
 * runs the version before it, whose `rollback` command goes back.
 */

export const agentLabel = ({ id }: Product) => `io.github.suntianc.${id}`;
const RUN = "run.sh";
const LOG = "service.log";
/** Once the log is this long the next start begins another, and keeps this one as the last. */
const LOG_BYTES = 8 * 1024 * 1024;

type Installed = Pick<InstallPaths, "root" | "product" | "platform">;

export function runScript(paths: Installed): string {
  const { node, entry } = programOf(paths);
  return `#!/bin/sh
root=${shellQuote(paths.root)}
log="$root/${LOG}"
if [ -f "$log" ] && [ "$(stat -f %z "$log")" -gt ${String(LOG_BYTES)} ]; then mv -f "$log" "$log.1"; fi
exec >>"$log" 2>&1
previous="$root/${PREVIOUS}"
starts="$root/starts"
if [ -x "$previous/node/bin/node" ]; then
  now=$(date +%s)
  recent=$( (cat "$starts" 2>/dev/null; echo "$now") | awk -v since=$((now - 120)) '$1 > since')
  if [ "$(echo "$recent" | wc -l)" -ge 5 ]; then
    rm -f "$starts"
    "$previous/node/bin/node" "$previous/app/${paths.product.entry}" rollback
  else
    echo "$recent" >"$starts"
  fi
else
  rm -f "$starts"
fi
exec ${shellQuote(node)} ${shellQuote(entry)} serve
`;
}

const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function agentPlist({ root, product }: Installed): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${agentLabel(product)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>${xml(join(root, RUN))}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>ExitTimeOut</key>
  <integer>60</integer>
${product.leavesWork ? "  <key>AbandonProcessGroup</key>\n  <true/>\n" : ""}</dict>
</plist>
`;
}

export function launchd({ paths, env, home, exec }: SupervisorOptions): Supervisor {
  const label = agentLabel(paths.product);
  const user = userInfo();
  const domain = `gui/${String(user.uid)}`;
  const service = `${domain}/${label}`;
  const plist = join(home, "Library/LaunchAgents", `${label}.plist`);

  /** What launchd says of the user's session or a service in it; undefined when it has none. */
  async function described(target: string): Promise<string | undefined> {
    try {
      return (await exec("launchctl", ["print", target])).stdout;
    } catch (error) {
      if (typeof (error as { code?: unknown }).code !== "number") throw error;
      return undefined;
    }
  }

  async function load() {
    // One turned off in the system's login items would not start.
    await exec("launchctl", ["enable", service]);
    await exec("launchctl", ["bootstrap", domain, plist]);
  }

  /** Ends the service and waits until launchd has let go of it, as one still ending cannot be loaded again. */
  async function unload() {
    if ((await described(service)) === undefined) return;
    try {
      await exec("launchctl", ["bootout", service]);
    } catch (error) {
      // It also fails when the service is only taking its time.
      if (typeof (error as { code?: unknown }).code !== "number") throw error;
    }
    for (let tries = 0; tries < 350; tries += 1) {
      if ((await described(service)) === undefined) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`launchd 没能停下 ${label}`);
  }

  /** One started by hand holds the data home, and launchd neither stops it nor can start its own beside it. */
  async function endOther(pid: number | undefined) {
    if (pid === undefined) return;
    const running = /^\s*pid = (\d+)$/m.exec((await described(service)) ?? "")?.[1];
    if (pid !== Number(running)) await endProcess(pid);
  }

  async function start() {
    if ((await described(service)) === undefined) await load();
    else await exec("launchctl", ["kickstart", service]);
  }

  return {
    // A login by SSH alone has no session for it.
    available: async () => (await described(domain)) !== undefined,
    installed: () => pathExists(plist),
    async write() {
      await replaceFile(join(paths.root, RUN), runScript(paths), 0o755);
      await replaceFile(plist, agentPlist(paths), 0o644);
    },
    startedThis: () => Promise.resolve(env.XPC_SERVICE_NAME === label),
    async enable(pid) {
      await endOther(pid);
      await unload();
      await load();
    },
    start,
    async stop(pid) {
      await endOther(pid);
      await unload();
    },
    async restart(pid) {
      if (pid !== undefined) await endProcess(pid);
      // One that does not answer is ended by launchd.
      else if ((await described(service)) !== undefined) {
        await exec("launchctl", ["kickstart", "-k", service]);
        return;
      }
      await start();
    },
    async remove() {
      await unload();
      await rm(plist, { force: true });
      return undefined;
    },
    logs: () => ({ file: join(paths.root, LOG) }),
    async unattended() {
      try {
        const { stdout } = await exec("defaults", [
          "read",
          "/Library/Preferences/com.apple.loginwindow",
          "autoLoginUser"
        ]);
        return stdout.trim() === user.username;
      } catch (error) {
        // Nobody is logged in by the system.
        if (typeof (error as { code?: unknown }).code !== "number") throw error;
        return false;
      }
    },
    allowUnattended: "在“系统设置 → 用户与群组”里打开自动登录"
  };
}
