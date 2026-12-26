import { fork } from "node:child_process";
import { on } from "node:events";
import { runCliProcess } from "./cli-runtime-host.mjs";
import { reportCliStartupError } from "./cli-startup-error.mjs";

try {
  if (
    process.env.FORMICAND_AGENT_LAUNCH !== "1" ||
    !process.env.FORMICAND_TASK_ID ||
    !process.env.FORMICAND_RUN_ID ||
    !process.env.FORMICAND_WORKSPACE
  )
    throw new Error("Start an Agent from the Formicand desktop or Web backend.");
  const args = process.argv.slice(2);
  const end = args.indexOf("--");
  const options = end < 0 ? args : args.slice(0, end);
  if (
    !options.some(
      (arg, index) =>
        arg === "--print" ||
        arg === "-p" ||
        (arg === "--mode" && ["rpc", "json"].includes(options[index + 1]))
    )
  )
    throw new Error("The Agent launcher requires a backend RPC or one-shot run.");
  delete process.env.FORMICAND_AGENT_LAUNCH;
  process.env.FORMICAND_PI_LAUNCHER_PID = String(process.pid);
  // Component release credentials are never model/Agent/tool credentials.
  delete process.env.FORMICAND_COMPONENTS_GITHUB_TOKEN;
  process.exitCode = await launch(args);
} catch (error) {
  reportCliStartupError(error);
  process.exitCode = 1;
}

// Only this process owns the lease and Pi's pipes. The preparer can drop its
// entire module graph and any restored transcript before Pi starts.
async function launch(args) {
  const taskId = process.env.FORMICAND_TASK_ID;
  const preparer = fork(new URL("./start-pi-runtime.mjs", import.meta.url), args, {
    execArgv: [],
    windowsHide: true,
    stdio: ["ignore", "inherit", "inherit", "ipc"]
  });
  let projectExecution;
  let projectExecutionTimer;
  let launchOptions;
  try {
    for await (const [message] of on(preparer, "message", { close: ["close"] })) {
      if (message.type === "project") {
        // The preparer holds the project catalog lock until we acknowledge.
        try {
          const { beginProjectExecution } = await import("../dist/src/workspace/project-execution.js");
          projectExecution = await beginProjectExecution(message.workspaceRoot, taskId);
        } catch (error) {
          if (preparer.connected) preparer.send({ error: error.message });
          continue;
        }
        projectExecutionTimer = refreshProjectExecution(projectExecution);
        if (preparer.connected) preparer.send({ ok: true });
      } else if (message.type === "ready") {
        launchOptions = message.options;
      }
    }
    if (preparer.exitCode !== 0) return preparer.exitCode ?? 1;
    if (!launchOptions) throw new Error("Agent launcher exited without a launch configuration");
    if (process.env.FORMICAND_AGENT_ROLE) {
      // The delegated agent's stdout is its durable event log.
      if (args.some((arg, index) => arg === "--mode" && args[index + 1] === "json")) {
        const { compactAgentOutputLine } = await import("../dist/src/runtime/agent-output-compaction.js");
        launchOptions.compactStdoutLine = compactAgentOutputLine;
      }
      return runCliProcess(launchOptions);
    }
    const workspaceRoot = launchOptions.env.FORMICAND_WORKSPACE;
    try {
      return await runCliProcess(launchOptions);
    } finally {
      const { MainRequestStore, mainRequestPath } = await import("../dist/src/storage/main-request-store.js");
      await new MainRequestStore(mainRequestPath(workspaceRoot, taskId), taskId)
        .materialize()
        .catch((error) => {
          console.error(
            `[formicand] materializing request snapshot failed: ${error instanceof Error ? error.message : String(error)}`
          );
        });
    }
  } finally {
    clearInterval(projectExecutionTimer);
    // eslint-disable-next-line no-restricted-syntax -- Main 退出的 finally 里释放执行权，失败时进程已结束、状态由下次启动校正
    await projectExecution?.release().catch(() => {});
  }
}

// Retry every tick without stopping Main or logging a persistent failure repeatedly.
function refreshProjectExecution(execution) {
  let refreshFailure;
  return setInterval(async () => {
    try {
      await execution.refresh();
      refreshFailure = undefined;
    } catch (error) {
      if (refreshFailure === error.message) return;
      refreshFailure = error.message;
      console.error(`[formicand] project execution refresh failed: ${error.message}`);
    }
  }, 10_000).unref();
}
