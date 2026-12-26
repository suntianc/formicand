import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DeliveryOutbox } from "../dist/src/workspace/delivery-outbox.js";

const intent = {
  projectId: "project_a",
  mergeId: "merge_1",
  developmentId: "development_1",
  requirementId: "requirement_1",
  candidateCommit: "a".repeat(40),
  mergedCommit: "b".repeat(40),
  targetBranch: "main",
  mergedAt: "2026-12-03T00:00:00.000Z",
  publishedAt: "2026-12-03T00:00:00.000Z"
};

test(
  "a damaged outbox file is set aside and reported, and an unreadable folder is not taken as empty",
  // A mode-000 folder stays readable on Windows and for root.
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "formicand-outbox-"));
    t.after(async () => {
      await chmod(join(root, "outbox"), 0o700).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    });
    const folder = join(root, "outbox");
    const outbox = new DeliveryOutbox(folder);
    assert.deepEqual(await outbox.projects(), []);

    await outbox.put(intent);
    await outbox.put({ ...intent, projectId: "project_b" });
    const file = `${createHash("sha256").update("project_a").digest("hex").slice(0, 32)}.json`;
    await writeFile(join(folder, file), "{ not json");
    await writeFile(join(folder, "stray.json"), "null");
    assert.deepEqual(await outbox.projects(), ["project_b"], "discovery skips damaged files");

    const logged = [];
    t.mock.method(console, "error", (message) => logged.push(message));
    assert.deepEqual(await outbox.list("project_a"), []);
    assert.match(logged.join("\n"), /交付待同步记录已损坏，已另存为 .*\.corrupt-/);
    assert.ok((await readdir(folder)).some((name) => name.startsWith(`${file}.corrupt-`)));
    assert.equal((await outbox.list("project_b")).length, 1);

    await chmod(folder, 0o000);
    await assert.rejects(outbox.projects(), { code: "EACCES" });
  }
);

test("a project whose deliveries all synced is no longer reported as pending", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-outbox-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outbox = new DeliveryOutbox(root);
  await outbox.put(intent);
  await outbox.put({ ...intent, projectId: "project_b" });
  assert.deepEqual((await outbox.projects()).sort(), ["project_a", "project_b"]);

  await outbox.remove("project_a", intent.mergeId);
  assert.deepEqual(await outbox.projects(), ["project_b"], "the empty marker has nothing to resume");

  await outbox.put({ ...intent, mergeId: "merge_2" });
  assert.deepEqual((await outbox.projects()).sort(), ["project_a", "project_b"]);
});
