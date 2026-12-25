import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { createSubagentBackend } from "../../dist/src/dashboard/subagent-backend.js";
import { agentLocations, resolveAgent } from "../../dist/src/runtime/agent-definitions.js";
import { createLocalPrograms } from "../../dist/src/local-agents/programs.js";
import { DurableScheduler, InboxStore } from "../../dist/src/runtime/scheduler.js";
import { LocalWorkspaceStore } from "../../dist/src/workspace/workspace-store.js";
import { attachmentGrants } from "../../dist/src/workspace/attachment-capabilities.js";
import { eventually } from "./local-programs.mjs";

export const run = { taskId: "task", runId: "run" };
export async function json(path, fallback) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return fallback;
  }
}
export async function lines(path) {
  try {
    return (await readFile(path, "utf8"))
      .split("\n")
      .slice(0, -1)
      .map((line) => JSON.parse(line));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return [];
  }
}

export async function installFixture(program, executablePath) {
  const script = await readFile(new URL(program + "-run.cjs", import.meta.url), "utf8");
  if (program === "antigravity")
    await copyFile(
      new URL("antigravity-native.cjs", import.meta.url),
      join(dirname(executablePath), "antigravity-native.cjs")
    );
  if (process.platform === "win32" && program !== "claude") {
    await writeFile(executablePath + ".cjs", script);
    await writeFile(executablePath, '@"' + process.execPath + '" "%~f0.cjs" %*\r\n');
  } else if (process.platform === "win32") {
    const dir = join(dirname(executablePath), "node_modules", "@anthropic-ai", "claude-code");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "cli.js"), script);
    await writeFile(
      executablePath,
      '@"' + process.execPath + '" "%~dp0node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n'
    );
  } else await writeFile(executablePath, "#!/usr/bin/env node\n" + script, { mode: 0o755 });
}

// A real backend, durable queue, isolated work sites and the actual SDK transport.
export async function localAgent(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "delegated-cli-"));
  const workspaceRoot = join(root, "workspace");
  const project = join(root, "project");
  const home = join(root, "data");
  const configPath = join(home, "config.json");
  const program = options.program ?? "claude";
  const profileId = {
    codex: "local:codex#mini",
    claude: "local:claude#sonnet",
    antigravity: "local:antigravity#pro"
  }[program];
  const command = program === "antigravity" ? "agy" : program;
  const executablePath = join(root, "fake bin", command + (process.platform === "win32" ? ".cmd" : ""));
  const taskRoot = join(workspaceRoot, "task");
  const runRoot = join(taskRoot, "runs", "run");
  const log = join(root, "calls.jsonl");
  const scheduler = new DurableScheduler(join(runRoot, "queue.json"));
  const main = new InboxStore(join(runRoot, "agents", "main", "inbox-store.json"));
  const old = { ...process.env };
  if (program === "antigravity") {
    for (const name of Object.keys(process.env))
      if (/^(AGY_|ANTIGRAVITY_|GEMINI_|SSH_(CLIENT|TTY|CONNECTION))/i.test(name)) delete process.env[name];
  }
  Object.assign(process.env, {
    HOME: root,
    USERPROFILE: root,
    CODEX_HOME: join(root, "own codex"),
    FORMICAND_HOME: home,
    FORMICAND_CONFIG: configPath,
    FORMICAND_API_KEY: "fixture-host-key",
    FORMICAND_PROTECTED_PATHS: "protected.txt",
    PI_TEST_KEY: "private",
    CLAUDECODE: "1",
    CLAUDE_CODE_ENTRYPOINT: "cli",
    CLAUDE_CODE_SESSION_ID: "parent",
    CODEX_THREAD_ID: "parent",
    CLAUDE_CODE_MESSAGING_TOKEN: "parent",
    ANTHROPIC_API_KEY: "fixture-api-key",
    ANTHROPIC_AUTH_TOKEN: "fixture-auth-token",
    OPENAI_API_KEY: "fixture-api-key",
    GEMINI_API_KEY: "fixture-api-key",
    AWS_ACCESS_KEY_ID: "fixture-cloud-access",
    AWS_SECRET_ACCESS_KEY: "fixture-cloud-secret",
    ELECTRON_RUN_AS_NODE: "1",
    NODE_OPTIONS: "--no-warnings",
    JAVA_HOME: "java",
    GOPATH: "golang",
    ANDROID_HOME: "android",
    NVM_DIR: "nvm",
    SSH_AUTH_SOCK: "sock",
    GIT_TRACE_SETUP: "0",
    ...options.env
  });
  const config = {
    localPrograms: { [program]: { executablePath, ...options.settings } },
    roleModels: {
      version: 1,
      host: {
        executor: { profileId, thinkingLevel: "high", ...options.executor },
        reviewer: { profileId, ...options.reviewer }
      }
    },
    ...options.config
  };
  let backend;
  const changes = [];
  const programs = createLocalPrograms({
    config: () => config.localPrograms,
    timeoutMs: options.timeoutMs ?? 4000,
    changed: async (...args) => {
      changes.push(args);
    },
    save: async (program, settings) => {
      config.localPrograms[program] = settings;
    }
  });
  t.after(async () => {
    try {
      for (const item of await scheduler.list())
        if (["queued", "leased"].includes(item.status))
          await backend?.cancel({ ...run, callId: item.stepId });
      await backend?.stop();
      await programs.stop();
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key];
      Object.assign(process.env, old);
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  await Promise.all(
    [home, workspaceRoot, project, join(root, "fake bin")].map((path) => mkdir(path, { recursive: true }))
  );
  await writeFile(configPath, JSON.stringify(config));
  await writeFile(join(project, "AGENTS.md"), "Read the test brief.\n");
  await writeFile(join(project, "CLAUDE.md"), "Keep the fixture isolated.\n");
  await writeFile(join(project, "protected.txt"), "unchanged");
  for (const args of [
    ["init", "-b", "main"],
    ["add", "-A"],
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture"]
  ])
    await promisify(execFile)("git", args, { cwd: project });
  if (program === "codex") {
    await mkdir(process.env.CODEX_HOME);
    await writeFile(join(process.env.CODEX_HOME, "auth.json"), "fixture-only");
    await writeFile(join(process.env.CODEX_HOME, "config.toml"), 'model_reasoning_effort = "persistent"\n');
  }
  await installFixture(program, executablePath);
  const store = new LocalWorkspaceStore(workspaceRoot);
  await store.createTask("task", { projectDirectory: project });
  await store.createRun("task", "run");
  await store.updateTask("task", { activeRunId: "run" });
  const start = async () => {
    backend = fixtureBackend({
      workspaceRoot,
      project,
      configPath,
      config,
      programs,
      store,
      taskRoot,
      ports: options.ports
    });
    await backend.start();
  };
  await start();
  const directory = ({ agentId }) => join(runRoot, "agents", "subagents", agentId);
  const record = (call) => json(join(directory(call), "process.json"));
  const callback = async (call) =>
    eventually(async () => {
      const found = (await main.list("main")).find(
        (item) => item.callId === call.callId && item.kind === "callback"
      );
      if (!found || (await scheduler.list()).find((item) => item.stepId === call.callId)?.callbackPending)
        return;
      const launched = await record(call);
      return (!launched || launched.settledAt) && found.payload;
    }, 15000);
  return {
    root,
    workspaceRoot,
    taskRoot,
    runRoot,
    project,
    home,
    store,
    config,
    main,
    programs,
    changes,
    scheduler,
    directory,
    record,
    callback,
    dispatch: (task, fields = {}) => backend.dispatch({ ...run, role: "executor", task, ...fields }),
    cancel: (call) => backend.cancel({ ...run, callId: call.callId }),
    stop: () => backend.stop(),
    start,
    release: (name) => writeFile(join(root, name), "go"),
    calls: () => lines(log),
    wait: (kind) => eventually(async () => (await lines(log)).find((item) => item.kind === kind)),
    events: () => lines(join(runRoot, "run_events.jsonl")),
    trace: (call) => lines(join(directory(call), "agent-output.log"))
  };
}

export function fixtureBackend({
  workspaceRoot,
  project,
  configPath,
  config,
  programs,
  store,
  taskRoot,
  ports
}) {
  return createSubagentBackend({
    projectRoot: resolve("."),
    dashboardUrl: "http://127.0.0.1",
    configPath: () => configPath,
    config: () => config,
    localPrograms: programs,
    locateTask: async () => ({ workspaceRoot, task: await store.readTask("task") }),
    workspaceRoots: async () => [workspaceRoot],
    resolveMainModel: () => assert.fail("unexpected API fallback"),
    agent: async ({ name }) => resolveAgent(await agentLocations(dirname(configPath), project), name),
    development: async () => ({ directory: project }),
    reviewDevelopment: async () => "development",
    frozenCandidate: async () => undefined,
    grants: async ({ attachments }) => attachmentGrants(taskRoot, attachments),
    pollMs: 100,
    sweepMs: 250,
    ...ports
  });
}
