import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { processIsAlive } from "../dist/src/runtime/process-identity.js";
import { localAgent } from "./fixtures/local-agent.mjs";
import { eventually } from "./fixtures/local-programs.mjs";

const fixture = (t, options) => localAgent(t, { program: "antigravity", ...options });
const rows = async (f, kind) => (await f.calls()).filter((row) => row.kind === kind);
const status = (f) => f.programs.snapshot().programs.find((row) => row.program === "antigravity");
async function snapshot(root) {
  const files = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    files[path] = entry.isDirectory() ? null : await readFile(path);
  }
  return files;
}
function loginEnv(login) {
  const env = { AGY_PARENT_SESSION: "parent", GOOGLE_APPLICATION_CREDENTIALS: "must-not-pass" };
  if (login === "ssh") env.SSH_CONNECTION = "127.0.0.1 1234 127.0.0.1 5678";
  else if (login === "legacy-acp") env.AGY_ACP_FORCE_FILE_STORAGE = "1";
  else if (login !== "keyring") env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
  if (login === "legacy-selected") env.AGY_UNIFIED_LOGIN = "false";
  return env;
}
async function seed(f, login) {
  const root = join(f.root, ".gemini");
  const app = join(root, "antigravity-cli");
  const config = join(root, "config");
  for (const name of [
    join(app, "skills", "demo"),
    join(config, "skills", "more"),
    join(app, "conversations"),
    join(app, "brain")
  ])
    await mkdir(name, { recursive: true });
  for (const [name, text] of [
    [join(config, "config.json"), ' { "trusted": false }\r\n'],
    [join(config, "hooks.json"), ' { "personal": { "PreToolUse": [] } }\r\n'],
    [join(app, "settings.json"), ' { "toolPermission": "default" }\r\n'],
    [
      join(config, "mcp_config.json"),
      ' {"mcpServers":{"personal":{"command":"fixture"},"formicand":{"command":"collision"}}} \r\n'
    ],
    [join(config, "skills.json"), '{"entries":[]}'],
    [join(root, "GEMINI.md"), "rules\n"],
    [join(root, "AGENTS.md"), "home rules\n"],
    [join(app, "jetski_state.pbtxt"), "state\n"],
    [join(app, "conversations", "untouched.db"), "existing session"],
    [join(app, "installation_id"), "existing install"]
  ])
    await writeFile(name, text);
  if (login === "legacy-acp") await writeFile(join(app, "acp_token.json"), '{"fixture":true}');
  else if (login !== "keyring" && login !== "missing")
    await writeFile(join(app, "antigravity-oauth-token"), "fixture only");
  if (login === "unified" || login === "legacy-selected") {
    await writeFile(join(app, "antigravity-oauth-token-unified"), "unified fixture");
    await writeFile(join(app, "antigravity-oauth-token-unified-session"), "session fixture");
  }
  return root;
}

for (const login of ["keyring", "file", "ssh", "legacy-acp", "unified", "legacy-selected"])
  test("Antigravity uses the same login for probing and dispatch, " + login, async (t) => {
    const f = await fixture(t, { settings: { inheritUserConfig: false }, env: loginEnv(login) });
    const root = await seed(f, login);
    const before = await snapshot(root);
    f.programs.refresh("antigravity");
    await eventually(() => !status(f).refreshing);
    assert.equal(status(f).status, "ready");
    const reply = await f.callback(await f.dispatch("work"));
    assert.equal(reply.status, "succeeded", reply.error);
    const opens = await rows(f, "open");
    assert.deepEqual(
      opens.map((row) => row.agent),
      [false, true]
    );
    const expected = ["keyring", "unified", "legacy-acp"].includes(login) ? login : "file";
    assert.deepEqual(
      opens.map((row) => row.login),
      [expected, expected]
    );
    assert.ok(opens.every((row) => !row.inherited && !row.skills && !existsSync(row.profile)));
    const launch = await f.wait("run");
    assert.ok(launch.args.includes("--include-default-customizations=false"));
    assert.deepEqual(launch.leaked, []);
    assert.deepEqual(await snapshot(root), before);
  });

for (const reason of ["old-version", "missing", "login"])
  test("Antigravity rejects " + reason + " before occupying a dispatch slot", async (t) => {
    const f = await fixture(t, { env: loginEnv(reason === "missing" ? "missing" : "keyring") });
    await seed(f, reason === "missing" ? "missing" : "keyring");
    await f.release(reason);
    await assert.rejects(f.dispatch("work"), reason === "old-version" ? /1\.5\.1/ : /登录/);
    assert.equal(status(f).status, reason === "old-version" ? "outdated" : "not_logged_in");
    assert.equal((await rows(f, "run")).length, 0);
    assert.equal((await f.scheduler.list()).length, 0);
  });

test("four live Antigravity assignments hold independent locks, user config and sessions stay byte-identical", async (t) => {
  const f = await fixture(t, { env: loginEnv("unified") });
  const root = await seed(f, "unified");
  const before = await snapshot(root);
  const group = await Promise.all(
    Array.from({ length: 4 }, () => f.dispatch("hold", { developmentId: "development" }))
  );
  await eventually(async () => (await rows(f, "waiting")).length === 4, 15000);
  const runs = await rows(f, "run");
  for (const key of ["pid", "profile", "sessionId", "cwd", "data"])
    assert.equal(new Set(runs.map((row) => row[key])).size, 4, key);
  const guards = await Promise.all(
    runs.map(async ({ profile }) => {
      const config = join(profile, "config");
      const endpoint = JSON.parse(await readFile(join(config, "hook-connection.json"), "utf8"));
      const settings = JSON.parse(await readFile(join(profile, "antigravity-cli", "settings.json"), "utf8"));
      assert.equal(settings.toolPermission, "strict");
      assert.ok(!(await readFile(join(config, "hooks.json"), "utf8")).includes(endpoint.authorization));
      return endpoint;
    })
  );
  assert.equal(new Set(guards.map((g) => g.port)).size, 4);
  assert.equal(new Set(guards.map((g) => g.authorization)).size, 4);
  await Promise.all(
    guards.map(async ({ port, authorization }, i) => {
      const { cwd, sessionId } = runs[i];
      const request = (auth, target) =>
        fetch("http://127.0.0.1:" + port + "/pre-tool-use", {
          method: "POST",
          headers: { Authorization: auth, "Content-Type": "application/json" },
          body: JSON.stringify({
            hookEventName: "PreToolUse",
            rootConversationId: sessionId,
            conversationId: sessionId,
            cwd,
            toolCall: { id: "same-tool-id", name: "write_file", args: { Path: join(target, "own.txt") } }
          })
        });
      const other = (i + 1) % guards.length;
      const denied = await request(guards[other].authorization, cwd);
      assert.equal(denied.status, 403);
      await denied.text();
      assert.equal((await (await request(authorization, cwd)).json()).decision, "allow");
      assert.equal((await (await request(authorization, runs[other].cwd)).json()).decision, "deny");
    })
  );
  assert.ok(runs.every((row) => processIsAlive(row.pid)));
  for (const row of (await rows(f, "open")).filter((row) => row.agent)) {
    assert.equal(row.login, "unified");
    assert.equal(row.inherited, true);
    assert.deepEqual(
      row.skills.entries.map((o) => o.path),
      [join(root, "config", "skills"), join(root, "antigravity-cli", "skills")]
    );
    assert.deepEqual(row.skills.inherits, [{ path: join(root, "config", "skills.json") }]);
    assert.equal(
      await readFile(join(row.profile, "config", "settings.lock"), "utf8"),
      "generated " + row.pid
    );
    assert.equal(await readFile(join(row.profile, "AGENTS.md"), "utf8"), "home rules\n");
  }
  assert.deepEqual(await snapshot(root), before);
  await f.release("finish");
  for (const reply of await Promise.all(group.map(f.callback)))
    assert.equal(reply.status, "succeeded", reply.error);
  assert.ok(runs.every((row) => !existsSync(row.profile) && !processIsAlive(row.pid)));
  assert.deepEqual(await snapshot(root), before);
});

for (const inherit of [false, true])
  test(
    "Antigravity keeps project hooks and human credit on a real Git commit, inherit=" + inherit,
    async (t) => {
      const f = await fixture(t, { settings: { inheritUserConfig: inherit } });
      const hook = join(f.project, ".git", "hooks", "prepare-commit-msg");
      await mkdir(dirname(hook), { recursive: true });
      await writeFile(hook, "#!/bin/sh\necho ran > seen-hook\n", { mode: 0o755 });
      const call = await f.dispatch("commit", { developmentId: "development" });
      const reply = await f.callback(call);
      assert.equal(reply.status, "succeeded", reply.error);
      const { message } = await f.wait("commit");
      assert.match(message, /Co-authored-by: Human <human@example.invalid>/);
      assert.equal(message.includes("Co-authored-by: Antigravity"), inherit);
      assert.equal(await readFile(join(call.workspace, "seen-hook"), "utf8"), "ran\n");
      assert.equal(await readFile(hook, "utf8"), "#!/bin/sh\necho ran > seen-hook\n");
    }
  );
