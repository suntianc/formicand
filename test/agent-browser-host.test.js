import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ensureBrowserHost, EXTENSION_ORIGINS, HOST_NAME } from "../dist/agent/browser-host.js";

const support = (home) => join(home, "Library", "Application Support");
const launcherOf = (home) => join(support(home), "Formicand", "BrowserHandoff", "browser-host");
const manifestOf = (home, brand) => join(support(home), brand, "NativeMessagingHosts", `${HOST_NAME}.json`);

test("the personal Agent registers the browser extension's host only when no working one is in place", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "fa-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agentNode = join(home, "agent's node");
  const worker = join(home, "browser-handoff-host.js");
  const formicand = join(home, "Formicand");
  for (const file of [agentNode, worker, formicand]) await writeFile(file, "");

  // Nobody registered it: the Agent points it at its own Node, quoting the paths.
  assert.equal(await ensureBrowserHost(home, agentNode, worker), true);
  const launcher = await readFile(launcherOf(home), "utf8");
  assert.ok(launcher.includes(`exec '${home}/agent'\\''s node' '${worker}' `), launcher);
  for (const brand of ["Google/Chrome", "Chromium", "Microsoft Edge"]) {
    const manifest = JSON.parse(await readFile(manifestOf(home, brand), "utf8"));
    assert.equal(manifest.path, launcherOf(home));
    assert.deepEqual(manifest.allowed_origins, EXTENSION_ORIGINS);
  }
  assert.equal(await ensureBrowserHost(home, agentNode, worker), false);

  // Formicand's own registration stays while what it names exists.
  const formicandLauncher = [
    "#!/bin/sh",
    "export ELECTRON_RUN_AS_NODE=1",
    `exec '${formicand}' '${worker}' '/receivers' "$@"`,
    ""
  ].join("\n");
  await writeFile(launcherOf(home), formicandLauncher);
  assert.equal(await ensureBrowserHost(home, agentNode, worker), false);
  assert.equal(await readFile(launcherOf(home), "utf8"), formicandLauncher);

  // Once Formicand is gone, or a browser lost its manifest, the Agent takes over.
  await rm(formicand);
  assert.equal(await ensureBrowserHost(home, agentNode, worker), true);
  assert.match(await readFile(launcherOf(home), "utf8"), /agent'\\''s node/);
  await rm(manifestOf(home, "Chromium"));
  assert.equal(await ensureBrowserHost(home, agentNode, worker), true);
  await readFile(manifestOf(home, "Chromium"), "utf8");
});

test("the personal Agent's host name and extension origins match the ones Formicand's App registers", async () => {
  const desktop = await readFile("desktop/browser-handoff.cjs", "utf8");
  assert.ok(desktop.includes(`"${HOST_NAME}"`));
  for (const origin of EXTENSION_ORIGINS) assert.ok(desktop.includes(`"${origin}"`), origin);
});
