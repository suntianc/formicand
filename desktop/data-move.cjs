const { spawn } = require("node:child_process");
const syncFs = require("node:fs");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { pathToFileURL } = require("node:url");
const { contains, isEmpty, leadsTo, lookAt, makePrivateFolder, sideOf } = require("./data-place.cjs");

/**
 * Moving the data folder.
 *
 * The app keeps its own browser profile in the data folder, so the folder
 * cannot move while the app runs. The app only writes down what was asked and
 * restarts; the next start does the move before anything opens the data
 * (data-move-window.cjs). Afterwards the usual path is a link to the new
 * place, the one record of where the data is: the CLI, the Agents and every
 * path stored earlier go through it.
 *
 * `<data folder>.move` beside the data holds the journal, and for a while the
 * link and the original. Each step is written down before it is taken, so a
 * start after a crash or a power cut either finishes or goes back. The
 * original is deleted only after the backend has opened the data in its new
 * place and the app is running on it.
 */

const journalOf = (home) => path.join(sideOf(home), "journal.json");
/** What belongs to a running process: the locks of the backend and of the browser engine. */
const BACKEND_LOCK = path.join("runtime", "backend-lifecycle.lock");
const RUNNING = [BACKEND_LOCK, "SingletonLock", "SingletonCookie", "SingletonSocket", "lockfile"];
/** Another program has a file open, which Windows lets nobody move. */
const HELD = ["EBUSY", "EPERM", "EACCES"];

/** The move did not happen, for a reason the window words; the data is where it was. */
class MoveStopped extends Error {
  constructor(reason, options) {
    super(`The data was not moved: ${reason}`, options);
    this.reason = reason;
  }
}

const STAGES = ["requested", "copying", "switching", "opening", "cleaning"];
const isPlace = (place) => typeof place === "string" && path.isAbsolute(place);

function parseJournal(raw) {
  const journal = JSON.parse(raw);
  if (
    journal?.version !== 1 ||
    !STAGES.includes(journal.stage) ||
    ![journal.from, journal.target].every(isPlace)
  )
    throw new Error("数据移动记录的内容不完整");
  return journal;
}
function readJournal(home) {
  let raw;
  try {
    raw = syncFs.readFileSync(journalOf(home), "utf8");
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  }
  return parseJournal(raw);
}
async function writeJournal(home, journal) {
  const file = journalOf(home);
  await fs.mkdir(sideOf(home), { recursive: true, mode: 0o700 });
  await fs.writeFile(`${file}.tmp`, JSON.stringify(journal), { mode: 0o600, flush: true });
  await patiently(() => fs.rename(`${file}.tmp`, file));
  // The step it names moves folders, which a power cut must not leave done while the journal is not.
  if (process.platform !== "win32") {
    const folder = await fs.open(sideOf(home));
    try {
      await folder.sync();
    } finally {
      await folder.close();
    }
  }
  return journal;
}

/**
 * Why the app may not open its data yet, asked before it opens anything:
 * a move is due or was cut short, or the disk the data was moved to is away.
 * Opening it regardless would start over with an empty folder.
 */
function dataHeld(home) {
  let journal;
  try {
    journal = readJournal(home);
  } catch (error) {
    // Whatever it said may have been half done, so neither place is safe to open or to delete.
    return { kind: "damaged", place: journalOf(home), message: error.message };
  }
  if (journal && journal.stage !== "cleaning") return { kind: "moving" };
  if (syncFs.lstatSync(home, { throwIfNoEntry: false })?.isSymbolicLink() && !syncFs.existsSync(home))
    return { kind: "missing", place: path.resolve(path.dirname(home), syncFs.readlinkSync(home)) };
}

/** Fails while the original of the last move is still to be deleted, which that move's journal is for. */
async function checkMovable(home) {
  const journal = readJournal(home);
  if (!journal && (await isFolder(originalIn(home)))) throw unlisted(home);
  if (!journal) return;
  // One on a disk that is away would stand in the way for ever. It stays there when that disk comes back.
  if (journal.stage === "cleaning" && (await originalAway(journal))) return;
  throw new MoveStopped("cleaning");
}

/** Whether renaming does not get a folder from `from` to `target`. Only trying tells: a disk can be there twice. */
async function needsCopy(from, target) {
  let trial;
  try {
    trial = await fs.mkdtemp(path.join(path.dirname(from), ".formicand-"));
  } catch (error) {
    if (["EACCES", "EPERM", "EROFS"].includes(error.code)) return true;
    throw error;
  }
  const there = path.join(path.dirname(target), path.basename(trial));
  try {
    await fs.rename(trial, there);
  } catch (error) {
    await fs.rmdir(trial);
    if (error.code === "EXDEV") return true;
    throw error;
  }
  await fs.rmdir(there);
  return false;
}

/** Write down that the data is to move to `target`, a place `dataTarget` allowed; the next start does it. */
async function requestMove(home, { target, bytes }) {
  await checkMovable(home);
  const linked = (await fs.lstat(home)).isSymbolicLink();
  const from = linked ? await fs.realpath(home) : home;
  const copy = await needsCopy(from, target);
  // The data was there before, and a link still leads from there to where it is now.
  const returns = Boolean((await lookAt(target))?.isSymbolicLink());
  await writeJournal(home, {
    version: 1,
    stage: "requested",
    from,
    target,
    linked,
    copy,
    returns,
    bytes,
    pid: process.pid,
    at: Date.now()
  });
}
/** Only the journal: this app's own window may still use the rest, which `finishMove` takes away. */
const cancelMove = (home) => fs.rm(journalOf(home), { force: true });

/** Copy in a process of its own, which can read inside `.asar` files and keeps the window responsive. */
function copyData({ appRoot, from, target, signal, onBytes }) {
  const request = { from, to: target, skip: RUNNING.map((name) => path.join(from, name)) };
  const child = spawn(
    process.execPath,
    [path.join(appRoot, "dist/src/workspace/folder-copy-process.js"), JSON.stringify(request)],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", UV_THREADPOOL_SIZE: "16" },
      // It ends when its input does, so it never outlives this app.
      stdio: ["pipe", "pipe", "inherit"],
      windowsHide: true
    }
  );
  const stop = () => child.kill();
  signal?.addEventListener("abort", stop, { once: true });
  return new Promise((resolve, reject) => {
    let outcome;
    child.once("error", reject);
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (!line.startsWith("{")) return console.warn("复制数据的进程输出", line);
      const said = JSON.parse(line);
      if ("bytes" in said) onBytes(said.bytes);
      else outcome = said;
    });
    child.once("close", () => {
      signal?.removeEventListener("abort", stop);
      if (signal?.aborted) reject(new MoveStopped("stopped"));
      else if (outcome?.done) resolve();
      else
        reject(Object.assign(new Error(outcome?.error.message ?? "复制数据的进程意外退出"), outcome?.error));
    });
  });
}

/** Delete a folder with whatever Agents left in it. */
function removeFolder({ appRoot, folder }) {
  const child = spawn(
    process.execPath,
    [
      path.join(appRoot, "dist/src/workspace/disk-usage-process.js"),
      JSON.stringify({ remove: folder, attached: true })
    ],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      // It ends when its input does: the next start of the app deletes again, and two would meet there.
      stdio: ["pipe", "pipe", "inherit"],
      windowsHide: true
    }
  );
  let said = "";
  child.stdout.on("data", (chunk) => {
    said += chunk;
  });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) return reject(new Error("删除文件的进程意外退出"));
      const answer = JSON.parse(said);
      if ("error" in answer) reject(new Error(answer.error));
      else resolve();
    });
  });
}

/** End the backend a failed opening left on the data, before the folder is taken from under it. */
async function endBackend({ appRoot, home }) {
  const { backendStatus, stopBackend } = await import(
    pathToFileURL(path.join(appRoot, "dist/src/cli/backend.js")).href
  );
  const env = { ...process.env, FORMICAND_HOME: home };
  const idle = ["absent", "stale", "stopped"];
  if (idle.includes((await backendStatus(env)).state)) return;
  const { state } = await stopBackend(env);
  if (!idle.includes(state)) throw new Error(`后台没有停止：${state}`);
}

/** The app that asked for the move has left; its browser engine writes to the data until then. */
async function appGone({ pid, at }) {
  // After a restart of the computer that number may be another program's.
  if (!pid || pid === process.pid || at < Date.now() - os.uptime() * 1000) return;
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error.code === "EPERM";
    }
  };
  for (let tries = 0; alive(); tries++) {
    if (tries === 120) throw new MoveStopped("running");
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  // The engine's own processes end just after it.
  await new Promise((resolve) => setTimeout(resolve, 1000));
}

/** Run `action` with no backend on this data, and none able to start. */
async function withoutBackend({ appRoot, home }, action) {
  const load = (file) => import(pathToFileURL(path.join(appRoot, "dist/src", file)).href);
  const [{ withFileLock }, { backendStatus }] = [
    await load("storage/file-lock.js"),
    await load("cli/backend.js")
  ];
  return withFileLock(path.join(home, "runtime", "backend-lifecycle"), async () => {
    const { state } = await backendStatus({ ...process.env, FORMICAND_HOME: home });
    if (state !== "absent" && state !== "stale") throw new MoveStopped("running");
    return action();
  });
}

async function patiently(action, tries = 40) {
  for (;;) {
    try {
      return await action();
    } catch (error) {
      if (process.platform !== "win32" || !HELD.includes(error.code) || !--tries) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}
const undecided = (one, other) => new Error(`${one} 和 ${other} 里都有文件，不能确定哪一份是数据`);
const isFolder = async (place) => Boolean((await lookAt(place))?.isDirectory());

async function moveFolder(from, to) {
  try {
    await patiently(() => fs.rename(from, to));
  } catch (error) {
    if (HELD.includes(error.code)) throw new MoveStopped("held", { cause: error });
    throw error;
  }
}

/** Make the usual path lead to `target`; nothing or another link is there now. */
async function pointHome(home, target) {
  const link = path.join(sideOf(home), "link");
  await fs.rm(link, { force: true });
  // A junction needs no special right on Windows; elsewhere the kind is ignored.
  await fs.symlink(target, link, "junction");
  if (process.platform === "win32" && (await lookAt(home))?.isSymbolicLink())
    await patiently(() => fs.unlink(home));
  await patiently(() => fs.rename(link, home));
}

/** Leave a link to `target` at `place`, where the data was and nothing is now. That may be another disk. */
const leaveLink = (target, place) => fs.symlink(target, place, "junction");

/** Delete a folder if nothing is in it; whether it was. */
async function dropEmpty(folder) {
  if (!(await isEmpty(folder))) return false;
  await fs.rm(path.join(folder, ".DS_Store"), { force: true });
  await fs.rmdir(folder);
  return true;
}

/** Leave nothing at `target`: it was missing, empty, or a link back to the data. Anything else is new there. */
async function clearTarget(target, from) {
  const found = await lookAt(target);
  if (!found) return;
  if (found.isSymbolicLink() && (await leadsTo(target, from))) return fs.unlink(target);
  if (!found.isDirectory() || !(await dropEmpty(target))) throw new MoveStopped("taken");
}

const originalIn = (home) => path.join(sideOf(home), "original");
const unlisted = (home) => new Error(`${originalIn(home)} 里有没登记的数据，没有删除`);
const originalOf = (home, journal) => (journal.linked ? journal.from : originalIn(home));

/** The original is on another disk than the data was moved to, and gone without having been deleted: that disk is away. */
const originalAway = async ({ linked, copy, removed, from }) =>
  linked && copy && !removed && !(await isFolder(from));

/** Whether the data is at `target` and in use from there; a link at `target` only leads back to it. */
const arrived = async (home, target) => (await isFolder(target)) && (await leadsTo(home, target));

/** Whether the data is where it was and in use from there. A folder made in that place since is not it. */
async function untouched(home, { stage, from, target, linked, copy }) {
  if (!(await isFolder(from)) || !(await leadsTo(home, from))) return false;
  // Only a copy from elsewhere than the usual path leaves the original where it is.
  return stage === "requested" || (linked && copy) || !(await isFolder(copy ? originalIn(home) : target));
}

/** Move the data from `from` to `to`, unless it is there already and `from` was only made anew. */
async function takeAway(from, to) {
  if (!(await isFolder(from))) return;
  if ((await isFolder(to)) && !(await dropEmpty(to))) {
    if (await dropEmpty(from)) return;
    throw undecided(from, to);
  }
  await moveFolder(from, to);
}

/** From here on the usual path leads to the new place. Runs again from any point it was cut short at. */
async function switchOver(home, journal) {
  const { from, target, linked, copy } = journal;
  if (await arrived(home, target)) return;
  if (copy) {
    if (!(await isFolder(target))) throw new MoveStopped("gone");
    if (!linked) await takeAway(home, originalIn(home));
  } else if (await isFolder(from)) {
    await takeAway(from, target);
  } else if (!(await isFolder(target))) throw new MoveStopped("gone");
  // The folders around the usual path keep other people out; those around the new place need not.
  if (process.platform !== "win32") await fs.chmod(target, 0o700);
  await pointHome(home, target);
  // Held for this move at the usual path, which has stopped leading to the original.
  if (copy) await fs.rm(path.join(originalOf(home, journal), BACKEND_LOCK), { recursive: true, force: true });
}

/** Undo `switchOver`, however far it got. Changes nothing when the original cannot be reached. */
async function switchBack(home, journal) {
  const { from, target, linked, copy } = journal;
  const kept = copy ? originalOf(home, journal) : target;
  // Made anew since; the data goes back in its place.
  if (kept !== from && (await isFolder(kept)) && (await isFolder(from)))
    if (!(await dropEmpty(from)) && !(await dropEmpty(kept))) throw undecided(from, kept);
  const away = !(await isFolder(from));
  if (away && !(await isFolder(kept))) throw new Error(`原来的数据不在 ${kept}`);
  if (!linked && (await lookAt(home))?.isSymbolicLink()) await fs.unlink(home);
  if (away) {
    await moveFolder(kept, from);
    // Held for this move when the folder was taken away, so nobody released it there.
    await fs.rm(path.join(from, BACKEND_LOCK), { recursive: true, force: true });
  }
  if (linked && !(await leadsTo(home, from))) await pointHome(home, from);
}

/**
 * Do the move that was asked for, or bring one that was cut short to an end.
 * `open` starts the backend on the data in its new place and fails when it
 * does not serve. A failure leaves the data where it was, except one that
 * keeps the journal (`dataHeld` still says so): that one can be tried again.
 */
async function moveData({ home, appRoot, open, signal, onStage = () => {}, onBytes = () => {}, ...ports }) {
  const {
    copyFolder = copyData,
    remove = (folder) => removeFolder({ appRoot, folder }),
    alone = (action) => withoutBackend({ appRoot, home }, action),
    quiet = () => endBackend({ appRoot, home }),
    gone = appGone
  } = ports;
  let journal = readJournal(home);
  const { from, target, copy } = journal;
  const enter = async (stage) => {
    journal = await writeJournal(home, { ...journal, stage });
    onStage(stage);
  };
  /** Take away what the move left, now that the data is in use where it was. Never before. */
  async function giveUp() {
    if (!(await untouched(home, journal))) throw new Error(`原来的数据没有回到 ${from}`);
    try {
      // The copy is not worth keeping; what cannot be deleted, as on a disk that went away, stays behind.
      if (copy && journal.stage !== "requested" && (await isFolder(target))) await remove(target);
      if (journal.returns && !(await lookAt(target)) && (await isFolder(path.dirname(target))))
        await leaveLink(from, target);
    } catch (error) {
      console.warn("没能清掉移动留下的文件", target, error.message);
    }
    await cancelMove(home);
  }

  if (journal.stage !== "requested" && (await untouched(home, journal))) {
    // Cut short before the switch. Something may have written to the data since, so the copy does not count.
    onStage("stopping");
    await giveUp();
    throw new MoveStopped("interrupted");
  }
  // Whatever became of the data, half a copy never takes its place.
  if (journal.stage === "copying") throw new MoveStopped("gone");
  try {
    if (journal.stage === "requested") {
      await gone(journal);
      await alone(async () => {
        await clearTarget(target, from);
        if (copy) {
          await enter("copying");
          await makePrivateFolder(target);
          // Asked for meanwhile, which the copy would not hear of.
          if (signal?.aborted) throw new MoveStopped("stopped");
          await copyFolder({ appRoot, from, target, signal, onBytes });
        }
        await enter("switching");
        await switchOver(home, journal);
      });
    } else {
      onStage("switching");
      await switchOver(home, journal);
    }
    if (journal.stage === "opening") onStage("opening");
    else await enter("opening");
    try {
      await open();
    } catch (error) {
      throw new MoveStopped("unopened", { cause: error });
    }
  } catch (error) {
    onStage("stopping");
    try {
      if (await arrived(home, target)) await quiet();
      if (!(await untouched(home, journal))) await switchBack(home, journal);
      await giveUp();
    } catch (failure) {
      // The journal stays, and with it the way to finish or go back later.
      console.warn("没能退回原来的位置", failure.message);
    }
    throw error;
  }
  await enter("cleaning");
}

/**
 * Delete the original once the app runs on the moved data, and leave a link
 * in its place when it was not at the usual path: chats and Git name that
 * place too. Also takes away what a window without a move left. Runs again at
 * the next start when it is cut short.
 */
async function finishMove({ home, appRoot, remove = (folder) => removeFolder({ appRoot, folder }) }) {
  const journal = readJournal(home);
  if (journal) {
    if (journal.stage !== "cleaning") return;
    const { from, target, linked, copy } = journal;
    // Never the only copy: the app has to be running on the other one.
    if (!(await arrived(home, target))) throw new Error(`数据不在 ${target}，旧位置的数据没有删除`);
    // Kept for when that disk is back: the paths stored earlier would find the old data there.
    if (await originalAway(journal)) return;
    // Before the journal, or a deletion cut short would not be taken up again.
    const original = originalOf(home, journal);
    // Once deleted, whatever stands there is someone else's.
    if (copy && !journal.removed && (await isFolder(original)) && !(await leadsTo(original, target))) {
      await remove(original);
      await writeJournal(home, { ...journal, removed: true });
    }
    if (linked && !(await lookAt(from)) && (await isFolder(path.dirname(from))))
      await leaveLink(target, from);
  } else if (await isFolder(originalIn(home))) throw unlisted(home);
  if (!(await lookAt(sideOf(home)))) return;
  if (contains(await fs.realpath(sideOf(home)), await fs.realpath(home)))
    throw new Error(`数据在 ${sideOf(home)} 里，没有删除`);
  await remove(sideOf(home));
}

module.exports = {
  MoveStopped,
  cancelMove,
  checkMovable,
  dataHeld,
  finishMove,
  moveData,
  readJournal,
  requestMove,
  sideOf
};
