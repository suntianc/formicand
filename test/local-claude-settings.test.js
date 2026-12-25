import assert from "node:assert/strict";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { InputStore } from "../dist/src/workspace/input-store.js";
import { localAgent } from "./fixtures/local-agent.mjs";

for (const inheritUserConfig of [false, true])
  test("Claude commit and PR attribution follows inheritUserConfig=" + inheritUserConfig, async (t) => {
    const f = await localAgent(t, { settings: { inheritUserConfig } });
    const reply = await f.callback(await f.dispatch("work"));
    assert.equal(reply.status, "succeeded", reply.error);
    const launch = await f.wait("run");
    assert.deepEqual(
      launch.attribution,
      inheritUserConfig ? undefined : { commit: "", pr: "", sessionUrl: false }
    );
  });

for (const [name, flag, settings, fields, reason] of [
  ["disabled", undefined, { enabled: false }, {}, /Claude.*停用/],
  ["missing", "missing", {}, {}, /找不到 Claude/],
  ["logged out", "logged-out", {}, {}, /Claude.*登录/],
  ["exhausted", "exhausted", {}, {}, /Claude.*额度.*2033.*恢复/],
  ["retired model", undefined, {}, { profileId: "local:claude#retired" }, /Claude.*retired.*重新选择/]
])
  test("dispatch rejects " + name + " before creating or retrying an item", async (t) => {
    const f = await localAgent(t, { settings });
    if (flag === "missing") await rm(f.config.localPrograms.claude.executablePath);
    else if (flag) await f.release(flag);
    await assert.rejects(f.dispatch("work", fields), reason);
    assert.equal((await f.scheduler.list()).length, 0);
    assert.ok(!(await f.calls()).some((e) => e.kind === "run"));
  });

for (const flag of ["omit-mcp", "reject-mcp"])
  test(flag + " stops Claude before it receives a prompt without confirmed MCP servers", async (t) => {
    const f = await localAgent(t);
    await f.release(flag);
    const reply = await f.callback(await f.dispatch("work"));
    assert.equal(reply.status, "failed");
    assert.match(reply.error, /工具.*更新 Claude/);
    assert.ok((await f.wait("run")).servers.includes("formicand"));
    assert.ok(!(await f.calls()).some((item) => item.kind === "prompt"));
  });

test("admission shares one bounded probe, then launches both requests while that probe is still pending", async (t) => {
  const f = await localAgent(t, { timeoutMs: 20000 });
  await f.release("no-probe");
  const started = Date.now();
  const calls = await Promise.all([f.dispatch("one"), f.dispatch("two")]);
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 3500 && elapsed < 7500, String(elapsed));
  assert.ok(f.programs.snapshot().refreshing);
  for (const call of calls) assert.equal((await f.callback(call)).status, "succeeded");
  assert.equal((await f.calls()).filter((e) => e.kind === "probe").length, 1);
  assert.equal((await f.calls()).filter((e) => e.kind === "run").length, 2);
});

test("a completed probe timeout also allows the program to report the result itself", async (t) => {
  const f = await localAgent(t, { timeoutMs: 300 });
  await f.release("no-probe");
  const call = await f.dispatch("work");
  assert.equal(f.programs.snapshot().programs[0].status, "timeout");
  assert.equal((await f.callback(call)).status, "succeeded");
});

test("an expired login failure triggers a fresh probe before dispatch", async (t) => {
  const f = await localAgent(t);
  await f.release("logged-out");
  await assert.rejects(f.dispatch("first"), /Claude.*登录/);
  await rm(join(f.root, "logged-out"));
  const now = Date.now;
  const clock = t.mock.method(Date, "now", () => now() + 61_000);
  try {
    await f.programs.forDispatch({ program: "claude", model: "sonnet" });
  } finally {
    clock.mock.restore();
  }
  const call = await f.dispatch("second");
  assert.equal((await f.callback(call)).status, "succeeded");
  assert.equal((await f.calls()).filter((e) => e.kind === "probe").length, 2);
});

test("a model-specific quota survives a probe without usage data and leaves other pools available", async (t) => {
  const f = await localAgent(t);
  await f.release("no-plan");
  const resetsAt = new Date(Date.now() + 3600_000).toISOString();
  f.programs.recordLimit("claude", { id: "seven_day_opus", resetsAt });
  await f.programs.forDispatch({ program: "claude", model: "sonnet" });
  assert.ok(f.programs.snapshot().programs[0].limits.some((row) => row.id === "seven_day_opus"));
  f.programs.recordLimit("claude", { id: "seven_day_sonnet", resetsAt });
  await assert.rejects(f.dispatch("second"), /Claude.*额度.*恢复/);
  assert.equal(f.programs.snapshot().programs[0].limits.length, 2);
});

test("a queued local item cannot inherit an API profile selected after admission", async (t) => {
  const f = await localAgent(t);
  const first = await f.dispatch("hold");
  await f.wait("waiting");
  const second = await f.dispatch("dependent", { dependsOn: [first.callId] });
  f.config.roleModels.host.executor.profileId = "api-profile";
  await f.release("finish");
  assert.equal((await f.callback(first)).status, "succeeded");
  const reply = await f.callback(second);
  assert.equal(reply.status, "failed");
  assert.match(reply.error, /程序已改变.*改派新任务/);
  assert.equal((await f.calls()).filter((e) => e.kind === "run").length, 1);
});

test(
  "the development guard blocks writes through an alias to the integration checkout",
  { skip: process.platform === "win32" },
  async (t) => {
    const f = await localAgent(t);
    const call = await f.dispatch("guards", { developmentId: "development" });
    const reply = await f.callback(call);
    assert.equal(reply.status, "succeeded", reply.error);
    const decision = await f.wait("guards");
    assert.equal(decision.original.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(decision.linked.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(decision.confirmed.behavior, "deny");
    assert.equal(decision.confirmed.message, decision.linked.hookSpecificOutput.permissionDecisionReason);
    assert.equal(decision.own.behavior, "allow");
    assert.equal((await f.events()).filter((e) => e.type === "guard.write_refused").length, 2);
  }
);

test(
  "login PATH precedes the inherited PATH, without importing shell startup keys",
  { skip: process.platform === "win32" },
  async (t) => {
    const f = await localAgent(t);
    const shell = join(f.root, "login");
    await writeFile(
      shell,
      '#!/bin/sh\nfor arg do cmd="$arg"; done\nexport PATH="/fixture/login/bin:$PATH" ANTHROPIC_API_KEY=shell-api-key\nexec /bin/sh -c "$cmd"\n',
      { mode: 0o755 }
    );
    process.env.SHELL = shell;
    const call = await f.dispatch("inspect");
    const reply = await f.callback(call);
    assert.equal(reply.status, "succeeded", reply.error);
    const run = await f.wait("run");
    assert.equal(run.path.split(delimiter)[0], "/fixture/login/bin");
    assert.deepEqual(run.leaked, []);
  }
);

test("project proxies survive launch and loopback MCP bypasses them", async (t) => {
  const f = await localAgent(t);
  process.env.HTTP_PROXY = "http://127.0.0.1:1";
  process.env.NO_PROXY = process.env.no_proxy = "fixture.invalid";
  const call = await f.dispatch("inspect");
  const reply = await f.callback(call);
  assert.equal(reply.status, "succeeded", reply.error);
  const launch = await f.wait("run");
  assert.equal(launch.proxy, true);
  assert.deepEqual(launch.bypass, ["fixture.invalid", "localhost", "127.0.0.1", "::1"]);
  assert.ok((await f.wait("list")).names.includes("ask_main"));
});

test("built-in local tool choices filter only optional tools on the program's MCP server", async (t) => {
  const f = await localAgent(t);
  f.config.roleModels.host.executor.localTools = [];
  const call = await f.dispatch("inspect");
  const reply = await f.callback(call);
  assert.equal(reply.status, "succeeded", reply.error);
  const list = await f.wait("list");
  assert.deepEqual(list.names.sort(), ["ask_main", "load_skill", "send_peer_message"]);
  assert.ok((await f.wait("run")).tools.includes("Bash"));
});

test("the Formicand entrypoint requires a confirmed subscription", async (t) => {
  const f = await localAgent(t, { settings: { formicandEntrypoint: true } });
  const call = await f.dispatch("work");
  assert.equal((await f.callback(call)).status, "succeeded");
  assert.equal((await f.wait("run")).entrypoint, "formicand");
});
test("an account without a subscription keeps the SDK entrypoint even with the override enabled", async (t) => {
  const f = await localAgent(t, { settings: { formicandEntrypoint: true } });
  await f.release("no-plan");
  const call = await f.dispatch("work");
  assert.equal((await f.callback(call)).status, "succeeded");
  assert.equal((await f.wait("run")).entrypoint, "sdk-ts");
});

test("a read-only custom Agent receives selected skills and MCP services over stdin with local configuration off", async (t) => {
  const f = await localAgent(t, { settings: { inheritUserConfig: false } });
  await mkdir(join(f.home, "agents"), { recursive: true });
  await writeFile(
    join(f.home, "agents", "checker.md"),
    [
      "---",
      "name: checker",
      "description: Review",
      "permission: read",
      "profile: local:claude#sonnet",
      "runPermission: full",
      "tools: [read]",
      "skills: [fixture-skill]",
      "mcp: [compiler, remote, off]",
      "---",
      "CHECK_AGENT_PROMPT"
    ].join("\n")
  );
  for (const name of ["fixture-skill", "other-skill"]) {
    const dir = join(f.home, "skills", name);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "SKILL.md"),
      "---\nname: " + name + "\ndescription: Read fixture\n---\nSkill body for " + name + "\n"
    );
  }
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
  const call = await f.dispatch("skill", { agent: "checker" });
  const reply = await f.callback(call);
  assert.equal(reply.status, "succeeded", reply.error);
  const launch = await f.wait("run");
  assert.ok(launch.args.includes("--setting-sources="));
  assert.ok(launch.args.includes("--permission-mode=bypassPermissions"));
  assert.equal(launch.strict, true);
  assert.ok(launch.tools.includes("Read"));
  for (const tool of ["Skill", "Write", "Edit", "Bash", "Agent", "AskUserQuestion", "EnterPlanMode"])
    assert.ok(!launch.tools.includes(tool), tool);
  assert.match(launch.system, /CHECK_AGENT_PROMPT/);
  assert.match(launch.system, /Read the test brief/);
  assert.match(launch.system, /Keep the fixture isolated/);
  assert.match(launch.system, /fixture-skill/);
  assert.doesNotMatch(launch.system, /other-skill|submit_review|browse_workspace/);
  assert.deepEqual(launch.servers.sort(), ["compiler", "formicand", "remote"]);
  assert.deepEqual(launch.secrets, [true, true]);
  assert.deepEqual(launch.leaked, []);
  const list = await f.wait("list");
  assert.deepEqual(list.names.sort(), ["ask_main", "load_skill", "send_peer_message"]);
  const result = await f.wait("skill");
  assert.match(result.skill.content[0].text, /Skill body for fixture-skill/);
  assert.equal(result.unknown.isError, true);
  const output = await Promise.all(
    ["agent-output.log", "agent-stderr.log", "process.json", "result.json"].map((file) =>
      readFile(join(f.directory(call), file), "utf8")
    )
  );
  assert.doesNotMatch(
    JSON.stringify([launch.args, output, await f.events(), await f.scheduler.list()]),
    /fixture-(http|stdio)-secret|--mcp-config|Bearer /
  );
});

for (const [kind, server, expected] of [
  ["stdio", { command: "demo", args: ["--access_token", "fixture-only-credential"] }, /环境变量/],
  ["HTTP", { url: "https://example.invalid/mcp?api_key=fixture-only-credential" }, /请求头/]
])
  test(kind + " MCP credentials cannot be passed through a command argument or URL", async (t) => {
    const f = await localAgent(t, { executor: { mcp: ["demo"] } });
    await writeFile(join(f.home, "mcp.json"), JSON.stringify({ mcpServers: { demo: server } }));
    const call = await f.dispatch("inspect");
    const reply = await f.callback(call);
    assert.equal(reply.status, "failed");
    assert.match(reply.error, expected);
    assert.ok(!(await f.calls()).some((row) => row.kind === "run"));
    assert.doesNotMatch(
      JSON.stringify([reply, await f.events(), await f.trace(call)]),
      /fixture-only-credential/
    );
  });

test("only the uploaded attachment granted to a local role is readable through MCP", async (t) => {
  const f = await localAgent(t);
  const input = new InputStore(join(f.root, "uploads"));
  const file = await input.receive("example.txt", Readable.from([Buffer.from("Attachment marker\n")]));
  await input.attach(f.workspaceRoot, "task", [file.uploadId]);
  const call = await f.dispatch("attachment", { attachments: [file.uploadId] });
  const reply = await f.callback(call);
  assert.equal(reply.status, "succeeded", reply.error);
  const result = await f.wait("attachment");
  assert.match(result.allowed.content[0].text, /Attachment marker/);
  assert.equal(result.denied.isError, true);
});

test(
  "the draft guard follows aliases back to the original checkout",
  { skip: process.platform === "win32" },
  async (t) => {
    let draft;
    const f = await localAgent(t, { ports: { withDirectDraft: async (_task, _draft, work) => work(draft) } });
    draft = join(f.root, "drafts", "first");
    await mkdir(draft, { recursive: true });
    await symlink(join(f.project, "protected.txt"), join(draft, "alias.txt"));
    const call = await f.dispatch("guards", { draftId: "first" });
    const reply = await f.callback(call);
    assert.equal(reply.status, "succeeded", reply.error);
    const decision = await f.wait("guards");
    assert.equal(decision.original.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(decision.linked.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(decision.own.behavior, "allow");
  }
);
