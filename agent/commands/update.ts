import { updateLines, type UpdateStatus } from "../../src/kit/install/updater.js";
import type { CommandContext } from "./context.js";
import { UsageError } from "./usage.js";

export async function updateCommand(ctx: CommandContext, args: string[]) {
  const words = args.join(" ");
  let status: UpdateStatus;
  if (words === "") {
    ctx.print("正在检查并下载新版本…");
    status = await ctx.request("/update/install", "POST");
  } else if (words === "check") status = await ctx.request("/update/check", "POST");
  else if (words === "auto on" || words === "auto off")
    status = await ctx.request("/update", "PUT", { auto: words === "auto on" });
  else throw new UsageError("update");
  ctx.print(updateLines(status).join("\n"));
}
