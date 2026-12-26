import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { appendFile, link, mkdir, mkdtemp, readFile, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { subagentConversation } from "../dist/src/runtime/subagent-conversation.js";
import { localAgent } from "./fixtures/local-agent.mjs";
import { eventually } from "./fixtures/local-programs.mjs";
import { startDashboard } from "./dashboard-fixture.mjs";
import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import { projectLiveActivity } from "../web/assets/activity.js";
import { dispatchActivity } from "../web/assets/controllers/subagent-view.js";

const ids = { taskId: "task-history", runId: "old-run", agentId: "subagent_2", callId: "dispatch" };
const entry = {
  ...ids,
  stepId: ids.callId,
  status: "leased",
  payload: { task: "检查结果", delegation: { role: "reviewer" }, agentDefinition: { system: "PRIVATE" } },
  createdAt: "2026-12-01T00:00:00Z"
};
const line = (event) => JSON.stringify(event) + "\n";
const message = (text) => ({
  type: "message_end",
  message: { role: "assistant", content: [{ type: "text", text, textSignature: "PRIVATE" }] }
});
async function setup(t, workspaceRoot) {
  const run = join(workspaceRoot, ids.taskId, "runs", ids.runId);
  const dir = join(run, "agents", "subagents", ids.agentId);
  const queue = (items) => writeFile(join(run, "queue.json"), JSON.stringify(items));
  await mkdir(dir, { recursive: true });
  await queue([entry]);
  return {
    queue,
    ledger: join(run, "run_events.jsonl"),
    log: join(dir, "agent-output.log"),
    read: (fields = {}) => subagentConversation(workspaceRoot, { ...ids, after: 0, ...fields })
  };
}

async function historicalDispatch(t) {
  const backend = await startDashboard();
  t.after(() => backend.stop());
  const { taskId, runId, agentId, callId } = ids;
  const created = await fixtureFetch(backend.base + "/api/tasks", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ taskId, projectId: backend.projectId, goal: "回看上一轮" })
  });
  assert.equal(created.status, 201);
  const request = (params = {}, agent = agentId) =>
    fixtureFetch(
      backend.base +
        "/api/tasks/" +
        taskId +
        "/agents/" +
        agent +
        "/conversation?" +
        new URLSearchParams({ callId, runId, ...params })
    );
  return { ...(await setup(t, backend.workspaceRoot)), request, backend };
}

test("a historical dispatch exposes just its brief and output; bulky tools load within that dispatch only", async (t) => {
  const { log, request } = await historicalDispatch(t);
  const full = "large argument\n".repeat(400);
  const output = "large result\n".repeat(400);
  const name = { toolName: "write", toolCallId: "tool-1" };
  const events = [
    { type: "session", cwd: "PRIVATE" },
    { type: "message_end", message: { role: "system", content: "PRIVATE" } },
    { type: "message_end", message: { role: "user", content: "PRIVATE" } },
    { type: "turn_start" },
    message("正在检查"),
    { type: "tool_execution_start", ...name, args: { path: "a.txt", content: full, apiKey: "PRIVATE" } },
    {
      type: "tool_execution_end",
      ...name,
      result: {
        details: {
          archivedOutput: {
            content: [
              { type: "text", text: output },
              { type: "image", data: "PRIVATE" }
            ]
          }
        }
      }
    },
    { type: "turn_end" },
    { type: "agent_end", messages: ["PRIVATE"] }
  ];
  await writeFile(log, "diagnostic PRIVATE\n" + events.map(line).join(""));
  const reply = await request();
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get("cache-control"), "no-store");
  const result = await reply.json();
  assert.equal(result.name, "Lasius");
  assert.equal(result.role, "reviewer");
  assert.equal(result.task, entry.payload.task);
  assert.equal(result.state, "running");
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|large argument|large result/);
  const { turns } = projectLiveActivity(result.runtimeEvents);
  assert.equal(turns[0].answer, "正在检查");
  assert.equal(turns[0].calls[0].detailOmitted, true);
  const details = await (await request({ toolCallId: name.toolCallId })).json();
  assert.equal(details.arguments.content, full);
  assert.equal(details.result.content[0].text, output);
  assert.doesNotMatch(JSON.stringify(details), /PRIVATE/);
  const toolOffset = turns[0].calls[0].toolOffset;
  assert.ok(toolOffset > 0);
  assert.deepEqual(await (await request({ toolCallId: name.toolCallId, toolOffset })).json(), details);
  assert.equal((await request({ toolCallId: name.toolCallId, toolOffset: toolOffset + 1 })).status, 404);
  assert.equal((await request({ toolOffset })).status, 400);
  assert.equal((await request({ toolCallId: name.toolCallId, toolOffset: "-1" })).status, 400);
  for (const fields of [{ runId: "other" }, { callId: "other" }, { toolCallId: "main-only" }])
    assert.equal((await request(fields)).status, 404);
  assert.equal((await request({}, "subagent_1")).status, 404);
  for (const fields of [{ runId: "../x" }, { after: "-1" }, { callId: "" }, { toolCallId: "x\ny" }])
    assert.equal((await request(fields)).status, 400);
  for (const agent of ["main", "bad%2Fagent"]) assert.equal((await request({}, agent)).status, 400);
});

test("a tool picture must belong to the selected dispatch, occurrence and image index", async (t) => {
  const { log, request, queue, backend } = await historicalDispatch(t);
  const gif = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
  const picture = { type: "image", data: gif, mimeType: "image/gif" };
  const tool = { toolCallId: "same|id", toolName: "read_images" };
  const call = (content) =>
    line({ type: "tool_execution_start", ...tool, args: { content: [picture] } }) +
    line({ type: "tool_execution_update", ...tool, partialResult: { details: { preview: picture } } }) +
    line({ type: "tool_execution_end", ...tool, result: { details: { archivedOutput: { content } } } });
  const first = call([{ ...picture, data: "invalid" }, picture]);
  await writeFile(log, first + call([picture]));
  await queue([
    { ...entry, status: "completed" },
    { ...entry, stepId: "second", traceOffset: Buffer.byteLength(first) }
  ]);
  const params = { toolCallId: tool.toolCallId, toolOffset: 0, imageIndex: 1 };
  const response = await request(params);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/gif");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.match(response.headers.get("cache-control"), /no-store/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(gif, "base64"));
  const runToken = (await readFile(join(backend.root, "run-credential"), "utf8")).trim();
  const denied = await fetch(response.url, { headers: { "x-formicand-token": runToken } });
  assert.equal(denied.status, 403);
  assert.match(await denied.text(), /human_session_required/);
  assert.ok([401, 403].includes((await fetch(response.url)).status));
  assert.ok(!(await (await request()).text()).includes(gif));
  assert.ok(!(await (await request({ toolCallId: tool.toolCallId })).text()).includes(gif));
  for (const fields of [
    { imageIndex: 0 },
    { imageIndex: 2 },
    { toolOffset: Buffer.byteLength(first) },
    { toolCallId: "wrong" },
    { callId: "second" }
  ])
    assert.equal((await request({ ...params, ...fields })).status, 404);
  assert.equal((await request({ ...params, callId: "second", imageIndex: 0 })).status, 200);
  assert.equal((await request({ toolCallId: tool.toolCallId, imageIndex: 0 })).status, 400);
  for (const fields of [{ imageIndex: "-1" }, { imageIndex: "01" }, { path: "other" }])
    assert.equal((await request({ ...params, ...fields })).status, 400);
  await link(log, log + ".link");
  assert.equal((await request(params)).status, 404);
});

test("a dispatch with an invalid log path is unavailable for messages, tools and images", async (t) => {
  const { log, request } = await historicalDispatch(t);
  const missing = async () => {
    assert.equal((await request()).status, 404);
    assert.equal((await request({ toolCallId: "read" })).status, 404);
    assert.equal((await request({ toolCallId: "read", toolOffset: 0, imageIndex: 0 })).status, 404);
  };
  if (process.platform !== "win32") {
    await symlink(log, log);
    await missing();
    await rm(log);
  }
  const directory = dirname(log);
  await rmdir(directory);
  await writeFile(directory, "no longer a directory");
  await missing();
});

async function isolated(t) {
  const root = await mkdtemp(join(tmpdir(), "dispatch-output-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return setup(t, root);
}

test("a reused tool id resolves its own recorded input and result, redacting JSON before clipping", async (t) => {
  const { queue, log, ledger, read } = await isolated(t);
  const credential = (key, end = false) =>
    JSON.stringify(
      end ? { data: "x".repeat(8000), [key]: "PRIVATE" } : { [key]: "PRIVATE", data: "x".repeat(8000) }
    );
  const tool = { toolCallId: "inspect", toolName: "read" };
  const trace = ["one", "two"].flatMap((path) => [
    { type: "turn_start" },
    { type: "tool_execution_start", ...tool, args: { path, query: credential("apiKey") } },
    {
      type: "tool_execution_update",
      ...tool,
      partialResult: { content: [{ type: "text", text: credential("accessToken", true) }] }
    },
    {
      type: "tool_execution_end",
      ...tool,
      result: {
        content: [
          { type: "text", text: credential("password") },
          { type: "text", text: path }
        ]
      },
      isError: true
    },
    { type: "turn_end" }
  ]);
  await writeFile(log, trace.map(line).join(""));
  await queue([
    { ...entry, status: "failed", updatedAt: new Date().toISOString(), error: credential("secret") }
  ]);
  const detail = await read();
  assert.doesNotMatch(JSON.stringify(detail), /PRIVATE/);
  const calls = projectLiveActivity(detail.runtimeEvents).turns.flatMap((turn) => turn.calls);
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].toolOffset, calls[1].toolOffset);
  for (const [index, path] of ["one", "two"].entries()) {
    const preview = await read({ toolCallId: tool.toolCallId, toolOffset: calls[index].toolOffset });
    assert.equal(preview.arguments.path, path);
    assert.equal(preview.result.content[1].text, path);
    assert.doesNotMatch(JSON.stringify(preview), /PRIVATE/);
  }
  const failed = (payload) => line({ type: "run.failed", callId: ids.callId, payload });
  await writeFile(ledger, failed({ state: "timed_out", retryScheduled: true }));
  assert.equal((await read()).state, "failed");
  assert.equal((await read()).settling, true);
  await appendFile(ledger, failed({ state: "timed_out" }));
  const settled = await read({ after: detail.next });
  assert.equal(settled.state, "timed_out");
  assert.equal(settled.settling, undefined);
});

test("a partial multibyte line and paged live updates resume once; old unscoped continuations do not mix", async (t) => {
  const { queue, log, read } = await isolated(t);
  assert.deepEqual((await read()).runtimeEvents, []);
  const tail = Buffer.from(line(message("检查完毕")));
  const cut = tail.indexOf("检") + 1;
  await writeFile(log, line(message("开始")));
  await appendFile(log, tail.subarray(0, cut));
  const first = await read();
  assert.equal(first.runtimeEvents.length, 1);
  assert.deepEqual((await read({ after: 3 })).runtimeEvents, first.runtimeEvents);
  assert.equal((await read({ paused: true })).state, "paused");
  await appendFile(log, tail.subarray(cut));
  const second = await read({ after: first.next });
  assert.equal(second.runtimeEvents.length, 1);
  assert.match(JSON.stringify(second), /检查完毕/);
  assert.equal((await read({ after: second.next })).runtimeEvents.length, 0);
  await appendFile(log, line(message("追加")).repeat(510));
  const page = await read();
  assert.ok(page.more);
  const rest = await read({ after: page.next });
  assert.equal(page.runtimeEvents.length + rest.runtimeEvents.length, 512);
  assert.equal(rest.more, false);
  await queue([
    { ...entry, status: "completed" },
    { ...entry, stepId: "continued", status: "cancelled" }
  ]);
  assert.deepEqual((await read()).runtimeEvents, []);
  assert.deepEqual((await read({ callId: "continued" })).runtimeEvents, []);
});

test("an incremental read sees a new role model even when the entire retry finishes between polls", async (t) => {
  const { queue, ledger, log, read } = await isolated(t);
  const launch = (model) =>
    line({ ...ids, type: "call.model_selected", payload: { modelSelection: { role: "reviewer", model } } });
  await queue([{ ...entry, attempts: 1 }]);
  await writeFile(ledger, launch("claude-sonnet-4-6"));
  await writeFile(log, line(message("第一次尝试")));
  const first = await read();
  assert.equal(first.model, "claude-sonnet-4-6");
  assert.ok(first.next > 0);
  await queue([{ ...entry, attempts: 2 }]);
  assert.equal((await read({ after: first.next })).model, "claude-sonnet-4-6");
  await appendFile(ledger, launch("gpt-5"));
  assert.equal((await read({ after: first.next })).model, "gpt-5");
  await appendFile(ledger, launch("gemini-3-pro"));
  await queue([{ ...entry, attempts: 3, status: "completed" }]);
  const last = await read({ after: first.next });
  assert.equal(last.model, "gemini-3-pro");
  assert.deepEqual(last.runtimeEvents, []);
});

test("a final frame completes partial text without swallowing a short answer after a tool", () => {
  const delta = (text) => ({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: text }
  });
  const timeline = [
    { type: "turn_start" },
    delta("第一个文件"),
    message("第一个文件已核对。"),
    { type: "turn_end" },
    { type: "turn_start" },
    delta("尚未完成"),
    { type: "tool_execution_start", toolCallId: "check", toolName: "read" },
    { type: "tool_execution_end", toolCallId: "check", toolName: "read", result: "ok" },
    message("完成"),
    { type: "turn_end" },
    { type: "turn_start" },
    { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "检查摘要" } },
    message("核对完毕"),
    { type: "turn_end" }
  ].map((payload) => ({ type: "runtime_event", payload }));
  const { turns } = projectLiveActivity(dispatchActivity(timeline), { active: false });
  assert.equal(turns[0].answer, "第一个文件已核对。");
  assert.deepEqual(
    turns[1].items.map((item) => item.call?.name || item.text),
    ["尚未完成", "read", "完成"]
  );
  assert.deepEqual(
    turns[2].items.map((item) => item.text),
    ["检查摘要", "核对完毕"]
  );
});

test("a final snapshot does not repeat the last streamed block after a tool or a thought", () => {
  const delta = (text, type = "text_delta") => ({
    type: "message_update",
    assistantMessageEvent: { type, delta: text }
  });
  const tool = (toolCallId) => [
    { type: "tool_execution_start", toolCallId, toolName: "read" },
    { type: "tool_execution_end", toolCallId, toolName: "read", result: "ok" }
  ];
  for (const tail of [tool("last"), [delta("确认", "thinking_delta")]]) {
    const records = [
      { type: "turn_start" },
      delta("进度"),
      ...tool("first"),
      delta("最终"),
      delta("结论"),
      ...tail,
      message("最终结论"),
      { type: "turn_end" }
    ].map((payload) => ({ type: "runtime_event", payload }));
    const { turns } = projectLiveActivity(dispatchActivity(records), { active: false });
    assert.deepEqual(
      turns[0].items.filter((item) => item.type === "answer").map((item) => item.text),
      ["进度", "最终结论"]
    );
    // Antigravity joins the response across thought chunks, even if a
    // transport page ends in the middle of that response.
    const stream = {};
    const first = dispatchActivity(records.slice(0, 5), stream);
    const rest = dispatchActivity(
      [{ type: "runtime_event", payload: delta("检查", "thinking_delta") }, ...records.slice(5)],
      stream
    );
    const replay = projectLiveActivity([...first, ...rest], { active: false });
    assert.deepEqual(
      replay.turns[0].items.filter((item) => item.type === "answer").map((item) => item.text),
      ["进度", "最终", "结论"]
    );
    const thoughts = replay.turns[0].items.filter((item) => item.type === "reasoning");
    assert.ok(thoughts.length && thoughts.every((item) => item.complete));
  }
});

test("a local thought can finish at a tool, but cancellation leaves the last thought interrupted", () => {
  const thought = (delta) => ({
    type: "message_update",
    assistantMessageEvent: { type: "thinking_delta", delta }
  });
  const records = [
    { type: "turn_start" },
    thought("先核对"),
    { type: "tool_execution_start", toolName: "read", toolCallId: "check" },
    { type: "tool_execution_end", toolName: "read", toolCallId: "check", result: "ok" },
    thought("再次检查"),
    { type: "message_end", message: { role: "assistant", content: [], stopReason: "aborted" } },
    { type: "turn_end" }
  ].map((payload) => ({ type: "runtime_event", payload }));
  const { turns } = projectLiveActivity(dispatchActivity(records), { active: false });
  const thoughts = turns[0].items.filter((item) => item.type === "reasoning");
  assert.deepEqual(
    thoughts.map((item) => [item.text, Boolean(item.complete)]),
    [
      ["先核对", true],
      ["再次检查", false]
    ]
  );
});

test("a cancelled executor must finish writing before a continuation can reserve its log boundary", async (t) => {
  const f = await localAgent(t);
  const original = await f.dispatch("stream", { developmentId: "development" });
  await f.wait("stream");
  // Stop marks the queue cancelled before waiting for the child to exit. Hold
  // the real fixture process at that point, with its final tool still to come.
  await f.scheduler.cancel(original.callId);
  try {
    await assert.rejects(f.dispatch("too early", { continueCallId: original.callId }), /续接/);
    assert.equal((await f.scheduler.list()).length, 1);
  } finally {
    await f.release("finish");
  }
  assert.equal((await f.callback(original)).status, "cancelled");
  const next = await f.dispatch("continue", { continueCallId: original.callId });
  assert.equal((await f.callback(next)).status, "succeeded");
  const view = (call) => subagentConversation(f.workspaceRoot, { ...call, after: 0 });
  assert.match(JSON.stringify(await view(original)), /fixture data/);
  assert.doesNotMatch(JSON.stringify(await view(next)), /inspect|fixture data/);
});

test("a real continuation reuses the Claude process directory without inheriting its first dispatch's tools", async (t) => {
  const f = await localAgent(t);
  const original = await f.dispatch("stream", { developmentId: "development" });
  await f.wait("stream");
  const view = (call, toolCallId) => subagentConversation(f.workspaceRoot, { ...call, after: 0, toolCallId });
  const live = await eventually(async () => {
    const detail = await view(original);
    return detail.runtimeEvents.some((row) => row.payload.type === "message_update") && detail;
  });
  assert.equal(live.state, "running");
  assert.equal(live.program, "claude");
  assert.match(JSON.stringify(live.runtimeEvents), /Streaming progress/);
  await f.release("finish");
  assert.equal((await f.callback(original)).status, "succeeded");
  const first = await view(original);
  assert.equal(first.state, "completed");
  const next = await f.dispatch("continue", { continueCallId: original.callId });
  assert.equal(next.agentId, original.agentId);
  assert.equal((await f.callback(next)).status, "succeeded");
  const second = await view(next);
  assert.equal(second.task, "continue");
  assert.doesNotMatch(JSON.stringify(second), /inspect|Streaming progress/);
  assert.match(JSON.stringify(second), /Completed the assigned work/);
  assert.deepEqual((await view(original)).runtimeEvents, first.runtimeEvents);
  assert.match(JSON.stringify(await view(original, "inspect")), /fixture data/);
  assert.equal(await view(next, "inspect"), undefined);
});

for (const [program, marker, progress, answer, expectedTool] of [
  ["codex", "stream", "Streaming progress", "结果\u2028OK\u2029Done", "read"],
  ["antigravity", "streaming", "Initial response is ready.", "All checked.", "edit"]
]) {
  test(`${program} replays its visible progress, tools and final answer once in their original order`, async (t) => {
    const f = await localAgent(t, { program });
    const call = await f.dispatch("stream");
    await f.wait(marker);
    await f.release("finish");
    assert.equal((await f.callback(call)).status, "succeeded");
    const detail = await subagentConversation(f.workspaceRoot, { ...call, after: 0 });
    assert.equal(detail.program, program);
    assert.doesNotMatch(JSON.stringify(detail), /private-content/);
    const { turns } = projectLiveActivity(dispatchActivity(detail.runtimeEvents), { active: false });
    const items = turns.flatMap((turn) => turn.items);
    const text = items
      .filter((item) => item.type === "answer")
      .map((item) => item.text)
      .join("");
    for (const phrase of [progress, answer]) assert.equal(text.split(phrase).length, 2, text);
    const tool = items.findIndex((item) => item.call?.name === expectedTool);
    assert.ok(items.findIndex((item) => item.text?.includes(progress)) < tool);
    assert.ok(tool < items.findIndex((item) => item.text?.includes(answer)));
    assert.equal(items[tool].call.completed, true);
  });
}
