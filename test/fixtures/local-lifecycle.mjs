import assert from "node:assert/strict";
import { test } from "node:test";
import {
  processIsAlive,
  processGroupIsAlive,
  matchProcessIdentity
} from "../../dist/src/runtime/process-identity.js";
import { readSubagentProgress } from "../../dist/src/runtime/progress.js";
import { SubagentQuestionStore } from "../../dist/src/runtime/subagent-questions.js";
import { eventually } from "./local-programs.mjs";
import { localAgent, run } from "./local-agent.mjs";

import { fork } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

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

export function localProcessTests(program) {
  const fixture = (t, options) => localAgent(t, { program, ...options });
  test(program + " - cancelling a local call closes even an uncooperative CLI and its command", async (t) => {
    const f = await fixture(t);
    const call = await f.dispatch("block");
    const cli = await f.wait("stuck");
    await f.cancel(call);
    assert.equal((await f.callback(call)).status, "cancelled");
    await exited(f, call, cli);
  });

  test(program + " - a timed out CLI leaves a timed_out outcome and no background process", async (t) => {
    const f = await fixture(t, { config: { subagentTimeoutMs: 2500 } });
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

  test(program + " - a CLI and its background process cannot outlive SIGKILL of the runner", async (t) => {
    const f = await fixture(t);
    const call = await f.dispatch("block");
    const cli = await f.wait("stuck");
    const record = await f.record(call);
    assert.equal(await matchProcessIdentity(record), true);
    process.kill(record.pid, "SIGKILL");
    assert.equal((await f.callback(call)).status, "failed");
    await exited(f, call, cli);
  });

  test(program + " - a completed result survives a CLI which refuses to exit", async (t) => {
    const f = await fixture(t);
    const call = await f.dispatch("ignore-exit");
    const cli = await f.wait("stuck");
    const reply = await f.callback(call);
    assert.equal(reply.status, "succeeded", reply.error);
    await exited(f, call, cli);
  });

  test(program + " - a runner killed inside ask_main leaves no pending question", async (t) => {
    const f = await fixture(t);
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

  test(
    program +
      " - a replacement backend adopts the live runner after the owning backend dies and its lease expires",
    async (t) => {
      const f = await fixture(t);
      await f.stop();
      const owner = fork(new URL("./local-backend.mjs", import.meta.url), [f.root], {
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
    }
  );
}
