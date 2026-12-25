import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { localControls } from "../dist/src/local-agents/controls.js";
import { pauseSubagents, resumeSubagents } from "../dist/src/runtime/subagent-pause.js";
import { localAgent, run } from "./fixtures/local-agent.mjs";
import { eventually } from "./fixtures/local-programs.mjs";

const fixture = (t, { env, config } = {}) =>
  localAgent(t, {
    program: "antigravity",
    env: { FIXTURE_INSTALL: resolve("."), ...env },
    config: { subagentTimeoutMs: 8000, ...config }
  });
const rows = async (f, kind) => (await f.calls()).filter((c) => c.kind === kind);
async function runTools(f, task, fields) {
  const result = await f.callback(await f.dispatch(task, fields));
  assert.equal(result.status, "succeeded", result.error);
  return (await f.wait("native")).results;
}

test("Local commands keep the assigned project for install checks and the tool cwd for relative writes", async (t) => {
  const f = await fixture(t);
  const controls = localControls(
    {
      ...run,
      role: "executor",
      agentId: "worker",
      callId: "call",
      workspaceRoot: f.workspaceRoot,
      workingDirectory: f.project,
      taskWorkspace: f.taskRoot
    },
    new AbortController().signal
  );
  const install = resolve(".");
  const command = 'cat "' + join(install, "src", "index.ts") + '"';
  assert.ok(await controls.deny("bash", { command }, "install", install));
  assert.ok(
    await controls.deny("bash", { command: "echo x > ../protected.txt" }, "relative", join(f.project, "src"))
  );
});

test("Antigravity refuses private, installation and linked profile directories before a shell runs", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await runTools(f, "native-directories"), {
    private: "hook",
    install: "hook",
    alias: "hook",
    "hook-cwd": "hook",
    normal: "executed"
  });
});

test("Antigravity strict checks the command subject's working directory if the hook fails", async (t) => {
  const f = await fixture(t);
  assert.equal((await runTools(f, "broken-directory")).subject, "denied");
});

test("Antigravity blocks shell references to the isolated profile but allows native MCP schema reads", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await runTools(f, "native-profile"), {
    connection: "hook",
    wrapped: "hook",
    login: "hook",
    gemini: "hook",
    agy: "hook",
    braced: "hook",
    cmd: "hook",
    powershell: "hook",
    local: "executed",
    schema: "executed",
    strict: "denied"
  });
});

for (const role of ["executor", "default-writer", "read-bash", "read-only"])
  test("Antigravity permits safe native exploration according to role grants, " + role, async (t) => {
    const f = await fixture(t);
    const fields = {};
    if (role !== "executor") {
      const writer = role === "default-writer";
      await mkdir(join(f.home, "agents"), { recursive: true });
      await writeFile(
        join(f.home, "agents", "scanner.md"),
        [
          "---",
          "name: scanner",
          "description: Inspect files",
          "profile: local:antigravity#pro",
          "permission: " + (writer ? "write" : "read"),
          ...(writer ? [] : [role === "read-bash" ? "tools: [read, bash]" : "tools: [read]"]),
          "---",
          "Inspect files."
        ].join("\n")
      );
      fields.agent = "scanner";
      if (writer) fields.developmentId = "development";
    }
    const results = await runTools(f, "native-explore", fields);
    for (const tool of ["list", "grep", "find"]) {
      assert.equal(results[tool], role === "read-only" ? "hook" : "executed", tool);
      assert.equal(results["private-" + tool], "hook", tool + " must still check paths");
    }
  });

for (const setting of ["off", "env-off", "on"])
  test(
    "Antigravity exposes web access only through the configured Formicand tools, " + setting,
    async (t) => {
      const f = await fixture(t, {
        env: { FORMICAND_WEB_TOOLS: setting === "env-off" ? "0" : "1" },
        config: { webSearch: { enabled: setting !== "off" } }
      });
      const results = await runTools(f, "native-web");
      const hooks = await rows(f, "hook");
      const enabled = setting === "on";
      const names = (await f.wait("list")).names;
      for (const [id, tool] of [
        ["search", "search"],
        ["url", "visit"],
        ["chunk", "visit"]
      ]) {
        assert.equal(names.includes(tool), enabled);
        assert.equal(results[id], "hook", id);
        const { reason } = hooks.find((h) => h.id === id);
        if (enabled) assert.match(reason, new RegExp("formicand.*" + tool, "i"));
        else assert.doesNotMatch(reason, /use (?:the )?formicand|mcp_formicand/i);
        assert.equal(results["mcp-" + tool], enabled ? "executed" : "hook");
      }
    }
  );

test("Antigravity points to the enabled Formicand web tool on a strict fallback denial", async (t) => {
  const f = await fixture(t, { env: { FORMICAND_WEB_TOOLS: "1" } });
  assert.equal((await runTools(f, "broken-web")).search, "denied");
  assert.match((await rows(f, "prompt"))[1].text, /Use the Formicand MCP tool .*search/i);
});

test("Antigravity answers a concurrent hook before the CLI acknowledges session cancellation", async (t) => {
  const f = await fixture(t);
  const call = await f.dispatch("native-pause-hook");
  await f.wait("holding");
  await pauseSubagents(f.workspaceRoot, "task", "run");
  try {
    await f.wait("interrupted");
    const hook = await eventually(async () => (await rows(f, "hook"))[0], 2000);
    assert.equal(hook.decision, "deny");
    assert.match(hook.reason, /paused/i);
    await eventually(async () => (await f.events()).some((e) => e.type === "subagent.paused"));
    assert.equal((await rows(f, "prompt")).length, 1);
  } finally {
    await resumeSubagents(f.workspaceRoot, "task", "run");
  }
  assert.equal((await f.callback(call)).status, "succeeded");
  assert.equal((await rows(f, "interrupted")).length, 1);
  assert.equal((await rows(f, "prompt")).length, 2);
});
