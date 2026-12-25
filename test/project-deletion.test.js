import { deferCleanup } from "./fixtures/cleanup.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createProjectDeletion } from "../dist/src/dashboard/project-deletion.js";
import { createWorkspaceDirectory } from "../dist/src/dashboard/workspace-directory.js";
import { ProjectDataRuntime } from "../dist/src/workspace/project-data-service.js";
import { DeliveryOutbox } from "../dist/src/workspace/delivery-outbox.js";
import { removeDevelopmentSites } from "../dist/src/workspace/development-cleanup.js";
import { RemoteProjectDataService } from "../dist/src/workspace/project-data-remote.js";
import { backendPaths, readBackendInstance } from "../dist/src/dashboard/backend-instance.js";
import { startProjectDataDashboard } from "./p3-storage-fixture.mjs";

/**
 * Deleting a project removes what the app keeps for it — conversations, its
 * development checkouts and `formicand/` branches, memory, pending deliveries
 * and this backend's share of the ledger — and never the user's folder or
 * another project's checkouts.
 */

const BACKEND = "backend_local";
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const exists = (path) =>
  access(path).then(
    () => true,
    () => false
  );

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "formicand-project-deletion-"));
  deferCleanup(t, () => rm(root, { recursive: true, force: true }));
  const runtimeRoot = join(root, "runtime");
  const storageRoot = join(root, "workspace");
  const developmentRoot = join(runtimeRoot, "development-workspaces");
  const deliveryRoot = join(runtimeRoot, "delivery-sync");
  const repository = join(root, "repo");
  await mkdir(repository, { recursive: true });
  git(repository, "init", "-q", "-b", "main");
  git(repository, "config", "user.email", "test@example.invalid");
  git(repository, "config", "user.name", "Test");
  await writeFile(join(repository, "user-file.txt"), "mine\n");
  git(repository, "add", ".");
  git(repository, "commit", "-q", "-m", "init");
  git(repository, "branch", "feature/user-branch");

  const directory = createWorkspaceDirectory(
    storageRoot,
    join(runtimeRoot, "workspaces.json"),
    () => "fixture"
  );
  const projectData = new ProjectDataRuntime({
    config: { sqlite: { path: join(runtimeRoot, "project-data.sqlite") } },
    env: {},
    configPath: join(root, "config.json"),
    dataRoot: runtimeRoot
  });
  deferCleanup(t, () => projectData.close());
  const cancelled = [];
  const withdrawn = [];
  const forgotten = [];
  const deleteProject = createProjectDeletion({
    workspaces: directory,
    runs: {
      cancelTask: async (taskId) => {
        cancelled.push(taskId);
        const { store } = await directory.locateTask(taskId);
        await store.transitionTask(taskId, "cancelled");
      },
      withIdleProjectTasks: (_ids, action) => action()
    },
    mainCapacity: {
      cancelProject: async (projectId) => {
        withdrawn.push(projectId);
        return false;
      }
    },
    forgetJobs: async (projectId) => {
      forgotten.push(projectId);
    },
    projectData,
    backendId: BACKEND,
    storageRoot,
    home: root,
    developmentRoot,
    deliveryRoot
  });
  return {
    root,
    storageRoot,
    developmentRoot,
    deliveryRoot,
    repository,
    directory,
    projectData,
    deleteProject,
    cancelled,
    withdrawn,
    forgotten
  };
}

/** A development of the project with its own checkout and one work item's checkout. */
async function develop(f, projectId, taskId) {
  const service = await f.projectData.service();
  const requirement = await service.createRequirement(projectId, { title: "提醒", summary: "到期提醒" });
  const head = git(f.repository, "rev-parse", "HEAD");
  const development = await service.createDevelopment(projectId, {
    requirementId: requirement.requirementId,
    goal: "做提醒",
    completionCriteria: ["测试通过"],
    baseline: { branch: "main", commit: head }
  });
  const checkout = join(f.developmentRoot, development.developmentId);
  const branch = `formicand/development/${development.developmentId}`;
  git(f.repository, "worktree", "add", "-q", "-b", branch, checkout, head);
  await service.recordDevelopmentWorkspace(projectId, development.developmentId, {
    workspaceId: `workspace_${development.developmentId}`,
    backendId: BACKEND,
    directory: checkout,
    branch,
    baseCommit: head,
    state: "ready"
  });
  const callId = `call-${crypto.randomUUID()}`;
  const workItem = join(f.developmentRoot, "work-items", callId);
  git(f.repository, "worktree", "add", "-q", "-b", `formicand/work/${callId}`, workItem, head);
  // The conversation that dispatched it keeps the work item's Pi session.
  await mkdir(join(f.storageRoot, taskId, "sessions", "subagent_1", "pi", callId), { recursive: true });
  return { development, checkout, branch, callId, workItem };
}

test("deleting a project removes its app data, checkouts and branches but not the user's folder", async (t) => {
  const f = await fixture(t);
  const project = await f.directory.createProject({ projectName: "Doomed", projectDirectory: f.repository });
  await f.directory.createProjectTask("doomed-task", project.projectId, { goal: "work" });
  await f.directory.createProjectTask("idle-task", project.projectId, { goal: "done" });
  const { store } = await f.directory.locateTask("idle-task");
  await store.transitionTask("idle-task", "running");
  await store.transitionTask("idle-task", "completed");
  await store.transitionTask("doomed-task", "running");
  const service = await f.projectData.service();
  await service.ensureProject({
    projectId: project.projectId,
    projectName: project.projectName,
    projectDirectory: f.repository,
    backendId: BACKEND
  });
  const work = await develop(f, project.projectId, "doomed-task");

  // Another project's work item in the same checkout root stays.
  const strangerCall = `call-${crypto.randomUUID()}`;
  const stranger = join(f.developmentRoot, "work-items", strangerCall);
  git(f.repository, "worktree", "add", "-q", "-b", `formicand/work/${strangerCall}`, stranger, "HEAD");
  // A record naming that checkout (or the user's folder) does not widen what is removed.
  const misleading = await develop(f, project.projectId, "doomed-task");
  await service.recordDevelopmentWorkspace(project.projectId, misleading.development.developmentId, {
    workspaceId: `workspace_${misleading.development.developmentId}`,
    backendId: BACKEND,
    directory: stranger,
    branch: `formicand/work/${strangerCall}`,
    baseCommit: git(f.repository, "rev-parse", "HEAD"),
    state: "ready"
  });
  // A ticket's own checkout of the development goes with it.
  const ticket = join(f.developmentRoot, "work-items", `main-${work.development.developmentId}-01`);
  git(
    f.repository,
    "worktree",
    "add",
    "-q",
    "-b",
    `formicand/work/main-${work.development.developmentId}-01`,
    ticket,
    "HEAD"
  );
  // The user has one development branch checked out in their own folder: it stays.
  git(f.repository, "worktree", "remove", "--force", misleading.checkout);
  git(f.repository, "checkout", "-q", misleading.branch);

  const memory = join(f.root, "memory", "projects", project.projectId);
  await mkdir(memory, { recursive: true });
  await writeFile(join(memory, "note.md"), "remember");
  await new DeliveryOutbox(f.deliveryRoot).put({
    projectId: project.projectId,
    mergeId: "merge_pending",
    developmentId: work.development.developmentId,
    requirementId: work.development.requirementId,
    candidateCommit: "b".repeat(40),
    mergedCommit: "a".repeat(40),
    targetBranch: "main",
    mergedAt: new Date().toISOString(),
    publishedAt: new Date().toISOString()
  });
  assert.equal((await new DeliveryOutbox(f.deliveryRoot).list(project.projectId)).length, 1);

  const result = await f.deleteProject(project.projectId);

  // Only the conversation that could still be working was closed first.
  assert.deepEqual(f.cancelled, ["doomed-task"]);
  // Nothing for it stays in line for a slot.
  assert.deepEqual(f.withdrawn, [project.projectId]);
  assert.deepEqual(f.forgotten, [project.projectId]);
  assert.deepEqual([...result.taskIds].sort(), ["doomed-task", "idle-task"]);
  assert.deepEqual((await f.directory.globalTaskPayload()).projects, []);
  assert.equal(await exists(join(f.storageRoot, "doomed-task")), false);
  assert.equal(await exists(memory), false);
  assert.deepEqual(await new DeliveryOutbox(f.deliveryRoot).list(project.projectId), []);

  // The checkouts and their branches are gone, and the repository forgets them.
  assert.equal(await exists(work.checkout), false);
  assert.equal(await exists(work.workItem), false);
  const branches = git(f.repository, "branch", "--format=%(refname:short)").split("\n");
  assert.equal(branches.includes(work.branch), false);
  assert.equal(branches.includes(`formicand/work/${work.callId}`), false);
  const worktrees = git(f.repository, "worktree", "list", "--porcelain");
  assert.equal(worktrees.includes(work.development.developmentId), false);
  assert.equal(worktrees.includes(work.callId), false);

  assert.equal(await exists(ticket), false);
  assert.equal(branches.includes(`formicand/work/main-${work.development.developmentId}-01`), false);

  // The user's folder, their branches, the branch they have checked out and an unrelated checkout stay.
  assert.equal(await readFile(join(f.repository, "user-file.txt"), "utf8"), "mine\n");
  assert.ok(branches.includes("main") && branches.includes("feature/user-branch"));
  assert.ok(branches.includes(misleading.branch));
  assert.ok(branches.includes(`formicand/work/${strangerCall}`));
  assert.equal(await exists(stranger), true);

  // No other backend used the project, so its ledger is gone.
  assert.deepEqual(
    (await service.projects()).map((entry) => entry.projectId),
    []
  );
});

test("an interrupted Direct transfer is deleted only once confirmed, and the shared project can be rejoined", async (t) => {
  const f = await fixture(t);
  const input = { projectName: "Shared draft", projectDirectory: f.repository };
  const { projectId } = await f.directory.createProject(input);
  const service = await f.projectData.service();
  for (const backendId of [BACKEND, "backend_other"])
    await service.ensureProject({ ...input, projectId, backendId });
  const { requirementId } = await service.createRequirement(projectId, { title: "共享", summary: "留着" });
  const commit = git(f.repository, "rev-parse", "HEAD");
  const { developmentId } = await service.createDevelopment(projectId, {
    requirementId,
    goal: "调整",
    completionCriteria: ["测试通过"],
    baseline: { branch: "main", commit }
  });
  const directory = join(f.developmentRoot, developmentId);
  const branch = "formicand/development/" + developmentId;
  git(f.repository, "worktree", "add", "-q", "-b", branch, directory);
  await writeFile(join(directory, "draft"), "unique");
  await service.recordDevelopmentWorkspace(projectId, developmentId, {
    workspaceId: "workspace_local",
    backendId: BACKEND,
    directory,
    branch,
    baseCommit: commit,
    state: "failed",
    error: "Direct 移交未完成"
  });
  await assert.rejects(f.deleteProject(projectId), { code: "direct_changes" });
  assert.equal(await readFile(join(directory, "draft"), "utf8"), "unique");
  assert.equal((await f.directory.listProjects()).length, 1);
  await f.deleteProject(projectId, "discard");
  assert.equal(await exists(directory), false);
  await f.directory.createProject({ ...input, projectId });
  await service.ensureProject({ ...input, projectId, backendId: BACKEND });
  git(f.repository, "worktree", "add", "-q", "-b", branch, directory);
  await f.deleteProject(projectId, "discard");
  assert.equal(await exists(directory), false);
});

test("a project another backend still uses keeps its ledger; only this backend lets go", async (t) => {
  const f = await fixture(t);
  const project = await f.directory.createProject({ projectName: "Shared", projectDirectory: f.repository });
  const service = await f.projectData.service();
  for (const backendId of [BACKEND, "backend_other"])
    await service.ensureProject({
      projectId: project.projectId,
      projectName: project.projectName,
      projectDirectory: f.repository,
      backendId
    });
  const requirement = await service.createRequirement(project.projectId, { title: "共享", summary: "留着" });
  // Each backend has a conversation and a checkout of the same development.
  const sessions = {};
  for (const backendId of [BACKEND, "backend_other"])
    sessions[backendId] = await service.createMainSession(project.projectId, {
      backendId,
      taskId: `task-${backendId}`,
      requirementId: requirement.requirementId
    });
  await service.recordMainSessionRun(project.projectId, sessions[BACKEND].session.sessionId, {
    runId: "run-local",
    taskId: `task-${BACKEND}`
  });
  const development = await service.createDevelopment(project.projectId, {
    requirementId: requirement.requirementId,
    goal: "共享开发",
    completionCriteria: ["测试通过"],
    baseline: { branch: "main", commit: git(f.repository, "rev-parse", "HEAD") },
    sessionId: sessions[BACKEND].session.sessionId,
    taskId: `task-${BACKEND}`
  });
  assert.equal(development.sessionId, sessions[BACKEND].session.sessionId);
  for (const backendId of [BACKEND, "backend_other"])
    await service.recordDevelopmentWorkspace(project.projectId, development.developmentId, {
      workspaceId: `workspace_${backendId}`,
      backendId,
      directory: join(f.root, backendId),
      branch: `formicand/development/${development.developmentId}`,
      baseCommit: development.baseline.commit,
      state: "ready"
    });

  await f.deleteProject(project.projectId);

  assert.deepEqual(
    (await service.projects()).map((entry) => entry.projectId),
    [project.projectId]
  );
  assert.equal((await service.getRequirement(project.projectId, requirement.requirementId)).title, "共享");
  // What named this backend's deleted conversation and checkout goes with it.
  assert.deepEqual(
    (await service.listMainSessions(project.projectId)).map((entry) => entry.session.sessionId),
    [sessions.backend_other.session.sessionId]
  );
  const kept = await service.getDevelopment(project.projectId, development.developmentId, BACKEND);
  assert.equal(kept.workspace, undefined);
  assert.equal(kept.sessionId, undefined, "the development no longer names the deleted conversation");
  assert.equal(
    (await service.getDevelopment(project.projectId, development.developmentId, "backend_other")).workspace
      ?.workspaceId,
    "workspace_backend_other"
  );
  // The last backend to let go deletes it.
  assert.deepEqual(await service.releaseProject(project.projectId, "backend_other"), { deleted: true });
  assert.deepEqual(await service.projects(), []);
});

test("a project that never used the ledger is deleted without one", async (t) => {
  const f = await fixture(t);
  const project = await f.directory.createProject({ projectName: "Plain", projectDirectory: f.repository });
  await f.directory.createProjectTask("plain-task", project.projectId, { goal: "chat" });
  await f.deleteProject(project.projectId);
  assert.deepEqual((await f.directory.globalTaskPayload()).projects, []);
  assert.equal(await exists(join(f.storageRoot, "plain-task")), false);
});

test("the project routes archive and delete, and a remote backend lets go of the shared ledger", async (t) => {
  const dashboard = await startProjectDataDashboard(t, "sqlite");
  const repository = join(dashboard.root, "repository");
  await mkdir(repository, { recursive: true });
  const created = await dashboard.request("/api/projects", {
    projectName: "接口项目",
    projectDirectory: repository
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { projectId } = created.body.project;
  const path = `/api/projects/${encodeURIComponent(projectId)}`;
  const listed = async () =>
    (await dashboard.request("/api/tasks", undefined, "GET")).body.projects.map((p) => p.projectId);

  const archived = await dashboard.request(`${path}/archive`, {});
  assert.deepEqual(archived, { status: 200, body: { projectId, archived: true } });
  assert.deepEqual(await listed(), []);
  const restored = await dashboard.request("/api/projects", {
    projectName: "接口项目",
    projectDirectory: repository
  });
  assert.equal(restored.body.project.projectId, projectId);

  // Both this backend and a remote one use the project's ledger.
  assert.equal((await dashboard.request(`${path}/ledger`, undefined, "GET")).status, 200);
  const instance = await readBackendInstance(backendPaths(join(dashboard.root, "home")));
  const remote = await RemoteProjectDataService.open({
    url: dashboard.base,
    token: instance.value.token,
    backendId: "backend_remote",
    source: "project-deletion-test"
  });
  deferCleanup(t, () => remote.close());
  await remote.ensureProject({
    projectId,
    projectName: "接口项目",
    projectDirectory: join(dashboard.root, "elsewhere"),
    backendId: "backend_remote"
  });

  assert.deepEqual(await dashboard.request(path, undefined, "DELETE"), {
    status: 200,
    body: { projectId, deleted: true }
  });
  assert.deepEqual(await listed(), []);
  assert.equal(await exists(repository), true);
  assert.deepEqual(
    (await remote.projects()).map((entry) => entry.projectId),
    [projectId]
  );
  // Over HTTP only a declared remote backend can let go.
  assert.equal((await dashboard.request("/api/project-data/bindings", { projectId }, "DELETE")).status, 400);
  assert.deepEqual(await remote.releaseProject(projectId, "backend_remote"), { deleted: true });
  assert.deepEqual(await remote.projects(), []);
  assert.equal((await dashboard.request(path, undefined, "DELETE")).status, 404);
});

test("checkouts of a folder that is no longer a repository are still removed", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-site-cleanup-"));
  deferCleanup(t, () => rm(root, { recursive: true, force: true }));
  const site = join(root, "development-workspaces", "development_gone");
  await mkdir(site, { recursive: true });
  await writeFile(join(site, "file.txt"), "left over");
  await mkdir(join(root, "not-a-repository"));
  for (const repository of [join(root, "not-a-repository"), join(root, "missing")]) {
    await mkdir(site, { recursive: true });
    await removeDevelopmentSites(repository, {
      directories: [site],
      branches: ["formicand/development/gone"]
    });
    assert.equal(await exists(site), false);
  }
});
