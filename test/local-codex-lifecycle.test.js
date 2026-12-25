import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { codexError } from "../dist/src/local-agents/codex/errors.js";
import { processIsAlive } from "../dist/src/runtime/process-identity.js";
import { localAgent, json } from "./fixtures/local-agent.mjs";
import { localProcessTests } from "./fixtures/local-lifecycle.mjs";
import { eventually } from "./fixtures/local-programs.mjs";

localProcessTests("codex");

const fixture = (t, options = {}) => localAgent(t, { program: "codex", ...options });
const limit = (f) =>
  f.programs
    .snapshot()
    .programs.find((row) => row.program === "codex")
    .limits.find((row) => row.id === "codex:primary");
async function exited(f) {
  const cli = await f.wait("stuck");
  await eventually(() => ![cli.pid, cli.child, cli.detached].some((pid) => processIsAlive(pid)), 2500);
}

test("rework resumes the original native Codex session even with an isolated config home", async (t) => {
  const f = await fixture(t, { settings: { inheritUserConfig: false } });
  const call = await f.dispatch("work", { developmentId: "development" });
  assert.equal((await f.callback(call)).status, "succeeded");
  const session = await json(join((await f.record(call)).sessionDirectory, "local-session.json"));
  const rework = await f.dispatch("rework", { continueCallId: call.callId });
  const done = await f.callback(rework);
  assert.equal(done.status, "succeeded", done.error);
  assert.equal(call.agentId, rework.agentId);
  assert.equal(call.workspace, rework.workspace);
  const runs = (await f.calls()).filter((row) => row.kind === "run");
  assert.deepEqual(
    runs.map((row) => row.method),
    ["thread/start", "thread/resume"]
  );
  assert.equal(runs[1].threadId, session.sessionId);
  assert.equal(runs[1].sessionTarget, runs[0].sessionTarget);
  if (process.platform === "win32" && runs[0].own === process.env.CODEX_HOME)
    assert.equal(runs[1].own, runs[0].own);
  else assert.notEqual(runs[0].own, runs[1].own);
  for (const profileId of ["local:claude#sonnet", "api-profile"]) {
    f.config.roleModels.host.executor.profileId = profileId;
    await assert.rejects(
      f.dispatch("continue", { continueCallId: rework.callId }),
      /Codex.*改派新任务.*要点.*任务书/
    );
  }
  assert.equal((await f.scheduler.list()).length, 2);
});

for (const flag of ["no-session", "new-id"])
  test("Codex refuses lost or switched sessions without a fresh start: " + flag, async (t) => {
    const f = await fixture(t);
    const call = await f.dispatch("work", { developmentId: "development" });
    assert.equal((await f.callback(call)).status, "succeeded");
    await f.release(flag);
    const rework = await f.dispatch("again", { continueCallId: call.callId });
    const reply = await f.callback(rework);
    assert.equal(reply.status, "failed");
    assert.match(reply.error, /原会话.*改派新任务/);
    assert.equal((await f.calls()).filter((row) => row.kind === "prompt").length, 1);
  });

for (const mode of ["quota", "quota-fallback", "quota-no-reset", "quota-date", "quota-unix"])
  test("only a quota rejection blocks another dispatch: " + mode, async (t) => {
    const f = await fixture(t);
    const reply = await f.callback(await f.dispatch(mode));
    assert.equal(reply.status, "failed");
    assert.match(reply.error, mode === "quota-no-reset" ? /未报告恢复时间/ : /Codex.*额度.*2033.*恢复/);
    assert.equal(limit(f).usedPercent, 100);
    assert.equal(
      limit(f).resetsAt,
      mode === "quota-no-reset"
        ? undefined
        : mode === "quota-date"
          ? new Date(2033, 4, 18, 3, 33).toISOString()
          : "2033-05-18T03:33:20.000Z"
    );
    assert.equal(
      (await f.calls()).filter((c) => c.kind === "limits").length,
      ["quota-fallback", "quota-no-reset"].includes(mode) ? 1 : 0
    );
    await assert.rejects(f.dispatch("again"), /Codex.*额度/);
    assert.equal((await f.scheduler.list()).length, 1);
  });

for (const [mode, message] of [
  ["stale-network", /网络连接中断/],
  ["stale-overload", /过载/],
  ["stale-model", /模型.*不可用/],
  ["stale-auth", /codex login/],
  ["stale-rate", /过于频繁/],
  ["stale-context", /上下文过长/],
  ["stale-other", /Codex/],
  ["crash", /退出/],
  ["stale-crash", /退出/],
  ["reroute", /模型.*不可用/],
  ["missing-turn", /协议/]
])
  test("a Codex failure neither leaks raw diagnostics nor caches unrelated limits: " + mode, async (t) => {
    const f = await fixture(t);
    const call = await f.dispatch(mode);
    const reply = await f.callback(call);
    assert.equal(reply.status, "failed");
    assert.match(reply.error, message);
    assert.doesNotMatch(
      JSON.stringify([
        reply,
        await f.events(),
        await f.trace(call),
        await readFile(join(f.directory(call), "agent-stderr.log"), "utf8")
      ]),
      /fixture-error-secret|2033|额度已用完/
    );
    assert.equal(limit(f).usedPercent, 4);
    assert.equal((await f.calls()).filter((c) => c.kind === "limits").length, 0);
    assert.equal((await f.scheduler.list())[0].attempts, 1);
    assert.equal((await f.callback(await f.dispatch("again"))).status, "succeeded");
  });

for (const [mode, message, diagnostic] of [
  [
    "config-failure",
    /工作区配置.*加载|加载.*工作区配置/,
    /turn\/completed.*failed to load workspace requirements/
  ],
  ["unknown-rpc", /请求失败/, /thread\/start.*-32603/],
  ["unknown-turn", /本轮失败/, /turn\/completed.*unknown/],
  ["late-stderr", /配置无效/, /process.*config\.toml/],
  ["crash", /退出/, /process.*31/]
])
  test("Codex leaves a bounded, safe failure reason in the runner log for " + mode, async (t) => {
    const f = await fixture(t);
    if (mode === "unknown-rpc") await f.release(mode);
    const call = await f.dispatch(mode);
    const reply = await f.callback(call);
    assert.equal(reply.status, "failed");
    assert.match(reply.error, message);
    const log = await readFile(join(f.directory(call), "agent-stderr.log"), "utf8");
    assert.match(log, diagnostic);
    assert.doesNotMatch(
      JSON.stringify([reply, log, await f.events(), await f.trace(call)]),
      /fixture-error-secret|fixture-raw-response/
    );
    assert.doesNotMatch(log, /Task from Maestro|Bearer |[0-9a-f-]{32,}/);
  });

for (const [flag, message] of [
  ["omit-init", /协议/],
  ["omit-account", /协议/],
  ["missing-config", /协议/],
  ["expired", /codex login/],
  ["wrong-model", /模型.*不可用/],
  ["no-model", /模型.*不可用/],
  ["omit-policy", /沙箱/],
  ["omit-network", /沙箱/],
  ["extra-root", /沙箱/],
  ["omit-profile", /沙箱/],
  ["omit-effort", /推理强度/],
  ["omit-mcp", /工具/],
  ["omit-tool", /工具/],
  ["wrong-mcp", /工具/]
])
  test("Codex requires successful negotiation before sending the prompt: " + flag, async (t) => {
    const f = await fixture(t);
    await f.release(flag);
    const reply = await f.callback(await f.dispatch("work"));
    assert.equal(reply.status, "failed");
    assert.match(reply.error, message);
    const calls = await f.calls();
    assert.ok(!calls.some((row) => row.kind === "prompt"));
    if (flag === "omit-init" || flag === "omit-mcp") {
      await exited(f);
      await rm(join(f.root, flag));
      assert.equal((await f.callback(await f.dispatch("again"))).status, "succeeded");
    }
  });

test("an unresponsive initialize is reaped before the next dispatch", async (t) => {
  const f = await fixture(t, { config: { subagentTimeoutMs: 2000 } });
  await f.release("stall-init");
  const call = await f.dispatch("work");
  await f.wait("stuck");
  assert.equal((await f.callback(call)).status, "timed_out");
  await exited(f);
  await rm(join(f.root, "stall-init"));
  assert.equal((await f.callback(await f.dispatch("again"))).status, "succeeded");
});

test("a broken app-server frame fails the call and reaps its subprocesses", async (t) => {
  const f = await fixture(t);
  const reply = await f.callback(await f.dispatch("truncate"));
  assert.equal(reply.status, "failed");
  assert.match(reply.error, /协议/);
  await exited(f);
});

test("Codex retries only explicitly rejected busy requests and waits for a retrying turn", async (t) => {
  const f = await fixture(t);
  await f.release("starting");
  await f.release("retry-start");
  const call = await f.dispatch("retry");
  const reply = await f.callback(call);
  assert.equal(reply.status, "succeeded", reply.error);
  const calls = await f.calls();
  assert.equal(calls.filter((c) => c.kind === "start").length, 3);
  assert.equal(calls.filter((c) => c.kind === "prompt").length, 1);
  const trace = await f.trace(call);
  const progress = trace
    .filter((row) => row.assistantMessageEvent?.type === "thinking_delta")
    .map((row) => row.assistantMessageEvent.delta)
    .join("");
  assert.equal(progress.match(/正在重试/g)?.length, 5);
  assert.equal(progress.match(/模型繁忙/g)?.length, 2);
  assert.match(progress, /网络连接中断/);
  assert.match(progress, /请求过于频繁/);
  assert.match(progress, /^Codex 正在重试请求。$/m);
  const log = await readFile(join(f.directory(call), "agent-stderr.log"), "utf8");
  assert.doesNotMatch(
    JSON.stringify([trace, reply, log, await f.events()]),
    /fixture-error-secret|fixture-raw-response|at capacity/
  );
  assert.equal(limit(f).usedPercent, 4);
});

test("overload retries are bounded and do not create a second work item", async (t) => {
  const f = await fixture(t);
  await f.release("overloaded");
  const reply = await f.callback(await f.dispatch("work"));
  assert.match(reply.error, /过载/);
  assert.equal((await f.calls()).filter((c) => c.kind === "start").length, 4);
  assert.equal((await f.scheduler.list()).length, 1);
  assert.equal(limit(f).usedPercent, 4);
});

test("a same-day native quota time is local, and unrelated error details cannot exhaust the account", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2030, 1, 3, 8, 23) });
  const message = "You’ve hit your usage limit. Please try again at 1:05 PM.";
  const quota = codexError({ codexErrorInfo: "usageLimitExceeded", message }, "mini");
  assert.equal(quota.exhausted.resetsAt, new Date(2030, 1, 3, 13, 5).toISOString());
  const other = codexError({ codexErrorInfo: "sandboxError", message }, "mini", [
    { id: "codex:primary", usedPercent: 100 }
  ]);
  assert.equal(other.exhausted, undefined);
  assert.match(other.message, /沙箱/);
});
