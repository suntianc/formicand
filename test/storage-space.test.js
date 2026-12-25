import { deferCleanup } from "./fixtures/cleanup.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createStorageSpace } from "../dist/src/dashboard/storage-space.js";
import { handleStorageSpaceRequest } from "../dist/src/dashboard/storage-space-routes.js";
import { measureData, measureScratch, removeFolder } from "../dist/src/workspace/disk-usage.js";
import { taskScratch } from "../dist/src/workspace/task-scratch.js";

/**
 * Settings → Storage deletes the files a conversation's Agents made for
 * themselves, says beforehand which work would be lost with them, and leaves
 * messages, delivered files and the owner's repository alone.
 */
const KB = 1024;
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();

async function put(path, bytes = 64 * KB) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, Buffer.alloc(bytes, 1));
}

async function fixture(t, { linked = false } = {}) {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "formicand-storage-")));
  deferCleanup(t, () => rm(root, { recursive: true, force: true }));
  const home = join(root, linked ? "link" : "home");
  if (linked) {
    await mkdir(join(root, "home"));
    await symlink(join(root, "home"), home, "junction");
  }
  const workspaceRoot = join(home, "workspace");
  const tasks = [
    { taskId: "task_1", title: "插件测评", status: "completed", updatedAt: "2026-12-21T00:00:00Z" },
    { taskId: "task_2", goal: "看看天气\n第二行", status: "running", updatedAt: "2026-12-22T00:00:00Z" }
  ];
  const folder = join(workspaceRoot, "task_1");
  await put(join(folder, "agents", "main", "work", "download.bin"), 512 * KB);
  await put(join(folder, "agents", "main", "memory.json"));
  await put(join(folder, "agents", "subagents", "a1", "work", "node_modules", "x", "index.js"), 256 * KB);
  await put(join(folder, "agents", "subagents", "a1", "logs", "log.txt"));
  await put(join(folder, "runs", "run_1", "agents", "subagents", "r1", "review-site", "code.js"), 128 * KB);
  await put(join(folder, "runs", "run_1", "agents", "subagents", "r1", "inbox.json"));
  await put(join(folder, "artifacts", "report.pdf"));
  await put(join(folder, "sessions", "main", "session.jsonl"));
  await put(join(workspaceRoot, "task_2", "agents", "main", "work", "a.txt"));
  await put(join(home, "cache", "pages.bin"));
  const idle = { refuse: undefined };
  const storage = createStorageSpace({
    home,
    workspaceRoot,
    conversations: async () => tasks.map((task) => ({ task, projectName: "官网" })),
    working: async ({ status }) => status === "running",
    whileIdle: async (_taskId, action) => {
      if (idle.refuse) throw idle.refuse;
      return action();
    }
  });
  deferCleanup(t, () => storage.stop());
  return { root, home, workspaceRoot, folder, storage, idle, tasks };
}

/** Read until the count or the clearing under way is over. */
async function settled(storage, options) {
  let overview = await storage.read(options);
  for (let i = 0; i < 400; i++) {
    if (!overview.measuring && overview.sessions.every(({ state }) => state !== "clearing")) return overview;
    await delay(25);
    overview = await storage.read();
  }
  throw new Error("the count did not end");
}
const session = (overview, taskId = "task_1") => overview.sessions.find((entry) => entry.taskId === taskId);
const NOTHING = { unsaved: 0, unchecked: 0 };

async function repository(path) {
  await mkdir(path, { recursive: true });
  git(path, "init", "-q", "-b", "main");
  await writeFile(join(path, "file.txt"), "one\n");
  git(path, "add", ".");
  git(path, "commit", "-q", "-m", "init");
  return path;
}

test("the parts add up and only the Agents' own folders count as work files", async (t) => {
  const f = await fixture(t);
  const first = await f.storage.read();
  assert.equal(first.usage, undefined, "looking alone starts no count");
  assert.equal(first.measuring, false);
  const overview = await settled(f.storage, { count: true });
  assert.ok(overview.freeBytes > 0);
  assert.ok(session(overview).bytes >= 896 * KB && session(overview).bytes < 960 * KB);
  assert.equal(session(overview).state, "idle");
  assert.equal(session(overview).projectName, "官网");
  assert.equal(session(overview, "task_2").state, "working");
  assert.equal(session(overview, "task_2").title, "看看天气");
  assert.equal(overview.usage.work, session(overview).bytes + session(overview, "task_2").bytes);
  assert.ok(overview.usage.conversations >= 256 * KB);
  assert.ok(overview.usage.cache >= 64 * KB);
  assert.ok(overview.usage.other >= 64 * KB);
});

test("nothing is lost from the sum when many folders are read at once", async (t) => {
  const f = await fixture(t);
  const work = join(f.workspaceRoot, "task_2", "agents", "main", "work");
  await rm(work, { recursive: true });
  await Promise.all(
    Array.from({ length: 240 }, (_, index) => put(join(work, `d${index % 40}`, `f${index}.bin`), 16 * KB))
  );
  const { bytes } = await measureScratch(join(f.workspaceRoot, "task_2"));
  assert.ok(bytes >= 240 * 16 * KB && bytes < 260 * 16 * KB, String(bytes));
});

test("a link counts as itself, and a linked folder is never cleared", async (t) => {
  const f = await fixture(t);
  const outside = join(f.root, "outside");
  await put(join(outside, "agents", "main", "work", "mine.bin"), 2048 * KB);
  await symlink(outside, join(f.folder, "agents", "main", "work", "link"), "junction");
  const linked = join(f.workspaceRoot, "task_3");
  await mkdir(join(linked, "agents"), { recursive: true });
  await symlink(join(outside, "agents", "main"), join(linked, "agents", "main"), "junction");
  assert.deepEqual(await taskScratch(linked), []);
  assert.ok((await measureScratch(f.folder)).bytes < 960 * KB);
  assert.equal((await measureData(f.home, f.workspaceRoot)).scratch.task_3, undefined);

  await f.storage.clear("task_1", NOTHING);
  await settled(f.storage);
  assert.ok(existsSync(join(outside, "agents", "main", "work", "mine.bin")));
});

test("clearing deletes the work files and keeps messages, records and delivered files", async (t) => {
  const f = await fixture(t);
  await settled(f.storage, { count: true });
  // Go write-protects the modules it downloads.
  const modules = join(f.folder, "agents", "main", "work", "go", "mod");
  await put(join(modules, "a.go"));
  await chmod(modules, 0o500);
  await f.storage.clear("task_1", NOTHING);
  assert.equal(session(await f.storage.read()).state, "clearing");
  await assert.rejects(f.storage.clear("task_1", NOTHING), { status: 409 });
  const after = await settled(f.storage);
  assert.equal(session(after).bytes, 0);
  assert.equal(session(after).left, undefined);
  assert.deepEqual(await readdir(join(f.folder, "agents", "main", "work")), [], "the folder itself stays");
  assert.ok(!existsSync(join(f.folder, ".cleaning")));
  assert.ok(!existsSync(join(f.folder, "agents", "subagents", "a1", "work")));
  assert.ok(!existsSync(join(f.folder, "runs", "run_1", "agents", "subagents", "r1", "review-site")));
  for (const kept of [
    ["agents", "main", "memory.json"],
    ["agents", "subagents", "a1", "logs", "log.txt"],
    ["runs", "run_1", "agents", "subagents", "r1", "inbox.json"],
    ["artifacts", "report.pdf"],
    ["sessions", "main", "session.jsonl"]
  ])
    assert.ok(existsSync(join(f.folder, ...kept)), kept.join("/"));
  assert.ok(existsSync(join(f.workspaceRoot, "task_2", "agents", "main", "work", "a.txt")));
});

test("a link in place of the folder for deletion leads nothing elsewhere", async (t) => {
  const f = await fixture(t);
  const outside = join(f.root, "outside");
  await put(join(outside, "mine.bin"));
  await symlink(outside, join(f.folder, ".cleaning"), "junction");
  await f.storage.clear("task_1", NOTHING);
  await settled(f.storage);
  assert.deepEqual(await readdir(outside), ["mine.bin"]);
  assert.deepEqual(await readdir(join(f.folder, "agents", "main", "work")), []);
  assert.ok(!existsSync(join(f.folder, ".cleaning")));
});

test("clearing while the first count is under way keeps that count", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.storage.read({ count: true })).measuring, true);
  await f.storage.clear("task_1", NOTHING);
  const after = await settled(f.storage);
  assert.equal(session(after).bytes, 0);
  assert.ok(session(after, "task_2").bytes >= 64 * KB);
  assert.ok(after.usage.other >= 64 * KB);
});

test("the disk process runs behind a backend of low priority and names only what failed", async (t) => {
  if (process.platform === "win32") return t.skip("nice is a POSIX command");
  const f = await fixture(t);
  const ask = (request) =>
    JSON.parse(
      execFileSync(
        "nice",
        ["-n", "15", process.execPath, "dist/src/workspace/disk-usage-process.js", JSON.stringify(request)],
        {
          encoding: "utf8"
        }
      )
    );
  assert.ok(ask({ task: f.folder, sizes: true }).result.bytes >= 896 * KB);
  assert.match(ask({ remove: "a\0b" }).error, /null bytes/);
});

test("a conversation at work is not cleared", async (t) => {
  const f = await fixture(t);
  f.idle.refuse = Object.assign(new Error("请先停止"), { status: 409 });
  await assert.rejects(f.storage.clear("task_1", NOTHING), { message: "请先停止" });
  assert.ok(existsSync(join(f.folder, "agents", "main", "work", "download.bin")));
  assert.equal(session(await f.storage.read()).state, "idle");
  await assert.rejects(f.storage.clear("task_9", NOTHING), { status: 404 });
});

test("checkouts with work saved nowhere else are counted before they are deleted", async (t) => {
  const f = await fixture(t);
  const work = join(f.folder, "agents", "main", "work");
  const origin = await repository(join(f.root, "origin"));
  const unsavedAfter = async (change) => {
    const name = `clone-${Math.random().toString(36).slice(2)}`;
    const clone = join(work, name);
    git(f.root, "clone", "-q", origin, clone);
    await change(clone);
    const { unsaved, unchecked } = await f.storage.check("task_1");
    await rm(clone, { recursive: true, force: true });
    return { unsaved, unchecked };
  };
  const commit = (clone) => git(clone, "commit", "-q", "--allow-empty", "-m", "more");
  assert.deepEqual(await unsavedAfter(() => {}), NOTHING);
  assert.deepEqual(await unsavedAfter((clone) => writeFile(join(clone, "file.txt"), "two\n")), {
    unsaved: 1,
    unchecked: 0
  });
  assert.deepEqual(await unsavedAfter((clone) => put(join(clone, "new.txt"))), { unsaved: 1, unchecked: 0 });
  assert.deepEqual(await unsavedAfter(commit), { unsaved: 1, unchecked: 0 });
  assert.deepEqual(
    await unsavedAfter((clone) => {
      git(clone, "checkout", "-q", "--detach");
      commit(clone);
    }),
    { unsaved: 1, unchecked: 0 }
  );
  assert.deepEqual(
    await unsavedAfter(async (clone) => {
      await writeFile(join(clone, "file.txt"), "two\n");
      git(clone, "stash", "-q");
    }),
    { unsaved: 1, unchecked: 0 }
  );
  assert.deepEqual(await unsavedAfter((clone) => rm(join(clone, ".git", "HEAD"))), {
    unsaved: 0,
    unchecked: 1
  });
  // A bare repository does not say whether what it holds was pushed anywhere.
  const bare = join(work, "bare.git");
  git(f.root, "init", "-q", "--bare", bare);
  assert.deepEqual(await unsavedAfter(() => {}), NOTHING, "an empty one holds nothing");
  git(origin, "push", "-q", bare, "main");
  assert.deepEqual(await unsavedAfter(() => {}), { unsaved: 0, unchecked: 1 });
  await rm(bare, { recursive: true });
  // Which commit a submodule stands at is a change of the repository around it.
  const second = git(origin, "commit-tree", "-m", "second", "-p", "HEAD", "HEAD^{tree}");
  git(origin, "update-ref", "refs/heads/second", second);
  const parent = await repository(join(f.root, "parent"));
  git(parent, "-c", "protocol.file.allow=always", "submodule", "add", "-q", origin, "sub");
  git(parent, "commit", "-q", "-m", "submodule");
  const outer = join(work, "outer");
  const nested = ["-c", "protocol.file.allow=always", "clone", "-q", "--recurse-submodules"];
  git(f.root, ...nested, parent, outer);
  assert.deepEqual(await unsavedAfter(() => {}), NOTHING);
  git(join(outer, "sub"), "checkout", "-q", second);
  assert.deepEqual(await unsavedAfter(() => {}), { unsaved: 1, unchecked: 0 });
  await rm(outer, { recursive: true, force: true });
  // Looking runs nothing that the checkout's own configuration names.
  const marker = join(f.root, "ran");
  assert.deepEqual(
    await unsavedAfter(async (clone) => {
      await writeFile(join(clone, ".git", "info", "attributes"), "* filter=probe\n");
      git(clone, "config", "filter.probe.clean", `touch '${marker}'; cat`);
      git(clone, "config", "filter.probe.required", "true");
      git(clone, "config", "core.fsmonitor", `touch '${marker}'; false`);
      await writeFile(join(clone, "file.txt"), "two\n");
    }),
    { unsaved: 1, unchecked: 0 }
  );
  assert.ok(!existsSync(marker));
});

test("a review checkout leaves the project's list of worktrees, and its branches stay", async (t) => {
  const f = await fixture(t, { linked: true });
  const project = await repository(join(f.root, "project"));
  // The data home may be reached through a link; Git lists worktrees by their real path.
  const site = join(f.folder, "runs", "run_1", "agents", "subagents", "r2", "review-site");
  git(project, "worktree", "add", "-q", "--detach", site, "HEAD");
  git(project, "worktree", "lock", site);
  const branch = join(f.folder, "agents", "main", "work", "branch");
  git(project, "worktree", "add", "-q", "-b", "agent/work", branch);
  git(branch, "commit", "-q", "--allow-empty", "-m", "on a branch");
  assert.deepEqual(
    (({ unsaved, unchecked }) => ({ unsaved, unchecked }))(await f.storage.check("task_1")),
    NOTHING
  );
  git(site, "commit", "-q", "--allow-empty", "-m", "on no branch");
  assert.equal((await f.storage.check("task_1")).unsaved, 1);

  // The question showed no loss, so the owner is asked again.
  await assert.rejects(f.storage.clear("task_1", NOTHING), { status: 409 });
  assert.ok(existsSync(site));
  await f.storage.clear("task_1", { unsaved: 1, unchecked: 0 });
  await settled(f.storage);
  assert.equal(session(await settled(f.storage, { count: true })).bytes, 0);
  const listed = git(project, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "));
  assert.equal(listed.length, 1);
  assert.match(git(project, "branch", "--list", "agent/work"), /agent\/work/);
  assert.equal(await readFile(join(project, "file.txt"), "utf8"), "one\n");
});

test("what an interrupted deletion left is listed and cleared again", async (t) => {
  const f = await fixture(t);
  const left = await repository(join(f.folder, ".cleaning", "x", "agents", "main", "work", "repo"));
  await writeFile(join(left, "file.txt"), "two\n");
  await put(join(left, "big.bin"), 1024 * KB);
  assert.ok(session(await settled(f.storage, { count: true })).bytes > 1900 * KB);
  // Its owner has agreed to lose it already.
  assert.equal((await f.storage.check("task_1")).unsaved, 0);
  await f.storage.clear("task_1", NOTHING);
  assert.equal(session(await settled(f.storage)).bytes, 0);
});

test("an Agent may not look at or clear storage", async (t) => {
  const f = await fixture(t);
  const ask = (method, path, agent) =>
    handleStorageSpaceRequest({ method }, { setHeader() {} }, new URL(path, "http://127.0.0.1"), {
      access: { isRunRequest: () => agent },
      storageSpace: f.storage
    });
  assert.equal(await ask("GET", "/api/storage", true), false);
  await assert.rejects(ask("GET", "/api/storage-space", true), { status: 403 });
  await assert.rejects(ask("POST", "/api/storage-space/task_1", true), { status: 403 });
  await assert.rejects(ask("DELETE", "/api/storage-space/task_1", false), { status: 405 });
  assert.ok(existsSync(join(f.folder, "agents", "main", "work", "download.bin")));
});

test(
  "deleting stops at a link that took the folder's place",
  { skip: process.platform === "win32" },
  async (t) => {
    const { root } = await fixture(t);
    const data = join(root, "data");
    await mkdir(join(data, "shared"), { recursive: true });
    const parent = join(root, "locked");
    await mkdir(parent);
    await symlink(data, join(parent, "old"));
    for (const folder of [data, join(data, "shared")]) await chmod(folder, 0o755);
    await chmod(parent, 0o500);
    await assert.rejects(removeFolder(join(parent, "old")));
    await chmod(parent, 0o700);
    for (const folder of [data, join(data, "shared")])
      assert.equal((await stat(folder)).mode & 0o777, 0o755, folder);
  }
);
