import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { QUEEN } from "../dist/agent/product.js";
import * as setup from "../dist/src/kit/install/setup.js";
import { Updater } from "../dist/src/kit/install/updater.js";
import { pointVersion } from "../dist/src/kit/install/versions.js";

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
async function updated(t, platform = "linux") {
  const work = await mkdtemp(join(process.platform === "win32" ? tmpdir() : "/tmp", "fa-trial-"));
  t.after(() => rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const root = join(work, "install");
  for (const version of ["0.1.0", "0.2.0"]) {
    await mkdir(join(root, "versions", version, "app/dist/agent"), { recursive: true });
    for (const name of ["dist/agent/cli.js", "formicand-keeper.exe"])
      await writeFile(join(root, "versions", version, "app", name), "");
  }
  await pointVersion({ root, platform }, "0.1.0", "previous");
  await pointVersion({ root, platform }, "0.2.0");
  const target = {
    product: QUEEN,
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
      product: QUEEN,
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
    t.after(() => made.close());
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
    updater("0.2.0").close();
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
  updater("0.2.0").close();
  assert.equal(await failures(), 0);
  assert.equal(await linked("current"), "0.2.0");
  assert.equal(await linked("previous"), "0.1.0");

  // Failures on either side of a stop still add up.
  await starts(3, () => ranFor(40_000));
  updater("0.2.0").close();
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

test(
  "the installed service itself goes back when it keeps being cut off, and stays when it is stopped",
  { skip: process.platform !== "darwin" && "only launchd names itself in the environment" },
  async (t) => {
    const { work, root, linked, trial } = await updated(t, "darwin");
    const app = join(root, "versions/0.2.0/app");
    await cp(resolve("dist"), join(app, "dist"), { recursive: true });
    for (const name of ["package.json", "node_modules"]) await symlink(resolve(name), join(app, name));
    const env = {
      ...process.env,
      ...systems.darwin.env,
      HOME: join(work, "user"),
      FORMICAND_AGENT_HOME: join(work, "home"),
      FORMICAND_AGENT_SECRET_STORE: "file",
      FORMICAND_AGENT_MODEL_CATALOG_URL: "",
      FORMICAND_AGENT_RELEASES_URL: ""
    };
    await mkdir(env.HOME);
    /** One start by launchd: resolves with whether the service came up, and how it ended. */
    const run = async (signal) => {
      const child = spawn(process.execPath, [join(app, "dist/agent/cli.js"), "serve"], {
        env,
        stdio: ["ignore", "pipe", "inherit"]
      });
      const ended = once(child, "exit");
      const up = await new Promise((resolve) => {
        child.stdout.setEncoding("utf8").on("data", (text) => text.includes("已启动") && resolve(true));
        void ended.then(() => resolve(false));
      });
      // It takes signals a moment after saying so.
      if (up) setTimeout(() => child.kill(signal), 100);
      return { up, ended: await ended };
    };
    for (let time = 0; time < 5; time += 1) {
      assert.deepEqual(await run("SIGTERM"), { up: true, ended: [0, null] });
      await rm(join(work, "home/agent.sock"), { force: true });
    }
    assert.equal(await linked("current"), "0.2.0");
    for (let time = 0; time < 4; time += 1) {
      assert.equal((await run("SIGKILL")).up, true);
      // As if it had run for a minute, which run.sh takes for a service that works.
      const text = await readFile(trial, "utf8");
      if (text.startsWith("{")) {
        const { startedAt, ...rest } = JSON.parse(text);
        await writeFile(trial, JSON.stringify({ ...rest, startedAt: startedAt - 60_000 }));
      }
    }
    assert.equal(await linked("current"), "0.2.0");
    assert.deepEqual(await run("SIGKILL"), { up: false, ended: [0, null] });
    assert.equal(await linked("current"), "0.1.0");
    assert.equal(await readFile(join(root, "rolled-back"), "utf8"), "0.2.0\n");
  }
);
