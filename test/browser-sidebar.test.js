import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserSidebar } from "../dist/src/dashboard/browser-sidebar.js";
import { RuntimeOutputRecorder } from "../dist/src/runtime/runtime-output.js";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { browserPrompt, projectBrowserHistory } from "../dist/src/runtime/browser-pages.js";
import { referencesBlock } from "../dist/src/runtime/composer-references.js";
import { startDashboard } from "./dashboard-fixture.mjs";
import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";

const quote = "回调地址必须与控制台登记的地址完全一致，包括协议、端口、路径和末尾的斜杠。";
const page = { url: "https://docs.example.test/login", title: "单点登录接入指南", tabId: 23 };
const captured = { ...page, text: quote };
const question = "接入前有哪些待办？哪些细节容易漏？";
const marker = (text) => text.match(/[a-f0-9]{12}-\d+/)?.[0];

test("sidebar follows only the current run's text and tool state, resetting at a log boundary", async (t) => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "sidebar-deltas-"));
  const runId = "main-3",
    taskId = `task_${randomUUID()}`,
    profile = randomUUID();
  const dir = join(workspaceRoot, taskId, "runs", runId);
  await mkdir(dir, { recursive: true });
  const recorder = new RuntimeOutputRecorder(join(dir, "runtime-output.log"));
  t.after(async () => {
    await recorder.finish();
    await rm(workspaceRoot, { recursive: true, force: true });
  });
  const delta = (type, value) => ({ type: "message_update", assistantMessageEvent: { type, delta: value } });
  const tool = { toolName: "read", toolCallId: "1", args: { secret: "secret" }, result: "secret" };
  const events = [];
  function output(payload) {
    events.push({ eventId: `runtime-${runId}-${events.length}`, runId, payload });
    recorder.write(Buffer.from(JSON.stringify(payload) + "\n"));
  }
  let reads = 0;
  const ports = {
    locateTask: async () => ({ workspaceRoot, task: { activeRunId: runId, browserSession: { profile } } }),
    taskDetails: async () => {
      reads++;
      return {
        runtime: { active: true },
        task: { status: "running" },
        historyPage: { mode: "replace" },
        messages: [],
        runtimeEvents: [
          { runId: "old", eventId: "runtime-old-8", payload: delta("text_delta", "secret") },
          ...events
        ]
      };
    }
  };
  const detail = (cursor) => browserSidebar(ports, { action: "detail", taskId, profile, cursor });
  output({ type: "tool_execution_start", ...tool });
  output({ type: "tool_execution_update", ...tool });
  output(delta("thinking_delta", "secret"));
  const initial = await detail();
  assert.equal(initial.phase, "thinking");
  assert.deepEqual(initial.tools, [{ name: "read", state: "running" }]);
  assert.doesNotMatch(JSON.stringify(initial), /secret/);
  for (let i = 0; i < events.length; i++) await recorder.followDeltas(i, 500);
  const waiting = detail(initial.cursor);
  output(delta("text_delta", "正文"));
  const next = await waiting;
  assert.equal(next.delta, "正文");
  assert.doesNotMatch(JSON.stringify(next), /secret/);
  assert.equal(reads, 1);
  const thinking = detail(next.cursor);
  output(delta("thinking_delta", "secret"));
  const update = await thinking;
  assert.equal(update.phase, "thinking");
  assert.doesNotMatch(JSON.stringify(update), /secret/);
  const complete = detail(update.cursor);
  output({ type: "message_end" });
  output({ type: "tool_execution_end", ...tool, isError: true });
  const snapshot = await complete;
  assert.equal(snapshot.partial, "");
  assert.deepEqual(snapshot.tools, [{ name: "read", state: "failed" }]);
  assert.equal(reads, 2);
  assert.doesNotMatch(JSON.stringify(snapshot), /secret/);
});

test("browser references are scoped to existing captured passages and leave Pi history intact", () => {
  const prompt = browserPrompt([captured], question);
  const citation = "[[web:" + marker(prompt) + "]]";
  const answer = {
    role: "assistant",
    content: [{ type: "text", text: "注意斜杠。" + citation + " " + citation + "[[web:forged]]" }]
  };
  const { messages: rows, events } = projectBrowserHistory(
    [answer, { role: "user", content: [{ type: "text", text: prompt }] }, answer],
    [{ payload: { type: "message_end", message: answer } }]
  );
  assert.deepEqual(events[0].payload.message.content, rows[2].content);
  assert.equal(rows[0].browserSources, undefined);
  assert.equal(rows[1].content[0].text, question);
  assert.equal(rows[2].content[0].text, "注意斜杠。〔1〕 〔1〕");
  assert.deepEqual(rows[2].browserSources, [{ ...page, quote }]);
  assert.ok(answer.content[0].text.includes(citation));
  const focus = referencesBlock(undefined, [], { browserReference: marker(prompt) }) + "继续讨论接入";
  const later = projectBrowserHistory(
    [{ role: "user", content: focus }, answer],
    [],
    [{ role: "user", content: prompt }]
  );
  assert.equal(later.messages[0].browserSources[0].reused, true);
  assert.equal(later.messages[0].browserSources[0].reference, marker(prompt));
  assert.deepEqual(later.messages[1].browserSources, [{ ...page, quote }]);
});

test(
  "a browser session launches Main, survives restart, moves once and still answers in the same history",
  { timeout: 90000 },
  async (t) => {
    const provider = await modelProtocolFixture("openai-completions", (body) => {
      const latest = body.messages.filter((m) => m.role === "user").at(-1);
      const source = marker(JSON.stringify(latest));
      return { text: source ? "注意斜杠。[[web:" + source + "]]" : "继续成功" };
    });
    t.after(() => provider.close());
    const dashboard = await startDashboard({
      modelEndpoint: provider.baseUrl,
      model: "fixture",
      env: { FORMICAND_MAIN_IDLE_TIMEOUT_MS: "5000" }
    });
    t.after(() => dashboard.stop());
    async function post(body, expected = 200, path = "/api/browser-sidebar") {
      const res = await fixtureFetch(dashboard.base + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });
      const data = await res.json();
      assert.equal(res.status, expected, JSON.stringify(data).slice(0, 600));
      return data;
    }
    const profile = randomUUID();
    const create = { action: "create", profile, operationId: randomUUID(), question, page };
    const { taskId } = await post(create);
    assert.equal((await post(create)).taskId, taskId);
    const own = { taskId, profile };
    const other = { taskId, profile: randomUUID() };
    assert.equal((await post({ action: "list", profile: other.profile })).tasks.length, 0);
    for (const action of ["detail", "open", "send", "stop"])
      await post(
        {
          ...other,
          action,
          ...(["stop", "send"].includes(action) ? { operationId: randomUUID() } : {}),
          ...(action === "send" ? { question, pages: [captured] } : {})
        },
        404
      );
    const send = { ...own, action: "send", question, pages: [captured], operationId: randomUUID() };
    await post({ ...send, pages: [{ ...captured, url: "file:///private/local" }] }, 400);
    await post({ ...send, pages: [{ ...captured, url: "https://user:pass@example.test" }] }, 400);
    await post({ ...send, pages: Array(6).fill(captured) }, 400);
    await post({ ...send, files: [{ name: "../file.txt", data: "ZmlsZQ==" }] }, 400);
    await post(
      { ...send, files: [{ name: "file.txt", data: Buffer.alloc(2 * 1024 * 1024 + 1).toString("base64") }] },
      400
    );
    await post(send);
    await post(send);
    async function settled(expected) {
      let detail;
      for (let i = 0; i < 180; i++) {
        detail = await post({ ...own, action: "detail" });
        if (
          !detail.active &&
          detail.messages.some((m) => m.role === "assistant" && m.text.includes(expected))
        )
          return detail;
        if (detail.status === "failed") break;
        await delay(150);
      }
      assert.fail("Main failed to settle: " + JSON.stringify(detail).slice(0, 900));
    }
    const first = await settled("注意斜杠");
    assert.equal(provider.requests.length, 1);
    assert.equal(first.messages[0].text, question);
    assert.deepEqual(first.messages.at(-1).sources, [{ ...page, quote }]);
    assert.doesNotMatch(JSON.stringify(first), /formicand_references|local-fixture|storageRoot/);
    const list = await post({ action: "list", profile });
    assert.equal(list.tasks.length, 1);
    assert.equal(list.tasks[0].taskId, taskId);
    assert.equal(list.tasks[0].page, undefined);
    const history = await (await fixtureFetch(dashboard.base + "/api/tasks/" + taskId)).json();
    const answerId = history.messages.findLast((message) => message.role === "assistant").id;
    const forked = await post({ messageId: answerId }, 201, "/api/tasks/" + taskId + "/fork");
    assert.equal(forked.browserSession.profile, profile);
    const copy = await post({ action: "detail", taskId: forked.taskId, profile });
    assert.deepEqual(copy.messages.at(-1).sources, [{ ...page, quote }]);
    const edit = {
      ...history.editableMessage,
      body: "只说最容易出错的细节",
      attachmentIds: [],
      editId: randomUUID()
    };
    await post(edit, 202, "/api/tasks/" + taskId + "/messages/edit");
    const edited = await settled("注意斜杠");
    assert.equal(edited.messages[0].text, edit.body);
    assert.equal(edited.messages[0].sources[0].reference, first.messages[0].sources[0].reference);
    assert.deepEqual(edited.messages.at(-1).sources, [{ ...page, quote }]);
    const move = "/api/tasks/" + taskId + "/browser-project";
    await post({ projectId: "missing" }, 404, move);
    const moved = await post({ projectId: dashboard.projectId }, 200, move);
    assert.equal(moved.projectId, dashboard.projectId);
    assert.equal(moved.temporaryWorkspaceRoot, undefined);
    assert.equal(moved.browserSession.profile, profile);
    await post({ projectId: dashboard.projectId }, 409, move);
    await dashboard.restart();
    assert.deepEqual((await post({ ...own, action: "detail" })).messages.at(-1).sources, [
      { ...page, quote }
    ]);
    const catalog = await (await fixtureFetch(dashboard.base + "/api/tasks")).json();
    assert.equal(catalog.tasks.filter((task) => task.taskId === taskId).length, 1);
    assert.equal(catalog.projects[0].tasks[0].taskId, taskId);
    const { projectName, projectDirectory } = catalog.projects[0];
    await post({}, 200, "/api/projects/" + dashboard.projectId + "/archive");
    await post({ ...own, action: "open" }, 404);
    await post({ ...own, action: "detail" }, 404);
    await post({ ...send, operationId: randomUUID() }, 404);
    const restored = await post(
      { projectName, projectDirectory, restoreProjectId: dashboard.projectId },
      201,
      "/api/projects"
    );
    assert.equal(restored.project.projectId, dashboard.projectId);
    assert.equal((await post({ ...own, action: "open" })).taskId, taskId);
    await post({ prompt: "在桌面端继续", body: "在桌面端继续" }, 202, "/api/tasks/" + taskId + "/run");
    const next = await settled("继续成功");
    assert.equal(next.messages.filter((m) => m.role === "user").length, 2);
    assert.equal(next.messages[1].sources[0].quote, quote);
  }
);
