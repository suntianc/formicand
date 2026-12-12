import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    assert.notEqual(dir, root);
    await writeFile(join(dir, "local-cache"), "keep");
    for (let n = 1; n <= 5; n++) {
      if (n === 3) await dashboard.restart();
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
      request: "交付颜色",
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
    assert.equal(development.route, "quick");
    const dst = development.workspace.directory;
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
