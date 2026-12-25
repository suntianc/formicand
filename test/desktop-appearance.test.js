import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
const { createAppearanceHost } = createRequire(import.meta.url)("../desktop/appearance.cjs");
const { installedPaths, prepareInstalledData } = createRequire(import.meta.url)("../scripts/data-home.cjs");

function nativeAppearance(systemDark = false) {
  let source = "system";
  const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: systemDark });
  const calls = [];
  const update = () => {
    nativeTheme.shouldUseDarkColors = source === "dark" || (source === "system" && systemDark);
    nativeTheme.emit("updated");
  };
  Object.defineProperty(nativeTheme, "themeSource", {
    get: () => source,
    set(value) {
      source = value;
      calls.push(value);
      update();
    }
  });
  return {
    nativeTheme,
    calls,
    setSystemDark(value) {
      systemDark = value;
      update();
    }
  };
}

test("appearance persists independently of dashboard origin, validates IPC and applies before window creation", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "formicand-appearance-"));
  try {
    function fixture(port, systemDark = false) {
      const events = new Map();
      const { nativeTheme, calls } = nativeAppearance(systemDark);
      const webContents = { mainFrame: { url: `http://localhost:${port}/` }, send() {} };
      const window = { webContents, isDestroyed: () => false };
      const host = createAppearanceHost({
        userData: root,
        nativeTheme,
        ipcMain: { on: (name, fn) => events.set(name, fn), handle: (name, fn) => events.set(name, fn) },
        getWindow: () => window,
        getDashboardUrl: () => `http://localhost:${port}`
      });
      return { host, events, calls, event: { sender: webContents, senderFrame: webContents.mainFrame } };
    }
    const first = fixture(1234, true);
    await first.host.load();
    first.host.register();
    assert.deepEqual(first.calls, ["light"]);
    first.events.get("formicand:appearance")(first.event);
    assert.deepEqual(first.event.returnValue, { preference: "light", effective: "light" });
    const save = first.events.get("formicand:set-appearance");
    for (const value of [null, {}, "auto", "DARK", 1])
      assert.throws(() => save(first.event, value), /Invalid appearance/);
    assert.throws(() => save({ ...first.event, senderFrame: {} }, "dark"), /Untrusted/);
    assert.throws(() => save({ ...first.event, sender: {} }, "dark"), /Untrusted/);
    await save(first.event, "dark");
    assert.equal(JSON.parse(await readFile(path.join(root, "appearance.json"), "utf8")).preference, "dark");
    const next = fixture(5678);
    await next.host.load();
    next.host.register();
    assert.deepEqual(next.calls, ["dark"]);
    next.events.get("formicand:appearance")(next.event);
    assert.deepEqual(next.event.returnValue, { preference: "dark", effective: "dark" });
    const untrusted = { ...next.event, senderFrame: {} };
    next.events.get("formicand:appearance")(untrusted);
    assert.equal(untrusted.returnValue, null);
    await next.events.get("formicand:set-appearance")(next.event, "light");
    assert.equal(next.calls.at(-1), "light");
    await next.events.get("formicand:set-appearance")(next.event, "system");
    assert.equal(JSON.parse(await readFile(path.join(root, "appearance.json"), "utf8")).preference, "system");
    const restarted = fixture(6789, true);
    await restarted.host.load();
    restarted.host.register();
    assert.deepEqual(restarted.calls, ["system"]);
    restarted.events.get("formicand:appearance")(restarted.event);
    assert.deepEqual(restarted.event.returnValue, { preference: "system", effective: "dark" });
    for (const preference of ["ecosia", "yuna"]) {
      const saved = await restarted.events.get("formicand:set-appearance")(restarted.event, preference);
      assert.deepEqual(saved, { preference, effective: "light" });
      assert.equal(restarted.calls.at(-1), "light");
      const reopened = fixture(7890, true);
      await reopened.host.load();
      assert.deepEqual(reopened.host.snapshot(), saved);
      assert.deepEqual(reopened.calls, ["light"]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("native system changes publish effective appearance and manual choices stay pinned", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "formicand-appearance-native-"));
  try {
    const events = new Map(),
      changes = [];
    const { nativeTheme, setSystemDark } = nativeAppearance();
    const webContents = {
      mainFrame: { url: "http://localhost:2222/" },
      send: (channel, value) => changes.push({ channel, value })
    };
    let destroyed = false;
    const host = createAppearanceHost({
      userData: root,
      nativeTheme,
      ipcMain: { on: (name, fn) => events.set(name, fn), handle: (name, fn) => events.set(name, fn) },
      getWindow: () => ({ webContents, isDestroyed: () => destroyed }),
      getDashboardUrl: () => "http://localhost:2222"
    });
    await host.load();
    host.register();
    const event = { sender: webContents, senderFrame: webContents.mainFrame };
    const save = events.get("formicand:set-appearance");
    await save(event, "system");
    setSystemDark(true);
    assert.deepEqual(changes.at(-1), {
      channel: "formicand:appearance-changed",
      value: { preference: "system", effective: "dark" }
    });
    setSystemDark(false);
    assert.equal(changes.at(-1).value.effective, "light");
    await save(event, "dark");
    setSystemDark(true);
    setSystemDark(false);
    assert.deepEqual(changes.at(-1).value, { preference: "dark", effective: "dark" });
    await save(event, "light");
    setSystemDark(true);
    assert.deepEqual(changes.at(-1).value, { preference: "light", effective: "light" });
    assert.deepEqual(await save(event, "system"), { preference: "system", effective: "dark" });
    destroyed = true;
    const before = changes.length;
    setSystemDark(false);
    assert.equal(changes.length, before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("invalid or unreadable appearance preferences follow system without blocking startup", async () => {
  const { writeFile, mkdir } = await import("node:fs/promises");
  const root = await mkdtemp(path.join(tmpdir(), "formicand-appearance-invalid-"));
  try {
    for (const content of ["null", "[]", "42", '"dark"', "{", '{"preference":"invalid"}']) {
      await writeFile(path.join(root, "appearance.json"), content);
      const events = new Map();
      const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: false });
      const webContents = { mainFrame: { url: "http://localhost:3333/" }, send() {} };
      const host = createAppearanceHost({
        userData: root,
        nativeTheme,
        ipcMain: { on: (key, fn) => events.set(key, fn), handle() {} },
        getWindow: () => ({ webContents }),
        getDashboardUrl: () => "http://localhost:3333"
      });
      await host.load();
      host.register();
      assert.equal(nativeTheme.themeSource, "system");
      const event = { sender: webContents, senderFrame: webContents.mainFrame };
      events.get("formicand:appearance")(event);
      assert.equal(event.returnValue.preference, "system");
      assert.equal(event.returnValue.effective, "light");
      assert.match(event.returnValue.warning, /跟随系统/);
      assert.equal(await readFile(path.join(root, "appearance.json"), "utf8"), content);
    }
    await rm(path.join(root, "appearance.json"));
    await mkdir(path.join(root, "appearance.json"));
    const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: false });
    await createAppearanceHost({ userData: root, nativeTheme }).load();
    assert.equal(nativeTheme.themeSource, "system");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** One launch in startup order: the appearance loads, then the data version is recorded. */
async function launch(root, version) {
  const { nativeTheme, calls } = nativeAppearance(true);
  const host = createAppearanceHost({ userData: root, nativeTheme });
  await host.load();
  await prepareInstalledData(installedPaths("/app", root, {}), version);
  return { calls, snapshot: host.snapshot() };
}

test("a new install keeps its light start on later launches and updates", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "formicand-appearance-new-"));
  try {
    for (const version of ["1.0.0", "1.0.0", "1.1.0"]) {
      const { calls, snapshot } = await launch(root, version);
      assert.deepEqual(calls, ["light"]);
      assert.deepEqual(snapshot, { preference: "light", effective: "light" });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a new install whose light start cannot be saved stops startup before choosing a theme", async () => {
  const { mkdir } = await import("node:fs/promises");
  const root = await mkdtemp(path.join(tmpdir(), "formicand-appearance-unsaved-"));
  try {
    // A directory where the temporary file goes makes the write fail on every platform.
    await mkdir(path.join(root, "appearance.json.tmp"));
    const { nativeTheme, calls } = nativeAppearance(true);
    await assert.rejects(createAppearanceHost({ userData: root, nativeTheme }).load());
    assert.deepEqual(calls, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an earlier install that never chose an appearance keeps following the system after an update", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "formicand-appearance-update-"));
  try {
    // A release before the light start recorded its data version and no preference.
    await prepareInstalledData(installedPaths("/app", root, {}), "0.1.0");
    for (const version of ["1.0.0", "1.0.0"]) {
      const { calls, snapshot } = await launch(root, version);
      assert.deepEqual(calls, ["system"]);
      assert.deepEqual(snapshot, { preference: "system", effective: "dark" });
    }
    await assert.rejects(readFile(path.join(root, "appearance.json")), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("failed saves keep the previous file and native preference, and later saves recover", async () => {
  const { writeFile, mkdir } = await import("node:fs/promises");
  const root = await mkdtemp(path.join(tmpdir(), "formicand-appearance-failure-"));
  try {
    await writeFile(path.join(root, "appearance.json"), '{"preference":"dark"}');
    const handlers = new Map();
    const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: true });
    const webContents = { mainFrame: { url: "http://localhost:4444/" }, send() {} };
    const host = createAppearanceHost({
      userData: root,
      nativeTheme,
      ipcMain: { on() {}, handle: (key, fn) => handlers.set(key, fn) },
      getWindow: () => ({ webContents, isDestroyed: () => false }),
      getDashboardUrl: () => "http://localhost:4444"
    });
    await host.load();
    host.register();
    await mkdir(path.join(root, "appearance.json.tmp"));
    const event = { sender: webContents, senderFrame: webContents.mainFrame };
    await assert.rejects(handlers.get("formicand:set-appearance")(event, "light"));
    assert.equal(nativeTheme.themeSource, "dark");
    assert.equal(JSON.parse(await readFile(path.join(root, "appearance.json"), "utf8")).preference, "dark");
    await rm(path.join(root, "appearance.json.tmp"), { recursive: true });
    await Promise.all([
      handlers.get("formicand:set-appearance")(event, "light"),
      handlers.get("formicand:set-appearance")(event, "dark")
    ]);
    assert.equal(nativeTheme.themeSource, "dark");
    assert.equal(JSON.parse(await readFile(path.join(root, "appearance.json"), "utf8")).preference, "dark");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a window beside the data reads the look without writing one", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "formicand-appearance-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { nativeTheme, calls } = nativeAppearance();
  await createAppearanceHost({ userData: root, nativeTheme }).load({ save: false });
  assert.deepEqual(calls, ["light"]);
  assert.deepEqual(await readdir(root), []);
});
