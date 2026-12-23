import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  abandonTrial,
  rollBack,
  uninstall as uninstallProduct,
  writeAppCommand
} from "../src/kit/install/setup.js";
import { installedVersion, searchPath, useInstalledHome } from "../src/kit/install/versions.js";
import { agentHome, AgentNotRunningError } from "../src/kit/link/local.js";
import { RequestInputError } from "../src/kit/request-input-error.js";
import { ensureBrowserHost } from "./browser-host.js";
import { chat } from "./chat.js";
import { configCommand } from "./commands/config.js";
import { CommandContext } from "./commands/context.js";
import { devicesCommand, pairCommand } from "./commands/devices.js";
import { doctorCommand } from "./commands/doctor.js";
import { serviceManager } from "./commands/manager.js";
import { memoryCommand } from "./commands/memory.js";
import { modelCommand } from "./commands/model.js";
import { profileCommand } from "./commands/profile.js";
import { logsCommand, serviceCommand, statusCommand } from "./commands/run.js";
import { searchCommand } from "./commands/search.js";
import { setupCommand } from "./commands/setup.js";
import { updateCommand } from "./commands/update.js";
import { USAGE } from "./commands/usage.js";
import { AgentAlreadyRunningError } from "./control.js";
import { catalogCopy, dropInheritedSettings, startedByBrain } from "./environment.js";
import { QUEEN } from "./product.js";
import { startAgentService } from "./service.js";
import { PromptClosedError } from "../src/kit/terminal.js";

async function version(): Promise<string> {
  const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as {
    version: string;
  };
  return pkg.version;
}

async function serve(home: string, args: string[]) {
  const browserHost = args.includes("--browser-host");
  if (args.some((arg) => arg !== "--browser-host")) throw new RequestInputError(USAGE);
  if (await abandonTrial(target())) return;
  process.env.FORMICAND_MODEL_CATALOG_CACHE = catalogCopy(home);
  const installed = installedVersion(appRoot());
  // The system starts a service with little of the PATH that the brain's commands need.
  if (installed) process.env.PATH = await searchPath(installed.root, process.env);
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
  console.log(`Queen ${service.status.version} 已启动：${home}`);
  // The installed Mac App asks for the browser extension's host, which only Formicand's App registered before.
  if (browserHost && process.platform === "darwin")
    ensureBrowserHost(homedir()).then(
      (wrote) => {
        if (wrote) console.log("已登记浏览器扩展的本机通信程序");
      },
      (error: unknown) => console.error("登记浏览器扩展的本机通信程序失败：", error)
    );
  writeAppCommand(target()).then(
    (file) => {
      if (file) console.log(`已放好 queen 命令：${file}`);
    },
    (error: unknown) => console.error("放 queen 命令失败：", error)
  );
  process.once("SIGINT", () => {
    stop();
  });
  process.once("SIGTERM", () => {
    stop();
  });
}

/** The app folder this command runs from: dist/agent is two levels in. */
const appRoot = () => fileURLToPath(new URL("../..", import.meta.url)).replace(/[\\/]$/, "");

const target = () => ({ product: QUEEN, env: process.env, home: homedir(), appRoot: appRoot() });

/** Run with the version before an update that keeps failing to start. */
async function rollback() {
  const failed = await rollBack(target());
  console.log(failed ? `${failed} 起不来，已退回 ${await version()}` : "没有要退回的更新");
}

async function uninstall() {
  if (!installedVersion(appRoot()))
    throw new RequestInputError(
      "uninstall 只用于用安装命令装的 Queen；Mac 把 App 拖进废纸篓，Windows 在“已安装的应用”里卸载"
    );
  const { root, left } = await uninstallProduct(target());
  console.log(
    `已删除服务、命令和程序（${root}）。数据目录 ${agentHome(process.env)} 保留，不要了可以自己删掉。`
  );
  if (left) console.log(left);
}

const manager = () => serviceManager({ appRoot: appRoot() });

/** What the owner types. Each gets the words after its name. */
const COMMANDS: Record<string, (ctx: CommandContext, args: string[]) => Promise<void>> = {
  setup: (ctx, args) => setupCommand(ctx, appRoot(), args),
  model: modelCommand,
  search: searchCommand,
  profile: profileCommand,
  memory: memoryCommand,
  config: configCommand,
  pair: pairCommand,
  devices: devicesCommand,
  status: statusCommand,
  doctor: async (ctx, args) => {
    if (!(await doctorCommand(ctx, await manager(), args))) process.exitCode = 1;
  },
  logs: async (ctx, args) => logsCommand(ctx, await manager(), args),
  start: async (ctx, args) => serviceCommand(ctx, await manager(), "start", args),
  stop: async (ctx, args) => serviceCommand(ctx, await manager(), "stop", args),
  restart: async (ctx, args) => serviceCommand(ctx, await manager(), "restart", args),
  chat: (ctx, args) => chat(ctx.home, args),
  update: updateCommand
};

async function main(args: string[]) {
  if (startedByBrain(process.env))
    throw new RequestInputError(
      "queen 是给主人用的命令，大脑不能用它改自己的设置、配对设备或启停服务。要改什么请告诉主人，由主人来改。"
    );
  await useInstalledHome(QUEEN, appRoot(), process.env);
  const home = agentHome(process.env);
  const [command = "", ...rest] = args;
  if (command === "serve") await serve(home, rest);
  else if (command === "uninstall" && !rest.length) await uninstall();
  else if (command === "rollback" && !rest.length) await rollback();
  // An update runs the new version this way before switching to it: every module loads and the version answers.
  else if (command === "self-check" && !rest.length) console.log(await version());
  else if (Object.hasOwn(COMMANDS, command)) {
    const ctx = new CommandContext(home);
    try {
      await COMMANDS[command](ctx, rest);
    } finally {
      ctx.close();
    }
  } else if (["", "help", "--help", "-h"].includes(command)) console.log(USAGE);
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
  // What the owner turned away from may still be under way.
  if (error instanceof PromptClosedError) process.exit(1);
  process.exitCode = 1;
});
