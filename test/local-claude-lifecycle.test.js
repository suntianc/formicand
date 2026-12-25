import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import {
  processIsAlive,
  processGroupIsAlive,
  matchProcessIdentity
} from "../dist/src/runtime/process-identity.js";
import { readSubagentProgress } from "../dist/src/runtime/progress.js";
import { SubagentQuestionStore } from "../dist/src/runtime/subagent-questions.js";
import { eventually } from "./fixtures/local-programs.mjs";
import { localAgent, run, json } from "./fixtures/local-agent.mjs";

async function exited(f, call, external) {
  const record = await f.record(call);
  await eventually(
    () =>
      !processIsAlive(record.pid) &&
      !processGroupIsAlive(record.pid) &&
      !processIsAlive(external.pid) &&
      !processIsAlive(external.child) &&
      !processIsAlive(external.detached),
    2500
  );
  assert.equal((await f.calls()).filter((e) => e.kind === "run").length, 1);
  assert.equal((await f.scheduler.list())[0].attempts, 1);
}

test("cancelling a local call closes even an uncooperative CLI and its command", async (t) => {
  const f = await localAgent(t);
  const call = await f.dispatch("block");
  const cli = await f.wait("stuck");
  await f.cancel(call);
  assert.equal((await f.callback(call)).status, "cancelled");
  await exited(f, call, cli);
});

test("a timed out CLI leaves a timed_out outcome and no background process", async (t) => {
  const f = await localAgent(t, { config: { subagentTimeoutMs: 2500 } });
  const call = await f.dispatch("block");
  const cli = await f.wait("stuck");
  const reply = await f.callback(call);
  assert.equal(reply.status, "timed_out", reply.error);
  assert.match(reply.error, /超时/);
  assert.equal(
    (await readSubagentProgress({ ...run, workspaceRoot: f.workspaceRoot })).agents[0].status,
    "timed_out"
  );
  await exited(f, call, cli);
});

test("a CLI and its background process cannot outlive SIGKILL of the runner", async (t) => {
  const f = await localAgent(t);
  const call = await f.dispatch("block");
  const cli = await f.wait("stuck");
  const record = await f.record(call);
  assert.equal(await matchProcessIdentity(record), true);
  process.kill(record.pid, "SIGKILL");
  assert.equal((await f.callback(call)).status, "failed");
  await exited(f, call, cli);
});

test("a completed result survives a CLI which refuses to exit", async (t) => {
  const f = await localAgent(t);
  const call = await f.dispatch("ignore-exit");
  const cli = await f.wait("stuck");
  const reply = await f.callback(call);
  assert.equal(reply.status, "succeeded", reply.error);
  await exited(f, call, cli);
});

test("a runner killed inside ask_main leaves no pending question", async (t) => {
  const f = await localAgent(t);
  const call = await f.dispatch("ask");
  const question = await eventually(async () =>
    (await f.main.list("main")).find((item) => item.kind === "subagent_question")
  );
  const record = await f.record(call);
  assert.equal(await matchProcessIdentity(record), true);
  process.kill(record.pid, "SIGKILL");
  assert.equal((await f.callback(call)).status, "failed");
  const store = new SubagentQuestionStore(f.workspaceRoot);
  assert.equal((await store.read("task", question.payload.questionId)).status, "expired");
  const expired = (await f.events()).filter((e) => e.type === "question.expired_on_terminal");
  assert.deepEqual(
    expired.map((e) => e.payload.questionIds),
    [[question.payload.questionId]]
  );
});

test("rework continues the original Claude session in the same development checkout", async (t) => {
  const f = await localAgent(t);
  const original = await f.dispatch("first", { developmentId: "development" });
  const first = await f.callback(original);
  assert.equal(first.status, "succeeded", first.error);
  const session = await json(join((await f.record(original)).sessionDirectory, "local-session.json"));
  const rework = await f.dispatch("fix this", { continueCallId: original.callId });
  assert.equal(rework.agentId, original.agentId);
  assert.equal(rework.workspace, original.workspace);
  const reply = await f.callback(rework);
  assert.equal(reply.status, "succeeded", reply.error);
  const runs = (await f.calls()).filter((e) => e.kind === "run");
  assert.equal(runs.length, 2);
  assert.ok(runs[1].args.includes("--resume=" + session.sessionId));
  assert.equal(runs[1].session_id, session.sessionId);
  assert.equal(runs[1].cwd, runs[0].cwd);
  assert.equal((await f.calls()).filter((e) => e.kind === "probe").length, 1);
});

test("switching program or switching to Pi refuses continuation at dispatch before a queue write", async (t) => {
  const f = await localAgent(t);
  const original = await f.dispatch("first", { developmentId: "development" });
  const reply = await f.callback(original);
  assert.equal(reply.status, "succeeded", reply.error);
  for (const profileId of ["local:codex#another", "api-profile"]) {
    f.config.roleModels.host.executor.profileId = profileId;
    await assert.rejects(
      f.dispatch("continue", { continueCallId: original.callId }),
      /Claude.*改派新任务.*要点.*任务书/
    );
  }
  assert.equal((await f.scheduler.list()).length, 1);
});

test("a Pi transcript cannot be resumed by Claude", async (t) => {
  const f = await localAgent(t);
  await f.stop();
  const agentId = "subagent_1",
    stepId = "call-first";
  const directory = join(f.root, "work-items", stepId);
  const session = join(f.taskRoot, "sessions", agentId, "pi", stepId);
  await mkdir(session, { recursive: true });
  await writeFile(
    join(session, "transcript.jsonl"),
    JSON.stringify({ type: "session", id: stepId, cwd: directory }) + "\n"
  );
  await f.scheduler.enqueue({
    ...run,
    stepId,
    agentId,
    importance: "normal",
    payload: {
      delegation: { role: "executor" },
      developmentId: "development",
      workItemSite: { directory, branch: "formicand/work/" + stepId, developmentDirectory: f.project }
    }
  });
  const lease = await f.scheduler.claim("fixture");
  await f.scheduler.complete(stepId, lease.lease.token);
  await f.start();
  await assert.rejects(
    f.dispatch("continue", { continueCallId: stepId }),
    /Pi.*Claude.*改派新任务.*要点.*任务书/
  );
  assert.equal((await f.scheduler.list()).length, 1);
  assert.equal((await f.calls()).length, 0);
});

test("concurrent rework requests cannot share a running native session", async (t) => {
  const f = await localAgent(t);
  const original = await f.dispatch("first", { developmentId: "development" });
  assert.equal((await f.callback(original)).status, "succeeded");
  // Both requests have read the original queue before either can be admitted.
  const { promise, resolve } = Promise.withResolvers();
  let checking = 0;
  const check = f.programs.forDispatch;
  f.programs.forDispatch = async (selection) => {
    if (++checking === 2) resolve();
    await promise;
    return check(selection);
  };
  const answers = await Promise.allSettled(
    ["left", "right"].map((task) => f.dispatch(task, { continueCallId: original.callId }))
  );
  assert.equal(answers.filter((x) => x.status === "fulfilled").length, 1);
  assert.match(answers.find((x) => x.status === "rejected").reason.message, /续接/);
  const reply = await f.callback(answers.find((x) => x.status === "fulfilled").value);
  assert.equal(reply.status, "succeeded", reply.error);
  assert.equal((await f.scheduler.list()).length, 2);
});

test("a runtime quota report updates the cached reset time before the next dispatch", async (t) => {
  const f = await localAgent(t);
  const call = await f.dispatch("quota");
  const reply = await f.callback(call);
  assert.equal(reply.status, "failed");
  assert.match(reply.error, /Claude.*额度.*2033.*恢复/);
  const cache = f.programs.snapshot().programs.find((item) => item.program === "claude");
  assert.ok(
    cache.limits.some((item) => item.usedPercent === 100 && item.resetsAt === "2033-05-18T03:33:20.000Z")
  );
  await assert.rejects(f.dispatch("again"), /Claude.*额度.*2033.*恢复/);
  assert.equal((await f.scheduler.list()).length, 1);
  assert.equal((await f.calls()).filter((e) => e.kind === "probe").length, 1);
  assert.equal((await f.calls()).filter((e) => e.kind === "run").length, 1);
});

for (const [mode, message] of [
  ["overage-network", /网络连接中断/],
  ["overage-server", /服务暂时不可用/],
  ["overage-output", /本轮输出上限/]
])
  test(mode + " keeps the actual error and leaves Claude available for the next dispatch", async (t) => {
    const f = await localAgent(t);
    const reply = await f.callback(await f.dispatch(mode));
    assert.equal(reply.status, "failed");
    assert.match(reply.error, message);
    const cache = f.programs.snapshot().programs.find((item) => item.program === "claude");
    assert.equal(cache.limits.find((limit) => limit.id === "five_hour").usedPercent, 5);
    assert.equal((await f.callback(await f.dispatch("again"))).status, "succeeded");
  });

for (const [mode, message] of [
  ["quota-assistant", /Claude.*额度.*2033.*恢复/],
  ["quota-retry", /Claude.*额度.*2033.*恢复/],
  ["error-authentication_failed", /登录/],
  ["error-model_not_found", /模型 sonnet 不可用/],
  ["error-prompt is too long", /上下文过长/],
  ["error-connection reset", /网络连接中断/],
  ["crash", /退出/]
])
  test("a failed local call reports " + mode + " without a retry or private diagnostics", async (t) => {
    const f = await localAgent(t);
    const call = await f.dispatch(mode);
    const reply = await f.callback(call);
    assert.equal(reply.status, "failed");
    assert.match(reply.error, message);
    assert.doesNotMatch(
      JSON.stringify([reply, await f.trace(call), await f.events()]),
      /fixture-error-secret/
    );
    assert.doesNotMatch(
      await readFile(join(f.directory(call), "agent-stderr.log"), "utf8"),
      /fixture-error-secret/
    );
    assert.equal((await f.scheduler.list())[0].attempts, 1);
  });

import { fork } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

test("a replacement backend adopts the live runner after the owning backend dies and its lease expires", async (t) => {
  const f = await localAgent(t);
  await f.stop();
  const owner = fork(new URL("./fixtures/local-backend.mjs", import.meta.url), [f.root], {
    execArgv: [],
    stdio: ["ignore", "ignore", "inherit", "ipc"]
  });
  let call;
  try {
    [call] = await Promise.race([
      once(owner, "message"),
      once(owner, "exit").then(() => {
        throw new Error("backend exited before dispatch");
      })
    ]);
    await f.wait("waiting");
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) {
      const exit = once(owner, "exit");
      owner.kill("SIGKILL");
      await exit;
    }
    await delay(1100);
    await f.start();
  }
  const runner = await f.record(call);
  assert.equal(await matchProcessIdentity(runner), true);
  const before = (await f.scheduler.list())[0].lease.expiresAt;
  await eventually(async () => (await f.scheduler.list())[0].lease?.expiresAt > before);
  await f.release("finish");
  const reply = await f.callback(call);
  assert.equal(reply.status, "succeeded", reply.error);
  assert.equal((await f.record(call)).pid, runner.pid);
  assert.equal((await f.calls()).filter((item) => item.kind === "run").length, 1);
  assert.equal((await f.main.list("main")).filter((item) => item.kind === "callback").length, 1);
  assert.equal((await f.scheduler.list())[0].status, "completed");
});
