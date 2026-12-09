import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { RequestInputError } from "../src/kit/request-input-error.js";
import { ensureBrowserHost } from "./browser-host.js";
import { chat } from "./chat.js";
import { AgentAlreadyRunningError, AgentNotRunningError, controlAddress, controlRequest } from "./control.js";
import { dropInheritedSettings } from "./environment.js";
import { agentHome } from "./home.js";
import { PAIRING_MINUTES, type PairingOffer } from "./pairing.js";
import { terminalQr } from "./qr.js";
import { changedAgentModel, MODEL_KEY, readAgentModel, saveAgentModel } from "./model.js";
import { openSecretStore, type SecretStoreKind } from "./secrets.js";
import { startAgentService, type AgentStatus } from "./service.js";
import { readHiddenLine } from "./terminal.js";

const USAGE = `用法：formicand-agent <命令>

  serve         启动 personal Agent 常驻服务
                  --browser-host  Mac 上没有可用的浏览器扩展本机通信程序时登记它
  status        查看服务是否在运行
  chat [消息]   和 personal Agent 对话；带消息只问这一句（需要服务在运行）
  model set     设置模型连接，随后输入 Key（不显示）
                  --base-url <地址>  --model <模型>  --api <接口格式>
                  已设置过的项可以不写
  model show    查看模型连接
  pair          生成配对码（需要服务在运行）`;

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
  const service = await startAgentService({ home, version: await version() });
  console.log(`personal Agent ${service.status.version} 已启动：${home}`);
  // The installed Mac App asks for the browser extension's host, which only Formicand's App registered before.
  if (browserHost && process.platform === "darwin")
    ensureBrowserHost(homedir()).then(
      (wrote) => {
        if (wrote) console.log("已登记浏览器扩展的本机通信程序");
      },
      (error: unknown) => console.error("登记浏览器扩展的本机通信程序失败：", error)
    );
  const stop = () => {
    service.close().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error(error);
        process.exit(1);
      }
    );
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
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

async function pair(home: string) {
  const offer = (await controlRequest(controlAddress(home), "/pairing", "POST")) as PairingOffer;
  if (process.stdout.isTTY) console.log(terminalQr(offer.code));
  console.log(`配对码（${String(PAIRING_MINUTES)} 分钟内有效）：
${offer.code}
本机指纹：${offer.fingerprint}
${"name" in offer.host ? `机器名：${offer.host.name}` : `${offer.host.missing}：配对码里不带机器名，配对时要手动填地址`}`);
}

async function main(args: string[]) {
  const home = agentHome();
  const [command, action, ...rest] = args;
  if (command === "serve") await serve(home, args.slice(1));
  else if (command === "status") await status(home);
  else if (command === "chat") await chat(home, args.slice(1));
  else if (command === "model" && action === "set") await setModel(home, rest);
  else if (command === "model" && action === "show") await showModel(home);
  else if (command === "pair" && args.length === 1) await pair(home);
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
