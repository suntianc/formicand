import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createLocalPrograms } from "../../dist/src/local-agents/programs.js";
import { PROGRAM_COMMANDS } from "../../dist/src/local-agents/selection.js";
import { parseLocalPrograms } from "../../dist/src/local-agents/settings.js";

export async function eventually(check, timeout = 8000) {
  const start = Date.now();
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() - start > timeout) assert.fail("Timed out waiting for the fake program");
    await delay(15);
  }
}

export async function fakePrograms(t) {
  const home = await mkdtemp(join(tmpdir(), "local-programs-"));
  const bin = join(home, "fake bin");
  const script = await readFile(new URL("local-program-cli.cjs", import.meta.url), "utf8");
  const env = {
    HOME: home,
    USERPROFILE: home,
    PATH: [bin, dirname(process.execPath)].join(delimiter),
    ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot, TEMP: home, TMP: home } : {}),
    FORMICAND_SECRET: "test-only",
    PI_API_KEY: "test-only",
    ELECTRON_RUN_AS_NODE: "1",
    NODE_OPTIONS: "--invalid-parent-option",
    CLAUDECODE: "1",
    CLAUDE_CODE_SESSION_ID: "parent",
    CODEX_THREAD_ID: "parent",
    ANTHROPIC_API_KEY: "test-only",
    OPENAI_API_KEY: "test-only",
    CLAUDE_CODE_ENTRYPOINT: "cli"
  };
  const settings = {};
  const cleanups = [];
  t.after(async () => {
    try {
      for (const close of cleanups.reverse()) await close();
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const log = join(home, "probes.jsonl");
  await writeFile(log, "");
  const calls = async () =>
    (await readFile(log, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  async function set(
    program,
    mode = "ready",
    version = { claude: "2.1.354", codex: "0.180.0", antigravity: "1.6.4" }[program]
  ) {
    await writeFile(join(home, PROGRAM_COMMANDS[program] + ".json"), JSON.stringify({ mode, version }));
  }
  async function install(program, directory = bin) {
    const command = PROGRAM_COMMANDS[program];
    await mkdir(directory, { recursive: true });
    const base = join(directory, command);
    if (process.platform !== "win32") {
      await writeFile(base, "#!/usr/bin/env node\n" + script, { mode: 0o755 });
      return base;
    }
    await writeFile(base + ".cmd", '@"' + process.execPath + '" "%~dp0' + command + '.cjs" %*\r\n');
    await writeFile(base + ".cjs", script);
    if (program === "claude") {
      const packageDir = join(directory, "node_modules", "@anthropic-ai", "claude-code");
      await mkdir(packageDir, { recursive: true });
      await writeFile(join(packageDir, "cli.js"), script);
    }
    return base + ".cmd";
  }
  for (const program of Object.keys(PROGRAM_COMMANDS)) {
    settings[program] = { executablePath: await install(program) };
    await set(program);
  }
  function service(enabled = ["claude", "codex", "antigravity"], timeoutMs = 6000) {
    const config = { ...settings };
    for (const program of Object.keys(config))
      if (!enabled.includes(program)) config[program] = { enabled: false };
    const events = [];
    const client = createLocalPrograms({
      env,
      timeoutMs,
      config: () => config,
      async save(program, value) {
        // As with the real file lock, writes become visible after yielding.
        await delay(0);
        config[program] = parseLocalPrograms({ [program]: value })[program];
      },
      async changed(program, refreshing) {
        events.push([program, refreshing]);
      }
    });
    cleanups.push(client.stop);
    const get = (program) => client.snapshot().programs.find((item) => item.program === program);
    const ready = async (program) =>
      eventually(() => !get(program).refreshing && get(program), timeoutMs + 3000);
    return { client, get, ready, events };
  }
  return { home, bin, env, settings, set, install, service, calls, cleanup: (fn) => cleanups.push(fn) };
}
