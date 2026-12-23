import { homedir } from "node:os";
import { dirname } from "node:path";
import { RequestInputError } from "../../src/kit/request-input-error.js";
import { exists, installedVersion, linkedVersion, linuxPaths, setupLinux } from "../linux-install.js";
import type { CommandContext } from "./context.js";
import { pairDevice } from "./devices.js";
import { askModel, type ModelStatus } from "./model.js";
import { runningService, settled } from "./run.js";
import { askSearch } from "./search.js";
import { UsageError } from "./usage.js";

/**
 * Whether this run has a version to put in place: the install script says so,
 * and one from before it did leaves `current` or the service behind.
 */
async function installing(appRoot: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const installed = process.platform === "linux" ? installedVersion(appRoot) : undefined;
  if (!installed) return false;
  return (
    env.FORMICAND_AGENT_INSTALLING === "1" ||
    (await linkedVersion(installed.root)) !== installed.version ||
    !(await exists(linuxPaths(env, homedir()).unit))
  );
}

/** Put the unpacked version in place and start it. The command is how to run it, as its name may not reach it. */
async function install(ctx: CommandContext, appRoot: string): Promise<{ command: string; service: boolean }> {
  const done = await setupLinux({ appRoot, env: ctx.env, home: homedir() });
  ctx.print(`Queen ${done.version} 已装好：${done.paths.root}`);
  if (done.service) {
    ctx.print("后台服务已启动，以后登录时自动启动，并在空闲时自动更新。");
    ctx.print("没人登录时也要运行，请执行：sudo loginctl enable-linger $USER");
  } else
    ctx.print(
      "这台机器没有 systemd 用户服务，后台服务没有自动启动；请自己运行 queen serve（这样运行不会自动更新，新版本要重新运行安装命令）。"
    );
  if (done.onPath) return { command: "queen", service: done.service };
  ctx.print(
    done.command === done.paths.command
      ? `直接输入 queen 还不能运行：把 ${dirname(done.command)} 加进 PATH 并放在前面，或运行 ${done.command}`
      : `这台机器上已有另一个 queen 程序，没有覆盖它；请运行 ${done.command}`
  );
  return { command: done.command, service: done.service };
}

/** The model, the search and a first computer, one after another; Enter keeps what is set. */
async function walkThrough(ctx: CommandContext, command: string, started: boolean) {
  ctx.print("\n第 1 步，共 3 步：模型");
  const ready = await askModel(ctx, true);
  ctx.print("\n第 2 步，共 3 步：联网搜索");
  await askSearch(ctx);
  ctx.print("\n第 3 步，共 3 步：接入电脑");
  // A service just started may take a moment to answer.
  if (!(started ? await settled(ctx, true) : await runningService(ctx)))
    ctx.print(`Queen 没有运行，启动后再运行 ${command} pair 接入电脑。`);
  else if (await ctx.prompt.yes("现在接入一台电脑或服务器吗？", true)) await pairDevice(ctx, true);
  else ctx.print(`以后运行 ${command} pair 接入。`);
  ctx.print(
    `\n设置好了。${ready ? `运行 ${command} chat 和 Queen 对话。` : `模型还没设置，运行 ${command} model。`}`
  );
}

/** Put a new install in place, then walk the owner through what Queen needs; run again, it changes them. */
export async function setupCommand(ctx: CommandContext, appRoot: string, args: string[]) {
  if (args.length) throw new UsageError("setup");
  if (!(await installing(appRoot, ctx.env))) {
    if (!ctx.interactive)
      throw new RequestInputError("setup 要在终端里一步步回答；写脚本时请用 queen model set 和 queen search");
    await walkThrough(ctx, "queen", false);
    return;
  }
  const { command, service } = await install(ctx, appRoot);
  // An upgrade finds everything set already.
  if ((await ctx.settings<ModelStatus>("/model")).model) return;
  if (!ctx.interactive) {
    ctx.print(`下一步：${command} setup`);
    return;
  }
  try {
    await walkThrough(ctx, command, service);
  } catch (error) {
    // The install stands; only the questions were left, or a pairing code ran out.
    if (!(error instanceof RequestInputError)) throw error;
    ctx.print(`${error.message}。Queen 已经装好，以后运行 ${command} setup 继续设置。`);
  }
}
