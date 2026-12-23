import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  formicandHome,
  installedEnvironment,
  installedPaths,
  prepareInstalledData
} from "../../scripts/data-home.cjs";
import { RequestInputError } from "../kit/request-input-error.js";
import { PromptClosedError } from "../kit/terminal.js";
import {
  pairCommand,
  statusCommand,
  unpairCommand,
  type ServerCommandContext
} from "../server-edition/commands.js";
import { createQueenLink } from "../server-edition/queen-link.js";
import { serveBackend } from "./backend.js";

/**
 * The `formicand` command of the server edition: the desktop app's backend
 * without a window, which keeps its own link to Queen. Everything else is done
 * from a computer with the client, or by Queen.
 */
const USAGE = `formicand：没有界面的 Formicand，由 Queen 派活，也可以从有客户端的电脑切过来操作

  formicand status          看是否在运行、有没有连上 Queen
  formicand pair [配对码]   接入 Queen；配对码在 Queen 那台机器上运行 queen pair 取
  formicand unpair          取消和 Queen 的配对
  formicand serve           在前台运行后台`;

/** The app folder this command runs from: dist/src/cli is three levels in. */
const appRoot = fileURLToPath(new URL("../../..", import.meta.url)).replace(/[\\/]$/, "");

async function version(): Promise<string> {
  const pkg = JSON.parse(await readFile(new URL("../../../package.json", import.meta.url), "utf8")) as {
    version: string;
  };
  return pkg.version;
}

async function serve(home: string) {
  const own = await version();
  const paths = installedPaths(appRoot, home);
  await prepareInstalledData(paths, own);
  Object.assign(process.env, installedEnvironment(paths));
  const existing = await serveBackend({ queenLink: createQueenLink({ home, version: own }) });
  if (existing) throw new RequestInputError(`${home} 已经有一个后台在运行（进程 ${String(existing.pid)}）`);
}

async function main(args: string[]) {
  const [command = "", ...rest] = args;
  // An Agent's tools run as the same user, and are told apart by the environment they inherit.
  if (process.env.FORMICAND_RUN_ID)
    throw new RequestInputError(
      "formicand 是给主人用的命令，在这里干活的 Agent 不能用它启停后台或改配对。要改什么请告诉主人，由主人来改。"
    );
  const home = formicandHome(process.env);
  const context = async (): Promise<ServerCommandContext> => ({
    home,
    version: await version(),
    interactive: process.stdin.isTTY,
    print: (text) => console.log(text)
  });
  if (command === "serve" && !rest.length) await serve(home);
  else if (command === "status" && !rest.length) await statusCommand(await context());
  else if (command === "pair" && rest.length < 2) await pairCommand(await context(), rest[0]);
  else if (command === "unpair" && !rest.length) await unpairCommand(await context());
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
