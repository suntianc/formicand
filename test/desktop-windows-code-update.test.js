import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import state from "../desktop/windows-release-state.cjs";
import update from "../desktop/windows-code-update.cjs";
import { reclaimTrialStartup } from "../dist/src/cli/backend.js";
import {
  backendPaths,
  writeBackendStarting,
  readBackendStarting,
  writeBackendInstance
} from "../dist/src/dashboard/backend-instance.js";

async function installation(t) {
  const base = await mkdtemp(join(tmpdir(), "formicand-version-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const version = "1.1.0-beta.2",
    runtime = "a".repeat(64);
  const body = "bytes";
  const digest = createHash("sha512").update(body).digest("base64");
  const key = state.profileKey(base);
  const id = createHash("sha256")
    .update(key + digest)
    .digest("hex")
    .slice(0, 32);
  const info = {
    format: 1,
    runtime,
    size: body.length,
    digest,
    name: `Formicand-${version}-win-x64-code.cab`
  };
  const config = { provider: "generic", url: "http://127.0.0.1:1234/" };
  const updater = { configOnDisk: { value: config } };
  const prepare = (opts = {}) =>
    update.prepareWindowsCode({
      base,
      key,
      version,
      info,
      updater,
      signal: new AbortController().signal,
      ...opts
    });
  await writeFile(join(base, "windows-runtime.json"), JSON.stringify({ format: 1, runtime }));
  await mkdir(join(base, ".versions"));
  return { base, key, id, info, config, updater, prepare, version, body };
}

test("Windows update uses NSIS for different runtimes and rejects corrupted or unsigned code before expansion", async (t) => {
  const { base, info, config, updater, prepare, body } = await installation(t);
  assert.equal(await prepare({ info: { ...info, runtime: "b".repeat(64) } }), undefined);
  await assert.rejects(prepare({ fetchImpl: async () => new Response("other") }), /校验/);
  config.publisherName = "Formicand";
  let checks = 0;
  updater.verifyUpdateCodeSignature = (publishers, file) => {
    assert.deepEqual(publishers, ["Formicand"]);
    assert.ok(file.startsWith(join(base, ".versions")));
    checks++;
    return "mismatched signer";
  };
  await assert.rejects(prepare({ fetchImpl: async () => new Response(body) }), /Authenticode/);
  assert.equal(checks, 1);
  // Without a publisher only previews are accepted: a suffix, or any version before 1.0.
  delete config.publisherName;
  for (const [version, refused] of [
    ["1.1.0", true],
    ["1.1.0-beta.2", false],
    ["0.1.0", false]
  ]) {
    const release = { version, info: { ...info, name: `Formicand-${version}-win-x64-code.cab` } };
    await assert.rejects(
      prepare({ ...release, fetchImpl: async () => new Response(body) }),
      (error) => /缺少发布者/.test(error.message) === refused,
      version
    );
  }
});

test("Windows update restores a previous pointer after a discarded candidate and suppresses its retry", async (t) => {
  const { base, key, id, version, prepare } = await installation(t);
  const original = {
    version: "1.0.0",
    baseVersion: "0.9.0",
    formicandCode: { id: "f".repeat(32) }
  };
  await writeFile(join(base, "package.json"), JSON.stringify({ version: original.baseVersion }));
  const file = join(base, ".versions", key + ".json");
  await writeFile(file, JSON.stringify(original));
  assert.throws(() => state.activate(base, key, id, version, "0.9.0"), /版本已变化/);
  const undo = state.activate(base, key, id, version, original.version);
  assert.equal(
    state.readManifest(base, state.profileKey(join(base, "other-profile"))).version,
    original.baseVersion
  );
  const manifest = JSON.parse(await readFile(file));
  assert.equal(manifest.version, version);
  assert.deepEqual(manifest.formicandCode.previous, {
    version: original.version,
    id: original.formicandCode.id
  });
  undo();
  assert.deepEqual(JSON.parse(await readFile(file)), original);
  assert.deepEqual(await prepare(), { failed: true });
  assert.throws(() => state.codeRoot(base, "../app"));
});

test("rollback revokes only its own pending start and identifies a crashed trial backend", async (t) => {
  const { base } = await installation(t);
  const env = { FORMICAND_HOME: base },
    paths = backendPaths(base);
  await mkdir(paths.runtimeDir, { recursive: true });
  const token = "fixture claim",
    digest = createHash("sha256").update(token).digest("hex");
  await writeBackendStarting(paths, {
    version: 1,
    token,
    pid: process.pid,
    startedAt: new Date().toISOString()
  });
  assert.equal(await reclaimTrialStartup(env, "b".repeat(64)), undefined);
  assert.equal((await readBackendStarting(paths)).value.token, token);
  assert.equal(await reclaimTrialStartup(env, digest), undefined);
  assert.equal((await readBackendStarting(paths)).exists, false);
  const time = new Date().toISOString();
  await writeBackendInstance(paths, {
    version: 1,
    backendId: "fixture",
    createdAt: time,
    startedAt: time,
    pid: 2147483647,
    port: 12345,
    url: "http://127.0.0.1:12345",
    token: "fixture token",
    claimDigest: digest
  });
  assert.equal(await reclaimTrialStartup(env, "b".repeat(64)), undefined);
  assert.equal((await reclaimTrialStartup(env, digest)).state, "stale");
});
