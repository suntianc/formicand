import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import fs, {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { withFileLock } from "../dist/src/storage/file-lock.js";

const require = createRequire(import.meta.url);
const {
  MoveStopped,
  cancelMove,
  dataHeld,
  finishMove,
  moveData,
  readJournal,
  requestMove,
  sideOf
} = require("../desktop/data-move.cjs");
const { dataTarget, synchronized } = require("../desktop/data-place.cjs");
const appRoot = resolve(".");
const posix = process.platform !== "win32";

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "formicand-data-move-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const home = join(root, "user", ".formicand");
  await mkdir(join(home, "runtime"), { recursive: true });
  await writeFile(join(home, "data-version.json"), "{}");
  await mkdir(join(home, "workspace", "task"), { recursive: true });
  await writeFile(join(home, "workspace", "task", "chat.txt"), "hello");
  // Large enough to take space of its own on every disk format.
  await writeFile(join(home, "workspace", "task", "download.bin"), Buffer.alloc(100_000, 1));
  await mkdir(join(root, "disk"));
  const chat = (place = home) => readFile(join(place, "workspace", "task", "chat.txt"), "utf8");
  const options = {
    home,
    appRoot,
    open: async () => assert.equal(await chat(), "hello"),
    quiet: async () => {}
  };
  /** Ask for a move; `copy` stands for another disk, which a test has not got. */
  async function ask(target, { copy = true } = {}) {
    await requestMove(home, { target, bytes: 5 });
    if (copy) {
      const file = join(sideOf(home), "journal.json");
      await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), copy }));
    }
  }
  /** From here on each folder of `root` is a disk of its own: nothing is renamed from one to another. */
  function separateDisks() {
    const { rename: real } = fs;
    const diskOf = (path) => relative(root, path).split(sep)[0];
    t.mock.method(fs, "rename", async (from, to) => {
      if (diskOf(from) !== diskOf(to)) throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
      return real(from, to);
    });
  }
  return { root, home, disk: join(root, "disk"), chat, options, ask, separateDisks };
}
const isLink = (path) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;

for (const copy of [true, false])
  test(`data moves ${copy ? "to another disk" : "on its disk"}, twice, and the old places lead to it`, async (t) => {
    const { root, home, disk, chat, options, ask, separateDisks } = await fixture(t);
    if (copy) separateDisks();
    const [first, second] = [join(disk, "Formicand"), join(root, "other", "Formicand")];
    await mkdir(join(root, "other"));
    // A lock of the running backend stays with the process, not with the data.
    await mkdir(join(home, "runtime", "SingletonLock"));

    await ask(first, { copy });
    assert.deepEqual(dataHeld(home), { kind: "moving" });
    const stages = [];
    let bytes = 0;
    await moveData({
      ...options,
      onStage: (stage) => stages.push(stage),
      onBytes: (sum) => {
        bytes = sum;
      }
    });
    assert.deepEqual(stages, [...(copy ? ["copying"] : []), "switching", "opening", "cleaning"]);
    if (copy) assert.ok(bytes > 0);
    assert.equal(dataHeld(home), undefined);
    assert.equal(await realpath(home), first);
    if (posix) assert.equal((await stat(first)).mode & 0o777, 0o700, "closed to other people");
    if (copy) assert.equal(await chat(join(sideOf(home), "original")), "hello", "kept until the app runs");
    await assert.rejects(requestMove(home, { target: second, bytes: 0 }), { reason: "cleaning" });
    await finishMove(options);
    assert.ok(!existsSync(sideOf(home)));
    assert.equal(await chat(), "hello");
    assert.ok(!existsSync(join(first, "runtime", "backend-lifecycle.lock")));

    await ask(second, { copy });
    await moveData(options);
    await finishMove(options);
    assert.equal(await realpath(home), second);
    assert.ok(isLink(first), "chats and Git name that place");
    assert.equal(await chat(first), "hello");

    // And back to where only that link is left.
    const { dev } = await stat(disk);
    const target = await dataTarget(disk, { home, inspect: () => assert.fail(`one disk ${dev}`) });
    assert.equal(target, first);
    await ask(first, { copy });
    await moveData(options);
    await finishMove(options);
    assert.equal(await realpath(home), first);
    assert.ok(!isLink(first));
    assert.equal(await chat(second), "hello");
  });

test("a failure at any point leaves the data where it was and nothing in the new place", async (t) => {
  const { home, disk, chat, options, ask } = await fixture(t);
  const target = join(disk, "Formicand");
  const unmoved = async () => {
    assert.equal(dataHeld(home), undefined);
    assert.ok(!isLink(home));
    assert.equal(await chat(), "hello");
    assert.ok(!existsSync(target));
    await finishMove(options);
    assert.ok(!existsSync(sideOf(home)));
  };
  const fail = (error) => async () => {
    throw error;
  };

  await ask(target);
  const full = Object.assign(new Error("full"), { code: "ENOSPC" });
  await assert.rejects(moveData({ ...options, copyFolder: fail(full) }), { code: "ENOSPC" });
  await unmoved();

  // The app that asked does not leave, or its number belongs to another program by now.
  await ask(target);
  const running = new MoveStopped("running");
  await assert.rejects(moveData({ ...options, gone: fail(running) }), { reason: "running" });
  await unmoved();

  await ask(target);
  const abort = new AbortController();
  const stopped = moveData({
    ...options,
    signal: abort.signal,
    onStage: (stage) => stage === "copying" && abort.abort()
  });
  await assert.rejects(stopped, { reason: "stopped" });
  await unmoved();

  for (const copy of [true, false]) {
    await ask(target, { copy });
    await assert.rejects(moveData({ ...options, open: fail(new Error("no")) }), { reason: "unopened" });
    await unmoved();
  }

  // Something appeared there since it was chosen, and is not Formicand's to delete.
  for (const copy of [true, false]) {
    await ask(target, { copy });
    await mkdir(target);
    await writeFile(join(target, "mine.txt"), "mine");
    await assert.rejects(moveData(options), { reason: "taken" });
    assert.equal(await readFile(join(target, "mine.txt"), "utf8"), "mine");
    await rm(target, { recursive: true });
    await unmoved();
  }
});

test("a second move that fails leaves the data in its first new place", async (t) => {
  const { root, home, disk, chat, options, ask, separateDisks } = await fixture(t);
  const first = join(disk, "Formicand");
  await ask(first);
  await moveData(options);
  await finishMove(options);
  const second = join(root, "Formicand");
  for (const copy of [true, false]) {
    await ask(second, { copy });
    await assert.rejects(
      moveData({
        ...options,
        async open() {
          throw new Error("no");
        }
      }),
      { reason: "unopened" }
    );
    assert.equal(await realpath(home), first);
    assert.equal(await chat(), "hello");
    assert.ok(!existsSync(second));
  }
  // The way back to a place that only holds a link: when it fails, the link is there again.
  await ask(second);
  await moveData(options);
  await finishMove(options);
  for (const copy of [false, true]) {
    if (copy) separateDisks();
    await ask(first, { copy });
    await assert.rejects(moveData({ ...options, open: () => Promise.reject(new Error("no")) }));
    assert.equal(await realpath(home), second);
    assert.ok(isLink(first));
    assert.equal(await chat(first), "hello");
  }
});

test("a move cut short in copying starts over from the untouched data", async (t) => {
  const { home, disk, chat, options, ask } = await fixture(t);
  const target = join(disk, "Formicand");
  await ask(target);
  // As a power cut leaves it: half a copy, and the journal at that step.
  const file = join(sideOf(home), "journal.json");
  await writeFile(file, JSON.stringify({ ...readJournal(home), stage: "copying" }));
  await mkdir(join(target, "workspace"), { recursive: true });
  assert.deepEqual(dataHeld(home), { kind: "moving" });
  await assert.rejects(moveData(options), { reason: "interrupted" });
  assert.equal(dataHeld(home), undefined);
  assert.equal(await chat(), "hello");
  assert.ok(!existsSync(target));
});

for (const [copy, linked] of [
  [true, false],
  [true, true],
  [false, false],
  [false, true]
])
  for (const cutAfter of [1, 2, 3])
    test(`a switch cut short is finished (copy ${copy}, moved before ${linked}, step ${cutAfter})`, async (t) => {
      const { root, home, disk, chat, options, ask } = await fixture(t);
      let target = join(disk, "Formicand");
      if (linked) {
        await ask(target);
        await moveData(options);
        await finishMove(options);
        target = join(root, "Formicand");
      }
      await ask(target, { copy });
      const file = join(sideOf(home), "journal.json");
      const journal = { ...readJournal(home), stage: "switching" };
      const original = linked ? journal.from : join(sideOf(home), "original");
      const link = join(sideOf(home), "link");
      if (copy) await import("../dist/src/workspace/folder-copy.js").then((m) => m.copyFolder(home, target));
      await writeFile(file, JSON.stringify(journal));
      // Up to the link being ready, then the folder being renamed, then the link in place.
      const steps = [
        () => symlink(target, link, "junction"),
        async () => {
          if (copy && !linked) await rename(home, original);
          else if (!copy) await rename(journal.from, target);
        },
        async () => {
          await rm(home, { force: true });
          await rename(link, home);
        }
      ];
      for (const step of steps.slice(0, cutAfter)) await step();
      assert.deepEqual(dataHeld(home), { kind: "moving" });
      if (cutAfter < (copy && linked ? 3 : 2)) {
        // The data is still in use where it was, and may have been written to since.
        await assert.rejects(moveData(options), { reason: "interrupted" });
        assert.equal(await realpath(home), journal.from);
        assert.ok(!existsSync(target));
        assert.equal(dataHeld(home), undefined);
      } else {
        await moveData(options);
        assert.equal(await realpath(home), target);
      }
      assert.equal(await chat(), "hello");
    });

test("neither copy is deleted while the other cannot be reached", async (t) => {
  const { root, home, disk, chat, options, ask } = await fixture(t);
  const first = join(disk, "Formicand");
  await ask(first);
  await moveData(options);
  await finishMove(options);
  const [away, back] = [() => rename(disk, `${disk}-away`), () => rename(`${disk}-away`, disk)];

  // To another disk; the old one goes away and the new place does not open.
  const second = join(root, "Formicand");
  await ask(second);
  const open = async () => {
    await away();
    throw new Error("no");
  };
  await assert.rejects(moveData({ ...options, open }), { reason: "unopened" });
  assert.equal(await chat(second), "hello");
  assert.deepEqual(dataHeld(home), { kind: "moving" });
  await back();
  await assert.rejects(moveData({ ...options, open: () => Promise.reject(new Error("no")) }));
  assert.equal(await realpath(home), first);
  assert.ok(!existsSync(second));

  // On one disk, which goes away halfway: the usual path must not go back to a place that is empty now.
  const beside = join(disk, "Other");
  await ask(beside, { copy: false });
  await assert.rejects(moveData({ ...options, open }));
  assert.deepEqual(dataHeld(home), { kind: "moving" });
  await assert.rejects(moveData(options), { reason: "gone" });
  assert.deepEqual(dataHeld(home), { kind: "moving" });
  await back();
  await moveData(options);
  assert.equal(await realpath(home), beside);
  assert.equal(await chat(), "hello");
});

test("a data folder made anew during a move is not taken for the data", async (t) => {
  const { home, disk, chat, options, ask } = await fixture(t);
  const target = join(disk, "Formicand");
  await ask(target);
  await assert.rejects(
    moveData({ ...options, quiet: () => Promise.reject(new Error("busy")), open: async () => assert.fail() })
  );
  // Held at the new place; now the link is lost and something starts over at the usual path.
  await rm(home);
  await mkdir(join(home, "runtime"), { recursive: true });
  await assert.rejects(moveData(options));
  assert.deepEqual(dataHeld(home), { kind: "moving" });
  assert.equal(await chat(target), "hello");
  assert.equal(await chat(join(sideOf(home), "original")), "hello");
});

test("a backend that still runs on the new place ends before the data goes back", async (t) => {
  const { home, disk, chat, options, ask } = await fixture(t);
  const target = join(disk, "Formicand");
  const open = () => Promise.reject(new Error("no"));
  await ask(target);
  await assert.rejects(moveData({ ...options, open, quiet: () => Promise.reject(new Error("busy")) }));
  assert.equal(await chat(target), "hello", "not deleted from under it");
  assert.equal(await realpath(home), target);
  assert.deepEqual(dataHeld(home), { kind: "moving" });
  let ended = 0;
  const quiet = async () => {
    assert.equal(await realpath(home), target);
    ended++;
  };
  await assert.rejects(moveData({ ...options, open, quiet }), { reason: "unopened" });
  assert.equal(ended, 1);
  assert.ok(!isLink(home));
  assert.equal(await chat(), "hello");
});

test("an old disk that is away keeps its copy until it is back, and does not stop another move", async (t) => {
  const { root, home, disk, chat, options, ask } = await fixture(t);
  const [first, second] = [join(disk, "Formicand"), join(root, "Formicand")];
  await ask(first);
  await moveData(options);
  await finishMove(options);
  await ask(second);
  await moveData(options);
  await rename(disk, `${disk}-away`);
  await finishMove(options);
  assert.equal(readJournal(home).stage, "cleaning");
  await rename(`${disk}-away`, disk);
  await finishMove(options);
  assert.ok(isLink(first));
  assert.equal(await chat(first), "hello");
  assert.ok(!existsSync(sideOf(home)));

  await ask(first);
  await moveData(options);
  await rename(join(root, "Formicand"), join(root, "gone"));
  await mkdir(join(root, "third"));
  await requestMove(home, { target: join(root, "third", "Formicand"), bytes: 5 });
  assert.equal(readJournal(home).stage, "requested");
});

test("what stands at the new place since it was chosen is left alone", async (t) => {
  const { root, home, disk, chat, options, ask } = await fixture(t);
  const target = join(disk, "Formicand");
  await mkdir(join(root, "mine"));
  for (const make of [() => symlink(join(root, "mine"), target, "junction"), () => writeFile(target, "mine")])
    for (const copy of [true, false]) {
      await make();
      await ask(target, { copy });
      await assert.rejects(moveData(options), { reason: "taken" });
      assert.ok(lstatSync(target));
      assert.equal(dataHeld(home), undefined);
      assert.equal(await chat(), "hello");
      await rm(target);
    }
});

test("the link left in an old place is put back when the way back is cut short", async (t) => {
  const { root, home, disk, chat, options, ask } = await fixture(t);
  const [first, second] = [join(disk, "Formicand"), join(root, "Formicand")];
  for (const target of [first, second]) {
    await ask(target);
    await moveData(options);
    await finishMove(options);
  }
  await ask(first);
  await rm(first);
  await mkdir(first);
  await writeFile(
    join(sideOf(home), "journal.json"),
    JSON.stringify({ ...readJournal(home), returns: true, stage: "copying" })
  );
  await assert.rejects(moveData(options), { reason: "interrupted" });
  assert.ok(isLink(first));
  assert.equal(await chat(first), "hello");
});

test("a journal that cannot be read holds the data", async (t) => {
  const { home, disk, ask } = await fixture(t);
  await ask(join(disk, "Formicand"));
  const file = join(sideOf(home), "journal.json");
  for (const text of ["{", "{}", JSON.stringify({ ...readJournal(home), stage: "other" })]) {
    await writeFile(file, text);
    assert.equal(dataHeld(home).kind, "damaged");
    assert.equal(dataHeld(home).place, file);
  }
});

test("the data is not opened, nor made anew, while its disk is away", async (t) => {
  const { home, disk, chat, options, ask } = await fixture(t);
  const target = join(disk, "Formicand");
  await ask(target);
  await moveData(options);
  await finishMove(options);
  await rename(disk, `${disk}-away`);
  assert.deepEqual(dataHeld(home), { kind: "missing", place: target });
  await rename(`${disk}-away`, disk);
  assert.equal(dataHeld(home), undefined);
  assert.equal(await chat(), "hello");
});

test("the original is only deleted while the data is in its new place", async (t) => {
  const { home, disk, options, ask } = await fixture(t);
  const target = join(disk, "Formicand");
  await ask(target);
  await moveData(options);
  const original = join(sideOf(home), "original");
  await rename(target, `${target}-gone`);
  await assert.rejects(finishMove(options), /旧位置的数据没有删除/);
  await rename(`${target}-gone`, target);
  await cancelMove(home);
  await assert.rejects(finishMove(options), /没登记的数据/);
  assert.ok(existsSync(join(original, "workspace", "task", "chat.txt")));
});

test("no backend starts on the data while it moves, and a running one stops the move", async (t) => {
  const { home, disk, options, ask } = await fixture(t);
  await ask(join(disk, "Formicand"));
  const lock = join(home, "runtime", "backend-lifecycle");
  const copyFolder = async () => {
    await assert.rejects(
      withFileLock(lock, async () => {}, { timeoutMs: 100 }),
      /timed out acquiring file lock/
    );
    throw new Error("seen");
  };
  await assert.rejects(moveData({ ...options, copyFolder }), /seen/);
});

test("only a lasting local disk with room, away from other programs, takes the data", async (t) => {
  const { root, home, disk } = await fixture(t);
  const other = (found) => ({
    home,
    inspect: async () => ({ format: "apfs", ...found })
  });
  const refused = (picked, options, reason) => assert.rejects(dataTarget(picked, options), { reason });
  assert.equal(await dataTarget(disk, { home }), disk, "a new folder is used as it is");
  await writeFile(join(disk, "a.txt"), "a");
  assert.equal(await dataTarget(disk, { home }), join(disk, "Formicand"));
  await mkdir(join(disk, "Formicand"));
  assert.equal(await dataTarget(disk, { home }), join(disk, "Formicand"), "an empty one is free");
  await writeFile(join(disk, "Formicand", "b.txt"), "b");
  assert.equal(await dataTarget(disk, { home }), join(disk, "Formicand Data"));
  await mkdir(join(disk, "Formicand Data"));
  await writeFile(join(disk, "Formicand Data", "c.txt"), "c");
  await refused(disk, { home }, "taken");

  await refused(home, { home }, "same");
  await refused(join(home, "workspace"), { home }, "inside");
  await refused(disk, { home, programs: [root] }, "program");
  await mkdir(join(root, "Library", "Mobile Documents", "x"), { recursive: true });
  await refused(join(root, "Library", "Mobile Documents", "x"), { home }, "synchronized");
  assert.equal(synchronized(join(root, "Dropbox", "x"), {}), true);
  assert.equal(synchronized(join(root, "one", "x"), { OneDrive: join(root, "one") }), true);
  assert.equal(synchronized(join(root, "one", "x"), {}), false);
  for (const name of ["dropbox", "iCloud Drive", "Google Drive", "OneDrive - Work"])
    assert.equal(synchronized(join(root, name, "x"), {}), true, name);
  assert.equal(synchronized(join(root, "My Dropbox Notes"), {}), false);
  assert.deepEqual(
    (await readdir(disk)).filter((name) => name.startsWith(".")),
    [],
    "the trial left nothing"
  );

  if (!posix) return;
  // Emptied when the move is over, and there from an earlier one that could not be tidied up.
  const beside = join(sideOf(home), "mine");
  await mkdir(beside, { recursive: true });
  for (const inside of [beside, sideOf(home)]) await refused(inside, { home }, "inside");
  await rm(sideOf(home), { recursive: true });

  // An own folder where nothing can be put beside it takes the data inside.
  const own = join(root, "closed", "own");
  await mkdir(own, { recursive: true });
  await chmod(join(root, "closed"), 0o500);
  assert.equal(await dataTarget(own, { home }), join(own, "Formicand"));
  await chmod(join(root, "closed"), 0o700);
  // `/dev` is another file system everywhere, though nobody may write to it.
  await refused("/dev", other({}), "readonly");
});

test("data that is in the folder a move works in is never deleted with it", async (t) => {
  const { home, chat, options } = await fixture(t);
  const target = join(sideOf(home), "data");
  await mkdir(sideOf(home));
  await rename(home, target);
  await symlink(target, home, "junction");
  await assert.rejects(finishMove(options), /没有删除/);
  assert.equal(await chat(), "hello");
});

for (const [linked, copy] of [
  [true, false],
  [false, false],
  [false, true]
])
  test(`a folder made anew where the data was is not taken for it (moved before ${linked}, copy ${copy})`, async (t) => {
    const { root, home, disk, chat, options, ask } = await fixture(t);
    if (linked) {
      await ask(join(disk, "Formicand"));
      await moveData(options);
      await finishMove(options);
    }
    const target = join(root, "Formicand");
    await ask(target, { copy });
    const journal = readJournal(home);
    const { from } = journal;
    // Cut short after the data had left and before the usual path led to it.
    if (copy) {
      await fs.cp(from, target, { recursive: true });
      await rename(from, join(sideOf(home), "original"));
    } else await rename(from, target);
    await writeFile(join(sideOf(home), "journal.json"), JSON.stringify({ ...journal, stage: "switching" }));
    await mkdir(from);
    await writeFile(join(from, "new.txt"), "someone else's");
    await assert.rejects(moveData(options));
    assert.deepEqual(dataHeld(home), { kind: "moving" });
    assert.equal(await chat(target), "hello");
    assert.equal(await readFile(join(from, "new.txt"), "utf8"), "someone else's");

    await rm(join(from, "new.txt"));
    await moveData(options);
    assert.equal(await realpath(home), target);
    assert.equal(await chat(), "hello");
  });

test("half a copy never takes the place of the data", async (t) => {
  const { home, disk, chat, options, ask } = await fixture(t);
  const target = join(disk, "Formicand");
  await ask(target);
  const file = join(sideOf(home), "journal.json");
  await writeFile(file, JSON.stringify({ ...readJournal(home), stage: "copying" }));
  await mkdir(target);
  await mkdir(join(sideOf(home), "original"));
  await assert.rejects(moveData(options), { reason: "gone" });
  assert.ok(!isLink(home));
  assert.equal(await chat(), "hello");

  // Left there without a journal it stands in the way of a move, not of the app.
  await cancelMove(home);
  assert.equal(dataHeld(home), undefined);
  await assert.rejects(requestMove(home, { target, bytes: 0 }), /没登记的数据/);
});

test("giving up before the copy has begun ends it there", async (t) => {
  const { home, disk, options, ask } = await fixture(t);
  await ask(join(disk, "Formicand"));
  const abort = new AbortController();
  await assert.rejects(
    moveData({
      ...options,
      signal: abort.signal,
      onStage: (stage) => stage === "copying" && abort.abort(),
      copyFolder: () => assert.fail("copied")
    }),
    { reason: "stopped" }
  );
  assert.equal(dataHeld(home), undefined);
  assert.ok(!existsSync(join(disk, "Formicand")));
});

test("an old disk that went away while its copy was being deleted is taken up again", async (t) => {
  const { root, home, disk, chat, options, ask } = await fixture(t);
  const [first, second] = [join(disk, "Formicand"), join(root, "Formicand")];
  for (const target of [first, second]) {
    await ask(target);
    await moveData(options);
    if (target === first) await finishMove(options);
  }
  await assert.rejects(finishMove({ ...options, remove: () => Promise.reject(new Error("away")) }));
  await rename(disk, `${disk}-away`);
  await finishMove(options);
  assert.equal(readJournal(home).stage, "cleaning", "not forgotten");
  await rename(`${disk}-away`, disk);
  await finishMove(options);
  assert.ok(isLink(first));
  assert.equal(await chat(first), "hello");
  assert.ok(!existsSync(sideOf(home)));
});

test("a deletion ends with the app that asked for it", async (t) => {
  const { root } = await fixture(t);
  const folder = join(root, "many");
  for (let part = 0; part < 20; part++) {
    await mkdir(join(folder, `${part}`), { recursive: true });
    await Promise.all(
      Array.from({ length: 300 }, (_, file) => writeFile(join(folder, `${part}`, `${file}`), ""))
    );
  }
  const run = (request) =>
    spawnSync(
      process.execPath,
      [join(appRoot, "dist/src/workspace/disk-usage-process.js"), JSON.stringify(request)],
      { input: "", encoding: "utf8" }
    );
  assert.equal(run({ remove: folder, attached: true }).status, 1);
  assert.ok(existsSync(folder));
  assert.equal(run({ remove: folder }).status, 0, "the backend's own go on without an input");
  assert.ok(!existsSync(folder));
});

test("an empty folder made where the data was does not keep it from going back", async (t) => {
  const { home, disk, chat, options, ask } = await fixture(t);
  const target = join(disk, "Formicand");
  await ask(target);
  await writeFile(
    join(sideOf(home), "journal.json"),
    JSON.stringify({ ...readJournal(home), stage: "switching" })
  );
  // Cut short after the data had left; the copy went with its disk.
  await rename(home, join(sideOf(home), "original"));
  await mkdir(home);
  await assert.rejects(moveData(options), { reason: "gone" });
  assert.equal(dataHeld(home), undefined);
  assert.ok(!isLink(home));
  assert.equal(await chat(), "hello");
});

test("the link is still left when the app ended just after the old copy was deleted", async (t) => {
  const { root, home, disk, chat, options, ask } = await fixture(t);
  const [first, second] = [join(disk, "Formicand"), join(root, "Formicand")];
  for (const target of [first, second]) {
    await ask(target);
    await moveData(options);
    if (target === first) await finishMove(options);
  }
  await rm(first, { recursive: true });
  await writeFile(
    join(sideOf(home), "journal.json"),
    JSON.stringify({ ...readJournal(home), removed: true })
  );
  await finishMove(options);
  assert.ok(isLink(first));
  assert.equal(await chat(first), "hello");
  assert.ok(!existsSync(sideOf(home)));
});

test("the usual path is not turned to a folder made since in the old place", async (t) => {
  const { root, home, disk, chat, options, ask } = await fixture(t);
  const [first, second] = [join(disk, "Formicand"), join(root, "Formicand")];
  await ask(first);
  await moveData(options);
  await finishMove(options);
  await ask(second, { copy: false });
  const open = async () => {
    await mkdir(first);
    await writeFile(join(first, "new.txt"), "someone else's");
    throw new Error("no");
  };
  await assert.rejects(moveData({ ...options, open }), { reason: "unopened" });
  assert.equal(await realpath(home), second);
  assert.equal(await chat(), "hello");
  assert.deepEqual(dataHeld(home), { kind: "moving" });
  await rm(join(first, "new.txt"));
  await assert.rejects(moveData({ ...options, open: () => Promise.reject(new Error("no")) }));
  assert.equal(await realpath(home), first);
  assert.equal(await chat(), "hello");
});

test("a folder made in the old place after the old copy was deleted is left alone", async (t) => {
  const { root, home, disk, options, ask } = await fixture(t);
  const [first, second] = [join(disk, "Formicand"), join(root, "Formicand")];
  for (const target of [first, second]) {
    await ask(target);
    await moveData(options);
    if (target === first) await finishMove(options);
  }
  await rm(first, { recursive: true });
  const file = join(sideOf(home), "journal.json");
  await writeFile(file, JSON.stringify({ ...readJournal(home), removed: true }));
  await mkdir(first);
  await writeFile(join(first, "new.txt"), "someone else's");
  await finishMove(options);
  assert.equal(await readFile(join(first, "new.txt"), "utf8"), "someone else's");
  assert.ok(!existsSync(sideOf(home)));
});
