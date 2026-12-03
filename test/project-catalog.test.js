import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { ProjectCatalog } from "../dist/src/workspace/project-catalog.js";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";
import { createWorkspaceDirectory } from "../dist/src/dashboard/workspace-directory.js";
import { readTaskRecord } from "./task-record-fixture.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "formicand-project-catalog-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storageRoot = join(root, "workspace");
  const first = join(root, "first"),
    second = join(root, "second"),
    third = join(root, "third");
  await Promise.all([first, second, third].map((directory) => mkdir(directory)));
  const directory = createWorkspaceDirectory(
    storageRoot,
    join(root, "runtime", "workspaces.json"),
    () => "fixture"
  );
  return {
    root,
    storageRoot,
    first,
    second,
    third,
    directory,
    store: new LocalWorkspaceStore(storageRoot),
    catalog: directory.projectCatalog
  };
}

test("projects retain stable identities and empty records after restart, with validated folders and duplicate refusal", async (t) => {
  const f = await fixture(t);
  const project = await f.directory.createProject({
    projectName: "  Named project  ",
    projectDirectory: f.first
  });
  assert.match(project.projectId, /^project_[a-f0-9-]+$/);
  assert.equal(project.projectName, "Named project");
  assert.deepEqual(project.tasks, []);
  const reopened = createWorkspaceDirectory(
    f.storageRoot,
    join(f.root, "runtime", "workspaces.json"),
    () => "fixture"
  );
  assert.equal((await reopened.globalTaskPayload()).projects[0].projectId, project.projectId);
  assert.deepEqual(await reopened.knownWorkspaceRoots(), [f.storageRoot]);
  await assert.rejects(f.directory.createProject({ projectName: "duplicate", projectDirectory: f.first }), {
    status: 409
  });
  for (const input of [
    { projectName: "", projectDirectory: f.second },
    { projectName: "x", projectDirectory: "relative" },
    { projectName: "x", projectDirectory: join(f.root, "missing") }
  ]) {
    await assert.rejects(f.directory.createProject(input), { status: 400 });
  }
});

test("project edits inherit across conversations without moving their history or changing membership", async (t) => {
  const f = await fixture(t);
  const project = await f.directory.createProject({ projectName: "Original", projectDirectory: f.first });
  await f.directory.createProjectTask("one", project.projectId, { goal: "First conversation" });
  await f.directory.createProjectTask("two", project.projectId, { goal: "Second conversation" });
  const history = join(f.storageRoot, "one", "agents", "main", "context", "messages.json");
  await writeFile(history, "Retained training history\n");
  const grouped = await f.directory.globalTaskPayload();
  assert.equal(grouped.tasks.length, 2);
  for (const task of grouped.tasks) {
    assert.equal(task.projectId, project.projectId);
    assert.equal(task.projectDirectory, f.first);
    assert.equal(task.storageRoot, f.storageRoot);
  }
  let inspected;
  await f.directory.updateProject(
    project.projectId,
    { projectName: "Renamed", projectDirectory: f.second },
    async (taskIds, commit) => {
      inspected = taskIds.sort();
      return commit();
    }
  );
  assert.deepEqual(inspected, ["one", "two"]);
  for (const taskId of inspected) {
    const task = await f.store.readTask(taskId);
    assert.equal(task.projectId, project.projectId);
    assert.equal(task.projectDirectory, f.second);
    // The folder lives only in the local index; the Task keeps its project id.
    const stored = await readTaskRecord(f.storageRoot, taskId);
    assert.equal(stored.projectId, project.projectId);
    assert.equal("projectDirectory" in stored, false);
  }
  assert.equal(await readFile(history, "utf8"), "Retained training history\n");
  assert.deepEqual(await f.directory.knownWorkspaceRoots(), [f.storageRoot]);
});

test("a failed directory preflight leaves every record untouched, while rename can proceed without it", async (t) => {
  const f = await fixture(t);
  const project = await f.directory.createProject({ projectName: "Original", projectDirectory: f.first });
  await f.directory.createProjectTask("one", project.projectId, { goal: "First" });
  await f.directory.createProjectTask("two", project.projectId, { goal: "Second" });
  const snapshot = async () => ({
    projects: await f.catalog.list(),
    tasks: await Promise.all(["one", "two"].map((taskId) => readTaskRecord(f.storageRoot, taskId)))
  });
  const before = await snapshot();
  await assert.rejects(
    f.directory.updateProject(project.projectId, { projectDirectory: f.second }, async () => {
      throw new Error("active background work");
    }),
    /active background work/
  );
  assert.deepEqual(await snapshot(), before);
  // A taken folder is refused before the idle check can stop any work.
  await f.directory.createProject({ projectName: "Other", projectDirectory: f.third });
  await assert.rejects(
    f.directory.updateProject(project.projectId, { projectDirectory: f.third }, () =>
      assert.fail("a taken folder must be refused before the idle check")
    ),
    { status: 409 }
  );
  const renamed = await f.directory.updateProject(project.projectId, { projectName: "Name changed" }, () =>
    assert.fail("rename must not inspect directory activity")
  );
  assert.equal(renamed.projectName, "Name changed");
});

test("project creation and folder changes use the same cross-instance lock as task launches", async (t) => {
  const f = await fixture(t);
  const project = await f.directory.createProject({ projectName: "Original", projectDirectory: f.first });
  let release, entered;
  const gate = new Promise((done) => {
    release = done;
  });
  const ready = new Promise((done) => {
    entered = done;
  });
  const operation = new ProjectCatalog(f.storageRoot).withProjectLock(project.projectId, async () => {
    entered();
    await gate;
  });
  await ready;
  let created = false;
  const pending = f.directory
    .createProjectTask("new", project.projectId, { goal: "Wait for folder edit" })
    .then(() => {
      created = true;
    });
  await new Promise((done) => setTimeout(done, 40));
  assert.equal(created, false);
  release();
  await Promise.all([operation, pending]);
  await f.directory.updateProject(project.projectId, { projectDirectory: f.third }, (_tasks, action) =>
    action()
  );
  assert.equal((await f.store.readTask("new")).projectDirectory, f.third);
});

test("archiving a project hides it and its conversations, and adding its folder again restores both (#33)", async (t) => {
  const f = await fixture(t);
  const project = await f.directory.createProject({ projectName: "Removable", projectDirectory: f.first });
  await f.directory.createProjectTask("kept-task", project.projectId, { goal: "kept" });
  const idle = (_ids, action) => action();
  let guarded;
  const archived = await f.directory.archiveProject(project.projectId, (ids, action) => {
    guarded = ids;
    return action();
  });
  assert.deepEqual(guarded, ["kept-task"], "the idle check covers the project's conversations");
  assert.deepEqual(archived.taskIds, ["kept-task"]);
  let listed = await f.directory.globalTaskPayload();
  assert.deepEqual(listed.projects, []);
  assert.deepEqual(listed.tasks, []);
  // Nothing on disk is deleted, and the record keeps its owner.
  assert.equal((await f.store.readTask("kept-task")).projectId, project.projectId);
  await assert.rejects(f.directory.archiveProject(project.projectId, idle), /找不到项目/);
  await assert.rejects(
    f.directory.updateProject(project.projectId, { projectName: "x" }, idle),
    /找不到项目/
  );

  const restored = await f.directory.createProject({ projectName: "Back", projectDirectory: f.first });
  assert.equal(restored.projectId, project.projectId);
  assert.equal(restored.projectName, "Back");
  assert.equal("removedAt" in restored, false);
  assert.deepEqual(
    restored.tasks.map((task) => task.taskId),
    ["kept-task"]
  );
  listed = await f.directory.globalTaskPayload();
  assert.deepEqual(
    listed.projects.map((entry) => entry.projectId),
    [project.projectId]
  );

  // A busy project is not archived.
  await assert.rejects(
    f.directory.archiveProject(project.projectId, () => Promise.reject(new Error("busy"))),
    /busy/
  );
  assert.equal((await f.directory.globalTaskPayload()).projects.length, 1);
});

test("deleting a project removes its conversations and record after its data, and leaves its folder (#33)", async (t) => {
  const f = await fixture(t);
  const project = await f.directory.createProject({ projectName: "Deleted", projectDirectory: f.first });
  const other = await f.directory.createProject({ projectName: "Other", projectDirectory: f.second });
  await f.directory.createProjectTask("gone-1", project.projectId, { goal: "one" });
  await f.directory.createProjectTask("gone-2", project.projectId, { goal: "two" });
  await f.directory.createProjectTask("stays", other.projectId, { goal: "other" });
  await writeFile(join(f.first, "user-file.txt"), "mine");

  // A failed purge leaves the project and its conversations for another try.
  await assert.rejects(
    f.directory.deleteProject(
      project.projectId,
      (_ids, action) => action(),
      async () => {
        throw new Error("purge failed");
      }
    ),
    /purge failed/
  );
  assert.equal((await f.directory.globalTaskPayload()).projects.length, 2);
  assert.equal((await f.store.readTask("gone-1")).projectId, project.projectId);

  let guarded, purged;
  const deleted = await f.directory.deleteProject(
    project.projectId,
    (ids, action) => {
      guarded = [...ids].sort();
      return action();
    },
    async (record, ids) => {
      purged = { projectId: record.projectId, ids: [...ids].sort() };
      // The conversations are still there while the project's data goes.
      assert.equal((await f.store.readTask("gone-2")).projectId, project.projectId);
      // Work in the project is refused at once instead of queueing behind the
      // deletion, and the catalog lock is free for other projects.
      await assert.rejects(
        f.directory.withTaskProjectLock("gone-1", async () => {}),
        /项目正在删除/
      );
      await assert.rejects(
        f.directory.createProjectTask("late", project.projectId, { goal: "late" }),
        /项目正在删除/
      );
      await f.directory.createProjectTask("meanwhile", other.projectId, { goal: "meanwhile" });
    }
  );
  assert.deepEqual(guarded, ["gone-1", "gone-2"]);
  assert.deepEqual(purged, { projectId: project.projectId, ids: ["gone-1", "gone-2"] });
  assert.deepEqual([...deleted.taskIds].sort(), ["gone-1", "gone-2"]);
  const listed = await f.directory.globalTaskPayload();
  assert.deepEqual(
    listed.projects.map((entry) => entry.projectId),
    [other.projectId]
  );
  assert.deepEqual(listed.tasks.map((task) => task.taskId).sort(), ["meanwhile", "stays"]);
  await assert.rejects(f.store.readTask("gone-1"), /unknown task/);
  assert.equal(await readFile(join(f.first, "user-file.txt"), "utf8"), "mine");
  // Its folder is free for a new project, which starts empty.
  const again = await f.directory.createProject({ projectName: "Again", projectDirectory: f.first });
  assert.notEqual(again.projectId, project.projectId);
  assert.deepEqual(again.tasks, []);

  // An archived project can be deleted too.
  await f.directory.archiveProject(other.projectId, (_ids, action) => action());
  await f.directory.deleteProject(
    other.projectId,
    (_ids, action) => action(),
    async () => {}
  );
  await assert.rejects(f.store.readTask("stays"), /unknown task/);
  await assert.rejects(f.store.readTask("meanwhile"), /unknown task/);
  await assert.rejects(
    f.directory.deleteProject(
      other.projectId,
      (_ids, action) => action(),
      async () => {}
    ),
    /找不到项目/
  );
});

test("a failed creation event leaves no project Task for the session list to adopt", async (t) => {
  const f = await fixture(t);
  const project = await f.directory.createProject({
    projectName: "Event failure",
    projectDirectory: f.first
  });
  const append = fs.appendFile;
  const fault = t.mock.method(fs, "appendFile", async (path, ...args) => {
    if (basename(path) === "task_events.jsonl")
      throw Object.assign(new Error("task event write failed"), { code: "EIO" });
    return append(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.directory.createProjectTask("first", project.projectId, { goal: "retry" }), {
      code: "EIO"
    });
    assert.deepEqual(await f.directory.projectTasks(project.projectId), []);
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  await f.directory.createProjectTask("second", project.projectId, { goal: "retry" });
  assert.deepEqual(
    (await f.directory.projectTasks(project.projectId)).map((task) => task.taskId),
    ["second"]
  );
});
