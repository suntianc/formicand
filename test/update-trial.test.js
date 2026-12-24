import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { QUEEN } from "../dist/agent/product.js";
import * as setup from "../dist/src/kit/install/setup.js";
import { Updater } from "../dist/src/kit/install/updater.js";
import { pointVersion } from "../dist/src/kit/install/versions.js";
import { dataFormat } from "../dist/src/server-edition/data-format.js";
import { SERVER } from "../dist/src/server-edition/product.js";
import { localIndexPath, withLocalIndex } from "../dist/src/storage/local-index.js";
import { SqliteDatabase } from "../dist/src/storage/project-data/sqlite-database.js";

/**
 * A version an update put in place that runs for a while before each failure:
 * too long for five starts within two minutes, which is what systemd, run.sh
 * and the Windows keeper go back at, and too short to be kept.
 */

/** What says, on each system, that its supervisor started this process. */
const systems = {
  linux: {
    cgroup: async () => "0::/user.slice/user-1000.slice/user@1000.service/app.slice/formicand-agent.service\n"
  },
  darwin: { env: { XPC_SERVICE_NAME: "io.github.suntianc.formicand-agent" } },
  win32: { env: { SERVICE_KEEPER: "formicand-agent" } }
};

/** An install where an update has just put 0.2.0 in place of 0.1.0. */
async function updated(t, platform = "linux", product = QUEEN) {
  const work = await mkdtemp(join(process.platform === "win32" ? tmpdir() : "/tmp", "fa-trial-"));
  t.after(() => rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const root = join(work, "install");
  for (const version of ["0.1.0", "0.2.0"]) {
    for (const name of [product.entry, "formicand-keeper.exe"]) {
      const file = join(root, "versions", version, "app", name);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, "");
    }
  }
  await pointVersion({ root, platform }, "0.1.0", "previous");
  await pointVersion({ root, platform }, "0.2.0");
  const target = {
    product,
    platform,
    env: {},
    home: join(work, "user"),
    exec: async () => ({ stdout: "", stderr: "" }),
    end: async () => {},
    launch: async () => {},
    ...systems[platform],
    appRoot: join(root, "versions/0.2.0/app")
  };
  const linked = async (link) =>
    existsSync(join(root, link)) ? (await readlink(join(root, link))).split(/[\\/]/).at(-1) : null;
  const trial = join(root, "trial-started");
  /** Makes the run under way begin that much earlier, as if it had gone on that long. */
  const ranFor = async (ms) => {
    const { startedAt, ...rest } = JSON.parse(await readFile(trial, "utf8"));
    await writeFile(trial, JSON.stringify({ ...rest, startedAt: startedAt - ms }));
  };
  const updater = (version, options = {}) => {
    const made = new Updater({
      product,
      home: join(work, "home"),
      version,
      repository: { owner: "fixture-owner", repo: "formicand" },
      installation: { kind: "versions", ...setup.installOf(target, target.appRoot) },
      exec: target.exec,
      releasesUrl: "",
      idle: () => true,
      restart: () => assert.fail("no restart"),
      ...options
    });
    t.after(() => made.close({ asked: false }));
    return made;
  };
  return { work, root, target, linked, trial, ranFor, updater };
}

for (const platform of Object.keys(systems))
  test(`on ${platform} a new version that breaks off after a while is gone back from at its fifth start`, async (t) => {
    const { work, root, target, linked, ranFor, updater } = await updated(t, platform);
    for (const seconds of [30, 60, 110, 45]) {
      assert.equal(await setup.abandonTrial(target), false);
      await ranFor(seconds * 1000);
    }
    assert.equal(await linked("current"), "0.2.0");
    assert.equal(await setup.abandonTrial(target), true);
    assert.equal(await linked("current"), "0.1.0");
    assert.equal(await linked("previous"), null);
    assert.equal(existsSync(join(root, "trial-started")), false);

    // The version before it starts next: not on trial itself, and it does not take that update again on its own.
    const old = { ...target, appRoot: join(root, "versions/0.1.0/app") };
    assert.equal(await setup.abandonTrial(old), false);
    const back = updater("0.1.0");
    await back.open();
    assert.match(back.status().error, /0\.2\.0 .*已退回 0\.1\.0/);
    assert.equal((await readFile(join(work, "home", "updates", "failed"), "utf8")).trim(), "0.2.0");
  });

test("a stop, a restart of the machine, sleep and a changed clock say nothing against a new version", async (t) => {
  const { root, target, linked, trial, ranFor, updater } = await updated(t);
  const failures = async () => JSON.parse(await readFile(trial, "utf8")).failures;
  const starts = async (times, between) => {
    for (let time = 0; time < times; time += 1) {
      assert.equal(await setup.abandonTrial(target), false);
      await between();
    }
  };
  // Stopped or restarted by the owner; the quick starts run.sh and the keeper count are forgotten as well.
  await starts(8, async () => {
    await writeFile(join(root, "starts"), "1\n2\n3\n4\n");
    updater("0.2.0").close({ asked: true });
    assert.equal(existsSync(join(root, "starts")), false);
  });
  // Asleep, or off for the night without a word, since it began.
  await starts(8, () => ranFor(10 * 60_000));
  await starts(8, () => ranFor(-60_000));
  // The machine came up after the run began.
  t.mock.method(os, "uptime", () => 20);
  syncBuiltinESMExports();
  await starts(8, () => ranFor(60_000));
  t.mock.restoreAll();
  syncBuiltinESMExports();
  updater("0.2.0").close({ asked: true });
  assert.equal(await failures(), 0);
  assert.equal(await linked("current"), "0.2.0");
  assert.equal(await linked("previous"), "0.1.0");

  // Failures on either side of a stop still add up.
  await starts(3, () => ranFor(40_000));
  updater("0.2.0").close({ asked: true });
  await starts(2, () => ranFor(40_000));
  assert.equal(await setup.abandonTrial(target), true);
});

test("a stop on Windows, which ends the service without asking, is no failure", async (t) => {
  const { root, target, linked, ranFor } = await updated(t, "win32");
  const { supervisor } = setup.installOf(target, target.appRoot);
  for (let time = 0; time < 8; time += 1) {
    assert.equal(await setup.abandonTrial(target), false);
    await ranFor(40_000);
    await writeFile(join(root, "starts"), "1\n2\n3\n4\n");
    await (time % 2 ? supervisor.restart(7) : supervisor.stop(7));
    assert.equal(existsSync(join(root, "starts")), false);
  }
  assert.equal(await linked("current"), "0.2.0");
});

test("only a version on trial that its supervisor started is counted", async (t) => {
  const { root, target, linked, trial } = await updated(t);
  // From a terminal.
  assert.equal(await setup.abandonTrial({ ...target, cgroup: async () => "0::/session-1.scope\n" }), false);
  assert.equal(existsSync(trial), false);
  // The file as versions up to 0.2.0 wrote it, however old, and one a power cut left empty.
  for (const text of [`${new Date(Date.now() - 2 * 86_400_000).toISOString()}\n`, ""]) {
    await writeFile(trial, text);
    assert.equal(await setup.abandonTrial(target), false);
    assert.equal(JSON.parse(await readFile(trial, "utf8")).failures, 0);
    assert.equal(await linked("previous"), "0.1.0");
  }
  // No way back: neither to a version that is gone, nor once the trial is over.
  await rm(join(root, "versions/0.1.0"), { recursive: true });
  await writeFile(trial, JSON.stringify({ failures: 9 }));
  assert.equal(await setup.abandonTrial(target), false);
  await rm(join(root, "previous"));
  assert.equal(await setup.abandonTrial(target), false);
  assert.equal(await linked("current"), "0.2.0");
});

test("a new version is kept for the time it ran, not for the time the machine slept", async (t) => {
  const { linked, updater } = await updated(t);
  const running = updater("0.2.0", { confirmMs: 1_200 });
  await running.open();
  // Asleep for longer than that: nothing runs, then every timer that came due meanwhile does.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_500);
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(await linked("previous"), "0.1.0");
  for (let tries = 0; tries < 400 && (await linked("previous")); tries += 1)
    await new Promise((done) => setTimeout(done, 25));
  assert.equal(await linked("previous"), null);
});

test("a service that gives up on its own is counted, one that is asked to stop is not", async (t) => {
  const { root, target, linked, ranFor, updater } = await updated(t);
  for (let time = 0; time < 4; time += 1) {
    assert.equal(await setup.abandonTrial(target), false);
    await writeFile(join(root, "starts"), "1\n2\n");
    await ranFor(40_000);
    updater("0.2.0").close({ asked: false });
    assert.equal(await readFile(join(root, "starts"), "utf8"), "1\n2\n");
  }
  assert.equal(await setup.abandonTrial(target), true);
  assert.equal(await linked("current"), "0.1.0");
});

for (const platform of Object.keys(systems))
  test(`on ${platform} a new version that changed the data's format is not gone back from`, async (t) => {
    const { root, target, linked, trial, ranFor, updater } = await updated(t, platform);
    let format = "1/2/17";
    const said = t.mock.method(console, "error", () => {});
    const start = () => setup.abandonTrial({ ...target, dataFormat: async () => format });
    assert.equal(await start(), false);
    // Stopped in between: what the data was like before the trial is still known.
    updater("0.2.0").close({ asked: true });
    assert.equal(await start(), false);
    assert.equal(await linked("previous"), "0.1.0");
    assert.equal(said.mock.callCount(), 0);
    // It upgrades the data, then breaks off.
    format = "1/2/18";
    await ranFor(40_000);
    assert.equal(await start(), false);
    // Without the way back run.sh, the Windows keeper and systemd's rollback have none to go either.
    assert.equal(await linked("previous"), null);
    assert.equal(existsSync(trial), false);
    assert.match(said.mock.calls[0].arguments[0], /0\.2\.0 已经升级了数据格式，0\.1\.0 读不了/);
    for (let time = 0; time < 6; time += 1) assert.equal(await start(), false);
    assert.equal(await linked("current"), "0.2.0");
    assert.equal(existsSync(join(root, "rolled-back")), false);
    assert.equal(said.mock.callCount(), 1);
  });

test("a start that changed the data's format closes the way back at once", async (t) => {
  const { target, linked, trial } = await updated(t);
  const said = t.mock.method(console, "error", () => {});
  let format = async () => "1/2/17";
  const now = { ...target, dataFormat: () => format() };
  assert.equal(await setup.abandonTrial(now), false);
  await setup.checkDataFormat(now);
  assert.equal(await linked("previous"), "0.1.0");
  format = async () => "1/2/18";
  await setup.checkDataFormat(now);
  assert.equal(await linked("previous"), null);
  assert.equal(existsSync(trial), false);
  // Then the database is away, and the starts that fail for it cannot tell.
  format = () => Promise.reject(new Error("数据库连不上"));
  for (let time = 0; time < 6; time += 1) assert.equal(await setup.abandonTrial(now), false);
  assert.equal(await linked("current"), "0.2.0");
  assert.equal(said.mock.callCount(), 1);
  await setup.checkDataFormat(now);
});

test("data that cannot be read says nothing about the new version", async (t) => {
  const { target, linked, trial } = await updated(t);
  const said = t.mock.method(console, "error", () => {});
  const dataFormat = () => Promise.reject(new Error("数据库连不上"));
  for (let time = 0; time < 6; time += 1)
    assert.equal(await setup.abandonTrial({ ...target, dataFormat }), false);
  assert.equal(said.mock.callCount(), 6);
  assert.equal(existsSync(trial), false);
  assert.equal(await linked("previous"), "0.1.0");
});

test("the format of a server's data is read without touching it, also when it is too new", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "fa-format-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, "model-config.json"), "{}\n");
  const format = () => dataFormat(resolve("."), home);
  assert.equal(await format(), "/0/0");
  await writeFile(join(home, "data-version.json"), JSON.stringify({ formatVersion: 1 }));
  const workspace = join(home, "workspace");
  await withLocalIndex(workspace, async () => {});
  const index = await SqliteDatabase.open(localIndexPath(workspace));
  await index.execute("PRAGMA user_version = 99");
  await index.close();
  const projects = await SqliteDatabase.open(join(home, "runtime/project-data.sqlite"));
  await projects.execute("INSERT INTO project_data_migrations (version, applied_at) VALUES (999, '')");
  await projects.close();
  assert.equal(await format(), "1/99/999");
  assert.equal(await format(), "1/99/999");
  assert.deepEqual((await readdir(home)).sort(), [
    "data-version.json",
    "model-config.json",
    "runtime",
    "workspace"
  ]);
});

const onMac = { skip: process.platform !== "darwin" && "only launchd names itself in the environment" };

/** The same install with this build as its 0.2.0, and one start of that by launchd. */
async function installed(t, product, settings) {
  const made = await updated(t, "darwin", product);
  const { work, root, trial } = made;
  const app = join(root, "versions/0.2.0/app");
  await cp(resolve("dist"), join(app, "dist"), { recursive: true });
  for (const name of ["package.json", "node_modules", "scripts", "web", ".pi"])
    await symlink(resolve(name), join(app, name));
  const env = {
    ...process.env,
    XPC_SERVICE_NAME: `io.github.suntianc.${product.id}`,
    HOME: join(work, "user"),
    ...settings(join(work, "home"))
  };
  await mkdir(env.HOME);
  /** Resolves with whether the service came up, how it ended and what it complained of. */
  const run = async (signal, options = []) => {
    const child = spawn(process.execPath, [...options, join(app, product.entry), "serve"], {
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let errors = "";
    child.stderr.setEncoding("utf8").on("data", (text) => (errors += text));
    const ended = once(child, "close");
    const up = await new Promise((resolve) => {
      child.stdout
        .setEncoding("utf8")
        .on("data", (text) => /已启动|listening on/.test(text) && resolve(true));
      void ended.then(() => resolve(false));
    });
    // It takes signals a moment after saying so.
    if (up) setTimeout(() => child.kill(signal), 100);
    return { up, ended: await ended, errors };
  };
  /** As if it had run for a minute, which run.sh takes for a service that works. */
  const ranForAMinute = async () => {
    const text = await readFile(trial, "utf8");
    if (!text.startsWith("{")) return;
    const { startedAt, ...rest } = JSON.parse(text);
    await writeFile(trial, JSON.stringify({ ...rest, startedAt: startedAt - 60_000 }));
  };
  return { ...made, run, ranForAMinute };
}

test(
  "the installed service itself goes back when it keeps being cut off, and stays when it is stopped",
  onMac,
  async (t) => {
    const { work, root, linked, run, ranForAMinute } = await installed(t, QUEEN, (home) => ({
      FORMICAND_AGENT_HOME: home,
      FORMICAND_AGENT_SECRET_STORE: "file",
      FORMICAND_AGENT_MODEL_CATALOG_URL: "",
      FORMICAND_AGENT_RELEASES_URL: ""
    }));
    for (let time = 0; time < 5; time += 1) {
      const { up, ended } = await run("SIGTERM");
      assert.deepEqual({ up, ended }, { up: true, ended: [0, null] });
      await rm(join(work, "home/agent.sock"), { force: true });
    }
    assert.equal(await linked("current"), "0.2.0");
    for (let time = 0; time < 4; time += 1) {
      assert.equal((await run("SIGKILL")).up, true);
      await ranForAMinute();
    }
    assert.equal(await linked("current"), "0.2.0");
    const { up, ended } = await run("SIGKILL");
    assert.deepEqual({ up, ended }, { up: false, ended: [0, null] });
    assert.equal(await linked("current"), "0.1.0");
    assert.equal(await readFile(join(root, "rolled-back"), "utf8"), "0.2.0\n");
  }
);

/** The server edition, with a data home that the version before has served. */
async function installedServer(t) {
  const made = await installed(t, SERVER, (home) => ({
    FORMICAND_HOME: home,
    FORMICAND_MODEL_CATALOG_URL: "",
    FORMICAND_RELEASES_URL: "",
    FORMICAND_DISABLE_MAIN_GUARDIAN: "1"
  }));
  await mkdir(join(made.work, "home"));
  await writeFile(join(made.work, "home/model-config.json"), "{}\n");
  // Not on trial while it makes the data, which would close the way back.
  await rm(join(made.root, "previous"));
  assert.equal((await made.run("SIGTERM")).up, true);
  await pointVersion({ root: made.root, platform: process.platform }, "0.1.0", "previous");
  return made;
}

test("a server that cannot finish starting is gone back from at its fifth start", onMac, async (t) => {
  const { work, linked, run, ranForAMinute } = await installedServer(t);
  // The last thing a start does is to write down where it answers; here the disk is full.
  const full = join(work, "full.mjs");
  await writeFile(
    full,
    `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const { rename } = fs;
fs.rename = (from, to) =>
  String(to).endsWith("backend-instance.json") ? Promise.reject(new Error("ENOSPC")) : rename(from, to);
syncBuiltinESMExports();
`
  );
  for (let time = 0; time < 4; time += 1) {
    const { up, ended, errors } = await run("SIGTERM", ["--import", full]);
    assert.deepEqual({ up, ended }, { up: false, ended: [1, null] });
    assert.match(errors, /ENOSPC/);
    assert.equal(await linked("current"), "0.2.0");
    await ranForAMinute();
  }
  const { ended } = await run("SIGTERM", ["--import", full]);
  assert.deepEqual(ended, [0, null]);
  assert.equal(await linked("current"), "0.1.0");
});

test("a server that upgraded the project data stays on the version that can read it", onMac, async (t) => {
  const { work, trial, linked, run, ranForAMinute } = await installedServer(t);
  // What the version before left behind: the project data one step back.
  const database = await SqliteDatabase.open(join(work, "home/runtime/project-data.sqlite"));
  const [{ version }] = await database.query("SELECT MAX(version) AS version FROM project_data_migrations");
  await database.execute("UPDATE project_data_migrations SET version = ?", [version - 1]);
  await database.execute("ALTER TABLE project_data_development_merges DROP COLUMN changed_paths");
  await database.close();

  let said = "";
  for (let time = 0; time < 6; time += 1) {
    const { up, errors } = await run("SIGKILL");
    assert.equal(up, true, errors);
    said += errors;
    if (existsSync(trial)) await ranForAMinute();
  }
  assert.equal(await linked("current"), "0.2.0");
  assert.equal(await linked("previous"), null);
  assert.equal(said.match(/已经升级了数据格式/g).length, 1);
});
