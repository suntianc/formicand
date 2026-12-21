import { deferCleanup } from "./fixtures/cleanup.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { requirementContext } from "../dist/src/dashboard/requirement-context.js";
import { readFile, mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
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
    kind: "task",
    value: "task_export",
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
    assert.equal(service.description.schemaVersion, 18);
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

test("SQLite 17 to 18 backfills by the first parent once, including deleted and non-ASCII paths", async (t) => {
  const { config, dataRoot } = await legacyDatabase(t, "sqlite");
  const options = { config, dataRoot, configPath: join(dataRoot, "config.json"), env: {} };
  const first = new ProjectDataRuntime(options);
  await first.service();
  await first.close();
  const directory = join(dataRoot, "repo");
  await mkdir(directory);
  const git = (...args) => execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  await writeFile(join(directory, "old.txt"), "original");
  git("add", ".");
  git("commit", "-qm", "base");
  git("switch", "-qc", "topic");
  git("mv", "old.txt", "导出 列.txt");
  for (let i = 0; i < 21; i++) await writeFile(join(directory, "column-" + i), "column");
  git("add", ".");
  git("commit", "-qm", "columns");
  git("switch", "-q", "main");
  await writeFile(join(directory, "unrelated"), "target");
  git("add", ".");
  git("commit", "-qm", "target advanced");
  git("merge", "--no-ff", "-qm", "merge columns", "topic");
  const commit = git("rev-parse", "HEAD");
  const db = await SqliteDatabase.open(config.sqlite.path);
  await db.execute("ALTER TABLE project_data_development_merges DROP COLUMN changed_paths");
  await db.execute("UPDATE project_data_migrations SET version=17 WHERE version=18");
  await db.execute("UPDATE project_data_development_merges SET merge_commit=?", [commit]);
  await db.execute("UPDATE project_data_deliveries SET merged_commit=?", [commit]);
  await db.close();
  const next = new ProjectDataRuntime(options);
  deferCleanup(t, () => next.close());
  const service = await next.service();
  const identity = { projectId: project, projectName: "项目", backendId: "backend" };
  const bind = async (projectDirectory) => {
    await service.ensureProject({ ...identity, projectDirectory });
    await service.mergePathsSettled();
  };
  assert.equal(service.description.schemaVersion, 18);
  const previousDirectory = join(dataRoot, "gone");
  await bind(previousDirectory);
  assert.equal((await service.getMerge(project, "merge")).changedPaths, undefined);
  // Only a catalog move may replace the missing checkout. Backfill starts
  // when the project opens and is shared by both concurrent opens.
  await assert.rejects(bind(directory), { code: "project_directory_conflict" });
  await service.ensureProject(
    { ...identity, projectDirectory: directory, bindingChange: { kind: "move", previousDirectory } },
    { bindingOnly: true }
  );
  await service.mergePathsSettled();
  assert.equal((await service.getMerge(project, "merge")).changedPaths, undefined);
  await Promise.all([bind(directory), bind(directory)]);
  const merge = await service.getMerge(project, "merge");
  assert.equal(merge.revision, 1);
  assert.equal(merge.updatedAt, at);
  assert.equal(merge.changedPaths.length, 23);
  assert.ok(merge.changedPaths.includes("old.txt"));
  assert.ok(merge.changedPaths.includes("导出 列.txt"));
  assert.ok(!merge.changedPaths.includes("unrelated"));
  const found = await service.lookupRequirements(project, undefined, ["导出 列.txt", "old.txt"]);
  assert.deepEqual(
    found.candidates.map((c) => [c.requirementId, c.mergeCount]),
    [["feature", 1]]
  );
  const context = await requirementContext(service, project, "", "feature");
  assert.equal(context.history[0].changedPathsTotal, 23);
  assert.deepEqual(context.history[0].changedPaths, merge.changedPaths.slice(0, 20));
  await rm(directory, { recursive: true });
  await bind(directory);
  assert.deepEqual((await service.getMerge(project, "merge")).changedPaths, merge.changedPaths);
});
