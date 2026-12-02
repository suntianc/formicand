import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SqliteDatabase } from "../dist/src/storage/project-data/sqlite-database.js";

test("a foreign SQLite writer can release the lock while a queued transaction waits", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-lock-wait-"));
  const path = join(root, "db");
  const db = await SqliteDatabase.open(path);
  const other = new DatabaseSync(path);
  t.after(async () => {
    other.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  });
  await db.execute("CREATE TABLE entries (id INTEGER)");
  other.exec("BEGIN IMMEDIATE");
  const release = delay(30).then(() => other.exec("COMMIT"));
  const rollback = db.transaction(async (tx) => {
    await tx.execute("INSERT INTO entries VALUES (1)");
    throw new Error("cancel transaction");
  });
  const rows = db.query("SELECT id FROM entries");
  await assert.rejects(rollback, /cancel transaction/);
  assert.deepEqual(await rows, []);
  await release;
});
