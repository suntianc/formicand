import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { CoordinatorRuntime } from "../dist/src/runtime/coordinator-runtime.js";
import { readSubagentProgress } from "../dist/src/runtime/progress.js";
import { readRunStatistics } from "../dist/src/runtime/run-statistics.js";
import { InboxStore } from "../dist/src/runtime/scheduler.js";
import { pauseSubagents, resumeSubagents } from "../dist/src/runtime/subagent-pause.js";
import { SubagentQuestionStore } from "../dist/src/runtime/subagent-questions.js";
import { eventually } from "./fixtures/local-programs.mjs";
import { json, localAgent, run } from "./fixtures/local-agent.mjs";

const fixture = (t, options) => localAgent(t, { program: "antigravity", ...options });
async function success(f, call) {
  const reply = await f.callback(call);
  assert.equal(reply.status, "succeeded", reply.error);
  return reply;
}

test("Antigravity dispatch waits for commands and selects the model, effort, mode and local tools", async (t) => {
  const f = await fixture(t);
  const call = await f.dispatch("work");
  assert.match((await success(f, call)).response, /Completed the assigned work/);
  const start = await f.wait("run");
  assert.equal(start.home, f.root);
  assert.deepEqual(start.leaked, []);
  assert.deepEqual(start.build, ["java", "golang", "android", "nvm", "sock", "0"]);
  assert.equal(start.args.includes("--dangerously-skip-permissions"), false);
  assert.deepEqual(start.eager, ["formicand"]);
  assert.match(start.system, /Maestro/);
  assert.deepEqual((await f.wait("init")).capabilities, {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false
  });
  const prompt = await f.wait("prompt");
  assert.equal(prompt.commands, true);
  assert.equal(prompt.model, "pro");
  assert.equal(prompt.effort, "high");
  assert.equal(prompt.mode, "default");
  assert.ok((await f.wait("list")).names.includes("ask_main"));
  const session = await json(join((await f.record(call)).sessionDirectory, "local-session.json"));
  assert.deepEqual(session, {
    program: "antigravity",
    sessionId: start.sessionId,
    model: "pro",
    version: "1.6.4"
  });
  const ended = (await f.trace(call)).find((e) => e.type === "message_end");
  assert.equal(ended.message.usage.totalTokens, 18);
  assert.equal(ended.message.usage.cost, undefined);
  const view = await readSubagentProgress({ ...run, workspaceRoot: f.workspaceRoot });
  assert.equal(view.agents[0].program, "antigravity");
  assert.equal(view.agents[0].lastAssistantText, "Completed the assigned work.");
  const stats = await readRunStatistics({
    workspaceRoot: f.workspaceRoot,
    task: await f.store.readTask("task"),
    active: false
  });
  const usage = stats.agents.find((a) => a.agentId === call.agentId).usage;
  assert.equal(usage.totalTokens, 18);
  assert.equal(usage.responses, 1);
  const selected = (await f.events()).find((e) => e.type === "call.model_selected");
  assert.match(JSON.stringify(selected.payload), /antigravity/);
});

test("Antigravity accepts early commands, corrects unsafe defaults and falls back to explicit instructions", async (t) => {
  const f = await fixture(t);
  for (const name of ["no-append", "early-commands", "other-mode"]) await f.release(name);
  await success(f, await f.dispatch("work"));
  const start = await f.wait("run");
  assert.equal(start.system, undefined);
  assert.match((await f.wait("prompt")).text, /Maestro[\s\S]*Task from Maestro: work/);
  assert.equal((await f.wait("prompt")).mode, "default");
  assert.deepEqual(
    (await f.calls()).filter((c) => c.kind === "config" && c.agent).map((c) => c.value),
    ["pro", "high", "default"]
  );
});

test("Antigravity waits for a legacy mode change to take effect before dispatch", async (t) => {
  const f = await fixture(t);
  await f.release("legacy-mode");
  await f.release("other-mode");
  await success(f, await f.dispatch("work"));
  const calls = (await f.calls()).filter((row) => row.kind === "mode" || row.kind === "prompt");
  assert.deepEqual(
    calls.map((row) => row.kind),
    ["mode", "prompt"]
  );
  assert.equal(calls[1].mode, "default");
});

test("Antigravity streams merged text and tools with real titles, paths, exit codes, aliases and duplicates", async (t) => {
  const f = await fixture(t);
  const call = await f.dispatch("stream");
  await f.wait("streaming");
  await eventually(async () => (await f.trace(call)).some((row) => row.type === "tool_execution_update"));
  assert.equal((await f.record(call)).settledAt, undefined);
  await f.release("finish");
  const reply = await success(f, call);
  assert.match(reply.response, /All checked/);
  assert.doesNotMatch(reply.response, /Initial response/);
  const trace = await f.trace(call);
  const deltas = trace.filter((row) => row.type === "message_update").map((row) => row.assistantMessageEvent);
  assert.ok(deltas.length < 10);
  assert.equal(
    deltas
      .filter((row) => row.type === "thinking_delta")
      .map((row) => row.delta)
      .join(""),
    "Checking paths."
  );
  assert.equal(
    deltas
      .filter((row) => row.type === "text_delta")
      .map((row) => row.delta)
      .join(""),
    "Initial response is ready.All checked."
  );
  const starts = trace.filter((row) => row.type === "tool_execution_start");
  const ends = trace.filter((row) => row.type === "tool_execution_end");
  assert.deepEqual(
    starts.map((row) => row.toolName),
    [
      "bash",
      "read",
      "edit",
      "write",
      "ls",
      "grep",
      "find",
      "search",
      "visit",
      "load_skill",
      "browse_workspace",
      "custom_tool"
    ]
  );
  assert.equal(ends.length, starts.length);
  assert.equal(starts[0].args.command, "npm test");
  const path = join((await f.wait("run")).cwd, "A B.ts");
  assert.deepEqual(starts[1].args, { path, offset: 3, limit: 4 });
  assert.equal(starts[2].args.path, path);
  assert.equal(starts[3].args.path, path);
  assert.equal(ends[0].isError, true);
  assert.equal(ends[0].result.details.exitCode, 2);
  assert.equal(ends[0].result.content[0].text, "tests failed");
  assert.doesNotMatch(JSON.stringify(trace), /foreign|relayed|late duplicate|duplicate result|toolSummary/);
});

test("Antigravity auto checks every path and shell target, refuses unsafe callbacks and grants only once", async (t) => {
  const f = await fixture(t);
  await symlink(f.home, join(f.project, "linked"), process.platform === "win32" ? "junction" : "dir");
  const call = await f.dispatch("approvals");
  await success(f, call);
  const results = await f.wait("permissions");
  for (const key of ["normal", "bash", "allowedOutput"]) assert.equal(results[key], "choice-2", key);
  for (const key of [
    "partial",
    "override",
    "preview",
    "subject",
    "unknownSubject",
    "rawOutput",
    "unresolvedCommand",
    "blocked",
    "alias",
    "moved",
    "diff",
    "invalid",
    "empty",
    "outside",
    "kill",
    "redirected",
    "other",
    "dynamic",
    "child"
  ])
    assert.equal(results[key], "choice-1", key);
  for (const key of ["question", "wrong", "always"]) assert.equal(results[key], "cancelled", key);
  assert.equal(results.fs, -32601);
  assert.equal(results.cmd, -32601);
  const refused = (await f.events()).filter((row) => row.type === "guard.write_refused");
  assert.ok(refused.length >= 10);
  assert.ok(refused.every((row) => row.callId === call.callId));
  assert.ok(refused.some((row) => row.payload.pattern === "kill by name"));
});

test("Antigravity Reviewer runs tests in its own checkout, cannot edit and submits a validated verdict", async (t) => {
  const f = await fixture(t, { settings: { runPermission: "full" } });
  const call = await f.dispatch("review", { role: "reviewer" });
  const reply = await success(f, call);
  const start = await f.wait("run");
  assert.notEqual(start.cwd, await realpath(f.project));
  assert.ok(!start.args.includes("--dangerously-skip-permissions"));
  assert.deepEqual((await f.wait("native")).results, {
    edit: "hook",
    test: "executed",
    schema: "executed",
    invalid: "executed",
    submission: "executed"
  });
  assert.ok((await f.wait("list")).names.includes("submit_review"));
  assert.equal((await f.wait("review")).invalid.isError, true);
  assert.equal(reply.review.verdict, "pass");
  assert.match(reply.response, /Verified test/);
  assert.equal((await json(join(f.directory(call), "result.json"))).review.report, "Verified test");
  const missing = await f.callback(await f.dispatch("omit-review", { role: "reviewer" }));
  assert.equal(missing.status, "failed");
  assert.match(missing.error, /submit_review/);
});

test("Antigravity read-only agents get just the selected MCP servers and cannot enable editing through full", async (t) => {
  const f = await fixture(t, { settings: { inheritUserConfig: false } });
  await mkdir(join(f.home, "agents"));
  await writeFile(
    join(f.home, "agents", "checker.md"),
    [
      "---",
      "name: checker",
      "description: Review",
      "permission: read",
      "profile: local:antigravity#pro",
      "runPermission: full",
      "tools: [read]",
      "mcp: [compiler, remote, off, hidden]",
      "---",
      "CHECK_AGENT_PROMPT"
    ].join("\n")
  );
  await writeFile(
    join(f.home, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        compiler: { command: "demo", env: { SVC_KEY: "fixture-stdio-secret" } },
        remote: {
          url: "https://example.invalid/mcp",
          headers: { Authorization: "Bearer fixture-http-secret" }
        },
        off: { command: "unused", enabled: false },
        hidden: { command: "unused", exposure: "hidden" },
        other: { command: "unused" }
      }
    })
  );
  const call = await f.dispatch("read-only", { agent: "checker" });
  await success(f, call);
  const start = await f.wait("run");
  assert.ok(!start.args.includes("--dangerously-skip-permissions"));
  assert.deepEqual((await f.wait("native")).results, { edit: "hook", test: "hook" });
  assert.deepEqual(start.servers.sort(), ["compiler", "formicand", "remote"]);
  assert.equal(start.stdio, true);
  assert.equal(start.http, true);
  assert.match(start.system, /CHECK_AGENT_PROMPT/);
  assert.doesNotMatch(JSON.stringify([start.args, await f.trace(call)]), /fixture-(stdio|http)-secret/);
});

test("Antigravity ask_main leaves enough time for a durable reply and checks the HTTP bearer", async (t) => {
  const f = await fixture(t);
  const call = await f.dispatch("ask");
  const question = await eventually(async () =>
    (await f.main.list("main")).find((row) => row.kind === "subagent_question")
  );
  assert.equal(question.payload.question, "Which export?");
  assert.ok((await f.wait("run")).timeout >= 65 * 60);
  const list = await f.wait("list");
  assert.equal(list.denied, 403);
  assert.ok(list.names.includes("ask_main") && list.names.includes("send_peer_message"));
  assert.ok(!list.names.includes("submit_review") && !list.names.includes("read_attachment"));
  await new SubagentQuestionStore(f.workspaceRoot).answer(
    "task",
    question.payload.questionId,
    "Use helper.ts"
  );
  await success(f, call);
  const result = JSON.parse((await f.wait("answer")).answer.content[0].text);
  assert.equal(result.answer, "Use helper.ts");
  assert.equal(result.status, "answered");
});

test("invalid MCP questions consume none of the single remaining question slot", async (t) => {
  const f = await fixture(t, { config: { subagentMaxQuestions: 1, subagentQuestionTimeoutMs: 300 } });
  await success(f, await f.dispatch("ask-budget"));
  const { blank, missing, answers } = await f.wait("budget");
  assert.match(blank.content[0].text, /requires question/);
  assert.match(missing.content[0].text, /requires the assumption/);
  assert.deepEqual(answers.map((reply) => JSON.parse(reply.content[0].text).status).sort(), [
    "refused",
    "timeout"
  ]);
  assert.equal((await f.events()).filter((row) => row.type === "question.raised").length, 1);
});

for (const source of ["maestro", "peer", "rejected"])
  test("Antigravity waits for the end of the turn before sending a " + source + " message", async (t) => {
    const f = await fixture(t);
    await f.release("wait-accept");
    if (source === "rejected") await f.release("reject-next");
    const call = await f.dispatch("hold");
    await f.wait("waiting");
    if (source === "peer") {
      const sender = await f.dispatch("tell " + call.callId);
      await success(f, sender);
      const report = await f.wait("peer");
      assert.equal(JSON.parse(report.peer.content[0].text).status, "queued");
      assert.match(report.browse.content[0].text, /runs/);
    } else {
      const sent = await new CoordinatorRuntime().sendMessage({
        ...run,
        workspaceRoot: f.workspaceRoot,
        callId: call.callId,
        message: "Keep helper.ts"
      });
      assert.equal(sent.status, "queued");
    }
    const inbox = new InboxStore(join(f.directory(call), "inbox-store.json"));
    const state = async () => (await inbox.list(call.agentId))[0]?.state;
    await eventually(async () => (await state()) === "leased");
    assert.ok(!(await f.calls()).some((row) => row.kind === "steering"));
    await f.release("finish");
    assert.match(
      (await f.wait("steering")).text,
      source === "peer" ? /Peer checked parser.ts/ : /Keep helper.ts/
    );
    assert.equal(await state(), "leased");
    await f.release("accept");
    if (source === "rejected") {
      assert.equal((await f.callback(call)).status, "failed");
      assert.notEqual(await state(), "consumed");
    } else {
      assert.match((await success(f, call)).response, /Continued/);
      assert.equal(await state(), "consumed");
      assert.equal(
        (await f.events()).filter((row) => row.type === "inbox.consumed" && row.agentId === call.agentId)
          .length,
        1
      );
    }
    const first = await f.wait("prompt");
    const sent = (await f.calls()).filter(
      (row) => row.kind === "prompt" && row.sessionId === first.sessionId
    );
    assert.equal(sent.length, 2);
    assert.ok(sent.every((row) => !row.overlap));
  });

for (const runPermission of ["auto", "full"])
  test(
    "Antigravity cancels an active prompt on pause and resumes in place under " + runPermission,
    async (t) => {
      const f = await fixture(t, { executor: { runPermission } });
      const call = await f.dispatch("pause");
      await f.wait("waiting");
      assert.equal(
        (await f.wait("run")).args.includes("--dangerously-skip-permissions"),
        runPermission === "full"
      );
      await pauseSubagents(f.workspaceRoot, "task", "run");
      assert.equal((await f.wait("interrupted")).sessionId, (await f.wait("prompt")).sessionId);
      await eventually(async () => (await f.events()).some((row) => row.type === "subagent.paused"));
      assert.equal((await f.calls()).filter((row) => row.kind === "prompt").length, 1);
      await resumeSubagents(f.workspaceRoot, "task", "run");
      assert.match((await success(f, call)).response, /Continued/);
      assert.ok((await f.events()).some((row) => row.type === "subagent.resumed"));
      const prompts = (await f.calls()).filter((row) => row.kind === "prompt");
      assert.equal(prompts.length, 2);
      assert.equal(prompts[0].sessionId, prompts[1].sessionId);
    }
  );

test("Antigravity waits through early end_turn, the last tool and a delayed model reply", async (t) => {
  const f = await fixture(t);
  const call = await f.dispatch("background");
  await f.wait("waiting");
  await eventually(async () =>
    (await f.trace(call)).some((e) => e.assistantMessageEvent?.delta.includes("后台任务"))
  );
  assert.equal((await f.record(call)).settledAt, undefined);
  await f.release("finish");
  await f.wait("tool-exited");
  await delay(2300);
  assert.equal((await f.record(call)).settledAt, undefined);
  assert.ok(!(await f.trace(call)).some((e) => e.type === "agent_end"));
  await f.release("reply");
  const reply = await success(f, call);
  assert.match(reply.response, /Build finished/);
  assert.doesNotMatch(reply.response, /Provisional/);
});

test("Antigravity preserves the first chunk when a follow-up starts in the end_turn frame batch", async (t) => {
  const f = await fixture(t);
  const reply = await success(f, await f.dispatch("background-burst"));
  assert.equal(reply.response.split("\n")[0], "Build finished.");
});
