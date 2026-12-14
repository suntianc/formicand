import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { HumanRequestStore } from "../dist/src/runtime/human.js";
import { MainInboxDelivery } from "../dist/src/runtime/main-inbox-delivery.js";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";

async function fixture(t, hooks = {}) {
  const root = await mkdtemp(join(tmpdir(), "formicand-question-tool-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const task = new LocalWorkspaceStore(root);
  await task.createTask("task");
  await task.createRun("task", "run");
  const human = new HumanRequestStore(root);
  const inbox = new MainInboxDelivery(root, "task", "run");
  const tools = new Map();
  const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const { createJiti } = requirePi("jiti");
  const modulePath = resolve(".pi/runtime/tools/coordination.ts");
  const jiti = createJiti(pathToFileURL(modulePath).href, { interopDefault: true });
  const { registerCoordinationTools } = await jiti.import(modulePath);
  const events = [];
  registerCoordinationTools(
    {
      registerTool(tool) {
        tools.set(tool.name, tool);
      }
    },
    {
      taskId: "task",
      mainRunId: "run",
      workspaceRoot: root,
      runtimeEnv: {},
      humanStore: human,
      inboxDelivery: inbox,
      async flushSessionContext(ctx) {
        events.push("flushSessionContext");
        await hooks.flushSessionContext?.(ctx);
      },
      async materializeRequestSnapshot() {
        events.push("materializeRequestSnapshot");
        await hooks.materializeRequestSnapshot?.();
      },
      updateRuntime() {}
    }
  );
  return {
    human,
    inbox,
    events,
    tool: tools.get("askhuman"),
    ctx: { ui: { notify() {} }, sessionManager: { getBranch: () => [] } }
  };
}

test("aborting askhuman releases its wait promptly and clears the pending question", async (t) => {
  const f = await fixture(t);
  const controller = new AbortController();
  controller.abort();
  const started = Date.now();
  const result = await f.tool.execute(
    "ask",
    { questions: [{ question: "继续吗？" }] },
    controller.signal,
    undefined,
    f.ctx
  );
  assert.equal(result.details.status, "cancelled");
  assert.ok(Date.now() - started < 10_000, "Escape must release the open-ended wait");
  assert.deepEqual(await f.human.list("task", "pending"), []);
});

test(
  "askhuman returns a pending id before the reply; the Inbox delivers it once without choosing a default",
  { timeout: 10000 },
  async (t) => {
    const f = await fixture(t);
    const result = await f.tool.execute(
      "ask",
      { questions: [{ question: "格式？", options: [" ", "Markdown", "PDF"], recommended: [1] }] },
      undefined,
      undefined,
      f.ctx
    );
    const [question] = await f.human.list("task", "pending");
    assert.equal(question.options[question.recommended[0]], "Markdown");
    assert.equal(question.expiresAt, undefined);
    assert.equal(question.answer, undefined);
    assert.equal(result.details.status, "pending");
    assert.equal(result.details.requestId, question.requestId);
    assert.equal(await f.human.hasBlockingRequest("task"), false);
    const messages = [];
    await f.human.submitAnswer("task", question.requestId, "PDF");
    await f.human.submitAnswer("task", question.requestId, "Other");
    await f.inbox.deliver((message) => messages.push(message));
    await f.inbox.deliver((message) => messages.push(message));
    assert.equal(messages.length, 1);
    assert.equal(messages[0].details.answer, "PDF");
    assert.equal(messages[0].details.requestId, question.requestId);
  }
);

test("several questions are one request with one answer", async (t) => {
  const f = await fixture(t);
  const result = await f.tool.execute(
    "ask",
    {
      questions: [
        {
          question: "改哪些页面？",
          label: "页面",
          options: ["登录", "注册", "设置"],
          multiple: true,
          recommended: [0, 1]
        },
        { question: "什么时候上线？", required: true, options: ["本周", "下周"] }
      ]
    },
    undefined,
    undefined,
    f.ctx
  );
  const [request] = await f.human.list("task");
  assert.equal(request.question, "改哪些页面？");
  assert.equal(request.questions.length, 2);
  assert.equal(request.questions[1].required, true);
  assert.deepEqual(request.questions[0].recommended, [0, 1]);
  assert.equal(request.questions[0].multiple, true);
  assert.deepEqual(result.details.questions, ["改哪些页面？", "什么时候上线？"]);
});

test("askhuman does not publish a pending question when context flush fails", async (t) => {
  const f = await fixture(t, {
    async flushSessionContext() {
      throw new Error("simulated messages.json flush failure");
    }
  });
  await assert.rejects(
    f.tool.execute("ask", { questions: [{ question: "继续吗？" }] }, undefined, undefined, f.ctx),
    /simulated messages\.json flush failure/
  );
  assert.deepEqual(f.events, ["flushSessionContext"]);
  assert.deepEqual(await f.human.list("task", "pending"), []);
});

test("askhuman does not publish a pending question when request materialization fails", async (t) => {
  const f = await fixture(t, {
    async materializeRequestSnapshot() {
      throw new Error("simulated materialize failure");
    }
  });
  await assert.rejects(
    f.tool.execute("ask", { questions: [{ question: "继续吗？" }] }, undefined, undefined, f.ctx),
    /simulated materialize failure/
  );
  assert.deepEqual(f.events, ["flushSessionContext", "materializeRequestSnapshot"]);
  assert.deepEqual(await f.human.list("task", "pending"), []);
});
