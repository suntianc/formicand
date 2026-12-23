import { spawn } from "node:child_process";
import { open } from "node:fs/promises";
import { RequestInputError } from "../request-input-error.js";
import { endProcess, type Supervisor } from "./supervisor.js";

/** What keeps a service running on this machine, and how its command starts and stops it. */
export interface ServiceManager {
  kind: "service" | "app" | "none";
  start(): Promise<void>;
  /** `pid` is the running service's, when it answers. */
  stop(pid: number | undefined): Promise<void>;
  restart(pid: number | undefined): Promise<void>;
  /** Set when the system runs the service. */
  supervisor?: Supervisor;
}

/** The service a command starts, stops and shows the log of. */
export interface ManagedService {
  label: string;
  /** The command's name, for what it tells the owner to run. */
  command: string;
  manager: ServiceManager;
  /** The process that serves now, or undefined. Throws NotAnsweringError when one is there that says nothing. */
  running(): Promise<{ pid: number } | undefined>;
  print(text: string): void;
}

/** A service whose process is there but does not answer, so that nothing can be asked of it. */
export class NotAnsweringError extends RequestInputError {}

/** How long a service may take to answer after starting, or to close its sessions when stopping. */
const SETTLE_MS = 60_000;

export const supervised = (supervisor: Supervisor): ServiceManager => ({
  kind: "service",
  start: () => supervisor.start(),
  stop: (pid) => supervisor.stop(pid),
  restart: (pid) => supervisor.restart(pid),
  supervisor
});

/** A service the owner runs in a terminal. */
export function byHand(command: string): ServiceManager {
  const refuse = () =>
    Promise.reject(new RequestInputError(`这台机器上没有后台服务，请运行 ${command} serve 直接启动`));
  return {
    kind: "none",
    start: refuse,
    stop: async (pid) => {
      if (pid !== undefined) await endProcess(pid);
    },
    restart: refuse
  };
}

/** Wait until the service is there (another process than `not`), or is gone. False when it takes too long. */
export async function settled(
  running: ManagedService["running"],
  up: boolean,
  not?: number
): Promise<boolean> {
  const deadline = Date.now() + SETTLE_MS;
  for (;;) {
    const service = await running().catch((error: unknown) => {
      // A service that is closing cuts the connections it has, and one that is starting may be slow to answer.
      const { code } = error as NodeJS.ErrnoException;
      if (code === "ECONNRESET" || code === "EPIPE" || error instanceof NotAnsweringError)
        return "closing" as const;
      throw error;
    });
    if (service !== "closing" && (up ? service && service.pid !== not : !service)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

export async function controlService(service: ManagedService, action: "start" | "stop" | "restart") {
  const { label, command, manager, running, print } = service;
  const before = await running().catch((error: unknown) => {
    // The system ends what it runs whether that answers or not.
    if (!(error instanceof NotAnsweringError) || manager.kind !== "service") throw error;
    if (action === "start") throw new RequestInputError(`${error.message}；运行 ${command} restart 重启它`);
    print(`${label} 没有回应，由系统结束它，最多要一分钟。`);
    return undefined;
  });
  if (action === "start" && before) {
    print(`${label} 已经在运行。`);
    return;
  }
  // What the system runs may be between two tries to start it.
  if (action === "stop" && !before && manager.kind !== "service") {
    print(`${label} 没有运行。`);
    return;
  }
  await manager[action](before?.pid);
  if (!(await settled(running, action !== "stop", before?.pid)))
    throw new RequestInputError(
      `${label} 还没有${action === "stop" ? "停下" : "启动好"}，运行 ${command} logs 看原因`
    );
  print(`${label} ${{ start: "已启动", stop: "已停止", restart: "已重启" }[action]}。`);
}

/** The end of a log this command reads at most; the file is not cut while the service runs. */
const LOG_TAIL_BYTES = 1024 * 1024;

/** The last lines of a file, then what is added to it for as long as `follow` says. */
async function tail({ print, command }: ManagedService, path: string, count: number, follow: boolean) {
  const file = await open(path).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new RequestInputError(
      `没有日志文件（${path}）；用 ${command} serve 启动的服务，日志在启动它的终端里`
    );
  });
  try {
    let at = (await file.stat()).size;
    const start = Math.max(0, at - LOG_TAIL_BYTES);
    const { buffer } = await file.read({ buffer: Buffer.alloc(at - start), position: start });
    const lines = buffer
      .toString("utf8")
      .replace(/\r?\n$/, "")
      .split(/\r?\n/);
    print(lines.slice(-count).join("\n"));
    while (follow) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const { size } = await file.stat();
      if (size < at) at = 0;
      if (size === at) continue;
      const added = await file.read({ buffer: Buffer.alloc(size - at), position: at });
      at += added.bytesRead;
      process.stdout.write(added.buffer.subarray(0, added.bytesRead));
    }
  } finally {
    await file.close();
  }
}

/** `logs [-f] [-n <行数>]`: from where the system keeps them, or the file named. False when the words are wrong. */
export async function showLogs(service: ManagedService, file: string, args: string[]): Promise<boolean> {
  let follow = false;
  let count = 100;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "-f") follow = true;
    else if (args[index] === "-n" && /^[1-9]\d{0,5}$/.test(args[index + 1] ?? ""))
      count = Number(args[++index]);
    else return false;
  }
  const kept = service.manager.supervisor?.logs(count, follow);
  if (!kept || "file" in kept) {
    await tail(service, kept?.file ?? file, count, follow);
    return true;
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(kept.command, kept.args, { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code) reject(new RequestInputError("没能读到日志"));
      else resolve();
    });
  });
  return true;
}
