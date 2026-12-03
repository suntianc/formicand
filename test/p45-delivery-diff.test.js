import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import { deferCleanup } from "./fixtures/cleanup.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { startDashboard } from "./dashboard-fixture.mjs";
import { ProjectDataRuntime } from "../dist/src/workspace/project-data-service.js";
import { backendPaths, readBackendInstance } from "../dist/src/dashboard/backend-instance.js";
import { createProjectDevelopmentService } from "../dist/src/dashboard/project-development-service.js";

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
  await git(directory, ["config", "core.autocrlf", "false"]);
  // The document registry every requirement merge checks.
  await writeFile(
    join(directory, "AGENTS.md"),
    "## 文档\n\n| 路径 | 类型 | 领域 |\n| --- | --- | --- |\n| AGENTS.md | instructions | global |\n"
  );
  await writeFile(join(directory, "baseline.txt"), "baseline\n");
  await writeFile(join(directory, "retired.txt"), "retired\n");
  await git(directory, ["add", "."]);
  await git(directory, ["commit", "-m", "baseline"]);
  return directory;
}

async function commitFile(directory, name, content) {
  await writeFile(join(directory, name), content);
  await git(directory, ["add", "."]);
  await git(directory, ["commit", "-m", `add ${name}`]);
  return git(directory, ["rev-parse", "HEAD"]);
}

async function servingInstance(root) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const instance = await readBackendInstance(backendPaths(join(root, "home")));
    if (instance.value?.token && instance.value.backendId) return instance.value;
    await delay(25);
  }
  assert.fail("the backend did not publish its local credential");
}

test(
  "the delivery preview returns the committed patch of the accepted change",
  { timeout: 180_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "formicand-p45-delivery-diff-"));
    const repository = await makeRepository(join(root, "repository"));
    const dashboard = await startDashboard({ defaultProject: false });
    deferCleanup(t, async () => {
      await dashboard.stop();
      await rm(root, { recursive: true, force: true });
    });
    const request = client(dashboard);
    const project = (
      await request("/api/projects", { projectName: "diff 项目", projectDirectory: repository })
    ).body.project;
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
    const execution = createProjectDevelopmentService({
      runtime: { service: async () => gateway },
      backendId: instance.backendId,
      startedAt: "started-diff",
      developmentRoot: join(dashboard.root, "development-workspaces"),
      deliveryRoot: join(dashboard.root, "delivery-sync"),
      project: async (projectId) =>
        projectId === project.projectId
          ? {
              projectId: project.projectId,
              projectName: project.projectName,
              projectDirectory: repository
            }
          : undefined,
      taskProject: async () => undefined
    });
    await execution.setMergeConfig(project.projectId, {
      repository,
      targetBranch: "main",
      executionBackendId: instance.backendId
    });
    const requirement = (
      await request(projectPath(project.projectId, "/ledger"), {
        action: "create",
        title: "按分数文件汇总总分",
        summary: "新增 summarize.sh。"
      })
    ).body.requirement;
    const development = await execution.create(project.projectId, {
      requirementId: requirement.requirementId,
      goal: "新增 summarize.sh",
      completionCriteria: ["bash summarize.sh 输出 30", "文件不存在时退出码 1"],
      route: "quick"
    });
    await commitFile(
      development.workspace.directory,
      "summarize.sh",
      "#!/usr/bin/env bash\nset -euo pipefail\n"
    );
    await commitFile(development.workspace.directory, "notes.txt", "# 验收记录\n");
    // A long text file, an image and a deletion each preview in their own way.
    await commitFile(development.workspace.directory, "big.txt", `${"a".repeat(99)}\n`.repeat(1300));
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    await commitFile(development.workspace.directory, "logo.png", png);
    await rm(join(development.workspace.directory, "retired.txt"));
    await commitFile(development.workspace.directory, "notes.txt", "# 验收记录\n更新\n");
    await execution.setReviewPlan(project.projectId, {
      developmentId: development.developmentId,
      channel: "self",
      basis: "两个小文件，Main 自检",
      checks: [
        { name: "脚本可执行", command: "test -x summarize.sh", exitCode: 0, output: "" },
        { name: "记录存在", command: "test -f notes.txt", exitCode: 0, output: "" }
      ]
    });
    const merge = await execution.requestMerge(project.projectId, {
      developmentId: development.developmentId,
      ledger: { summaryUnchanged: "测试不改现状", history: "测试合入", descriptionUnchanged: true },
      checks: [
        { name: "组合检查 1", command: "test -f summarize.sh" },
        { name: "组合检查 2", command: "test -f notes.txt" }
      ]
    });
    assert.equal(merge.state, "merged", JSON.stringify(merge));
    // A merged development keeps neither its checkout nor its branch; the
    // repository it came from still holds the commits the preview reads.
    await execution.developmentSitesIdle();
    const branch = development.workspace.branch;
    await assert.rejects(stat(development.workspace.directory), { code: "ENOENT" });
    assert.equal(await git(repository, ["branch", "--list", branch]), "");
    assert.equal(
      (await execution.get(project.projectId, development.developmentId)).workspace.state,
      "removed"
    );

    const whole = await request(projectPath(project.projectId, "/deliveries"), {
      action: "diff",
      developmentId: development.developmentId
    });
    assert.equal(whole.status, 200, JSON.stringify(whole.body));
    const patch = whole.body.diff;
    assert.match(patch.patch, /diff --git a\/summarize\.sh b\/summarize\.sh/);
    assert.match(patch.patch, /\+#!\/usr\/bin\/env bash/);
    assert.match(patch.patch, /diff --git a\/notes\.txt b\/notes\.txt/);
    assert.equal(patch.truncated, false);
    assert.equal(patch.base, merge.combinedBase);
    assert.equal(patch.head, merge.mergeCommit);
    assert.equal(patch.candidateCommit, merge.candidate.commit);
    assert.deepEqual(
      patch.files.map((file) => file.path),
      ["big.txt", "logo.png", "notes.txt", "retired.txt", "summarize.sh"]
    );
    const kinds = Object.fromEntries(patch.contents.map((entry) => [entry.path, entry]));
    assert.equal(kinds["big.txt"].kind, "text");
    assert.equal(kinds["big.txt"].truncated, true);
    assert.equal(kinds["big.txt"].content.length, 120_000);
    assert.deepEqual(kinds["logo.png"], { path: "logo.png", kind: "image", mimeType: "image/png" });
    assert.deepEqual(kinds["retired.txt"], { path: "retired.txt", kind: "deleted" });
    assert.deepEqual(kinds["notes.txt"], {
      path: "notes.txt",
      kind: "text",
      content: "# 验收记录\n更新\n",
      truncated: false
    });

    // Only a request for the image itself carries its bytes.
    const image = await request(projectPath(project.projectId, "/deliveries"), {
      action: "diff",
      developmentId: development.developmentId,
      path: "logo.png"
    });
    assert.equal(image.body.diff.contents[0].data, png.toString("base64"));

    const one = await request(projectPath(project.projectId, "/deliveries"), {
      action: "diff",
      requirementId: requirement.requirementId,
      path: "summarize.sh"
    });
    assert.equal(one.status, 200, JSON.stringify(one.body));
    assert.equal(one.body.diff.path, "summarize.sh");
    assert.match(one.body.diff.patch, /summarize\.sh/);
    assert.doesNotMatch(one.body.diff.patch, /notes\.txt/);

    const unknown = await request(projectPath(project.projectId, "/deliveries"), {
      action: "diff",
      developmentId: development.developmentId,
      path: "baseline.txt"
    });
    assert.equal(unknown.status, 409, JSON.stringify(unknown.body));
    assert.equal(unknown.body.code, "delivery_patch_path_unknown");

    const located = await request(projectPath(project.projectId, "/deliveries"), {
      action: "locate",
      developmentId: development.developmentId,
      path: "notes.txt"
    });
    assert.equal(located.status, 200, JSON.stringify(located.body));
    // The checkout is gone, so the file opens from the project's folder.
    assert.equal(located.body.absolutePath, join(await realpath(repository), "notes.txt"));
    const outside = await request(projectPath(project.projectId, "/deliveries"), {
      action: "locate",
      developmentId: development.developmentId,
      path: "baseline.txt"
    });
    assert.equal(outside.body.code, "delivery_patch_path_unknown");

    // A requirement that never had a development has no patch to read.
    const other = (
      await request(projectPath(project.projectId, "/ledger"), {
        action: "create",
        title: "只有台账的需求",
        summary: "还没有开发记录。"
      })
    ).body.requirement;
    const missing = await request(projectPath(project.projectId, "/deliveries"), {
      action: "diff",
      requirementId: other.requirementId
    });
    assert.equal(missing.status, 404, JSON.stringify(missing.body));
  }
);
