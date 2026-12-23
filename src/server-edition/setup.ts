import { findExecutable } from "../kit/executable.js";
import {
  byHand,
  settled,
  supervised,
  type ManagedService,
  type ServiceManager
} from "../kit/install/service-commands.js";
import { installedSupervisor, installHere, type InstallTarget } from "../kit/install/setup.js";
import { RequestInputError } from "../kit/request-input-error.js";
import {
  linkStatus,
  pairCommand,
  runningBackend,
  servedByDesktop,
  type ServerCommandContext
} from "./commands.js";
import { SERVER } from "./product.js";

export type ServerInstall = InstallTarget & { appRoot: string };

/** The backend as the shared start, stop and log commands handle it. */
export async function serverService(
  ctx: ServerCommandContext,
  install: ServerInstall
): Promise<ManagedService> {
  const supervisor = await installedSupervisor(install, install.appRoot);
  const manager: ServiceManager = supervisor ? supervised(supervisor) : byHand(SERVER.command);
  return {
    label: SERVER.label,
    command: SERVER.command,
    manager,
    running: () => runningBackend(ctx.home),
    print: ctx.print
  };
}

/** What a server brings itself: projects need Git, and Queen is reached over Tailscale. */
async function missingTools(ctx: ServerCommandContext, env: NodeJS.ProcessEnv) {
  if (!(await findExecutable("git", env))) ctx.print("没有找到 Git，项目开发要用它，请先装上。");
  if (!(await findExecutable("tailscale", env)))
    ctx.print("没有找到 Tailscale；Queen 在别的机器上时要靠它连：https://tailscale.com/download");
}

/** Run by the install script: put this version in place, then pair with Queen the first time. */
export async function setupCommand(ctx: ServerCommandContext, install: ServerInstall) {
  if (await servedByDesktop(ctx))
    throw new RequestInputError(
      "这台机器上正在运行桌面版 Formicand，两个共用一份数据，不能同时用；直接用桌面版接入 Queen 就行"
    );
  const before = await runningBackend(ctx.home);
  const { command, service } = await installHere({ ...install, pid: before?.pid }, ctx.print);
  await missingTools(ctx, install.env);
  const later = `${command} pair`;
  if (!service) return;
  if (!(await settled(() => runningBackend(ctx.home), true, before?.pid)))
    throw new RequestInputError(`Formicand 还没有启动好，运行 ${command} logs 看原因`);
  const backend = await runningBackend(ctx.home);
  const link = backend && (await linkStatus(backend));
  if (link?.queen) return;
  if (!ctx.interactive) {
    ctx.print(`下一步：运行 ${later} 接入 Queen。`);
    return;
  }
  try {
    await pairCommand(ctx, undefined);
  } catch (error) {
    // The install stands; only the pairing is left, as when its code ran out.
    if (!(error instanceof RequestInputError)) throw error;
    ctx.print(`${error.message}。Formicand 已经装好，随时可以运行 ${later} 接入 Queen。`);
  }
}
