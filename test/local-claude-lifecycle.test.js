import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { localAgent, run, json } from "./fixtures/local-agent.mjs";
import { localProcessTests } from "./fixtures/local-lifecycle.mjs";

localProcessTests("claude");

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
