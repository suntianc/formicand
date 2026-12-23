import { AgentNotRunningError } from "../../src/kit/link/local.js";
import type { MemoryEntry } from "../../src/kit/memory/memory-store.js";
import type { AgentProfile } from "../profile.js";
import type { UpdateStatus } from "../../src/kit/install/updater.js";
import type { CommandContext } from "./context.js";
import { deviceLines, type DeviceList } from "./devices.js";
import { modelLines, thinkingLine, type ModelStatus, type ThinkingStatus } from "./model.js";
import { searchLines, type SearchStatus } from "./search.js";
import { UsageError } from "./usage.js";

const section = (title: string, lines: string[]) => [title, ...lines.map((line) => `  ${line}`)].join("\n");

/** Every setting at once; a key is only said to be there or not. */
export async function configCommand(ctx: CommandContext, args: string[]) {
  if (args.length) throw new UsageError("config");
  const [model, thinking, search, profile, memory] = await Promise.all([
    ctx.settings<ModelStatus>("/model"),
    ctx.settings<ThinkingStatus | null>("/model/thinking"),
    ctx.settings<SearchStatus>("/search"),
    ctx.settings<AgentProfile>("/profile"),
    ctx.settings<{ memories: MemoryEntry[] }>("/memory")
  ]);
  const parts = [
    section("模型", [...modelLines(model), ...(thinking ? [thinkingLine(thinking)] : [])]),
    section("搜索", searchLines(search)),
    section("个性化说明", profile.instructions ? profile.instructions.split(/\r?\n/) : ["没有写"]),
    section("记忆", [`${String(memory.memories.length)} 条`])
  ];
  try {
    const [{ devices }, update] = await Promise.all([
      ctx.request<DeviceList>("/devices"),
      ctx.request<UpdateStatus>("/update")
    ]);
    parts.push(
      section(
        "设备",
        devices.length ? devices.flatMap((device) => deviceLines(device).split("\n")) : ["没有"]
      ),
      section("更新", [`当前版本 ${update.current}`, `自动更新：${update.auto ? "开" : "关"}`])
    );
  } catch (error) {
    if (!(error instanceof AgentNotRunningError)) throw error;
    parts.push("Queen 没有运行，设备和更新要启动后才能查看");
  }
  parts.push(`数据目录：${ctx.home}`);
  ctx.print(parts.join("\n\n"));
}
