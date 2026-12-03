import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
test("plain Pi discovery and unmanaged launches leave the user's workspace untouched", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "formicand-retired-entry-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(FORMICAND_|PI_)/.test(name))
  );
  Object.assign(env, {
    FORMICAND_HOME: home,
    FORMICAND_WORKSPACE: join(home, "workspace"),
    FORMICAND_TASK_ID: "old",
    FORMICAND_RUN_ID: "old-run"
  });
  const launcher = resolve("scripts/start-pi.mjs");
  await assert.rejects(
    exec(process.execPath, [launcher, "--mode", "rpc"], { env, cwd: home }),
    /desktop or Web backend/
  );
  await assert.rejects(
    exec(process.execPath, [launcher], { env: { ...env, FORMICAND_AGENT_LAUNCH: "1" }, cwd: home }),
    /RPC or one-shot/
  );

  const probe = `
    import { createRequire } from "node:module";
    const require = createRequire(${JSON.stringify(import.meta.resolve("@earendil-works/pi-coding-agent"))});
    const { createJiti } = require("jiti");
    const load = createJiti(import.meta.url, { interopDefault: true });
    const register = await load.import(process.argv[1], { default: true });
    await register(new Proxy({}, { get(_target, key) { throw new Error("Unexpected registration: " + String(key)); } }));
  `;
  await exec(process.execPath, ["--input-type=module", "-e", probe, resolve(".pi/extensions/formicand.ts")], {
    cwd: home,
    env: { ...env, FORMICAND_PI_LAUNCHER_PID: "0" }
  });
  assert.deepEqual(await readdir(home), []);
});
