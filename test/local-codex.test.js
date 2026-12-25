import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { CoordinatorRuntime } from "../dist/src/runtime/coordinator-runtime.js";
import { readSubagentProgress } from "../dist/src/runtime/progress.js";
import { readRunStatistics } from "../dist/src/runtime/run-statistics.js";
import { InboxStore } from "../dist/src/runtime/scheduler.js";
import { pauseSubagents, resumeSubagents } from "../dist/src/runtime/subagent-pause.js";
import { SubagentQuestionStore } from "../dist/src/runtime/subagent-questions.js";
import { json, localAgent, run } from "./fixtures/local-agent.mjs";
import { eventually } from "./fixtures/local-programs.mjs";

test("Codex dispatch uses the selected account, native model, tools and session without an API profile", async (t) => {
  const f = await localAgent(t, { program: "codex" });
  const call = await f.dispatch("work");
  const reply = await f.callback(call);
  assert.equal(reply.status, "succeeded", reply.error);
  assert.match(reply.response, /Completed the assigned work/);
  const launch = await f.wait("run");
  assert.equal(launch.home, f.root);
  assert.equal(launch.configLoaded, true);
  assert.equal(launch.effort, "high");
  assert.equal((await f.wait("prompt")).effort, "high");
  assert.deepEqual(launch.leaked, []);
  assert.equal(launch.secretArg, false);
  assert.equal(launch.approval, "on-request");
  assert.equal(launch.sandbox.type, "workspaceWrite");
  assert.match((await f.wait("prompt")).system, /Maestro/);
  const session = await json(join((await f.record(call)).sessionDirectory, "local-session.json"));
  assert.deepEqual(session, {
    program: "codex",
    sessionId: launch.threadId,
    model: "mini",
    version: "0.180.0"
  });
  const view = await readSubagentProgress({ ...run, workspaceRoot: f.workspaceRoot });
  assert.equal(view.agents[0].program, "codex");
  assert.equal(view.agents[0].lastAssistantText, "Completed the assigned work.");
  const stats = await readRunStatistics({
    workspaceRoot: f.workspaceRoot,
    task: await f.store.readTask("task"),
    active: false
  });
  const usage = stats.agents.find((a) => a.agentId === call.agentId).usage;
  assert.equal(usage.totalTokens, 24);
  assert.equal(usage.responses, 1);
  const ended = (await f.trace(call)).find((e) => e.type === "message_end");
  assert.equal(ended.message.usage.cacheRead, 7);
  assert.equal(ended.message.usage.cost, undefined);
});

const fixture = (t, options = {}) => localAgent(t, { program: "codex", ...options });
async function success(f, call) {
  const reply = await f.callback(call);
  assert.equal(
    reply.status,
    "succeeded",
    reply.error + " " + JSON.stringify((await f.calls()).filter((c) => c.kind === "error"))
  );
  return reply;
}

test("Codex streams text and summaries, reports each path, deduplicates replayed items and usage", async (t) => {
  const f = await fixture(t);
  const call = await f.dispatch("stream");
  await f.wait("stream");
  const view = await eventually(async () => {
    const progress = await readSubagentProgress({ ...run, workspaceRoot: f.workspaceRoot });
    const agent = progress.agents[0];
    return agent.lastAssistantText === "Streaming progress" && agent;
  });
  assert.equal(view.status, "running");
  await f.release("finish");
  const reply = await success(f, call);
  assert.match(reply.response, /结果\u2028OK\u2029Done/);
  const trace = await f.trace(call);
  const deltas = trace.filter((row) => row.type === "message_update").map((row) => row.assistantMessageEvent);
  const summaries = deltas
    .filter((row) => row.type === "thinking_delta")
    .map((row) => row.delta)
    .join("");
  assert.match(summaries, /Run tests/);
  assert.equal(summaries.match(/Checking the build/g).length, 1);
  assert.equal(summaries.match(/已压缩上下文/g).length, 1);
  assert.doesNotMatch(JSON.stringify(trace), /private-content/);
  assert.ok(deltas.length < "Streaming progress".length);
  for (const [id, name] of [
    ["inspect", "read"],
    ["browse", "browse_workspace"]
  ]) {
    assert.deepEqual(
      trace.filter((row) => row.toolCallId === id).map((row) => [row.type, row.toolName]),
      ["start", "update", "end"].map((phase) => ["tool_execution_" + phase, name])
    );
  }
  const files = trace.filter(
    (row) => row.type === "tool_execution_end" && row.toolCallId.startsWith("file:")
  );
  assert.deepEqual(
    files.map((row) => [row.toolName, row.result.details]),
    [
      ["edit", { path: "app.js", additions: 2, deletions: 1 }],
      ["write", { path: "added", additions: 2, deletions: 0 }],
      ["edit", { path: "deleted", additions: 0, deletions: 1 }]
    ]
  );
  assert.equal(files[0].result.content[0].text, "app.js +2 -1");
  const messages = trace.filter((row) => row.type === "message_end");
  assert.equal(messages.length, 1);
  assert.equal(messages[0].message.usage.totalTokens, 48);
  assert.equal(trace.at(-1).type, "agent_end");
});

test("Codex auto evaluates in-flight approvals, including moves, command targets and explicit permission grants", async (t) => {
  const f = await fixture(t);
  await symlink(f.root, join(f.project, "outside-link"), process.platform === "win32" ? "junction" : "dir");
  const call = await f.dispatch("approvals");
  await success(f, call);
  const d = await f.wait("decisions");
  for (const name of ["allow", "good"]) assert.equal(d[name].decision, "accept", name);
  for (const name of [
    "move",
    "protectedFile",
    "shell",
    "outside",
    "byName",
    "missing",
    "alias",
    "extra",
    "foreign"
  ])
    assert.equal(d[name].decision, "decline", name);
  assert.deepEqual(d.session, { permissions: {}, scope: "turn" });
  assert.equal(d.local.permissions.fileSystem.entries[0].access, "write");
  assert.equal(d.local.scope, "turn");
  assert.deepEqual(d.interactive, { answers: {} });
  const refused = (await f.events()).filter((row) => row.type === "guard.write_refused");
  assert.ok(refused.some((row) => row.payload.pattern === "kill by name"));
  assert.equal(
    refused.filter((row) => row.payload.path === "protected.txt" && row.payload.toolName === "bash").length,
    2
  );
  assert.ok(refused.some((row) => row.payload.path === "outside-link/other"));
  assert.ok(refused.every((row) => row.callId === call.callId));
  assert.equal(await readFile(join(f.project, "protected.txt"), "utf8"), "unchanged");
  assert.equal(existsSync(join(f.root, "elsewhere.txt")), false);
});

test("an isolated Codex run also suppresses attribution on the first commit of a new repository", async (t) => {
  const f = await fixture(t, { settings: { inheritUserConfig: false } });
  await rename(join(f.project, ".git"), join(f.root, "previous-git"));
  await success(f, await f.dispatch("initial-commit"));
  const commit = await f.wait("commit");
  assert.match(commit.body, /Co-authored-by: Fixture/);
  assert.doesNotMatch(commit.body, /Co-authored-by: Codex/);
});

test("Codex refuses writes after a dynamic cd even without protected paths", async (t) => {
  const f = await fixture(t);
  delete process.env.FORMICAND_PROTECTED_PATHS;
  await mkdir(join(f.project, "src"));
  await success(f, await f.dispatch("dynamic-cd"));
  const { dynamic, local } = await f.wait("writes");
  assert.equal(dynamic.decision, "decline");
  assert.equal(local.decision, "accept");
  assert.ok(
    (await f.events()).some((row) => row.type === "guard.write_refused" && row.payload.path === "out.txt")
  );
});

for (const inherit of [false, true])
  test("linked Git checkout, deliverables and attribution with inheritUserConfig=" + inherit, async (t) => {
    const f = await fixture(t, { settings: { inheritUserConfig: inherit } });
    const own = process.env.CODEX_HOME;
    await writeFile(join(own, "auth.lock"), "");
    for (const hook of ["pre-commit", "prepare-commit-msg"])
      await writeFile(
        join(f.project, ".git", "hooks", hook),
        "#!/bin/sh\necho " + hook + " >> seen-hooks\n",
        { mode: 0o755 }
      );
    const call = await f.dispatch("commit", { developmentId: "development" });
    await success(f, call);
    const run = await f.wait("run"),
      commit = await f.wait("commit");
    const args = run.args;
    assert.ok(
      args.includes("features.hooks=false") &&
        args.includes("model_reasoning_effort=medium") &&
        args.includes("notify=[]")
    );
    assert.equal(run.hooks, false);
    assert.deepEqual(run.notify, []);
    const originalHome = inherit || (process.platform === "win32" && run.own === own);
    assert.equal(run.configLoaded, originalHome);
    assert.equal(run.authTarget, await realpath(join(own, "auth.json")));
    assert.equal(run.lockTarget, await realpath(join(own, "auth.lock")));
    assert.equal(run.hasGitHook, !inherit);
    assert.equal(run.exclude.includes("LOCAL_MCP_BEARER"), true);
    assert.equal(run.fs[join(run.cwd, "protected.txt")], "read");
    assert.equal(run.fs[run.cwd], "write");
    assert.equal(run.fs[await realpath(f.project)], undefined);
    for (const root of [commit.dir, commit.common, commit.output]) {
      assert.ok(run.sandbox.writableRoots.includes(root), root);
      assert.equal(run.fs[root], "write");
    }
    assert.equal(await readFile(join(commit.output, "report.txt"), "utf8"), "reported");
    assert.match(commit.body, /Co-authored-by: Fixture/);
    assert.equal(commit.body.includes("Co-authored-by: Codex"), inherit);
    assert.equal(
      await readFile(join(call.workspace, "seen-hooks"), "utf8"),
      "pre-commit\nprepare-commit-msg\n"
    );
    assert.equal(existsSync(run.own), originalHome);
    assert.equal(await readFile(join(own, "auth.json"), "utf8"), "fixture-only");
    assert.equal(await readFile(join(own, "config.toml"), "utf8"), 'model_reasoning_effort = "persistent"\n');
  });

test("full uses danger-full-access and never for the thread and turn", async (t) => {
  const f = await fixture(t, { executor: { runPermission: "full" } });
  await success(f, await f.dispatch("work"));
  for (const event of ["run", "prompt"]) {
    const row = await f.wait(event);
    assert.equal(row.sandbox.type, "dangerFullAccess");
    assert.equal(row.approval, "never");
  }
});

test("Codex Reviewer can test an isolated checkout and must submit a valid conclusion", async (t) => {
  const f = await fixture(t, { settings: { runPermission: "full" } });
  const call = await f.dispatch("review", { role: "reviewer" });
  const reply = await success(f, call);
  const launch = await f.wait("run");
  assert.notEqual(launch.cwd, await realpath(f.project));
  assert.equal(launch.sandbox.type, "workspaceWrite");
  assert.equal(launch.approval, "on-request");
  assert.equal((await f.wait("prompt")).approval, "on-request");
  const output = launch.sandbox.writableRoots.find((path) => path.endsWith("deliverables"));
  assert.ok(output);
  assert.deepEqual(
    Object.keys(launch.fs)
      .filter((path) => launch.fs[path] === "write")
      .sort(),
    [launch.cwd, output].sort()
  );
  const role = await f.wait("role");
  assert.equal(role.edit.decision, "decline");
  assert.equal(role.bash.decision, "accept");
  assert.ok((await f.wait("list")).names.includes("submit_review"));
  assert.equal((await f.wait("review")).invalid.isError, true);
  assert.equal(reply.review.verdict, "pass");
  assert.equal((await json(join(f.directory(call), "result.json"))).review.report, "Verified test");
  const missing = await f.callback(await f.dispatch("omit-review", { role: "reviewer" }));
  assert.equal(missing.status, "failed");
  assert.match(missing.error, /submit_review/);
});

test("a Reviewer submission is settled even when Codex emits no final message", async (t) => {
  const f = await fixture(t);
  const call = await f.dispatch("review-only", { role: "reviewer" });
  const reply = await success(f, call);
  assert.equal(reply.review.verdict, "pass");
  assert.match(reply.response, /Verified test/);
  assert.equal((await json(join(f.directory(call), "result.json"))).review.report, "Verified test");
  const verdict = await success(f, await f.dispatch("verdict-only", { role: "reviewer" }));
  assert.equal(verdict.review.verdict, "pass");
  assert.match(verdict.response, /pass/);
});

test("a custom read-only Codex Agent keeps its sandbox even under full, with selected MCP servers only", async (t) => {
  const f = await fixture(t, { settings: { inheritUserConfig: false } });
  await mkdir(join(f.home, "agents"));
  await writeFile(
    join(f.home, "agents", "checker.md"),
    [
      "---",
      "name: checker",
      "description: Review",
      "permission: read",
      "profile: local:codex#mini",
      "runPermission: full",
      "tools: [read]",
      "mcp: [compiler, remote, off]",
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
        other: { command: "unused" }
      }
    })
  );
  const call = await f.dispatch("read-only", { agent: "checker" });
  await success(f, call);
  const launch = await f.wait("run");
  assert.equal(launch.sandbox.type, "readOnly");
  assert.equal(launch.configLoaded, process.platform === "win32" && launch.own === process.env.CODEX_HOME);
  assert.equal(launch.approval, "on-request");
  assert.equal((await f.wait("prompt")).approval, "on-request");
  assert.equal((await f.wait("role")).bash.decision, "decline");
  assert.equal((await f.wait("role")).edit.decision, "decline");
  assert.deepEqual(launch.servers.sort(), ["compiler", "formicand", "remote"]);
  assert.match((await f.wait("prompt")).system, /CHECK_AGENT_PROMPT/);
  assert.doesNotMatch(JSON.stringify([launch.args, await f.trace(call)]), /fixture-(?:stdio|http)-secret/);
});

test("Codex ask_main leaves enough time for a durable reply and checks the HTTP bearer", async (t) => {
  const f = await fixture(t);
  const call = await f.dispatch("ask");
  const question = await eventually(async () =>
    (await f.main.list("main")).find((row) => row.kind === "subagent_question")
  );
  assert.equal(question.payload.question, "Which export?");
  assert.ok((await f.wait("run")).timeout > 3600);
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

test("Codex acknowledges a peer message only when the same turn accepts the steer", async (t) => {
  const f = await fixture(t);
  const target = await f.dispatch("steer");
  await f.wait("waiting");
  const sender = await f.dispatch("tell " + target.callId);
  await success(f, sender);
  const report = await f.wait("peer");
  assert.equal(JSON.parse(report.peer.content[0].text).status, "queued");
  assert.match(report.browse.content[0].text, /runs/);
  const steer = await f.wait("steering");
  assert.match(steer.text, /Peer checked parser.ts/);
  assert.equal(steer.expected, (await f.wait("prompt")).turnId);
  const inbox = new InboxStore(join(f.directory(target), "inbox-store.json"));
  assert.equal((await inbox.list(target.agentId))[0].state, "leased");
  await f.release("accept");
  const reply = await success(f, target);
  assert.match(reply.response, /Used Maestro guidance/);
  assert.equal((await inbox.list(target.agentId))[0].state, "consumed");
  assert.equal(
    (await f.events()).filter((row) => row.type === "inbox.consumed" && row.agentId === target.agentId)
      .length,
    1
  );
});

for (const late of [false, true])
  test(
    "Codex handles an unconfirmed steer without losing or duplicating guidance, previous turn ended=" + late,
    async (t) => {
      const f = await fixture(t);
      if (!late) await f.release("omit-steer");
      const call = await f.dispatch(late ? "late-steer" : "steer");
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
      await f.release("accept");
      const reply = await f.callback(call);
      if (late) {
        assert.equal(reply.status, "succeeded", reply.error);
        assert.match(reply.response, /Continued/);
        const turns = (await f.calls()).filter((row) => row.kind === "prompt");
        assert.equal(turns.length, 2);
        assert.equal(turns[0].threadId, turns[1].threadId);
        assert.match(turns[1].text, /Keep helper.ts/);
        assert.equal((await inbox.list(call.agentId))[0].state, "consumed");
      } else {
        assert.equal(reply.status, "failed");
        assert.match(reply.error, /协议/);
        assert.notEqual((await inbox.list(call.agentId))[0].state, "consumed");
      }
    }
  );

for (const runPermission of ["auto", "full"])
  test("pause interrupts the active Codex turn and resumes in place under " + runPermission, async (t) => {
    const f = await fixture(t, { executor: { runPermission } });
    const call = await f.dispatch("pause");
    await f.wait("waiting");
    await pauseSubagents(f.workspaceRoot, "task", "run");
    const interrupted = await f.wait("interrupted");
    assert.equal(interrupted.turnId, (await f.wait("prompt")).turnId);
    await eventually(async () => (await f.events()).some((row) => row.type === "subagent.paused"));
    assert.equal((await f.calls()).filter((row) => row.kind === "prompt").length, 1);
    await resumeSubagents(f.workspaceRoot, "task", "run");
    assert.match((await success(f, call)).response, /Continued/);
    assert.ok((await f.events()).some((row) => row.type === "subagent.resumed"));
    const turns = (await f.calls()).filter((row) => row.kind === "prompt");
    assert.equal(turns.length, 2);
    assert.equal(turns[0].threadId, turns[1].threadId);
    assert.notEqual(turns[0].turnId, turns[1].turnId);
  });

test("Codex waits through a paginated background inventory until the last command really finishes", async (t) => {
  const f = await fixture(t);
  const call = await f.dispatch("background");
  await eventually(async () => (await f.calls()).filter((row) => row.kind === "inventory").length >= 3);
  assert.equal((await f.record(call)).settledAt, undefined);
  assert.ok(!(await f.trace(call)).some((e) => e.type === "agent_end"));
  await f.release("finish");
  assert.match((await success(f, call)).response, /Foreground done/);
  const end = (await f.trace(call)).find((e) => e.type === "tool_execution_end" && e.toolCallId === "bg");
  assert.equal(end.isError, false);
  assert.match(end.result.content[0].text, /Built successfully/);
});

test("Codex still waits for an earlier turn's background process after pause and resume", async (t) => {
  const f = await fixture(t);
  const call = await f.dispatch("background-pause");
  await f.wait("waiting");
  await pauseSubagents(f.workspaceRoot, "task", "run");
  await f.wait("interrupted");
  await eventually(async () => (await f.events()).some((row) => row.type === "subagent.paused"));
  await resumeSubagents(f.workspaceRoot, "task", "run");
  await eventually(
    async () =>
      (await f.record(call)).settledAt ||
      (await f.calls()).filter((row) => row.kind === "inventory").length >= 2
  );
  assert.equal((await f.record(call)).settledAt, undefined);
  assert.equal((await f.calls()).filter((row) => row.kind === "prompt").length, 2);
  await f.release("finish");
  assert.match((await success(f, call)).response, /Continued/);
});

test("only the selected turn's explicit completion ends a Codex call, even if it precedes the RPC reply", async (t) => {
  const f = await fixture(t);
  const call = await f.dispatch("wrong-thread");
  await f.wait("waiting");
  assert.equal((await f.record(call)).settledAt, undefined);
  await f.release("finish");
  assert.match((await success(f, call)).response, /Completed/);
  assert.doesNotMatch(JSON.stringify(await f.trace(call)), /old answer/);
  assert.match((await success(f, await f.dispatch("early-done"))).response, /Early reply/);
});
