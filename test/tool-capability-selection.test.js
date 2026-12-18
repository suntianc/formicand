import { listenOnFixtureHttpPort } from "./fixtures/http-server.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";

const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const { createJiti } = requirePi("jiti");
const path = resolve(".pi/runtime/tools/capabilities.ts");
const { registerCapabilityTools, CORE_TOOLS } = await createJiti(pathToFileURL(path).href).import(path);
const optional = [
  "read_image",
  "read_images",
  "list_images",
  "crop_image",
  "manage_agent",
  "project_ledger",
  "read_attachment",
  "publish_artifact",
  "start_job",
  "check_job",
  "kill_job",
  "browser_handoff",
  "browser_open",
  "browser_observe",
  "browser_act",
  "browser_wait",
  "browser_close",
  "cua_script",
  "cua_reset",
  "computer_status",
  "computer_observe",
  "computer_wait",
  "computer_act"
];
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "formicand-tool-selection-"));
  const store = new LocalWorkspaceStore(root);
  await store.createTask("task");
  await store.createRun("task", "run");
  const previous = { ...process.env };
  for (const name of [
    "FORMICAND_DASHBOARD_URL",
    "FORMICAND_RUN_BACKEND_ENDPOINT",
    "FORMICAND_API_TOKEN",
    "FORMICAND_PROJECT_WRITE"
  ])
    delete process.env[name];
  t.after(async () => {
    for (const name of [
      "FORMICAND_DASHBOARD_URL",
      "FORMICAND_RUN_BACKEND_ENDPOINT",
      "FORMICAND_API_TOKEN",
      "FORMICAND_PROJECT_WRITE"
    ]) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    await rm(root, { recursive: true, force: true });
  });
  const start = (supportsImages = true, taskId = "task", options = {}) => {
    const tools = new Map();
    let active = ["read", "write", "edit", "bash", ...CORE_TOOLS, ...optional];
    const pi = {
      getActiveTools: () => active,
      setActiveTools: (names) => {
        active = names;
      },
      registerTool: (tool) => tools.set(tool.name, tool)
    };
    const controller = registerCapabilityTools(pi, {
      workspaceRoot: root,
      taskId,
      supportsImages,
      ...options
    });
    return { controller, pi, enable: (groups) => tools.get("enable_tools").execute("load", { groups }) };
  };
  return { root, store, start };
}

test("an unbound ordinary task exposes only core tools in CLI and App without a desktop grant", async (t) => {
  const f = await fixture(t),
    cli = f.start();
  await cli.controller.refresh();
  assert.deepEqual(cli.pi.getActiveTools().sort(), ["read", "write", "edit", "bash", ...CORE_TOOLS].sort());
  process.env.FORMICAND_DASHBOARD_URL = "http://127.0.0.1:1";
  const app = f.start();
  await app.controller.refresh();
  assert.deepEqual(app.pi.getActiveTools().sort(), cli.pi.getActiveTools().sort());
  assert.ok(cli.pi.getActiveTools().includes("call_subagent"));
});

test("optional groups are discoverable, explicitly loadable, and durable across Main restart", async (t) => {
  const f = await fixture(t),
    main = f.start();
  const discovery = await main.enable();
  assert.equal(discovery.details.groups.delivery.enabled, false);
  assert.equal(discovery.details.groups.attachments.enabled, false);
  await main.enable(["delivery"]);
  assert.ok(main.pi.getActiveTools().includes("publish_artifact"));
  assert.equal(main.pi.getActiveTools().includes("read_attachment"), false);
  const restarted = f.start();
  await restarted.controller.refresh();
  assert.deepEqual(restarted.pi.getActiveTools().sort(), main.pi.getActiveTools().sort());
});

test("a new run restores this conversation's choices and checks current permissions", async (t) => {
  const f = await fixture(t);
  const saved = join(f.root, "task", "sessions", "main");
  await mkdir(saved, { recursive: true });
  const groups = ["delivery", "removed_group", "browser", "jobs", "images", "agents"];
  await writeFile(join(saved, "tool-capabilities.json"), JSON.stringify({ version: 1, groups }));
  await f.store.createRun("task", "resumed");
  const main = f.start(false);
  const { details } = await main.enable(["cua"]);
  assert.ok(main.pi.getActiveTools().includes("publish_artifact"));
  assert.equal(details.groups.removed_group, undefined);
  for (const name of ["browser_open", "cua_script"]) assert.ok(main.pi.getActiveTools().includes(name));
  for (const name of ["read_image", "start_job"]) assert.ok(!main.pi.getActiveTools().includes(name));
  const upgraded = f.start(true);
  await upgraded.controller.refresh();
  for (const name of ["read_image", "manage_agent"]) assert.ok(!upgraded.pi.getActiveTools().includes(name));
  for (const name of ["publish_artifact", "browser_open", "cua_script"])
    assert.ok(upgraded.pi.getActiveTools().includes(name));
  assert.ok(!upgraded.pi.getActiveTools().includes("start_job"));

  await f.store.createRun("other-task", "new");
  const other = f.start(true, "other-task");
  await other.controller.refresh();
  assert.ok(!other.pi.getActiveTools().includes("publish_artifact"));
});

test("unbound turns clear temporary choices, with the old ledger only on replay", async (t) => {
  const f = await fixture(t);
  let phase;
  const options = {
    phase: () => phase,
    additionalGroups: Object.fromEntries(
      ["project_read", "project_development", "project_create", "project_preview"].map((name) => [
        name,
        { description: name, tools: [name] }
      ])
    )
  };
  const main = f.start(true, "task", options);
  const active = (name) => main.pi.getActiveTools().includes(name);
  await main.enable(["agents", "images", "project_create"]);
  for (const name of ["read_image", "manage_agent", "project_create"]) assert.ok(active(name));
  const cold = f.start(true, "task", options);
  await cold.controller.refresh();
  for (const name of ["read_image", "manage_agent", "project_create", "project_ledger"])
    assert.ok(!cold.pi.getActiveTools().includes(name));
  await main.controller.finishStep(true, false);
  assert.ok(!active("project_create"));
  phase = "project_preview";
  main.controller.begin("window");
  await main.controller.refresh();
  assert.ok(active("project_preview") && !active("manage_agent") && !active("read_image"));
  phase = "project_development";
  await main.controller.finishStep(false, true);
  assert.ok(
    active("project_read") &&
      active("project_development") &&
      active("read_image") &&
      !active("project_preview")
  );
  phase = undefined;
  await main.controller.refresh();
  assert.ok(!active("project_development"));
  main.controller.begin("window");
  const archived = ["project_ledger", "project_development", "manage_agent", "read_image"];
  await main.controller.restoreSelection(archived);
  for (const name of archived) assert.ok(active(name), name);
  await main.controller.finishStep(false, false);
  for (const name of archived) assert.ok(!active(name), name);
  const text = f.start(false);
  const discovery = await text.enable(["images"]);
  assert.match(discovery.details.groups.images.reason, /image input/);
  await assert.rejects(text.controller.restoreSelection(["read_image"]), /read_image/);
});

test("a draft keeps loaded groups across turns but rechecks grants, windows and same-phase switches", async (t) => {
  const f = await fixture(t);
  let focus = "draft:one";
  const main = f.start(true, "task", {
    workId: () => focus,
    phase: () => "project_preview",
    additionalGroups: Object.fromEntries(
      ["project_read", "project_create", "project_preview"].map((name) => [
        name,
        { description: name, tools: [name] }
      ])
    )
  });
  const begin = async (boundary) => {
    main.controller.begin(boundary);
    await main.controller.refresh();
  };
  const active = (name) => main.pi.getActiveTools().includes(name);
  await begin("window");
  const initial = main.pi.getActiveTools();
  assert.ok(active("project_preview") && !active("project_read"));
  await main.enable(["agents", "images", "project_read", "jobs"]);
  for (const name of ["project_preview", "project_read", "read_image", "manage_agent"])
    assert.ok(active(name));
  const expanded = main.pi.getActiveTools();
  await main.enable(["project_create"]);
  assert.ok(active("project_create"));
  await begin("turn");
  assert.deepEqual(main.pi.getActiveTools(), expanded, "an unused registration expires on the next turn");
  await f.store.updateTask("task", { capabilities: { longRunning: true } });
  await begin("turn");
  assert.ok(active("start_job"));
  await f.store.updateTask("task", { capabilities: { longRunning: false } });
  await begin("turn");
  assert.deepEqual(main.pi.getActiveTools(), expanded);
  await begin("window");
  assert.deepEqual(main.pi.getActiveTools(), initial);
  await main.enable(["agents", "images", "project_read"]);
  focus = "draft:two";
  await main.controller.finishStep(false, false);
  assert.deepEqual(main.pi.getActiveTools(), initial);
});

test("optional groups stay with their work through window changes, switch and restart", async (t) => {
  const f = await fixture(t);
  let focus = "draft:one";
  const start = () => f.start(true, "task", { workId: () => focus });
  const main = start();
  await main.enable(["browser"]);
  main.controller.begin("window");
  await main.controller.refresh();
  assert.ok(main.pi.getActiveTools().includes("browser_open"));
  focus = "draft:two";
  await main.controller.finishStep(false, false);
  assert.ok(!main.pi.getActiveTools().includes("browser_open"));
  await main.enable(["delivery"]);
  const cold = start();
  await cold.controller.refresh();
  assert.ok(cold.pi.getActiveTools().includes("publish_artifact"));
  focus = "draft:one";
  await cold.controller.refresh();
  assert.ok(cold.pi.getActiveTools().includes("browser_open"));
  assert.ok(!cold.pi.getActiveTools().includes("publish_artifact"));
});

test("concurrent selections from two runs retain both groups on resume", async (t) => {
  const f = await fixture(t);
  await f.store.createRun("task", "second");
  await Promise.all([f.start().enable(["cua"]), f.start(true).enable(["delivery"])]);
  const resumed = f.start(true);
  await resumed.controller.refresh();
  assert.ok(resumed.pi.getActiveTools().includes("cua_script"));
  assert.ok(resumed.pi.getActiveTools().includes("publish_artifact"));
});

test("context adds uploads without a keyword classifier", async (t) => {
  const f = await fixture(t),
    main = f.start();
  await mkdir(join(f.root, "task", "inputs", "upload-fixture"), { recursive: true });
  await main.controller.refresh();
  assert.ok(main.pi.getActiveTools().includes("read_attachment"));
  await rm(join(f.root, "task", "inputs"), { recursive: true });
  await main.controller.refresh();
  assert.equal(main.pi.getActiveTools().includes("read_attachment"), false);
});

test("browser and scripting are separately loadable without enabling desktop control", async (t) => {
  const f = await fixture(t),
    main = f.start();
  await main.controller.refresh();
  assert.equal(main.pi.getActiveTools().includes("browser_open"), false);
  assert.equal(main.pi.getActiveTools().includes("cua_script"), false);
  await main.enable(["cua"]);
  assert.ok(main.pi.getActiveTools().includes("cua_script"));
  assert.ok(main.pi.getActiveTools().includes("cua_reset"));
  assert.equal(main.pi.getActiveTools().includes("browser_open"), false);
  assert.equal(main.pi.getActiveTools().includes("computer_act"), false);
  await main.enable(["browser"]);
  assert.ok(main.pi.getActiveTools().includes("browser_open"));
  assert.ok(main.pi.getActiveTools().includes("browser_wait"));
  assert.equal(main.pi.getActiveTools().includes("computer_act"), false);
  const restarted = f.start();
  await restarted.controller.refresh();
  assert.deepEqual(restarted.pi.getActiveTools().sort(), main.pi.getActiveTools().sort());
  const other = await fixture(t),
    browserOnly = other.start();
  await browserOnly.enable(["browser"]);
  assert.ok(browserOnly.pi.getActiveTools().includes("cua_script"), "scripts load with browser tools");
});

test("enabling jobs never grants them; the recorded permission activates and revokes their tools", async (t) => {
  const f = await fixture(t),
    main = f.start();
  const requested = await main.enable(["jobs"]);
  assert.equal(requested.details.groups.jobs.enabled, false);
  assert.equal(main.pi.getActiveTools().includes("start_job"), false);
  await f.store.updateTask("task", { capabilities: { longRunning: true } });
  await main.controller.refresh();
  assert.ok(main.pi.getActiveTools().includes("start_job"));
  await f.store.updateTask("task", { capabilities: { longRunning: false } });
  await main.controller.refresh();
  assert.equal(main.pi.getActiveTools().includes("start_job"), false);
});

test("text models can use semantic tools and scripts while image-only tools stay off", async (t) => {
  const f = await fixture(t);
  const textOnly = f.start(false);
  const requested = await textOnly.enable(["chrome", "browser", "computer", "cua", "images"]);
  assert.equal(requested.details.groups.chrome.enabled, process.platform === "darwin");
  assert.equal(requested.details.groups.images.enabled, false);
  for (const name of ["browser", "cua"]) assert.equal(requested.details.groups[name].enabled, true);
  for (const client of [textOnly, f.start(false), f.start(true)]) {
    await client.controller.refresh();
    for (const name of [
      "browser_open",
      "browser_observe",
      "browser_act",
      "browser_wait",
      "browser_close",
      "cua_script",
      "cua_reset"
    ])
      assert.ok(client.pi.getActiveTools().includes(name), name);
    for (const name of ["computer_act", "computer_observe"])
      assert.equal(client.pi.getActiveTools().includes(name), false);
  }
});

test("explicit cua loads the registered extension for the first script, without native tools or a browser process", async (t) => {
  const f = await fixture(t);
  const options = {
    additionalGroups: { attached_browser: { description: "Connected profile", tools: ["browser_handoff"] } }
  };
  const main = f.start(false, "task", options);
  await main.controller.refresh();
  assert.ok(!main.pi.getActiveTools().includes("browser_handoff"));
  const result = await main.enable(["cua"]);
  assert.equal(result.details.groups.attached_browser.enabled, true);
  assert.deepEqual(JSON.parse(result.content[0].text).groups.attached_browser.tools, ["browser_handoff"]);
  for (const client of [main, f.start(false, "task", options)]) {
    await client.controller.refresh();
    for (const name of ["cua_script", "cua_reset", "browser_handoff"])
      assert.equal(client.pi.getActiveTools().filter((n) => n === name).length, 1, name);
    for (const name of ["computer_status", "computer_act", "browser_open", "read_image"])
      assert.ok(!client.pi.getActiveTools().includes(name), name);
  }
});

test("restoring a selection with scripts alone keeps the original tool set", async (t) => {
  const { start } = await fixture(t);
  const main = start(false, "task", {
    additionalGroups: { attached_browser: { description: "Connected profile", tools: ["browser_handoff"] } }
  });
  await main.controller.restoreSelection(["cua_script", "cua_reset"]);
  assert.ok(main.pi.getActiveTools().includes("cua_script"));
  assert.ok(!main.pi.getActiveTools().includes("browser_handoff"));
});

test("loading the attached browser enables scripted reads without requiring a window driver", async (t) => {
  const { start } = await fixture(t);
  const options = {
    additionalGroups: { attached_browser: { description: "Connected profile", tools: ["browser_handoff"] } }
  };
  const client = start(false, "task", options);
  await client.enable(["attached_browser"]);
  for (const active of [client, start(false, "task", options)]) {
    await active.controller.refresh();
    for (const name of ["browser_handoff", "cua_script", "cua_reset"])
      assert.ok(active.pi.getActiveTools().includes(name), name);
    for (const name of ["computer_act", "browser_open", "read_image"])
      assert.equal(active.pi.getActiveTools().includes(name), false, name);
  }
});

test("desktop tools follow the desktop connection and the window driver", async (t) => {
  const f = await fixture(t);
  let access = { connected: false, supportsOpenApp: false };
  let driverAvailable = true;
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify(
        request.url === "/api/computer/status"
          ? {
              available: driverAvailable,
              reason: driverAvailable ? undefined : "执行主机未安装 Windows 窗口驱动"
            }
          : { session: null, access }
      )
    );
  });
  await listenOnFixtureHttpPort(server);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });
  process.env.FORMICAND_DASHBOARD_URL = `http://127.0.0.1:${server.address().port}`;
  const windowTools = [
    "computer_discover",
    "computer_select",
    "computer_release",
    "computer_observe",
    "computer_wait",
    "computer_act"
  ];
  const main = f.start();
  await main.controller.refresh();
  for (const name of ["computer_status", ...windowTools, "cua_script"])
    assert.equal(main.pi.getActiveTools().includes(name), false, name);
  // A connected desktop loads the window tools, the extension and scripts without a request.
  access = { connected: true, supportsOpenApp: true };
  await main.controller.refresh();
  for (const name of ["computer_status", "computer_open_app", ...windowTools, "cua_script"])
    assert.ok(main.pi.getActiveTools().includes(name), name);
  assert.equal(main.pi.getActiveTools().includes("browser_handoff"), process.platform === "darwin");
  const semantic = f.start(false);
  await semantic.controller.refresh();
  for (const name of [...windowTools, "cua_script"])
    assert.ok(semantic.pi.getActiveTools().includes(name), name);
  access = { connected: true, supportsOpenApp: false };
  await main.controller.refresh();
  assert.equal(main.pi.getActiveTools().includes("computer_open_app"), false);
  // Without the connection only the status tool of a requested group stays.
  access = { connected: false, supportsOpenApp: false };
  await main.controller.refresh();
  for (const name of [...windowTools, "computer_status"])
    assert.equal(main.pi.getActiveTools().includes(name), false, name);
  await main.enable(["computer"]);
  assert.ok(main.pi.getActiveTools().includes("computer_status"));
  for (const name of windowTools) assert.equal(main.pi.getActiveTools().includes(name), false, name);
  if (process.platform === "win32") {
    driverAvailable = false;
    const { details } = await main.enable(["computer"]);
    assert.equal(details.groups.computer.available, false);
    assert.match(details.groups.computer.reason, /attached_browser/);
    assert.match(details.groups.computer.reason, /执行主机未安装 Windows 窗口驱动/);
    assert.deepEqual(details.groups.computer.tools, []);
  }
});

test("computer discovery recovers all authorized tools when the managed listener returns", async (t) => {
  const f = await fixture(t);
  const endpoint = join(f.root, "endpoint.json");
  process.env.FORMICAND_DASHBOARD_URL = "http://127.0.0.1:1";
  process.env.FORMICAND_RUN_BACKEND_ENDPOINT = endpoint;
  const main = f.start();
  const unavailable = await main.enable(["computer"]);
  assert.deepEqual(unavailable.details.groups.computer.tools, ["computer_status"]);
  assert.match(unavailable.details.groups.computer.reason, /执行后端/);
  const server = createServer((_request, response) =>
    response.end(
      JSON.stringify({
        access: { connected: true, supportsOpenApp: true }
      })
    )
  );
  const port = await listenOnFixtureHttpPort(server);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });
  await writeFile(endpoint, JSON.stringify({ pid: process.pid, port }));
  await main.controller.refresh();
  assert.deepEqual(
    main.pi
      .getActiveTools()
      .filter((name) => name.startsWith("computer_"))
      .sort(),
    [
      "computer_act",
      "computer_discover",
      "computer_observe",
      "computer_open_app",
      "computer_release",
      "computer_select",
      "computer_status",
      "computer_wait"
    ]
  );
  await rm(endpoint);
  await main.controller.refresh();
  assert.deepEqual(
    main.pi.getActiveTools().filter((name) => name.startsWith("computer_")),
    ["computer_status"]
  );
});
