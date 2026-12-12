import { deferCleanup } from "./fixtures/cleanup.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { ProjectDataRuntime } from "../dist/src/workspace/project-data-service.js";
import { SqliteDatabase } from "../dist/src/storage/project-data/sqlite-database.js";

/**
 * The ledger tidy: the program counts merged developments and hands Main the
 * whole catalog to compare, Main folds a true duplicate into the feature that stays, and the
 * folded requirement is deleted once everything it held has moved.
 */

const feature = (requirementId, title, summary, extra = {}) => ({
  requirementId,
  kind: "feature",
  status: "active",
  title,
  description: "",
  aliases: [],
  summary,
  history: [],
  ...extra
});

async function openLedger(t, root) {
  const runtime = new ProjectDataRuntime({
    config: { sqlite: { path: join(root, "project-data.sqlite") } },
    env: {},
    configPath: join(root, "config.json"),
    dataRoot: root
  });
  const service = await runtime.service();
  return { runtime, service };
}

async function ledger(t) {
  const root = await mkdtemp(join(tmpdir(), "formicand-tidy-"));
  deferCleanup(t, () => rm(root, { recursive: true, force: true }));
  const { runtime, service } = await openLedger(t, root);
  deferCleanup(t, () => runtime.close());
  const project = await service.ensureProject({
    projectId: "project_tidy",
    projectName: "待办",
    projectDirectory: root,
    backendId: "backend_local"
  });
  return { service, projectId: project.projectId, root, runtime };
}

const develop = (service, projectId, requirementId) =>
  service.createDevelopment(projectId, {
    requirementId,
    goal: "做这次改动",
    completionCriteria: ["测试通过"],
    baseline: { branch: "main", commit: "0".repeat(40) }
  });

/** Write merged deliveries straight into the file, as merges through the queue would. */
async function recordMerges(root, projectId, developmentId, requirementId, times, recordedAt) {
  const database = await SqliteDatabase.open(join(root, "project-data.sqlite"));
  for (const [index, at] of times.entries())
    await database.execute(
      `INSERT INTO project_data_deliveries
         (project_id, delivery_id, development_id, requirement_id, merge_id, candidate_commit, merged_commit,
          target_branch, merged_at, state, attempts, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'main', ?, 'synced', 1, ?, ?)`,
      [
        projectId,
        `delivery_${at}_${index}`,
        developmentId,
        requirementId,
        `merge_${at}_${index}`,
        "1".repeat(40),
        "2".repeat(40),
        at,
        recordedAt ?? at,
        recordedAt ?? at
      ]
    );
  // Each delivery writes one history line naming its development.
  for (const [index, at] of times.entries())
    await database.execute(
      `INSERT INTO project_data_requirement_history
         (project_id, requirement_id, entry_id, day, text, development_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        projectId,
        requirementId,
        `entry_${index}`,
        at.slice(0, 10),
        `第 ${index + 1} 次改动`,
        developmentId,
        recordedAt ?? at
      ]
    );
  await database.close();
}

test("the tidy counts developments merged since the last one and lists the whole catalog", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-tidy-count-"));
  deferCleanup(t, () => rm(root, { recursive: true, force: true }));
  const first = await openLedger(t, root);
  const project = await first.service.ensureProject({
    projectId: "project_tidy",
    projectName: "待办",
    projectDirectory: root,
    backendId: "backend_local"
  });
  const exported = await first.service.createRequirement(project.projectId, {
    title: "导出",
    description: "把条目导出成 CSV。"
  });
  const development = await develop(first.service, project.projectId, exported.requirementId);
  assert.equal((await first.service.tidyLedger(project.projectId)).merged, 0);
  await first.runtime.close();
  await recordMerges(root, project.projectId, development.developmentId, exported.requirementId, [
    "2026-01-01T00:00:00.000Z",
    "2026-01-02T00:00:00.000Z"
  ]);

  const again = await openLedger(t, root);
  deferCleanup(t, () => again.runtime.close());
  const read = await again.service.tidyLedger(project.projectId);
  assert.equal(read.merged, 2);
  assert.equal(read.tidiedAt, undefined);
  assert.deepEqual(read.catalog.map((entry) => [entry.kind, entry.title, entry.description]).sort(), [
    ["feature", "导出", "把条目导出成 CSV。"],
    ["misc", "杂项", "与任何功能都无关的零碎改动，比如改错别字、调一个配置、改版本号。"]
  ]);
  assert.deepEqual(
    read.changes.map((change) => [change.title, change.history]),
    [
      ["导出", "第 1 次改动"],
      ["导出", "第 2 次改动"]
    ]
  );
  await assert.rejects(again.service.finishLedgerTidy(project.projectId, undefined, read.readAt), {
    code: "documents_verdict_missing"
  });
  await assert.rejects(again.service.finishLedgerTidy(project.projectId, { unchanged: "x" }), {
    code: "invalid_project_data"
  });
  const misc = read.catalog.find((entry) => entry.kind === "misc");
  const updated = await again.service.finishLedgerTidy(
    project.projectId,
    { update: [{ path: "README.md", reason: "导出命令改了参数" }] },
    read.readAt
  );
  assert.match(
    updated.next,
    new RegExp(`misc requirement ${misc.requirementId}[^]*README\\.md \\(导出命令改了参数\\)`)
  );
  // A read is answered once: the mark is already there.
  await assert.rejects(again.service.finishLedgerTidy(project.projectId, { unchanged: "x" }, read.readAt), {
    code: "tidy_stale"
  });
  const second = await again.service.tidyLedger(project.projectId);
  const { tidiedAt, next } = await again.service.finishLedgerTidy(
    project.projectId,
    { unchanged: "两次只改了内部实现" },
    second.readAt
  );
  assert.equal(next, undefined);
  assert.equal(tidiedAt, new Date(tidiedAt).toISOString());
  const after = await again.service.tidyLedger(project.projectId);
  assert.equal(after.tidiedAt, tidiedAt);
  assert.equal(after.merged, 0);
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

test("a merge that lands while Main tidies counts toward the next tidy, whoever else reads", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-tidy-race-"));
  deferCleanup(t, () => rm(root, { recursive: true, force: true }));
  const first = await openLedger(t, root);
  const project = await first.service.ensureProject({
    projectId: "project_tidy",
    projectName: "待办",
    projectDirectory: root,
    backendId: "backend_local"
  });
  const exported = await first.service.createRequirement(project.projectId, { title: "导出" });
  const development = await develop(first.service, project.projectId, exported.requirementId);
  const read = await first.service.tidyLedger(project.projectId);
  assert.equal(read.merged, 0);
  await first.runtime.close();
  // Landed after the read, before the verdict.
  await tick();
  await recordMerges(root, project.projectId, development.developmentId, exported.requirementId, [
    new Date().toISOString()
  ]);
  await tick();

  const again = await openLedger(t, root);
  deferCleanup(t, () => again.runtime.close());
  // A second read (another tidy, or a result's next counting merges) moves nothing.
  const other = await again.service.tidyLedger(project.projectId);
  assert.equal(other.merged, 1);
  await again.service.finishLedgerTidy(project.projectId, { unchanged: "读到时没有合入" }, read.readAt);
  const next = await again.service.tidyLedger(project.projectId);
  assert.equal(next.merged, 1);
  assert.deepEqual(
    next.changes.map((change) => change.history),
    ["第 1 次改动"]
  );
});

test("a delivery recorded late counts after the mark, whenever it merged", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-tidy-late-"));
  deferCleanup(t, () => rm(root, { recursive: true, force: true }));
  const first = await openLedger(t, root);
  const project = await first.service.ensureProject({
    projectId: "project_tidy",
    projectName: "待办",
    projectDirectory: root,
    backendId: "backend_local"
  });
  const exported = await first.service.createRequirement(project.projectId, { title: "导出" });
  const development = await develop(first.service, project.projectId, exported.requirementId);
  const read = await first.service.tidyLedger(project.projectId);
  await first.service.finishLedgerTidy(project.projectId, { unchanged: "还没有合入" }, read.readAt);
  await first.runtime.close();
  await tick();
  // Two merges from before the mark, replayed only now.
  await recordMerges(
    root,
    project.projectId,
    development.developmentId,
    exported.requirementId,
    ["2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z"],
    new Date().toISOString()
  );
  await tick();

  const again = await openLedger(t, root);
  deferCleanup(t, () => again.runtime.close());
  const next = await again.service.tidyLedger(project.projectId);
  assert.equal(next.merged, 2);
  assert.equal(next.changes.length, 2);
});

test("merging moves everything to the feature that stays and deletes the duplicate", async (t) => {
  const { service, projectId } = await ledger(t);
  const into = await service.createRequirement(projectId, {
    title: "导出给财务的 CSV",
    summary: "export 输出 CSV。",
    aliases: ["导出"]
  });
  const from = await service.createRequirement(projectId, {
    title: "CSV 列",
    summary: "表头行固定在第一行。",
    aliases: ["导出", "表头"],
    references: [{ kind: "task", value: "task_1" }]
  });
  const fromWithHistory = await service.updateRequirement(projectId, from.requirementId, {
    expectedRevision: from.revision,
    history: "把表头行固定下来"
  });
  const development = await develop(service, projectId, from.requirementId);

  // Both busy: each requirement keeps one active development, so this waits.
  const busy = await develop(service, projectId, into.requirementId);
  await assert.rejects(
    service.mergeRequirements(projectId, {
      from: from.requirementId,
      into: into.requirementId,
      expectedRevision: into.revision,
      fromRevision: fromWithHistory.revision,
      summary: "x"
    }),
    { code: "requirement_merge_busy" }
  );
  // It merges, which frees the slot. (Withdrawing would retire a feature that never merged.)
  await service.transaction((repository) =>
    repository.transaction.execute(
      "UPDATE project_data_developments SET status = 'merged' WHERE development_id = ?",
      [busy.developmentId]
    )
  );
  // A stale revision of either side, or a missing summary, is refused: a merge
  // written from the duplicate's old text would drop what changed since.
  await assert.rejects(
    service.mergeRequirements(projectId, {
      from: from.requirementId,
      into: into.requirementId,
      expectedRevision: into.revision,
      fromRevision: from.revision,
      summary: "x"
    }),
    { code: "revision_conflict" }
  );
  await assert.rejects(
    service.mergeRequirements(projectId, {
      from: from.requirementId,
      into: into.requirementId,
      expectedRevision: into.revision + 1,
      fromRevision: fromWithHistory.revision,
      summary: "x"
    }),
    { code: "revision_conflict" }
  );
  await assert.rejects(
    service.mergeRequirements(projectId, {
      from: from.requirementId,
      into: into.requirementId,
      expectedRevision: into.revision,
      fromRevision: fromWithHistory.revision
    }),
    { code: "invalid_project_data" }
  );
  const misc = (await service.queryRequirements(projectId)).find((entry) => entry.kind === "misc");
  await assert.rejects(
    service.updateRequirement(projectId, misc.requirementId, {
      expectedRevision: misc.revision,
      description: "改掉杂项的描述"
    }),
    { code: "requirement_misc_fixed" }
  );
  await assert.rejects(
    service.mergeRequirements(projectId, {
      from: misc.requirementId,
      into: into.requirementId,
      expectedRevision: into.revision,
      fromRevision: misc.revision,
      summary: "x"
    }),
    { code: "requirement_misc_fixed" }
  );

  const merged = await service.mergeRequirements(projectId, {
    from: from.requirementId,
    into: into.requirementId,
    expectedRevision: into.revision,
    fromRevision: fromWithHistory.revision,
    summary: "export 输出 CSV。表头行固定在第一行。",
    taskId: "task_main"
  });
  assert.equal(merged.summary, "export 输出 CSV。表头行固定在第一行。");
  assert.equal(merged.revision, into.revision + 1);
  assert.equal(merged.revisions.at(-1).note, `并入 ${from.requirementId}`);
  // The duplicate's title joins its aliases; a name both had is kept once.
  assert.deepEqual(merged.aliases.map((alias) => alias.alias).sort(), ["CSV 列", "导出", "表头"].sort());
  assert.deepEqual(
    merged.history.map((entry) => entry.text),
    [fromWithHistory.history[0].text, "合并了重复的需求「CSV 列」"]
  );
  assert.ok(merged.references.some((reference) => reference.value === "task_1"));
  assert.equal(
    (await service.getDevelopment(projectId, development.developmentId)).requirementId,
    into.requirementId
  );
  await assert.rejects(service.getRequirement(projectId, from.requirementId), { code: "not_found" });
  assert.equal(
    (await service.queryRequirements(projectId)).some((entry) => entry.requirementId === from.requirementId),
    false
  );
});

// Reconstruct the version 16 columns before applying each older fixture's own changes.
async function restoreVersion16(database) {
  await database.execute("ALTER TABLE project_data_development_merges DROP COLUMN changed_paths");
  const schema = JSON.parse(
    await readFile(new URL("./fixtures/project-data-schema-v16.json", import.meta.url))
  );
  await database.execute(
    schema.find((sql) => sql.startsWith("CREATE TABLE IF NOT EXISTS project_data_development_tickets "))
  );
  await database.execute("ALTER TABLE project_data_developments DROP COLUMN unintegrated_workspaces");
  await database.execute(
    "ALTER TABLE project_data_developments ADD COLUMN route TEXT NOT NULL DEFAULT 'quick'"
  );
  await database.execute("ALTER TABLE project_data_development_reviews DROP COLUMN protected_paths");
  for (const name of ["kind", "mapping", "author", "reworks"])
    await database.execute(`ALTER TABLE project_data_development_reviews ADD COLUMN ${name} TEXT`);
}
test("a version 9 ledger gains the tidy mark and each requirement a description", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-tidy-v9-"));
  deferCleanup(t, () => rm(root, { recursive: true, force: true }));
  const first = await openLedger(t, root);
  const project = await first.service.ensureProject({
    projectId: "project_v9",
    projectName: "旧项目",
    projectDirectory: root,
    backendId: "backend_local"
  });
  const exported = await first.service.createRequirement(project.projectId, {
    title: "导出",
    summary: "export 输出 CSV。列只能往后加。"
  });
  await first.runtime.close();

  // Put the file back to version 9: no tidy mark, recorded at 9.
  const database = await SqliteDatabase.open(join(root, "project-data.sqlite"));
  await restoreVersion16(database);
  await database.execute("ALTER TABLE project_data_projects DROP COLUMN ledger_tidied_at");
  for (const table of ["project_data_requirements", "project_data_requirement_revisions"])
    await database.execute(`ALTER TABLE ${table} DROP COLUMN description`);
  await database.execute("ALTER TABLE project_data_development_reviews DROP COLUMN mapping");
  await database.execute("ALTER TABLE project_data_projects DROP COLUMN ledger_clock");
  // Without version 16's development pause columns and open index.
  await database.execute("DROP INDEX project_data_developments_open");
  await database.execute("ALTER TABLE project_data_developments DROP COLUMN status_reason");
  await database.execute("ALTER TABLE project_data_developments DROP COLUMN continues_development_id");
  await database.execute("DELETE FROM project_data_migrations");
  await database.execute("INSERT INTO project_data_migrations (version, applied_at) VALUES (9, ?)", [
    new Date().toISOString()
  ]);
  await database.close();

  const again = await openLedger(t, root);
  deferCleanup(t, () => again.runtime.close());
  assert.equal(again.service.description.schemaVersion, 18);
  // A version 9 requirement takes its summary's first sentence as its description.
  const upgraded = await again.service.getRequirement(project.projectId, exported.requirementId);
  assert.equal(upgraded.description, "export 输出 CSV。");
  assert.equal(upgraded.revisions[0].description, "export 输出 CSV。");
  // Never tidied: every merge so far counts toward the first tidy.
  assert.equal((await again.service.tidyLedger(project.projectId)).tidiedAt, undefined);
});

test("a version 12 ledger drops the per-project tidy read time", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-tidy-v12-"));
  deferCleanup(t, () => rm(root, { recursive: true, force: true }));
  const first = await openLedger(t, root);
  const project = await first.service.ensureProject({
    projectId: "project_v12",
    projectName: "旧项目",
    projectDirectory: root,
    backendId: "backend_local"
  });
  await first.runtime.close();

  const database = await SqliteDatabase.open(join(root, "project-data.sqlite"));
  await restoreVersion16(database);
  await database.execute("ALTER TABLE project_data_projects ADD COLUMN ledger_tidy_read_at TEXT");
  await database.execute("ALTER TABLE project_data_projects DROP COLUMN ledger_clock");
  // Without version 16's development pause columns and open index.
  await database.execute("DROP INDEX project_data_developments_open");
  await database.execute("ALTER TABLE project_data_developments DROP COLUMN status_reason");
  await database.execute("ALTER TABLE project_data_developments DROP COLUMN continues_development_id");
  await database.execute("DELETE FROM project_data_migrations");
  await database.execute("INSERT INTO project_data_migrations (version, applied_at) VALUES (12, ?)", [
    new Date().toISOString()
  ]);
  await database.close();

  const again = await openLedger(t, root);
  deferCleanup(t, () => again.runtime.close());
  assert.equal(again.service.description.schemaVersion, 18);
  const reopened = await SqliteDatabase.open(join(root, "project-data.sqlite"));
  const columns = await reopened.query("PRAGMA table_info(project_data_projects)");
  await reopened.close();
  assert.equal(
    columns.some((column) => column.name === "ledger_tidy_read_at"),
    false
  );
  const read = await again.service.tidyLedger(project.projectId);
  assert.ok(
    (await again.service.finishLedgerTidy(project.projectId, { unchanged: "x" }, read.readAt)).tidiedAt
  );
});

for (const completed of [false, true])
  test(`v13 migration preserves same-millisecond deliveries from a ${completed ? "completed" : "pending"} tidy`, async (t) => {
    const { root, service, projectId } = await ledger(t);
    const requirement = await service.createRequirement(projectId, { title: "导出" });
    const development = await develop(service, projectId, requirement.requirementId);
    const at = "2026-01-02T00:00:00.000Z";
    await recordMerges(root, projectId, development.developmentId, requirement.requirementId, [at, at]);
    const database = await SqliteDatabase.open(join(root, "project-data.sqlite"));
    await restoreVersion16(database);
    await database.execute("ALTER TABLE project_data_projects DROP COLUMN ledger_clock");
    await database.execute("UPDATE project_data_projects SET ledger_tidied_at = ? WHERE project_id = ?", [
      completed ? at : null,
      projectId
    ]);
    // Back to version 15's developments table before claiming that version.
    await database.execute("DROP INDEX project_data_developments_open");
    await database.execute("ALTER TABLE project_data_developments DROP COLUMN status_reason");
    await database.execute("ALTER TABLE project_data_developments DROP COLUMN continues_development_id");
    await database.execute("UPDATE project_data_migrations SET version = 13 WHERE version = 18");
    await database.close();

    const upgraded = await openLedger(t, root);
    deferCleanup(t, () => upgraded.runtime.close());
    await assert.rejects(upgraded.service.finishLedgerTidy(projectId, { unchanged: "旧版未见交付" }, at), {
      code: "invalid_project_data"
    });
    const read = await upgraded.service.tidyLedger(projectId);
    assert.equal(read.merged, 2);
    assert.equal(read.changes.length, 2);
    await upgraded.service.finishLedgerTidy(projectId, { unchanged: "已核对" }, read.readAt);
    assert.equal((await upgraded.service.tidyLedger(projectId)).merged, 0);
  });
