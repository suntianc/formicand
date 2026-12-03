import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ProjectCatalog } from "../dist/src/workspace/project-catalog.js";
import { localIndexLockPath } from "../dist/src/storage/local-index.js";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";
import { withFileLock } from "../dist/src/storage/file-lock.js";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "formicand-project-crash-"));
  const storageRoot = join(root, "workspace"),
    first = join(root, "first"),
    second = join(root, "second");
  await Promise.all([mkdir(first), mkdir(second)]);
  const catalog = new ProjectCatalog(storageRoot);
  const project = await catalog.create({ projectName: "Crash recovery", projectDirectory: first });
  const store = new LocalWorkspaceStore(storageRoot);
  for (const taskId of ["one", "two"]) await store.createTask(taskId, { projectId: project.projectId });
  const operationLock = localIndexLockPath(storageRoot);
  const children = new Set();
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close");
        child.kill("SIGKILL");
        await closed;
      }
    }
    await rm(root, { recursive: true, force: true });
  });
  const spawnHolder = async (source) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
      stdio: ["ignore", "pipe", "pipe"]
    });
    children.add(child);
    let output = "",
      errors = "";
    child.stderr.on("data", (chunk) => {
      errors += String(chunk);
    });
    await new Promise((done, fail) => {
      child.stdout.on("data", (chunk) => {
        output += String(chunk);
        if (output.includes("LOCK_HELD")) done();
      });
      child.once("error", fail);
      child.once("exit", (code) => {
        if (!output.includes("LOCK_HELD")) fail(new Error(`lock holder exited ${code}: ${errors}`));
      });
    });
    return child;
  };
  const hold = async () =>
    spawnHolder(`
      import {ProjectCatalog} from ${JSON.stringify(new URL("../dist/src/workspace/project-catalog.js", import.meta.url).href)};
      const catalog = new ProjectCatalog(${JSON.stringify(storageRoot)});
      await catalog.withProjectLock(${JSON.stringify(project.projectId)}, async () => {
        console.log('LOCK_HELD');
        await new Promise(() => setInterval(() => {},1000));
      });
    `);
  const claimPath = `${operationLock}.lock/.dead-owner-recovery`;
  const holdRecoveryClaim = () =>
    spawnHolder(`
      import {mkdir,writeFile} from 'node:fs/promises';
      import {hostname} from 'node:os';
      import {randomUUID} from 'node:crypto';
      const claimPath = ${JSON.stringify(claimPath)};
      await mkdir(claimPath);
      const token = randomUUID();
      await writeFile(claimPath + '/' + token,token,{flag:'wx'});
      await writeFile(claimPath + '/owner.json',JSON.stringify({token,pid:process.pid,host:hostname()}),{flag:'wx'});
      console.log('LOCK_HELD');
      await new Promise(() => setInterval(() => {},1000));
    `);
  return {
    root,
    storageRoot,
    first,
    second,
    catalog,
    project,
    store,
    hold,
    holdRecoveryClaim,
    claimPath,
    operationLock
  };
}

async function killHolder(child) {
  const closed = once(child, "close");
  child.kill("SIGKILL");
  await closed;
}

test(
  "a live project lock owner is preserved even when the stale deadline has elapsed",
  { timeout: 10000 },
  async (t) => {
    const f = await fixture(t);
    const child = await f.hold();
    const target = f.operationLock;
    const ownerPath = `${target}.lock/owner.json`;
    const before = await readFile(ownerPath, "utf8");
    await assert.rejects(
      withFileLock(target, async () => assert.fail("must not enter another live owner's lock"), {
        recoverDeadOwner: true,
        staleMs: 0,
        retryMs: 5,
        timeoutMs: 80
      }),
      /timed out acquiring file lock/
    );
    assert.equal(await readFile(ownerPath, "utf8"), before);
    await killHolder(child);
    assert.equal(
      (await f.catalog.withProjectLock(f.project.projectId, async (project) => project)).projectDirectory,
      f.first
    );
  }
);

test(
  "SIGKILL of a recovery claimant can be recovered while live claimants stay protected",
  { timeout: 10000 },
  async (t) => {
    const f = await fixture(t);
    await killHolder(await f.hold());
    const claimant = await f.holdRecoveryClaim();
    const ownerPath = `${f.claimPath}/owner.json`;
    const before = await readFile(ownerPath, "utf8");
    await assert.rejects(
      withFileLock(f.operationLock, async () => assert.fail("must not steal a live recovery claim"), {
        recoverDeadOwner: true,
        staleMs: 0,
        retryMs: 5,
        timeoutMs: 80
      }),
      /timed out acquiring file lock/
    );
    assert.equal(await readFile(ownerPath, "utf8"), before);
    await killHolder(claimant);
    const entered = await Promise.all(
      [f.catalog, new ProjectCatalog(f.storageRoot)].map((catalog) =>
        catalog.withProjectLock(f.project.projectId, async (project) => project.projectId)
      )
    );
    assert.deepEqual(entered, [f.project.projectId, f.project.projectId]);
  }
);

test(
  "unfinished or corrupt recovery claims wait for TTL and then permit catalog recovery",
  { timeout: 10000 },
  async (t) => {
    for (const corrupt of [false, true]) {
      const f = await fixture(t);
      await killHolder(await f.hold());
      await mkdir(f.claimPath);
      if (corrupt) await writeFile(`${f.claimPath}/owner.json`, "broken owner");
      await assert.rejects(
        withFileLock(f.operationLock, async () => assert.fail("unknown recovery claim must wait for TTL"), {
          recoverDeadOwner: true,
          staleMs: 5 * 60_000,
          retryMs: 5,
          timeoutMs: 80
        }),
        /timed out acquiring file lock/
      );
      const old = new Date(Date.now() - 6 * 60_000);
      await utimes(f.claimPath, old, old);
      assert.equal(
        (await f.catalog.withProjectLock(f.project.projectId, async (project) => project)).projectDirectory,
        f.first
      );
    }
  }
);
