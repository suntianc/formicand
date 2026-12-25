import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
  symlink,
  utimes,
  writeFile
} from "node:fs/promises";
import { chmodSync, renameSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compareFolders, copyFolder } from "../dist/src/workspace/folder-copy.js";

const posix = process.platform !== "win32";
const OLD = new Date("2024-02-03T04:05:06Z");

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "formicand-folder-copy-"));
  t.after(async () => {
    if (posix) execFileSync("chmod", ["-R", "u+rwx", root]);
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const from = join(root, "from");
  await mkdir(join(from, "deep", "er"), { recursive: true });
  return { root, from, to: join(root, "to") };
}

test("a copy keeps files, links, shared files, times and permissions", async (t) => {
  const { from, to } = await fixture(t);
  await writeFile(join(from, "deep", "er", "数据.bin"), Buffer.alloc(300_000, 7));
  await writeFile(join(from, "empty"), "");
  await writeFile(join(from, "app.asar"), "not really an archive");
  await link(join(from, "deep", "er", "数据.bin"), join(from, "again.bin"));
  await symlink(join(from, "deep"), join(from, "folder-link"), "junction");
  if (posix) {
    await symlink("gone", join(from, "dangling"));
    await chmod(join(from, "empty"), 0o400);
    await mkdir(join(from, "closed"));
    await writeFile(join(from, "closed", "secret"), "s");
    await chmod(join(from, "closed", "secret"), 0o000);
    await chmod(join(from, "closed"), 0o500);
    for (const [name, mode] of [
      ["shut", 0o000],
      ["listed", 0o400]
    ]) {
      await mkdir(join(from, name, "inner"), { recursive: true });
      for (let file = 0; file < 20; file++) await writeFile(join(from, name, "inner", `${file}`), `${file}`);
      await chmod(join(from, name), mode);
    }
  }
  await utimes(join(from, "deep", "er", "数据.bin"), OLD, OLD);
  await utimes(join(from, "deep"), OLD, OLD);
  let bytes = 0;
  await copyFolder(from, to, {
    onBytes: (size) => {
      bytes += size;
    }
  });
  await compareFolders(from, to);

  assert.deepEqual((await readdir(to)).sort(), (await readdir(from)).sort());
  assert.deepEqual(await readFile(join(to, "again.bin")), Buffer.alloc(300_000, 7));
  assert.equal(await readlink(join(to, "folder-link")), await readlink(join(from, "folder-link")));
  const [one, two] = [await stat(join(to, "again.bin")), await stat(join(to, "deep", "er", "数据.bin"))];
  assert.equal(one.ino, two.ino, "one file under two names takes its space once");
  assert.ok(bytes >= 300_000 && bytes < 600_000, String(bytes));
  assert.equal(Math.round(two.mtimeMs), OLD.getTime());
  assert.equal(Math.round((await stat(join(to, "deep"))).mtimeMs), OLD.getTime());
  if (posix) {
    assert.equal(await readlink(join(to, "dangling")), "gone");
    await chmod(join(to, "shut"), 0o700);
    assert.equal((await readdir(join(to, "shut", "inner"))).length, 20);
    await chmod(join(to, "shut"), 0o000);
    for (const root of [from, to]) {
      assert.equal((await stat(join(root, "empty"))).mode & 0o777, 0o400);
      assert.equal((await stat(join(root, "closed"))).mode & 0o777, 0o500);
      assert.equal((await stat(join(root, "closed", "secret"))).mode & 0o777, 0o000);
      assert.equal((await stat(join(root, "shut"))).mode & 0o777, 0o000);
      assert.equal((await stat(join(root, "listed"))).mode & 0o777, 0o400);
    }
  }
});

test("what belongs to a process that is gone is left out", async (t) => {
  const { from, to } = await fixture(t);
  await mkdir(join(from, "deep", "held.lock"));
  await writeFile(join(from, "deep", "held.lock", "owner.json"), "{}");
  if (posix) {
    const server = createServer();
    t.after(() => server.close());
    // A socket's full path may not be long, so it is made from inside its folder.
    const cwd = process.cwd();
    process.chdir(from);
    await new Promise((resolve) => server.listen("s.sock", resolve));
    process.chdir(cwd);
    assert.ok((await lstat(join(from, "s.sock"))).isSocket());
  }
  const skip = new Set([join(from, "deep", "held.lock")]);
  await copyFolder(from, to, { skip });
  await compareFolders(from, to, { skip });
  assert.deepEqual(await readdir(to), ["deep"]);
  assert.deepEqual(await readdir(join(to, "deep")), ["er"]);
});

test("many folders and files are all copied, and any difference is found", async (t) => {
  const { from, to } = await fixture(t);
  await Promise.all(
    Array.from({ length: 60 }, async (_, folder) => {
      await mkdir(join(from, `f${folder}`));
      for (let file = 0; file < 40; file++) await writeFile(join(from, `f${folder}`, `${file}`), `${file}`);
    })
  );
  await copyFolder(from, to);
  await compareFolders(from, to);
  const differs = { code: "COPY_DIFFERS" };
  const [original, copied] = [join(from, "f59", "39"), join(to, "f59", "39")];
  await rm(copied);
  await assert.rejects(compareFolders(from, to), differs, "a missing file");
  await mkdir(copied);
  await assert.rejects(compareFolders(from, to), differs, "a folder in its place");
  await rm(copied, { recursive: true });
  await writeFile(copied, "3");
  await assert.rejects(compareFolders(from, to), differs, "a shorter file");
  await writeFile(copied, "39");
  const { atime, mtime } = await stat(original);
  await utimes(copied, atime, mtime);
  await compareFolders(from, to);
  await writeFile(original, "93");
  await utimes(original, OLD, OLD);
  await assert.rejects(compareFolders(from, to), differs, "a file written again after it was copied");
});

test("a name the disk takes for another one is reported instead of written over", async (t) => {
  const { from, to } = await fixture(t);
  await writeFile(join(from, "deep", "Readme"), "a");
  // As on a disk that does not tell capitals apart, where `readme` was copied first.
  await mkdir(join(to, "deep"), { recursive: true });
  await assert.rejects(copyFolder(from, to), { code: "SAME_NAMES", path: join(from, "deep") });
  await rm(to, { recursive: true });
  await mkdir(to);
  await writeFile(join(from, "top"), "a");
  await writeFile(join(to, "top"), "b");
  await assert.rejects(copyFolder(from, to), { code: "SAME_NAMES", path: join(from, "top") });
  assert.equal(await readFile(join(to, "top"), "utf8"), "b");
});

test(
  "a closed folder that goes away keeps no other one open",
  { skip: process.platform === "win32" },
  async (t) => {
    const { root, from, to } = await fixture(t);
    // The one opened last is closed first.
    for (const name of ["shut-a", "shut-b"]) {
      await mkdir(join(from, name));
      await writeFile(join(from, name, "file"), "a".repeat(100_000));
      await chmod(join(from, name), 0o000);
    }
    let away = false;
    const onBytes = () => {
      if (away) return;
      away = true;
      chmodSync(join(from, "shut-b"), 0o700);
      renameSync(join(from, "shut-b"), join(root, "away"));
    };
    // Whether its file was read before that is up to chance.
    const [{ reason }] = await Promise.allSettled([copyFolder(from, to, { onBytes })]);
    assert.notEqual(reason?.syscall, "chmod");
    assert.equal((await stat(join(from, "shut-a"))).mode & 0o777, 0o000);
    for (const folder of [join(from, "shut-a"), join(root, "away")]) await chmod(folder, 0o700);
  }
);
