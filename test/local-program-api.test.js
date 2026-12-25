import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { startDashboard } from "./dashboard-fixture.mjs";
import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import { listenOnFixtureHttpPort } from "./fixtures/http-server.mjs";
import { eventually, fakePrograms } from "./fixtures/local-programs.mjs";
import { providerConfig } from "./model-provider-fixture.mjs";

const root = "/api/local-programs";
const profileId = "local:codex#model";
const target = { scope: "global" };
const definition = {
  name: "helper",
  description: "helper",
  permission: "read",
  profile: profileId,
  runPermission: "auto",
  prompt: ""
};
async function backend(t, config = {}) {
  const f = await fakePrograms(t);
  const initial = { claude: { enabled: false }, antigravity: { enabled: false }, codex: f.settings.codex };
  const dashboard = await startDashboard({
    config: { localPrograms: initial, ...config },
    env: { HOME: f.home, USERPROFILE: f.home }
  });
  f.cleanup(dashboard.stop);
  const request = (path, body, timeout = 5000) =>
    fixtureFetch(dashboard.base + path, {
      ...(body === undefined
        ? {}
        : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeout)
    });
  async function json(path, body, expected = 200, timeout) {
    const response = await request(path, body, timeout);
    const result = await response.json();
    assert.equal(response.status, expected, path + " " + JSON.stringify(result).slice(0, 500));
    return result;
  }
  const read = async () => JSON.parse(await readFile(join(dashboard.root, "config.json"), "utf8"));
  const ready = async () =>
    eventually(async () => {
      const status = await json(root);
      return !status.refreshing && status.programs.find((row) => row.program === "codex");
    });
  return { ...f, request, dashboard, json, read, ready };
}

test("Maestro can list selectable local profiles on a cold catalog without receiving private settings", async (t) => {
  const f = await backend(t);
  await f.set("codex", "available-delayed");
  const { localPrograms } = await f.json("/api/agents/models");
  assert.deepEqual(
    localPrograms.map((row) => row.program),
    ["codex"]
  );
  assert.deepEqual(
    localPrograms[0].models.map((row) => row.profile),
    [profileId, "local:codex#mini"]
  );
  assert.equal(localPrograms[0].runPermission, "auto");
  assert.doesNotMatch(JSON.stringify(localPrograms), /fake bin|executablePath|limits|plus|token|account/i);
});

test("Maestro does not offer programs with exhausted quota or a missing login", async (t) => {
  const f = await backend(t);
  assert.deepEqual(await f.json("/api/agents/models"), { localPrograms: [] });
  await f.set("codex", "login");
  await f.json(root + "/settings", {
    program: "codex",
    settings: { ...f.settings.codex, inheritUserConfig: false }
  });
  assert.deepEqual(await f.json("/api/agents/models"), { localPrograms: [] });
  assert.equal((await f.ready()).status, "not_logged_in");
});

test("status, explicit refresh and the delegated picker stay responsive while one CLI hangs", async (t) => {
  const f = await backend(t);
  await f.set("codex", "hang-version");
  assert.deepEqual(await f.calls(), []);
  const requestedAt = Date.now();
  const first = await f.json(root, undefined, 200, 1200);
  assert.ok(first.serverTime >= requestedAt && first.serverTime <= Date.now());
  assert.equal(first.refreshing, true);
  assert.equal(first.programs.length, 3);
  assert.deepEqual(
    first.programs
      .filter((row) => row.status === "disabled")
      .map((row) => row.program)
      .sort(),
    ["antigravity", "claude"]
  );
  const { pid } = await eventually(async () => (await f.calls())[0]);
  const repeated = await Promise.all(
    Array.from({ length: 6 }, (_, index) =>
      index % 2
        ? f.json(root, undefined, 200, 1200)
        : f.json(root + "/refresh", { program: "codex" }, 200, 1200)
    )
  );
  assert.ok(repeated.every((status) => status.refreshing));
  assert.ok(repeated.every((status) => Number.isSafeInteger(status.serverTime)));
  assert.equal((await f.calls()).length, 1);
  const picker = await f.json("/api/models?role=reviewer", undefined, 200, 1500);
  assert.deepEqual(picker.localPrograms, [
    { program: "codex", status: "unknown", refreshing: true, models: [] }
  ]);
  assert.equal("localPrograms" in (await f.json("/api/models")), false);
  const updated = await f.json(root + "/settings", { program: "codex", settings: { enabled: false } });
  assert.equal(updated.refreshing, false);
  assert.ok(Number.isSafeInteger(updated.serverTime));
  await eventually(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if (error.code === "ESRCH") return true;
      throw error;
    }
  });
  assert.deepEqual((await f.read()).localPrograms.codex, { enabled: false });
});

async function watchProgram(dashboard, snapshot) {
  const stream = await fixtureFetch(
    dashboard.base + "/api/events/stream?cursor=" + snapshot.cursor + "&backend=" + snapshot.backendId,
    { signal: AbortSignal.timeout(7000) }
  );
  assert.equal(stream.status, 200);
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  const events = [];
  try {
    while (events.length < 2) {
      const result = await reader.read();
      if (result.done) break;
      text += result.value;
      const lines = text.split("\n");
      text = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        const event = JSON.parse(line.slice(6));
        if (event.type === "localProgram.changed") events.push(event);
      }
    }
    return events;
  } finally {
    await reader.cancel();
  }
}

test("the existing catalog SSE publishes redacted refresh notifications, including replay across restart", async (t) => {
  const f = await backend(t);
  const snapshot = await f.json("/api/events/snapshot");
  const response = await f.request(root + "/refresh", {});
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal((await response.json()).refreshing, true);
  const events = await watchProgram(f.dashboard, snapshot);
  assert.deepEqual(
    events.map((event) => event.payload),
    [
      { program: "codex", refreshing: true },
      { program: "codex", refreshing: false }
    ]
  );
  assert.ok(events.every((event) => event.scope === "localProgram" && event.objectId === "codex"));
  assert.equal(events[1].revision, events[0].revision + 1);
  assert.doesNotMatch(JSON.stringify(events), /secret|example.invalid|fake bin|executablePath|limits|plus/);
  const after = await f.json("/api/events/snapshot");
  assert.equal(after.cursor, events[1].seq);
  assert.deepEqual(after.tasks, []);
  assert.deepEqual((await f.json("/api/events/snapshot")).tasks, []);
  await f.dashboard.restart();
  assert.deepEqual(await watchProgram(f.dashboard, snapshot), events);
  assert.deepEqual((await f.json("/api/events/snapshot")).tasks, []);
});

test("settings persist per program, hidden models remain valid and local profiles never enter Main's providers", async (t) => {
  const f = await backend(t);
  await f.set("codex", "no-usage");
  const codex = {
    ...f.settings.codex,
    runPermission: "full",
    hiddenModels: ["model"],
    modelEfforts: { model: "high" },
    inheritUserConfig: false
  };
  await f.json(root + "/settings", { program: "codex", settings: codex });
  await f.json(root + "/settings", {
    program: "claude",
    settings: { enabled: false, formicandEntrypoint: true }
  });
  const state = await f.ready();
  assert.equal(state.status, "ready");
  assert.equal(state.models[0].hidden, true);
  assert.equal(state.models[0].defaultEffort, "high");
  assert.deepEqual((await f.read()).localPrograms, {
    codex,
    claude: { enabled: false, formicandEntrypoint: true },
    antigravity: { enabled: false }
  });
  const picker = await f.json("/api/models?role=executor");
  assert.deepEqual(
    picker.localPrograms[0].models.map((item) => item.profileId),
    ["local:codex#mini"]
  );
  assert.doesNotMatch(JSON.stringify(picker), /fake bin|executablePath|limits|plus/);
  const { localPrograms } = await f.json("/api/agents/models");
  assert.deepEqual(
    localPrograms[0].models.map((row) => row.profile),
    ["local:codex#mini"]
  );
  assert.equal(localPrograms[0].runPermission, "full");
  for (const path of [
    "/api/models",
    "/api/models?role=main",
    "/api/models?role=router",
    "/api/models?role=utility"
  ]) {
    const main = await f.json(path);
    assert.equal("localPrograms" in main, false);
    assert.deepEqual(main.providers, []);
    assert.equal(
      main.models.some((model) => model.startsWith("local:")),
      false
    );
  }
  await f.json("/api/agents/builtin", {
    target,
    name: "executor",
    settings: { profileId, runPermission: "auto" }
  });
  await f.json("/api/agents/save", { target, definition });
  const project = { scope: "project", projectId: f.dashboard.projectId };
  await f.json("/api/agents/builtin", {
    target: project,
    name: "executor",
    settings: { prompt: "a project" }
  });
  const global = await f.json("/api/agents?scope=global");
  for (const name of ["helper", "executor"])
    assert.deepEqual(global.agents.find((agent) => agent.name === name).problems, []);
  const listProject = () => f.json("/api/agents?scope=project&projectId=" + project.projectId);
  const executor = (await listProject()).agents.find((agent) => agent.name === "executor");
  assert.deepEqual(executor.builtin.settings, { prompt: "a project" });
  assert.equal(executor.builtin.effective.profileId, profileId);
  assert.equal(executor.builtin.effective.runPermission, "auto");
  await f.json("/api/agents/builtin", {
    target: project,
    name: "executor",
    settings: { runPermission: "full" }
  });
  await f.dashboard.restart();
  assert.equal(
    (await listProject()).agents.find((agent) => agent.name === "executor").builtin.effective.runPermission,
    "full"
  );
  const reopened = await f.json("/api/agents?scope=global");
  assert.deepEqual(reopened.agents.find((agent) => agent.name === "helper").definition, definition);
  assert.deepEqual((await f.ready()).settings, { enabled: true, ...codex });
  const publicRole = (await f.json("/api/model-settings")).modelRoles.roles.find(
    (role) => role.role === "executor"
  );
  assert.equal(publicRole.effective.kind, "local");
  assert.equal(publicRole.effective.runPermission, "auto");
  assert.equal(publicRole.effective.thinkingLevel, "high");
  assert.equal("connectionId" in publicRole.effective, false);
});

test("known missing models and disabled programs have actionable problems for both built-in and custom Agents", async (t) => {
  const f = await backend(t);
  const dropped = "local:codex#retired";
  await f.json("/api/agents/builtin", { target, name: "reviewer", settings: { profileId: dropped } });
  await f.json("/api/agents/save", { target, definition: { ...definition, profile: dropped } });
  const problems = async () =>
    (await f.json("/api/agents?scope=global")).agents
      .filter((agent) => ["helper", "reviewer"].includes(agent.name))
      .map((agent) => agent.problems);
  assert.deepEqual(await problems(), [[], []]);
  // Opening the Agents alone should refresh references in the background.
  await eventually(async () => (await f.calls()).some((entry) => entry.method === "model/list"));
  const retired = await eventually(async () => {
    const issues = await problems();
    return issues.every((list) => list.length) && issues;
  });
  for (const [problem] of retired) assert.match(problem, /Codex.*retired/);
  await f.json(root + "/settings", { program: "codex", settings: { enabled: false } });
  for (const [problem] of await problems()) assert.match(problem, /Codex.*停用/);
  assert.deepEqual((await f.json("/api/models?role=executor")).localPrograms, []);
});

test("HTTP refuses command injection and unknown settings before consulting any program", async (t) => {
  const f = await backend(t);
  const before = await f.read();
  for (const input of [
    { program: "unknown" },
    { program: "codex; echo unsafe" },
    { program: "codex", args: ["exec"] },
    { program: "claude", command: "anything" },
    { program: "codex", executablePath: join(f.home, "codex") },
    { program: "antigravity", shell: true },
    { program: "codex", env: { PATH: "bad" } },
    {}
  ])
    await f.json(root + "/login", input, 400);
  await f.json(root + "/login?command=anything", { program: "codex" }, 400);
  await f.json(root + "/login", undefined, 405);
  await f.json(root + "/refresh", { program: "agy" }, 400);
  await f.json(root + "/refresh", { command: "echo injected" }, 400);
  await f.json(root + "/settings", { program: "codex", settings: { runPermission: "allow" } }, 400);
  await f.json(root + "/settings", { program: "codex", settings: { formicandEntrypoint: true } }, 400);
  await f.json(
    root + "/settings",
    { program: "codex", settings: { executablePath: join(f.home, "sh") } },
    400
  );
  await f.json(root + "/settings", { program: "codex", settings: { command: "other" } }, 400);
  await f.json(root + "/settings", { program: "codex" }, 400);
  await f.json("/api/agents/builtin", { target, name: "executor", settings: { runPermission: "ask" } }, 400);
  await f.json(
    "/api/agents/builtin",
    { target, name: "reviewer", settings: { profileId: "local:other#model" } },
    400
  );
  for (const [name, localTools] of [
    ["executor", ["bash"]],
    ["reviewer", "search"],
    ["main", []]
  ])
    await f.json("/api/agents/builtin", { target, name, settings: { localTools } }, 400);
  for (const problem of [
    { runPermission: "ask" },
    { profile: "local:claude#bad#model" },
    { profile: "not-a-provider#missing" }
  ])
    await f.json("/api/agents/save", { target, definition: { ...definition, ...problem } }, 400);
  assert.deepEqual(await f.read(), before);
  assert.deepEqual(await f.calls(), []);
  await f.json(root + "/settings", {
    program: "codex",
    settings: { executablePath: join(f.home, "missing", "codex") }
  });
  assert.match((await f.json(root + "/login", { program: "codex" }, 400)).error, /找不到 Codex/);
});

test("attempts to send a local profile to Main, utility or provider testing cause no requests to a live API endpoint", async (t) => {
  const calls = [];
  const server = createServer((req, res) => {
    calls.push(req.url);
    res.end(JSON.stringify({ data: [] }));
  });
  const port = await listenOnFixtureHttpPort(server);
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      })
  );
  const provider = {
    id: "codex",
    baseUrl: "http://127.0.0.1:" + port + "/v1",
    apiKey: "fixture-key",
    model: "model"
  };
  const f = await backend(t, providerConfig([provider]));
  for (const key of ["profileId", "profile", "model"]) {
    await f.json("/api/models?" + key + "=" + encodeURIComponent(profileId), undefined, 400);
    for (const path of ["models/list", "test", "levels"]) {
      const result = await f.json("/api/model-settings/" + path, { ...provider, [key]: profileId }, 400);
      assert.match(result.error, /API/);
    }
  }
  assert.match((await f.json("/api/model-settings/utility", { profileId }, 400)).error, /辅助模型只能用 API/);
  assert.match(
    (await f.json("/api/agents/builtin", { name: "main", target, settings: { profileId } }, 400)).error,
    /主对话只能用 API/
  );
  assert.match(
    (await f.json("/api/agents/builtin", { name: "router", target, settings: { profileId } }, 400)).error,
    /路由模型只能用 API/
  );
  await f.json("/api/tasks", { taskId: "local-main", goal: "check", projectId: f.dashboard.projectId }, 201);
  for (const selection of [{ profileId }, { model: profileId }]) {
    const result = await f.json("/api/tasks/local-main/run", { prompt: "do not call", ...selection }, 400);
    assert.match(result.error, /主对话只能用 API/);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await f.calls(), []);
});

test("a Run credential cannot replace executables, open a terminal or bypass Agent proposals", async (t) => {
  const f = await backend(t);
  const token = (await readFile(join(f.dashboard.root, "run-credential"), "utf8")).trim();
  const before = await f.read();
  for (const [path, body] of [
    [root + "/settings", { program: "codex", settings: { enabled: false } }],
    [root + "/login", { program: "codex", command: "rejected" }],
    ["/api/agents/builtin", { target, name: "executor", settings: { profileId, runPermission: "full" } }],
    ["/api/agents/save", { target, definition: { ...definition, runPermission: "full" } }],
    ["/api/agents/enabled", { target, name: "helper", enabled: true }],
    ["/api/agents/delete", { target, name: "helper" }],
    ["/api/agents/trust", { projectId: f.dashboard.projectId, trust: "trusted" }]
  ]) {
    const response = await fixtureFetch(f.dashboard.base + path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-formicand-token": token },
      body: JSON.stringify(body)
    });
    assert.equal(response.status, 403, path);
  }
  const agents = await f.json("/api/agents?scope=global");
  assert.equal(
    agents.agents.some((agent) => agent.name === "helper"),
    false
  );
  assert.deepEqual(await f.read(), before);
  assert.deepEqual(await f.calls(), []);
});

test("a local role binding works under a launch-managed API endpoint without redirecting the API", async (t) => {
  const f = await fakePrograms(t);
  const dashboard = await startDashboard({
    modelEndpoint: "http://127.0.0.1:1/v1",
    env: { HOME: f.home, USERPROFILE: f.home }
  });
  f.cleanup(dashboard.stop);
  const post = async (path, body) =>
    fixtureFetch(dashboard.base + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
  const program = await post(root + "/settings", {
    program: "codex",
    settings: { runPermission: "full", executablePath: f.settings.codex.executablePath }
  });
  assert.equal(program.status, 200);
  const saved = await post("/api/agents/builtin", { target, name: "reviewer", settings: { profileId } });
  assert.equal(saved.status, 200);
  const status = await (await fixtureFetch(dashboard.base + "/api/model-settings")).json();
  assert.equal(status.managedByEnvironment, true);
  assert.equal(
    status.modelRoles.roles.find((role) => role.role === "reviewer").effective.runPermission,
    "full"
  );
  const agents = await (await fixtureFetch(dashboard.base + "/api/agents?scope=global")).json();
  const reviewer = agents.agents.find((item) => item.name === "reviewer").builtin;
  assert.equal(reviewer.effective.runPermission, "full");
  assert.deepEqual(reviewer.settings, { profileId });
  const file = JSON.parse(await readFile(join(dashboard.root, "config.json"), "utf8"));
  assert.deepEqual(file.roleModels.host.reviewer, { profileId });
  assert.equal("apiKey" in file, false);
  assert.equal("baseUrl" in file, false);
  assert.equal((await post("/api/model-settings/providers", { name: "blocked" })).status, 400);
});

test("hand-edited role profile whitespace is resolved consistently in Agent views", async (t) => {
  const f = await backend(t, {
    ...providerConfig([
      { id: "codex", baseUrl: "http://127.0.0.1:1/v1", model: "model", apiKey: "fixture-key" }
    ]),
    roleModels: { version: 1, host: { executor: { profileId: profileId + " " } } }
  });
  const { agents } = await f.json("/api/agents?scope=global");
  const executor = agents.find((entry) => entry.name === "executor");
  assert.equal(executor.builtin.effective.profileId, profileId);
  assert.deepEqual(executor.problems, []);
  const status = await f.json("/api/model-settings/providers/delete", { id: "codex" });
  assert.deepEqual(status.providers, []);
  assert.equal(status.modelRoles.roles.find((row) => row.role === "executor").effective.profileId, profileId);
});
