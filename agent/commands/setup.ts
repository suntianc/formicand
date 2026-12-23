import { homedir } from "node:os";
import { NotAnsweringError, settled } from "../../src/kit/install/service-commands.js";
import { installHere, toInstall } from "../../src/kit/install/setup.js";
import { RequestInputError } from "../../src/kit/request-input-error.js";
import { QUEEN } from "../product.js";
import { secretsLeftWithApp } from "../secrets.js";
import type { CommandContext } from "./context.js";
import { pairDevice } from "./devices.js";
import { askModel, type ModelStatus } from "./model.js";
import { runningService } from "./run.js";
import { askSearch } from "./search.js";
import { UsageError } from "./usage.js";

/** The model, the search and a first computer, one after another; Enter keeps what is set. */
async function walkThrough(ctx: CommandContext, command: string, started: boolean) {
  ctx.print("\n第 1 步，共 3 步：模型");
  const ready = await askModel(ctx, true);
  ctx.print("\n第 2 步，共 3 步：联网搜索");
  await askSearch(ctx);
  ctx.print("\n第 3 步，共 3 步：接入电脑");
  // A service just started may take a moment to answer.
  if (!(started ? await settled(() => runningService(ctx), true) : await runningService(ctx)))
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
  const target = { product: QUEEN, env: ctx.env, home: homedir(), appRoot };
  if (!(await toInstall({ ...target, asked: ctx.env.FORMICAND_AGENT_INSTALLING === "1" }))) {
    if (!ctx.interactive)
      throw new RequestInputError("setup 要在终端里一步步回答；写脚本时请用 queen model set 和 queen search");
    await walkThrough(ctx, "queen", false);
    return;
  }
  const left = await secretsLeftWithApp(ctx.home, { appRoot });
  const running = await runningService(ctx).catch((error: unknown) => {
    // One from before services proved themselves; the system that runs it ends it.
    if (error instanceof NotAnsweringError) return undefined;
    throw error;
  });
  const { command, service } = await installHere({ ...target, pid: running?.pid }, ctx.print);
  if (left)
    ctx.print(
      "原来带窗口的 Queen 留下的密钥只有它自己能读：模型和搜索的密钥要重新填，接入过的电脑要重新配对。"
    );
  // An upgrade finds everything set already.
  else if ((await ctx.settings<ModelStatus>("/model")).model) return;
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
