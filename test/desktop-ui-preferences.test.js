import { assertPrivateFile } from "./fixtures/private-file.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { createUiPreferenceStore, isPreferenceKey } = createRequire(import.meta.url)(
  "../desktop/ui-preferences.cjs"
);

test("remembered choices are kept privately with the origin that wrote them", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-ui-preferences-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createUiPreferenceStore(root);
  await store.load();
  assert.deepEqual(store.snapshot(), { entries: {}, origin: undefined, persisted: false });
  const entries = {
    "formicand.model.level-by-task": JSON.stringify({ "task-1": "high" }),
    "formicand.time-format": "24h"
  };
  await store.save(entries, "http://127.0.0.1:5000");
  await assertPrivateFile(join(root, "ui-preferences.json"));
  const reopened = createUiPreferenceStore(root);
  await reopened.load();
  assert.deepEqual(reopened.snapshot(), { entries, origin: "http://127.0.0.1:5000", persisted: true });
});

test("drafts and foreign keys are refused, and a damaged file is set aside", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-ui-preferences-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(isPreferenceKey("formicand.composer.v1:new"), false);
  assert.equal(isPreferenceKey("formicand.human.v1:x"), false);
  assert.equal(isPreferenceKey("other"), false);
  assert.equal(isPreferenceKey("formicand.collapsed-projects.v1"), true);
  const store = createUiPreferenceStore(root);
  await store.load();
  await assert.rejects(store.save({ "formicand.composer.v1:new": "{}" }, "o"), /格式/);
  await assert.rejects(store.save({ "formicand.x": 1 }, "o"), /格式/);
  await writeFile(join(root, "ui-preferences.json"), "{broken");
  const damaged = createUiPreferenceStore(root);
  await damaged.load();
  assert.equal(damaged.snapshot().persisted, false);
  const kept = (await readdir(root)).find((name) => name.startsWith("ui-preferences.json.invalid-"));
  assert.equal(await readFile(join(root, kept), "utf8"), "{broken");
});

test("a preference file that cannot be read stays in place instead of being set aside", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-ui-preferences-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "ui-preferences.json"));
  const store = createUiPreferenceStore(root);
  await store.load();
  assert.deepEqual(store.snapshot(), { entries: {}, origin: undefined, persisted: false, blocked: true });
  assert.deepEqual(await readdir(root), ["ui-preferences.json"]);
});

test(
  "a preference file that cannot be read is not overwritten by later saves",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "formicand-ui-preferences-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const file = join(root, "ui-preferences.json");
    await writeFile(file, "kept");
    await chmod(file, 0o000);
    const store = createUiPreferenceStore(root);
    await store.load();
    await assert.rejects(store.save({ "formicand.time-format": "24h" }, "o"), /无法读取/);
    await chmod(file, 0o600);
    assert.equal(await readFile(file, "utf8"), "kept");
  }
);
