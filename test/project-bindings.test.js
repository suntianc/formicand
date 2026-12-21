import assert from "node:assert/strict";
import { createServer, request as forward } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { ProjectCatalog } from "../dist/src/workspace/project-catalog.js";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";
import { fixtureBackend } from "./fixtures/backend-credentials.mjs";
import { deferCleanup } from "./fixtures/cleanup.mjs";
import { listenOnFixtureHttpPort } from "./fixtures/http-server.mjs";
import { startProjectDataDashboard } from "./p3-storage-fixture.mjs";

async function project(f, name, directory, extra = {}) {
  await mkdir(directory, { recursive: true });
  const result = await f.request("/api/projects", {
    projectName: name,
    projectDirectory: directory,
    ...extra
  });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  return result.body.project;
}

test("a published catalog move is recoverable before any other project uses the old directory", async (t) => {
  const f = await startProjectDataDashboard(t, "sqlite");
  const original = await project(f, "历史项目", join(f.root, "x"));
  for (const path of ["y", "z"]) {
    const projectDirectory = join(f.root, path);
    await mkdir(projectDirectory);
    await new ProjectCatalog(f.workspaceRoot).update(
      original.projectId,
      { projectDirectory },
      (_a, _b, commit) => commit()
    );
    assert.equal((await f.request("/api/events/snapshot", undefined, "GET")).status, 200);
  }
  await f.restart();
  const result = await f.request(`/api/projects/${original.projectId}/ledger`, undefined, "GET");
  assert.equal(result.status, 200, JSON.stringify(result.body));
});

test("switching workspace roots never reclaims a newer binding, even on a stale PATCH", async (t) => {
  const f = await startProjectDataDashboard(t, "sqlite");
  const x = join(f.root, "x"),
    y = join(f.root, "y"),
    z = join(f.root, "z");
  await Promise.all([mkdir(y), mkdir(z)]);
  const original = await project(f, "第一工作区", x);
  const url = `/api/projects/${original.projectId}`;
  f.env.FORMICAND_WORKSPACE = join(f.root, "second");
  await f.restart();
  const restored = await project(f, "第二工作区", x, { restoreProjectId: original.projectId });
  assert.equal(restored.projectId, original.projectId);
  assert.equal((await f.request(url, { projectDirectory: y }, "PATCH")).status, 200);
  f.env.FORMICAND_WORKSPACE = f.workspaceRoot;
  await f.restart();
  const stale = await f.request(url, { projectDirectory: z }, "PATCH");
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "project_directory_conflict");
  assert.equal((await f.request(url, { projectName: "仅改名" }, "PATCH")).status, 200);
  const reclaim = await f.request("/api/projects", { projectName: "不能抢占", projectDirectory: y });
  assert.equal(reclaim.status, 409);
  await f.restart();
  const binding = await f.request("/api/project-data/bindings/check", {
    targets: [{ projectId: original.projectId, projectDirectory: y }]
  });
  assert.equal(binding.body.checks[0].ownerId, original.projectId);
  const shared = await f.request("/api/project-data/projects", undefined, "GET");
  assert.equal(shared.body.projects[0].projectName, "第二工作区");
  assert.equal((await new ProjectCatalog(f.workspaceRoot).get(original.projectId)).projectDirectory, x);
});

test("legacy binding recovery does not merge tasks with history or override a shared identity", async (t) => {
  const f = await startProjectDataDashboard(t, "sqlite");
  const catalog = new ProjectCatalog(f.workspaceRoot);
  const store = new LocalWorkspaceStore(f.workspaceRoot);
  const history = await project(f, "原项目", join(f.root, "prior"));
  const shared = await project(f, "另一台账", join(f.root, "shared"));
  for (const entry of [history, shared]) await catalog.delete(entry.projectId, (_old, commit) => commit());
  await writeFile(join(f.root, "projects.json"), JSON.stringify({ version: 1, projects: [history, shared] }));
  const placeholder = await catalog.create(history);
  await store.createTask("already-run", { projectId: placeholder.projectId });
  await store.transitionTask("already-run", "running");
  await store.transitionTask("already-run", "completed");
  // An existing shared project has facts of its own, even with zero local conversations.
  const other = await project(f, "已有记录", join(f.root, "other"));
  await catalog.update(
    other.projectId,
    { projectDirectory: shared.projectDirectory },
    (_old, _next, commit) => commit()
  );
  const before = await catalog.list();
  await f.restart();
  assert.deepEqual(await catalog.list(), before);
  assert.equal((await store.readTask("already-run")).projectId, placeholder.projectId);
  const noMerge = await f.request("/api/projects", {
    projectName: "保留",
    projectDirectory: history.projectDirectory,
    restoreProjectId: history.projectId
  });
  assert.equal(noMerge.status, 409);
  assert.deepEqual(await catalog.list(), before);
});

/** Forward to a real authenticated authority, with faults only on the binding routes. */
async function remote(t) {
  const authority = await startProjectDataDashboard(t, "sqlite");
  const fault = { mode: "", committed: Promise.withResolvers(), release: Promise.withResolvers() };
  const proxy = createServer((request, response) => {
    const check = request.url === "/api/project-data/bindings/check";
    const binding = request.url === "/api/project-data/bindings";
    if (binding && ["html", "wrong"].includes(fault.mode)) {
      response.writeHead(200);
      response.end(
        fault.mode === "html"
          ? "<title>Proxy error</title>"
          : JSON.stringify({ project: { projectId: "project_ffffffff", projectDirectory: "/wrong" } })
      );
      return;
    }
    if ((check && fault.mode === "unsupported") || (binding && fault.mode === "offline")) {
      response.writeHead(check ? 404 : 503, { "content-type": "application/json" });
      response.end("{}");
      return;
    }
    const upstream = forward(
      authority.base + request.url,
      {
        method: request.method,
        headers: { ...request.headers, host: new URL(authority.base).host }
      },
      async (result) => {
        if (binding && result.statusCode === 200 && fault.mode === "lost") {
          result.resume();
          fault.committed.resolve();
          await fault.release.promise;
          response.destroy();
          return;
        }
        response.writeHead(result.statusCode, result.headers);
        result.pipe(response);
      }
    );
    upstream.on("error", () => response.destroy());
    request.pipe(upstream);
  });
  const port = await listenOnFixtureHttpPort(proxy);
  deferCleanup(t, () => {
    fault.release.resolve();
    proxy.closeAllConnections();
    return new Promise((done) => proxy.close(done));
  });
  const secondary = await startProjectDataDashboard(t, "sqlite", {
    projectData: {
      authority: { url: `http://127.0.0.1:${port}`, token: fixtureBackend(authority.base).token }
    }
  });
  return { authority, secondary, fault };
}

test("remote binding checks are backend-scoped and old authorities leave the local catalog readable", async (t) => {
  const { authority, secondary, fault } = await remote(t);
  const path = join(authority.root, "same-path");
  const a = await project(authority, "本地", path);
  const b = await project(secondary, "远端", path);
  assert.notEqual(a.projectId, b.projectId);
  const result = await secondary.request("/api/tasks", {
    taskId: "local",
    goal: "离线仍可见",
    projectId: b.projectId
  });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  const target = join(secondary.root, "target");
  await mkdir(target);
  fault.mode = "offline";
  const move = await secondary.request(`/api/projects/${b.projectId}`, { projectDirectory: target }, "PATCH");
  assert.equal(move.status, 503, JSON.stringify(move.body));
  for (fault.mode of ["html", "wrong"]) {
    const invalid = await secondary.request("/api/projects", {
      projectName: "错误回执",
      projectDirectory: target
    });
    assert.equal(invalid.status, 503, JSON.stringify(invalid.body));
  }
  fault.mode = "unsupported";
  await secondary.restart();
  const listed = await secondary.request("/api/tasks", undefined, "GET");
  assert.equal(listed.status, 200);
  assert.equal(listed.body.projects[0].projectDirectory, path);
  assert.equal(listed.body.tasks[0].taskId, "local");
  const refused = await secondary.request("/api/projects", { projectName: "隔离", projectDirectory: target });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "binding_check_unsupported");
  fault.mode = "";
  assert.equal(
    (await secondary.request(`/api/projects/${b.projectId}/ledger`, undefined, "GET")).status,
    200
  );
  assert.equal(
    (await authority.request(`/api/projects/${a.projectId}/ledger`, undefined, "GET")).status,
    200
  );
});

test(
  "a lost binding response is verified without holding the local SQLite writer",
  { timeout: 25000 },
  async (t) => {
    const { secondary, fault } = await remote(t);
    const entry = await project(secondary, "远端", join(secondary.root, "old"));
    const store = new LocalWorkspaceStore(secondary.workspaceRoot);
    await store.createTask("other", { projectId: entry.projectId });
    const projectDirectory = join(secondary.root, "moved");
    await mkdir(projectDirectory);
    fault.mode = "lost";
    const moving = secondary.request(`/api/projects/${entry.projectId}`, { projectDirectory }, "PATCH");
    try {
      await fault.committed.promise;
      await store.updateTask("other", { title: "仍可写入" });
    } finally {
      fault.release.resolve();
    }
    const moved = await moving;
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.body.project.projectDirectory, projectDirectory);
    const another = await project(secondary, "重新使用原目录", entry.projectDirectory);
    assert.notEqual(another.projectId, entry.projectId);
    fault.mode = "";
    await secondary.restart();
    for (const item of [entry, another])
      assert.equal(
        (await secondary.request(`/api/projects/${item.projectId}/ledger`, undefined, "GET")).status,
        200
      );
    const detail = await secondary.request("/api/tasks/other", undefined, "GET");
    assert.equal(detail.body.projectDirectory, projectDirectory);
    assert.equal(detail.body.task.title, "仍可写入");
  }
);
