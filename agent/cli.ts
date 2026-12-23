import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { RequestInputError } from "../src/kit/request-input-error.js";
import { ensureBrowserHost } from "./browser-host.js";
import { chat } from "./chat.js";
import { AgentAlreadyRunningError } from "./control.js";
import { agentHome, AgentNotRunningError, controlAddress, controlRequest } from "../src/kit/link/local.js";
import { dropInheritedSettings } from "./environment.js";
import type { PairingRequest } from "./link-server.js";
import { PAIRING_MINUTES, type PairingOffer } from "./pairing.js";
import { terminalQr } from "./qr.js";
import { changedAgentModel, MODEL_KEY, readAgentModel, saveAgentModel } from "./model.js";
import { openSecretStore, type SecretStoreKind } from "./secrets.js";
import { startAgentService, type AgentStatus, type DeviceView } from "./service.js";
import { readHiddenLine } from "./terminal.js";
import { rollbackLinux, setupLinux, uninstallLinux } from "./linux-install.js";
import type { UpdateStatus } from "./update.js";

const USAGE = `用法：formicand-agent <命令>

  serve         启动 personal Agent 常驻服务
                  --browser-host  Mac 上没有可用的浏览器扩展本机通信程序时登记它
  status        查看服务是否在运行
  chat [消息]   和 personal Agent 对话；带消息只问这一句（需要服务在运行）
  model set     设置模型连接，随后输入 Key（不显示）
                  --base-url <地址>  --model <模型>  --api <接口格式>
                  已设置过的项可以不写
  model show    查看模型连接
  pair          生成配对码（需要服务在运行）；在终端里会等设备来请求，问你是否允许
                  --wait  输入不是终端时也等
  devices       查看已配对设备
  devices remove <指纹>
                移除一台设备，它正连着也会立刻断开
  update        现在更新到最新版本（需要服务在运行）
  update check  只检查有没有新版本
  update auto on|off
                打开或关掉自动更新（默认打开：自动下载，空闲时换上；关掉后只提醒）
  uninstall     Linux：停掉并删除服务和程序，数据目录保留`;

const STORE_NAMES: Record<SecretStoreKind, string> = {
  keychain: "系统钥匙串",
  windows: "Windows 数据保护",
  "secret-tool": "系统密钥环",
  file: "本机文件（只有当前用户可读）"
};

async function version(): Promise<string> {
  const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as {
    version: string;
  };
  return pkg.version;
}

async function serve(home: string, args: string[]) {
  const browserHost = args.includes("--browser-host");
  if (args.some((arg) => arg !== "--browser-host")) throw new RequestInputError(USAGE);
  // The model catalog's daily copy lives in this application's own data home.
  process.env.FORMICAND_MODEL_CATALOG_CACHE = join(home, "models-dev.json");
  // Another catalog address, or none for offline hosts and tests.
  const catalog = process.env.FORMICAND_AGENT_MODEL_CATALOG_URL;
  if (catalog !== undefined) process.env.FORMICAND_MODEL_CATALOG_URL = catalog;
  let stopping = false;
  // An update put in place ends the service with the status its supervisor acts on.
  const stop = (code = 0) => {
    if (stopping) return;
    stopping = true;
    service.close().then(
      () => process.exit(code),
      (error: unknown) => {
        console.error(error);
        process.exit(1);
      }
    );
  };
  const service = await startAgentService({ home, version: await version(), restart: stop });
  console.log(`personal Agent ${service.status.version} 已启动：${home}`);
  // The installed Mac App asks for the browser extension's host, which only Formicand's App registered before.
  if (browserHost && process.platform === "darwin")
    ensureBrowserHost(homedir()).then(
      (wrote) => {
        if (wrote) console.log("已登记浏览器扩展的本机通信程序");
      },
      (error: unknown) => console.error("登记浏览器扩展的本机通信程序失败：", error)
    );
  process.once("SIGINT", () => {
    stop();
  });
  process.once("SIGTERM", () => {
    stop();
  });
}

async function status(home: string) {
  const running = (await controlRequest(controlAddress(home), "/status")) as AgentStatus;
  console.log(`personal Agent ${running.version} 正在运行（进程 ${String(running.pid)}）：${running.home}`);
}

async function setModel(home: string, args: string[]) {
  let values: { "base-url"?: string; model?: string; api?: string };
  try {
    ({ values } = parseArgs({
      args,
      options: { "base-url": { type: "string" }, model: { type: "string" }, api: { type: "string" } }
    }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS"))
      throw new RequestInputError(`${(error as Error).message}\n\n${USAGE}`);
    throw error;
  }
  const model = await changedAgentModel(home, {
    ...(values["base-url"] === undefined ? {} : { baseUrl: values["base-url"] }),
    ...(values.model === undefined ? {} : { model: values.model }),
    ...(values.api === undefined ? {} : { api: values.api })
  });
  const store = await openSecretStore(home);
  const key = await readHiddenLine("Key（输入时不显示，直接回车沿用已保存的）：");
  await saveAgentModel(home, store, model, key);
  console.log(`模型连接已保存：${model.model} @ ${model.baseUrl}，Key 存在${STORE_NAMES[store.kind]}`);
}

async function showModel(home: string) {
  const model = await readAgentModel(home);
  if (!model) throw new RequestInputError("还没有设置模型连接，请运行 formicand-agent model set");
  const store = await openSecretStore(home);
  const saved = (await store.get(MODEL_KEY)) !== undefined;
  console.log(`地址：${model.baseUrl}
模型：${model.model}
接口格式：${model.api}
Key：${saved ? `已保存在${STORE_NAMES[store.kind]}` : "未设置"}`);
}

type DeviceList = { devices: DeviceView[]; request: PairingRequest | null };

const POLL_MS = 1000;

async function pair(home: string, args: string[]) {
  const wait = args.includes("--wait") || process.stdin.isTTY;
  if (args.some((arg) => arg !== "--wait")) throw new RequestInputError(USAGE);
  const address = controlAddress(home);
  const offer = (await controlRequest(address, "/pairing", "POST")) as PairingOffer;
  if (process.stdout.isTTY) console.log(terminalQr(offer.code));
  console.log(`配对码（${String(PAIRING_MINUTES)} 分钟内有效）：
${offer.code}
本机指纹：${offer.fingerprint}
${"name" in offer.host ? `地址：${offer.address === offer.host.name ? offer.host.name : `${String(offer.address)}（${offer.host.name}）`}` : `${offer.host.missing}：配对码里不带地址，配对时要手动填`}`);
  if (!new URL(offer.code).searchParams.has("p"))
    console.log("personal Agent 没能打开连接端口，设备暂时连不进来；请看服务日志");
  if (!wait) return;
  // Without a window, the owner allows or turns down the device here.
  console.log("等待设备请求配对…（Ctrl+C 结束）");
  const expires = Date.parse(offer.expiresAt);
  let asking: PairingRequest | null = null;
  while (!asking) {
    if (Date.now() >= expires) throw new RequestInputError("配对码已过期，没有设备来请求");
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    asking = ((await controlRequest(address, "/devices")) as DeviceList).request;
  }
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  let reply: string;
  try {
    reply = await prompt.question(
      `${asking.name} 请求配对${asking.kind === "server" ? "（服务器，只能被操作，不能操作别的电脑）" : ""}\n设备指纹：${asking.fingerprint}（和设备上显示的核对一致再允许）\n允许配对？[y/N] `
    );
  } finally {
    prompt.close();
  }
  const allow = /^y(?:es)?$/i.test(reply.trim());
  const { answered } = (await controlRequest(address, "/pairing/answer", "POST", {
    id: asking.id,
    allow
  })) as { answered: boolean };
  if (!answered) throw new RequestInputError("这个请求已经失效（设备离开了，或等待超时）");
  console.log(allow ? `已允许 ${asking.name}` : `已拒绝 ${asking.name}`);
}

function shortTime(iso: string): string {
  return new Date(iso).toLocaleString("zh-CN", { hour12: false }).replace(/:\d\d$/, "");
}

async function devices(home: string, args: string[]) {
  const address = controlAddress(home);
  if (args.length === 0) {
    const { devices: list } = (await controlRequest(address, "/devices")) as DeviceList;
    if (!list.length) {
      console.log("还没有已配对设备");
      return;
    }
    for (const device of list)
      console.log(
        `${device.name}${device.kind === "server" ? "（服务器）" : ""}\n  指纹 ${device.id}  配对于 ${shortTime(device.pairedAt)}  ${device.online ? "在线" : `最后在线 ${shortTime(device.lastSeenAt)}`}`
      );
    return;
  }
  const [action, id, ...extra] = args;
  if (action !== "remove" || !id || extra.length) throw new RequestInputError(USAGE);
  if (!/^[0-9a-f]{4}(?:-[0-9a-f]{4}){3}$/.test(id))
    throw new RequestInputError("指纹格式不对，应像 9f4a-2b18-e7c3-01d5；用 formicand-agent devices 查看");
  await controlRequest(address, `/devices/${encodeURIComponent(id)}`, "DELETE");
  console.log(`已移除 ${id}，它要再连需要重新配对`);
}

function describeUpdate(update: UpdateStatus): string {
  const lines = [`当前版本 ${update.current}`];
  if (update.latest) lines.push(`最新版本 ${update.latest.version}：${update.latest.page}`);
  else if (update.checkedAt) lines.push("已是最新版本");
  if (update.state === "downloading") lines.push("正在下载新版本");
  if (update.state === "ready") lines.push("新版本已下载，服务空闲时换上");
  if (update.state === "installing") lines.push("正在换上新版本，服务会自动重启");
  if (update.error) lines.push(update.error);
  if (!update.automatic && update.reason) lines.push(`这个副本不能自己更新：${update.reason}`);
  lines.push(`自动更新：${update.auto ? "开" : "关"}`);
  return lines.join("\n");
}

async function update(home: string, args: string[]) {
  const address = controlAddress(home);
  const words = args.join(" ");
  let result: UpdateStatus;
  if (words === "") result = (await controlRequest(address, "/update/install", "POST")) as UpdateStatus;
  else if (words === "check")
    result = (await controlRequest(address, "/update/check", "POST")) as UpdateStatus;
  else if (words === "auto on" || words === "auto off")
    result = (await controlRequest(address, "/update", "PUT", { auto: words === "auto on" })) as UpdateStatus;
  else throw new RequestInputError(USAGE);
  console.log(describeUpdate(result));
}

/** The app folder this command runs from: dist/agent is two levels in. */
const appRoot = () => fileURLToPath(new URL("../..", import.meta.url)).replace(/[\\/]$/, "");

async function setup() {
  if (process.platform !== "linux") throw new RequestInputError("setup 只用于 Linux 安装");
  const done = await setupLinux({ appRoot: appRoot(), env: process.env, home: homedir() });
  const lines = [`Formicand Agent ${done.version} 已装好：${done.paths.root}`];
  if (done.service) lines.push("后台服务已启动，以后登录时自动启动，并在空闲时自动更新。");
  else
    lines.push(
      "这台机器没有 systemd 用户服务，后台服务没有自动启动；请自己运行：formicand-agent serve（这样运行不会自动更新，新版本要重新运行安装命令）。"
    );
  if (!done.onPath)
    lines.push(
      `${join(homedir(), ".local/bin")} 不在 PATH 里，把它加进 shell 配置，或直接运行 ${done.paths.command}。`
    );
  lines.push(
    "下一步设置模型：formicand-agent model set",
    "服务器上没人登录也要运行时：loginctl enable-linger（没有 polkit 时加 sudo 并写上用户名）"
  );
  console.log(lines.join("\n"));
}

/** Run by the Linux rollback service with the version before a failed update. */
async function rollback() {
  if (process.platform !== "linux") throw new RequestInputError("rollback 只用于 Linux");
  const failed = await rollbackLinux({ appRoot: appRoot() });
  console.log(failed ? `${failed} 起不来，已退回 ${await version()}` : "没有要退回的更新");
}

async function uninstall() {
  if (process.platform !== "linux")
    throw new RequestInputError(
      "uninstall 只用于 Linux；Mac 把 App 拖进废纸篓，Windows 在“已安装的应用”里卸载"
    );
  const paths = await uninstallLinux({ env: process.env, home: homedir() });
  console.log(
    `已删除服务、命令和程序（${paths.root}）。数据目录 ${agentHome(process.env)} 保留，不要了可以自己删掉。`
  );
}

async function main(args: string[]) {
  const home = agentHome(process.env);
  const [command, action, ...rest] = args;
  if (command === "serve") await serve(home, args.slice(1));
  else if (command === "status") await status(home);
  else if (command === "chat") await chat(home, args.slice(1));
  else if (command === "model" && action === "set") await setModel(home, rest);
  else if (command === "model" && action === "show") await showModel(home);
  else if (command === "pair") await pair(home, args.slice(1));
  else if (command === "devices") await devices(home, args.slice(1));
  else if (command === "update") await update(home, args.slice(1));
  else if (command === "setup" && args.length === 1) await setup();
  else if (command === "uninstall" && args.length === 1) await uninstall();
  else if (command === "rollback" && args.length === 1) await rollback();
  // An update runs the new version this way before switching to it: every module loads and the version answers.
  else if (command === "self-check" && args.length === 1) console.log(await version());
  else {
    console.error(USAGE);
    process.exitCode = 2;
  }
}

dropInheritedSettings(process.env);
main(process.argv.slice(2)).catch((error: unknown) => {
  if (
    error instanceof AgentAlreadyRunningError ||
    error instanceof AgentNotRunningError ||
    error instanceof RequestInputError
  )
    console.error(error.message);
  else console.error(error);
  process.exitCode = 1;
});
