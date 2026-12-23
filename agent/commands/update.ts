import type { UpdateStatus } from "../../src/kit/install/updater.js";
import type { CommandContext } from "./context.js";
import { UsageError } from "./usage.js";

export function updateLines(update: UpdateStatus): string[] {
  const lines = [`当前版本 ${update.current}`];
  if (update.latest) lines.push(`最新版本 ${update.latest.version}：${update.latest.page}`);
  else if (update.checkedAt) lines.push("已是最新版本");
  if (update.state === "downloading") lines.push("正在下载新版本");
  if (update.state === "ready") lines.push("新版本已下载，服务空闲时换上");
  if (update.state === "installing") lines.push("正在换上新版本，服务会自动重启");
  if (update.error) lines.push(update.error);
  if (!update.automatic && update.reason) lines.push(`这个副本不能自己更新：${update.reason}`);
  lines.push(`自动更新：${update.auto ? "开" : "关"}`);
  return lines;
}

export async function updateCommand(ctx: CommandContext, args: string[]) {
  const words = args.join(" ");
  let status: UpdateStatus;
  if (words === "") status = await ctx.request("/update/install", "POST");
  else if (words === "check") status = await ctx.request("/update/check", "POST");
  else if (words === "auto on" || words === "auto off")
    status = await ctx.request("/update", "PUT", { auto: words === "auto on" });
  else throw new UsageError("update");
  ctx.print(updateLines(status).join("\n"));
}
