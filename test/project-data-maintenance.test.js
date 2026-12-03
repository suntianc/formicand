import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, realpath, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { startDashboard } from "./dashboard-fixture.mjs";
import { backendPaths, readBackendInstance } from "../dist/src/dashboard/backend-instance.js";
import { ProjectDataRuntime } from "../dist/src/workspace/project-data-service.js";

const exec = promisify(execFile);
test("source maintenance selects the project config and restores its ledger into a fresh data root", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "formicand-data-maintenance-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const configPath = join(cwd, ".formicand", "config.json");
  await mkdir(dirname(configPath));
  await writeFile(configPath, "{}");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("FORMICAND_"))
  );
  const home = join(cwd, "home");
  const data = (args, selectedHome) =>
    exec(process.execPath, [resolve("scripts/project-data.mjs"), ...args], {
      cwd,
      env: { ...env, FORMICAND_HOME: selectedHome }
    }).then(({ stdout }) => JSON.parse(stdout));
  const paths = await data(["paths"], home);
  assert.equal(await realpath(paths.configPath), await realpath(configPath));
  const runtime = new ProjectDataRuntime({
    env: { FORMICAND_HOME: home },
    configPath,
    dataRoot: dirname(paths.globalIndex)
  });
  let requirement;
  try {
    const service = await runtime.service();
    await service.ensureProject({
      projectId: "fixture",
      projectName: "Project",
      projectDirectory: cwd,
      backendId: "backend"
    });
    requirement = await service.createRequirement("fixture", { title: "Retain this requirement" });
  } finally {
    await runtime.close();
  }
  const backup = join(cwd, "project backup.json");
  const taken = await data(["backup", "--to", backup], home);
  assert.equal(taken.engine, "sqlite");
  assert.ok(taken.counts.project_data_requirements >= 1);
  const target = join(cwd, "restored");
  const restored = await data(["restore", "--from", backup], target);
  assert.deepEqual(restored.counts, taken.counts);
  const other = new ProjectDataRuntime({
    env: { FORMICAND_HOME: target },
    configPath,
    dataRoot: join(target, "runtime")
  });
  try {
    const service = await other.service();
    const record = await service.getRequirement("fixture", requirement.requirementId);
    assert.equal(record.title, "Retain this requirement");
  } finally {
    await other.close();
  }
  for (const args of [["backup"], ["restore", "--from", "--wrong"], ["paths", "--extra"]])
    await assert.rejects(data(args, join(cwd, "unused")), /Usage/);
  assert.ok(!(await readdir(cwd)).includes("unused"));
});

test("maintenance on a secondary host directs backups and restores to the authority", async (t) => {
  const server = await startDashboard({ defaultProject: false });
  t.after(() => server.stop());
  const { value } = await readBackendInstance(backendPaths(server.env.FORMICAND_HOME));
  const root = await mkdtemp(join(tmpdir(), "formicand-secondary-maintenance-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "config.json");
  await writeFile(
    config,
    JSON.stringify({ projectData: { authority: { url: server.base, token: value.token } } })
  );
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("FORMICAND_"))),
    FORMICAND_HOME: root,
    FORMICAND_CONFIG: config
  };
  for (const [action, flag] of [
    ["backup", "--to"],
    ["restore", "--from"]
  ]) {
    await assert.rejects(
      exec(process.execPath, [resolve("scripts/project-data.mjs"), action, flag, join(root, "backup.json")], {
        env,
        cwd: root
      }),
      (error) => {
        assert.match(error.stderr, /权威服务所在后端/);
        assert.ok(!error.stderr.includes(value.token));
        return true;
      }
    );
  }
  assert.deepEqual(await readdir(root), ["config.json"]);
});
