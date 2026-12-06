import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const cli = resolve("dist/agent/cli.js");
// A short root: Unix socket paths are capped near 104 bytes, and test temp roots are long.
const shortRoot = () => mkdtemp(process.platform === "win32" ? join(tmpdir(), "fa-") : "/tmp/fa-");
const run = (env, command) => promisify(execFile)(process.execPath, [cli, command], { env });

/** A user whose home is `root`, with no data home named explicitly. */
function userEnvironment(root) {
  const env = { ...process.env, HOME: root, USERPROFILE: root };
  delete env.FORMICAND_AGENT_HOME;
  return env;
}

function startService(env) {
  const child = spawn(process.execPath, [cli, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  return new Promise((resolve, reject) => {
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
      if (output.includes("已启动")) resolve({ child, exited });
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => (output += chunk));
    child.once("exit", (code) => reject(new Error(`serve exited with ${code}: ${output}`)));
  });
}

test("the personal Agent serves from its own data home and refuses a second service there", async () => {
  const root = await shortRoot();
  const env = userEnvironment(root);
  const home = join(root, ".formicand-agent");
  const { child, exited } = await startService(env);
  try {
    const { stdout } = await run(env, "status");
    assert.match(stdout, /正在运行/);
    assert.ok(stdout.includes(home), stdout);
    // Nothing of Formicand's data home is created or touched.
    assert.deepEqual(await readdir(root), [".formicand-agent"]);
    await assert.rejects(run(env, "serve"), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /已有 personal Agent 在运行/);
      return true;
    });
    child.kill("SIGTERM");
    assert.equal(await exited, 0);
    await assert.rejects(run(env, "status"), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /没有运行/);
      return true;
    });
  } finally {
    child.kill("SIGKILL");
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "a service killed without cleanup does not block the next one",
  { skip: process.platform === "win32" && "named pipes vanish with their owner" },
  async () => {
    const root = await shortRoot();
    const env = { ...process.env, FORMICAND_AGENT_HOME: join(root, "home") };
    const first = await startService(env);
    first.child.kill("SIGKILL");
    await first.exited;
    const second = await startService(env);
    try {
      assert.match((await run(env, "status")).stdout, /正在运行/);
    } finally {
      second.child.kill("SIGKILL");
      await second.exited;
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  "a data home too long for a Unix socket is refused before anything listens",
  { skip: process.platform === "win32" },
  async () => {
    const env = { ...process.env, FORMICAND_AGENT_HOME: join("/tmp", "x".repeat(100)) };
    await assert.rejects(run(env, "serve"), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /路径太长/);
      return true;
    });
  }
);

test("settings Formicand hands its own processes do not reach the personal Agent", async () => {
  const { dropInheritedSettings } = await import("../dist/agent/environment.js");
  const env = {
    FORMICAND_CONNECTION_ID: "formicand-connection",
    FORMICAND_HOME: "/formicand",
    PI_CODING_AGENT_DIR: "/formicand/pi",
    FORMICAND_AGENT_HOME: "/agent",
    PATH: "/bin"
  };
  dropInheritedSettings(env);
  assert.deepEqual(env, { FORMICAND_AGENT_HOME: "/agent", PATH: "/bin" });
});

test("an unknown command prints the usage", async () => {
  await assert.rejects(run(process.env, "nope"), (error) => {
    assert.equal(error.code, 2);
    assert.match(error.stderr, /formicand-agent <命令>/);
    return true;
  });
});
