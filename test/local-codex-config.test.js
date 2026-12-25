import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import fs, { appendFile, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { codexHome } from "../dist/src/local-agents/codex/launch.js";
import { localAgent } from "./fixtures/local-agent.mjs";
import { eventually } from "./fixtures/local-programs.mjs";

const fixture = (t, options) => localAgent(t, { program: "codex", ...options });
const configFile = () => join(process.env.CODEX_HOME, "config.toml");
const calls = async (f, kind) => (await f.calls()).filter((row) => row.kind === kind);
async function success(f, call) {
  const reply = await f.callback(call);
  assert.equal(reply.status, "succeeded", reply.error);
}

async function reload(f, group, offset = 0) {
  // Hold all CLI processes between the thread reply and the first turn.
  const waiting = await eventually(async () => {
    const rows = (await calls(f, "waiting-reload")).slice(offset);
    return rows.length === group.length && rows;
  }, 15000);
  assert.equal(new Set(waiting.map((row) => row.pid)).size, group.length);
  await appendFile(configFile(), '\n[projects."other-' + offset + '"]\ntrust_level = "trusted"\n');
  await Promise.all(waiting.map((row) => f.release("reload-" + row.pid)));
  const results = await Promise.all(group.map(f.callback));
  assert.equal((await calls(f, "reload")).length, offset + group.length);
  for (const result of results) assert.equal(result.status, "succeeded", result.error);
}

test("four concurrent Codex assignments survive the same user config change", async (t) => {
  const f = await fixture(t);
  await f.release("hold-reload");
  const group = await Promise.all(
    Array.from({ length: 4 }, (_, i) => f.dispatch("work " + i, { developmentId: "development" }))
  );
  await reload(f, group);
  assert.equal(new Set((await calls(f, "run")).map((row) => row.cwd)).size, 4);
});

for (const runPermission of ["auto", "full"])
  test(
    "Codex keeps permissions when config changes during start and resume under " + runPermission,
    async (t) => {
      const f = await fixture(t, { executor: { runPermission } });
      const before = await readFile(configFile());
      await f.release("hold-reload");
      const first = await f.dispatch("work", { developmentId: "development" });
      await reload(f, [first]);
      await reload(f, [await f.dispatch("again", { continueCallId: first.callId })], 1);
      const runs = await calls(f, "run");
      assert.deepEqual(
        runs.map((row) => row.method),
        ["thread/start", "thread/resume"]
      );
      assert.equal(runs[0].threadId, runs[1].threadId);
      assert.equal(
        await readFile(configFile(), "utf8"),
        before +
          '\n[projects."other-0"]\ntrust_level = "trusted"\n\n[projects."other-1"]\ntrust_level = "trusted"\n'
      );
    }
  );

for (const site of ["repository", "worktree", "plain", "trusted", "untrusted", "isolated"])
  test("Codex keeps project trust in memory and leaves config.toml intact for " + site, async (t) => {
    const f = await fixture(t, { settings: { inheritUserConfig: site !== "isolated" } });
    const trust = site === "isolated" ? "untrusted" : site;
    const explicit = trust === "trusted" || trust === "untrusted";
    if (explicit)
      await appendFile(
        configFile(),
        "\n[projects." + JSON.stringify(await realpath(f.project)) + ']\ntrust_level = "' + trust + '"\n'
      );
    if (site === "plain") await rename(join(f.project, ".git"), join(f.root, "previous-git"));
    const before = await readFile(configFile());
    const worktree = site === "worktree" || explicit;
    const first = await f.dispatch("work", worktree ? { developmentId: "development" } : {});
    await success(f, first);
    if (worktree) await success(f, await f.dispatch("again", { continueCallId: first.callId }));
    assert.deepEqual(await readFile(configFile()), before);
    for (const row of await calls(f, "run")) {
      assert.equal(row.trust, explicit ? trust : "trusted");
      if (!explicit) assert.equal(row.sessionTrust, "trusted");
    }
  });

test("a private Codex home uses the terminal's auth.lock, even if Codex creates the lock later", async (t) => {
  const f = await fixture(t);
  const own = process.env.CODEX_HOME;
  const home = await codexHome({ HOME: f.root, CODEX_HOME: own }, false, f.root);
  try {
    if (process.platform === "win32" && home.env.CODEX_HOME === own) {
      assert.notEqual(home.scratch, own);
      return;
    }
    assert.notEqual(home.env.CODEX_HOME, own);
    const lock = join(home.env.CODEX_HOME, "auth.lock");
    await writeFile(lock, "");
    assert.equal(await realpath(lock), await realpath(join(own, "auth.lock")));
    // A terminal refresh replaces the file instead of updating its inode.
    await writeFile(join(own, "next.json"), "refreshed");
    await rename(join(own, "next.json"), join(own, "auth.json"));
    assert.equal(await readFile(join(home.env.CODEX_HOME, "auth.json"), "utf8"), "refreshed");
  } finally {
    await home.close();
  }
  assert.equal(existsSync(home.env.CODEX_HOME), false);
});

for (const mode of ["no-reasoning", "no-default", "max"])
  test("Codex negotiates the requested effort without inventing one for " + mode, async (t) => {
    const thinkingLevel = mode === "max" ? "max" : undefined;
    const f = await fixture(t, { executor: { thinkingLevel } });
    await f.release(mode);
    await success(f, await f.dispatch("work"));
    assert.equal((await f.wait("run")).effort, thinkingLevel);
    const prompt = await f.wait("prompt");
    assert.equal(prompt.effort, thinkingLevel);
    assert.equal(prompt.effectiveEffort, mode === "no-reasoning" ? null : (thinkingLevel ?? "low"));
  });

for (const store of ["keyring", "auto"])
  test(
    "Codex uses the original login store without enabling personal integrations for " + store,
    async (t) => {
      const f = await fixture(t, { settings: { inheritUserConfig: false } });
      const own = process.env.CODEX_HOME;
      await rm(join(own, "auth.json"));
      await f.release("keyring");
      await appendFile(
        configFile(),
        'cli_auth_credentials_store = "' +
          store +
          '"\ndeveloper_instructions = "fixture-secret"\n[mcp_servers.personal]\ncommand = "unused"\n'
      );
      if (store === "auto") await appendFile(configFile(), '[mcp_servers.formicand]\ncommand = "unused"\n');
      const before = await readFile(configFile());
      const call = await f.dispatch("commit", { developmentId: "development" });
      await success(f, call);
      await success(f, await f.dispatch("again", { continueCallId: call.callId }));
      assert.deepEqual(await readFile(configFile()), before);
      assert.equal(existsSync(join(own, "git-hooks")), false);
      assert.doesNotMatch((await f.wait("commit")).body, /Co-authored-by: Codex/);
      for (const row of await calls(f, "run")) {
        assert.equal(row.own, own);
        assert.deepEqual(
          row.disabled.sort(),
          store === "auto" ? ["formicand", "other", "personal"] : ["other", "personal"]
        );
        assert.ok(!row.disabled.includes(row.serviceName));
        assert.ok((await f.wait("prompt")).system.includes("Use the " + row.serviceName + " MCP server"));
        assert.equal(row.features.plugins, false);
        assert.equal(row.features.apps, false);
        assert.equal(row.features.skip_host_skill_discovery, true);
        assert.equal(row.skills.include_instructions, false);
        assert.equal(row.skills.bundled.enabled, false);
        assert.equal(row.apps.calendar.enabled, false);
        assert.equal(row.apps._default.enabled, false);
        assert.equal(row.plugins["myplugin@local"].enabled, false);
        assert.equal(row.features.hooks, false);
        assert.deepEqual(row.notify, []);
        assert.equal(row.instructions, "");
      }
      assert.doesNotMatch(JSON.stringify([await f.trace(call), await f.calls()]), /fixture-secret/);
    }
  );

test("a denied file symlink falls back without copying credentials or leaving a partial home", async (t) => {
  const f = await fixture(t);
  const own = process.env.CODEX_HOME;
  const symlink = fs.symlink;
  let temporary;
  const mocked = t.mock.method(fs, "symlink", async (target, link, type) => {
    if (type !== "file") return symlink(target, link, type);
    temporary = link;
    throw Object.assign(new Error("symlink denied"), { code: "EPERM" });
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  const home = await codexHome({ HOME: f.root, CODEX_HOME: own }, false, f.root);
  try {
    assert.ok(temporary);
    assert.equal(home.env.CODEX_HOME, own);
    assert.equal(existsSync(temporary), false);
    assert.equal(await readFile(join(own, "auth.json"), "utf8"), "fixture-only");
  } finally {
    await home.close();
  }
  assert.equal(existsSync(home.scratch), false);
});

for (const absolute of [false, true])
  test(
    "Git honors a custom " + (absolute ? "absolute" : "relative") + " core.hooksPath during a Codex commit",
    async (t) => {
      const f = await fixture(t, { settings: { inheritUserConfig: false } });
      const git = (...args) => execFileSync("git", args, { cwd: f.project, encoding: "utf8" }).trim();
      const directory = join(f.project, ".husky");
      await mkdir(directory);
      for (const hook of ["pre-commit", "prepare-commit-msg", "commit-msg"])
        await writeFile(join(directory, hook), "#!/bin/sh\necho " + hook + " >> seen-hooks\n", {
          mode: 0o755
        });
      git("add", ".husky");
      git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "add hooks");
      git("config", "core.hooksPath", absolute ? directory : ".husky");
      const call = await f.dispatch("commit", { developmentId: "development" });
      await success(f, call);
      assert.equal(
        await readFile(join(call.workspace, "seen-hooks"), "utf8"),
        "pre-commit\nprepare-commit-msg\ncommit-msg\n"
      );
      assert.doesNotMatch((await f.wait("commit")).body, /Co-authored-by: Codex/);
    }
  );
