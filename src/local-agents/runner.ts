import { mkdir } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { isHttpServer } from "../kit/mcp/mcp-config.js";
import { sanitizeRecording } from "../kit/redact.js";
import { locateRunProgram } from "../platform/local-program-executable.js";
import { ownLocalProcesses } from "../platform/local-program-owner.js";
import { hostConfigRoot, readHostFormicandConfig } from "../runtime/config.js";
import { configuredSubagentTimeout, runtimeSettingsEnv } from "../runtime/runtime-settings.js";
import { subagentContext } from "../runtime/subagent-context.js";
import { finishSubagent } from "../runtime/subagent-result.js";
import { localControls } from "./controls.js";
import { LocalEvents } from "./events.js";
import {
  continuationSession,
  LocalFailure,
  localLaunch,
  type LocalLaunch,
  type LocalSession
} from "./launch.js";
import { PROGRAM_LABELS } from "./selection.js";
import { localTools, type LocalTools } from "./tools.js";

export interface LocalRun {
  launch: LocalLaunch;
  executablePath: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  deliverablesDirectory: string;
  sessionDirectory: string;
  original?: LocalSession;
  brief: string;
  tools: LocalTools;
  controls: ReturnType<typeof localControls>;
  events: LocalEvents;
  signal: AbortSignal;
}

async function readBrief() {
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) text += chunk;
  if (!text.trim()) throw new LocalFailure("本机子助手没有收到任务书，请重新派活。");
  return text.trim();
}

/** Stdin and an authenticated result are the same host contract as the Pi launcher.
 * Only the runner has Formicand environment variables and host tool credentials. */
async function run() {
  const role = z.enum(["executor", "reviewer"]).parse(process.env.FORMICAND_AGENT_ROLE);
  const context = subagentContext(role);
  const sessionDirectory = z.string().refine(isAbsolute).parse(process.env.FORMICAND_LOCAL_SESSION_DIR);
  const abort = new AbortController();
  const signal = abort.signal;
  const cancel = () => abort.abort();
  process.on("SIGTERM", cancel);
  process.on("SIGINT", cancel);
  const controls = localControls(context, signal);
  const secrets = [context.token];
  const events = new LocalEvents(secrets);
  let timer: NodeJS.Timeout | undefined;
  const timeoutError = new LocalFailure("本机子助手运行超时，请调整子助手超时设置或缩小任务范围。");
  let tools: LocalTools | undefined;
  let failure: LocalFailure | undefined;
  let response = "";
  events.start();
  try {
    const launch = localLaunch.parse(JSON.parse(process.env.FORMICAND_LOCAL_AGENT ?? "{}"));
    const config = readHostFormicandConfig(hostConfigRoot());
    const timeout = configuredSubagentTimeout(runtimeSettingsEnv(config));
    if (timeout > 0) timer = setTimeout(() => abort.abort(timeoutError), timeout);
    const brief = await readBrief();
    const original =
      process.env.FORMICAND_LOCAL_RESUME === "1"
        ? await continuationSession(sessionDirectory, launch.program)
        : undefined;
    await mkdir(context.deliverablesDirectory, { recursive: true });
    await ownLocalProcesses();
    const found = await locateRunProgram(launch.program, launch.executablePath, signal);
    if (!found)
      throw new LocalFailure("找不到 " + PROGRAM_LABELS[launch.program] + "，请在设置中检查程序路径。");
    tools = await localTools(context, config, controls, abort);
    secrets.push(tools.headers.Authorization, tools.headers.Authorization.slice(7));
    for (const { config: server } of tools.servers) {
      const values = isHttpServer(server) ? server.headers : server.env;
      for (const [key, value] of Object.entries(values ?? {})) {
        if (value.length < 4) continue;
        if (isHttpServer(server) || /key|token|authorization|password|secret/i.test(key)) {
          secrets.push(value);
          const payload = /^(?:Bearer|Basic)\s+(.+)/i.exec(value)?.[1];
          if (payload) secrets.push(payload);
        }
      }
    }
    signal.throwIfAborted();
    if (launch.program === "antigravity")
      throw new LocalFailure(PROGRAM_LABELS[launch.program] + " 暂不支持本机派活。");
    const execute =
      launch.program === "codex"
        ? (await import("./codex/agent.js")).runCodex
        : (await import("./claude/agent.js")).runClaude;
    const text = await execute({
      ...found,
      launch,
      sessionDirectory,
      original,
      brief,
      tools,
      controls,
      events,
      signal,
      cwd: context.workingDirectory,
      deliverablesDirectory: context.deliverablesDirectory
    });
    signal.throwIfAborted();
    response = String(sanitizeRecording(text, secrets));
  } catch (error) {
    if (signal.aborted)
      failure = signal.reason === timeoutError ? timeoutError : new LocalFailure("本机子助手已取消。");
    else if (error instanceof LocalFailure) failure = error;
    else {
      console.error("[formicand] 本机子助手运行失败", error instanceof Error ? error.name : "Error");
      failure = new LocalFailure("本机子助手启动失败，请检查程序、工作目录和工具配置。");
    }
  } finally {
    clearTimeout(timer);
    cancel();
    await controls.stop();
    await tools?.close();
    const error = await finishSubagent(context, {
      tracePath: sessionDirectory,
      response,
      review: tools?.review,
      stopReason: failure ? "error" : "stop",
      timedOut: failure === timeoutError,
      error: failure?.message,
      exhausted: failure?.exhausted
    });
    events.finish(error);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  // The host redirects stdout to a regular file. Flush it before terminating SDK
  // timers or a stalled external process can hold a finished attempt open.
  run().then(
    () => process.stdout.write("", () => process.exit(0)),
    (error: unknown) => {
      console.error("[formicand] 无法写入本机子助手结果", error instanceof Error ? error.name : "Error");
      process.exit(1);
    }
  );
}
