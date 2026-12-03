import { listenOnFixtureHttpPort } from "./fixtures/http-server.mjs";
import { endAgentProcesses } from "./dashboard-fixture.mjs";
import { deferCleanup } from "./fixtures/cleanup.mjs";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startDashboard } from "./dashboard-fixture.mjs";
import { protocolStream } from "./model-protocol-fixture.mjs";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";
import { ProjectCatalog } from "../dist/src/workspace/project-catalog.js";
import { CoordinatorRuntime } from "../dist/src/runtime/coordinator-runtime.js";
import { DurableScheduler } from "../dist/src/runtime/scheduler.js";
import { providerConfig } from "./model-provider-fixture.mjs";
import { waitForMarkedDelegations } from "./fixtures/delegation-wait.mjs";
import { withoutMainState } from "./fixtures/main-state.mjs";

const run = promisify(execFile);
const messageText = (message) =>
  typeof message.content === "string"
    ? message.content
    : (message.content ?? []).map((part) => part.text ?? "").join("");
const lastToolText = (body) => messageText(body.messages.findLast((message) => message.role === "tool"));
const toolJson = (body) =>
  JSON.parse(withoutMainState(messageText(body.messages.findLast((message) => message.role === "tool"))));
const userText = (body) =>
  body.messages
    .filter((message) => message.role === "user")
    .map(messageText)
    .join("\n");
const systemText = (body) =>
  body.messages
    .filter((message) => ["system", "developer"].includes(message.role))
    .map(messageText)
    .join("\n");
const isSubagent = (body) => systemText(body).includes("You are a Formicand Subagent");
const git = (cwd, args) =>
  run("git", ["-C", cwd, ...args], { maxBuffer: 8 * 1024 * 1024 }).then((result) => result.stdout.trim());

const testDashboards = new WeakMap();

/** A managed Main process; the caller owns its providers and configuration file. */
async function spawnMain(t, { root, project, workspace, taskId, runId, prompt, env = {} }) {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(FORMICAND_|FORMICAND_|PI_|OPENAI_|ANTHROPIC_)/.test(name) && name !== "NODE_OPTIONS"
    )
  );
  const mainEnv = {
    ...inherited,
    FORMICAND_HOME: join(root, "formicand"),
    FORMICAND_CONFIG: join(root, "config.json"),
    FORMICAND_WORKSPACE: workspace,
    FORMICAND_PROJECT_DIR: project,
    FORMICAND_AGENT_LAUNCH: "1",
    FORMICAND_TASK_ID: taskId,
    FORMICAND_RUN_ID: runId,
    FORMICAND_PROJECT_WRITE: "1",
    FORMICAND_GLOBAL_INDEX: join(root, "index.json"),
    FORMICAND_DISABLE_MAIN_GUARDIAN: "1",
    FORMICAND_DISABLE_SESSION_TITLES: "1",
    FORMICAND_MODEL_API: "openai-completions",
    FORMICAND_REASONING_EFFORT: "off",
    FORMICAND_SUPPORTS_REASONING_EFFORT: "0",
    FORMICAND_WEB_TOOLS: "0",
    FORMICAND_MAX_ATTEMPTS: "1",
    FORMICAND_SUBAGENT_TIMEOUT_MS: "60000",
    PI_CODING_AGENT_DIR: join(root, "pi"),
    PI_OFFLINE: "1",
    ...env
  };
  let dashboard = testDashboards.get(t);
  if (!dashboard) {
    dashboard = await startDashboard({
      workspace,
      defaultProject: false,
      env: mainEnv
    });
    testDashboards.set(t, dashboard);
    deferCleanup(t, () => dashboard.stop());
  }
  const credential = (await readFile(join(root, "run-credential"), "utf8")).trim();
  const child = spawn(
    process.execPath,
    [
      "scripts/start-pi.mjs",
      "--print",
      "--no-session",
      "--session-id",
      runId,
      "--session-dir",
      join(root, "sessions"),
      prompt
    ],
    {
      cwd: resolve("."),
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...mainEnv, FORMICAND_DASHBOARD_URL: dashboard.base, FORMICAND_API_TOKEN: credential }
    }
  );
  let output = "";
  const record = (chunk) => {
    output = `${output}${chunk}`.slice(-40_000);
  };
  child.stdout.on("data", record);
  child.stderr.on("data", record);
  const exited = once(child, "exit");
  return {
    child,
    get output() {
      return output;
    },
    exit: exited,
    async kill() {
      if (child.exitCode === null && child.signalCode === null) {
        // Windows ends the launcher's own SDK on exit. Independently launched
        // delegated work must survive so the next backend can adopt it.
        if (process.platform === "win32") child.kill("SIGKILL");
        else process.kill(-child.pid, "SIGKILL");
      }
      await exited;
    }
  };
}

/** The execution host's public configuration: connections plus role bindings. */
async function writeHostConfig(t, root, { connections, host }) {
  await writeFile(
    join(root, "config.json"),
    `${JSON.stringify(
      {
        ...providerConfig(connections),
        roleModels: { version: 1, host }
      },
      null,
      2
    )}\n`
  );
  await testDashboards.get(t)?.restart();
}

/** The durable queue of one Main Run, read as the runtime writes it. */
async function readQueue(workspace, taskId, runId) {
  return JSON.parse(await readFile(join(workspace, taskId, "runs", runId, "queue.json"), "utf8"));
}

/** Move every leased item past its lease so a restarted Main may reclaim it. */
async function expireLeases(workspace, taskId, runId) {
  const path = join(workspace, taskId, "runs", runId, "queue.json");
  const items = JSON.parse(await readFile(path, "utf8"));
  for (const item of items) if (item.lease) item.lease.expiresAt = "2000-01-01T00:00:00.000Z";
  await writeFile(path, `${JSON.stringify(items, null, 2)}\n`);
}

/**
 * Clear the locks the killed Main may have died holding.
 *
 * The runtime reclaims an abandoned lock on a stale window (minutes) or when a
 * caller opts into dead-owner recovery, which is the right behaviour for a real
 * host restart. This fixture restarts immediately and owns this tree: the killed
 * process is the only one that ever wrote here, so every leftover lock is stale.
 */
async function clearLocks(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    const path = join(directory, entry.name);
    if (!entry.isDirectory()) continue;
    if (entry.name.endsWith(".lock")) {
      await rm(path, { recursive: true, force: true });
      continue;
    }
    await clearLocks(path);
  }
}

/**
 * A strict local provider that records the account, model and body of every
 * request. A role resolving to the wrong connection shows up as a request on
 * the wrong server, which is the only evidence this test trusts.
 */
async function provider(t, label, handle) {
  const requests = [];
  const failures = [];
  const server = createServer(async (request, response) => {
    try {
      if (request.method === "GET") return response.end(JSON.stringify({ data: [{ id: label }] }));
      let raw = "";
      for await (const chunk of request.setEncoding("utf8")) raw += chunk;
      const body = JSON.parse(raw);
      const entry = {
        label,
        authorization: request.headers.authorization,
        model: body.model,
        body,
        path: request.url
      };
      requests.push(entry);
      if (request.url !== "/v1/chat/completions") {
        response.writeHead(400, { "content-type": "application/json" });
        return response.end('{"error":{"message":"unexpected path"}}');
      }
      const reply = await handle(entry, requests);
      try {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(protocolStream("openai-completions", reply ?? { text: `${label} 已完成` }));
      } catch {
        /* the caller cancelled this request */
      }
    } catch (error) {
      failures.push(error.stack ?? error.message);
      try {
        response.destroy(error);
      } catch {
        /* the socket is already gone */
      }
    }
  });
  const port = await listenOnFixtureHttpPort(server);
  deferCleanup(t, async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });
  return { label, baseUrl: `http://127.0.0.1:${port}/v1`, requests, failures };
}

const waitFor = async (check, message, timeout = 60_000) => {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail(message);
};

async function makeRepository(directory) {
  await mkdir(directory, { recursive: true });
  await git(directory, ["init", "-b", "main"]);
  await git(directory, ["config", "user.email", "fixture@example.test"]);
  await git(directory, ["config", "user.name", "Fixture"]);
  await writeFile(join(directory, "tracked.txt"), "committed\n");
  await git(directory, ["add", "."]);
  await git(directory, ["commit", "-m", "baseline"]);
  return directory;
}

/** Every text file under a directory, so a leaked secret cannot hide in one. */
async function readTree(directory) {
  const parts = [];
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) parts.push(await readTree(path));
    else if (entry.isFile()) parts.push(await readFile(path, "utf8").catch(() => ""));
  }
  return parts.join("\n");
}

/** Each connection is a provider with one model; bindings name `<id>#<model>`. */
const modelOf = new Map();
const ref = (id) => `${id}#${modelOf.get(id) ?? "missing-model"}`;
const connection = (id, name, baseUrl, model, apiKey) => (
  modelOf.set(id, model),
  {
    id,
    name,
    baseUrl,
    model,
    apiKey,
    api: "openai-completions",
    thinkingFormat: "auto",
    reasoningEffort: "off",
    supportsReasoningEffort: false,
    supportsPromptCacheKey: false,
    mainMaxTokens: 4096,
    subagentMaxTokens: 2048,
    contextWindow: 64000,
    supportsImages: false
  }
);

test(
  "executor and reviewer role bindings reach the model requests of a real Main process",
  { timeout: 240_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "formicand-p4-role-models-"));
    const project = join(root, "project");
    const workspace = join(root, "workspace");
    await mkdir(project, { recursive: true });
    await makeRepository(project);
    await mkdir(workspace, { recursive: true });
    const taskId = "role-models";
    const runId = "role-models-run";
    await new LocalWorkspaceStore(workspace).createTask(taskId, {
      goal: "角色模型接线",
      projectId: (
        await new ProjectCatalog(workspace).create({ projectName: "角色", projectDirectory: project })
      ).projectId
    });

    const keys = {
      main: "role-main-key",
      host: "role-host-key",
      rebound: "role-rebound-key",
      explicit: "role-explicit-key"
    };
    const script = waitForMarkedDelegations(
      (body, entry) => mainScript({ ...entry, body }),
      (body) => !isSubagent(body)
    );
    const mainScript = async (entry) => {
      try {
        const step = mainSteps++;
        if (step === 0) return call("执行者工作项 A：主机默认角色。");
        if (step === 1) {
          await writeConfig("exec-rebound");
          return call("执行者工作项 B：改绑后的主机默认。");
        }
        if (step === 2) return call("执行者工作项 C：显式选择连接。", { profileId: ref("exec-explicit") });
        if (step === 3) return call("执行者工作项 D：在途连接保持不变。");
        if (step === 4) return call("执行者工作项 E：之后的启动读取新配置。");
        if (step === 5) {
          await writeConfig("gone");
          return call("执行者工作项 F：失效的角色引用。");
        }
        if (step === 6) {
          assert.match(lastToolText(entry.body), /gone/, lastToolText(entry.body));
          assert.match(lastToolText(entry.body), /不存在/);
          return call("审查者工作项 G：未配置 Reviewer 时沿用 Main 的连接。", { role: "reviewer" });
        }
        if (step === 7) {
          assert.match(lastToolText(entry.body), /审查者完成/, lastToolText(entry.body));
          return { text: "角色模型接线完成。" };
        }
        return { text: "角色模型接线完成。" };
      } catch (error) {
        failures.push(error.stack ?? error.message);
        return { text: "角色模型夹具失败。" };
      }
    };
    const mainProvider = await provider(t, "主连接", async (entry) => {
      if (!isSubagent(entry.body)) return script(entry.body, entry);
      if (!entry.body.messages.some((message) => message.role === "tool")) {
        return { name: "submit_review", arguments: { verdict: "pass", findings: [] } };
      }
      return { text: "审查者完成：结论已返回。" };
    });
    const hostProvider = await provider(t, "主机执行", async () => ({ text: "执行者 A 完成。" }));
    const reboundProvider = await provider(t, "改绑执行", async (entry) => {
      // The binding changes while this request is already in flight; the next
      // launch must read the new value, this one must keep its connection.
      if (entry.body.messages.some((message) => messageText(message).includes("工作项 D")))
        await writeConfig("exec-host");
      const label = entry.body.messages.some((message) => messageText(message).includes("工作项 D"))
        ? "D"
        : "B";
      return { text: `执行者 ${label} 完成。` };
    });
    const explicitProvider = await provider(t, "显式执行", async () => ({ text: "执行者 C 完成。" }));

    const agentsConfig = () =>
      providerConfig([
        connection("main-a", "主连接", mainProvider.baseUrl, "main-model", keys.main),
        connection("exec-host", "主机执行", hostProvider.baseUrl, "host-model", keys.host),
        connection("exec-rebound", "改绑执行", reboundProvider.baseUrl, "rebound-model", keys.rebound),
        connection("exec-explicit", "显式执行", explicitProvider.baseUrl, "explicit-model", keys.explicit)
      ]);
    const failures = [];
    let mainSteps = 0;
    const writeConfig = async (binding) => {
      // The connections register their models before a binding names one.
      const agents = agentsConfig();
      const roleModels = { version: 1, host: { executor: { profileId: ref(binding) } } };
      await writeFile(join(root, "config.json"), `${JSON.stringify({ ...agents, roleModels }, null, 2)}\n`);
      await testDashboards.get(t)?.restart();
    };
    const call = (task, extra = {}) => ({
      name: "call_subagent",
      arguments: { task, wait: true, role: "executor", ...extra }
    });
    await writeConfig("exec-host");

    const main = await spawnMain(t, {
      root,
      project,
      workspace,
      taskId,
      runId,
      prompt: "依次验证执行者与审查者的模型角色。",
      env: {
        FORMICAND_API_BASE: mainProvider.baseUrl,
        FORMICAND_API_KEY: keys.main,
        FORMICAND_MODEL: "main-model"
      }
    });
    deferCleanup(t, async () => {
      await main.kill();
      await testDashboards.get(t)?.stop();
      await endAgentProcesses(workspace);
      await rm(root, { recursive: true, force: true });
    });
    const [code] = await main.exit;
    assert.equal(code, 0, `${main.output}\n${failures.join("\n")}`);
    assert.deepEqual(failures, [], failures.join("\n"));

    // Host default, a rebound host default, explicit connection: one request each, on
    // the connection the role resolved to, with that connection's own key.
    assert.equal(hostProvider.requests.length, 2, main.output);
    assert.deepEqual(
      hostProvider.requests.map((entry) => entry.authorization),
      [`Bearer ${keys.host}`, `Bearer ${keys.host}`]
    );
    assert.deepEqual(
      hostProvider.requests.map((entry) => entry.model),
      ["host-model", "host-model"]
    );
    assert.match(userText(hostProvider.requests[0].body), /工作项 A/);
    assert.equal(reboundProvider.requests.length, 2);
    assert.deepEqual(
      reboundProvider.requests.map((entry) => entry.authorization),
      [`Bearer ${keys.rebound}`, `Bearer ${keys.rebound}`]
    );
    assert.deepEqual(
      reboundProvider.requests.map((entry) => entry.model),
      ["rebound-model", "rebound-model"]
    );
    assert.equal(explicitProvider.requests.length, 1);
    assert.equal(explicitProvider.requests[0].authorization, `Bearer ${keys.explicit}`);
    assert.equal(explicitProvider.requests[0].model, "explicit-model");
    // E launched after the binding changed while D was in flight.
    assert.equal(
      hostProvider.requests.filter((entry) => userText(entry.body).includes("工作项 E")).length,
      1,
      "a later launch reads the new binding"
    );
    // F failed on the missing connection, without reaching any provider.
    for (const entry of [...hostProvider.requests, ...reboundProvider.requests, ...explicitProvider.requests])
      assert.equal(userText(entry.body).includes("工作项 F"), false);
    // G had no Reviewer binding and kept Main's own connection.
    assert.equal(mainProvider.requests.filter((entry) => isSubagent(entry.body)).length, 2);
    const reviewer = mainProvider.requests.find((entry) => isSubagent(entry.body));
    assert.equal(reviewer.authorization, `Bearer ${keys.main}`);
    assert.equal(reviewer.model, "main-model");
    assert.match(userText(reviewer.body), /工作项 G/);

    // The durable selection snapshot is non-sensitive and names the role.
    const events = (await readFile(join(workspace, taskId, "runs", runId, "run_events.jsonl"), "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const selections = events
      .filter((event) => event.type === "call.model_selected")
      .map((event) => event.payload.modelSelection);
    assert.equal(selections.length, 6, JSON.stringify(selections));
    assert.ok(selections.every((snapshot) => snapshot.role === "executor" || snapshot.role === "reviewer"));
    // The Reviewer had no binding: its record says it kept the connection Main
    // was launched with (the environment is where a CLI Main got it).
    assert.deepEqual(
      selections
        .filter((snapshot) => snapshot.role === "reviewer")
        .map((snapshot) => [snapshot.source, snapshot.model]),
      [["environment", "main-model"]]
    );
    assert.ok(
      selections.some(
        (snapshot) =>
          snapshot.connectionName === "改绑执行 / rebound-model" && snapshot.model === "rebound-model"
      )
    );
    const shared = await readTree(join(workspace, taskId));
    for (const key of Object.values(keys)) assert.equal(shared.includes(key), false, "no key in shared data");
  }
);

test(
  "a queued work item reads its role binding when it actually starts, and a cancelled waiter is not blocked",
  { timeout: 180_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "formicand-p4-start-"));
    const project = join(root, "project");
    const workspace = join(root, "workspace");
    await mkdir(project, { recursive: true });
    await makeRepository(project);
    await mkdir(workspace, { recursive: true });
    const taskId = "role-start";
    const runId = "role-start-run";
    await new LocalWorkspaceStore(workspace).createTask(taskId, {
      goal: "角色在启动时解析",
      projectId: (
        await new ProjectCatalog(workspace).create({ projectName: "角色", projectDirectory: project })
      ).projectId
    });

    const failures = [];
    let mainSteps = 0;
    const calls = {};
    let configEdited;
    const edited = new Promise((done) => {
      configEdited = done;
    });
    let release;
    const gate = new Promise((done) => {
      release = done;
    });
    let heldA = 0;
    const oldProvider = await provider(t, "旧执行", async (entry) => {
      if (userText(entry.body).includes("工作项 A") && heldA++ === 0) await gate;
      return { text: "A 完成（旧连接）。" };
    });
    const newProvider = await provider(t, "新执行", async () => ({ text: "B 完成（新连接）。" }));
    const reviewProvider = await provider(t, "审查连接", async () => ({ text: "C 不应运行。" }));
    const mainProvider = await provider(t, "主连接", async (entry) => {
      try {
        if (isSubagent(entry.body)) return { text: "无关子项完成。" };
        const step = mainSteps++;
        const call = (task, extra = {}) => ({
          name: "call_subagent",
          arguments: { task, role: "executor", ...extra }
        });
        if (step === 0) return call("执行者工作项 A：先运行并等待。");
        if (step === 1) {
          calls.a = toolJson(entry.body);
          return call("执行者工作项 B：等待 A 完成。", { dependsOn: [calls.a.callId] });
        }
        if (step === 2) {
          calls.b = toolJson(entry.body);
          return call("审查者工作项 C：等待 A 完成。", {
            role: "reviewer",
            dependsOn: [calls.a.callId]
          });
        }
        if (step === 3) {
          calls.c = toolJson(entry.body);
          return call("审查者工作项 D：等待 A 完成。", {
            role: "reviewer",
            dependsOn: [calls.a.callId]
          });
        }
        if (step === 4) {
          calls.d = toolJson(entry.body);
          return { name: "cancel_subagent", arguments: { callId: calls.d.callId, reason: "不再需要" } };
        }
        if (step === 5) {
          const cancelled = toolJson(entry.body);
          assert.equal(cancelled.callId, calls.d.callId);
          assert.equal(cancelled.status, "cancelled");
          return { name: "get_subagent_status", arguments: {} };
        }
        if (step === 6) {
          const status = toolJson(entry.body);
          const byCall = new Map(status.agents.map((agent) => [agent.callId, agent]));
          const cancelledWaiter = byCall.get(calls.d.callId);
          assert.equal(cancelledWaiter.status, "cancelled", "a cancelled waiter owns its terminal state");
          assert.equal(cancelledWaiter.blocked, undefined);
          assert.equal(byCall.get(calls.a.callId).status, "running");
          for (const blocked of [calls.b, calls.c]) {
            const waiting = byCall.get(blocked.callId);
            assert.equal(waiting.status, "queued");
            assert.equal(waiting.blocked, true);
            assert.deepEqual(waiting.dependsOn, [calls.a.callId]);
          }
          // The test rewrites the host configuration while A is still running
          // and B/C are queued; only then is A allowed to finish.
          await edited;
          release();
          return {
            name: "wait_for_subagents",
            arguments: { callIds: [calls.a.callId, calls.b.callId, calls.c.callId], timeoutMs: 60_000 }
          };
        }
        if (step === 7) {
          const waited = toolJson(entry.body);
          const byCall = new Map(waited.calls.map((call) => [call.callId, call]));
          assert.equal(byCall.get(calls.a.callId).status, "completed");
          assert.equal(byCall.get(calls.b.callId).status, "completed");
          assert.equal(byCall.get(calls.c.callId).status, "failed", JSON.stringify(waited).slice(0, 800));
          return { name: "get_task_status", arguments: { resultCallIds: [calls.c.callId] } };
        }
        if (step === 8) {
          const status = toolJson(entry.body);
          const gone = status.coordination.calls.find((call) => call.callId === calls.c.callId);
          assert.equal(gone.status, "failed");
          assert.match(gone.error, /exec-review/);
          assert.match(gone.error, /不存在/);
          return { text: "启动时解析完成。" };
        }
        return { text: "启动时解析完成。" };
      } catch (error) {
        failures.push(error.stack ?? error.message);
        release();
        configEdited();
        return { text: "启动时解析夹具失败。" };
      }
    });
    const keys = {
      main: "start-main-key",
      old: "start-old-key",
      next: "start-new-key",
      review: "start-review-key"
    };
    const connections = [
      connection("main-a", "主连接", mainProvider.baseUrl, "main-model", keys.main),
      connection("exec-old", "旧执行", oldProvider.baseUrl, "old-model", keys.old),
      connection("exec-new", "新执行", newProvider.baseUrl, "new-model", keys.next),
      connection("exec-review", "审查连接", reviewProvider.baseUrl, "review-model", keys.review)
    ];
    await writeHostConfig(t, root, {
      connections,
      host: { executor: { profileId: ref("exec-old") }, reviewer: { profileId: ref("exec-review") } }
    });

    const main = await spawnMain(t, {
      root,
      project,
      workspace,
      taskId,
      runId,
      prompt: "按依赖顺序推进工作项。",
      env: {
        FORMICAND_API_BASE: mainProvider.baseUrl,
        FORMICAND_API_KEY: keys.main,
        FORMICAND_MODEL: "main-model"
      }
    });
    deferCleanup(t, async () => {
      release();
      configEdited();
      await main.kill();
      await testDashboards.get(t)?.stop();
      await endAgentProcesses(workspace);
      await rm(root, { recursive: true, force: true });
    });

    // Wait until all four items exist and the first one is really running.
    await waitFor(async () => {
      const queue = await readQueue(workspace, taskId, runId).catch(() => []);
      return queue.length === 4 && heldA === 1;
    }, "the four work items were not dispatched");
    // Change the executor binding and drop the reviewer connection while the
    // dependent items are still queued.
    await writeHostConfig(t, root, {
      connections: connections.filter((entry) => entry.id !== "exec-review"),
      host: { executor: { profileId: ref("exec-new") }, reviewer: { profileId: ref("exec-review") } }
    });
    configEdited();

    const [code] = await main.exit;
    assert.equal(code, 0, `${main.output}\n${failures.join("\n")}`);
    assert.deepEqual(failures, [], failures.join("\n"));

    // A started on the connection it was launched with; B waited and read the
    // binding edited while it waited; C failed on the removed connection.
    assert.equal(oldProvider.requests.length, 1, main.output);
    assert.equal(oldProvider.requests[0].authorization, `Bearer ${keys.old}`);
    assert.equal(oldProvider.requests[0].model, "old-model");
    assert.equal(newProvider.requests.length, 1);
    assert.equal(newProvider.requests[0].authorization, `Bearer ${keys.next}`);
    assert.equal(newProvider.requests[0].model, "new-model");
    assert.match(userText(newProvider.requests[0].body), /工作项 B/);
    assert.equal(reviewProvider.requests.length, 0, "a removed binding never reaches its old provider");
    for (const entry of [...oldProvider.requests, ...newProvider.requests])
      assert.equal(userText(entry.body).includes("工作项 C"), false);

    const queue = await readQueue(workspace, taskId, runId);
    const byCall = new Map(queue.map((item) => [item.stepId, item]));
    assert.equal(byCall.get(calls.c.callId).status, "failed");
    assert.match(byCall.get(calls.c.callId).error, /exec-review/);
    assert.equal(byCall.get(calls.d.callId).status, "cancelled");
    const events = (await readFile(join(workspace, taskId, "runs", runId, "run_events.jsonl"), "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const selections = events
      .filter((event) => event.type === "call.model_selected")
      .map((event) => ({ callId: event.callId, snapshot: event.payload.modelSelection }));
    assert.deepEqual(
      selections.map((selection) => [selection.callId, selection.snapshot.model]).sort(),
      [
        [calls.a.callId, "old-model"],
        [calls.b.callId, "new-model"]
      ].sort()
    );
    assert.equal(
      selections.some((selection) => selection.callId === calls.c.callId),
      false,
      "a refused start records no selection"
    );
    // No work item mislabels a start refusal as a delivery problem.
    assert.equal(main.output.includes("Async callback delivery deferred"), false);
  }
);

test(
  "a recovered queued item whose binding is gone is settled with its reason instead of being re-driven",
  { timeout: 240_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "formicand-p4-recovery-"));
    const project = join(root, "project");
    const workspace = join(root, "workspace");
    await mkdir(project, { recursive: true });
    await makeRepository(project);
    await mkdir(workspace, { recursive: true });
    const taskId = "role-recovery";
    const runId = "role-recovery-run";
    await new LocalWorkspaceStore(workspace).createTask(taskId, {
      goal: "重启恢复",
      projectId: (
        await new ProjectCatalog(workspace).create({ projectName: "角色", projectDirectory: project })
      ).projectId
    });

    const failures = [];
    const calls = {};
    let release;
    const gate = new Promise((done) => {
      release = done;
    });
    let heldA = 0;
    const oldProvider = await provider(t, "旧执行", async (entry) => {
      if (userText(entry.body).includes("工作项 A") && heldA++ === 0) await gate;
      return { text: "A 完成。" };
    });
    const reviewProvider = await provider(t, "审查连接", async () => ({ text: "C 不应运行。" }));
    let firstSteps = 0;
    const firstProvider = await provider(t, "第一轮主连接", async (entry) => {
      try {
        if (isSubagent(entry.body)) return { text: "无关子项完成。" };
        const step = firstSteps++;
        const call = (task, extra = {}) => ({
          name: "call_subagent",
          arguments: { task, role: "executor", ...extra }
        });
        if (step === 0) return call("执行者工作项 A：被中断的工作项。");
        if (step === 1) {
          calls.a = toolJson(entry.body);
          return call("执行者工作项 B：等待 A 的工作项。", { dependsOn: [calls.a.callId] });
        }
        if (step === 2) {
          calls.b = toolJson(entry.body);
          return call("审查者工作项 C：等待 A 的审查。", {
            role: "reviewer",
            dependsOn: [calls.a.callId]
          });
        }
        if (step === 3) {
          calls.c = toolJson(entry.body);
          return { name: "get_subagent_status", arguments: {} };
        }
        return { text: "第一轮结束。" };
      } catch (error) {
        failures.push(error.stack ?? error.message);
        return { text: "第一轮夹具失败。" };
      }
    });
    let secondSteps = 0;
    let secondVerified;
    const verified = new Promise((done) => {
      secondVerified = done;
    });
    const secondProvider = await provider(t, "第二轮主连接", async (entry) => {
      try {
        if (isSubagent(entry.body)) return { text: "无关子项完成。" };
        const step = secondSteps++;
        if (step === 0) return { name: "wait_for_subagents", arguments: { timeoutMs: 60_000 } };
        if (step === 1) {
          const waited = toolJson(entry.body);
          const byCall = new Map(waited.calls.map((call) => [call.callId, call]));
          const durable = (await readQueue(workspace, taskId, runId)).map((item) => [
            item.stepId,
            item.status,
            item.error
          ]);
          assert.equal(
            byCall.get(calls.a.callId).status,
            "completed",
            `durable=${JSON.stringify(durable)} waited=${JSON.stringify(waited).slice(0, 400)}`
          );
          assert.equal(byCall.get(calls.b.callId).status, "completed", JSON.stringify(durable));
          assert.equal(byCall.get(calls.c.callId).status, "failed", JSON.stringify(waited).slice(0, 800));
          return { name: "get_task_status", arguments: { resultCallIds: [calls.c.callId] } };
        }
        if (step === 2) {
          const status = toolJson(entry.body);
          const gone = status.coordination.calls.find((call) => call.callId === calls.c.callId);
          assert.equal(gone.status, "failed");
          assert.match(gone.error, /exec-review/);
          return { name: "get_subagent_status", arguments: {} };
        }
        if (step === 3) {
          const status = toolJson(entry.body);
          const failed = status.agents.find((agent) => agent.callId === calls.c.callId);
          assert.equal(failed.status, "failed");
          assert.match(failed.error, /exec-review/);
          secondVerified();
          return { text: "恢复完成。" };
        }
        secondVerified();
        return { text: "恢复完成。" };
      } catch (error) {
        failures.push(error.stack ?? error.message);
        secondVerified();
        return { text: "第二轮夹具失败。" };
      }
    });
    const keys = {
      main1: "recovery-main-one",
      main2: "recovery-main-two",
      old: "recovery-old-key",
      review: "recovery-review-key"
    };
    const connections = [
      connection("main-a", "主连接", firstProvider.baseUrl, "main-model", keys.main1),
      connection("exec-old", "旧执行", oldProvider.baseUrl, "old-model", keys.old),
      connection("exec-review", "审查连接", reviewProvider.baseUrl, "review-model", keys.review)
    ];
    await writeHostConfig(t, root, {
      connections,
      host: { executor: { profileId: ref("exec-old") }, reviewer: { profileId: ref("exec-review") } }
    });

    const first = await spawnMain(t, {
      root,
      project,
      workspace,
      taskId,
      runId,
      prompt: "先推进三项工作。",
      env: {
        FORMICAND_API_BASE: firstProvider.baseUrl,
        FORMICAND_API_KEY: keys.main1,
        FORMICAND_MODEL: "main-model"
      }
    });
    deferCleanup(t, async () => {
      release();
      await first.kill();
      await testDashboards.get(t)?.stop();
      await endAgentProcesses(workspace);
      await rm(root, { recursive: true, force: true });
    });
    await waitFor(async () => {
      const queue = await readQueue(workspace, taskId, runId).catch(() => []);
      return queue.length === 3 && heldA === 1;
    }, "the first Main did not dispatch the three work items");
    // The process died before it read back C's dispatch result; the durable
    // queue still carries every item's identity, which is what a restarted Main
    // has to work from too.
    const firstQueue = await readQueue(workspace, taskId, runId);
    const callIdOf = (label) =>
      firstQueue.find((item) => String(item.payload?.task ?? "").includes(`工作项 ${label}`))?.stepId;
    calls.a = { callId: callIdOf("A") };
    calls.b = { callId: callIdOf("B") };
    calls.c = { callId: callIdOf("C") };
    assert.ok(calls.a.callId && calls.b.callId && calls.c.callId, JSON.stringify(firstQueue));
    // The process dies with A running and B/C queued; move the leases past
    // their expiry so the next Main may reclaim them, then break the Reviewer
    // binding's connection before anything restarts.
    await first.kill();
    // A delegated process is not Main's child any more: A keeps running after
    // that Main dies, so let its in-flight request finish and be settled by the
    // backend that adopts it.
    release();
    await clearLocks(root);
    await expireLeases(workspace, taskId, runId);
    await writeHostConfig(t, root, {
      connections: connections.filter((entry) => entry.id !== "exec-review"),
      host: { executor: { profileId: ref("exec-old") }, reviewer: { profileId: ref("exec-review") } }
    });

    const second = await spawnMain(t, {
      root,
      project,
      workspace,
      taskId,
      runId,
      prompt: "恢复并核对被中断的工作项。",
      env: {
        FORMICAND_API_BASE: secondProvider.baseUrl,
        FORMICAND_API_KEY: keys.main2,
        FORMICAND_MODEL: "main-model"
      }
    });
    deferCleanup(t, () => second.kill());
    // Wait for the assertions the second Main makes through its own tools, then
    // stop it: whether it exits on its own is not part of the behaviour here.
    await Promise.race([
      verified,
      delay(60_000, undefined, { ref: false }).then(async () =>
        assert.fail(
          `the recovered Main never observed the outcome; failures=${JSON.stringify(failures)} exit=${second.child.exitCode}/${second.child.signalCode} output=${second.output.slice(-2000)}`
        )
      )
    ]);
    await second.kill();
    assert.deepEqual(failures, [], failures.join("\n"));

    const queue = await readQueue(workspace, taskId, runId);
    const byCall = new Map(queue.map((item) => [item.stepId, item]));
    assert.equal(byCall.get(calls.a.callId).status, "completed");
    assert.equal(byCall.get(calls.b.callId).status, "completed");
    const refused = byCall.get(calls.c.callId);
    assert.equal(refused.status, "failed", JSON.stringify(queue).slice(0, 900));
    assert.match(refused.error, /exec-review/);
    assert.match(refused.error, /不存在/);
    assert.equal(reviewProvider.requests.length, 0);

    // The failure surfaced through the normal lifecycle: one callback, one run
    // event — not a silent drop.
    const inbox = JSON.parse(
      await readFile(join(workspace, taskId, "runs", runId, "agents", "main", "inbox-store.json"), "utf8")
    );
    const callbacks = inbox.filter(
      (message) => message.kind === "callback" && message.callId === calls.c.callId
    );
    assert.equal(callbacks.length, 1, "one durable callback carries the refusal");
    assert.match(callbacks[0].payload.error, /exec-review/);
    const events = (await readFile(join(workspace, taskId, "runs", runId, "run_events.jsonl"), "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const failureEvent = events.find(
      (event) => event.type === "run.failed" && event.callId === calls.c.callId
    );
    assert.ok(failureEvent, "the run records why the recovered item failed");
    assert.match(failureEvent.payload.error, /exec-review/);

    // A third restart must not re-drive the terminal item or duplicate its callback.
    const leasesBefore = events.filter(
      (event) => event.type === "step.leased" && event.callId === calls.c.callId
    ).length;
    let thirdTouched;
    const touched = new Promise((done) => {
      thirdTouched = done;
    });
    const thirdProvider = await provider(t, "第三轮主连接", async (entry) => {
      if (isSubagent(entry.body)) return { text: "无关子项完成。" };
      thirdTouched();
      return { text: "无需恢复。" };
    });
    const third = await spawnMain(t, {
      root,
      project,
      workspace,
      taskId,
      runId,
      prompt: "再次启动确认没有重复恢复。",
      env: {
        FORMICAND_API_BASE: thirdProvider.baseUrl,
        FORMICAND_API_KEY: "recovery-main-three",
        FORMICAND_MODEL: "main-model"
      }
    });
    deferCleanup(t, () => third.kill());
    await Promise.race([
      touched,
      delay(30_000, undefined, { ref: false }).then(() =>
        assert.fail("the third start never reached the model")
      )
    ]);
    await third.kill();
    const queueAfter = await readQueue(workspace, taskId, runId);
    assert.equal(
      queueAfter.find((item) => item.stepId === calls.c.callId).status,
      "failed",
      "a restart neither revives nor re-drives a terminal item"
    );
    const inboxAfter = JSON.parse(
      await readFile(join(workspace, taskId, "runs", runId, "agents", "main", "inbox-store.json"), "utf8")
    );
    assert.equal(
      inboxAfter.filter((message) => message.kind === "callback" && message.callId === calls.c.callId).length,
      1,
      "the refusal callback is not duplicated"
    );
    const eventsAfter = (await readFile(join(workspace, taskId, "runs", runId, "run_events.jsonl"), "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.equal(
      eventsAfter.filter((event) => event.type === "step.leased" && event.callId === calls.c.callId).length,
      leasesBefore,
      "a restart does not re-lease the failed item"
    );
    assert.equal(thirdProvider.requests.filter((entry) => isSubagent(entry.body)).length, 0);
  }
);

test(
  "a refused delegation leaves no name or misleading delivery warning",
  { timeout: 120_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "formicand-p4-refusal-"));
    const project = join(root, "project");
    const workspace = join(root, "workspace");
    await mkdir(project, { recursive: true });
    await mkdir(workspace, { recursive: true });
    const taskId = "role-refusal";
    const runId = "role-refusal-run";
    await new LocalWorkspaceStore(workspace).createTask(taskId, {
      goal: "拒绝路径",
      projectId: (
        await new ProjectCatalog(workspace).create({ projectName: "角色", projectDirectory: project })
      ).projectId
    });
    const failures = [];
    let mainSteps = 0;
    const mainProvider = await provider(t, "主连接", async (entry) => {
      try {
        if (isSubagent(entry.body)) return { text: "执行者完成。" };
        const step = mainSteps++;
        if (step === 0)
          return {
            name: "call_subagent",
            arguments: {
              task: "执行者工作项 A：引用了不存在的前置。",
              role: "executor",
              dependsOn: ["call-does-not-exist"]
            }
          };
        if (step === 1) {
          assert.match(lastToolText(entry.body), /call-does-not-exist/);
          assert.match(lastToolText(entry.body), /不存在/);
          return {
            name: "call_subagent",
            arguments: { task: "执行者工作项 B：普通委派。", role: "executor" }
          };
        }
        if (step === 2) {
          const accepted = toolJson(entry.body);
          assert.equal(accepted.accepted, true, JSON.stringify(accepted).slice(0, 500));
          assert.equal(accepted.name, "Atta", "a refused call must not consume a team name");
          return { text: "拒绝路径完成。" };
        }
        return { text: "拒绝路径完成。" };
      } catch (error) {
        failures.push(error.stack ?? error.message);
        return { text: "拒绝路径夹具失败。" };
      }
    });
    await writeHostConfig(t, root, {
      connections: [connection("main-a", "主连接", mainProvider.baseUrl, "main-model", "refusal-main")],
      host: { executor: { profileId: ref("main-a") } }
    });
    const main = await spawnMain(t, {
      root,
      project,
      workspace,
      taskId,
      runId,
      prompt: "先发一个引用错误前置的委派，再发普通委派。",
      env: {
        FORMICAND_API_BASE: mainProvider.baseUrl,
        FORMICAND_API_KEY: "refusal-main",
        FORMICAND_MODEL: "main-model"
      }
    });
    deferCleanup(t, async () => {
      await main.kill();
      await testDashboards.get(t)?.stop();
      await endAgentProcesses(workspace);
      await rm(root, { recursive: true, force: true });
    });
    const [code] = await main.exit;
    assert.equal(code, 0, `${main.output}\n${failures.join("\n")}`);
    assert.deepEqual(failures, [], failures.join("\n"));

    const queue = await readQueue(workspace, taskId, runId);
    assert.equal(queue.length, 1, "the refused call never entered the durable queue");
    assert.equal(queue[0].status, "completed");
    assert.equal(main.output.includes("Async callback delivery deferred"), false);
  }
);
