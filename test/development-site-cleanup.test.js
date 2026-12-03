import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import { deferCleanup } from "./fixtures/cleanup.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { startDashboard } from "./dashboard-fixture.mjs";
import { ProjectDataRuntime } from "../dist/src/workspace/project-data-service.js";
import { backendPaths, readBackendInstance } from "../dist/src/dashboard/backend-instance.js";
import { createProjectDevelopmentService } from "../dist/src/dashboard/project-development-service.js";
import { prepareWorkItemSite } from "../dist/src/workspace/work-item-workspace.js";

/**
 * A merged or withdrawn development's checkouts and branches are deleted; a
 * paused one keeps them. Everything here is a real repository with real
 * `git worktree` checkouts.
 */
const run = promisify(execFile);
const git = (cwd, args) =>
  run("git", ["-C", cwd, ...args], { maxBuffer: 8 * 1024 * 1024 }).then((result) => result.stdout.trim());

const client = (dashboard) => async (path, body) => {
  const response = await fixtureFetch(`${dashboard.base}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, body: await response.json() };
};

const projectPath = (projectId, suffix) => `/api/projects/${encodeURIComponent(projectId)}${suffix}`;

async function makeRepository(directory) {
  await mkdir(directory, { recursive: true });
  await git(directory, ["init", "-b", "main"]);
  await git(directory, ["config", "user.email", "fixture@example.test"]);
  await git(directory, ["config", "user.name", "Fixture"]);
  await writeFile(join(directory, "baseline.txt"), "baseline\n");
  await git(directory, ["add", "."]);
  await git(directory, ["commit", "-m", "baseline"]);
  return directory;
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

const branches = async (repository) =>
  (await git(repository, ["for-each-ref", "--format=%(refname:short)", "refs/heads/formicand/"]))
    .split("\n")
    .filter(Boolean)
    .sort();

async function servingInstance(root) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const instance = await readBackendInstance(backendPaths(join(root, "home")));
    if (instance.value?.token && instance.value.backendId) return instance.value;
    await delay(25);
  }
  assert.fail("the backend did not publish its local credential");
}

/** A dashboard, a project on a real repository and this backend's own development service. */
async function fixture(t, items = {}) {
  const root = await mkdtemp(join(tmpdir(), "formicand-site-cleanup-"));
  const repository = await makeRepository(join(root, "repository"));
  const dashboard = await startDashboard({ defaultProject: false });
  deferCleanup(t, async () => {
    await dashboard.stop();
    await rm(root, { recursive: true, force: true });
  });
  const request = client(dashboard);
  const project = (await request("/api/projects", { projectName: "清理项目", projectDirectory: repository }))
    .body.project;
  const instance = await servingInstance(dashboard.root);
  const info = (await request("/api/project-data")).body;
  const runtime = new ProjectDataRuntime({
    config: { sqlite: { path: info.target } },
    configPath: join(dashboard.root, "config.json"),
    dataRoot: dashboard.root,
    env: {}
  });
  deferCleanup(t, () => runtime.close());
  const gateway = await runtime.service();
  const local = {
    projectId: project.projectId,
    projectName: project.projectName,
    projectDirectory: repository
  };
  const developmentRoot = join(dashboard.root, "development-workspaces");
  const service = createProjectDevelopmentService({
    runtime: { service: async () => gateway },
    backendId: instance.backendId,
    developmentRoot,
    deliveryRoot: join(dashboard.root, "delivery-sync"),
    project: async (projectId) => (projectId === project.projectId ? local : undefined),
    taskProject: async () => local,
    workItems: async (taskId) => items[taskId] ?? []
  });
  deferCleanup(t, () => service.developmentSitesIdle());
  const requirement = async (title) =>
    (await request(projectPath(project.projectId, "/ledger"), { action: "create", title, summary: title }))
      .body.requirement;
  const develop = async (taskId, title) =>
    service.createForTask(taskId, {
      requirementId: (await requirement(title)).requirementId,
      request: title,
      goal: title,
      completionCriteria: [`${title}完成`],
      route: "quick"
    });
  const workItem = async (development, name) => {
    const site = {
      developmentDirectory: development.workspace.directory,
      directory: join(developmentRoot, "work-items", name),
      branch: `formicand/work/${name}`
    };
    await prepareWorkItemSite(site);
    return site.directory;
  };
  return { dashboard, request, repository, project, gateway, service, develop, workItem, developmentRoot };
}

test(
  "a withdrawn development's checkouts and branches go once its work items finish; a paused one keeps them",
  { timeout: 120_000 },
  async (t) => {
    const items = {};
    const { repository, project, service, develop, workItem, developmentRoot } = await fixture(t, items);
    const dropped = await develop("task-dropped", "不做的功能");
    const paused = await develop("task-paused", "以后再做的功能");
    const droppedItem = await workItem(dropped, "call-dropped");
    const droppedTicket = await workItem(dropped, `main-${dropped.developmentId}-T1`);
    const pausedItem = await workItem(paused, "call-paused");
    await writeFile(join(droppedItem, "draft.txt"), "draft\n");
    await git(droppedItem, ["add", "."]);
    await git(droppedItem, ["commit", "-m", "draft"]);
    items["task-dropped"] = [
      { callId: "call-dropped", developmentId: dropped.developmentId, finished: false }
    ];
    items["task-paused"] = [{ callId: "call-paused", developmentId: paused.developmentId, finished: true }];
    // Left by a checkout deleted earlier, and one the user checked out themselves.
    await git(repository, ["branch", "formicand/work/call-gone", "main"]);
    const userCopy = join(developmentRoot, "..", "user-copy");
    await git(repository, ["worktree", "add", "-b", "formicand/work/call-user", userCopy, "main"]);
    const head = await git(repository, ["rev-parse", "HEAD"]);

    await service.update(project.projectId, paused.developmentId, {
      expectedRevision: paused.revision,
      status: "paused",
      reason: "下周再说"
    });
    await service.update(project.projectId, dropped.developmentId, {
      expectedRevision: dropped.revision,
      status: "withdrawn",
      reason: "客户不要了"
    });
    await service.developmentSitesIdle();
    // A work item may still run in the withdrawn checkout: nothing of it goes yet.
    assert.equal(await exists(dropped.workspace.directory), true);
    assert.equal(await exists(droppedItem), true);
    assert.equal((await service.get(project.projectId, dropped.developmentId)).workspace.state, "ready");
    assert.equal((await branches(repository)).includes("formicand/work/call-gone"), false);

    items["task-dropped"][0].finished = true;
    service.cleanDevelopmentSites([project.projectId]);
    await service.developmentSitesIdle();
    for (const directory of [dropped.workspace.directory, droppedItem, droppedTicket])
      assert.equal(await exists(directory), false, directory);
    assert.equal((await service.get(project.projectId, dropped.developmentId)).workspace.state, "removed");
    assert.deepEqual(
      await branches(repository),
      [
        `formicand/development/${paused.developmentId}`,
        "formicand/work/call-paused",
        "formicand/work/call-user"
      ].sort()
    );
    for (const directory of [paused.workspace.directory, pausedItem, userCopy])
      assert.equal(await exists(directory), true, directory);
    assert.equal(await git(repository, ["rev-parse", "HEAD"]), head);
    assert.equal(await git(repository, ["status", "--porcelain"]), "");

    // A closed development's checkout is not built again.
    await assert.rejects(service.ensureWorkspace(project.projectId, dropped.developmentId), {
      code: "development_closed"
    });
  }
);

test(
  "a development closed while the backend was not removing it is cleaned up at the next start",
  { timeout: 120_000 },
  async (t) => {
    const { dashboard, repository, project, gateway, service, develop } = await fixture(t);
    const development = await develop("task-old", "早就撤回的功能");
    const interrupted = await develop("task-cut", "删到一半的功能");
    // Recorded without this backend's service, as an older version did.
    for (const [record, reason] of [
      [development, "早就不要了"],
      [interrupted, "也不要了"]
    ])
      await gateway.updateDevelopment(project.projectId, record.developmentId, {
        expectedRevision: record.revision,
        status: "withdrawn",
        reason
      });
    // A pass that recorded the removal but was stopped before deleting anything.
    await gateway.recordDevelopmentWorkspace(project.projectId, interrupted.developmentId, {
      ...interrupted.workspace,
      state: "removed"
    });
    assert.equal(await exists(development.workspace.directory), true);

    await dashboard.restart();
    const gone = async () =>
      !(await exists(development.workspace.directory)) &&
      !(await exists(interrupted.workspace.directory)) &&
      (await branches(repository)).length === 0;
    for (let attempt = 0; attempt < 400 && !(await gone()); attempt += 1) await delay(25);
    assert.equal(await gone(), true);
    for (const record of [development, interrupted])
      assert.equal((await service.get(project.projectId, record.developmentId)).workspace.state, "removed");
    assert.deepEqual(await branches(repository), []);
  }
);
