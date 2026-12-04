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

/** Answer the one pending request once it appears; askhuman blocks until then. */
async function answerWhenAsked(human, answer, afterMs = 0) {
  for (;;) {
    const [request] = await human.list("task", "pending");
    if (request) {
      await new Promise((resolve) => setTimeout(resolve, afterMs));
      return human.answer("task", request.requestId, answer);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("askhuman waits with no deadline and never proceeds on the recommendation", async (t) => {
  const f = await fixture(t);
  const [result] = await Promise.all([
    f.tool.execute(
      "ask",
      { questions: [{ question: "格式？", options: [" ", "Markdown", "PDF"], recommended: [1] }] },
      undefined,
      undefined,
      f.ctx
    ),
    // Well past the old one-minute-scaled test deadlines, the question is still open.
    answerWhenAsked(f.human, "PDF", 600)
  ]);
  const [question] = await f.human.list("task");
  assert.equal(question.options[question.recommended[0]], "Markdown");
  assert.equal(question.expiresAt, undefined);
  assert.equal(result.details.status, "answered");
  assert.equal(result.details.answer, "PDF");
});

test("several questions are one request with one answer", async (t) => {
  const f = await fixture(t);
  const [result] = await Promise.all([
    f.tool.execute(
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
          { question: "什么时候上线？", options: ["本周", "下周"] }
        ]
      },
      undefined,
      undefined,
      f.ctx
    ),
    answerWhenAsked(f.human, "1. 登录\n2. 下周")
  ]);
  const [request] = await f.human.list("task");
  assert.equal(request.question, "改哪些页面？");
  assert.equal(request.questions.length, 2);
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
