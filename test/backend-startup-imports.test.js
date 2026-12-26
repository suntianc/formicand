import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { backendArguments } from "../dist/src/platform/backend-arguments.js";
import { desktopSmokeEnvironment } from "../scripts/desktop-smoke-env.mjs";

test("a Windows backend is started with exactly the arguments the window helper trusts", async () => {
  const token = "a".repeat(64);
  const args = backendArguments("backend.js", token, "win32");
  assert.deepEqual(args, ["backend.js", "serve", "--claim", token]);
  const helper = await readFile(resolve("src/gui/windows-helper/src/host.rs"), "utf8");
  assert.ok(helper.includes(`if count != ${args.length + 1} {`), "the helper counts the executable too");
});

test("an empty desktop can serve its first authenticated request before loading optional SDKs", async () => {
  const root = await mkdtemp(join(tmpdir(), "formicand-startup-"));
  const entry = resolve("dist/src/cli/backend.js");
  const hook = join(root, "check-imports.mjs");
  const env = {
    ...desktopSmokeEnvironment({ data: root }),
    NODE_OPTIONS: "--import=" + pathToFileURL(hook).href,
    FORMICAND_API_TOKEN: randomUUID()
  };
  const backend = (action) => promisify(execFile)(process.execPath, [entry, action], { env, cwd: root });
  try {
    await writeFile(
      hook,
      `import { registerHooks } from "node:module";
      const optional = new Set();
      registerHooks({resolve(name, context, next) {
        const result = next(name, context);
        if (["undici", "typebox", "@earendil-works/pi-coding-agent", "@earendil-works/pi-ai/providers/all"].includes(name)
          || name.startsWith("@modelcontextprotocol/sdk/client/"))
          optional.add(result.url);
        return result;
      }, load(url, context, next) {
        if (optional.has(url)) throw new Error("Optional dependency loaded during startup: " + url);
        return next(url, context);
      }});`
    );
    const { stdout } = await backend("start");
    const { url, backendId } = JSON.parse(stdout);
    const response = await fetch(url + "/api/backend", {
      headers: { "x-formicand-token": env.FORMICAND_API_TOKEN }
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).backendId, backendId);
  } finally {
    try {
      await backend("stop");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
