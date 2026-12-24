import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  formicandHome,
  installedEnvironment,
  installedPaths,
  prepareInstalledData
} from "../../scripts/data-home.cjs";
import { controlService, showLogs } from "../kit/install/service-commands.js";
import { abandonTrial, checkDataFormat, rollBack, uninstall } from "../kit/install/setup.js";
import { detectInstallation, githubRepository, Updater } from "../kit/install/updater.js";
import { installedVersion, searchPath, useInstalledHome } from "../kit/install/versions.js";
import { RequestInputError } from "../kit/request-input-error.js";
import { PromptClosedError } from "../kit/terminal.js";
import {
  pairCommand,
  statusCommand,
  unpairCommand,
  updateCommand,
  type ServerCommandContext
} from "../server-edition/commands.js";
import { SERVER } from "../server-edition/product.js";
import { createQueenLink } from "../server-edition/queen-link.js";
import { serverService, setupCommand, type ServerInstall } from "../server-edition/setup.js";
import { serveBackend, stopBackend } from "./backend.js";

/**
 * The `formicand` command of the server edition: the desktop app's backend
 * without a window, which keeps its own link to Queen. Everything else is done
 * from a computer with the client, or by Queen. `setup`, `self-check` and
 * `rollback` are run by the install script, an update and a failed one.
 */
const USAGE = `formicand：没有界面的 Formicand，由 Queen 派活，也可以从有客户端的电脑切过来操作

  formicand status                  看是否在运行、有没有连上 Queen
  formicand pair [配对码]           接入 Queen；配对码在 Queen 那台机器上运行 queen pair 取
  formicand unpair                  取消和 Queen 的配对
  formicand start | stop | restart  启动、停止或重启后台服务
  formicand logs [-f] [-n <行数>]   看日志，-f 一直跟着看
  formicand update                  立即更新到最新版本
  formicand update check            只看有没有新版本
  formicand update auto on|off      打开或关掉自动更新（空闲时才换）
  formicand uninstall               删除服务、命令和程序，保留数据
  formicand serve                   在前台运行后台`;

/** The app folder this command runs from: dist/src/cli is three levels in. */
const appRoot = fileURLToPath(new URL("../../..", import.meta.url)).replace(/[\\/]$/, "");

async function packageJson() {
  return JSON.parse(await readFile(join(appRoot, "package.json"), "utf8")) as {
    version: string;
    repository?: string | { url?: string };
  };
}

async function serve(home: string, install: ServerInstall) {
  if (await abandonTrial(install)) return;
  const pkg = await packageJson();
  const paths = installedPaths(appRoot, home);
  await prepareInstalledData(paths, pkg.version);
  Object.assign(process.env, installedEnvironment(paths));
  const installed = installedVersion(appRoot);
  // The system starts a service with little of the PATH that its Agents' commands need.
  if (installed) process.env.PATH = await searchPath(installed.root, process.env);
  const installation = await detectInstallation(install);
  const existing = await serveBackend({
    queenLink: createQueenLink({ home, version: pkg.version }),
    selfUpdate: (idle) =>
      new Updater({
        product: SERVER,
        home: join(home, "server"),
        version: pkg.version,
        repository: githubRepository(pkg),
        installation,
        releasesUrl: process.env.FORMICAND_RELEASES_URL,
        idle,
        // The backend's own way to stop, which finishes what it has under way first.
        restart: () => process.emit("SIGTERM")
      })
  });
  if (existing) throw new RequestInputError(`${home} 已经有一个后台在运行（进程 ${String(existing.pid)}）`);
  await checkDataFormat(install);
}

/** Whether every module the backend needs loads; an update runs the new version this way before switching to it. */
async function selfCheck(version: string) {
  await import("../dashboard/application.js");
  console.log(version);
}

async function main(args: string[]) {
  const [command = "", ...rest] = args;
  // An Agent's tools run as the same user, and are told apart by the environment they inherit.
  if (process.env.FORMICAND_RUN_ID)
    throw new RequestInputError(
      "formicand 是给主人用的命令，在这里干活的 Agent 不能用它启停后台或改配对。要改什么请告诉主人，由主人来改。"
    );
  await useInstalledHome(SERVER, appRoot, process.env);
  const home = formicandHome(process.env);
  const { version } = await packageJson();
  const install: ServerInstall = {
    product: SERVER,
    env: process.env,
    home: homedir(),
    appRoot,
    end: () => stopBackend(),
    dataFormat: async () => (await import("../server-edition/data-format.js")).dataFormat(appRoot, home)
  };
  const ctx: ServerCommandContext = {
    home,
    version,
    interactive: process.stdin.isTTY,
    print: (text) => console.log(text)
  };
  const alone = !rest.length;
  if (command === "serve" && alone) await serve(home, install);
  else if (command === "status" && alone) await statusCommand(ctx);
  else if (command === "pair" && rest.length < 2) await pairCommand(ctx, rest[0]);
  else if (command === "unpair" && alone) await unpairCommand(ctx);
  else if ((command === "start" || command === "stop" || command === "restart") && alone)
    await controlService(await serverService(ctx, install), command);
  else if (
    command === "logs" &&
    (await showLogs(await serverService(ctx, install), join(home, "logs", "server.log"), rest))
  )
    return;
  else if (command === "update" && (await updateCommand(ctx, rest.join(" ")))) return;
  else if (command === "uninstall" && alone) {
    if (!installedVersion(appRoot)) throw new RequestInputError("这个 Formicand 不是用安装命令装的");
    const { root, left } = await uninstall(install);
    console.log(`已删除服务、命令和程序（${root}）。数据目录 ${home} 保留，不要了可以自己删掉。`);
    if (left) console.log(left);
  } else if (command === "setup" && alone) await setupCommand(ctx, install);
  else if (command === "rollback" && alone) {
    const failed = await rollBack(install);
    console.log(failed ? `${failed} 起不来，已退回 ${version}` : "没有要退回的更新");
  } else if (command === "self-check" && alone) await selfCheck(version);
  else if (["", "help", "--help", "-h"].includes(command)) console.log(USAGE);
  else {
    console.error(USAGE);
    process.exitCode = 2;
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  if (error instanceof RequestInputError) console.error(error.message);
  else console.error(error);
  // A question left open can keep the terminal, and so this process, waiting.
  if (error instanceof PromptClosedError) process.exit(1);
  process.exitCode = 1;
});
