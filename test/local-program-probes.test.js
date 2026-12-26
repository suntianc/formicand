import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { withProbeChild } from "../dist/src/local-agents/probe.js";
import { localProgramEnvironment } from "../dist/src/local-agents/environment.js";
import { exhaustedLimit } from "../dist/src/local-agents/launch.js";
import { eventually, fakePrograms } from "./fixtures/local-programs.mjs";

const programs = ["claude", "codex", "antigravity"];
const run = async (f, program, mode, version) => {
  await f.set(program, mode, version);
  const { client, ready } = f.service([program]);
  client.refresh(program);
  return ready(program);
};

test("Codex reads all model pages, account and rate limits without starting a thread or refreshing credentials", async (t) => {
  const f = await fakePrograms(t);
  const status = await run(f, "codex");
  assert.equal(status.status, "ready");
  assert.equal(status.version, "0.180.0");
  assert.equal(status.plan, "plus");
  assert.equal(status.loggedIn, true);
  assert.deepEqual(status.models, [
    {
      id: "model",
      profileId: "local:codex#model",
      name: "Model",
      levels: ["low", "high"],
      defaultEffort: "low",
      exhaustedLimit: status.limits[0],
      hidden: false
    },
    {
      id: "mini",
      profileId: "local:codex#mini",
      levels: ["off"],
      defaultEffort: "off",
      exhaustedLimit: status.limits[0],
      hidden: false
    }
  ]);
  assert.deepEqual(status.limits, [
    { id: "codex:primary", usedPercent: 100, windowMinutes: 300, resetsAt: "2031-01-01T00:00:00.000Z" },
    { id: "codex:secondary", usedPercent: 30, windowMinutes: 10080 },
    { id: "special:individualLimit", name: "Dedicated", usedPercent: 30 }
  ]);
  assert.doesNotMatch(JSON.stringify(status), /secret|example.invalid/);
  const requests = (await f.calls()).filter((item) => item.method);
  assert.deepEqual(
    requests.map((item) => item.method),
    ["initialize", "initialized", "account/read", "model/list", "model/list", "account/rateLimits/read"]
  );
  assert.deepEqual(requests[2].params, { refreshToken: false });
  assert.deepEqual(requests[4].params, { cursor: "next" });
});

test("Claude uses the SDK control channel without a message, transcript scan, user hook or parent session", async (t) => {
  const f = await fakePrograms(t);
  const status = await run(f, "claude");
  assert.equal(status.status, "ready");
  assert.equal(status.plan, "max");
  assert.equal(status.version, "2.1.354");
  assert.deepEqual(status.models[0], {
    id: "sonnet[1m]",
    name: "Sonnet",
    profileId: "local:claude#sonnet[1m]",
    exhaustedLimit: status.limits[0],
    hidden: false,
    levels: ["low", "medium", "high", "max"]
  });
  assert.deepEqual(status.models[1].levels, []);
  assert.deepEqual(
    status.limits.map((limit) => limit.usedPercent),
    [100, 4]
  );
  assert.doesNotMatch(JSON.stringify(status), /secret|example.invalid/);
  const calls = await f.calls();
  const cli = calls.find((call) => call.args?.includes("--output-format"));
  assert.ok(cli.args.includes("--no-session-persistence"));
  assert.ok(cli.args.includes("--strict-mcp-config"));
  assert.ok(cli.args.includes("--setting-sources=user"));
  assert.match(cli.args.join(" "), /disableAllHooks/);
  assert.notEqual(cli.entrypoint, "cli");
  assert.deepEqual(
    calls.filter((call) => call.method).map((call) => call.method),
    ["initialize", "get_usage"]
  );
  assert.equal(calls.find((call) => call.method === "get_usage").skipBehaviors, true);
  assert.deepEqual(
    calls.filter((call) => call.unexpected),
    []
  );
});

test("a Claude account with no subscription information shows neither a plan nor invented quota", async (t) => {
  const f = await fakePrograms(t);
  const status = await run(f, "claude", "no-plan");
  assert.equal(status.loggedIn, true);
  assert.equal("plan" in status, false);
  assert.equal("limits" in status, false);
  assert.equal(
    (await f.calls()).some((call) => call.method === "get_usage"),
    false
  );
});

test("Antigravity reads model-specific ACP efforts, restores the initial model and skips disabled buckets", async (t) => {
  const f = await fakePrograms(t);
  const status = await run(f, "antigravity");
  assert.equal(status.status, "ready");
  assert.equal(status.version, "1.6.4");
  assert.equal(status.plan, "Pro");
  assert.deepEqual(
    status.models.map((m) => [m.id, m.levels, m.defaultEffort]),
    [
      ["flash", ["low", "high"], "low"],
      ["pro", ["medium", "high"], "high"]
    ]
  );
  assert.deepEqual(
    status.limits.map((limit) => [limit.id, limit.usedPercent, limit.windowMinutes]),
    [
      ["fast", 75, 300],
      ["all", 100, 10080],
      ["bonus", 0, undefined]
    ]
  );
  assert.equal("resetsAt" in status.limits[2], false);
  const calls = await f.calls();
  assert.deepEqual(
    calls.filter((item) => item.method).map((item) => item.method),
    ["initialize", "session/new", "session/set_config_option", "session/set_config_option"]
  );
  assert.deepEqual(
    calls.filter((item) => item.params?.value).map((item) => item.params.value),
    ["pro", "flash"]
  );
  assert.deepEqual(
    calls
      .filter((item) => item.args)
      .map(({ args }) =>
        args[0] === "acp" ? args.slice(0, 1) : args[0] === "--log-file" ? args.slice(2) : args
      ),
    [["--version"], ["acp"], ["usage", "--json"]]
  );
});

test("Antigravity checks 1.5.1 before starting ACP and uses /usage only on versions that handle it locally", async (t) => {
  const f = await fakePrograms(t);
  assert.equal((await run(f, "antigravity", "ready", "1.5.0")).status, "outdated");
  assert.equal((await f.calls()).length, 1);
  const oldest = await run(f, "antigravity", "ready", "1.5.1");
  assert.equal(oldest.status, "ready");
  assert.equal("limits" in oldest, false);
  assert.equal("plan" in oldest, false);
  const supported = await run(f, "antigravity", "ready", "1.5.21");
  assert.equal(supported.limits.length, 3);
  assert.deepEqual(
    (await f.calls()).filter((item) => item.args?.[2] === "-p").map((item) => item.args.slice(2)),
    [["-p", "/usage", "--output-format", "json"]]
  );
});

for (const program of programs) {
  test(program + " reports an unsigned account and never requests usage or sends a prompt", async (t) => {
    const f = await fakePrograms(t);
    const state = await run(f, program, "login");
    assert.equal(state.status, "not_logged_in");
    assert.equal(state.loggedIn, false);
    assert.equal(state.installed, true);
    assert.match(state.error, /登录/);
    assert.deepEqual(state.models, []);
    const calls = await f.calls();
    assert.deepEqual(
      calls.flatMap((item) => item.leaked ?? []),
      []
    );
    assert.equal(
      calls.some(
        (item) => item.unexpected || /usage|rateLimits|prompt/.test(item.method ?? item.args?.join(" "))
      ),
      false
    );
  });
  test(program + " keeps available models when its optional quota command is unsupported", async (t) => {
    const f = await fakePrograms(t);
    const state = await run(f, program, "no-usage");
    assert.equal(state.status, "ready");
    assert.ok(state.models.length);
    assert.equal("limits" in state, false);
  });
}

test("request bursts share a single probe per enabled program, including an immediate manual refresh", async (t) => {
  const f = await fakePrograms(t);
  const { client, events, ready } = f.service();
  assert.equal(client.snapshot().refreshing, false);
  assert.deepEqual(await f.calls(), []);
  assert.equal(client.status().refreshing, true);
  for (let index = 0; index < 12; index++) {
    assert.equal(client.refresh().refreshing, true);
    assert.equal(client.status().refreshing, true);
  }
  await Promise.all(programs.map(ready));
  assert.equal(client.refresh().refreshing, false);
  assert.equal(client.status().refreshing, false);
  const calls = await f.calls();
  assert.equal(calls.filter((item) => item.args?.[0] === "--version").length, 3);
  assert.deepEqual(
    calls.flatMap((item) => item.leaked ?? []),
    []
  );
  for (const program of programs)
    assert.deepEqual(
      events.filter(([item]) => item === program),
      [
        [program, true],
        [program, false]
      ]
    );
});

test("model preferences and hidden choices update the cached view without invalidating saved references", async (t) => {
  const f = await fakePrograms(t);
  const { client, get, ready } = f.service(["codex"]);
  const choice = { program: "codex", model: "mini" };
  assert.equal(client.problem(choice), undefined);
  assert.equal(get("codex").refreshing, true);
  await ready("codex");
  const before = await f.calls();
  await client.save("codex", {
    ...f.settings.codex,
    modelEfforts: { model: "high", mini: "max" },
    hiddenModels: ["mini"]
  });
  const status = get("codex");
  assert.equal(status.models[0].defaultEffort, "high");
  assert.equal(status.models[1].defaultEffort, "off");
  assert.equal(status.models[1].hidden, true);
  assert.equal(client.problem(choice), undefined);
  assert.match(client.problem({ ...choice, model: "removed" }), /已不再提供/);
  assert.deepEqual(await f.calls(), before);
  await client.save("codex", { enabled: false });
  assert.equal(get("codex").status, "disabled");
  assert.match(client.problem(choice), /停用/);
  assert.equal(client.refresh("codex").refreshing, false);
});

test("a refresh retains the previous catalog while a hung process is terminated at its deadline", async (t) => {
  const f = await fakePrograms(t);
  const { client, get, ready } = f.service(["codex"], 1200);
  client.status();
  const cached = await ready("codex");
  assert.equal(cached.status, "ready");
  await f.set("codex", "hang");
  await delay(800);
  client.refresh("codex");
  assert.equal(get("codex").refreshing, true);
  assert.deepEqual(get("codex").models, cached.models);
  const result = await ready("codex");
  assert.equal(result.status, "timeout");
  assert.match(result.error, /超时/);
  assert.equal(client.problem({ program: "codex", model: "new" }), undefined);
  const { pid } = (await f.calls()).at(-1);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("changing a path cancels an in-flight child and shows the missing path instead of falling back to PATH", async (t) => {
  const f = await fakePrograms(t);
  await f.set("codex", "hang-version");
  const { client, ready } = f.service(["codex"]);
  client.refresh();
  const { pid } = await eventually(async () => (await f.calls())[0]);
  await client.save("codex", { executablePath: join(f.home, "missing", "codex") });
  const state = await ready("codex");
  assert.equal(state.status, "not_installed");
  assert.equal(state.installed, false);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal((await f.calls()).length, 1);
});

test("a stalled optional usage read does not lose account and model information", async (t) => {
  const f = await fakePrograms(t);
  const status = await run(f, "codex", "slow-usage");
  assert.equal(status.status, "ready");
  assert.equal(status.loggedIn, true);
  assert.equal(status.limits, undefined);
  assert.equal(status.models[0].id, "model");
});

for (const [mode, expected] of [
  ["binary", "error"],
  ["oversize", "error"],
  ["crash", "error"],
  ["garbled", "error"],
  ["old-rpc", "outdated"],
  ["missing-handshake", "outdated"],
  ["missing-account-type", "error"],
  ["unsupported", "outdated"],
  ["bad-page", "error"],
  ["loop", "error"],
  ["abrupt", "error"]
]) {
  test("Codex handles " + mode + " without publishing raw output or a false model catalog", async (t) => {
    const f = await fakePrograms(t);
    const state = await run(f, "codex", mode);
    assert.equal(state.status, expected);
    assert.doesNotMatch(JSON.stringify(state), /private-|secret|example.invalid/);
    assert.deepEqual(state.models, []);
    if (mode === "missing-handshake") {
      const { pid } = (await f.calls()).find((row) => row.method === "initialize");
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
  });
}

test("Claude may finish account maintenance after discovery without blocking the cached response or overlapping a new probe", async (t) => {
  const f = await fakePrograms(t);
  await f.set("claude", "late-exit");
  const { client, ready } = f.service(["claude"]);
  client.refresh();
  assert.equal((await ready("claude")).status, "ready");
  assert.equal(
    (await f.calls()).some((call) => call.finished),
    false
  );
  await client.save("claude", { ...f.settings.claude, inheritUserConfig: false });
  assert.equal((await ready("claude")).status, "ready");
  const calls = await f.calls();
  const finish = calls.findIndex((call) => call.finished);
  assert.ok(finish >= 0, "CLI received EOF and finished on its own");
  assert.ok(
    finish < calls.findLastIndex((call) => call.args?.includes("--version")),
    "previous CLI exited before next probe"
  );
  const launch = calls.findLast((call) => call.args?.includes("--output-format"));
  assert.ok(launch.args.includes("--setting-sources="));
});

async function protocolChild(f, program = "claude") {
  const flag = program === "claude" ? "--output-format" : "acp";
  return (await f.calls()).find((call) => call.args?.includes(flag));
}

function assertCleanedUp({ pid, cwd }) {
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal(existsSync(cwd), false, "the probe's temporary directory was removed");
}

for (const [mode, expected] of [
  ["missing-handshake", "outdated"],
  ["missing-version", "outdated"],
  ["missing-http", "outdated"],
  ["missing-mode", "outdated"],
  ["login-hang", "not_logged_in"],
  ["missing-commands", "timeout"]
])
  test("Antigravity reaps a stuck " + mode + " probe before returning and retrying", async (t) => {
    const f = await fakePrograms(t);
    await f.set("antigravity", mode);
    const { client, ready } = f.service(["antigravity"], 1600);
    client.refresh("antigravity");
    assert.equal((await ready("antigravity")).status, expected);
    const child = await protocolChild(f, "antigravity");
    assertCleanedUp(child);
    assert.equal(existsSync(child.args[child.args.indexOf("--gemini-dir") + 1]), false);
    await f.set("antigravity", "ready");
    await delay(760);
    client.refresh("antigravity");
    assert.equal((await ready("antigravity")).status, "ready");
  });

test("Antigravity omits a model the CLI refuses to apply", async (t) => {
  const f = await fakePrograms(t);
  const state = await run(f, "antigravity", "ignored-model");
  assert.deepEqual(
    state.models.map((m) => m.id),
    ["flash"]
  );
});

test("Antigravity keeps the ACP plan and skips default-account limits for another profile", async (t) => {
  const f = await fakePrograms(t);
  f.env.GEMINI_HOME = join(f.home, "other-profile");
  const state = await run(f, "antigravity", "plan");
  assert.equal(state.status, "ready");
  assert.equal(state.plan, "Basic");
  assert.equal(state.limits, undefined);
  assert.equal(
    (await f.calls()).some((c) => c.args?.includes("usage")),
    false
  );
});

for (const program of ["claude", "antigravity"]) {
  for (const mode of ["hang", "garbled"]) {
    test(program + " cleans up " + mode + " before backend shutdown", async (t) => {
      const f = await fakePrograms(t);
      await f.set(program, mode);
      const { client, ready } = f.service([program], 800);
      client.refresh();
      const status = await ready(program);
      if (mode === "hang") assert.equal(status.status, "timeout");
      else assert.ok(["error", "timeout"].includes(status.status));
      assert.deepEqual(status.models, []);
      assert.doesNotMatch(JSON.stringify(status), /private-|secret|example.invalid|\ufffd/);
      assertCleanedUp(await protocolChild(f, program));
    });
  }
}

for (const [mode, expected] of [
  ["broken-init", "error"],
  ["login-hang", "not_logged_in"]
]) {
  test("Claude reaps a child that ignores EOF before reporting " + expected, async (t) => {
    const f = await fakePrograms(t);
    const status = await run(f, "claude", mode);
    assert.equal(status.status, expected);
    assertCleanedUp(await protocolChild(f));
  });
}

test("a Claude deadline during quota lookup does not block the next manual refresh", async (t) => {
  const f = await fakePrograms(t);
  await f.set("claude", "hang-usage");
  const { client, ready } = f.service(["claude"], 1200);
  client.status();
  assert.equal((await ready("claude")).status, "timeout");
  assert.ok((await f.calls()).some((call) => call.method === "get_usage"));
  const previous = await protocolChild(f);
  await f.set("claude");
  await delay(800); // The normal refresh debounce is 750 ms.
  assert.equal(client.refresh("claude").refreshing, true);
  assert.equal((await ready("claude")).status, "ready");
  assertCleanedUp(previous);
});

test("Claude's optional quota timeout keeps the catalog and reaps the stalled child", async (t) => {
  const f = await fakePrograms(t);
  const status = await run(f, "claude", "hang-usage");
  assert.equal(status.status, "ready");
  assert.ok(status.models.length);
  assert.equal(status.limits, undefined);
  assertCleanedUp(await protocolChild(f));
});

for (const change of ["executablePath", "inheritUserConfig", "enabled"]) {
  test(
    "changing Claude " + change + " cancels a stuck handshake without the account grace period",
    async (t) => {
      const f = await fakePrograms(t);
      await f.set("claude", "hang");
      const { client, get } = f.service(["claude"]);
      client.status();
      const previous = await eventually(() => protocolChild(f));
      await f.set("claude", "ready", "2.1.355");
      const settings = { ...f.settings.claude };
      if (change === "executablePath")
        settings.executablePath = await f.install("claude", join(f.home, "new bin"));
      else settings[change] = false;
      await client.save("claude", settings);
      await eventually(() => !existsSync(previous.cwd), 2500);
      assertCleanedUp(previous);
      if (change === "enabled") {
        assert.equal(get("claude").status, "disabled");
        assert.equal((await f.calls()).filter((call) => call.args?.[0] === "--version").length, 1);
      } else {
        const current = await eventually(() => !get("claude").refreshing && get("claude"), 3000);
        assert.equal(current.status, "ready");
        assert.equal(current.executablePath, settings.executablePath);
        assert.equal(current.version, "2.1.355");
      }
    }
  );
}

test("shutdown waits for a hung standalone Antigravity quota process to exit", async (t) => {
  const f = await fakePrograms(t);
  await f.set("antigravity", "hang-usage");
  const { client } = f.service(["antigravity"]);
  client.refresh();
  const { pid } = await eventually(async () =>
    (await f.calls()).find((call) => call.args?.includes("usage"))
  );
  await client.stop();
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

if (process.platform !== "win32") {
  test("shutdown joins the shared login shell when a short PATH requires discovery", async (t) => {
    const f = await fakePrograms(t);
    f.env.PATH = "";
    f.env.SHELL = join(f.home, "test-shell");
    const marker = join(f.home, "shell.pid");
    await writeFile(f.env.SHELL, '#!/bin/sh\necho $$ > "$HOME/shell.pid"\nexec /bin/sleep 30\n', {
      mode: 0o755
    });
    delete f.settings.claude.executablePath;
    delete f.settings.codex.executablePath;
    const { client } = f.service(["codex", "claude"]);
    client.status();
    const pid = await eventually(async () => existsSync(marker) && Number(await readFile(marker, "utf8")));
    await client.stop();
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  });
}

test("concurrent path changes that restore the old selection never leave a result from the intervening executable", async (t) => {
  const f = await fakePrograms(t);
  const { client, ready } = f.service(["codex"]);
  const original = f.settings.codex;
  const alternate = await f.install("codex", join(f.home, "alternate"));
  client.status();
  await ready("codex");
  await Promise.all([client.save("codex", { executablePath: alternate }), client.save("codex", original)]);
  const current = await ready("codex");
  assert.equal(current.status, "ready");
  assert.equal(current.settings.executablePath, original.executablePath);
  assert.equal(current.executablePath, original.executablePath);
});

test("a Claude process flooding an unterminated line is stopped without waiting for the account grace period", async (t) => {
  const f = await fakePrograms(t);
  const state = await run(f, "claude", "flood");
  assert.equal(state.status, "error");
  assert.deepEqual(state.models, []);
  const { pid } = (await f.calls()).find((call) => call.args?.includes("--output-format"));
  await eventually(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      assert.equal(error.code, "ESRCH");
      return true;
    }
  }, 1500);
});

if (process.platform !== "win32") {
  test("shutdown waits for the child to exit when its group reports EPERM during reaping", async (t) => {
    const f = await fakePrograms(t);
    const context = {
      executablePath: f.settings.claude.executablePath,
      env: localProgramEnvironment(f.env),
      cwd: f.home,
      signal: AbortSignal.timeout(3000)
    };
    const shutdown = new AbortController();
    const kill = process.kill.bind(process);
    let pid,
      closed,
      denied = false;
    t.mock.method(process, "kill", (target, signal) => {
      if (target === -pid && signal === "SIGKILL") {
        denied = true;
        throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      }
      return kill(target, signal);
    });
    await withProbeChild(
      context,
      async (launch) => {
        pid = launch(context.executablePath, ["--version"]).pid;
        shutdown.abort();
      },
      {
        shutdown: shutdown.signal,
        graceMs: 3000,
        defer: (work) => {
          closed = work;
        },
        dispose() {}
      }
    );
    await closed;
    assert.equal(denied, true);
    assert.throws(() => kill(pid, 0), { code: "ESRCH" });
  });
}

test("Antigravity does not block a different model on another pool's rejection", async (t) => {
  const f = await fakePrograms(t);
  await f.set("antigravity", "mixed-pools");
  const { client } = f.service(["antigravity"]);
  await assert.rejects(client.forDispatch({ program: "antigravity", model: "flash" }), /额度/);
  const selected = await client.forDispatch({ program: "antigravity", model: "pro" });
  assert.equal(selected.offered.id, "pro");
});

test("a dispatch during a slow recheck still names the model from the last successful check", async (t) => {
  const f = await fakePrograms(t);
  await f.set("antigravity", "mixed-pools");
  const { client } = f.service(["antigravity"]);
  assert.equal((await client.forDispatch({ program: "antigravity", model: "pro" })).modelName, "PRO");
  await f.set("antigravity", "hang");
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 61_000);
  const late = await client.forDispatch({ program: "antigravity", model: "pro" });
  assert.equal(late.offered, undefined);
  assert.equal(late.modelName, "PRO");
});

test("Antigravity preserves long or qualified model IDs across runner quota settlement", () => {
  const id = "antigravity:model:google/gemini-4.0:" + "v".repeat(100);
  assert.equal(exhaustedLimit.parse({ id }).id, id);
  for (const value of ["antigravity:model:../private", id + "\nsecret", id + "v".repeat(100), "bad/id"])
    assert.equal(exhaustedLimit.safeParse({ id: value }).success, false);
});

test("Antigravity still blocks all models on a shared pool", async (t) => {
  const f = await fakePrograms(t);
  await f.set("antigravity", "ready");
  const { client } = f.service(["antigravity"]);
  for (const model of ["flash", "pro"])
    await assert.rejects(client.forDispatch({ program: "antigravity", model }), /额度/);
});

for (const mode of ["recovered", "no-usage", "mixed-pools", "in-flight"])
  test(
    "Antigravity refresh protects newer refusals and clears only confirmed recovery, " + mode,
    async (t) => {
      const f = await fakePrograms(t);
      await f.set("antigravity", mode === "in-flight" ? "recovered" : mode);
      const { client, ready } = f.service(["antigravity"]);
      const rejection = { id: "antigravity:usage", resetsAt: "2033-05-18T03:33:20.000Z" };
      if (mode !== "in-flight") client.recordLimit("antigravity", rejection);
      await delay(5);
      client.refresh("antigravity");
      if (mode === "in-flight") client.recordLimit("antigravity", rejection);
      const current = await ready("antigravity");
      assert.equal(current.status, "ready");
      assert.equal(
        current.limits.some((l) => l.id === rejection.id),
        mode !== "recovered"
      );
      if (mode === "recovered") await client.forDispatch({ program: "antigravity", model: "flash" });
    }
  );

test("Antigravity clears an older model rejection only for the recovered model in a mixed reading", async (t) => {
  const f = await fakePrograms(t);
  await f.set("antigravity", "mixed-pools");
  const { client, ready } = f.service(["antigravity"]);
  for (const model of ["pro", "flash"])
    client.recordLimit("antigravity", {
      id: "antigravity:model:" + model,
      resetsAt: "2033-05-18T03:33:20.000Z"
    });
  await delay(5);
  client.refresh("antigravity");
  const current = await ready("antigravity");
  assert.equal(
    current.limits.some((l) => l.id === "antigravity:model:pro"),
    false
  );
  await client.forDispatch({ program: "antigravity", model: "pro" });
  await assert.rejects(client.forDispatch({ program: "antigravity", model: "flash" }), /额度/);
});

test("Antigravity applies Gemini and third-party pools to the corresponding model family", async (t) => {
  const f = await fakePrograms(t);
  await f.set("antigravity", "family-pools");
  const { client } = f.service(["antigravity"]);
  await assert.rejects(client.forDispatch({ program: "antigravity", model: "gemini-4-neon" }), /额度/);
  for (const model of ["claude-4", "gpt-5"]) await client.forDispatch({ program: "antigravity", model });
});

test("Antigravity reports the same exhausted pool as dispatch and drops it at reset even on a cached reading", async (t) => {
  const f = await fakePrograms(t);
  const program = "antigravity";
  await f.set(program, "account");
  const { client, get } = f.service([program]);
  await client.forDispatch({ program, model: "gemini-hydrogen" });
  await assert.rejects(client.forDispatch({ program, model: "claude-opus-5-5" }), /额度/);
  const { models, limits } = get(program);
  const full = limits.find((limit) => limit.id === "3p-5h");
  assert.equal(full.usedPercent, 100);
  for (const model of models) {
    if (model.id.startsWith("gemini-")) assert.equal("exhaustedLimit" in model, false);
    else assert.deepEqual(model.exhaustedLimit, full);
  }
  assert.deepEqual(
    (await client.availableModels())[0].models.map((model) => model.id),
    models.filter((model) => model.id.startsWith("gemini-")).map((model) => model.id)
  );
  t.mock.method(Date, "now", () => Date.parse(full.resetsAt));
  assert.ok(get(program).models.every((model) => !("exhaustedLimit" in model)));
});
