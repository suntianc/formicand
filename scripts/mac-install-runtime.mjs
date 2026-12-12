import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { open, readlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { readInstance } from "../desktop/backend.cjs";
import { backendExecutable } from "../desktop/backend-executable.cjs";
import { idleCheck } from "../desktop/update-lifecycle.cjs";

const exec = promisify(execFile);

// Restrict replacement to this exact installed bundle. Dev and other copies
// can share its bundle ID, process name, and even the same data root.
async function processes() {
  const { stdout } = await exec("/bin/ps", ["-axww", "-o", "pid=,ppid=,comm="], {
    maxBuffer: 4 * 1024 * 1024
  });
  const paths = new Map();
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (match) paths.set(Number(match[1]), { parent: Number(match[2]), file: match[3] });
  }
  return paths;
}

// The keychain worker is a child running the same executable. A Dev window
// can also reuse the installed bundle's detached backend in the same profile.
export function desktopOwner(paths, executable, lock) {
  const windows = [...paths].filter(
    ([, process]) => process.file === executable && paths.get(process.parent)?.file !== executable
  );
  const owner = Number(/-(\d+)$/.exec(lock)?.[1]);
  const pid = windows[0]?.[0];
  if (windows.length > 1 || ((pid || paths.has(owner)) && owner !== pid))
    throw new Error("应用和数据目录的单实例锁不匹配，请退出其他 Formicand 副本再安装。");
  return pid;
}

// A normal macOS Quit runs the existing before-quit draft and document handling,
// including in versions predating this installer. Never force the window closed.
async function quit(pid, executable) {
  await exec(
    "/usr/bin/osascript",
    [
      "-l",
      "JavaScript",
      "-e",
      `
    ObjC.import("AppKit")
    function run(argv) {
      const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(argv[0]))
      if (!app || ObjC.unwrap(app.executableURL.path) !== argv[1] || !app.terminate)
        throw Error("Formicand 无法正常退出")
    }`,
      String(pid),
      executable
    ],
    { timeout: 15000 }
  );
  const until = Date.now() + 60000;
  while ((await processes()).get(pid)?.file === executable) {
    if (Date.now() > until) throw new Error("Formicand 未退出，请先处理窗口里的保存提示。");
    await delay(100);
  }
}

async function startupRecords(file) {
  let log;
  try {
    log = await open(file, "r");
    const { size } = await log.stat();
    const buffer = Buffer.alloc(Math.min(16384, size));
    await log.read(buffer, 0, buffer.length, size - buffer.length);
    const lines = buffer.toString().split("\n");
    const records = [];
    for (const line of lines.slice(size > buffer.length ? 1 : 0, -1)) {
      try {
        records.push(JSON.parse(line));
      } catch (error) {
        // A prior interrupted append must not break health checks forever.
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
    return records;
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  } finally {
    await log?.close();
  }
}

export async function macInstallRuntime(bundle, userData) {
  const { backendStatus, stopBackend } = await import("../dist/src/cli/backend.js");
  const executable = join(bundle, "Contents/MacOS/Formicand");
  const env = { FORMICAND_HOME: userData };
  async function inspect() {
    const status = await backendStatus(env);
    const paths = await processes();
    let lock;
    try {
      lock = await readlink(join(userData, "SingletonLock"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const pid = desktopOwner(paths, executable, lock);
    if (status.state === "absent" || status.state === "stale") return { pid };
    if (status.state !== "running" || paths.get(status.pid)?.file !== backendExecutable(executable))
      throw new Error("当前后端不属于目标应用或还在启动，安装已暂停。");
    const backend = await readInstance({ userData });
    if (backend.pid !== status.pid || backend.startedAt !== status.startedAt)
      throw new Error("后端实例已变化，请重试。");
    return { pid, backend };
  }

  async function stop({ rollback = false } = {}) {
    const { pid, backend } = await inspect();
    if (pid && !backend && !rollback) throw new Error("找不到当前应用对应的运行中后端，请先退出应用。");
    const assertIdle = backend && idleCheck({ backend, action: "安装 Formicand" });
    if (backend) await assertIdle();
    if (pid) await quit(pid, executable);
    if (backend) {
      await assertIdle();
      const status = await stopBackend(env, backend);
      if (status.state !== "stopped") throw new Error("旧后端未能完成停机。");
    }
    const remaining = await inspect();
    if (remaining.pid || remaining.backend) throw new Error("应用或后端已重新启动，取消替换。");
    return Boolean(pid || backend);
  }

  async function launch({ recovery = false } = {}) {
    // A local build must not pass npm, signing credentials or developer model
    // settings on to the installed app and its detached execution host.
    const launchEnv = { ...env, FORMICAND_DESKTOP_DATA: userData, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
    for (const name of [
      "HOME",
      "USER",
      "LOGNAME",
      "TMPDIR",
      "LANG",
      "SHELL",
      "FORMICAND_DESKTOP_BACKGROUND",
      "PI_OFFLINE",
      "FORMICAND_DISABLE_MAIN_GUARDIAN"
    ]) {
      if (process.env[name]) launchEnv[name] = process.env[name];
    }
    const started = Date.now();
    const child = spawn(executable, [], { cwd: "/", detached: true, stdio: "ignore", env: launchEnv });
    await once(child, "spawn");
    child.unref();
    const file = join(userData, "logs/desktop-startup.jsonl");
    while (Date.now() - started < 60000) {
      if (child.exitCode !== null || child.signalCode) throw new Error("新应用提前退出。");
      const records = await startupRecords(file);
      const attempt = records.filter(
        (row) =>
          (row?.pid === child.pid || (recovery && row?.pid === undefined)) && Date.parse(row?.at) >= started
      );
      const failure = attempt.find((row) => row.stage === "startup_failed");
      if (failure) throw new Error(`应用启动失败：${failure.reason}`);
      if (
        attempt.some((row) => row.stage === "renderer_ready" || (recovery && row.stage === "renderer_loaded"))
      ) {
        const { pid, backend } = await inspect();
        if (pid === child.pid && backend) {
          console.log(`Formicand ready (desktop ${pid}, backend ${backend.pid})`);
          return;
        }
      }
      await delay(100);
    }
    throw new Error("等待新窗口和本地服务就绪超时。");
  }
  return { stop, launch };
}
