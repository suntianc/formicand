import { readFile } from "node:fs/promises";
import { text } from "node:stream/consumers";
import { RequestInputError } from "../../src/kit/request-input-error.js";
import type { AgentProfile } from "../profile.js";
import type { CommandContext } from "./context.js";
import { editText } from "./editor.js";
import { UsageError, type Words } from "./usage.js";

async function save(ctx: CommandContext, instructions: string) {
  const profile = await ctx.settings<AgentProfile>("/profile", "PUT", { instructions });
  ctx.print(profile.instructions ? "已保存。" : "已清空。");
}

async function fileText(path: string): Promise<string> {
  if (path === "-") return text(process.stdin);
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "EISDIR" || code === "EACCES")
      throw new RequestInputError(`读不了这个文件：${path}`);
    throw error;
  }
}

export async function profileCommand(ctx: CommandContext, args: string[]) {
  const words: Words = args;
  const [action, option, path, ...extra] = words;
  if (action === undefined || (action === "show" && option === undefined)) {
    const { instructions } = await ctx.settings<AgentProfile>("/profile");
    ctx.print(instructions || "还没有写个性化说明，运行 queen profile edit");
  } else if (action === "edit" && option === undefined) {
    const { instructions } = await ctx.settings<AgentProfile>("/profile");
    const edited = (await editText(instructions ? `${instructions}\n` : "", ctx.env)).trim();
    if (edited === instructions) ctx.print("没有改动。");
    else await save(ctx, edited);
  } else if (action === "set" && option === "--file" && path !== undefined && !extra.length)
    await save(ctx, await fileText(path));
  else if (action === "clear" && option === undefined) await save(ctx, "");
  else throw new UsageError("profile");
}
