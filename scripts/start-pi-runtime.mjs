import { formicandProviderId } from "../dist/src/runtime/model-profile.js";
import { parseMainRequestModel } from "../dist/src/storage/main-request-store.js";
import { access } from "node:fs/promises";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  configuredReasoningEffort,
  configuredThinkingFormat,
  configuredSupportsReasoningEffort,
  configuredSupportsPromptCacheKey,
  normalizeReasoningEffort,
  runtimeSettingsEnv
} from "../dist/src/runtime/runtime-settings.js";
import { ensurePiRetryDefaults } from "../dist/src/runtime/model-retry.js";
import { piShellEnvironment } from "../dist/src/platform/project-shell.js";
import { resolveModelRole, roleConnectionEnv } from "../dist/src/runtime/role-models.js";
import { modelConnections } from "../dist/src/runtime/model-providers.js";
import { compactAgentOutputLine } from "../dist/src/runtime/agent-output-compaction.js";
import { installSearchToolAdapters } from "./search-tool-adapter.mjs";
import { formicandDataPaths } from "./data-home.cjs";
import { preflightCliShell } from "./cli-shell-compatibility.mjs";
import { runCliProcess } from "./cli-runtime-host.mjs";

export async function startPi() {
  // Component release credentials are never model/Agent/tool credentials.
  delete process.env.FORMICAND_COMPONENTS_GITHUB_TOKEN;
  // A delegated agent uses the same launcher and extension as Main; only the
  // role selects the other lifecycle. It is not a Main and must not take a Main
  // slot, a project execution lease or Main's continuation state.
  if (process.env.FORMICAND_AGENT_ROLE) {
    await startDelegatedAgent();
    return;
  }
  // A Main dispatched by the program must own a durable capacity slot before it
  // does any work. Registering the process itself closes the spawn→bind window:
  // a child whose reservation was already released refuses to run, so recovery
  // can never hand a second slot to a process it cannot count.
  preflightCliShell();
  const capacityGrant = process.env.FORMICAND_MAIN_CAPACITY_GRANTED;
  if (capacityGrant) {
    try {
      const { openMainCapacityGate } = await import("./main-capacity-gate.mjs");
      const capacity = await openMainCapacityGate();
      if (!capacity) throw new Error("外部 Main 容量配置缺失，未启动");
      if (!(await capacity.bindProcess(capacityGrant, process.pid)))
        throw new Error("外部 Main 名额已释放，未启动");
      // Children of this Main must not inherit the grant and claim the slot.
      delete process.env.FORMICAND_MAIN_CAPACITY_GRANTED;
      // The budget owns this Run for its whole life: an answer that arrives
      // between turns is resumed through the backend, which admits the turn.
      process.env.FORMICAND_MAIN_CAPACITY_MANAGED = "1";
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  }
  let projectExecution;
  let projectExecutionTimer;
  try {
    const harnessRoot = resolve(process.env.FORMICAND_HARNESS_ROOT ?? process.cwd());
    const executable = await resolvePiEntry(harnessRoot);
    if (!executable) {
      console.error("Formicand Agent 运行时未安装完整，请运行 npm ci 或重新安装 Formicand。");
      process.exit(1);
    }

    const userArgs = process.argv.slice(2);
    const optionBoundary = userArgs.indexOf("--");
    const optionArgs = optionBoundary < 0 ? userArgs : userArgs.slice(0, optionBoundary);
    const hasExtension = optionArgs.includes("--extension") || optionArgs.includes("-e");
    const hasModel = optionArgs.includes("--model");
    const formicandPrompt = resolve(harnessRoot, ".pi", "prompts", "formicand-main.md");
    const { formicandConfigPath, readHostFormicandConfig } = await import("../dist/src/runtime/config.js");
    const launchConfigPath = formicandConfigPath();
    let launchConfig;
    try {
      // Host credentials supply the effective model keys.
      launchConfig = readHostFormicandConfig(process.cwd());
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
    const runtimeEnv = runtimeSettingsEnv(launchConfig);
    const thinkingIndex = optionArgs.lastIndexOf("--thinking");
    let thinkingLevel;
    let supportsReasoningEffort;
    let thinkingFormat;
    let supportsPromptCacheKey;
    try {
      if (thinkingIndex >= 0) {
        const value = optionArgs[thinkingIndex + 1];
        if (value === undefined || value.startsWith("--"))
          throw new Error("--thinking requires a value (off, minimal, low, medium, high, xhigh, max)");
        thinkingLevel = normalizeReasoningEffort(value, "--thinking");
        userArgs[thinkingIndex + 1] = thinkingLevel;
      } else {
        thinkingLevel = configuredReasoningEffort(runtimeEnv);
      }
      supportsReasoningEffort = configuredSupportsReasoningEffort(runtimeEnv);
      thinkingFormat = configuredThinkingFormat(runtimeEnv);
      supportsPromptCacheKey = configuredSupportsPromptCacheKey(runtimeEnv);
    } catch (error) {
      console.error(`Invalid Formicand reasoning configuration: ${error.message}`);
      process.exit(1);
    }
    const data = formicandDataPaths(process.env, launchConfig);
    const workspaceRoot = data.workspaceRoot;
    let configuredModel = process.env.FORMICAND_MODEL ?? launchConfig.model ?? "glm-5.3";
    const agentDir = data.piAgentDir;
    mkdirSync(agentDir, { recursive: true });
    // Pi must prepare a cut before it calls the hook, even for /compact.
    // The extension independently selects and budgets the actual retained tail.
    await ensurePiRetryDefaults(agentDir, 1);
    await installSearchToolAdapters(agentDir);
    const taskId = process.env.FORMICAND_TASK_ID;
    const { LocalWorkspaceStore } = await import("../dist/src/workspace/workspace-store.js");
    const savedTask = await new LocalWorkspaceStore(workspaceRoot).readTask(taskId).catch((error) => {
      if (error.message === `unknown task: ${taskId}`) return undefined;
      throw error;
    });
    // Supervisor wakeups must honor a later project selection too. Durable task
    // storage and Pi history stay where they were; only the execution CWD changes.
    let projectDirectory = resolve(
      savedTask?.projectDirectory ?? process.env.FORMICAND_PROJECT_DIR ?? process.cwd()
    );
    let taskProjectId;
    try {
      taskProjectId = savedTask?.projectId;
      if (taskProjectId) {
        const { ProjectCatalog } = await import("../dist/src/workspace/project-catalog.js");
        const { beginProjectExecution } = await import("../dist/src/workspace/project-execution.js");
        await new ProjectCatalog(workspaceRoot).withProjectLock(taskProjectId, async (project) => {
          projectDirectory = project.projectDirectory;
          projectExecution = await beginProjectExecution(workspaceRoot, taskId);
        });
        // A failed refresh does not stop Main and the next 10-second tick retries; a lasting failure is logged once.
        let refreshFailure;
        const refreshExecution = () =>
          projectExecution.refresh().then(
            () => {
              refreshFailure = undefined;
            },
            (error) => {
              if (refreshFailure === error.message) return;
              refreshFailure = error.message;
              console.error(`[formicand] project execution refresh failed: ${error.message}`);
            }
          );
        projectExecutionTimer = setInterval(() => void refreshExecution(), 10_000);
        projectExecutionTimer.unref();
      }
    } catch (error) {
      // eslint-disable-next-line no-restricted-syntax -- 启动失败即将以退出码 1 结束，释放执行权失败不能覆盖原始错误
      await projectExecution?.release().catch(() => {});
      console.error(error.message);
      process.exit(1);
    }
    const roleBinding =
      launchConfig.roleModels?.host?.main ??
      (taskProjectId ? launchConfig.roleModels?.projects?.[taskProjectId]?.main : undefined);
    let mainRole;
    if (roleBinding && !process.env.FORMICAND_API_BASE && !process.env.FORMICAND_MODEL) {
      const modelIndex = optionArgs.lastIndexOf("--model");
      const requestedModel = modelIndex >= 0 ? optionArgs[modelIndex + 1] : undefined;
      try {
        mainRole = resolveModelRole(launchConfig, {
          ...(taskProjectId ? { projectId: taskProjectId } : {}),
          ...(requestedModel ? { model: requestedModel } : {}),
          ...(thinkingIndex >= 0 ? { thinkingLevel } : {})
        });
      } catch (error) {
        console.error(error.message);
        process.exit(1);
      }
      configuredModel = mainRole.model;
      if (thinkingIndex < 0) thinkingLevel = mainRole.thinkingLevel;
      supportsReasoningEffort = mainRole.profile.supportsReasoningEffort;
      thinkingFormat = mainRole.profile.thinkingFormat ?? "auto";
      supportsPromptCacheKey = mainRole.profile.supportsPromptCacheKey;
    }

    const sessionDirectoryArg = optionArgs.lastIndexOf("--session-dir");
    if (
      (optionArgs.includes("--continue") || optionArgs.includes("-c")) &&
      !optionArgs.some((arg) =>
        ["--no-session", "--session", "--session-id", "--resume", "-r", "--fork"].includes(arg)
      ) &&
      sessionDirectoryArg >= 0 &&
      userArgs[sessionDirectoryArg + 1]
    ) {
      const { restoreUnflushedTaskSession } = await import("./main-session.mjs");
      await restoreUnflushedTaskSession(
        userArgs[sessionDirectoryArg + 1],
        projectDirectory,
        resolve(workspaceRoot, taskId, "agents/main/context/messages.json")
      );
      if (process.env.FORMICAND_MAIN_CONTINUATION) {
        const { restorePendingTaskInput } = await import("./main-session.mjs");
        await restorePendingTaskInput(
          userArgs[sessionDirectoryArg + 1],
          projectDirectory,
          process.env.FORMICAND_MAIN_CONTINUATION
        );
      }
    }
    // Dashboard message edits resume an explicitly selected version, never a
    // newer abandoned session discovered from the same Task directory.
    const dashboardSessionIndex = optionArgs.lastIndexOf("--session");
    if (process.env.FORMICAND_MAIN_CONTINUATION && dashboardSessionIndex >= 0 && sessionDirectoryArg >= 0) {
      const { restorePendingTaskInput } = await import("./main-session.mjs");
      await restorePendingTaskInput(
        userArgs[sessionDirectoryArg + 1],
        projectDirectory,
        process.env.FORMICAND_MAIN_CONTINUATION,
        userArgs[dashboardSessionIndex + 1]
      );
    }
    const connections = modelConnections(launchConfig);
    const activeConnection = connections.profiles.find((profile) => profile.id === connections.activeId);
    const roleEnv = mainRole ? roleConnectionEnv(mainRole) : {};
    // Use the host-selected connection when the run has no explicit override.
    const connectionId =
      roleEnv.FORMICAND_CONNECTION_ID ??
      process.env.FORMICAND_CONNECTION_ID ??
      activeConnection?.contextId ??
      activeConnection?.id ??
      "";
    const providerId = process.env.FORMICAND_MAIN_RETRY_MODEL
      ? parseMainRequestModel(process.env.FORMICAND_MAIN_RETRY_MODEL).provider
      : formicandProviderId(
          roleEnv.FORMICAND_API_BASE ||
            process.env.FORMICAND_API_BASE ||
            launchConfig.baseUrl ||
            launchConfig.apiBase ||
            "",
          connectionId
        );
    const args = [
      // Pi's MCP client stays on for Main, but its servers come only from the
      // extension (`~/.formicand/mcp.json`, see .pi/runtime/mcp.ts). Ignoring
      // project trust keeps a project's `.pi/mcp.json`, settings and extensions
      // from adding anything on their own.
      "--no-approve",
      // Pi would also scan its own state folder and project `.pi/skills`;
      // Formicand resolves one catalog itself and hands it to the prompt.
      "--no-skills",
      ...(hasExtension ? [] : ["--extension", resolve(harnessRoot, ".pi", "extensions", "formicand.ts")]),
      ...(hasModel ? [] : ["--provider", providerId, "--model", configuredModel]),
      // Pass the level explicitly: Pi otherwise restores old session defaults,
      // including the "off" value written by earlier Formicand launches.
      ...(thinkingIndex >= 0 ? [] : ["--thinking", thinkingLevel]),
      // Formicand's prompt is the whole system prompt: Pi adds no preamble,
      // tool list or rules of its own (see .pi/runtime/tool-guidance.ts).
      "--system-prompt",
      formicandPrompt,
      ...userArgs
    ];
    const childEnv = {
      ...process.env,
      ...runtimeEnv,
      ...roleEnv,
      ...(process.env.FORMICAND_CONFIG || existsSync(launchConfigPath)
        ? { FORMICAND_CONFIG: launchConfigPath }
        : {}),
      FORMICAND_HARNESS_ROOT: harnessRoot,
      FORMICAND_CONFIG_ROOT: process.cwd(),
      FORMICAND_PROJECT_DIR: projectDirectory,
      FORMICAND_API_KEY: roleEnv.FORMICAND_API_KEY ?? process.env.FORMICAND_API_KEY ?? launchConfig.apiKey,
      FORMICAND_API_BASE:
        roleEnv.FORMICAND_API_BASE ??
        process.env.FORMICAND_API_BASE ??
        launchConfig.baseUrl ??
        launchConfig.apiBase,
      FORMICAND_MODEL: configuredModel,
      FORMICAND_CONNECTION_ID: roleEnv.FORMICAND_CONNECTION_ID ?? connectionId,
      FORMICAND_REASONING_EFFORT: thinkingLevel,
      FORMICAND_THINKING_FORMAT: roleEnv.FORMICAND_THINKING_FORMAT ?? thinkingFormat,
      FORMICAND_SUPPORTS_REASONING_EFFORT: supportsReasoningEffort ? "1" : "0",
      FORMICAND_SUPPORTS_PROMPT_CACHE_KEY: supportsPromptCacheKey ? "1" : "0",
      FORMICAND_WORKSPACE: workspaceRoot,
      FORMICAND_TASK_ID: taskId,
      // A one-shot prompt is this process's initial turn. Callbacks already in
      // the Inbox must join that turn instead of opening their own before Pi
      // submits the prompt.
      ...(optionArgs.includes("--print") || optionArgs.includes("-p")
        ? { FORMICAND_INITIAL_PROMPT: "1" }
        : {}),
      PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: "1"
    };
    try {
      process.exitCode = await runCliProcess({
        bootstrap: fileURLToPath(new URL("./cli-shell-boot.mjs", import.meta.url)),
        executable,
        args,
        env: piShellEnvironment(childEnv),
        projectDirectory
      });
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

/** Locate the installed Pi entry, whichever way npm laid the package out. */
async function resolvePiEntry(harnessRoot) {
  // The launcher imports this entry as JavaScript. On Windows npm's .bin contains shell shims.
  const modules = resolve(harnessRoot, "node_modules");
  const piBin =
    process.platform === "win32"
      ? resolve(modules, "@earendil-works/pi-coding-agent/dist/bundle/cli.js")
      : resolve(modules, ".bin/pi");
  try {
    await access(piBin);
    return piBin;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  // npm may hoist dependencies outside the package; resolve from this installed module.
  // When neither is installed the caller prints the install hint and exits 1.
  let entry;
  try {
    entry = fileURLToPath(new URL("./bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
  } catch (error) {
    if (error.code === "ERR_MODULE_NOT_FOUND") return undefined;
    throw error;
  }
  try {
    await access(entry);
    return entry;
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Whether this delegated process may use MCP at all: the custom Agent's
 * definition, or the built-in role's setting, names at least one server.
 */
function delegatedUsesMcp() {
  const raw = process.env.FORMICAND_AGENT_DEFINITION ?? process.env.FORMICAND_BUILTIN_AGENT;
  if (!raw) return false;
  const { mcp } = JSON.parse(raw);
  return mcp === "all" || (Array.isArray(mcp) && mcp.length > 0);
}

/**
 * Launch one delegated agent turn.
 *
 * The backend already fixed the role, Task/Run/callId and work site in the
 * environment and the CWD. This path only adds the shared Pi flags, keeps the
 * new-capability defaults off, and hands the process to the same extension.
 */
async function startDelegatedAgent() {
  // The backend owns this process's connection and passes it down. A work site
  // is project code, so a config.json inside it can never supply model settings.
  const missing = ["FORMICAND_API_BASE", "FORMICAND_API_KEY", "FORMICAND_MODEL"].filter(
    (name) => !process.env[name]
  );
  if (missing.length > 0) {
    console.error(`Formicand 子代理启动缺少模型环境变量：${missing.join("、")}。`);
    process.exit(1);
  }
  const harnessRoot = resolve(process.env.FORMICAND_HARNESS_ROOT ?? process.cwd());
  const executable = await resolvePiEntry(harnessRoot);
  if (!executable) {
    console.error("Formicand Agent 运行时未安装完整，请运行 npm ci 或重新安装 Formicand。");
    process.exit(1);
  }
  const baseUrl = process.env.FORMICAND_API_BASE;
  const model = process.env.FORMICAND_MODEL;
  const thinkingLevel = normalizeReasoningEffort(
    process.env.FORMICAND_REASONING_EFFORT ?? configuredReasoningEffort(),
    "FORMICAND_REASONING_EFFORT"
  );
  const providerId = formicandProviderId(baseUrl, process.env.FORMICAND_CONNECTION_ID ?? "");
  const args = [
    // MCP stays off unless the custom Agent or the built-in role's setting names a server.
    ...(delegatedUsesMcp() ? [] : ["--no-mcp"]),
    "--no-approve",
    "--extension",
    resolve(harnessRoot, ".pi", "extensions", "formicand.ts"),
    "--provider",
    providerId,
    "--model",
    model,
    "--thinking",
    thinkingLevel,
    // Formicand resolves the skill catalog itself (see skill-registry).
    "--no-skills",
    "--system-prompt",
    resolve(harnessRoot, ".pi", "prompts", "formicand-subagent.md"),
    ...process.argv.slice(2)
  ];
  const argv = process.argv.slice(2);
  const jsonEvents = argv.some((value, index) => value === "--mode" && argv[index + 1] === "json");
  process.exitCode = await runCliProcess({
    executable,
    args,
    env: piShellEnvironment(process.env),
    projectDirectory: process.cwd(),
    // This process's stdout is the agent's durable event log.
    ...(jsonEvents ? { compactStdoutLine: compactAgentOutputLine } : {})
  });
}
