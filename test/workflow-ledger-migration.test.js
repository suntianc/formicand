import { deferCleanup } from "./fixtures/cleanup.mjs";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { before, after, test } from "node:test";
import pg from "pg";
import { PROJECT_DATA_ENGINES, startPostgresProjectDatabase } from "./p3-storage-fixture.mjs";
import { ProjectDataRuntime } from "../dist/src/workspace/project-data-service.js";
import { SqliteDatabase } from "../dist/src/storage/project-data/sqlite-database.js";
import { PostgresDatabase } from "../dist/src/storage/project-data/postgres-database.js";
let postgres;

before(
  async () => {
    postgres = await startPostgresProjectDatabase();
  },
  { timeout: 180_000 }
);

after(async () => {
  await postgres?.stop();
});

const at = "2026-03-01T08:00:00.000Z";
const later = "2026-03-02T08:00:00.000Z";
const project = "project_migrated";
async function seedVersion16(database) {
  const schema = JSON.parse(
    await readFile(new URL("./fixtures/project-data-schema-v16.json", import.meta.url))
  );
  await database.execute(
    "CREATE TABLE project_data_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)"
  );
  for (const statement of schema) await database.execute(statement);
  await database.execute("INSERT INTO project_data_migrations (version, applied_at) VALUES (16, ?)", [at]);
  const insert = (table, row) =>
    database.execute(
      `INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row)
        .map(() => "?")
        .join(", ")})`,
      Object.values(row)
    );

  const stamp = { created_at: at, updated_at: at };
  const key = { project_id: project, requirement_id: "feature" };
  const commit = "a".repeat(40);
  const merged = "c".repeat(40);
  const fields = {
    ...key,
    title: "导出",
    summary: "导出 CSV",
    description: "表格导出",
    source_kind: "internal",
    status: "active",
    revision: 1
  };
  await insert("project_data_projects", { project_id: project, project_name: "项目", ...stamp });
  await insert("project_data_requirements", { ...fields, kind: "feature", ...stamp });
  await insert("project_data_requirement_revisions", { ...fields, created_at: at });
  await insert("project_data_requirement_aliases", { ...key, alias: "下载", created_at: at });
  await insert("project_data_requirement_history", {
    ...key,
    entry_id: "history",
    day: at.slice(0, 10),
    text: "支持 CSV",
    development_id: "done",
    created_at: at
  });
  await insert("project_data_references", {
    ...key,
    reference_id: "ref",
    kind: "document",
    value: "guide.md",
    created_at: at
  });
  await insert("project_data_board_entries", {
    ...key,
    board_id: "card",
    title: "导出",
    content: "表格",
    source_kind: "internal",
    entry_kind: "requirement",
    state: "pending_release",
    revision: 1,
    backend_id: "backend",
    publish_request_id: "publish",
    ...stamp
  });
  for (const [development_id, status] of [
    ["open", "active"],
    ["done", "merged"]
  ])
    await insert("project_data_developments", {
      ...key,
      development_id,
      goal: "改进导出",
      completion_criteria: '["生成文件"]',
      route: "full",
      status,
      revision: 1,
      baseline_branch: "main",
      baseline_commit: commit,
      ...stamp
    });
  const active = { project_id: project, development_id: "open", ...stamp };
  await insert("project_data_development_workspaces", {
    ...active,
    backend_id: "backend",
    workspace_id: "work",
    directory: "/fixture/open",
    branch: "dev",
    base_commit: commit,
    state: "ready"
  });
  await insert("project_data_development_tickets", {
    ...active,
    revision: 1,
    tickets: JSON.stringify([
      { ticketId: "1", state: "merged", work: { workspace: "/fixture/used" } },
      { ticketId: "2", state: "rework", work: { workspace: "/fixture/wip" } }
    ])
  });
  await insert("project_data_development_reviews", {
    ...active,
    review_id: "review",
    kind: "independent",
    state: "failed",
    revision: 1,
    candidate_commit: commit,
    candidate_tree: merged,
    candidate_branch: "dev",
    candidate_workspace: "/fixture/open",
    changed_paths: "[]",
    findings: JSON.stringify([
      {
        findingId: "f",
        detail: "缺少列",
        candidateCommit: commit,
        createdAt: at,
        updatedAt: at,
        checks: [],
        title: "缺少列",
        blocking: true,
        state: "fix_claimed",
        ruling: { decision: "fix" }
      }
    ]),
    reworks: '[{"callId":"redo"}]'
  });
  const receipt = {
    ...key,
    development_id: "done",
    merge_id: "merge",
    target_branch: "main",
    candidate_commit: commit,
    ...stamp
  };
  await insert("project_data_development_merges", {
    ...receipt,
    state: "merged",
    revision: 1,
    requested_by: "backend",
    execution_backend_id: "backend",
    candidate: JSON.stringify({ commit, tree: merged, branch: "dev", workspace: "/fixture/done" }),
    acceptance: JSON.stringify({
      channel: "independent",
      approvedCommit: commit,
      approvedTree: merged,
      retro: { outcome: "nothing" },
      reviewId: "old",
      ledger: { history: "支持 CSV", summaryUnchanged: "原有规则" }
    }),
    checks: "[]",
    reasons: "[]",
    merge_commit: merged
  });
  await insert("project_data_deliveries", {
    ...receipt,
    delivery_id: "delivered",
    merged_commit: merged,
    merged_at: later,
    state: "synced",
    attempts: 1
  });
}
async function legacyDatabase(t, engine) {
  if (engine === "sqlite") {
    const directory = await mkdtemp(join(tmpdir(), "formicand-ledger-v16-"));
    deferCleanup(t, () => rm(directory, { recursive: true, force: true }));
    const path = join(directory, "project-data.sqlite");
    const database = await SqliteDatabase.open(path);
    await seedVersion16(database);
    const before = await preserved(database);
    await database.close();
    return { before, config: { sqlite: { path } }, dataRoot: directory };
  }
  const name = `formicand_v16_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: postgres.connectionString });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  deferCleanup(t, () => admin.end().catch(() => undefined));
  deferCleanup(t, () => admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined));
  const url = new URL(postgres.connectionString);
  url.pathname = `/${name}`;
  const database = new PostgresDatabase({ connectionString: url.toString() });
  await seedVersion16(database);
  const before = await preserved(database);
  await database.close();
  const directory = await mkdtemp(join(tmpdir(), "formicand-ledger-v16-"));
  deferCleanup(t, () => rm(directory, { recursive: true, force: true }));
  return { before, config: { engine, postgres: { connectionString: url.toString() } }, dataRoot: directory };
}

for (const engine of PROJECT_DATA_ENGINES) {
  test(`${engine}: upgrade a Full development without losing history, work or deliveries`, async (t) => {
    const { before, config, dataRoot } = await legacyDatabase(t, engine);
    const runtime = new ProjectDataRuntime({
      config,
      dataRoot,
      configPath: join(dataRoot, "config.json"),
      env: {}
    });
    deferCleanup(t, () => runtime.close());
    const service = await runtime.service();
    assert.equal(service.description.schemaVersion, 17);
    const current = await service.getDevelopment(project, "open", "backend");
    assert.equal(current.workspace.directory, "/fixture/open");
    assert.equal(current.status, "active");
    assert.equal(current.baseline.commit, "a".repeat(40));
    assert.deepEqual(current.unintegratedWorkspaces, ["/fixture/wip"]);
    assert.ok(!("route" in current));
    const [review] = await service.queryReviews(project, "open");
    assert.equal(review.findings[0].title, "缺少列");
    assert.ok(!("ruling" in review.findings[0]));
    assert.ok(!("reworks" in review));
    const [merge] = await service.queryMerges(project);
    assert.equal(merge.mergeCommit, "c".repeat(40));
    assert.equal(merge.acceptance.ledger.history, "支持 CSV");
    assert.ok(!("retro" in merge.acceptance));
    const changed = await service.updateDevelopment(project, "open", {
      expectedRevision: 1,
      goal: "继续开发"
    });
    assert.equal(changed.goal, "继续开发");
    const db =
      engine === "sqlite"
        ? await SqliteDatabase.open(config.sqlite.path)
        : new PostgresDatabase(config.postgres);
    try {
      assert.deepEqual(await preserved(db), before);
    } finally {
      await db.close();
    }
  });
}
async function preserved(db) {
  const rows = {};
  for (const table of [
    "requirements",
    "requirement_revisions",
    "requirement_aliases",
    "requirement_history",
    "references",
    "board_entries",
    "deliveries",
    "development_workspaces"
  ])
    rows[table] = await db.query(`SELECT * FROM project_data_${table}`);
  return rows;
}
