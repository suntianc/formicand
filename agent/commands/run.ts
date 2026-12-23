import { spawn } from "node:child_process";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { AgentNotRunningError } from "../../src/kit/link/local.js";
import { RequestInputError } from "../../src/kit/request-input-error.js";
import { SERVICE_NAME } from "../linux-install.js";
import type { AgentStatus } from "../service.js";
import type { CommandContext } from "./context.js";
import type { ServiceManager } from "./manager.js";
import { UsageError } from "./usage.js";

/** How long a service may take to answer after starting, or to close its sessions when stopping. */
const SETTLE_MS = 20_000;

/** The running service, or undefined. */
export async function runningService(ctx: CommandContext): Promise<AgentStatus | undefined> {
  try {
    return await ctx.request<AgentStatus>("/status");
  } catch (error) {
    if (error instanceof AgentNotRunningError) return undefined;
    throw error;
  }
}

/** Wait until the service is there (another process than `not`), or is gone. False when it takes too long. */
export async function settled(ctx: CommandContext, up: boolean, not?: number): Promise<boolean> {
  const deadline = Date.now() + SETTLE_MS;
  for (;;) {
    const service = await runningService(ctx).catch((error: unknown) => {
      // A service that is closing cuts the connections it has.
      const { code } = error as NodeJS.ErrnoException;
      if (code === "ECONNRESET" || code === "EPIPE") return "closing" as const;
      throw error;
    });
    if (service !== "closing" && (up ? service && service.pid !== not : !service)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

export async function statusCommand(ctx: CommandContext, args: string[]) {
  if (args.length) throw new UsageError("status");
  const { version, pid, home } = await ctx.request<AgentStatus>("/status");
  ctx.print(`Queen ${version} 正在运行（进程 ${String(pid)}）：${home}`);
}

export async function serviceCommand(
  ctx: CommandContext,
  manager: ServiceManager,
  action: "start" | "stop" | "restart",
  args: string[]
) {
  if (args.length) throw new UsageError(action);
  const before = await runningService(ctx);
  if (action === "start" && before) {
    ctx.print("Queen 已经在运行。");
    return;
  }
  if (action === "stop" && !before && manager.kind !== "systemd") {
    ctx.print("Queen 没有运行。");
    return;
  }
  await manager[action](before?.pid);
  if (!(await settled(ctx, action !== "stop", before?.pid)))
    throw new RequestInputError(
      `${action === "stop" ? "Queen 还没有停下" : "Queen 还没有启动好"}，运行 queen logs 看原因`
    );
  ctx.print({ start: "Queen 已启动。", stop: "Queen 已停止。", restart: "Queen 已重启。" }[action]);
}

/** The end of a log this command reads at most; the file is not cut while the service runs. */
const LOG_TAIL_BYTES = 1024 * 1024;

/** The last lines of a file, then what is added to it for as long as `follow` says. */
async function tail(ctx: CommandContext, path: string, count: number, follow: boolean) {
  const file = await open(path).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new RequestInputError(`没有日志文件（${path}）；用 queen serve 启动的服务，日志在启动它的终端里`);
  });
  try {
    let at = (await file.stat()).size;
    const start = Math.max(0, at - LOG_TAIL_BYTES);
    const { buffer } = await file.read({ buffer: Buffer.alloc(at - start), position: start });
    const lines = buffer
      .toString("utf8")
      .replace(/\r?\n$/, "")
      .split(/\r?\n/);
    ctx.print(lines.slice(-count).join("\n"));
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

export async function logsCommand(ctx: CommandContext, manager: ServiceManager, args: string[]) {
  let follow = false;
  let count = 100;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "-f") follow = true;
    else if (args[index] === "-n" && /^[1-9]\d{0,5}$/.test(args[index + 1] ?? ""))
      count = Number(args[++index]);
    else throw new UsageError("logs");
  }
  if (manager.kind !== "systemd") {
    await tail(ctx, join(ctx.home, "logs", "service.log"), count, follow);
    return;
  }
  const journal = [
    "--user",
    "-u",
    SERVICE_NAME,
    "-n",
    String(count),
    "--no-pager",
    ...(follow ? ["-f"] : [])
  ];
  await new Promise<void>((resolve, reject) => {
    const child = spawn("journalctl", journal, { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code) reject(new RequestInputError("没能读到日志"));
      else resolve();
    });
  });
}
