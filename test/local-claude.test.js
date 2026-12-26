import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { readRunStatistics } from "../dist/src/runtime/run-statistics.js";
import { readSubagentProgress } from "../dist/src/runtime/progress.js";
import { json, localAgent, run } from "./fixtures/local-agent.mjs";

test("a local Executor uses the logged-in Claude CLI without any configured API model", async (t) => {
  const f = await localAgent(t);
  const call = await f.dispatch("Do the work");
  const reply = await f.callback(call);
  assert.equal(reply.status, "succeeded", reply.error);
  assert.match(reply.response, /Completed the assigned work/);
  const launched = await f.wait("run");
  assert.equal(launched.home, f.root);
  assert.deepEqual(launched.leaked, []);
  assert.deepEqual(launched.build, ["java", "golang", "android", "nvm", "sock", "0"]);
  assert.notEqual(launched.entrypoint, "cli");
  assert.ok(launched.args.includes("--model=sonnet"));
  assert.ok(launched.args.includes("--effort=high"));
  assert.ok(launched.args.includes("--setting-sources=user,project,local"));
  assert.ok(launched.system.includes("Maestro"));
  assert.doesNotMatch(launched.system, /clear_context|read_history|tool_search/);
  assert.match((await f.wait("prompt")).text, /Task from Maestro: Do the work/);
  const record = await f.record(call);
  const session = await json(join(record.sessionDirectory, "local-session.json"));
  assert.deepEqual(session, {
    program: "claude",
    sessionId: launched.session_id,
    model: "sonnet",
    version: "2.1.354"
  });
  const selected = (await f.events()).find((event) => event.type === "call.model_selected").payload
    .modelSelection;
  assert.equal(selected.program, "claude");
  assert.equal(selected.model, "sonnet");
  assert.equal(selected.thinkingLevel, "high");
  const progress = await readSubagentProgress({ ...run, workspaceRoot: f.workspaceRoot });
  assert.equal(progress.agents[0].connectionName, "Claude");
  assert.equal(progress.agents[0].program, "claude");
  assert.equal(progress.agents[0].thinkingLevel, "high");
  assert.equal(progress.agents[0].lastAssistantText, "Completed the assigned work.");
  const stats = await readRunStatistics({
    workspaceRoot: f.workspaceRoot,
    task: await f.store.readTask("task"),
    active: false
  });
  const usage = stats.agents.find((entry) => entry.agentId === call.agentId).usage;
  assert.equal(usage.totalTokens, 24);
  assert.equal(usage.responses, 1);
  assert.equal(usage.coverage, "complete");
  const message = (await f.trace(call)).find((row) => row.type === "message_end").message;
  assert.equal(Object.hasOwn(message.usage, "cost"), false);
});

test("the final SDK usage replaces provisional streamed counts and includes a supplied price", async (t) => {
  const f = await localAgent(t);
  const call = await f.dispatch("usage");
  await success(f, call);
  const messages = (await f.trace(call)).filter((row) => row.type === "message_end");
  assert.equal(messages.length, 1);
  assert.equal(messages[0].message.usage.output, 41);
  assert.equal(messages[0].message.usage.cost.total, 0.09);
  const stats = await readRunStatistics({
    workspaceRoot: f.workspaceRoot,
    task: await f.store.readTask("task"),
    active: false
  });
  assert.equal(stats.agents.find((entry) => entry.agentId === call.agentId).usage.totalTokens, 60);
});

import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { CoordinatorRuntime } from "../dist/src/runtime/coordinator-runtime.js";
import { SubagentQuestionStore } from "../dist/src/runtime/subagent-questions.js";
import { pauseSubagents, resumeSubagents } from "../dist/src/runtime/subagent-pause.js";
import { InboxStore } from "../dist/src/runtime/scheduler.js";
import { eventually } from "./fixtures/local-programs.mjs";

async function success(f, call) {
  const reply = await f.callback(call);
  assert.equal(
    reply.status,
    "succeeded",
    reply.error + " " + JSON.stringify((await f.calls()).filter((item) => item.kind === "error"))
  );
  return reply;
}

test("streaming progress is visible before completion, and split assistant blocks count only once", async (t) => {
  const f = await localAgent(t);
  const call = await f.dispatch("stream");
  await f.wait("stream");
  const progress = await eventually(async () => {
    const view = await readSubagentProgress({ ...run, workspaceRoot: f.workspaceRoot });
    return view.agents[0].lastAssistantText === "Streaming progress" && view.agents[0];
  });
  assert.equal(progress.status, "running");
  await f.release("finish");
  await success(f, call);
  const trace = await f.trace(call);
  const chunks = trace.filter((row) => row.type === "message_update");
  assert.ok(chunks.length > 0 && chunks.length < "Streaming progress".length);
  assert.deepEqual(
    trace.filter((row) => row.toolCallId === "inspect").map((row) => [row.type, row.toolName]),
    [
      ["tool_execution_start", "read"],
      ["tool_execution_update", "read"],
      ["tool_execution_end", "read"]
    ]
  );
  assert.equal(trace.at(-1).type, "agent_end");
  const stats = await readRunStatistics({
    workspaceRoot: f.workspaceRoot,
    task: await f.store.readTask("task"),
    active: false
  });
  const usage = stats.agents.find((entry) => entry.agentId === call.agentId).usage;
  assert.equal(usage.totalTokens, 48);
  assert.equal(usage.responses, 2);
});

test("auto blocks pre-approved Write in PreToolUse and protected shell writes in canUseTool", async (t) => {
  const f = await localAgent(t);
  const call = await f.dispatch("protect");
  await success(f, call);
  const decision = await f.wait("decisions");
  assert.equal(decision.blocked.hookSpecificOutput.permissionDecision, "deny");
  assert.equal(decision.shell.behavior, "deny");
  assert.equal(decision.allowed.behavior, "allow");
  assert.equal(decision.kill.hookSpecificOutput.permissionDecision, "deny");
  assert.match(decision.ask.hookSpecificOutput.permissionDecisionReason, /ask_main/);
  assert.equal(await readFile(join(f.project, "protected.txt"), "utf8"), "unchanged");
  const refused = (await f.events()).filter((e) => e.type === "guard.write_refused");
  assert.deepEqual(
    refused.map((e) => e.payload.toolName),
    ["write", "bash", "bash"]
  );
  assert.ok(refused.every((e) => e.callId === call.callId));
});

test("full bypasses the write guard but cannot delegate again or wait in plan mode", async (t) => {
  const f = await localAgent(t, { executor: { runPermission: "full" } });
  const call = await f.dispatch("full");
  await success(f, call);
  const denied = await f.wait("full");
  assert.equal(denied.write.hookSpecificOutput?.permissionDecision, undefined);
  assert.equal(denied.plan.hookSpecificOutput.permissionDecision, "deny");
  assert.equal(denied.subagent.hookSpecificOutput.permissionDecision, "deny");
});

test("a Reviewer uses an isolated checkout, can run tests and submits a validated MCP verdict", async (t) => {
  const f = await localAgent(t);
  const call = await f.dispatch("review", { role: "reviewer" });
  const reply = await success(f, call);
  const launched = await f.wait("run");
  assert.notEqual(launched.cwd, f.project);
  assert.ok(!launched.tools.includes("Write") && !launched.tools.includes("Edit"));
  const list = await f.wait("list");
  assert.ok(list.names.includes("submit_review"));
  assert.equal(list.denied, 403);
  const details = await f.wait("review");
  assert.equal(details.edit.hookSpecificOutput.permissionDecision, "deny");
  assert.ok(
    (await f.events()).some((row) => row.type === "guard.write_refused" && row.payload.path === "test.txt")
  );
  assert.equal(details.bash.behavior, "allow");
  assert.equal(details.invalid.isError, true);
  assert.equal(JSON.parse(details.review.content[0].text).submitted, true);
  assert.equal(reply.review.verdict, "pass");
  assert.equal((await json(join(f.directory(call), "result.json"))).review.report, "Verified test");
});

test("a Reviewer cannot replace submit_review with a success string", async (t) => {
  const f = await localAgent(t);
  const call = await f.dispatch("omit-review", { role: "reviewer" });
  const reply = await f.callback(call);
  assert.equal(reply.status, "failed");
  assert.match(reply.error, /submit_review/);
});

test("ask_main waits for Maestro's durable reply on the loopback service", async (t) => {
  const f = await localAgent(t);
  const call = await f.dispatch("ask");
  const question = await eventually(async () =>
    (await f.main.list("main")).find((item) => item.kind === "subagent_question")
  );
  assert.equal(question.payload.question, "Which export?");
  const launched = await f.wait("run");
  assert.ok(launched.timeout > 3600000);
  const list = await f.wait("list");
  assert.ok(list.names.includes("ask_main") && list.names.includes("send_peer_message"));
  assert.ok(!list.names.includes("submit_review") && !list.names.includes("read_attachment"));
  await new SubagentQuestionStore(f.workspaceRoot).answer(
    "task",
    question.payload.questionId,
    "Use helper.ts"
  );
  await success(f, call);
  const outcome = JSON.parse((await f.wait("answer")).answer.content[0].text);
  assert.equal(outcome.answer, "Use helper.ts");
  assert.equal(outcome.status, "answered");
  assert.ok((await f.events()).some((e) => e.type === "question.answered"));
});

test("blank ask_main arguments leave the last question available to exactly one parallel request", async (t) => {
  const f = await localAgent(t, { config: { subagentMaxQuestions: 1, subagentQuestionTimeoutMs: 300 } });
  await success(f, await f.dispatch("question-budget"));
  const { blankQuestion, blankAssumption, answers } = await f.wait("budget");
  assert.match(blankQuestion.content[0].text, /requires question/);
  assert.match(blankAssumption.content[0].text, /requires the assumption/);
  assert.deepEqual(answers.map((answer) => JSON.parse(answer.content[0].text).status).sort(), [
    "refused",
    "timeout"
  ]);
  assert.equal((await f.events()).filter((event) => event.type === "question.raised").length, 1);
});

test("a second local agent can inspect the shared workspace and steer a peer over MCP", async (t) => {
  const f = await localAgent(t);
  const target = await f.dispatch("steer");
  await f.wait("waiting");
  const sender = await f.dispatch("tell " + target.callId);
  await success(f, sender);
  const report = await f.wait("peer");
  assert.equal(JSON.parse(report.peer.content[0].text).status, "queued");
  assert.match(report.browse.content[0].text, /runs/);
  assert.match((await f.wait("steering")).text, /Peer checked parser.ts/);
  await f.release("finish");
  await eventually(async () => (await f.trace(target)).some((e) => e.type === "message_end"));
  await f.release("accept");
  await success(f, target);
  assert.equal(
    (await f.events()).filter((e) => e.type === "inbox.consumed" && e.agentId === target.agentId).length,
    1
  );
});

test("a guidance message stays leased until Claude echoes it, even when the previous result arrives first", async (t) => {
  const f = await localAgent(t);
  const call = await f.dispatch("steer");
  await f.wait("waiting");
  const sent = await new CoordinatorRuntime().sendMessage({
    ...run,
    workspaceRoot: f.workspaceRoot,
    callId: call.callId,
    message: "Keep helper.ts"
  });
  assert.equal(sent.status, "queued");
  assert.match((await f.wait("steering")).text, /Keep helper.ts/);
  const inbox = new InboxStore(join(f.directory(call), "inbox-store.json"));
  assert.equal((await inbox.list(call.agentId))[0].state, "leased");
  await f.release("finish");
  await eventually(async () => (await f.trace(call)).some((e) => e.type === "message_end"));
  assert.equal((await inbox.list(call.agentId))[0].state, "leased");
  await f.release("accept");
  const reply = await success(f, call);
  assert.match(reply.response, /Used Maestro guidance/);
  assert.equal((await inbox.list(call.agentId))[0].state, "consumed");
  assert.equal((await f.events()).filter((e) => e.type === "inbox.consumed").length, 1);
});

test("an early CLI replay does not let a previous result settle the steered turn", async (t) => {
  const f = await localAgent(t);
  await f.release("early-replay");
  const call = await f.dispatch("steer");
  await f.wait("waiting");
  await new CoordinatorRuntime().sendMessage({
    ...run,
    workspaceRoot: f.workspaceRoot,
    callId: call.callId,
    message: "Keep types.ts"
  });
  await f.wait("steering");
  await f.release("accept");
  await f.wait("replayed");
  await f.release("finish");
  await eventually(async () => (await f.trace(call)).some((e) => e.type === "message_end"));
  await f.release("answer");
  const reply = await success(f, call);
  assert.match(reply.response, /Used Maestro guidance/);
  assert.equal((await f.events()).filter((e) => e.type === "inbox.consumed").length, 1);
});

for (const permission of ["auto", "full"])
  test(permission + " waits before the next tool during a pause and then resumes", async (t) => {
    const f = await localAgent(t, { executor: { runPermission: permission } });
    const call = await f.dispatch("pause");
    await f.wait("waiting");
    await pauseSubagents(f.workspaceRoot, "task", "run");
    await f.release("next");
    await eventually(async () => (await f.events()).some((e) => e.type === "subagent.paused"));
    assert.ok(!(await f.calls()).some((e) => e.kind === "after"));
    await resumeSubagents(f.workspaceRoot, "task", "run");
    await success(f, call);
    assert.ok((await f.events()).some((e) => e.type === "subagent.resumed"));
    const args = (await f.wait("run")).args;
    assert.ok(
      args.includes("--permission-mode=" + (permission === "auto" ? "default" : "bypassPermissions"))
    );
  });

for (const mode of ["foreground", "watchers"])
  test(
    mode + " returns the first result without waiting for an idle event or reading another turn",
    async (t) => {
      const f = await localAgent(t, { config: { subagentTimeoutMs: 3000 } });
      assert.match((await success(f, await f.dispatch(mode))).response, /^Foreground complete\./);
    }
  );

test("Claude waits through a slow automatic turn and its final idle event after a background task", async (t) => {
  const f = await localAgent(t);
  const call = await f.dispatch("background");
  await f.wait("background");
  await eventually(async () => (await f.trace(call)).some((e) => e.type === "message_end"));
  await delay(300);
  assert.equal((await f.record(call)).settledAt, undefined);
  await f.release("finish");
  await eventually(
    async () =>
      (await f.record(call)).settledAt ||
      (await f.trace(call)).filter((e) => e.type === "message_end").length === 2
  );
  await delay(350);
  const beforeIdle = await f.record(call);
  await f.release("idle");
  assert.match((await success(f, call)).response, /Build finished/);
  assert.equal(beforeIdle.settledAt, undefined);
});

test("a Claude CLI without session state can deliver a delayed result after task_notification", async (t) => {
  const f = await localAgent(t);
  await f.release("finish");
  assert.match((await success(f, await f.dispatch("background-legacy"))).response, /Build finished/);
});

test("requesting keeps a slow model call alive beyond the legacy fallback even without session state", async (t) => {
  const f = await localAgent(t);
  await f.release("finish");
  assert.match((await success(f, await f.dispatch("background-requesting"))).response, /Build finished/);
});

test("Claude idle finishes a cleared inventory without reading an unrelated later turn", async (t) => {
  const f = await localAgent(t);
  await f.release("finish");
  assert.match((await success(f, await f.dispatch("background-idle"))).response, /^Build dispatched\./);
});

test("a legacy CLI without another turn finishes even if a watcher keeps sending progress", async (t) => {
  const f = await localAgent(t, { config: { subagentTimeoutMs: 9000 } });
  await f.release("finish");
  assert.match((await success(f, await f.dispatch("background-silent"))).response, /^Build dispatched\./);
});
