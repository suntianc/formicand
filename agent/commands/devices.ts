import { RequestInputError } from "../../src/kit/request-input-error.js";
import type { PairingRequest } from "../link-server.js";
import { PAIRING_MINUTES, type PairingOffer } from "../pairing.js";
import { terminalQr } from "../qr.js";
import type { DeviceView } from "../service-events.js";
import type { CommandContext } from "./context.js";
import { UsageError, type Words } from "./usage.js";

export type DeviceList = { devices: DeviceView[]; request: PairingRequest | null };

const POLL_MS = 1000;

const ASKS_AS_SERVER = "（服务器，只能被操作，不能操作别的电脑）";

function offerLines(offer: PairingOffer): string {
  const { host, address } = offer;
  const where =
    "name" in host
      ? `地址：${address === host.name ? host.name : `${String(address)}（${host.name}）`}`
      : `${host.missing}：配对码里不带地址，配对时要手动填`;
  return `配对码（${String(PAIRING_MINUTES)} 分钟内有效）：\n${offer.code}\n本机指纹：${offer.fingerprint}\n${where}`;
}

/** Show a pairing code and, with `wait`, stay until a device asks and the owner answers here. */
export async function pairDevice(ctx: CommandContext, wait: boolean) {
  const offer = await ctx.request<PairingOffer>("/pairing", "POST");
  if (process.stdout.isTTY) ctx.print(terminalQr(offer.code));
  ctx.print(offerLines(offer));
  if (!new URL(offer.code).searchParams.has("p"))
    ctx.print("Queen 没能打开连接端口，设备暂时连不进来；运行 queen logs 看原因");
  if (!wait) return;
  // Without a window, the owner allows or turns down the device here.
  ctx.print("等待设备请求配对…（Ctrl+C 结束）");
  const expires = Date.parse(offer.expiresAt);
  let asking: PairingRequest | null = null;
  while (!asking) {
    if (Date.now() >= expires) throw new RequestInputError("配对码已过期，没有设备来请求");
    await ctx.whileHere(new Promise((resolve) => setTimeout(resolve, POLL_MS)));
    asking = (await ctx.request<DeviceList>("/devices")).request;
  }
  const allow = await ctx.prompt.yes(
    `${asking.name} 请求配对${asking.kind === "server" ? ASKS_AS_SERVER : ""}\n设备指纹：${asking.fingerprint}（和设备上显示的核对一致再允许）\n允许配对？`
  );
  const { answered } = await ctx.request<{ answered: boolean }>("/pairing/answer", "POST", {
    id: asking.id,
    allow
  });
  if (!answered) throw new RequestInputError("这个请求已经失效（设备离开了，或等待超时）");
  ctx.print(allow ? `已允许 ${asking.name}` : `已拒绝 ${asking.name}`);
}

export async function pairCommand(ctx: CommandContext, args: string[]) {
  if (args.some((arg) => arg !== "--wait")) throw new UsageError("pair");
  await pairDevice(ctx, args.includes("--wait") || ctx.interactive);
}

function shortTime(iso: string): string {
  return new Date(iso).toLocaleString("zh-CN", { hour12: false }).replace(/:\d\d$/, "");
}

export function deviceLines(device: DeviceView): string {
  const seen = device.online ? "在线" : `最后在线 ${shortTime(device.lastSeenAt)}`;
  return `${device.name}${device.kind === "server" ? "（服务器）" : ""}\n  指纹 ${device.id}  配对于 ${shortTime(device.pairedAt)}  ${seen}`;
}

export async function devicesCommand(ctx: CommandContext, args: string[]) {
  const words: Words = args;
  const [action, id, ...rest] = words;
  if (action === undefined) {
    const { devices } = await ctx.request<DeviceList>("/devices");
    ctx.print(devices.length ? devices.map(deviceLines).join("\n") : "还没有已配对设备");
    return;
  }
  if (!id || !(action === "rename" || (action === "remove" && !rest.length))) throw new UsageError("devices");
  if (!/^[0-9a-f]{4}(?:-[0-9a-f]{4}){3}$/.test(id))
    throw new RequestInputError("指纹格式不对，应像 9f4a-2b18-e7c3-01d5；用 queen devices 查看");
  if (action === "rename") {
    const { device } = await ctx.request<{ device: { name: string } }>(`/devices/${id}/name`, "PUT", {
      name: rest.join(" ")
    });
    ctx.print(`${id} 现在叫 ${device.name}`);
    return;
  }
  await ctx.request(`/devices/${encodeURIComponent(id)}`, "DELETE");
  ctx.print(`已移除 ${id}，它要再连需要重新配对`);
}
