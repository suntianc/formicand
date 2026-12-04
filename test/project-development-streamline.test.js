import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createProjectDevelopmentTool } from "../dist/src/runtime/project-development-tool.js";
import { fetchRunBackend } from "../dist/src/runtime/run-backend-endpoint.js";

/**
 * The Main tool does the bookkeeping steps itself and answers briefly. A fake
 * backend records what the tool sent, so each test reads the calls it made.
 */

async function backend(handle) {
  const calls = [];
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => {
      const body = text ? JSON.parse(text) : {};
      const kind = request.url.split("/").at(-1);
      calls.push({ kind, ...body });
      const [status, payload] = handle(kind, body) ?? [404, { error: "not found", code: "not_found" }];
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    calls,
    base: `http://127.0.0.1:${port}`,
    port,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

const record = (overrides = {}) => ({
  projectId: "project_1",
  developmentId: "development_1",
  requirementId: "requirement_1",
  requirementTitle: "导出合计行",
  goal: "导出文件带合计行",
  completionCriteria: ["最后一行是 total"],
  route: "quick",
  status: "active",
  revision: 3,
  baseline: { branch: "main", commit: "a".repeat(40) },
  workspace: {
    state: "ready",
    directory: "/w/development_1",
    branch: "formicand/d1",
    backendId: "backend_1"
  },
  ...overrides
});

const toolFor = (server) =>
  createProjectDevelopmentTool({ dashboardUrl: server.base, taskId: "task_1", token: "token" });

test("create continues the requirement's open development and prepares its checkout here", async (t) => {
  const server = await backend((kind, body) => {
    if (body.action === "find_by_requirement")
      return [200, { development: record({ workspace: undefined }) }];
    if (body.action === "ensure_workspace") return [200, { development: record() }];
    if (body.action === "next") return [200, { next: "Make the change." }];
  });
  t.after(server.close);
  const result = await toolFor(server).execute({ action: "create", requirementId: "requirement_1" });
  assert.equal(result.continued, true);
  assert.equal(result.development.developmentId, "development_1");
  assert.deepEqual(result.development.workspace, {
    state: "ready",
    directory: "/w/development_1",
    branch: "formicand/d1"
  });
  // Brief: what Main wrote itself is not echoed back.
  assert.equal(result.development.goal, undefined);
  assert.equal(result.development.baseline, undefined);
  assert.equal(result.next, "Make the change.");
  assert.deepEqual(
    server.calls.map((call) => call.action),
    ["find_by_requirement", "ensure_workspace", "next"]
  );
});

test("create stops at a withdrawn development until the user confirms it is the same work", async (t) => {
  const server = await backend((kind, body) => {
    if (body.action === "find_by_requirement")
      return [200, { development: record({ status: "withdrawn", reason: "用户不要了" }) }];
    if (body.action === "next") return [200, { next: "Withdrawn." }];
  });
  t.after(server.close);
  const result = await toolFor(server).execute({
    action: "create",
    requirementId: "requirement_1",
    request: "合计行",
    goal: "再做一次",
    completionCriteria: ["x"]
  });
  assert.match(result.note, /withdrawn[^]*continues/);
  assert.equal(result.development.reason, "用户不要了");
  assert.ok(!server.calls.some((call) => call.action === "create"), "nothing new was created");
});

test("create opens a development when the requirement has none, and needs the user's words", async (t) => {
  const server = await backend((kind, body) => {
    if (body.action === "find_by_requirement") return undefined;
    if (body.action === "create") return [201, { development: record() }];
    if (body.action === "next") return [200, { next: "Make the change." }];
  });
  t.after(server.close);
  const tool = toolFor(server);
  await assert.rejects(
    tool.execute({ action: "create", requirementId: "requirement_1" }),
    /create 需要 request/
  );
  const created = await tool.execute({
    action: "create",
    requirementId: "requirement_1",
    request: "合计行",
    goal: "导出文件带合计行",
    completionCriteria: ["最后一行是 total"]
  });
  assert.equal(created.development.developmentId, "development_1");
  assert.equal(created.continued, undefined);
  const sent = server.calls.find((call) => call.action === "create");
  assert.equal(sent.route, "quick");
});

test("freeze_candidate records the independent channel when none is recorded yet", async (t) => {
  let planned = false;
  const review = {
    reviewId: "review_1",
    developmentId: "development_1",
    kind: "independent",
    state: "in_review",
    candidate: { commit: "b".repeat(40), tree: "c".repeat(40), branch: "x", workspace: "/w" },
    findings: [],
    reworks: [],
    changedPaths: []
  };
  const server = await backend((kind, body) => {
    if (body.action === "start")
      return planned
        ? [201, { review }]
        : [409, { error: "先记录审查通道（review_plan），再冻结候选", code: "review_plan_missing" }];
    if (body.action === "plan") {
      planned = true;
      return [200, { plan: { developmentId: "development_1", channel: body.channel, checks: [] } }];
    }
    if (body.action === "next") return [200, { next: "Delegate the Reviewer." }];
  });
  t.after(server.close);
  const result = await toolFor(server).execute({
    action: "freeze_candidate",
    developmentId: "development_1",
    basis: "导出格式要独立核验"
  });
  assert.equal(result.review.reviewId, "review_1");
  assert.equal(result.review.commit, "b".repeat(40));
  assert.equal(result.review.candidate, undefined);
  const plan = server.calls.find((call) => call.action === "plan");
  assert.equal(plan.channel, "independent");
  assert.equal(plan.basis, "导出格式要独立核验");
  assert.deepEqual(
    server.calls.filter((call) => call.kind === "reviews").map((call) => call.action),
    ["start", "plan", "start"]
  );
});

test("request_merge records Main's own checks first, and a refused self check stops the request", async (t) => {
  let refuse = false;
  const server = await backend((kind, body) => {
    if (body.action === "plan")
      return refuse
        ? [409, { error: "这次改动须独立审查，不能只靠自查", code: "independent_review_required" }]
        : [200, { plan: { channel: "self", checks: body.checks } }];
    if (kind === "merges" && body.action === "request")
      return [
        200,
        {
          merge: {
            mergeId: "merge_1",
            developmentId: "development_1",
            state: "waiting",
            checks: [],
            reasons: []
          },
          pending: true
        }
      ];
  });
  t.after(server.close);
  const tool = toolFor(server);
  const checks = [{ name: "测试", command: "npm test", exitCode: 0, output: "ok" }];
  const requested = await tool.execute({
    action: "request_merge",
    developmentId: "development_1",
    checks,
    ledger: { summaryUnchanged: "不变", history: "加合计行", descriptionUnchanged: true }
  });
  assert.equal(requested.merge.mergeId, "merge_1");
  assert.match(requested.note, /wakes you/);
  const sent = server.calls.map((call) => `${call.kind}:${call.action}`);
  assert.deepEqual(sent, ["reviews:plan", "merges:request"]);
  assert.equal(server.calls[0].channel, "self");
  assert.deepEqual(server.calls[0].checks, checks);

  refuse = true;
  await assert.rejects(
    tool.execute({ action: "request_merge", developmentId: "development_1", checks }),
    /须独立审查/
  );
  assert.equal(server.calls.filter((call) => call.kind === "merges").length, 1, "no second merge request");
});

test("rule_findings rules every finding in one call and says which stood when one is refused", async (t) => {
  const finding = (findingId, ruling) => ({
    findingId,
    title: `发现 ${findingId}`,
    detail: "x".repeat(2000),
    blocking: true,
    basis: "CC1",
    state: ruling ? "fix_claimed" : "open",
    checks: [{ name: "c", exitCode: 1, output: "long output" }],
    ...(ruling ? { ruling: { decision: "fix", basis: "改", rulingId: "r" } } : {})
  });
  const server = await backend((kind, body) => {
    if (body.action === "rule_finding")
      return body.findingId === "f3"
        ? [409, { error: "依据必须是字符串", code: "invalid" }]
        : [
            200,
            {
              review: {
                reviewId: "review_1",
                state: "in_review",
                findings: [finding("f1", true), finding("f2", false)]
              }
            }
          ];
  });
  t.after(server.close);
  const tool = toolFor(server);
  const ruled = await tool.execute({
    action: "rule_findings",
    reviewId: "review_1",
    rulings: [
      { findingId: "f1", decision: "fix", basis: "改" },
      { findingId: "f2", decision: "dismiss", category: "false_positive", basis: "不成立" }
    ]
  });
  const [first, second] = ruled.review.findings;
  // A ruled finding is not repeated; an open one keeps a bounded text to rule on.
  assert.deepEqual(first.ruling, { decision: "fix" });
  assert.equal(first.detail, undefined);
  assert.equal(first.checks, undefined);
  assert.equal(second.detail.length, 1501);
  assert.equal(server.calls.length, 2);
  await assert.rejects(
    tool.execute({
      action: "rule_findings",
      reviewId: "review_1",
      rulings: [
        { findingId: "f1", decision: "fix", basis: "改" },
        { findingId: "f3", decision: "fix", basis: 1 }
      ]
    }),
    /^Error: f3：依据必须是字符串（之前的 f1 已判，不要重复）$/
  );
});

test("get with full=true returns the whole delivery view", async (t) => {
  const view = { development: record(), reviews: [], merges: [], tickets: [], stage: "developing" };
  const server = await backend((kind, body) => {
    if (kind === "deliveries" && body.action === "view") return [200, { view }];
    if (body.action === "next") return [200, { next: "n" }];
  });
  t.after(server.close);
  const result = await toolFor(server).execute({ action: "get", developmentId: "development_1", full: true });
  assert.deepEqual(result.view, view);
});

test("a call follows the backend to its new address and waits out its restart", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "formicand-endpoint-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const endpoint = join(directory, "run-endpoint.json");
  const moved = await backend(() => [200, { ok: true }]);
  t.after(moved.close);
  // The launch address is gone; the endpoint file appears only after a moment.
  setTimeout(() => {
    void writeFile(endpoint, JSON.stringify({ pid: process.pid, port: moved.port }));
  }, 300);
  const previous = process.env.FORMICAND_RUN_BACKEND_ENDPOINT;
  process.env.FORMICAND_RUN_BACKEND_ENDPOINT = endpoint;
  t.after(() => {
    if (previous === undefined) delete process.env.FORMICAND_RUN_BACKEND_ENDPOINT;
    else process.env.FORMICAND_RUN_BACKEND_ENDPOINT = previous;
  });
  const response = await fetchRunBackend(
    "http://127.0.0.1:1",
    "/api/ping",
    { method: "POST", body: "{}" },
    { timeoutMs: 2_000, reconnectMs: 5_000 }
  );
  assert.equal(response.status, 200);
  assert.equal(moved.calls.length, 1);

  // A backend that never comes back fails with a plain message, not "fetch failed".
  const gone = await backend(() => [200, {}]);
  await gone.close();
  await writeFile(endpoint, JSON.stringify({ pid: process.pid, port: gone.port }));
  await assert.rejects(
    fetchRunBackend(
      "http://127.0.0.1:1",
      "/api/ping",
      { method: "GET" },
      { timeoutMs: 500, reconnectMs: 600 }
    ),
    /连不上本机后台，等了 1 秒仍未恢复/
  );
});
