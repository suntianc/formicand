import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, readFile, realpath, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
const require = createRequire(import.meta.url);
const {
  appBuild,
  connectBackend,
  backendEnvironment,
  instancePath,
  replaceOutdatedBackend
} = require("../desktop/backend.cjs");
const { desktopBackendEnvironment } = require("../desktop/backend-environment.cjs");
const { installedPaths, prepareInstalledData } = require("../scripts/data-home.cjs");

/** Create the empty configuration a fresh installation starts with. */
async function prepare(paths) {
  await prepareInstalledData(paths, "0.1.0");
  await writeFile(paths.configPath, "{}", { flag: "wx" }).catch(() => undefined);
}

test("the execution host keeps an explicit CAD runtime instead of replacing it with the bundle", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-backend-component-override-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const external = join(root, "external-python3");
  await writeFile(external, "explicit fixture");
  const paths = installedPaths(resolve("."), join(root, "data"), {});
  const previous = process.env.FORMICAND_CADQUERY_PYTHON;
  try {
    process.env.FORMICAND_CADQUERY_PYTHON = external;
    const env = await backendEnvironment(paths, {});
    assert.equal(env.FORMICAND_CADQUERY_PYTHON, external);
  } finally {
    if (previous === undefined) delete process.env.FORMICAND_CADQUERY_PYTHON;
    else process.env.FORMICAND_CADQUERY_PYTHON = previous;
  }
});

test(
  "a Finder-launched execution host resolves installed user tools without loading shell profiles",
  { skip: process.platform !== "darwin" && "Finder environment is specific to macOS" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "formicand-backend-path-"));
    t.after(async () => {
      await rm(root, { recursive: true, force: true });
    });
    const home = join(root, "home");
    const bin = join(home, ".local/bin");
    await mkdir(bin, { recursive: true });
    const paths = installedPaths(resolve("."), join(root, "data"), {});
    const previousPath = process.env.PATH;
    const previousHome = process.env.HOME;
    try {
      process.env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
      process.env.HOME = home;
      const env = await backendEnvironment(paths, {});
      assert.ok(env.PATH.startsWith(`${bin}:`), env.PATH);
      assert.ok(env.PATH.endsWith(":/usr/bin:/bin:/usr/sbin:/sbin"), env.PATH);
      assert.equal(env.PATH, desktopBackendEnvironment().PATH);
      assert.equal(env.ELECTRON_RUN_AS_NODE, "1");
      assert.equal(env.FORMICAND_HOME, paths.userData);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  }
);

test("native backend owns readiness, authenticates its API and shuts down", async () => {
  const root = await mkdtemp(join(tmpdir(), "formicand-backend-"));
  const paths = installedPaths(resolve("."), root, {});
  let backend;
  try {
    await prepare(paths);
    backend = await connectBackend(paths, {}, process.execPath);
    const request = async (path, body) => {
      const response = await fetch(`${backend.url}${path}`, {
        headers: { "x-formicand-token": backend.token, "content-type": "application/json" },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {})
      });
      assert.ok(response.ok, `HTTP ${response.status}: ${path}`);
      return response.json();
    };
    assert.equal(backend.url, `http://127.0.0.1:${backend.port}`);
    assert.equal((await fetch(`${backend.url}/api/tasks`)).status, 401);
    await request("/api/tasks", { taskId: "native-task", goal: "native backend auth" });
    const created = await request("/api/tasks/native-task");
    assert.equal(created.task.taskId, "native-task");
    // The backend names the build it runs; the same App finds it current, another build outdated.
    const own = await appBuild(resolve("."));
    assert.ok(own, "build:runtime names the build in dist/src/build.json");
    assert.equal(backend.outdated, false);
    const record = JSON.parse(await readFile(instancePath(paths), "utf8"));
    assert.equal(record.build, own);
    assert.equal(record.codeRoot, await realpath(resolve(".")));
    assert.equal((await connectBackend(paths, {}, process.execPath)).outdated, false);
    await writeFile(instancePath(paths), JSON.stringify({ ...record, build: "an-older-build" }));
    const reused = await connectBackend(paths, {}, process.execPath);
    assert.equal(reused.backendId, backend.backendId);
    assert.equal(reused.outdated, true);
    const { build: _dropped, ...unnamed } = record;
    await writeFile(instancePath(paths), JSON.stringify(unnamed));
    assert.equal((await connectBackend(paths, {}, process.execPath)).outdated, true);
    // A running task keeps the outdated backend serving; an idle one is stopped and replaced.
    const warnings = [];
    const busy = await replaceOutdatedBackend(reused, {
      reconnect: () => assert.fail("a busy backend is not replaced"),
      fetchImpl: async () =>
        Response.json({ tasks: [{ taskId: "busy", status: "running" }], turnActive: false }),
      warn: (...line) => warnings.push(line.join(" "))
    });
    assert.equal(busy, reused);
    assert.match(warnings[0], /仍有任务正在运行/);
    // Another installation's backend is only offered a restart, never stopped unasked.
    await writeFile(
      instancePath(paths),
      JSON.stringify({ ...unnamed, codeRoot: join(root, "another-install") })
    );
    const foreign = await connectBackend(paths, {}, process.execPath);
    assert.equal(foreign.outdated, true);
    assert.equal(foreign.otherInstall, true);
    assert.equal(
      await replaceOutdatedBackend(foreign, {
        reconnect: () => assert.fail("another installation's backend is not replaced"),
        warn: (...line) => warnings.push(line.join(" "))
      }),
      foreign
    );
    // The server edition's service starts it again whenever it stops, so the App does not share the data home with it.
    await writeFile(
      instancePath(paths),
      JSON.stringify({ ...record, codeRoot: join(root, ".local/share/formicand-server/versions/0.2.0/app") })
    );
    await assert.rejects(connectBackend(paths, {}, process.execPath), { code: "server_edition" });
    await writeFile(instancePath(paths), JSON.stringify(unnamed));
    // A stop that does not finish does not fail the launch: whatever still serves is attached.
    const unstopped = await replaceOutdatedBackend(reused, {
      stop: async () => {
        throw new Error("本地服务未完成停止，请重试或检查服务状态");
      },
      reconnect: () => connectBackend(paths, {}, process.execPath),
      warn: (...line) => warnings.push(line.join(" "))
    });
    assert.equal(unstopped.pid, reused.pid);
    assert.equal(unstopped.outdated, true);
    assert.match(warnings.at(-1), /没有停下/);
    const outdatedOrigin = reused.url;
    const replaced = await replaceOutdatedBackend(reused, {
      reconnect: () => connectBackend(paths, {}, process.execPath)
    });
    assert.notEqual(replaced.pid, reused.pid);
    assert.equal(replaced.outdated, false);
    assert.equal(JSON.parse(await readFile(instancePath(paths), "utf8")).build, own);
    await assert.rejects(fetch(`${outdatedOrigin}/api/tasks`));
    backend = replaced;
    const origin = backend.url;
    assert.equal((await backend.stop()).state, "stopped");
    backend = undefined;
    await assert.rejects(fetch(`${origin}/api/tasks`));
  } finally {
    await backend?.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("an unavailable native runtime reports startup failure without hanging shutdown", async () => {
  const root = await mkdtemp(join(tmpdir(), "formicand-runtime-missing-"));
  try {
    const paths = installedPaths(resolve("."), root, {});
    await prepare(paths);
    await assert.rejects(
      connectBackend(paths, {}, join(root, "not-an-executable")),
      /未能启动|启动失败|无法启动/u
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
