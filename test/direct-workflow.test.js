import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { startDashboard } from "./dashboard-fixture.mjs";
import { backendPaths, readBackendInstance } from "../dist/src/dashboard/backend-instance.js";
import { createProjectDevelopmentTool } from "../dist/src/runtime/project-development-tool.js";
const exec = promisify(execFile);
const git = async (cwd, ...args) => (await exec("git", args, { cwd })).stdout.trim();

test(
  "Direct keeps edits local to a conversation, then hands the same checkout to Quick",
  { timeout: 90000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "formicand-direct-"));
    const dashboard = await startDashboard({ defaultProject: false });
    t.after(async () => {
      await dashboard.stop();
      await rm(root, { recursive: true, force: true });
    });
    const { token } = (await readBackendInstance(backendPaths(join(dashboard.root, "home")))).value;
    const post = async (path, body) => {
      const r = await fixtureFetch(dashboard.base + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });
      const data = await r.json();
      assert.ok(r.ok, JSON.stringify(data));
      return data;
    };
    await git(root, "init", "-b", "main");
    await git(root, "config", "user.name", "Fixture");
    await git(root, "config", "user.email", "fixture@example.test");
    await writeFile(join(root, ".gitignore"), "local-cache\n");
    await writeFile(
      join(root, "AGENTS.md"),
      "## 独立审查\n\n| 路径 | 原因 |\n| --- | --- |\n| protected.js | API |\n"
    );
    await writeFile(join(root, "label.txt"), "blue\n");
    await git(root, "add", ".");
    await git(root, "commit", "-m", "base");
    await writeFile(join(root, "label.txt"), "user edit\n");
    const {
      project: { projectId }
    } = await post("/api/projects", { projectDirectory: root, projectName: "Direct" });
    const task = async () => (await post("/api/tasks", { projectId, goal: "预览" })).taskId;
    const tool = (taskId) => createProjectDevelopmentTool({ taskId, token, dashboardUrl: dashboard.base });
    const id = await task(),
      main = tool(id),
      other = tool(await task());
    const removable = await task();
    const cleanup = (await tool(removable).execute({ action: "direct" })).direct.directory;
    const deleteSession = () =>
      fixtureFetch(dashboard.base + "/api/tasks/" + removable, { method: "DELETE" });
    await writeFile(join(cleanup, "draft.txt"), "save");
    assert.equal((await deleteSession()).ok, false);
    assert.equal(await readFile(join(cleanup, "draft.txt"), "utf8"), "save");
    await rm(join(cleanup, "draft.txt"));
    assert.equal((await deleteSession()).ok, true);
    assert.ok(!(await git(root, "worktree", "list", "--porcelain")).includes(cleanup));
    const taskUrl = "/api/tasks/" + id + "/developments";
    for (const [path, headers] of [
      ["/api/projects/" + projectId + "/developments", {}],
      [taskUrl, { "x-formicand-task-id": "unrelated" }],
      [taskUrl, { "x-formicand-read-only": "1" }],
      [taskUrl, { "x-formicand-backend-id": "other" }]
    ]) {
      const res = await fixtureFetch(dashboard.base + path, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ action: "direct" })
      });
      assert.equal(res.status, 403, await res.text());
    }
    const { direct } = await main.execute({ action: "direct" });
    const dir = direct.directory;
    const currentDirectory = async () =>
      (await post(taskUrl, { action: "context_handoff", directoryOnly: true })).directory;
    assert.notEqual(dir, root);
    await writeFile(join(dir, "local-cache"), "keep");
    for (let n = 1; n <= 5; n++) {
      if (n === 3) {
        await dashboard.restart();
        assert.equal(await currentDirectory(), dir);
      }
      const reopened = await tool(id).execute({ action: "direct" });
      assert.equal(reopened.direct.reused, true);
      if (n > 1) assert.equal(await readFile(join(dir, "label.txt"), "utf8"), "green" + (n - 1) + "\n");
      assert.equal(reopened.direct.directory, dir);
      await writeFile(join(dir, "label.txt"), "green" + n + "\n");
    }
    await writeFile(join(dir, "protected.js"), "new file\n");
    const checks = [{ name: "预览", exitCode: 0, output: "ok" }];
    const preview = await main.execute({ action: "preview_direct", checks });
    assert.match(preview.direct.patch, /\+green5/);
    assert.match(preview.direct.patch, /\+new file/);
    assert.doesNotMatch(preview.direct.patch, /local-cache|user edit/);
    assert.match(preview.direct.reviewReason, /protected.js/);
    assert.equal(preview.direct.checks[0].exitCode, 0);
    assert.equal(await git(dir, "diff", "--cached", "--name-only"), "");
    assert.equal((await main.execute({ action: "query" })).developments.length, 0);
    await assert.rejects(other.execute({ action: "preview_direct" }), /Direct/);
    const {
      requirement: { requirementId }
    } = await post("/api/projects/" + projectId + "/ledger", {
      action: "create",
      title: "颜色",
      summary: "颜色"
    });
    const promote = {
      action: "promote_direct",
      requirementId,
      goal: "颜色",
      completionCriteria: ["green5"]
    };
    await assert.rejects(other.execute(promote), /Direct/);
    await git(dir, "config", "status.showUntrackedFiles", "no");
    await git(root, "worktree", "lock", dir);
    await assert.rejects(main.execute(promote), /promote_direct/);
    assert.equal((await main.execute({ action: "direct" })).direct.directory, dir);
    await git(root, "worktree", "unlock", dir);
    const { development } = await main.execute(promote);
    const dst = development.workspace.directory;
    assert.equal(await currentDirectory(), dst);
    assert.equal(development.workspace.state, "ready", JSON.stringify(development.workspace));
    assert.equal(await readFile(join(dst, "label.txt"), "utf8"), "green5\n");
    assert.equal(await readFile(join(dst, "local-cache"), "utf8"), "keep");
    assert.equal(await readFile(join(root, "label.txt"), "utf8"), "user edit\n");
    await git(dst, "config", "--unset", "status.showUntrackedFiles");
    await git(dst, "add", ".");
    await git(dst, "commit", "-m", "color");
    await assert.rejects(
      main.execute({
        action: "request_merge",
        developmentId: development.developmentId,
        selfCheck: true,
        mergeChecks: [{ name: "forbidden", command: "false" }]
      }),
      /独立审查/
    );
    await assert.rejects(
      main.execute({ action: "request_merge", developmentId: development.developmentId, checks }),
      /独立审查/
    );
    await assert.rejects(main.execute({ action: "preview_direct" }), /Direct/);
    assert.equal((await main.execute({ action: "query" })).developments.length, 1);
  }
);

async function directFixture(t, env = {}) {
  const root = await mkdtemp(join(tmpdir(), "direct-delete-"));
  const dashboard = await startDashboard({ defaultProject: false, env });
  t.after(async () => {
    await dashboard.stop();
    await rm(root, { recursive: true, force: true });
  });
  const post = async (path, body) => {
    const res = await fixtureFetch(dashboard.base + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    assert.ok(res.ok, JSON.stringify(data));
    return data;
  };
  const repo = join(root, "repo");
  await git(root, "init", "-b", "main", repo);
  await git(repo, "config", "user.name", "Fixture");
  await git(repo, "config", "user.email", "fixture@example.test");
  await writeFile(join(repo, "tracked"), "before\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", "base");
  const {
    project: { projectId }
  } = await post("/api/projects", { projectDirectory: repo, projectName: "Direct" });
  const create = async () => {
    const { taskId } = await post("/api/tasks", { projectId, goal: "调整" });
    const tool = createProjectDevelopmentTool({
      taskId,
      token: dashboard.env.FORMICAND_API_TOKEN,
      dashboardUrl: dashboard.base
    });
    const { direct } = await tool.execute({ action: "direct" });
    return { dir: direct.directory, base: direct.baseCommit, taskId, tool };
  };
  const promote = async (title = "调整") => {
    const {
      requirement: { requirementId }
    } = await post("/api/projects/" + projectId + "/ledger", {
      action: "create",
      title,
      summary: title
    });
    return {
      action: "promote_direct",
      requirementId,
      goal: "调整",
      completionCriteria: ["调整完成"]
    };
  };
  const remove = (taskId, mode, headers) =>
    fixtureFetch(
      dashboard.base +
        (taskId ? "/api/tasks/" + taskId : "/api/projects/" + projectId) +
        (mode ? "?direct=" + mode : ""),
      { method: "DELETE", headers }
    );
  return { repo, root, create, remove, promote, dashboard, post };
}

test("One conversation can switch between independent drafts and promote only the selected edits", async (t) => {
  const { create, dashboard, promote, repo, remove } = await directFixture(t);
  const { dir, taskId, tool } = await create();
  const open = (draftId, title) => tool.execute({ action: "direct", draftId, title });
  const preview = (draftId) =>
    tool.execute({ action: "preview_direct", draftId, checks: [{ name: "test", exitCode: 0 }] });
  const a = (await open(undefined, "Pagination")).direct;
  await writeFile(join(dir, "tracked"), "A\n");
  for (const header of [
    { "x-formicand-task-id": "another-task" },
    { "x-formicand-read-only": "1" },
    { "x-formicand-backend-id": "elsewhere" }
  ]) {
    const answer = await fixtureFetch(dashboard.base + "/api/tasks/" + taskId + "/subagents", {
      method: "POST",
      headers: { "content-type": "application/json", ...header },
      body: JSON.stringify({ action: "dispatch", task: "should not start", draftId: a.draftId })
    });
    assert.equal(answer.status, 403);
    const recovery = await fixtureFetch(dashboard.base + "/api/tasks/" + taskId + "/developments", {
      method: "POST",
      headers: { "content-type": "application/json", ...header },
      body: JSON.stringify({ action: "context_handoff", directoryOnly: true, draftId: a.draftId })
    });
    assert.equal(recovery.status, 403);
  }
  await assert.rejects(open(null), /Direct/);
  await assert.rejects(open("list", "rename"), /标题/);
  const b = (await open("new", "Docs")).direct;
  assert.notEqual(b.directory, dir);
  assert.notEqual(a.draftId, b.draftId);
  assert.equal(await readFile(join(b.directory, "tracked"), "utf8"), "before\n");
  await writeFile(join(b.directory, "tracked"), "B\n");
  assert.match((await preview()).direct.patch, /\+B/);
  await assert.rejects(preview(a.draftId), /Direct/);
  await assert.rejects(open("../../elsewhere"), /Direct/);
  await assert.rejects((await create()).tool.execute({ action: "direct", draftId: b.draftId }), /Direct/);
  await dashboard.restart();
  assert.equal((await open()).direct.directory, b.directory);
  assert.deepEqual(
    (await open("list")).drafts.map((d) => d.title),
    ["Pagination", "Docs"]
  );
  assert.equal((await open(a.draftId)).direct.directory, dir);
  assert.match((await preview()).direct.patch, /\+A/);
  assert.equal(await readFile(join(repo, "tracked"), "utf8"), "before\n");
  assert.equal((await remove(taskId)).ok, false);
  const input = await promote();
  await assert.rejects(tool.execute({ ...input, draftId: b.draftId }), /Direct/);
  const { development } = await tool.execute({ ...input, draftId: a.draftId });
  assert.equal(await readFile(join(development.workspace.directory, "tracked"), "utf8"), "A\n");
  assert.deepEqual(
    (await open("list")).drafts.map((d) => d.draftId),
    [b.draftId]
  );
  await assert.rejects(open(a.draftId), /Direct/);
  assert.equal((await open(b.draftId)).direct.directory, b.directory);
  assert.match((await preview()).direct.patch, /\+B/);
});

test("A failed handoff cannot move a different draft at the same baseline", async (t) => {
  const { create, promote, repo, dashboard } = await directFixture(t);
  const { dir, tool } = await create();
  const a = (await tool.execute({ action: "direct" })).direct;
  await writeFile(join(dir, "tracked"), "A\n");
  const input = await promote();
  await git(repo, "worktree", "lock", dir);
  await assert.rejects(tool.execute(input), /promote_direct/);
  await git(repo, "worktree", "unlock", dir);
  const b = (await tool.execute({ action: "direct", draftId: "new" })).direct;
  await writeFile(join(b.directory, "tracked"), "B\n");
  await dashboard.restart();
  await assert.rejects(tool.execute(input), /Direct/);
  await tool.execute({ action: "direct", draftId: a.draftId });
  const { development } = await tool.execute(input);
  assert.equal(await readFile(join(development.workspace.directory, "tracked"), "utf8"), "A\n");
  assert.equal(await readFile(join(b.directory, "tracked"), "utf8"), "B\n");
});

test("Cancelling deletion keeps the clean selected draft in front of a dirty sibling", async (t) => {
  const { create, remove } = await directFixture(t);
  const { dir, taskId, tool } = await create();
  const a = (await tool.execute({ action: "direct" })).direct;
  const b = (await tool.execute({ action: "direct", draftId: "new" })).direct;
  await writeFile(join(b.directory, "tracked"), "pending");
  await tool.execute({ action: "direct", draftId: a.draftId });
  assert.equal((await remove(taskId)).ok, false);
  assert.equal((await tool.execute({ action: "direct" })).direct.directory, dir);
  assert.equal(await readFile(join(b.directory, "tracked"), "utf8"), "pending");
});

test("Deleting a task accounts for inactive drafts and removes them only on discard", async (t) => {
  const { create, remove } = await directFixture(t);
  const { dir, taskId, tool } = await create();
  await writeFile(join(dir, "tracked"), "first");
  const { direct } = await tool.execute({ action: "direct", draftId: "new" });
  assert.equal((await remove(taskId)).ok, false);
  await writeFile(join(direct.directory, "tracked"), "second");
  assert.equal((await remove(taskId)).ok, false);
  assert.equal(await readFile(join(dir, "tracked"), "utf8"), "first");
  assert.equal(await readFile(join(direct.directory, "tracked"), "utf8"), "second");
  assert.ok((await remove(taskId, "discard")).ok);
  for (const directory of [dir, direct.directory])
    await assert.rejects(readFile(join(directory, "tracked")), { code: "ENOENT" });
});

test("Direct accepts descendant commits, previews from the initial base and preserves it on promotion", async (t) => {
  const { create, promote, remove } = await directFixture(t);
  const { dir, base, tool, taskId } = await create();
  const branch = await git(dir, "branch", "--show-current");
  assert.ok(branch.length < 120);
  await writeFile(join(dir, "tracked"), "after\n");
  await git(dir, "commit", "-am", "local change");
  const head = await git(dir, "rev-parse", "HEAD");
  assert.equal((await tool.execute({ action: "direct" })).direct.baseCommit, base);
  assert.equal((await (await remove(taskId)).json()).code, "direct_changes");
  await writeFile(join(dir, "draft"), "new\n");
  const { direct } = await tool.execute({
    action: "preview_direct",
    checks: [{ name: "ok", exitCode: 0, output: "ok" }]
  });
  assert.deepEqual(direct.files, ["draft", "tracked"]);
  assert.match(direct.patch, /\+after/);
  await rm(join(dir, "draft"));
  const { development } = await tool.execute(await promote());
  const { view } = await tool.execute({
    action: "get",
    full: true,
    developmentId: development.developmentId
  });
  assert.equal(view.development.workspace.baseCommit, base);
  assert.equal(await git(development.workspace.directory, "rev-parse", "HEAD"), head);
});

test("Direct reopens legacy refs and cleans up initialized submodules without losing local edits", async (t) => {
  const { root, repo, create, remove } = await directFixture(t);
  const child = join(root, "child");
  await git(root, "clone", "--quiet", repo, child);
  await git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "--quiet", child, "nested");
  await git(repo, "commit", "-m", "add nested");
  const { dir, taskId, tool, base } = await create();
  if (process.platform !== "win32") {
    const target = createHash("sha256").update("main").digest("hex");
    await git(dir, "branch", "-m", "formicand/direct/" + basename(dir) + "-" + target + "-" + base);
    assert.equal((await tool.execute({ action: "direct" })).direct.reused, true);
  }
  await git(dir, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--quiet");
  const file = join(dir, "nested", "tracked");
  await writeFile(file, "local edits");
  assert.equal((await (await remove(taskId)).json()).code, "direct_changes");
  assert.equal(await readFile(file, "utf8"), "local edits");
  await writeFile(file, "before\n");
  assert.equal((await remove(taskId)).status, 200);
  assert.ok(!(await git(repo, "worktree", "list", "--porcelain")).includes(dir));
});

test("deleting a draft requires confirmation and loses nothing until then", async (t) => {
  const { repo, create, remove } = await directFixture(t);
  const one = await create();
  await writeFile(join(one.dir, "draft"), "first");
  for (const headers of [{ "x-formicand-read-only": "1" }, { "x-formicand-task-id": "other" }]) {
    assert.equal((await remove(one.taskId, "discard", headers)).status, 403);
    assert.equal((await remove(undefined, "discard", headers)).status, 403);
  }
  const other = await create();
  await writeFile(join(other.dir, "tracked"), "second");
  for (const target of [one.taskId, undefined]) {
    assert.equal((await (await remove(target)).json()).code, "direct_changes");
    // An earlier client may still ask to keep the draft; it must not be deleted instead.
    assert.equal((await remove(target, "save")).status, 400);
  }
  assert.equal(await readFile(join(one.dir, "draft"), "utf8"), "first");
  assert.equal(await readFile(join(other.dir, "tracked"), "utf8"), "second");
  assert.equal((await remove(one.taskId, "discard")).status, 200);
  assert.equal(await readFile(join(other.dir, "tracked"), "utf8"), "second");
  assert.equal((await remove(undefined, "discard")).status, 200);
  const trees = await git(repo, "worktree", "list", "--porcelain");
  for (const { dir } of [one, other]) {
    assert.ok(!trees.includes(dir));
    await assert.rejects(readFile(join(dir, "tracked")), { code: "ENOENT" });
  }
  assert.equal(await readFile(join(repo, "tracked"), "utf8"), "before\n");
});

test("registrations left while the repository was away are cleared once it returns", async (t) => {
  const { repo, create, remove, dashboard } = await directFixture(t);
  const { rename } = await import("node:fs/promises");
  const branchOf = (dir) => git(dir, "branch", "--show-current");
  const branches = async () =>
    (await git(repo, "branch", "--list", "formicand/direct/*", "--format=%(refname:short)"))
      .split("\n")
      .filter(Boolean)
      .sort();
  const registered = async () =>
    (await git(repo, "worktree", "list", "--porcelain"))
      .split("\n")
      .filter((line) => line.startsWith("worktree ")).length - 1;

  const discarded = await create();
  await writeFile(join(discarded.dir, "draft"), "gone");
  const committed = await create();
  await writeFile(join(committed.dir, "draft"), "kept");
  await git(committed.dir, "add", "draft");
  await git(committed.dir, "commit", "-m", "draft");
  const kept = await branchOf(committed.dir);
  const archived = await create();
  await writeFile(join(archived.dir, "draft"), "archived");
  const archivedBranch = await branchOf(archived.dir);
  await rename(repo, repo + "-away");
  for (const { taskId } of [discarded, committed]) assert.ok((await remove(taskId, "discard")).ok);
  // Earlier versions moved a kept draft aside like this, without Git.
  const copy = join(dirname(archived.dir), "saved-abc123", basename(archived.dir));
  await mkdir(dirname(copy));
  await rename(archived.dir, copy);
  await rename(repo + "-away", repo);
  assert.equal(await registered(), 3);

  // A new checkout clears the deleted ones. Commits and the archived copy stay.
  const next = await create();
  assert.equal(await registered(), 2);
  assert.deepEqual(await branches(), [kept, archivedBranch, await branchOf(next.dir)].sort());
  assert.equal(await git(repo, "log", "-1", "--format=%s", kept), "draft");
  assert.equal(await readFile(join(copy, "draft"), "utf8"), "archived");

  // They also left a kept draft in place, marked beside it, once its conversation was gone.
  const inPlace = await create();
  await writeFile(join(inPlace.dir, "draft"), "in place");
  await writeFile(inPlace.dir + ".saved", "marked by an earlier version");
  await rm(inPlace.dir + ".drafts.json", { force: true });
  await rename(inPlace.dir, inPlace.dir + ".moved");
  assert.ok((await remove(inPlace.taskId)).ok);
  await rename(inPlace.dir + ".moved", inPlace.dir);
  await dashboard.restart();
  await create();
  assert.ok((await remove(undefined, "discard")).ok);
  assert.equal(await readFile(join(inPlace.dir, "draft"), "utf8"), "in place");
  assert.equal(await readFile(join(copy, "draft"), "utf8"), "archived");
  assert.ok((await git(repo, "worktree", "list", "--porcelain")).includes(inPlace.dir));
});

test("a moved repository asks before a conversation or project loses its drafts", async (t) => {
  const { repo, create, remove } = await directFixture(t);
  const a = await create();
  const b = await create();
  await writeFile(join(b.dir, "draft"), "unique");
  const { rename } = await import("node:fs/promises");
  await rename(repo, repo + "-moved");
  // Without the repository, an untouched checkout looks the same as an edited one.
  for (const target of [a.taskId, b.taskId, undefined])
    assert.equal((await (await remove(target)).json()).code, "direct_changes");
  assert.equal(await readFile(join(a.dir, "tracked"), "utf8"), "before\n");
  assert.equal(await readFile(join(b.dir, "draft"), "utf8"), "unique");
  assert.equal((await remove(a.taskId, "discard")).status, 200);
  await assert.rejects(readFile(join(a.dir, "tracked")), { code: "ENOENT" });
  assert.equal((await remove(undefined, "discard")).status, 200);
  await assert.rejects(readFile(join(b.dir, "draft")), { code: "ENOENT" });
});

test(
  "a failed Git removal cleans only a confirmed clean, unlocked Direct checkout",
  { skip: process.platform === "win32" },
  async (t) => {
    const bin = await mkdtemp(join(tmpdir(), "direct-cleanup-"));
    t.after(() => rm(bin, { recursive: true, force: true }));
    const { stdout } = await exec("which", ["git"]);
    await writeFile(
      join(bin, "git"),
      `#!/bin/sh
for arg do last="$arg"; done
case " $* " in *" worktree remove "*) if test -d "$last"; then exit 1; fi;; esac
exec "${stdout.trim()}" "$@"
`,
      { mode: 0o700 }
    );
    const { repo, create, remove } = await directFixture(t, { PATH: bin + ":" + process.env.PATH });
    const { dir, taskId } = await create();
    const branch = await git(dir, "branch", "--show-current");
    await git(repo, "worktree", "lock", dir);
    assert.equal((await remove(taskId)).ok, false);
    assert.equal(await readFile(join(dir, "tracked"), "utf8"), "before\n");
    await git(repo, "worktree", "unlock", dir);
    assert.equal((await remove(taskId)).status, 200);
    await assert.rejects(readFile(join(dir, "tracked")), { code: "ENOENT" });
    assert.ok(!(await git(repo, "worktree", "list", "--porcelain")).includes(dir));
    assert.equal(await git(repo, "branch", "--list", branch), "");
  }
);

for (const scenario of ["retry", "delete", "restart", "reopen"])
  test(
    "Direct interrupted after moving the checkout: " + scenario,
    { skip: process.platform === "win32" },
    async (t) => {
      const bin = await mkdtemp(join(tmpdir(), "direct-git-"));
      t.after(() => rm(bin, { recursive: true, force: true }));
      const { stdout } = await exec("which", ["git"]);
      const marker = join(bin, "fail");
      await writeFile(
        join(bin, "git"),
        `#!/bin/sh
if test -f "${marker}"; then
 case " $* " in
   *" branch -m "*)
     if test -f "${marker}.pause"; then echo moved > "${marker}.entered"; sleep 2; fi
     exit 1;;
   *" worktree move "*/development-workspaces/dev*"/direct/"*) exit 1;;
 esac
fi
exec "${stdout.trim()}" "$@"
`,
        { mode: 0o700 }
      );
      const { create, promote, repo, remove, dashboard, post } = await directFixture(t, {
        PATH: bin + ":" + process.env.PATH
      });
      const { dir, tool, taskId } = await create();
      const draftId = (await tool.execute({ action: "direct" })).direct.draftId;
      if (scenario === "reopen") await tool.execute({ ...(await promote("Other")), action: "create" });
      await writeFile(join(dir, "draft"), "keep");
      await writeFile(marker, "");
      const request = await promote();
      if (scenario === "restart") {
        await writeFile(marker + ".pause", "");
        const interrupted = assert.rejects(tool.execute(request));
        for (let n = 0; n < 200; n++) {
          if (await readFile(marker + ".entered", "utf8").catch(() => "")) break;
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
        assert.equal(await readFile(marker + ".entered", "utf8"), "moved\n");
        const stopped = new Promise((resolve) => dashboard.child.once("exit", resolve));
        dashboard.child.kill("SIGKILL");
        await stopped;
        await interrupted;
        await dashboard.restart();
      } else await assert.rejects(tool.execute(request), /修改已保留/);
      await assert.rejects(readFile(join(dir, "draft")), { code: "ENOENT" });
      await rm(marker);
      if (scenario === "delete") {
        assert.equal((await (await remove()).json()).code, "direct_changes");
        const site = (await git(repo, "worktree", "list", "--porcelain"))
          .split("\n")
          .filter((line) => line.startsWith("worktree "))[1]
          .slice("worktree ".length);
        assert.equal(await readFile(join(site, "draft"), "utf8"), "keep");
        assert.equal((await remove(undefined, "discard")).status, 200);
        await assert.rejects(readFile(join(site, "draft")), { code: "ENOENT" });
        assert.ok(!(await git(repo, "worktree", "list", "--porcelain")).includes(site));
        return;
      }
      if (scenario === "reopen") {
        const resolve = () =>
          post("/api/tasks/" + taskId + "/developments", {
            action: "context_handoff",
            directoryOnly: true,
            draftId
          });
        const unresolved = await resolve();
        assert.equal(unresolved.directory, undefined);
        assert.ok(unresolved.unavailable);
        const { development } = await tool.execute({ ...request, action: "create" });
        const recovered = await resolve();
        assert.equal(recovered.developmentId, development.developmentId);
        assert.equal(recovered.originDraftId, draftId);
        assert.equal(await readFile(join(recovered.directory, "draft"), "utf8"), "keep");
        assert.deepEqual((await tool.execute({ action: "direct", draftId: "list" })).drafts, []);
        return;
      }
      const { development } = await tool.execute(request);
      assert.equal(development.workspace.state, "ready");
      assert.equal(await readFile(join(development.workspace.directory, "draft"), "utf8"), "keep");
      assert.doesNotMatch(
        await git(repo, "worktree", "list", "--porcelain"),
        /refs\/heads\/formicand\/direct\//
      );
    }
  );
