import { join } from "node:path";
import {
  controlService,
  NotAnsweringError,
  showLogs,
  type ManagedService,
  type ServiceManager
} from "../../src/kit/install/service-commands.js";
import { AgentNotRunningError, UnprovenAgentError } from "../../src/kit/link/local.js";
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
}

export async function logsCommand(ctx: CommandContext, manager: ServiceManager, args: string[]) {
  if (!(await showLogs(managed(ctx, manager), join(ctx.home, "logs", "service.log"), args)))
    throw new UsageError("logs");
}
