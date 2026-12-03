import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "formicand-workspace-layout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, store: new LocalWorkspaceStore(root) };
}

test("a new Task creates Main's advertised scratch directory before the first model request", async (t) => {
  const { root, store } = await fixture(t);
  await store.createTask("task", { goal: "prepare a presentation" });
  assert.equal((await stat(join(root, "task", "agents", "main", "work"))).isDirectory(), true);
});

test("an update cannot recreate a Task directory removed while its record is still listed", async (t) => {
  const { root, store } = await fixture(t);
  for (const [taskId, change] of [
    ["metadata", () => store.updateTask("metadata", { title: "new title" })],
    ["status", () => store.transitionTask("status", "running", { runId: "run" })]
  ]) {
    await store.createTask(taskId);
    // A deletion removes the directory before the record.
    await rm(join(root, taskId), { recursive: true });
    await assert.rejects(change, { code: "ENOENT" });
    assert.equal((await store.readTask(taskId)).version, 1);
    await assert.rejects(stat(join(root, taskId)), { code: "ENOENT" });
  }
});

test("starting an existing Task keeps its saved state and does not reopen its layout", async (t) => {
  const { root, store } = await fixture(t);
  await store.createTask("task", { goal: "keep the original goal" });
  const taskRoot = join(root, "task");
  const history = join(taskRoot, "agents", "main", "context", "messages.json");
  const artifact = join(taskRoot, "artifacts", "result.txt");
  await writeFile(history, "SAVED_HISTORY");
  await writeFile(artifact, "SAVED_ARTIFACT");
  await store.createRun("task", "resumed-run");
  assert.equal((await store.readTask("task")).goal, "keep the original goal");
  assert.equal(await readFile(history, "utf8"), "SAVED_HISTORY");
  assert.equal(await readFile(artifact, "utf8"), "SAVED_ARTIFACT");
  await writeFile(join(taskRoot, "agents", "main", "work", "draft.txt"), "SAVED_DRAFT");
  await store.createTask("task");
  assert.equal(await readFile(join(taskRoot, "agents", "main", "work", "draft.txt"), "utf8"), "SAVED_DRAFT");
});
