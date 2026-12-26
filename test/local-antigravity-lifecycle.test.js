import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { processIsAlive } from "../dist/src/runtime/process-identity.js";
import { localAgent, json } from "./fixtures/local-agent.mjs";
import { localProcessTests } from "./fixtures/local-lifecycle.mjs";
import { eventually } from "./fixtures/local-programs.mjs";

localProcessTests("antigravity");
const fixture = (t, options) => localAgent(t, { program: "antigravity", ...options });

for (const method of ["resume", "load", "legacy-load"])
  test("Antigravity rework uses the original private session without replay via " + method, async (t) => {
    const f = await fixture(t, { settings: { inheritUserConfig: false } });
    if (method !== "resume") await f.release(method);
    const call = await f.dispatch("work", { developmentId: "development" });
    assert.equal((await f.callback(call)).status, "succeeded");
    const previous = await json(join((await f.record(call)).sessionDirectory, "local-session.json"));
    const rework = await f.dispatch("again", { continueCallId: call.callId });
    const reply = await f.callback(rework);
    assert.equal(reply.status, "succeeded", reply.error);
    assert.equal(call.agentId, rework.agentId);
    assert.equal(call.workspace, rework.workspace);
    const starts = (await f.calls()).filter((row) => row.kind === "run");
    assert.deepEqual(
      starts.map((row) => row.method),
      ["session/new", method === "resume" ? "session/resume" : "session/load"]
    );
    assert.equal(starts[1].sessionId, previous.sessionId);
    assert.equal(starts[1].data, starts[0].data);
    assert.notEqual(starts[1].profile, starts[0].profile);
    assert.doesNotMatch(
      JSON.stringify([reply, await f.trace(rework)]),
      /old replay|old-tool|old thought|old cmd/i
    );
    f.config.roleModels.host.executor.profileId = "local:codex#mini";
    await assert.rejects(
      f.dispatch("more", { continueCallId: rework.callId }),
      /Antigravity.*改派新任务.*要点/
    );
    assert.equal((await f.scheduler.list()).length, 2);
  });

for (const reason of ["lost", "switched", "no-resume"])
  test("Antigravity never silently starts over on " + reason, async (t) => {
    const f = await fixture(t);
    const call = await f.dispatch("work", { developmentId: "development" });
    assert.equal((await f.callback(call)).status, "succeeded");
    await f.release(reason);
    const reply = await f.callback(await f.dispatch("again", { continueCallId: call.callId }));
    assert.equal(reply.status, "failed");
    assert.match(reply.error, /原会话.*改派新任务/);
    assert.equal((await f.calls()).filter((item) => item.kind === "prompt").length, 1);
  });

for (const [flag, reason] of [
  ["broken-init", /协议/],
  ["garbled", /协议/],
  ["no-http", /工具/],
  ["downgrade", /版本过低/],
  ["expired", /未登录/],
  ["omit-mode", /模式/],
  ["drop-mode", /模式/],
  ["omit-model", /协议/],
  ["omit-thought_level", /强度/],
  ["ignore-model", /不可用/],
  ["ignore-thought_level", /强度/],
  ["no-model", /不可用/],
  ["ignore-mode", /模式/]
])
  test("Antigravity requires a confirmed handshake before prompting on " + flag, async (t) => {
    const f = await fixture(t);
    if (flag === "ignore-mode") await f.release("other-mode");
    await f.release(flag);
    const call = await f.dispatch("work");
    const reply = await f.callback(call);
    assert.equal(reply.status, "failed");
    assert.match(reply.error, reason);
    assert.equal(
      (await f.calls()).some((row) => row.kind === "prompt"),
      false
    );
    assert.doesNotMatch(
      await readFile(join(f.directory(call), "agent-stderr.log"), "utf8"),
      /fixture-raw-response|Task from Maestro/
    );
    const bad = (await f.calls()).find((row) => row.kind === "stuck");
    if (bad)
      await eventually(() => ![bad.pid, bad.child, bad.detached].some((pid) => processIsAlive(pid)), 2500);
  });

test("Antigravity settlement removes a killed runner's private profile but keeps its conversation", async (t) => {
  const f = await fixture(t);
  const call = await f.dispatch("hold");
  const { profile, data, sessionId } = await f.wait("run");
  await f.wait("waiting");
  const record = await f.record(call);
  assert.ok(existsSync(profile));
  process.kill(record.pid, "SIGKILL");
  assert.equal((await f.callback(call)).status, "failed");
  assert.equal(existsSync(profile), false);
  assert.equal(await readFile(join(data, sessionId + ".pb"), "utf8"), "native state");
});

for (const flag of ["hang-init", "no-tools", "no-commands"])
  test("Antigravity cleans up a timed-out " + flag + " before the next launch", async (t) => {
    const f = await fixture(t, { config: { subagentTimeoutMs: 2200 } });
    await f.release(flag);
    const call = await f.dispatch("work");
    const cli = await f.wait(flag === "hang-init" ? "stuck" : "run");
    assert.equal((await f.callback(call)).status, "timed_out");
    const phase = {
      "hang-init": "initialize",
      "no-tools": "tools/list",
      "no-commands": "available_commands_update"
    }[flag];
    const diagnostic = await readFile(join(f.directory(call), "agent-stderr.log"), "utf8");
    assert.ok(diagnostic.includes("Antigravity " + phase + " timeout"));
    assert.doesNotMatch(diagnostic, /fixture-raw-response|Task from Maestro|Bearer |[a-f0-9]{64}/);
    await eventually(
      () => ![cli.pid, cli.child, cli.detached].filter(Boolean).some((pid) => processIsAlive(pid)),
      2000
    );
    assert.ok(!existsSync(cli.profile));
    assert.equal((await f.calls()).filter((row) => row.kind === "prompt").length, 0);
    await rm(join(f.root, flag));
    assert.equal((await f.callback(await f.dispatch("again"))).status, "succeeded");
  });
