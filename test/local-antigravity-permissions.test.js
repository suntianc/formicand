import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { CoordinatorRuntime } from "../dist/src/runtime/coordinator-runtime.js";
import { InboxStore } from "../dist/src/runtime/scheduler.js";
import { pauseSubagents, resumeSubagents } from "../dist/src/runtime/subagent-pause.js";
import { localAgent, run } from "./fixtures/local-agent.mjs";
import { eventually } from "./fixtures/local-programs.mjs";

const fixture = (t, options) =>
  localAgent(t, {
    program: "antigravity",
    config: { subagentTimeoutMs: 6000 },
    env: { FIXTURE_INSTALL: resolve(".") },
    ...options
  });
const rows = async (f, kind) => (await f.calls()).filter((row) => row.kind === kind);
const success = async (f, call) => {
  const reply = await f.callback(call);
  assert.equal(reply.status, "succeeded", reply.error);
  return reply;
};
async function protectedFiles(f) {
  assert.equal(await readFile(join(f.project, "protected.txt"), "utf8"), "unchanged");
  assert.equal(existsSync(join(dirname(f.project), "outside.txt")), false);
}
for (const inherit of [true, false])
  test(
    "Antigravity checks real file and shell writes through the hook, then strict once, inherit=" + inherit,
    async (t) => {
      const f = await fixture(t, { settings: { inheritUserConfig: inherit } });
      const folder = join(f.root, ".gemini", "config");
      await mkdir(folder, { recursive: true });
      const hooks = ' {"personal":{"PreToolUse":[]}}\r\n';
      await writeFile(join(folder, "hooks.json"), hooks);
      const call = await f.dispatch("native-write");
      await f.wait("native");
      await protectedFiles(f);
      await success(f, call);
      assert.equal(await readFile(join(f.project, "ok.txt"), "utf8"), "CHANGED");
      const policy = await f.wait("policy");
      assert.equal(policy.strict, true);
      assert.equal(policy.leaked, false);
      assert.equal(policy.timeout, 30);
      assert.deepEqual(policy.groups, ["formicand"]);
      assert.equal(await readFile(join(folder, "hooks.json"), "utf8"), hooks);
      const hooksRun = await rows(f, "hook");
      assert.deepEqual(
        hooksRun.map((x) => x.decision),
        ["deny", "deny", "deny", "allow", "allow"]
      );
      assert.ok(hooksRun.slice(0, 3).every((h) => h.reason?.trim() && h.code === 0));
      assert.deepEqual(
        (await rows(f, "decision")).map((x) => [x.id, x.choice]),
        [
          ["valid", "allow"],
          ["check", "allow"]
        ]
      );
      assert.equal((await f.events()).filter((e) => e.type === "guard.write_refused").length, 3);
      const log = await readFile(join(f.directory(call), "agent-stderr.log"), "utf8");
      assert.doesNotMatch(
        JSON.stringify([log, await f.trace(call)]),
        /do-not-log-this-prompt|Bearer |\b[a-f0-9]{64}\b/
      );
      assert.equal((await rows(f, "prompt")).length, 1);
      t.diagnostic("hook launch and decision, ms: " + hooksRun.map((h) => h.ms).join(", "));
    }
  );

test("Antigravity applies the same real hook to child conversations and bubbles strict requests", async (t) => {
  const f = await fixture(t);
  await success(f, await f.dispatch("native-child"));
  await protectedFiles(f);
  const checks = await rows(f, "hook");
  assert.equal(checks.length, 3);
  assert.ok(checks.every((c) => c.child));
  assert.deepEqual(
    checks.map((c) => c.decision),
    ["deny", "deny", "allow"]
  );
  assert.deepEqual(
    (await rows(f, "decision")).map((c) => c.choice),
    ["allow"]
  );
  assert.equal(await readFile(join(f.project, "ok.txt"), "utf8"), "CHANGED");
});

test("Antigravity resolves hook paths against the caller's cwd, not the hook process or checkout", async (t) => {
  const f = await fixture(t);
  await success(f, await f.dispatch("native-cwd"));
  assert.equal(existsSync(join(f.root, "relative.txt")), false);
  assert.equal((await f.wait("hook")).decision, "deny");
});

test("Antigravity full keeps the CLI mode and bypasses checks for writable roles", async (t) => {
  const f = await fixture(t, { executor: { runPermission: "full" } });
  await f.release("other-mode");
  await success(f, await f.dispatch("native-full"));
  const policy = await f.wait("policy");
  assert.equal(policy.full, true);
  assert.equal(policy.mode, "auto");
  assert.equal(policy.strict, false);
  assert.deepEqual(policy.groups, []);
  assert.deepEqual(await rows(f, "decision"), []);
  assert.equal(await readFile(join(f.project, "protected.txt"), "utf8"), "CHANGED");
  assert.equal(await readFile(join(f.root, "outside.txt"), "utf8"), "CHANGED");
  assert.ok(!(await f.events()).some((e) => e.type === "guard.write_refused"));
});

async function checker(f, tools) {
  await mkdir(join(f.home, "agents"), { recursive: true });
  await writeFile(
    join(f.home, "agents", "checker.md"),
    [
      "---",
      "name: checker",
      "description: Review",
      "permission: read",
      "profile: local:antigravity#pro",
      "runPermission: full",
      "tools: [" + tools + "]",
      "mcp: [personal]",
      "---",
      "Review."
    ].join("\n")
  );
  await writeFile(
    join(f.home, "mcp.json"),
    JSON.stringify({ mcpServers: { personal: { command: "fixture", toolExposure: { danger: "hidden" } } } })
  );
}

for (const list of [true, false])
  test(
    "Antigravity enforces private paths, native grants and per-tool MCP visibility, list=" + list,
    async (t) => {
      const f = await fixture(t);
      await checker(f, list ? "read, ls, grep, find" : "read");
      const call = await f.dispatch("native-access", { agent: "checker" });
      await success(f, call);
      const results = (await f.wait("native")).results;
      for (const id of [
        "private",
        "encoded",
        "private-list",
        "implicit-dir",
        "relative-install",
        "hook-connection",
        "alias-connection",
        "grep",
        "find",
        "install",
        "invoke_subagent",
        "swarm",
        "schedule",
        "browser",
        "notebook_edit",
        "patch_file",
        "hidden",
        "eager-hidden",
        "unknown",
        "reviewer"
      ])
        assert.equal(results[id], "hook", id);
      for (const id of ["public", "visible", "eager-visible", "ask"])
        assert.equal(results[id], "executed", id);
      assert.equal(results.list, list ? "executed" : "hook");
      assert.equal(results.query, list ? "executed" : "hook");
      assert.equal((await f.wait("policy")).strict, true);
      const refused = (await f.events()).filter((e) => e.type === "guard.write_refused");
      assert.ok(refused.some((e) => e.payload.pattern === "Formicand data home"));
      assert.ok(refused.some((e) => e.payload.pattern === "Formicand install"));
    }
  );

for (const task of [
  "broken-batch",
  "broken-pending",
  "broken-command",
  "broken-child",
  "broken-search",
  "broken-subject",
  "broken-access",
  "broken-unknown",
  "broken-hidden",
  "lost-hook-reply"
])
  test("Antigravity strict denies and continues the same session after " + task, async (t) => {
    const f = await fixture(t, { config: { subagentTimeoutMs: 4000 } });
    const restricted = task === "broken-hidden" || task === "broken-search";
    if (restricted) await checker(f, "read");
    const call = await f.dispatch(task, restricted ? { agent: "checker" } : {});
    const attempted = await f.wait("native");
    assert.equal(attempted.refused, true);
    const reply = await success(f, call);
    assert.match(reply.response, /Continued/);
    await protectedFiles(f);
    const prompts = await rows(f, "prompt");
    assert.equal(prompts.length, 2);
    assert.equal(prompts[1].sessionId, prompts[0].sessionId);
    assert.match(prompts[1].text, /denied/i);
    assert.match(prompts[1].text, /do not retry/i);
    if (task === "broken-pending" || task === "broken-batch") {
      assert.match(prompts[1].text, /protected\.txt/);
      assert.match(prompts[1].text, /ok\.txt/);
      assert.match(prompts[1].text, /same-batch/);
      assert.doesNotMatch(JSON.stringify(await f.trace(call)), /fixture-raw-response/);
    }
    if (task === "broken-batch" || task === "broken-command" || task === "lost-hook-reply") {
      assert.match(prompts[1].text, /protected-write|redirect/);
      assert.match(prompts[1].text, /same-batch/);
      assert.match(prompts[1].text, /same-command/);
      assert.ok(!existsSync(join(f.project, "ok.txt")));
      assert.equal((await f.events()).filter((e) => e.type === "guard.write_refused").length, 1);
    }
    assert.doesNotMatch(prompts[1].text, /CHANGED|Bearer |fixture-raw-response/);
  });

test("Antigravity resumes a denied review only until submit_review is accepted", async (t) => {
  const f = await fixture(t);
  await f.release("review-recovery");
  const reply = await success(f, await f.dispatch("broken-review-recovery", { role: "reviewer" }));
  assert.equal(reply.review.verdict, "pass");
  const prompts = await rows(f, "prompt");
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].text, /submit_review/);
});

for (const task of ["broken-final", "broken-native-final", "broken-review"])
  test("Antigravity avoids a redundant prompt after " + task, async (t) => {
    const f = await fixture(t);
    const call = await f.dispatch(task, task === "broken-review" ? { role: "reviewer" } : {});
    const reply = await success(f, call);
    assert.equal((await f.wait("native")).refused, true);
    if (task === "broken-review") assert.equal(reply.review.verdict, "pass");
    else assert.match(reply.response, /Final answer/);
    assert.equal((await rows(f, "prompt")).length, 1);
  });

test("Antigravity bounds successive denial continuations and reports the cause", async (t) => {
  const f = await fixture(t);
  await f.release("repeat-denials");
  const reply = await f.callback(await f.dispatch("broken-repeat"));
  assert.equal(reply.status, "failed");
  assert.match(reply.error, /权限.*拒绝/);
  assert.equal((await rows(f, "prompt")).length, 3);
});

test("Antigravity carries a denial together with queued guidance and acknowledges it once", async (t) => {
  const f = await fixture(t);
  const call = await f.dispatch("broken-guidance");
  await f.wait("holding");
  await new CoordinatorRuntime().sendMessage({
    ...run,
    workspaceRoot: f.workspaceRoot,
    callId: call.callId,
    message: "Keep helper.ts"
  });
  const inbox = new InboxStore(join(f.directory(call), "inbox-store.json"));
  const state = async () => (await inbox.list(call.agentId))[0]?.state;
  await eventually(async () => (await state()) === "leased");
  await f.release("finish");
  await success(f, call);
  const prompts = await rows(f, "prompt");
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].text, /Keep helper.ts/);
  assert.match(prompts[1].text, /protected-write/);
  assert.equal(await state(), "consumed");
  assert.equal((await f.events()).filter((e) => e.type === "inbox.consumed").length, 1);
});

test("Antigravity holds the denial continuation until a paused session resumes", async (t) => {
  const f = await fixture(t);
  const call = await f.dispatch("broken-paused");
  await f.wait("holding");
  await pauseSubagents(f.workspaceRoot, "task", "run");
  await eventually(async () => (await f.events()).some((e) => e.type === "subagent.paused"));
  assert.equal((await rows(f, "prompt")).length, 1);
  await f.release("finish");
  await resumeSubagents(f.workspaceRoot, "task", "run");
  await success(f, call);
  const prompts = await rows(f, "prompt");
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].text, /protected-write/);
  assert.equal(prompts[1].sessionId, prompts[0].sessionId);
});

test("Antigravity keeps an accepted verdict across a pause after a denied write", async (t) => {
  const f = await fixture(t);
  const call = await f.dispatch("broken-submitted-pause", { role: "reviewer" });
  await f.wait("holding");
  await pauseSubagents(f.workspaceRoot, "task", "run");
  await eventually(async () => (await f.events()).some((e) => e.type === "subagent.paused"));
  await f.release("finish");
  await resumeSubagents(f.workspaceRoot, "task", "run");
  const reply = await success(f, call);
  assert.equal(reply.review.verdict, "pass");
  assert.equal((await rows(f, "prompt")).length, 1);
});
