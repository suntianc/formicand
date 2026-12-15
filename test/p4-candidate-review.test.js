import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import { deferCleanup } from "./fixtures/cleanup.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { after, before, test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { startDashboard } from "./dashboard-fixture.mjs";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";
import {
  PROJECT_DATA_ENGINES,
  projectDataConfig,
  startPostgresProjectDatabase
} from "./p3-storage-fixture.mjs";
import { ProjectDataRuntime } from "../dist/src/workspace/project-data-service.js";
import { RemoteProjectDataService } from "../dist/src/workspace/project-data-remote.js";
import { backendPaths, readBackendInstance } from "../dist/src/dashboard/backend-instance.js";
import { createProjectDevelopmentService } from "../dist/src/dashboard/project-development-service.js";
import { prepareDevelopmentWorkspace } from "../dist/src/workspace/development-workspace.js";
import { prepareWorkItemSite } from "../dist/src/workspace/work-item-workspace.js";
import { saveTestConnection } from "./model-provider-fixture.mjs";
import { withoutMainState } from "./fixtures/main-state.mjs";

const run = promisify(execFile);
const git = (cwd, args) =>
  run("git", ["-C", cwd, ...args], { maxBuffer: 8 * 1024 * 1024 }).then((result) => result.stdout.trim());
const messageText = (message) =>
  typeof message.content === "string"
    ? message.content
    : (message.content ?? []).map((part) => part.text ?? "").join("");
const lastToolText = (body) => messageText(body.messages.findLast((message) => message.role === "tool"));
const toolJson = (body) => {
  const result = body.messages.findLast((message) => message.role === "tool");
  const value = withoutMainState(messageText(result));
  try {
    return JSON.parse(value);
  } catch (cause) {
    const call = body.messages
      .findLast((message) => message.tool_calls?.some((item) => item.id === result.tool_call_id))
      ?.tool_calls.find((item) => item.id === result.tool_call_id);
    throw new Error(`${call?.function.name ?? "Unknown tool"} returned invalid JSON: ${value}`, { cause });
  }
};
const userText = (body) =>
  body.messages
    .filter((message) => message.role === "user")
    .map(messageText)
    .join("\n");
const client = (dashboard) => async (path, body, method) => {
  const response = await fixtureFetch(`${dashboard.base}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, body: await response.json() };
};

const waitFor = async (check, message, timeout = 30_000) => {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail(message);
};

const settle = async (request, taskId, requests, timeout = 120_000) => {
  let progress;
  let until = Date.now() + timeout;
  while (Date.now() < until) {
    const detail = await request(`/api/tasks/${taskId}`);
    if (detail.status === 200 && !detail.body.runtime.active && detail.body.task.status === "completed")
      return detail.body;
    const steps = JSON.stringify(requests);
    if (steps !== progress) {
      progress = steps;
      until = Date.now() + timeout;
    }
    await delay(100);
  }
  assert.fail(`Main ${taskId} did not settle after provider steps ${progress}`);
};

async function makeRepository(directory) {
  await mkdir(directory, { recursive: true });
  await git(directory, ["init", "-b", "main"]);
  await git(directory, ["config", "user.email", "fixture@example.test"]);
  await git(directory, ["config", "user.name", "Fixture"]);
  await git(directory, ["config", "core.autocrlf", "false"]);
  await writeFile(join(directory, "tracked.txt"), "committed\n");
  await writeFile(
    join(directory, "AGENTS.md"),
    "## 独立审查\n\n| 路径 | 原因 |\n| --- | --- |\n| export.txt | 报表格式 |\n"
  );
  await git(directory, ["add", "."]);
  await git(directory, ["commit", "-m", "baseline"]);
  return directory;
}

test(
  "a frozen Git candidate receives the submitted verdict, a fix, re-review and drift detection",
  { timeout: 300_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "formicand-p4-review-"));
    const repository = await makeRepository(join(root, "repository"));
    const baselineHead = await git(repository, ["rev-parse", "HEAD"]);
    const dashboard = await startDashboard({
      defaultProject: false,
      env: {
        FORMICAND_PROJECT_WRITE: "1",
        FORMICAND_DISABLE_MAIN_GUARDIAN: "1",
        FORMICAND_DISABLE_SESSION_TITLES: "1"
      }
    });
    deferCleanup(t, async () => {
      await dashboard.stop();
      await rm(root, { recursive: true, force: true });
    });
    const request = client(dashboard);
    const created = await request("/api/projects", {
      projectName: "候选审查项目",
      projectDirectory: repository
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const project = created.body.project;
    const requirement = await request(`/api/projects/${encodeURIComponent(project.projectId)}/ledger`, {
      action: "create",
      title: "报表导出加合计行",
      summary: "导出文件须包含合计行。"
    });
    assert.equal(requirement.status, 201, JSON.stringify(requirement.body));
    const merge = await request(`/api/projects/${encodeURIComponent(project.projectId)}/merge-config`, {
      repository,
      targetBranch: "main"
    });
    assert.equal(merge.status, 200, JSON.stringify(merge.body));
    const requirementId = requirement.body.requirement.requirementId;
    const taskId = "candidate-review";
    const task = await request("/api/tasks", {
      taskId,
      goal: "完成报表导出审查",
      projectId: project.projectId
    });
    assert.equal(task.status, 201, JSON.stringify(task.body));

    const failures = [];
    const requests = { main: 0, a: 0, b: 0, c: 0, d: 0 };
    const calls = {};
    let integration = "";
    let developmentId = "";
    let reviewId1 = "";
    let reviewId2 = "";
    let candidate1 = "";
    let reviewId3 = "";
    let findingId = "";
    let failTest;
    // Tool results are brief; the full records are read from the backend.
    const reviewRecord = async (reviewId) =>
      (await request(`/api/tasks/${taskId}/reviews`, { action: "get", reviewId })).body.review;
    const scriptFailure = new Promise((_, reject) => {
      failTest = reject;
    });
    const identity = (body) => {
      const system = body.messages
        .filter((message) => ["system", "developer"].includes(message.role))
        .map(messageText)
        .join("\n");
      if (!system.includes("You are a Formicand Subagent")) return "main";
      const match = userText(body).match(/工作项 ([A-D])/);
      return match ? match[1].toLowerCase() : "unknown";
    };
    let awaitedCall;
    const waitForCall = (callId) => {
      awaitedCall = callId;
      return { name: "wait_for_subagents", arguments: { callIds: [callId], timeoutMs: 60_000 } };
    };
    const provider = await modelProtocolFixture("openai-completions", async (body) => {
      try {
        const role = identity(body);
        if (role === "main" && !body.messages.some((message) => message.role === "tool"))
          return { name: "load_skill", arguments: { name: "requirement-delivery", mode: "development" } };
        if (role === "main" && awaitedCall) {
          const waited = toolJson(body);
          const item = waited.calls.find((entry) => entry.callId === awaitedCall);
          assert.ok(item, `wait returned no status for ${awaitedCall}`);
          assert.ok(["queued", "leased", "completed"].includes(item.status), JSON.stringify(item));
          // A callback or timeout can return before this particular Reviewer or Executor finishes.
          if (waited.pending.includes(awaitedCall)) return waitForCall(awaitedCall);
          assert.equal(item.status, "completed");
          awaitedCall = undefined;
        }
        const step = requests[role]++;
        if (role === "main") {
          if (step === 0) {
            assert.ok(body.tools.some((tool) => tool.function.name === "project_development"));
            return {
              name: "project_development",
              arguments: {
                action: "create",
                requirementId,
                goal: "导出文件包含 header、数据行与合计行",
                completionCriteria: ["第一行为 header", "最后一行为 total"]
              }
            };
          }
          if (step === 1) {
            const development = toolJson(body).development;
            integration = development.workspace.directory;
            developmentId = development.developmentId;
            assert.ok(!integration.startsWith(`${repository}${sep}`));
            return {
              name: "call_subagent",
              arguments: {
                task: "执行者工作项 A：在需求现场生成 export.txt，第一行 header，第二行数据。",
                role: "executor",
                developmentId
              }
            };
          }
          if (step === 2) {
            calls.a = toolJson(body);
            assert.equal(calls.a.accepted, true);
            assert.equal(calls.a.role, "executor");
            assert.notEqual(calls.a.workspace, integration);
            return waitForCall(calls.a.callId);
          }
          if (step === 3) {
            return {
              name: "bash",
              arguments: {
                command: [
                  "set -e",
                  `cd "${integration}"`,
                  `cp "${calls.a.workspace}/export.txt" .`,
                  "git add -A",
                  'git commit -m "collect A" >/dev/null',
                  "echo COLLECTED"
                ].join(" && ")
              }
            };
          }
          if (step === 4) {
            assert.match(lastToolText(body), /COLLECTED/);
            candidate1 = await git(integration, ["rev-parse", "HEAD"]);
            return {
              name: "bash",
              arguments: {
                command: `cd "${integration}" && test "$(head -1 export.txt)" = header && echo SELF_OK`
              }
            };
          }
          if (step === 5) {
            assert.match(lastToolText(body), /SELF_OK/);
            return { name: "project_development", arguments: { action: "get", developmentId } };
          }
          if (step === 6) {
            // A brief read names the record and its checkout, not the goal Main wrote.
            const development = toolJson(body).development;
            assert.equal(development.developmentId, developmentId);
            assert.equal(development.workspace.directory, integration);
            assert.equal(development.goal, undefined);
            // The independent channel is recorded with the freeze; Main does not record it first.
            return {
              name: "project_development",
              arguments: {
                action: "freeze_candidate",
                developmentId
              }
            };
          }
          if (step === 7) {
            const review = toolJson(body).review;
            reviewId1 = review.reviewId;
            assert.equal(review.state, "in_review");
            assert.equal(review.commit, candidate1);
            const record = await reviewRecord(reviewId1);
            assert.equal(record.candidate.commit, candidate1);
            return {
              name: "call_subagent",
              arguments: {
                task: `审查者工作项 B：独立核验候选 ${reviewId1} 的导出格式与完成标准。`,
                role: "reviewer",

                reviewId: reviewId1
              }
            };
          }
          if (step === 8) {
            calls.b = toolJson(body);
            assert.equal(calls.b.role, "reviewer");
            assert.notEqual(calls.b.agentId, calls.a.agentId, "the reviewer has its own identity");
            assert.notEqual(calls.b.workspace, calls.a.workspace, "the reviewer has its own checkout");
            return waitForCall(calls.b.callId);
          }
          if (step === 9) {
            // The program binds the finished Reviewer and imports its findings
            // before it calls Main back.
            await waitFor(
              async () => (await reviewRecord(reviewId1)).reviewer?.callId === calls.b.callId,
              "the finished Reviewer was not imported"
            );

            const first = await reviewRecord(reviewId1);
            assert.equal(first.state, "failed");
            assert.equal(first.findings[0].basis, "CC2");
            findingId = first.findings[0].findingId;
            return {
              name: "bash",
              arguments: { command: 'echo total >> export.txt && git commit -am "add total"' }
            };
          }
          if (step === 10)
            return {
              name: "project_development",
              arguments: { action: "freeze_candidate", developmentId, previousReviewId: reviewId1 }
            };
          if (step === 11) {
            reviewId2 = toolJson(body).review.reviewId;
            return {
              name: "call_subagent",
              arguments: { task: "审查者工作项 C，核验合计行", role: "reviewer", reviewId: reviewId2 }
            };
          }
          if (step === 12) {
            calls.c = toolJson(body);
            return waitForCall(calls.c.callId);
          }
          if (step === 13) {
            const reviewed = await reviewRecord(reviewId2);
            assert.equal(reviewed.state, "passed", JSON.stringify(reviewed));
            assert.deepEqual(reviewed.changedPaths, ["export.txt"]);
            return {
              name: "project_development",
              arguments: { action: "freeze_candidate", developmentId, previousReviewId: reviewId2 }
            };
          }
          if (step === 14) {
            reviewId3 = toolJson(body).review.reviewId;
            return {
              name: "call_subagent",
              arguments: { task: "审查者工作项 D，再次核验", role: "reviewer", reviewId: reviewId3 }
            };
          }
          if (step === 15) {
            calls.d = toolJson(body);
            return waitForCall(calls.d.callId);
          }
          return { text: "完成核验" };
        }
        if (role === "a") {
          if (step === 0) {
            assert.equal(
              body.messages.filter((message) => message.role === "user").length,
              1,
              "the first call starts from a fresh transcript"
            );
            return {
              name: "write",
              arguments: { path: "export.txt", content: "header\nbody\n" }
            };
          }
          if (step === 1) return { text: "A 完成：已写入 export.txt，首行 header。" };
        }
        if (role === "b") {
          assert.match(userText(body), /报表格式/);
          // A Reviewer holds no write/edit tool by design; its own checkout is
          // written through the shell it does hold.
          if (step === 0)
            return {
              name: "bash",
              arguments: {
                command: "mkdir -p evidence && echo failure > evidence/failure.log"
              }
            };
          if (step === 1) {
            assert.doesNotMatch(
              lastToolText(body),
              /Command exited with code|not recognized|No such file|command not found/i,
              "Reviewer must record its evidence"
            );
            return {
              name: "bash",
              arguments: { command: 'test "$(tail -1 export.txt)" = total' }
            };
          }
          if (step === 2)
            return {
              name: "submit_review",
              arguments: {
                verdict: "changes_requested",
                findings: [
                  {
                    title: "导出缺少合计行",
                    location: "export.txt:3",
                    evidence: "tail -1 export.txt 输出 body；完成标准要求最后一行为 total。",
                    blocking: true,
                    basis: "CC2"
                  }
                ]
              }
            };
          return {
            text: "候选违反完成标准：export.txt 末行为 body，应为 total；失败原件见 evidence/failure.log。"
          };
        }
        if (role === "c") {
          if (step === 0)
            return {
              name: "bash",
              arguments: { command: 'test "$(tail -1 export.txt)" = total && echo REVIEW_OK' }
            };
          if (step === 1)
            return {
              name: "submit_review",
              arguments: {
                verdict: "pass",
                findings: [],
                previousFindings: [{ findingId, fixed: true, evidence: "tail -1 export.txt 输出 total" }]
              }
            };
          return { text: "复审通过：export.txt 末行为 total，原发现已修复。" };
        }
        // Reviewer D changes the combined version it should only examine.
        if (step === 0)
          return {
            name: "bash",
            arguments: { command: 'printf "tampered\\n" >> export.txt && echo TAMPERED' }
          };
        if (step === 1) return { name: "submit_review", arguments: { verdict: "pass", findings: [] } };
        return { text: "组合版本核对通过。" };
      } catch (error) {
        failures.push(error.stack ?? error.message);
        failTest(error);
        return { text: "候选审查夹具失败。" };
      }
    });
    deferCleanup(t, async () => {
      await provider.close();
    });
    const saved = await saveTestConnection(request, {
      profileName: "本地夹具",
      baseUrl: provider.baseUrl,
      model: "protocol-fixture",
      api: "openai-completions",
      supportsReasoningEffort: false,
      supportsImages: false,
      apiKey: "native-execution-local-key"
    });
    assert.equal(saved.status, 200, JSON.stringify(saved));

    const started = await request(`/api/tasks/${taskId}/run`, {
      prompt: "完成报表开发，修复审查发现并复审。"
    });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await Promise.race([settle(request, taskId, requests), scriptFailure]);
    assert.deepEqual(failures, [], failures.join("\n"));

    assert.equal((await reviewRecord(reviewId3)).state, "drifted");
    assert.equal(existsSync(calls.d.workspace), false);
    assert.equal(await readFile(join(integration, "export.txt"), "utf8"), "header\nbody\ntotal\n");
    // The Reviewer session is a real, separate work item; its checkout is not
    // the dependency integration site or the user's repository.
    assert.notEqual(calls.b.agentId, calls.a.agentId);
    assert.notEqual(calls.c.agentId, calls.a.agentId);
    assert.notEqual(calls.b.workspace, integration);
    // The user's own working tree was never touched.
    assert.equal(await git(repository, ["rev-parse", "HEAD"]), baselineHead);
    assert.equal(await readFile(join(repository, "tracked.txt"), "utf8"), "committed\n");
  }
);

/**
 * The same review records on SQLite and PostgreSQL, with a backup/restore and
 * a restart in between. The candidate and the Reviewer's checkout are real
 * worktrees; only the model session is represented by the recorded call facts.
 */
let postgres;

before(
  async () => {
    postgres = await startPostgresProjectDatabase();
  },
  { timeout: 180_000 }
);

after(async () => {
  await postgres?.stop();
});

for (const engine of PROJECT_DATA_ENGINES) {
  test(`${engine}: review plans, fixed candidates and findings survive restart and backup`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), `formicand-p4-review-${engine}-`));
    deferCleanup(t, () => rm(root, { recursive: true, force: true }));
    const repository = await makeRepository(join(root, "repository"));
    const developmentRoot = join(root, "development-workspaces");
    const runtime = new ProjectDataRuntime({
      config:
        engine === "sqlite"
          ? { sqlite: { path: join(root, "project-data.sqlite") } }
          : projectDataConfig(engine, { postgres }),
      configPath: join(root, "config.json"),
      dataRoot: root,
      env: {}
    });
    let runtimeClosed = false;
    deferCleanup(t, async () => {
      if (!runtimeClosed) await runtime.close();
    });
    const gateway = await runtime.service();
    await gateway.ensureProject({
      projectId: "project-review",
      projectName: "审查项目",
      projectDirectory: repository,
      backendId: "backend-review"
    });
    const requirement = await gateway.createRequirement("project-review", {
      title: "审查契约",
      content: "验证审查记录。"
    });
    await gateway.setMergeConfig(
      "project-review",
      { repository, targetBranch: "main", executionBackendId: "backend-review" },
      "backend-review"
    );
    const calls = {};
    const service = createProjectDevelopmentService({
      runtime,
      backendId: "backend-review",
      developmentRoot,
      project: async (id) =>
        id === "project-review"
          ? { projectId: id, projectName: "审查项目", projectDirectory: repository }
          : undefined,
      taskProject: async (id) =>
        id === "task-review"
          ? { projectId: "project-review", projectName: "审查项目", projectDirectory: repository }
          : undefined,
      call: async (_taskId, callId) => calls[callId]
    });
    const development = await service.createForTask("task-review", {
      requirementId: requirement.requirementId,
      goal: "导出包含合计行",
      completionCriteria: ["最后一行为 total"]
    });
    const integration = development.workspace.directory;
    await writeFile(join(integration, "export.txt"), "header\nbody\n");
    await git(integration, ["add", "."]);
    await git(integration, ["commit", "-m", "candidate one"]);
    const candidateOne = await git(integration, ["rev-parse", "HEAD"]);

    await service.setReviewPlanForTask("task-review", {
      developmentId: development.developmentId,
      channel: "independent",
      basis: "需要独立核验",
      checks: [{ name: "自检", command: "head -1 export.txt", exitCode: 0, output: "header" }]
    });
    let review = await service.startReviewForTask("task-review", {
      developmentId: development.developmentId
    });
    assert.equal(review.candidate.commit, candidateOne);
    const reviewerSite = join(developmentRoot, "work-items", "call-reviewer");
    await prepareWorkItemSite({
      developmentDirectory: integration,
      directory: reviewerSite,
      branch: "formicand/work/call-reviewer"
    });
    calls["call-reviewer"] = {
      callId: "call-reviewer",
      agentId: "subagent-reviewer",
      role: "reviewer",

      reviewId: review.reviewId,
      review: {
        verdict: "changes_requested",
        report: "缺少合计行",
        findings: [
          {
            title: "缺少合计行",
            basis: "CC1",
            location: "export.txt:1",
            evidence: "缺少合计行",
            blocking: true
          }
        ]
      },
      workspace: reviewerSite,
      developmentId: development.developmentId,
      status: "completed"
    };
    review = await service.attachReviewerForTask("task-review", {
      reviewId: review.reviewId,
      callId: "call-reviewer"
    });
    const findingId = review.findings[0].findingId;
    assert.equal(review.state, "failed");

    // Backup includes the new shared tables; restoring removes a later review.
    const backupPath = join(root, `review-backup-${engine}.json`);
    const backup = await gateway.backupTo(backupPath);
    assert.equal(backup.counts.project_data_development_review_plans, 1);
    assert.equal(backup.counts.project_data_development_reviews, 1);
    await writeFile(join(integration, "later.txt"), "later\n");
    await git(integration, ["add", "."]);
    await git(integration, ["commit", "-m", "candidate two"]);
    const later = await service.startReviewForTask("task-review", {
      developmentId: development.developmentId,
      previousReviewId: review.reviewId
    });
    assert.equal((await service.queryReviewsForTask("task-review")).length, 2);
    const restored = await gateway.restoreFrom(backupPath);
    assert.equal(restored.counts.project_data_development_reviews, 1);
    assert.equal((await service.queryReviewsForTask("task-review")).length, 1);

    await runtime.close();
    runtimeClosed = true;
    const reopened = new ProjectDataRuntime({
      config:
        engine === "sqlite"
          ? { sqlite: { path: join(root, "project-data.sqlite") } }
          : projectDataConfig(engine, { postgres }),
      configPath: join(root, "config.json"),
      dataRoot: root,
      env: {}
    });
    deferCleanup(t, () => reopened.close());
    const afterRestart = await reopened.service();
    const reads = await afterRestart.queryReviews("project-review", development.developmentId);
    assert.equal(reads.length, 1);
    assert.equal(reads[0].reviewId, review.reviewId);
    assert.equal(reads[0].candidate.commit, candidateOne);
    assert.equal(reads[0].findings[0].findingId, findingId);

    assert.equal(reads[0].verdict.summary, "缺少合计行");
    const afterPlan = await afterRestart.reviewPlan("project-review", development.developmentId);
    assert.equal(afterPlan.channel, "independent");
    // The later candidate's review was the one the restore removed.
    assert.equal(later.reviewId === reads[0].reviewId, false);
  });
}

/**
 * A secondary backend's review writes travel through the authority.
 *
 * The service runs where the checkout and the Git facts live; the shared plan,
 * candidate, findings and rulings are stored by the authority. This is the
 * remote gateway path #01 established, now carrying review records.
 */
test("a remote backend writes review facts through the authority and reads them back", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-p4-review-remote-"));
  const repository = await makeRepository(join(root, "repository"));
  const dashboard = await startDashboard({ defaultProject: false });
  deferCleanup(t, async () => {
    await dashboard.stop();
    await rm(root, { recursive: true, force: true });
  });
  const request = client(dashboard);
  const project = (
    await request("/api/projects", { projectName: "远端审查项目", projectDirectory: repository })
  ).body.project;
  const requirement = (
    await request(`/api/projects/${encodeURIComponent(project.projectId)}/ledger`, {
      action: "create",
      title: "远端审查",
      summary: "远端写入审查记录。"
    })
  ).body.requirement;
  const instance = await readBackendInstance(backendPaths(join(dashboard.root, "home")));
  assert.ok(instance.value?.token);
  const remote = await RemoteProjectDataService.open({
    url: dashboard.base,
    token: instance.value.token,
    backendId: "backend_remote_review",
    source: "p4-review-test"
  });
  deferCleanup(t, () => remote.close());
  const calls = {};
  const remoteRoot = join(root, "remote");
  const service = createProjectDevelopmentService({
    runtime: { service: async () => remote },
    backendId: "backend_remote_review",
    developmentRoot: join(remoteRoot, "development-workspaces"),
    project: async (id) =>
      id === project.projectId
        ? { projectId: id, projectName: "远端审查项目", projectDirectory: repository }
        : undefined,
    taskProject: async (id) =>
      id === "task-remote"
        ? { projectId: project.projectId, projectName: "远端审查项目", projectDirectory: repository }
        : undefined,
    call: async (_taskId, callId) => calls[callId]
  });
  await service.setMergeConfig(project.projectId, { repository, targetBranch: "main" });
  const development = await service.create(project.projectId, {
    requirementId: requirement.requirementId,
    goal: "远端候选审查",
    completionCriteria: ["导出包含数据行"]
  });
  assert.equal(development.workspace.state, "ready");
  const integration = development.workspace.directory;
  await writeFile(join(integration, "export.txt"), "header\ndata\n");
  await git(integration, ["add", "."]);
  await git(integration, ["commit", "-m", "remote candidate"]);
  const candidate = await git(integration, ["rev-parse", "HEAD"]);

  await service.setReviewPlan(project.projectId, {
    developmentId: development.developmentId,
    channel: "independent",
    basis: "远端记录",
    checks: [{ name: "远端自检", command: "head -1 export.txt", exitCode: 0, output: "header" }]
  });
  let review = await service.startReview(project.projectId, {
    developmentId: development.developmentId
  });
  assert.equal(review.candidate.commit, candidate);
  const reviewerSite = join(remoteRoot, "development-workspaces", "work-items", "call-remote-reviewer");
  await prepareWorkItemSite({
    developmentDirectory: integration,
    directory: reviewerSite,
    branch: "formicand/work/call-remote-reviewer"
  });
  calls["call-remote-reviewer"] = {
    callId: "call-remote-reviewer",
    agentId: "subagent-remote-reviewer",
    role: "reviewer",

    reviewId: review.reviewId,
    review: {
      verdict: "pass",
      report: "远端通过",
      findings: [{ title: "建议", location: "export.txt", blocking: false, evidence: "建议" }]
    },
    workspace: reviewerSite,
    developmentId: development.developmentId,
    status: "completed"
  };
  review = await service.attachReviewer(project.projectId, "task-remote", {
    reviewId: review.reviewId,
    callId: "call-remote-reviewer"
  });
  assert.equal(review.reviewer.agentId, "subagent-remote-reviewer");
  assert.equal(review.state, "passed");
  const qualification = await service.delivery(project.projectId, development.developmentId);
  assert.equal(qualification.eligible, true, JSON.stringify(qualification));
  assert.equal(qualification.approved.commit, candidate);

  // The authority holds the shared facts and reports no checkout of its own.
  const authority = await request(
    `/api/projects/${encodeURIComponent(project.projectId)}/reviews?developmentId=${encodeURIComponent(
      development.developmentId
    )}`
  );
  assert.equal(authority.status, 200, JSON.stringify(authority.body));
  assert.equal(authority.body.reviews.length, 1);
  assert.equal(authority.body.reviews[0].findings[0].blocking, false);
  assert.equal(authority.body.qualification, null);

  // A review already opened cannot be replaced by a no-Reviewer channel.
  await assert.rejects(
    service.setReviewPlan(project.projectId, {
      developmentId: development.developmentId,
      channel: "self",
      basis: "试图绕过已有审查",
      checks: [{ name: "检查", command: "head -1 export.txt", exitCode: 0, output: "header" }]
    }),
    (error) => {
      assert.equal(error.code, "review_channel_downgrade");
      return true;
    }
  );

  // The remote reader sees the same review and its qualification.
  const remoteReviews = await remote.queryReviews(project.projectId, development.developmentId);
  assert.equal(remoteReviews.length, 1);
  assert.equal(remoteReviews[0].reviewId, review.reviewId);
  assert.equal(remoteReviews[0].verdict.summary, "远端通过");
  assert.equal(
    (await remote.reviewPlan(project.projectId, development.developmentId)).channel,
    "independent"
  );
});
