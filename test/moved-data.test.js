import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  assertMainRequestExecutionScope,
  mainRequestExecutionScope,
  relocatedMainRequest
} from "../dist/src/runtime/main-request-execution-scope.js";
import { createSkillService } from "../dist/src/dashboard/skill-service.js";
import { privateDataRefusal } from "../dist/src/tools/private-data.js";
import { ProtectedPaths } from "../dist/src/tools/protected-paths.js";
import { removeDevelopmentSites } from "../dist/src/workspace/development-cleanup.js";
import {
  developmentWorkspaceIsIntact,
  gitWorktrees,
  prepareDevelopmentWorkspace
} from "../dist/src/workspace/development-workspace.js";
import { setScratchAside } from "../dist/src/workspace/task-scratch.js";
import { TemporaryWorkspaceStore } from "../dist/src/workspace/temporary-workspaces.js";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A data folder, and what moving it does: the folder goes elsewhere and a link stays. */
async function dataFolder(t) {
  // By its real path, as the data folder in a person's home is recorded before it moves.
  const root = await realpath(await mkdtemp(join(tmpdir(), "formicand-moved-data-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(root, "home");
  await mkdir(join(home, "runtime"), { recursive: true });
  const place = join(root, "elsewhere");
  return {
    root,
    home,
    place,
    async move() {
      await rename(home, place);
      await symlink(place, home, "junction");
    }
  };
}

async function repository(folder) {
  await mkdir(folder, { recursive: true });
  git(folder, "init", "-q", "-b", "main");
  git(folder, "config", "user.name", "Test");
  git(folder, "config", "user.email", "test@example.invalid");
  git(folder, "commit", "-q", "--allow-empty", "-m", "first");
  return folder;
}

test("a conversation without a project opens after the data moved, and new ones stay movable", async (t) => {
  const data = await dataFolder(t);
  const history = join(data.home, "workspace");
  const spaces = new TemporaryWorkspaceStore(join(data.home, "runtime"));
  const create = async (taskId) => {
    const { root } = await spaces.create(history);
    await new LocalWorkspaceStore(history).createTask(taskId, {
      goal: taskId,
      temporaryWorkspaceRoot: root,
      projectDirectory: root
    });
    return root;
  };
  const before = await create("before");
  await data.move();
  const after = await create("after");
  for (const root of [before, after]) {
    assert.equal(await spaces.owns(root), true);
    // Nothing recorded names the present place, so a second move breaks nothing either.
    assert.ok(root.startsWith(data.home), root);
  }
  const listed = await new LocalWorkspaceStore(history).listTasks();
  assert.deepEqual(listed.map((task) => task.taskId).sort(), ["after", "before"]);
});

test("checkouts registered before the data moved are still found, kept and removed", async (t) => {
  const data = await dataFolder(t);
  const project = await repository(join(data.root, "project"));
  const commit = git(project, "rev-parse", "HEAD");
  const site = (name) => ({
    repository: project,
    branch: `formicand/development/${name}`,
    commit,
    directory: join(data.home, "runtime", "development-workspaces", name)
  });
  await prepareDevelopmentWorkspace(site("one"));
  const task = join(data.home, "workspace", "task");
  const work = join(task, "agents", "main", "work");
  await mkdir(work, { recursive: true });
  git(project, "worktree", "add", "-q", "--detach", join(work, "copy"));
  await data.move();
  await prepareDevelopmentWorkspace(site("two"));

  for (const name of ["one", "two"]) assert.equal(await developmentWorkspaceIsIntact(site(name)), true, name);
  const places = (await gitWorktrees(project)).slice(1).map((entry) => entry.directory);
  assert.equal(places.length, 3);
  for (const place of places) assert.ok(place.startsWith(data.place), place);

  await setScratchAside(task, [join(work, "copy")]);
  assert.equal((await gitWorktrees(project)).length, 3, "the cleared copy left the project's list");
  // Deleted by hand, so only the project's list still names it.
  await rm(site("one").directory, { recursive: true });
  await removeDevelopmentSites(project, {
    directories: ["one", "two"].map((name) => site(name).directory),
    branches: []
  });
  assert.equal((await gitWorktrees(project)).length, 1);
  assert.equal(git(project, "branch", "--list", "formicand/*"), "");
});

test("a failed request can be sent again after the data moved, but not in another folder", async (t) => {
  const data = await dataFolder(t);
  const folders = {
    taskStorageRoot: join(data.home, "workspace"),
    projectDirectory: join(data.home, "project")
  };
  for (const folder of Object.values(folders)) await mkdir(folder);
  const executionScope = await mainRequestExecutionScope(folders);
  const archived = { environment: { projectDirectory: executionScope.projectDirectory }, executionScope };
  await data.move();
  const now = await mainRequestExecutionScope(folders);
  assert.throws(() => assertMainRequestExecutionScope(archived.executionScope, now));
  const relocated = await relocatedMainRequest(archived);
  assert.doesNotThrow(() => assertMainRequestExecutionScope(relocated.executionScope, now));
  assert.equal(relocated.environment.projectDirectory, now.projectDirectory);
  const elsewhere = { ...archived, executionScope: { ...executionScope, projectDirectory: data.root } };
  assert.throws(() => assertMainRequestExecutionScope(elsewhere.executionScope, relocated.executionScope));
});

test("an Agent may not read Formicand's own data by its new place either", async (t) => {
  const data = await dataFolder(t);
  await writeFile(join(data.home, "model-config.json"), "{}");
  await data.move();
  for (const place of [data.home, data.place]) {
    assert.ok(privateDataRefusal({ command: `cat ${join(place, "model-config.json")}` }, data.home), place);
    assert.equal(
      privateDataRefusal(
        { path: join(place, "workspace", "task", "agents", "main", "work", "a") },
        data.home
      ),
      undefined
    );
  }
});

test("a place the data was in earlier, and one with a space in its name, keep it closed too", async (t) => {
  const data = await dataFolder(t);
  await writeFile(join(data.home, "model-config.json"), "{}");
  await data.move();
  // Moved on: the usual path and the first new place both lead to the second.
  const second = join(data.root, "My Disk", "Formicand Data");
  await mkdir(join(data.root, "My Disk"));
  await rename(data.place, second);
  await rm(data.home);
  for (const link of [data.place, data.home]) await symlink(second, link, "junction");

  for (const place of [data.home, data.place, second]) {
    const file = join(place, "model-config.json");
    for (const input of [{ path: file }, { file_path: file }])
      assert.ok(privateDataRefusal(input, data.home), file);
    const work = join(place, "workspace", "task", "agents", "main", "work", "a");
    assert.equal(privateDataRefusal({ path: work }, data.home), undefined, work);
  }
  const spelled = [`"${join(second, "model-config.json")}"`];
  if (process.platform !== "win32") spelled.push(join(second, "model-config.json").replaceAll(" ", "\\ "));
  for (const path of spelled) assert.ok(privateDataRefusal({ command: `cat ${path}` }, data.home), path);
  assert.equal(
    privateDataRefusal({ path: join(data.root, "other", "model-config.json") }, data.home),
    undefined
  );

  const guard = new ProtectedPaths({
    root: join(data.root, "project"),
    protectedRoots: [join(data.home, "skills")]
  });
  for (const place of [data.home, data.place, second])
    assert.ok(guard.match(join(place, "skills", "mine", "SKILL.md")), place);
  assert.equal(guard.match(join(second, "workspace", "SKILL.md")), undefined);
});

test("an installed skill chosen by its new place is not installed over itself", async (t) => {
  const data = await dataFolder(t);
  const skill = join(data.home, "skills", "mine", "SKILL.md");
  await mkdir(join(data.home, "skills", "mine"), { recursive: true });
  await writeFile(skill, "---\nname: mine\ndescription: Use mine\n---\nBody\n");
  await data.move();
  const service = createSkillService({
    harnessRoot: join(data.root, "install"),
    home: data.home,
    userHome: data.root,
    projectForId: async () => null
  });
  const scope = { scope: "global" };
  const { stagingId } = await service.previewFolder(join(data.place, "skills", "mine"), scope);
  await assert.rejects(service.install(stagingId, ["mine"], scope, true), {
    code: "skill_already_installed"
  });
  assert.match(await readFile(skill, "utf8"), /Body/);
});
