import { execFile } from "node:child_process";
import { userInfo } from "node:os";
import { promisify } from "node:util";
import { RequestInputError } from "../../src/kit/request-input-error.js";
import { tailscaleName } from "../tailscale.js";
import type { CommandContext } from "./context.js";
import type { ServiceManager } from "./manager.js";
import type { ModelStatus } from "./model.js";
import { runningService } from "./run.js";
import type { SearchStatus } from "./search.js";
import { UsageError } from "./usage.js";

/** One thing looked at: fine, worth knowing, or wrong with what to do about it. */
interface Finding {
  state: "ok" | "note" | "bad";
  text: string;
}

const MARKS = { ok: "✓", note: "·", bad: "✗" };

async function modelFinding(ctx: CommandContext): Promise<Finding> {
  const { model, hasKey } = await ctx.settings<ModelStatus>("/model");
  if (!model || !hasKey) return { state: "bad", text: "还没有设置模型，运行 queen model" };
  try {
    await ctx.settings("/model/test", "POST", {});
    return { state: "ok", text: `模型 ${model.model} 连接正常` };
  } catch (error) {
    if (!(error instanceof RequestInputError)) throw error;
    return { state: "bad", text: `模型 ${model.model} 连不上：${error.message}；运行 queen model 重新设置` };
  }
}

async function searchFinding(ctx: CommandContext): Promise<Finding> {
  const { enabled, services } = await ctx.settings<SearchStatus>("/search");
  if (!enabled) return { state: "note", text: "联网搜索关着，要用就运行 queen search on" };
  const active = services.filter((service) => service.active);
  return active.length
    ? { state: "ok", text: `联网搜索用 ${active.map(({ label }) => label).join("、")}` }
    : { state: "bad", text: "联网搜索开着，但没有能用的服务，运行 queen search" };
}

/** Whether the login service also runs while nobody is logged in; undefined when that cannot be told. */
async function lingers(): Promise<boolean | undefined> {
  try {
    const user = userInfo().username;
    const { stdout } = await promisify(execFile)("loginctl", ["show-user", user, "--property=Linger"]);
    return stdout.trim() === "Linger=yes";
  } catch (error) {
    const { code } = error as { code?: unknown };
    if (code === "ENOENT" || typeof code === "number") return undefined;
    throw error;
  }
}

async function serviceFindings(ctx: CommandContext, manager: ServiceManager): Promise<Finding[]> {
  const service = await runningService(ctx);
  const findings: Finding[] = [];
  if (!service) {
    const start = manager.kind === "none" ? "queen serve" : "queen start";
    findings.push({ state: "bad", text: `Queen 没有运行，运行 ${start}` });
  } else {
    findings.push({ state: "ok", text: `Queen ${service.version} 正在运行` });
    const { port, addresses } = await ctx.request<{ port: number | null; addresses: string[] }>("/link");
    findings.push(
      port === null
        ? { state: "bad", text: "连接端口没有打开，设备连不进来；运行 queen logs 看原因" }
        : { state: "ok", text: `设备连接端口 ${String(port)}：${addresses.join("、")}` }
    );
  }
  if (manager.kind === "systemd" && (await lingers()) === false)
    findings.push({
      state: "note",
      text: "没人登录时 Queen 不会运行；要一直运行就执行 sudo loginctl enable-linger $USER"
    });
  return findings;
}

async function tailscaleFinding(): Promise<Finding> {
  const host = await tailscaleName();
  if ("name" in host) return { state: "ok", text: `Tailscale 已连上：${host.name}` };
  const fix = host.installed ? "运行 tailscale up 登录" : "请安装并登录：https://tailscale.com/download";
  return { state: "bad", text: `${host.missing}，别的电脑连不进来；${fix}` };
}

/** Look at everything Queen needs. False when something must be put right. */
export async function doctorCommand(
  ctx: CommandContext,
  manager: ServiceManager,
  args: string[]
): Promise<boolean> {
  if (args.length) throw new UsageError("doctor");
  const findings = (
    await Promise.all([
      serviceFindings(ctx, manager),
      modelFinding(ctx),
      searchFinding(ctx),
      tailscaleFinding()
    ])
  ).flat();
  for (const { state, text } of findings) ctx.print(`${MARKS[state]} ${text}`);
  return findings.every(({ state }) => state !== "bad");
}
