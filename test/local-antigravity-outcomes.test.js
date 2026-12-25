import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { localAgent } from "./fixtures/local-agent.mjs";
import { eventually } from "./fixtures/local-programs.mjs";

const fixture = (t, options) => localAgent(t, { program: "antigravity", ...options });
const limits = (f) => f.programs.snapshot().programs.find((row) => row.program === "antigravity").limits;
const diagnostics = (f, call) => readFile(join(f.directory(call), "agent-stderr.log"), "utf8");

for (const task of [
  "planner",
  "permission",
  "granted",
  "worker",
  "nested",
  "swarm",
  "native-task",
  "urgent",
  "worker-list",
  "worker-record"
])
  test(
    "Antigravity defers settlement until the native " + task + " and its follow-up reply finish",
    async (t) => {
      const f = await fixture(t);
      const call = await f.dispatch(task);
      await f.wait("waiting");
      await eventually(async () =>
        (await f.trace(call)).some((e) => e.assistantMessageEvent?.delta.includes("后台任务"))
      );
      assert.equal((await f.record(call)).settledAt, undefined);
      await f.release("finish");
      await f.wait("reported");
      await delay(800);
      assert.equal((await f.record(call)).settledAt, undefined);
      await f.release("reply");
      const reply = await f.callback(call);
      assert.equal(reply.status, "succeeded", reply.error);
      assert.match(reply.response, /Worker finished/);
      assert.doesNotMatch(reply.response, /Provisional/);
    }
  );

test("Antigravity excludes recurring schedules and explicit daemons from unfinished work", async (t) => {
  const f = await fixture(t);
  const call = await f.dispatch("detached");
  const reply = await f.callback(call);
  assert.equal(reply.status, "succeeded", reply.error);
  const tools = (await f.trace(call)).filter((row) => row.type === "tool_execution_end");
  assert.equal(tools.length, 2);
  assert.ok(tools.every((row) => !row.isError));
});

test("Antigravity never treats a background command example in file contents as a live process", async (t) => {
  const f = await fixture(t, { config: { subagentTimeoutMs: 3500 } });
  const reply = await f.callback(await f.dispatch("example"));
  assert.equal(reply.status, "succeeded", reply.error);
});

test("Antigravity distinguishes context window size from per-turn tokens", async (t) => {
  const f = await fixture(t);
  for (const task of ["no-usage", "turn-usage"]) {
    const call = await f.dispatch(task);
    assert.equal((await f.callback(call)).status, "succeeded");
    const usage = (await f.trace(call)).find((e) => e.type === "message_end").message.usage;
    if (task === "no-usage") assert.equal(usage, undefined);
    else {
      assert.equal(usage.cacheRead, 6);
      assert.equal(usage.totalTokens, 14);
      assert.equal(usage.cost, undefined);
    }
  }
});

for (const task of ["quota", "refusal", "native-quota", "quota-warning", "quota-delay"])
  test("Antigravity caches the recovery time only for an actual " + task + " rejection", async (t) => {
    const f = await fixture(t);
    const call = await f.dispatch(task);
    const reply = await f.callback(call);
    assert.equal(reply.status, "failed");
    assert.match(reply.error, /Antigravity.*额度.*恢复/);
    assert.doesNotMatch(
      JSON.stringify([reply, await f.trace(call), await diagnostics(f, call)]),
      /fixture-raw-response/
    );
    assert.equal(limits(f).length, 1);
    assert.equal(limits(f)[0].id, "antigravity:model:pro");
    assert.equal(limits(f)[0].usedPercent, 100);
    if (task === "quota-warning")
      assert.ok(Math.abs(Date.parse(limits(f)[0].resetsAt) - Date.now() - 282000) < 5000);
    else if (task === "quota-delay")
      assert.ok(Math.abs(Date.parse(limits(f)[0].resetsAt) - Date.now() - 4800000) < 5000);
    else assert.equal(limits(f)[0].resetsAt, "2033-05-18T03:33:20.000Z");
    await assert.rejects(f.dispatch("work"), /额度/);
    assert.equal((await f.scheduler.list()).length, 1);
  });

for (const [task, reason, category] of [
  ["warning", /模型 pro 不可用/, "model"],
  ["legacy-warning", /网络/, "network"],
  ["warning-refusal", /网络/, "network"],
  ["request-eof", /网络/, "network"],
  ["invalid-history", /会话.*新任务/, "session"],
  ["denied-account", /账号需要验证/, "verification"],
  ["code-only", /服务暂时不可用/, "service"],
  ["native-network", /网络/, "network"],
  ["network", /网络/, "network"],
  ["rate", /请求过于频繁/, "rate"],
  ["busy", /模型繁忙/, "busy"],
  ["expired", /登录/, "login"],
  ["model", /模型 pro 不可用/, "model"],
  ["context", /上下文过长/, "context"],
  ["other", /本轮失败/, "unknown"],
  ["crash", /退出/, "exit 31"],
  ...(process.platform === "win32" ? [] : [["signal-exit", /退出/, "exit SIGKILL"]]),
  ["stale-exit", /退出/, "exit 30"],
  ["late-stderr", /磁盘/, "storage 2"],
  ["disk-full", /磁盘/, "storage 2"],
  ["changed", /模型 pro 不可用/, "model"],
  ["rejected", /网络/, "network"],
  ["no-stop", /协议/, "protocol"]
])
  test(
    "Antigravity gives a safe " + task + " diagnosis without promoting unrelated quota samples",
    async (t) => {
      const f = await fixture(t);
      const call = await f.dispatch(task);
      const reply = await f.callback(call);
      assert.equal(reply.status, "failed");
      assert.match(reply.error, reason);
      const log = await diagnostics(f, call);
      assert.match(log, new RegExp("Antigravity session/prompt " + category));
      assert.doesNotMatch(
        JSON.stringify([reply, await f.events(), await f.trace(call), log]),
        /fixture-raw-response|2033|额度已用完|Bearer |sensitive/
      );
      assert.doesNotMatch(log, /Task from Maestro|[a-f0-9]{64}/);
      assert.equal(limits(f), undefined);
      assert.equal((await f.scheduler.list())[0].attempts, 1);
      assert.equal((await f.calls()).filter((row) => row.kind === "prompt").length, 1);
    }
  );

test("Antigravity retains advisory text and quoted warnings", async (t) => {
  const f = await fixture(t);
  const reply = await f.callback(await f.dispatch("quoted"));
  assert.equal(reply.status, "succeeded", reply.error);
  assert.match(reply.response, /example contains ⚠ NOT_FOUND/);
  assert.match(reply.response, /⚠ Back up/);
  const block = await f.callback(await f.dispatch("quoted-block"));
  assert.equal(block.status, "succeeded", block.error);
  assert.match(block.response, /⚠ NOT_FOUND[\s\S]*Root cause is fixed/);
});

test("Antigravity filters retries in fragmented thoughts and nonterminal errors", async (t) => {
  const f = await fixture(t);
  const call = await f.dispatch("retry-events");
  const reply = await f.callback(call);
  assert.equal(reply.status, "succeeded", reply.error);
  const trace = await f.trace(call);
  const output = trace.map((e) => e.assistantMessageEvent?.delta ?? "").join("");
  assert.equal((output.match(/正在重试请求/g) ?? []).length, 2);
  assert.match(output, /请求超时/);
  assert.match(output, /模型繁忙/);
  assert.doesNotMatch(
    JSON.stringify([trace, reply, await diagnostics(f, call)]),
    /fixture-raw-response|API error/
  );
});

test("Antigravity reports long first-token latency once and keeps waiting for a real reply", async (t) => {
  const f = await fixture(t);
  const call = await f.dispatch("hold");
  await f.wait("waiting");
  await eventually(
    async () =>
      (await f.trace(call)).some((e) => e.assistantMessageEvent?.delta.includes("仍在等待模型响应")),
    20_000
  );
  assert.equal((await f.record(call)).settledAt, undefined);
  await f.release("finish");
  assert.equal((await f.callback(call)).status, "succeeded");
  assert.equal(
    (await f.trace(call)).filter((e) => e.assistantMessageEvent?.delta.includes("仍在等待模型响应")).length,
    1
  );
});

test("Antigravity reports native retries without a second prompt, raw details or duplicate notices", async (t) => {
  const f = await fixture(t);
  const call = await f.dispatch("retry");
  const reply = await f.callback(call);
  assert.equal(reply.status, "succeeded", reply.error);
  const trace = await f.trace(call);
  const log = await diagnostics(f, call);
  const output = trace.map((e) => e.assistantMessageEvent?.delta ?? "").join("");
  assert.equal((output.match(/正在重试请求/g) ?? []).length, 3);
  assert.match(output, /模型繁忙/);
  assert.match(output, /网络连接中断/);
  assert.match(output, /请求过于频繁/);
  assert.match(log, /retry busy/);
  assert.doesNotMatch(JSON.stringify([reply, trace, log]), /fixture-raw-response|API error/);
  assert.equal((await f.calls()).filter((row) => row.kind === "prompt").length, 1);
  assert.equal(limits(f), undefined);
});
