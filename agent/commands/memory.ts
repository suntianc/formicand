import type { MemoryEntry, MemoryRecord } from "../../src/kit/memory/memory-store.js";
import { RequestInputError } from "../../src/kit/request-input-error.js";
import type { CommandContext } from "./context.js";
import { editText } from "./editor.js";
import { UsageError, type Words } from "./usage.js";

const at = (name: string) => `/memory/${encodeURIComponent(name)}`;

async function list(ctx: CommandContext) {
  const { memories, limit } = await ctx.settings<{ memories: MemoryEntry[]; limit: number }>("/memory");
  if (!memories.length) {
    ctx.print("还没有记忆");
    return;
  }
  ctx.print(`共 ${String(memories.length)} 条（最多 ${String(limit)} 条）`);
  for (const { name, description } of memories) ctx.print(`${name}\n  ${description}`);
}

/** The first line is the one-sentence description, the rest after a blank line the memory itself. */
async function edit(ctx: CommandContext, name: string) {
  const { memory } = await ctx.settings<{ memory: MemoryRecord }>(at(name));
  const before = `${memory.description}\n\n${memory.body}\n`;
  const after = await editText(before, ctx.env);
  if (after.trim() === before.trim()) {
    ctx.print("没有改动。");
    return;
  }
  const [description = "", ...body] = after.trim().split(/\r?\n/);
  await ctx.settings(at(name), "PUT", { description, body: body.join("\n") });
  ctx.print(`已保存 ${name}。`);
}

async function remove(ctx: CommandContext, name: string, sure: boolean) {
  const { memory } = await ctx.settings<{ memory: MemoryRecord }>(at(name));
  if (!sure) {
    if (!ctx.interactive) throw new RequestInputError("删除后找不回来；确定要删请加上 --yes");
    ctx.print(`${memory.name}\n  ${memory.description}`);
    if (!(await ctx.prompt.yes("删除这条记忆吗？删除后找不回来"))) return;
  }
  await ctx.settings(at(name), "DELETE");
  ctx.print(`已删除 ${name}。`);
}

export async function memoryCommand(ctx: CommandContext, args: string[]) {
  const sure = args.includes("--yes");
  const words: Words = args.filter((arg) => arg !== "--yes");
  const [action, name, ...extra] = words;
  if (extra.length || (sure && action !== "remove")) throw new UsageError("memory");
  if (action === undefined) await list(ctx);
  else if (name === undefined) throw new UsageError("memory");
  else if (action === "show") {
    const { memory } = await ctx.settings<{ memory: MemoryRecord }>(at(name));
    ctx.print(`${memory.description}\n\n${memory.body}`);
  } else if (action === "edit") await edit(ctx, name);
  else if (action === "remove") await remove(ctx, name, sure);
  else throw new UsageError("memory");
}
