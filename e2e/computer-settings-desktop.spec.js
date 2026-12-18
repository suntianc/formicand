import { test, expect } from "@playwright/test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { developmentExecutable, launchDesktop } from "./desktop-runtime-helper.js";
import { desktopSmokeEnvironment } from "../scripts/desktop-smoke-env.mjs";
import { createDashboardApplication } from "../dist/src/dashboard/application.js";
import {
  backendPaths,
  codeBuild,
  codeRoot,
  readBackendInstance,
  ensureBackendIdentity,
  removeBackendInstance,
  writeBackendInstance
} from "../dist/src/dashboard/backend-instance.js";
import { dismissModelSetup } from "./model-provider-ui.js";

// Exercise the production routes and desktop IPC against an isolated in-process backend.
async function isolatedBackend(data, helper) {
  const saved = { ...process.env };
  for (const name of Object.keys(process.env))
    if (/^(FORMICAND_|FORMICAND_|PI_|ELECTRON_)/.test(name)) delete process.env[name];
  Object.assign(process.env, {
    FORMICAND_HOME: data,
    FORMICAND_HARNESS_ROOT: resolve("."),
    FORMICAND_CONFIG: join(data, "config.json"),
    FORMICAND_WORKSPACE: join(data, "workspace"),
    FORMICAND_API_TOKEN: "isolated-settings-fixture",
    FORMICAND_COMPUTER_USE_EXECUTABLE: helper,
    FORMICAND_DISABLE_MAIN_GUARDIAN: "1",
    FORMICAND_DISABLE_SESSION_TITLES: "1",
    PI_OFFLINE: "1"
  });
  await writeFile(process.env.FORMICAND_CONFIG, "{}\n");
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((done) => probe.close(done));
  const paths = backendPaths(data);
  const identity = await ensureBackendIdentity(paths);
  const startedAt = new Date().toISOString();
  const application = createDashboardApplication({
    projectRoot: resolve("."),
    port,
    backendIdentity: { backendId: identity.backendId, startedAt }
  });
  application.server.listen(port, "127.0.0.1");
  await once(application.server, "listening");
  await writeBackendInstance(paths, {
    ...identity,
    // The desktop replaces an outdated backend on launch. This backend runs in the test worker.
    build: await codeBuild(),
    codeRoot: await codeRoot(),
    pid: process.pid,
    port,
    url: application.dashboardUrl,
    token: process.env.FORMICAND_API_TOKEN,
    startedAt
  });
  return {
    async close() {
      await application.stop();
      await removeBackendInstance(paths, { pid: process.pid });
      for (const name of Object.keys(process.env))
        if (/^(FORMICAND_|FORMICAND_|PI_|ELECTRON_)/.test(name)) delete process.env[name];
      Object.assign(process.env, saved);
    }
  };
}

async function openWindowSettings(page) {
  const entry = page.locator("#settings-entry");
  if (!(await entry.isVisible())) await page.locator("#user-menu-button").click();
  await page.locator('[data-settings-section="tools"]').click();
  await openAccessRow(page);
}

/** The window-access row is a disclosure; its buttons exist only once it is open. */
async function openAccessRow(page) {
  const section = page.locator("#settings-entry .computer-setting");
  await section.waitFor({ state: "attached" });
  if (!(await section.evaluate((element) => element.open))) await section.locator("summary").click();
  await page.locator('[data-computer-permission="screenRecording"]').waitFor({ state: "visible" });
}

async function isolatedDriver(data, windows, grant = true, confirmationDelay = 0) {
  const helper = join(data, "isolated-driver.cjs");
  const effects = join(data, "driver-effects.jsonl");
  const requests = join(data, "permission-requests.jsonl");
  const permissions = join(data, "permissions.json");
  // macOS sends text via the companion Cua process, separately from permission and capture requests.
  const cua = join(data, "formicand-computer-use-cua");
  await mkdir(cua);
  await writeFile(
    join(cua, "cua-driver"),
    `#!${process.execPath}
const fs = require("node:fs");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const reply = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  if (method === "initialize") return reply({ capabilities: { tools: {} } });
  if (method !== "tools/call" || params.name !== "type_text") throw new Error("Unexpected Cua request");
  fs.appendFileSync(${JSON.stringify(effects)}, JSON.stringify(params.arguments) + "\\n");
  reply({ structuredContent: { effect: "confirmed" } });
});
`,
    { mode: 0o700 }
  );
  const image =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  await writeFile(
    permissions,
    JSON.stringify({ screenRecording: false, accessibility: false, postEventAccess: false })
  );
  await writeFile(
    helper,
    `#!${process.execPath}
const fs = require("node:fs");
if (process.argv[2] === "--capture-host") {
  const windows = ${JSON.stringify(windows)};
  require("node:readline").createInterface({input:process.stdin}).on("line", line => {
    const m = JSON.parse(line);
    if (m.operation === "close") { console.log(JSON.stringify({closed:m.id,userStopped:false})); return; }
    const result = m.operation === "pick" ? windows[0] : m.operation === "open" ? m.target
      : {width:1,height:1,image:${JSON.stringify(image)},frame:{x:0,y:0,width:1,height:1},accessibilityText:"Synthetic isolated fixture"};
    console.log(JSON.stringify({id:m.id,result}));
  });
} else {
let raw = "";
process.stdin.on("data", c => raw += c);
process.stdin.on("end", async () => {
  const input = JSON.parse(raw);
  const operation = input.operation;
  if (operation === "permissions") {
    fs.appendFileSync(${JSON.stringify(requests)}, JSON.stringify(input) + "\\n");
    await new Promise(resolve => setTimeout(resolve, ${confirmationDelay}));
    if (${grant}) {
      const updated = JSON.parse(fs.readFileSync(${JSON.stringify(permissions)}, "utf8"));
      updated[input.permission] = true;
      if (input.permission === "accessibility") updated.postEventAccess = true;
      fs.writeFileSync(${JSON.stringify(permissions)}, JSON.stringify(updated));
    }
  }
  const access = JSON.parse(fs.readFileSync(${JSON.stringify(permissions)}, "utf8"));
  const result = operation === "status" ? {available:true,sharingPickerAvailable:true,...access,controlAvailable:access.accessibility && access.postEventAccess,windows:${JSON.stringify(windows)}}
    : operation === "permissions" ? {requested:true,screenRecording:access.screenRecording}
    : operation === "observe" ? {width:1,height:1,image:${JSON.stringify(image)},frame:{x:0,y:0,width:1,height:1},accessibilityText:"Synthetic isolated fixture"} : {};
  console.log(JSON.stringify(result));
});
}
`,
    { mode: 0o700 }
  );
  return { helper, effects, requests, permissions };
}

test("native settings request each permission, the desktop connection opens access and quitting ends it", async () => {
  test.skip(process.platform !== "darwin", "Native settings acceptance requires macOS");
  test.setTimeout(120_000);
  const data = await mkdtemp(join(tmpdir(), "formicand-computer-settings-"));
  const target = {
    pid: 11,
    windowId: 12,
    bundleId: "org.formicand.fixture.one",
    application: "Fixture One",
    title: "First window"
  };
  const second = {
    pid: 21,
    windowId: 22,
    bundleId: "org.formicand.fixture.two",
    application: "Fixture Two",
    title: "Second window"
  };
  // A person can take longer than both ordinary helper (15s) and IPC (20s)
  // deadlines to confirm macOS prompts. Exercise that actual waiting path.
  const { helper, effects, requests, permissions } = await isolatedDriver(
    data,
    [target, second],
    true,
    21_000
  );
  const backend = await isolatedBackend(data, helper);
  const env = { ...desktopSmokeEnvironment({ data }), FORMICAND_COMPUTER_USE_EXECUTABLE: helper };
  const packagedApp = process.env.FORMICAND_DESKTOP_APP;
  const executablePath = packagedApp
    ? join(resolve(packagedApp), "Contents/MacOS/Formicand")
    : await developmentExecutable();
  let native;
  const launch = async () => {
    native = await launchDesktop({
      executablePath,
      args: ["--use-mock-keychain", ...(packagedApp ? [] : [resolve(".")])],
      env,
      timeout: 60_000
    });
    await native.evaluate(({ app, BrowserWindow, shell }) => {
      app.hide();
      BrowserWindow.getAllWindows().forEach((window) => window.hide());
      globalThis.__permissionSettingsUrls = [];
      shell.openExternal = async (url) => {
        globalThis.__permissionSettingsUrls.push(url);
      };
    });
    const page = await native.firstWindow();
    await expect(page.locator("#composer-input")).toBeAttached();
    await dismissModelSetup(page);
    return page;
  };
  // Sign requests with the token this isolated backend published. A renderer fetch
  // cannot carry it without the host transport, so the test process talks to the
  // same origin the window is on.
  const call = async (page, path, body) => {
    const response = await fetch(new URL(path, page.url()), {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", "x-formicand-token": process.env.FORMICAND_API_TOKEN },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, value: await response.json() };
  };
  const connected = async (page) => (await call(page, "/api/computer/access")).value.connected;
  try {
    let page = await launch();
    await openWindowSettings(page);
    const state = () => page.locator("[data-computer-state]");
    await expect(state()).toHaveText("请先开启屏幕录制和辅助功能");
    await expect(page.locator("#computer-access-enabled")).toHaveCount(0);
    await expect.poll(() => connected(page)).toBe(true);
    expect((await call(page, "/api/computer/status")).value.screenRecording).toBe(false);
    await expect(readFile(requests, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    const screen = page.locator('[data-computer-permission="screenRecording"]');
    const accessibility = page.locator('[data-computer-permission="accessibility"]');
    await screen.click();
    await expect(screen).toContainText("正在申请");
    await expect(screen).toHaveText("屏幕录制已开启", { timeout: 35_000 });
    await expect(screen).toBeDisabled();
    await expect(accessibility).toHaveText("开启辅助功能");
    await accessibility.click();
    await expect(accessibility).toHaveText("辅助功能已开启", { timeout: 35_000 });
    await expect(accessibility).toBeDisabled();
    await expect(state()).toHaveText("已开启");
    expect(await native.evaluate(() => globalThis.__permissionSettingsUrls)).toEqual([]);
    expect(
      (await readFile(requests, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).permission)
    ).toEqual(["screenRecording", "accessibility"]);
    await page.screenshot({
      path: test.info().outputPath("native-window-access-settings.png"),
      fullPage: true,
      animations: "disabled"
    });
    expect((await call(page, "/api/computer/status")).value.sharedTargetCount).toBe(0);
    expect((await call(page, "/api/computer/status")).value.windows).toHaveLength(2);
    await page.locator("#settings-back").click();
    let previousGrant, previousFrame;
    for (const [index, window] of [target, second].entries()) {
      const taskId = `settings-task-${index}`;
      expect((await call(page, "/api/tasks", { taskId, goal: "Isolated settings acceptance" })).status).toBe(
        201
      );
      expect((await call(page, `/api/tasks/${taskId}/computer/discover`, {})).value.windows).toHaveLength(2);
      const selected = await call(page, `/api/tasks/${taskId}/computer/select`, {
        pid: window.pid,
        windowId: window.windowId,
        mode: "control"
      });
      expect(selected.status).toBe(200);
      const grant = selected.value.session;
      expect((await call(page, "/api/computer/status")).value.sharedTargetCount).toBe(1);
      const observed = await call(page, `/api/tasks/${taskId}/computer/observe`, {
        sessionId: grant.sessionId
      });
      expect(observed.status).toBe(200);
      const acted = await call(page, `/api/tasks/${taskId}/computer/act`, {
        sessionId: grant.sessionId,
        observationId: observed.value.observationId,
        action: { type: "type", text: `Synthetic window ${index}` }
      });
      expect(acted.status).toBe(200);
      expect(acted.value.dispatched).toBe(true);
      previousGrant = grant;
      previousFrame = observed.value;
      if (index === 0) {
        expect(
          (await call(page, `/api/tasks/${taskId}/computer/release`, { sessionId: grant.sessionId })).status
        ).toBe(200);
      } else {
        await page.reload();
        await page.locator("#user-menu-button").waitFor();
        const access = (await call(page, "/api/computer/access")).value;
        expect(access.connected).toBe(true);
        expect(access.owner).toBeNull();
        expect((await call(page, "/api/computer/status")).value.sharedTargetCount).toBe(0);
        expect(
          (await call(page, `/api/tasks/${taskId}/computer/observe`, { sessionId: grant.sessionId })).status
        ).toBe(403);
      }
    }
    expect(
      (await readFile(effects, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    ).toEqual([
      { pid: target.pid, window_id: target.windowId, text: "Synthetic window 0" },
      { pid: second.pid, window_id: second.windowId, text: "Synthetic window 1" }
    ]);
    const firstOrigin = page.url();
    await native.close();
    native = undefined;
    page = await launch();
    // The relaunched window reopens on the same backend; the selected task is restored separately.
    expect(new URL(page.url()).origin).toBe(new URL(firstOrigin).origin);
    await expect.poll(() => connected(page)).toBe(true);
    expect((await call(page, "/api/computer/access")).value.owner).toBeNull();
    expect(
      (
        await call(page, "/api/tasks/settings-task-1/computer/act", {
          sessionId: previousGrant.sessionId,
          observationId: previousFrame.observationId,
          action: { type: "type", text: "must not arrive" }
        })
      ).status
    ).toBe(403);
    const selected = await call(page, "/api/tasks/settings-task-0/computer/select", {
      pid: target.pid,
      windowId: target.windowId,
      mode: "control"
    });
    expect(selected.status).toBe(200);
    const waiting = call(page, "/api/tasks/settings-task-1/computer/select", {
      pid: second.pid,
      windowId: second.windowId,
      mode: "control"
    });
    await expect
      .poll(async () => (await call(page, "/api/computer/access")).value.waitingTaskIds)
      .toEqual(["settings-task-1"]);
    // Quitting the desktop app closes its connection, which ends access and every queued request.
    await native.close();
    native = undefined;
    expect((await waiting).status).toBe(403);
    await expect
      .poll(async () => {
        const response = await fetch(new URL("/api/computer/access", firstOrigin), {
          headers: { "x-formicand-token": process.env.FORMICAND_API_TOKEN }
        });
        return (await response.json()).connected;
      })
      .toBe(false);
    expect((await readFile(effects, "utf8")).trim().split("\n")).toHaveLength(2);
    await writeFile(
      permissions,
      JSON.stringify({ screenRecording: false, accessibility: true, postEventAccess: true })
    );
    page = await launch();
    await openWindowSettings(page);
    await expect(page.locator("[data-computer-state]")).toHaveText("请先开启屏幕录制和辅助功能");
    await expect(page.locator('[data-computer-permission="screenRecording"]')).toBeEnabled();
    expect((await readFile(requests, "utf8")).trim().split("\n")).toHaveLength(2);
  } finally {
    await native?.close();
    await backend.close();
    await rm(data, { recursive: true, force: true });
  }
});

test("denying either system permission opens only its settings pane and leaves windows unreachable", async () => {
  test.skip(process.platform !== "darwin", "Native settings acceptance requires macOS");
  test.setTimeout(90_000);
  const data = await mkdtemp(join(tmpdir(), "formicand-computer-permission-denied-"));
  let native, backend;
  try {
    const { helper, requests } = await isolatedDriver(data, [], false);
    backend = await isolatedBackend(data, helper);
    const packagedApp = process.env.FORMICAND_DESKTOP_APP;
    native = await launchDesktop({
      executablePath: packagedApp
        ? join(resolve(packagedApp), "Contents/MacOS/Formicand")
        : await developmentExecutable(),
      args: ["--use-mock-keychain", ...(packagedApp ? [] : [resolve(".")])],
      env: { ...desktopSmokeEnvironment({ data }), FORMICAND_COMPUTER_USE_EXECUTABLE: helper },
      timeout: 60_000
    });
    await native.evaluate(({ app, BrowserWindow, shell }) => {
      app.hide();
      BrowserWindow.getAllWindows().forEach((window) => window.hide());
      globalThis.__permissionSettingsUrls = [];
      shell.openExternal = async (url) => {
        globalThis.__permissionSettingsUrls.push(url);
      };
    });
    const page = await native.firstWindow();
    await dismissModelSetup(page);
    await openWindowSettings(page);
    const screen = page.locator('[data-computer-permission="screenRecording"]');
    const accessibility = page.locator('[data-computer-permission="accessibility"]');
    await screen.click();
    await expect
      .poll(async () => native.evaluate(() => globalThis.__permissionSettingsUrls))
      .toEqual(["x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"]);
    await accessibility.click();
    await expect
      .poll(async () => native.evaluate(() => globalThis.__permissionSettingsUrls))
      .toEqual([
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
      ]);
    await expect(screen).toBeEnabled();
    await expect(accessibility).toBeEnabled();
    await expect(page.locator("[data-computer-request]")).toHaveCount(0);
    const post = (path, body) =>
      fetch(new URL(path, page.url()), {
        method: "POST",
        headers: { "content-type": "application/json", "x-formicand-token": process.env.FORMICAND_API_TOKEN },
        body: JSON.stringify(body)
      });
    expect(
      (await post("/api/tasks", { taskId: "denied-task", goal: "Isolated denied permission" })).status
    ).toBe(201);
    const selectedStatus = (
      await post("/api/tasks/denied-task/computer/select", { pid: 11, windowId: 12, mode: "control" })
    ).status;
    expect(selectedStatus).toBe(403);
    expect((await readFile(requests, "utf8")).trim().split("\n")).toHaveLength(2);
  } finally {
    await native?.close();
    await backend?.close();
    await rm(data, { recursive: true, force: true });
  }
});
