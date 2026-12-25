import { execFileSync, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { bindWindowsJob } from "./windows-job-object.js";
import { signalProcessGroup, usesProcessGroups } from "./process-group.js";
import { localRunEnvironment } from "../local-agents/environment.js";

/** A CLI can start a shell in a fresh session, outside the runner's process group.
 * At shutdown only, follow live parent links from our pinned group. Never match a
 * command name or inspect arguments, environment, or a process from an earlier run. */
function commandDescendants(group: number, root?: number) {
  const rows = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,pgid=,lstart="], {
    encoding: "utf8",
    timeout: 500,
    maxBuffer: 8 * 1024 * 1024,
    env: { LC_ALL: "C", PATH: "/usr/bin:/bin" }
  });
  const owned = new Set<number>();
  const children = new Map<number, number[]>();
  const identity = new Map<number, string>();
  for (const line of rows.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]),
      parent = Number(match[2]);
    // For a single CLI, follow all of its children, including those still in
    // the runner's group. At runner shutdown only detached descendants need this.
    if (Number(match[3]) === group && (root === undefined || (pid === root && parent === group)))
      owned.add(pid);
    else if (parent > 1) {
      identity.set(pid, line.trim());
      const siblings = children.get(parent) ?? [];
      siblings.push(pid);
      children.set(parent, siblings);
    }
  }
  const descendants = new Map<number, string>();
  for (const pid of owned)
    for (const child of children.get(pid) ?? []) {
      owned.add(child);
      descendants.set(child, identity.get(child)!);
    }
  return descendants;
}

function stopDescendants(group: number, root?: number) {
  try {
    const first = commandDescendants(group, root);
    if (!first.size) return;
    // Verify identity and ancestry immediately before signalling. Children first, so
    // terminating a parent cannot strand grandchildren in a different process group.
    const current = commandDescendants(group, root);
    for (const [pid, identity] of [...first].reverse()) {
      if (current.get(pid) !== identity) continue;
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  } catch (error) {
    console.error("[formicand] 无法检查子进程", error instanceof Error ? error.name : "Error");
  }
}

/** Run before closing the CLI's input, while the parent links are still intact. */
export function stopLocalCommands(root?: number) {
  if (usesProcessGroups) stopDescendants(process.pid, root);
}

/**
 * AgentProcessHost starts the runner as an independent group leader. Keep one member alive
 * until the runner exits, even on SIGKILL or after backend replacement. The private IPC pipe
 * closes on runner death. The member pins that group id until it kills its own group, so a
 * recycled pid can never target another task. The CLI and its background shells must inherit
 * the group. On Windows the kernel provides these semantics with a kill-on-close job.
 */
export async function ownLocalProcesses() {
  if (!usesProcessGroups) return bindWindowsJob(randomUUID());
  const guard = fork(new URL(import.meta.url), [], {
    execArgv: [],
    stdio: ["ignore", "ignore", "inherit", "ipc"],
    env: { ...localRunEnvironment(process.env, process.env.PATH ?? ""), ELECTRON_RUN_AS_NODE: "1" }
  });
  await new Promise<void>((resolve, reject) => {
    guard.once("error", reject);
    guard.once("exit", () => reject(new Error("本机程序进程组初始化失败")));
    guard.once("message", () => resolve());
  });
  guard.unref();
  guard.channel?.unref();
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url && process.send) {
  const owner = process.ppid;
  const group = Number(
    execFileSync("/bin/ps", ["-p", String(process.pid), "-o", "pgid="], { encoding: "utf8" }).trim()
  );
  if (group !== owner || owner <= 1) throw new Error("Invalid local program process group");
  process.on("SIGTERM", () => {
    /* The runner flushes its outcome first. */
  });
  process.on("SIGINT", () => {
    /* Wait for the owner. */
  });
  process.once("disconnect", () => {
    stopDescendants(group);
    signalProcessGroup(group, "SIGKILL");
  });
  process.send("ready");
}
