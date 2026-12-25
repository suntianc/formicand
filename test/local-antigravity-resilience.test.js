import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AgyMessages } from "../dist/src/local-agents/antigravity/messages.js";
import { localAgent } from "./fixtures/local-agent.mjs";
import { eventually } from "./fixtures/local-programs.mjs";

const fixture = (t) =>
  localAgent(t, {
    program: "antigravity",
    env: { NODE_OPTIONS: "", NODE_NO_WARNINGS: "" },
    config: { subagentTimeoutMs: 6500 }
  });
const diagnostics = (f, call) => readFile(join(f.directory(call), "agent-stderr.log"), "utf8");

test("Antigravity keeps SQLite's experimental notice out of the runner diagnostics", async (t) => {
  const f = await fixture(t);
  const call = await f.dispatch("sqlite-loaded");
  const reply = await f.callback(call);
  assert.equal(reply.status, "succeeded", reply.error);
  assert.doesNotMatch(await diagnostics(f, call), /SQLite is an experimental feature/);
});

for (const task of ["locked-db", "locked-error"])
  test("Antigravity rereads the result after a transient native SQLite lock: " + task, async (t) => {
    const f = await fixture(t);
    const call = await f.dispatch(task);
    await f.wait("locked");
    await delay(850);
    assert.equal((await f.record(call)).settledAt, undefined);
    await f.release("unlock");
    const reply = await f.callback(call);
    if (task === "locked-error") {
      assert.equal(reply.status, "failed");
      assert.match(reply.error, /网络/);
      assert.match(await diagnostics(f, call), /network/);
    } else assert.equal(reply.status, "succeeded", reply.error);
    assert.doesNotMatch(await diagnostics(f, call), /SQLite is an experimental feature|fixture-raw-response/);
  });

test("Antigravity scans past a multi-block transcript row and sees the next background completion", async (t) => {
  const f = await fixture(t);
  const call = await f.dispatch("long-transcript");
  await eventually(async () =>
    (await f.trace(call)).some((e) => e.assistantMessageEvent?.delta.includes("正在等待后台任务"))
  );
  assert.equal((await f.record(call)).settledAt, undefined);
  await f.release("append-tail");
  const reply = await f.callback(call);
  assert.equal(reply.status, "succeeded", reply.error);
  assert.match(reply.response, /All done/);
});

test("Antigravity cancels the slow response notice as soon as ordinary warning text arrives", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const output = [];
  const messages = new AgyMessages({ delta: (_, text) => output.push(text) }, "pro");
  messages.waiting();
  messages.chunk("⚠️ 注意保留文件。\n");
  t.mock.timers.tick(16000);
  assert.deepEqual(output, ["⚠️ 注意保留文件。\n"]);
});

for (const task of ["warning-progress", "warning-thinking"])
  test("Antigravity streams text after a nonterminal warning before the next step: " + task, async (t) => {
    const f = await fixture(t);
    const call = await f.dispatch(task);
    await f.wait("streaming");
    const delta = async () =>
      (await f.trace(call))
        .map((e) => e.assistantMessageEvent)
        .filter((e) => e?.type === (task === "warning-progress" ? "text_delta" : "thinking_delta"))
        .map((e) => e.delta)
        .join("");
    await eventually(async () => (await delta()).includes("Still working."), 1400);
    assert.equal((await f.record(call)).settledAt, undefined);
    assert.match(
      await delta(),
      /⚠️ 注意保留文件。\nNext step.\n~~~\n⚠ NOT_FOUND \(code 404\): example\n~~~\nStill working\./
    );
    await f.release("finish");
    assert.equal((await f.callback(call)).status, "succeeded");
  });

for (const task of [
  "warning-tail",
  "warning-old-tail",
  "warning-after-advice",
  "warning-adjacent",
  "warning-blank"
])
  test("Antigravity fails on a fragmented trailing error after prose: " + task, async (t) => {
    const f = await fixture(t);
    const call = await f.dispatch(task);
    const reply = await f.callback(call);
    assert.equal(reply.status, "failed");
    assert.match(
      reply.error,
      task === "warning-old-tail" || task === "warning-adjacent" ? /网络/ : /模型 pro 不可用/
    );
    assert.doesNotMatch(
      JSON.stringify([await f.trace(call), reply, await diagnostics(f, call)]),
      /fixture-raw-response|agent executor error/
    );
  });

test("Antigravity records a runner quota refusal against the selected model only", async (t) => {
  const f = await fixture(t);
  const first = await f.callback(await f.dispatch("quota"));
  assert.equal(first.status, "failed");
  await assert.rejects(f.dispatch("work"), /额度/);
  f.config.roleModels.host.executor.profileId = "local:antigravity#flash";
  const second = await f.callback(await f.dispatch("work"));
  assert.equal(second.status, "succeeded", second.error);
});
