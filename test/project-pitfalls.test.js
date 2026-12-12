import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { startDashboard } from "./dashboard-fixture.mjs";
import { backendPaths, readBackendInstance } from "../dist/src/dashboard/backend-instance.js";
import { createProjectDevelopmentTool } from "../dist/src/runtime/project-development-tool.js";
import { PITFALLS_INDEX, pitfallsHint } from "../dist/src/runtime/project-pitfalls.js";
import { pitfallAnchor, pitfallProblems } from "../dist/src/domain/pitfall-entries.js";

const run = promisify(execFile);
const git = (cwd, args) => run("git", args, { cwd });

async function repository(root, files) {
  const directory = join(root, "repository");
  await mkdir(directory, { recursive: true });
  await git(directory, ["init", "-b", "main"]);
  await git(directory, ["config", "user.email", "fixture@example.test"]);
  await git(directory, ["config", "user.name", "Fixture"]);
  // The document registry every requirement merge checks.
  await writeFile(
    join(directory, "AGENTS.md"),
    "## 文档\n\n| 路径 | 类型 | 领域 |\n| --- | --- | --- |\n| AGENTS.md | instructions | global |\n"
  );
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(directory, path, ".."), { recursive: true });
    await writeFile(join(directory, path), text);
  }
  await git(directory, ["add", "."]);
  await git(directory, ["commit", "-m", "baseline"]);
  return directory;
}

async function servingToken(root) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const instance = await readBackendInstance(backendPaths(join(root, "home")));
    if (instance.value?.token) return instance.value.token;
    await delay(25);
  }
  assert.fail("the backend did not publish its local credential");
}

test("the pitfalls hint names the index only when the checkout keeps one", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pitfalls-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(await pitfallsHint(root), undefined);
  await mkdir(join(root, PITFALLS_INDEX), { recursive: true });
  assert.equal(await pitfallsHint(root), undefined, "a directory of that name is not an index");
  await rm(join(root, PITFALLS_INDEX), { recursive: true });
  await writeFile(join(root, PITFALLS_INDEX), "# Pitfalls\n");
  assert.match(await pitfallsHint(root), /docs\/pitfalls\/README\.md[^]*the code is right/);
});

const entry = (fields = {}) =>
  [
    "## 合入检查在组合版本上运行",
    "",
    `- **Trigger:** ${fields.trigger ?? "合入检查读取候选里才有的文件。"}`,
    "- **What happens:** 目标分支与候选组合后文件不同，检查失败。",
    "- **Confirm:** 在组合版本上运行同一检查命令。",
    "- **Avoid：** 检查只读组合版本里的文件。",
    `- **Sources:** ${fields.sources ?? "分页修复，2026-11-22"}`,
    ""
  ].join("\n");
const indexFor = (anchor) =>
  `# Pitfalls\n\n| Trigger | Entry |\n| --- | --- |\n| 合入检查 | [组合版本](merge.md#${anchor}) |\n`;

test("pitfall entries keep five short fields, no run details, and a row in the index", () => {
  const anchor = pitfallAnchor("合入检查在组合版本上运行");
  assert.deepEqual(pitfallProblems({ "merge.md": entry() }, indexFor(anchor)), []);
  assert.deepEqual(
    pitfallProblems({ "merge.md": entry() }, indexFor(encodeURIComponent(anchor))),
    [],
    "an encoded anchor is the same link"
  );
  const one = (page, index = indexFor(anchor)) => pitfallProblems({ "merge.md": page }, index).join("\n");
  assert.match(
    one(entry().replace("- **Confirm:** 在组合版本上运行同一检查命令。\n", "")),
    /须且只能依次写五项/
  );
  assert.match(one(entry({ trigger: "提交 1a2b3c4d 之后失败。" })), /Trigger 含 commit SHA/);
  assert.match(one(entry({ trigger: "读取 /opt/app/list.txt 的文件。" })), /Trigger 含 absolute path/);
  assert.match(one(entry({ trigger: "返修 3 轮后才发现。" })), /Trigger 含 round or test count/);
  assert.match(one(entry({ trigger: "第一句。第二句。第三句。" })), /Trigger 超过两句话/);
  assert.match(one(entry({ sources: "分页修复" })), /Sources 须写需求标题和日期/);
  assert.match(one(entry({ sources: "[复盘](x.md) 2026-11-22" })), /Sources 只写需求标题和日期/);
  assert.match(one(entry(), "# Pitfalls\n"), /索引缺少 merge\.md「合入检查在组合版本上运行」/);
  assert.match(one("# Merge\n", indexFor(anchor)), /在页面里没有对应条目/);
  assert.match(pitfallProblems({ "merge.md": undefined }, indexFor(anchor)).join(), /已删除的 merge\.md/);
  assert.deepEqual(pitfallProblems({ "merge.md": entry() }, undefined), ["缺少索引 README.md"]);
});

test(
  "opening a requirement's checkout tells Main to read the project's pitfalls, and only then",
  { timeout: 120_000 },
  async (t) => {
    const dashboard = await startDashboard({ defaultProject: false });
    t.after(() => dashboard.stop());
    const token = await servingToken(dashboard.root);
    const post = async (path, body) => {
      const response = await fixtureFetch(`${dashboard.base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });
      const json = await response.json();
      assert.ok(response.ok, `${path} ${response.status} ${JSON.stringify(json)}`);
      return json;
    };
    const open = async (name, files, route) => {
      const root = await mkdtemp(join(tmpdir(), "pitfalls-project-"));
      t.after(() => rm(root, { recursive: true, force: true }));
      const directory = await repository(root, files);
      const { project } = await post("/api/projects", { projectName: name, projectDirectory: directory });
      const { requirement } = await post(`/api/projects/${encodeURIComponent(project.projectId)}/ledger`, {
        action: "create",
        title: "分页修复",
        summary: "list 命令的分页从第二页开始错位。"
      });
      const { taskId } = await post("/api/tasks", { goal: name, projectId: project.projectId });
      const tool = createProjectDevelopmentTool({ dashboardUrl: dashboard.base, taskId, token });
      return tool.execute({
        action: "create",
        request: "这个功能",
        requirementId: requirement.requirementId,
        goal: "list 分页正确",
        completionCriteria: ["第二页从第 11 条开始"],
        ...(route ? { route } : {})
      });
    };

    const kept = await open(
      "有坑点",
      {
        "README.md": "# fixture\n",
        [PITFALLS_INDEX]: "# Pitfalls\n\n| Trigger | Entry |\n"
      },
      "quick"
    );
    assert.equal(kept.development.workspace.state, "ready");
    assert.match(kept.pitfalls, /docs\/pitfalls\/README\.md/);

    const none = await open("无坑点", { "README.md": "# fixture\n" });
    assert.equal(none.development.workspace.state, "ready");
    assert.equal("pitfalls" in none, false);
    // Main may leave the route out: the default route is quick.
    assert.equal(none.development.route, "quick");
  }
);

test(
  "a corrected merge can retry directly, and explicit retros validate their pitfalls commit",
  { timeout: 180_000 },
  async (t) => {
    const dashboard = await startDashboard({ defaultProject: false });
    t.after(() => dashboard.stop());
    const token = await servingToken(dashboard.root);
    const post = async (path, body) => {
      const response = await fixtureFetch(`${dashboard.base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });
      const json = await response.json();
      assert.ok(response.ok, `${path} ${response.status} ${JSON.stringify(json)}`);
      return json;
    };
    const root = await mkdtemp(join(tmpdir(), "retro-project-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const directory = await repository(root, { "list.txt": "1\n" });
    const { project } = await post("/api/projects", { projectName: "复盘", projectDirectory: directory });
    const requirementIds = new Map();
    const requirement = async (title) => {
      const { requirementId } = (
        await post(`/api/projects/${encodeURIComponent(project.projectId)}/ledger`, {
          action: "create",
          title,
          summary: title
        })
      ).requirement;
      requirementIds.set(title, requirementId);
      return requirementId;
    };
    const { taskId } = await post("/api/tasks", { goal: "复盘", projectId: project.projectId });
    const tool = createProjectDevelopmentTool({ dashboardUrl: dashboard.base, taskId, token });
    const selfChecked = async (title, change, goal = title) => {
      const { development } = await tool.execute({
        action: "create",
        request: "这个功能",
        requirementId: await requirement(title),
        goal,
        completionCriteria: [title],
        route: "quick"
      });
      const checkout = development.workspace.directory;
      await writeFile(join(checkout, "list.txt"), change);
      await git(checkout, ["commit", "-am", title]);
      // Main's own checks go with its first merge request.
      const checks = [{ name: "list", command: "cat list.txt", exitCode: 0, output: change }];
      return { developmentId: development.developmentId, checkout, checks };
    };
    const mergeChecks = [{ name: "list", command: "test -f list.txt" }];
    // Main's merge request returns while the checks run; the outcome is read back once they end.
    const settled = async (requested) => {
      assert.equal(requested.pending, true, JSON.stringify(requested));
      for (;;) {
        const { view } = await tool.execute({
          action: "get",
          developmentId: requested.merge?.developmentId ?? requested.developmentId,
          full: true
        });
        const merge = requested.merge
          ? view.merges.find((entry) => entry.mergeId === requested.merge.mergeId)
          : view.merges.at(-1);
        if (!merge) {
          await delay(20);
          continue;
        }
        if (!["waiting", "applying"].includes(merge.state)) return { merge };
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };

    // The execution backend verifies the exact combined commit once, and only for its own request.
    const verified = await selfChecked("自查合入", "v1\n");
    const once = join(root, "checks");
    const request = { action: "request_merge", developmentId: verified.developmentId, selfCheck: true };
    for (const bad of [{ ledger: { history: " " } }, { retro: { improvements: 7 } }]) {
      await assert.rejects(
        tool.execute({
          ...request,
          ...bad,
          mergeChecks: [{ name: "never", command: `echo ran >> "${once}"` }]
        }),
        /历史|复盘|改进/
      );
      await assert.rejects(readFile(once), { code: "ENOENT" });
    }
    for (const [suffix, headers] of [
      ["", { "x-formicand-read-only": "1" }],
      ["", { "x-formicand-task-id": "wrong" }],
      ["/extra", {}]
    ]) {
      const res = await fixtureFetch(dashboard.base + "/api/tasks/" + taskId + "/merges" + suffix, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({
          action: "request",
          developmentId: verified.developmentId,
          selfCheck: true,
          checks: mergeChecks
        })
      });
      assert.equal(res.status, 403);
    }
    const failedVerification = await fixtureFetch(
      dashboard.base + "/api/projects/" + project.projectId + "/merges",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...request,
          action: "request",
          checks: [{ name: "bad", command: "echo expected-error >&2; exit 5" }]
        })
      }
    );
    assert.equal(failedVerification.ok, false);
    assert.match((await failedVerification.json()).error, /exit 5[\s\S]*expected-error/);
    assert.equal(await readFile(join(directory, "list.txt"), "utf8"), "1\n");
    // Switching the configured branch while verification runs must stop publication.
    await git(directory, ["branch", "release"]);
    const verifying = join(root, "started");
    const resume = join(root, "resume");
    const configUrl = "/api/projects/" + project.projectId + "/merge-config";
    const changeTarget = fixtureFetch(dashboard.base + "/api/projects/" + project.projectId + "/merges", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...request,
        action: "request",
        checks: [
          {
            name: "wait",
            command: `echo ready > "${verifying}"; for n in 1 2 3 4 5; do test -f "${resume}" && exit 0; sleep 1; done; exit 1`
          }
        ]
      })
    });
    for (let i = 0; i < 100; i++) {
      if (await readFile(verifying, "utf8").catch(() => false)) break;
      await delay(30);
    }
    assert.equal(await readFile(verifying, "utf8"), "ready\n");
    await post(configUrl, { repository: directory, targetBranch: "release" });
    await writeFile(resume, "go");
    assert.match((await (await changeTarget).json()).error, /合入配置已更改/);
    assert.equal(await readFile(join(directory, "list.txt"), "utf8"), "1\n");
    await post(configUrl, { repository: directory, targetBranch: "main" });
    const combined = await settled(
      await tool.execute({
        ...request,
        mergeChecks: [{ name: "once", command: `git rev-parse HEAD >> "${once}" && grep v1 list.txt` }],
        ledger: { summary: "更新规则" }
      })
    );
    assert.equal(combined.merge.state, "merged", JSON.stringify(combined));
    assert.equal(combined.merge.acceptance.ledger.summary, "更新规则");
    assert.deepEqual((await readFile(once, "utf8")).trim().split(/\s+/), [combined.merge.mergeCommit]);
    // Advance the target during verification. Its new files must be included in a second run.
    const ahead = await selfChecked("目标推进", "v2\n");
    const advance = `if test ! -f upstream.txt; then echo up > "${directory}/upstream.txt" && git -C "${directory}" add upstream.txt && git -C "${directory}" commit -m upstream; fi; git rev-parse HEAD >> "${once}"; test -f upstream.txt && echo integrated || echo initial`;
    const moved = await settled(
      await tool.execute({
        ...request,
        developmentId: ahead.developmentId,
        mergeChecks: [{ name: "advance", command: advance }]
      })
    );
    assert.equal(moved.merge.state, "merged", JSON.stringify(moved));
    assert.equal((await readFile(once, "utf8")).trim().split(/\s+/).length, 3);
    assert.match(moved.merge.checks[0].output, /integrated/);
    assert.equal(await readFile(join(directory, "upstream.txt"), "utf8"), "up\n");

    // A command which changes tracked inputs on the second pass cannot approve the old tree.
    const drift = await selfChecked("重跑漂移", "broken\n");
    await git(directory, ["commit", "--allow-empty", "-m", "newer target"]);
    const oldTarget = (await git(directory, ["rev-parse", "HEAD"])).stdout;
    const rejected = await settled(
      await tool.execute({
        ...request,
        developmentId: drift.developmentId,
        mergeChecks: [
          {
            name: "drift",
            command: `if test "$(git rev-parse HEAD)" != "$(git -C "${drift.checkout}" rev-parse HEAD)"; then echo rewritten > list.txt; fi`
          }
        ]
      })
    );
    assert.equal(rejected.merge.state, "check_failed", JSON.stringify(rejected.merge));
    assert.equal((await git(directory, ["rev-parse", "HEAD"])).stdout, oldTarget);
    assert.match(rejected.merge.detail, /已跟踪/);

    // A missing setup step can be fixed without repeating self-review, ledger or retro work.
    const quiet = await selfChecked("第一项", "1\n2\n", "a".repeat(999) + "🥲\n规格");
    const attempt = await settled(
      await tool.execute({
        action: "request_merge",
        developmentId: quiet.developmentId,
        checks: quiet.checks,
        mergeChecks: [{ name: "setup", command: "test -e .ready" }]
      })
    );
    assert.equal(attempt.merge.state, "check_failed");
    const changed = await settled(
      await tool.execute({
        action: "request_merge",
        developmentId: quiet.developmentId,
        mergeChecks: [{ name: "generated", command: "echo dirty >> list.txt" }]
      })
    );
    assert.equal(changed.merge.state, "check_failed");
    assert.deepEqual(changed.merge.reasons, ["candidate_changed"]);
    assert.match(
      (await tool.execute({ action: "get", developmentId: quiet.developmentId })).next,
      /tracked files/
    );
    const plain = await settled(
      await tool.execute({
        action: "request_merge",
        developmentId: quiet.developmentId,
        mergeChecks: [{ name: "setup", command: "touch .ready && test -e .ready && rm .ready" }]
      })
    );
    assert.equal(plain.merge.state, "merged", JSON.stringify(plain.merge));
    assert.equal(plain.merge.candidate.commit, attempt.merge.candidate.commit);
    assert.equal(plain.merge.acceptance.retro.signals.failedMerges, 2);
    assert.equal(plain.merge.acceptance.ledger.history, "第一项");
    assert.deepEqual(
      { outcome: plain.merge.acceptance.retro.outcome, auto: plain.merge.acceptance.retro.auto },
      { outcome: "nothing", auto: true }
    );

    // An explicit retro may still record pitfalls after a failure.
    const noisy = await selfChecked("第二项", "1\n2\n3\n");
    const failed = await settled(
      await tool.execute({
        action: "request_merge",
        developmentId: noisy.developmentId,
        checks: noisy.checks,
        ledger: { summaryUnchanged: "测试不改现状", history: "测试合入", descriptionUnchanged: true },
        mergeChecks: [{ name: "fails", command: "false" }]
      })
    );
    assert.equal(failed.merge.state, "check_failed");
    const { next } = await tool.execute({ action: "get", developmentId: noisy.developmentId });
    assert.doesNotMatch(next, /load the retro/);
    assert.match(next, /mergeChecks/);

    // The retro writes its pitfalls on top of the approved version; only that directory may change.
    await mkdir(join(noisy.checkout, "docs", "pitfalls"), { recursive: true });
    await writeFile(join(noisy.checkout, "docs", "pitfalls", "merge.md"), entry({ sources: "第二项" }));
    await writeFile(
      join(noisy.checkout, PITFALLS_INDEX),
      indexFor(pitfallAnchor("合入检查在组合版本上运行"))
    );
    await git(noisy.checkout, ["add", "."]);
    await git(noisy.checkout, ["commit", "-m", "docs(pitfalls): merge checks"]);
    await assert.rejects(
      tool.execute({
        action: "request_merge",
        developmentId: noisy.developmentId,
        ledger: { summaryUnchanged: "测试不改现状", history: "测试合入", descriptionUnchanged: true },
        mergeChecks,
        retro: { pitfalls: "新增一条：合入检查命令在组合版本上运行" }
      }),
      /坑点格式不符[^]*Sources 须写需求标题和日期/
    );
    await writeFile(
      join(noisy.checkout, "docs", "pitfalls", "merge.md"),
      entry({ sources: "第二项，2026-11-22" })
    );
    await git(noisy.checkout, ["commit", "-am", "docs(pitfalls): date the source"]);
    await assert.rejects(
      tool.execute({
        action: "request_merge",
        developmentId: noisy.developmentId,
        ledger: { summaryUnchanged: "测试不改现状", history: "测试合入", descriptionUnchanged: true },
        mergeChecks,
        retro: { nothing: "没有要记的" }
      }),
      /用 retro\.pitfalls 说明写了哪些坑点/
    );
    const improvement = { title: "合入检查加环境预检", content: "第一条合入检查先确认依赖已装。" };
    const merged = await settled(
      await tool.execute({
        action: "request_merge",
        developmentId: noisy.developmentId,
        ledger: { summaryUnchanged: "测试不改现状", history: "测试合入", descriptionUnchanged: true },
        mergeChecks,
        retro: { pitfalls: "新增一条：合入检查命令在组合版本上运行", improvements: [improvement] }
      })
    );
    assert.equal(merged.merge.state, "merged", JSON.stringify(merged.merge));
    assert.equal(merged.merge.acceptance.retro.signals.failedMerges, 1);
    assert.notEqual(merged.merge.acceptance.approvedCommit, merged.merge.candidate.commit);
    assert.match(await git(directory, ["show", `main:${PITFALLS_INDEX}`]).then((r) => r.stdout), /Pitfalls/);
    const { view } = await tool.execute({ action: "get", developmentId: noisy.developmentId, full: true });
    assert.equal(view.retro.outcome, "pitfalls", "the delivery shows the retro");

    // The retro's environment improvement stays in the backlog until requested.
    const [registered] = merged.merge.acceptance.retro.improvements;
    assert.equal(registered.title, improvement.title);
    const { requirement: created } = await post(
      `/api/projects/${encodeURIComponent(project.projectId)}/ledger`,
      {
        action: "get",
        requirementId: registered.requirementId
      }
    );
    assert.deepEqual(created.source, {
      kind: "internal",
      reference: `retro:${requirementIds.get("第二项")}`
    });
    const after = await tool.execute({ action: "get", developmentId: noisy.developmentId });
    assert.doesNotMatch(
      after.next,
      new RegExp(`develop the environment improvements[^]*${registered.requirementId}`)
    );

    // An improvement's own retro keeps pitfalls only.
    const { development: nested } = await tool.execute({
      action: "create",
      request: "这个功能",
      requirementId: registered.requirementId,
      goal: improvement.title,
      completionCriteria: [improvement.title],
      route: "quick"
    });
    await writeFile(join(nested.workspace.directory, "list.txt"), "precheck\n");
    await git(nested.workspace.directory, ["commit", "-am", "precheck"]);
    await assert.rejects(
      tool.execute({
        action: "request_merge",
        developmentId: nested.developmentId,
        checks: [{ name: "list", command: "cat list.txt", exitCode: 0, output: "precheck" }],
        ledger: { summaryUnchanged: "测试不改现状", history: "测试合入", descriptionUnchanged: true },
        mergeChecks,
        retro: { nothing: "没有坑", improvements: [{ title: "再改", content: "再改" }] }
      }),
      /复盘登记的环境改进[^]*不能再登记改进/
    );

    // Anything outside the pitfalls after approval still voids it.
    const third = await selfChecked("第三项", "1\n2\n3\n4\n");
    // A malformed ledger is refused after the self-check was bound to the exact candidate.
    await assert.rejects(
      tool.execute({
        action: "request_merge",
        developmentId: third.developmentId,
        checks: third.checks,
        ledger: { summary: "invalid", summaryUnchanged: "invalid" },
        mergeChecks
      }),
      /summaryUnchanged/
    );
    await writeFile(join(third.checkout, "list.txt"), "changed after the self-check\n");
    await git(third.checkout, ["commit", "-am", "late change"]);
    await assert.rejects(
      tool.execute({ action: "request_merge", developmentId: third.developmentId, mergeChecks }),
      /self_check_stale/
    );
  }
);

test(
  "a Quick check interrupted by a backend restart wakes Main once and releases the detached checkout",
  { timeout: 60_000 },
  async (t) => {
    const dashboard = await startDashboard({ defaultProject: false });
    t.after(() => dashboard.stop());
    const directory = await repository(dashboard.root, { "list.txt": "1\n" });
    const post = async (path, body) => {
      const response = await fixtureFetch(dashboard.base + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });
      const value = await response.json();
      assert.ok(response.ok, JSON.stringify(value));
      return value;
    };
    const {
      project: { projectId }
    } = await post("/api/projects", { projectName: "重启", projectDirectory: directory });
    const {
      requirement: { requirementId }
    } = await post("/api/projects/" + projectId + "/ledger", {
      action: "create",
      title: "自查",
      summary: "自查"
    });
    const { taskId } = await post("/api/tasks", { projectId, goal: "自查" });
    const { LocalWorkspaceStore } = await import("../dist/src/workspace/workspace-store.js");
    const store = new LocalWorkspaceStore(dashboard.workspaceRoot);
    await store.createRun(taskId, "run-test");
    await store.updateTask(taskId, { activeRunId: "run-test" });
    const inbox = join(dashboard.workspaceRoot, taskId, "runs/run-test/agents/main/inbox-store.json");
    const tool = createProjectDevelopmentTool({
      taskId,
      token: await servingToken(dashboard.root),
      dashboardUrl: dashboard.base
    });
    const { development } = await tool.execute({
      action: "create",
      goal: "自查",
      requirementId,
      request: "自查",
      completionCriteria: ["自查"],
      route: "quick"
    });
    const { developmentId, workspace } = development;
    await writeFile(join(workspace.directory, "list.txt"), "2\n");
    await git(workspace.directory, ["commit", "-am", "two"]);
    const marker = join(dashboard.root, "started");
    const request = { action: "request_merge", developmentId, selfCheck: true };
    const pending = await tool.execute({
      ...request,
      mergeChecks: [{ name: "wait", command: `echo running > "${marker}"; sleep 2` }]
    });
    assert.equal(pending.pending, true);
    async function waitFor(ready) {
      for (let i = 0; i < 200; i++) {
        if (await ready()) return;
        await delay(30);
      }
      assert.fail("missing check event");
    }
    const notices = async () =>
      (await readFile(inbox, "utf8").catch(() => "")).match(/development\.merge_\w+/g) ?? [];
    const worktrees = async () => (await git(directory, ["worktree", "list", "--porcelain"])).stdout;
    await waitFor(() =>
      readFile(marker).then(
        () => true,
        () => false
      )
    );
    assert.match(await worktrees(), /merges\/verify_/);
    await dashboard.restart();
    await waitFor(async () => (await notices()).length && !(await worktrees()).includes("merges/verify_"));
    assert.deepEqual(await notices(), ["development.merge_interrupted"]);
    assert.equal((await git(directory, ["show", "main:list.txt"])).stdout, "1\n");
    await dashboard.restart();
    await tool.execute({ ...request, mergeChecks: [{ name: "retry", command: "test -f list.txt" }] });
    await waitFor(async () => (await notices()).length >= 2);
    assert.deepEqual(await notices(), ["development.merge_interrupted", "development.merge_finished"]);
    assert.equal((await git(directory, ["show", "main:list.txt"])).stdout, "2\n");
  }
);
