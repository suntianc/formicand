import { join } from "node:path";
import {
  controlService,
  NotAnsweringError,
  settled,
  showLogs,
  type ManagedService,
  type ServiceManager
} from "../../src/kit/install/service-commands.js";
import { AgentNotRunningError, UnprovenAgentError } from "../../src/kit/link/local.js";
import { RequestInputError } from "../../src/kit/request-input-error.js";
import { dropControlKey } from "../control.js";
import { QUEEN } from "../product.js";
import type { AgentStatus } from "../service.js";
import type { CommandContext } from "./context.js";
import { UsageError } from "./usage.js";

/** The running service, or undefined. Throws NotAnsweringError when what answers is not known to be it. */
export async function runningService(ctx: CommandContext): Promise<AgentStatus | undefined> {
  try {
    return await ctx.request<AgentStatus>("/status");
  } catch (error) {
    if (error instanceof AgentNotRunningError) return undefined;
    if (error instanceof UnprovenAgentError)
      throw new NotAnsweringError("应答的程序不能证明它是你的 Queen", { cause: error });
    throw error;
  }
}

/**
 * The running service, for an install that is to take its place. One that
 * cannot say that it is Queen, from before services proved themselves or
 * another program, holds that place too: `stop` ends what runs from the
 * install, and nothing goes on until the place is free.
 */
export async function serviceToReplace(
  ctx: CommandContext,
  stop: () => Promise<void> | undefined
): Promise<AgentStatus | undefined> {
  try {
    return await runningService(ctx);
  } catch (error) {
    if (!(error instanceof NotAnsweringError)) throw error;
  }
  ctx.print("正在结束原来的 Queen，最多要一分钟。");
  await stop();
  if (await settled(() => runningService(ctx), false)) return undefined;
  throw new RequestInputError(
    "原来的 Queen 没能结束，这次没有安装。请先关掉手动运行的 queen serve（在它的终端里按 Ctrl+C），再运行一次安装命令"
  );
}

/** Queen's service as the shared commands handle it. */
const managed = (ctx: CommandContext, manager: ServiceManager): ManagedService => ({
  label: QUEEN.label,
  command: QUEEN.command,
  manager,
  running: () => runningService(ctx),
  print: ctx.print
});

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
  await controlService(managed(ctx, manager), action);
  // Windows ends the service without asking, so it could not do this itself.
  if (action === "stop") await dropControlKey(ctx.address);
}

export async function logsCommand(ctx: CommandContext, manager: ServiceManager, args: string[]) {
  if (!(await showLogs(managed(ctx, manager), join(ctx.home, "logs", "service.log"), args)))
    throw new UsageError("logs");
}
