import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { activateMacApp, stageLocalMacApp } from "../scripts/install-mac.mjs";
import { desktopOwner } from "../scripts/mac-install-runtime.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "formicand-mac-install-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundle = join(root, "Formicand.app");
  const stage = join(root, ".formicand-install");
  const next = join(stage, "Formicand.app");
  const previous = join(stage, "previous.app");
  await mkdir(bundle);
  await writeFile(join(bundle, "id"), "old");
  const original = (await lstat(bundle, { bigint: true })).ino;
  await mkdir(next, { recursive: true });
  await writeFile(join(next, "id"), "new");
  const read = (dir = bundle) => readFile(join(dir, "id"), "utf8");
  const events = [];
  const runtime = {
    async stop() {
      events.push("stop " + (await read()));
      return true;
    },
    async launch() {
      events.push("start " + (await read()));
    }
  };
  return { bundle, stage, next, previous, original, read, runtime, events };
}

test("local install keeps the old bundle until readiness, and guards against concurrent changes", async (t) => {
  const f = await fixture(t);
  f.runtime.launch = async () => {
    assert.equal(await f.read(f.previous), "old");
    assert.equal(await f.read(), "new");
    f.events.push("ready");
  };
  await activateMacApp(f);
  assert.deepEqual(f.events, ["stop old", "ready"]);
  await mkdir(f.next);
  await assert.rejects(activateMacApp(f), /位置已发生变化/);
  assert.deepEqual(f.events, ["stop old", "ready"]);
});

test("a busy backend keeps the current application and staged build untouched", async (t) => {
  const f = await fixture(t);
  f.runtime.stop = async () => {
    throw new Error("tasks running");
  };
  await assert.rejects(activateMacApp(f), /tasks running/);
  assert.equal(await f.read(), "old");
  assert.equal(await f.read(f.next), "new");
  assert.deepEqual(f.events, []);
});

test("missing staged bundle restores and restarts the original application", async (t) => {
  const f = await fixture(t);
  const stop = f.runtime.stop;
  f.runtime.stop = async () => {
    await rm(f.next, { recursive: true });
    return stop();
  };
  await assert.rejects(activateMacApp(f), { code: "ENOENT" });
  assert.equal(await f.read(), "old");
  assert.deepEqual(f.events, ["stop old", "start old"]);
});

test("failed startup stops the failed replacement and relaunches the previous app", async (t) => {
  const f = await fixture(t);
  const launch = f.runtime.launch;
  f.runtime.launch = async () => {
    await launch();
    if ((await f.read()) === "new") throw new Error("not ready");
  };
  await assert.rejects(activateMacApp(f), /not ready/);
  assert.equal(await f.read(), "old");
  assert.deepEqual(f.events, ["stop old", "start new", "stop new", "start old"]);
});

test("a concurrent replacement is left in place on rollback", async (t) => {
  const f = await fixture(t);
  f.runtime.launch = async () => {
    await rename(f.bundle, f.next);
    await mkdir(f.bundle);
    await writeFile(join(f.bundle, "id"), "another");
    throw new Error("startup interrupted");
  };
  await assert.rejects(activateMacApp(f), AggregateError);
  assert.equal(await f.read(f.previous), "old");
  assert.equal(await f.read(), "another");
  assert.deepEqual(f.events, ["stop old"]);
});

test("cannot overwrite a replacement that started work during failed startup", async (t) => {
  const f = await fixture(t);
  f.runtime.launch = async () => {
    throw new Error("no confirmation");
  };
  f.runtime.stop = async ({ rollback } = {}) => {
    if (rollback) throw new Error("running");
    return true;
  };
  await assert.rejects(activateMacApp(f), AggregateError);
  assert.equal(await f.read(f.previous), "old");
  assert.equal(await f.read(), "new");
});

test("local copy falls back after a partial clone and verifies the copied app before warming it", async (t) => {
  const f = await fixture(t);
  const target = { requirement: "old certificate", executable: "Formicand" };
  const calls = [];
  const run = async (file, args, options) => {
    calls.push(file);
    if (file === "/bin/cp") throw new Error("clone not supported");
    if (file === "/usr/bin/ditto") {
      await assert.rejects(lstat(f.next), { code: "ENOENT" });
      await mkdir(f.next);
    }
    if (file === "/usr/bin/codesign")
      assert.deepEqual(args, ["--verify", "--deep", "--strict", "-R=old certificate", f.next]);
    if (file === "/usr/bin/plutil") return { stdout: "1.2.3\n" };
    if (file.endsWith("Formicand")) assert.equal(options.env.ELECTRON_RUN_AS_NODE, "1");
  };
  const stage = (version) => stageLocalMacApp({ appPath: f.bundle, next: f.next, version, target, run });
  await assert.rejects(stage("1.2.4"), /different version/);
  assert.deepEqual(calls, ["/bin/cp", "/usr/bin/ditto", "/usr/bin/codesign", "/usr/bin/plutil"]);
  await stage("1.2.3");
  assert.equal(calls.at(-1), join(f.next, "Contents/MacOS/Formicand"));
});

test("the data root's single-instance owner must match the app, ignoring its keychain child", () => {
  const processes = new Map([
    [11, { file: "Formicand", parent: 1 }],
    [12, { file: "Formicand", parent: 11 }],
    [13, { file: "Dev", parent: 1 }]
  ]);
  assert.equal(desktopOwner(processes, "Formicand", "mac-11"), 11);
  assert.throws(() => desktopOwner(processes, "Formicand", "mac-13"), /单实例锁/);
  assert.throws(() => desktopOwner(processes, "Formicand", undefined), /单实例锁/);
  assert.throws(() => desktopOwner(processes, "Another", "mac-13"), /单实例锁/);
  assert.equal(desktopOwner(processes, "Another", "mac-15"), undefined);
});
