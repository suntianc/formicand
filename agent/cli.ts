import { readFile } from "node:fs/promises";
import { AgentAlreadyRunningError, AgentNotRunningError, controlAddress, controlRequest } from "./control.js";
import { dropInheritedSettings } from "./environment.js";
import { agentHome } from "./home.js";
import { startAgentService, type AgentStatus } from "./service.js";

const USAGE = `用法：formicand-agent <命令>

  serve    启动 personal Agent 常驻服务
  status   查看服务是否在运行`;

async function version(): Promise<string> {
  const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as {
    version: string;
  };
  return pkg.version;
}

async function serve(home: string) {
  const service = await startAgentService({ home, version: await version() });
  console.log(`personal Agent ${service.status.version} 已启动：${home}`);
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

async function main(command: string | undefined) {
  const home = agentHome();
  if (command === "serve") await serve(home);
  else if (command === "status") await status(home);
  else {
    console.error(USAGE);
    process.exitCode = 2;
  }
}

dropInheritedSettings(process.env);
main(process.argv[2]).catch((error: unknown) => {
  if (error instanceof AgentAlreadyRunningError || error instanceof AgentNotRunningError)
    console.error(error.message);
  else console.error(error);
  process.exitCode = 1;
});
