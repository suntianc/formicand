import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ComputerConsent } from "../dist/src/dashboard/computer-consent.js";
import { ComputerUse } from "../dist/src/gui/computer-use.js";
import { createComputerHostRequest } from "../dist/src/dashboard/computer-host-service.js";

test("a verified grant restores only its backend, persists takeover, and stays revoked after restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "formicand-consent-")),
    file = join(root, "window-consent.json");
  let proof = "a".repeat(64),
    key,
    keyState = "absent",
    locked = false;
  const native = async (action, _id, p) => {
    if (action === "commit" && p === proof) {
      key = proof;
      keyState = "active";
    }
    if (action === "pause" && p === key) {
      if (locked) throw Error("locked");
      keyState = "paused";
    }
    if (action === "forget" && p === key) {
      key = undefined;
      keyState = "absent";
    }
    return p === key ? keyState : "absent";
  };
  const boot = async (id = "backend-A") => {
    const driver = { status: async () => ({ windows: [] }) };
    const computer = new ComputerUse(driver);
    const grant = new ComputerConsent(file, id, native, computer, () => proof);
    await grant.restore();
    const apply = createComputerHostRequest(computer, () => driver);
    return { access: () => computer.access(), call: (input) => grant.request(input, apply) };
  };
  try {
    await writeFile(
      join(root, "computer-policy.json"),
      JSON.stringify({ version: 1, policy: { enabled: true, mode: "control" } })
    );
    let host = await boot();
    assert.equal(host.access().policy.enabled, false);
    await host.call({ operation: "policy", enabled: true, mode: "control" });
    assert.equal((await boot("backend-B")).access().policy.enabled, false);
    host = await boot();
    assert.equal(host.access().policy.enabled, true);
    locked = true;
    await assert.rejects(host.call({ operation: "pause" }), /locked/);
    locked = false;
    host = await boot();
    assert.equal(host.access().paused, true);
    proof = "b".repeat(64);
    await host.call({ operation: "resume-policy" });
    host = await boot();
    assert.equal(host.access().paused, false);
    assert.equal(host.access().policy.enabled, true);
    await host.call({ operation: "policy", enabled: false, mode: "control" });
    assert.equal((await boot()).access().policy.enabled, false);
    await writeFile(file, JSON.stringify({ version: 1, backendId: "backend-A", receipt: proof }));
    assert.equal((await boot()).access().policy.enabled, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy grants require one local confirmation and new grants survive backend restarts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-consent-upgrade-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "window-consent.json");
  await writeFile(file, JSON.stringify({ version: 1, backendId: "mac", receipt: "a".repeat(64) }));
  const calls = [];
  const proof = "b".repeat(64);
  let locked = false;
  const native = async (action, _id, candidate) => {
    calls.push(action);
    if (locked) throw Error("keychain unavailable");
    return candidate === proof ? "active" : "absent";
  };
  function boot() {
    const computer = new ComputerUse({ status: async () => ({ windows: [] }) });
    const consent = new ComputerConsent(file, "mac", native, computer, () => proof);
    const run = createComputerHostRequest(computer, () => ({}));
    return {
      consent,
      retry: () => consent.request({ operation: "retry-consent" }, run),
      access: () => consent.request({ operation: "access" }, run),
      enable: () => consent.request({ operation: "resume-policy" }, run)
    };
  }
  let instance = boot();
  await instance.consent.restore();
  assert.equal((await instance.access()).policy.enabled, false);
  assert.equal((await instance.access()).consentRestoreIssue, "upgrade_required");
  assert.deepEqual(calls, []);
  await instance.enable();
  for (let i = 0; i < 2; i++) {
    instance = boot();
    await instance.consent.restore();
    assert.equal((await instance.access()).policy.enabled, true);
  }
  assert.deepEqual(calls, ["commit", "check", "check"]);
  locked = true;
  instance = boot();
  await assert.rejects(instance.consent.restore(), /keychain unavailable/);
  assert.equal((await instance.access()).policy.enabled, false);
  assert.equal((await instance.access()).consentRestoreIssue, "keychain_unavailable");
  locked = false;
  await instance.retry();
  assert.equal((await instance.access()).policy.enabled, true);
});

for (const disable of [true, false])
  test("a disk failure still " + (disable ? "revokes" : "pauses") + " the Keychain grant", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "consent-io-"));
    t.after(() => rm(root, { force: true, recursive: true }));
    const directory = join(root, "data"),
      backup = join(root, "backup"),
      file = join(directory, "grant.json");
    const receipt = "c".repeat(64);
    let state = "active";
    const native = async (action) => {
      if (action === "forget") state = "absent";
      if (action === "pause") state = "paused";
      return state;
    };
    const boot = async () => {
      const computer = new ComputerUse({});
      const consent = new ComputerConsent(file, "local", native, computer, () => receipt);
      await consent.restore();
      return { computer, consent };
    };
    await mkdir(directory);
    await writeFile(file, JSON.stringify({ version: 2, backendId: "local", receipt }));
    const { computer, consent } = await boot();
    await rename(directory, backup);
    await writeFile(directory, "busy");
    const apply = createComputerHostRequest(computer, () => ({}));
    await assert.rejects(
      consent.request(
        disable ? { operation: "policy", enabled: false, mode: "control" } : { operation: "pause" },
        apply
      )
    );
    await rm(directory);
    await rename(backup, directory);
    const restored = (await boot()).computer.access();
    assert.equal(disable ? restored.policy.enabled : restored.paused, !disable);
  });

for (const disable of [true, false]) {
  for (const retryFirst of [true, false]) {
    test(
      "racing consent retry and " + (disable ? "disable" : "pause") + ", retry first=" + retryFirst,
      async (t) => {
        const root = await mkdtemp(join(tmpdir(), "consent-race-"));
        t.after(() => rm(root, { force: true, recursive: true }));
        const file = join(root, "consent.json"),
          receipt = "e".repeat(64);
        await writeFile(file, JSON.stringify({ version: 2, backendId: "local", receipt }));
        let state = "active",
          locked = true;
        const native = async (action) => {
          if (locked) throw Error("locked");
          if (action === "forget") state = "absent";
          if (action === "pause") state = "paused";
          return state;
        };
        const computer = new ComputerUse({});
        const grant = new ComputerConsent(file, "local", native, computer, () => receipt);
        const run = createComputerHostRequest(computer, () => ({}));
        await assert.rejects(grant.restore(), /locked/);
        locked = false;
        const retry = () => grant.request({ operation: "retry-consent" }, run);
        const restrict = () =>
          grant.request(
            disable ? { operation: "policy", enabled: false, mode: "control" } : { operation: "pause" },
            run
          );
        await Promise.all(retryFirst ? [retry(), restrict()] : [restrict(), retry()]);
        const live = computer.access();
        assert.ok(!live.policy.enabled || live.paused);
        assert.equal(state, disable ? "absent" : "paused");
      }
    );
  }
}
