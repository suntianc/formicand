import { mkdir, readFile, rm, stat, writeFile, utimes } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isWindowsSharingError } from "../kit/replace-open-file.js";
import { goneSince } from "../runtime/process-identity.js";
import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";

export interface FileLockOptions {
  retryMs?: number;
  staleMs?: number;
  timeoutMs?: number;
  heartbeatMs?: number;
  /**
   * Reclaim a dead, verified local owner; active owners never expire in this
   * mode.
   *
   * Defaults to on: these locks guard files under a local data root, and their
   * holders are local processes — a backend, a Main or a delegated agent — any
   * of which can be killed between taking the lock and releasing it. Waiting
   * out the stale TTL for such a holder stalls every reader of the file (a
   * task detail read waits on the task record and the queue), so recovery is
   * the default and a caller must opt out to keep the old behaviour.
   */
  recoverDeadOwner?: boolean;
}

interface LockOwner {
  token: string;
  pid: number;
  host?: string;
  acquiredAt?: string;
  /** When its process began, by the clock of that moment. */
  startedAt?: string;
}
async function readOwner(path: string): Promise<{ owner?: LockOwner; raw?: string }> {
  try {
    const raw = await readFile(path, "utf8");
    let value: Partial<LockOwner> | null;
    try {
      value = JSON.parse(raw) as Partial<LockOwner> | null;
      // eslint-disable-next-line no-restricted-syntax -- owner.json 可能被并发写入者截断或损坏，此时没有可用的 owner 记录，只把原始文本交给调用方做一致性比较
    } catch {
      return { raw };
    }
    if (
      !value ||
      typeof value.token !== "string" ||
      !value.token ||
      !Number.isInteger(value.pid) ||
      (value.pid ?? 0) <= 0 ||
      (value.host !== undefined && typeof value.host !== "string") ||
      (value.acquiredAt !== undefined && typeof value.acquiredAt !== "string") ||
      (value.startedAt !== undefined && typeof value.startedAt !== "string")
    )
      return { raw };
    return { owner: value as LockOwner, raw };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}
function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
/** When this process began, as an owner writes it down. */
const STARTED_AT = new Date(performance.timeOrigin).toISOString();
/** How long a caller waits for the same owner before it asks the system who has that number now. */
const DOUBT_MS = 2_000;

/**
 * Tells one caller whether the process that took a lock still runs. A number
 * alone does not: after the machine lost power it may belong to another
 * program, which would hold the lock for as long as that runs. Asking when the
 * process began starts a program, so it is asked only of an owner that keeps
 * the caller waiting, and seldom. An owner is gone only when that number's
 * process began after both times it wrote down: a clock set back since would
 * put the later one, when it took the lock, before its own beginning.
 */
type OwnerAlive = (owner: LockOwner) => Promise<boolean>;
function ownerWatch(): OwnerAlive {
  const doubted = new Map<string, { next: number; gone: boolean }>();
  return async ({ token, pid, acquiredAt, startedAt }) => {
    if (!pidIsAlive(pid)) return false;
    const at = performance.now();
    const doubt = doubted.get(token);
    if (!doubt) doubted.set(token, { next: at + DOUBT_MS, gone: false });
    else if (!doubt.gone && at >= doubt.next && acquiredAt !== undefined && startedAt !== undefined) {
      doubt.gone = await goneSince(
        pid,
        Date.parse(startedAt) > Date.parse(acquiredAt) ? startedAt : acquiredAt
      );
      doubt.next = performance.now() + 5 * DOUBT_MS;
    }
    return !doubt?.gone;
  };
}
function cancellationPath(lockPath: string, token: string): string {
  return `${lockPath}/.cancelled-owner-${createHash("sha256").update(token).digest("hex")}`;
}
async function ownerWasCancelled(lockPath: string, owner: LockOwner): Promise<boolean> {
  if (owner.host !== hostname()) return false;
  try {
    return (await readFile(cancellationPath(lockPath, owner.token), "utf8")) === owner.token;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * How long a lock directory may stay ownerless before it counts as abandoned.
 *
 * A claimant writes its owner record immediately after `mkdir` claims the
 * directory; the gap is two awaited file operations. A claimant killed in that
 * gap leaves a directory nobody owns, and waiting the stale TTL for it would
 * make every reader of that file time out on a lock nobody holds.
 */
const OWNERLESS_GRACE_MS = 3_000;

/** Only the successful claimant can remove an abandoned directory generation. */
async function recoverAbandonedLock(
  lockPath: string,
  ownerPath: string,
  staleMs: number,
  isAlive: OwnerAlive
): Promise<void> {
  const observed = await readOwner(ownerPath);
  // A legacy owner records no host. Its pid can only be judged on this host, so
  // treat a missing host as local for the dead-pid check; a live pid still
  // holds the lock in either form, and another host's owner is left for the TTL.
  const local = !observed.owner?.host || observed.owner.host === hostname();
  const cancelled = observed.owner && (await ownerWasCancelled(lockPath, observed.owner));
  const alive = local && observed.owner !== undefined && (await isAlive(observed.owner));
  if (alive && !cancelled) return;
  const observedStat = await stat(lockPath);
  const abandoned = local && observed.owner !== undefined;
  const ownerless = observed.owner === undefined && Date.now() - observedStat.mtimeMs >= OWNERLESS_GRACE_MS;
  if (!abandoned && !ownerless && Date.now() - observedStat.mtimeMs < staleMs) return;
  const claimPath = join(lockPath, ".dead-owner-recovery");
  const claimToken = randomUUID();
  try {
    await mkdir(claimPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      // Recovery can itself be interrupted. Reclaim its abandoned claim using
      // the same ownership check and atomic claim, rather than deleting a claim
      // another live recoverer still owns. A missing/corrupt owner waits for TTL.
      await recoverAbandonedLock(claimPath, join(claimPath, "owner.json"), staleMs, isAlive);
      return;
    }
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const marker = join(claimPath, claimToken);
  const claimOwnerPath = join(claimPath, "owner.json");
  let publishedClaim = false;
  const ownsClaim = async (): Promise<boolean> => {
    const current = (await readOwner(claimOwnerPath)).owner;
    return current?.token === claimToken && current.pid === process.pid && current.host === hostname();
  };
  try {
    await writeFile(marker, claimToken, { flag: "wx" });
    await writeFile(
      claimOwnerPath,
      JSON.stringify({
        token: claimToken,
        pid: process.pid,
        host: hostname(),
        acquiredAt: new Date().toISOString(),
        startedAt: STARTED_AT
      }) + "\n",
      { flag: "wx" }
    );
    publishedClaim = true;
    if (!(await ownsClaim())) return;
    const current = await readOwner(ownerPath);
    const currentStat = await stat(lockPath);
    if (observedStat.dev !== currentStat.dev || observedStat.ino !== currentStat.ino) return;
    if (abandoned) {
      if (
        !current.owner ||
        current.owner.token !== observed.owner!.token ||
        current.owner.pid !== observed.owner!.pid ||
        current.owner.host !== observed.owner!.host ||
        ((await isAlive(current.owner)) && !(await ownerWasCancelled(lockPath, current.owner)))
      )
        return;
    } else {
      if (
        current.raw !== observed.raw ||
        (current.owner &&
          (current.owner.host === hostname() || current.owner.host === undefined) &&
          pidIsAlive(current.owner.pid))
      )
        return;
    }
    await rm(lockPath, { recursive: true, force: true });
  } catch (error) {
    if (!["ENOENT", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  } finally {
    // The directory can be replaced before this claimant publishes its owner.
    // A marker written into that replacement cannot prove ownership by itself.
    try {
      if (publishedClaim && (await ownsClaim()) && (await readFile(marker, "utf8")) === claimToken)
        await rm(claimPath, { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

/**
 * A small cross-process lock for the JSON/JSONL files used by the local
 * runtime. mkdir is atomic on the same filesystem, so this works across
 * independent Node processes (the in-memory mutex alone does not).
 */
export async function withFileLock<T>(
  targetPath: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {}
): Promise<T> {
  const lockPath = `${targetPath}.lock`;
  const ownerPath = join(lockPath, "owner.json");
  const retryMs = options.retryMs ?? 25;
  const staleMs = options.staleMs ?? 5 * 60_000;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const recoverDeadOwner = options.recoverDeadOwner ?? true;
  const started = Date.now();
  const token = randomUUID();
  const isAlive = ownerWatch();
  const ownsPublishedLock = async (): Promise<boolean> => {
    const current = (await readOwner(ownerPath)).owner;
    return current?.token === token && current.pid === process.pid && current.host === hostname();
  };

  await mkdir(dirname(targetPath), { recursive: true });
  for (;;) {
    try {
      await mkdir(lockPath);
      await writeFile(
        ownerPath,
        JSON.stringify({
          token,
          pid: process.pid,
          ...(recoverDeadOwner ? { host: hostname() } : {}),
          acquiredAt: new Date().toISOString(),
          startedAt: STARTED_AT
        }) + "\n",
        { encoding: "utf8", flag: recoverDeadOwner ? "wx" : "w" }
      );
      if (recoverDeadOwner) {
        let verified = false;
        // A recovery attempt may have observed an unpublished owner before we
        // wrote it. Wait for that claim to settle, then verify ownership again.
        while (await ownsPublishedLock()) {
          try {
            await stat(join(lockPath, ".dead-owner-recovery"));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            verified = await ownsPublishedLock();
            break;
          }
          if (Date.now() - started >= timeoutMs) {
            // Cancel this token without touching a live claim or a replacement
            // owner's record. Another caller can then recover our abandoned
            // attempt even while this process continues serving other work.
            try {
              await writeFile(cancellationPath(lockPath, token), token, { flag: "wx" });
            } catch (error) {
              if (!["ENOENT", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
            }
            throw new Error(`timed out acquiring file lock: ${targetPath}`);
          }
          await new Promise((resolve) => setTimeout(resolve, retryMs));
        }
        if (!verified) continue;
      }
      break;
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.syscall === "mkdir" && isWindowsSharingError(err)) {
        if (Date.now() - started >= timeoutMs) throw err;
        await new Promise((resolve) => setTimeout(resolve, retryMs));
        continue;
      }
      if (err.code !== "EEXIST") throw error;
      if (Date.now() - started >= timeoutMs) throw new Error(`timed out acquiring file lock: ${targetPath}`);
      try {
        if (recoverDeadOwner) await recoverAbandonedLock(lockPath, ownerPath, staleMs, isAlive);
        else {
          const details = await stat(lockPath);
          if (Date.now() - details.mtimeMs >= staleMs) await rm(lockPath, { recursive: true, force: true });
        }
      } catch (statError) {
        const code = (statError as NodeJS.ErrnoException).code;
        // A competing Windows owner may have just deleted its owner or cancellation file.
        // Retry acquisition from mkdir without inferring that the current owner is dead.
        const deleting = isWindowsSharingError(statError);
        if (code !== "ENOENT" && !deleting) throw statError;
      }
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }

  const heartbeat = options.heartbeatMs
    ? setInterval(() => {
        void readFile(ownerPath, "utf8")
          .then(async (raw) => {
            if (JSON.parse(raw).token === token) {
              const time = new Date();
              await utimes(lockPath, time, time);
            }
          })
          .catch((error: unknown) => {
            // A lock taken over meanwhile has no owner file, or one being
            // replaced; any other failure leaves the lock to go stale while
            // this holder still works, so it is reported.
            if (
              error instanceof SyntaxError ||
              (error as NodeJS.ErrnoException).code === "ENOENT" ||
              isWindowsSharingError(error)
            )
              return;
            console.error(
              `[formicand] 文件锁续期失败 ${lockPath}：${error instanceof Error ? error.message : String(error)}`
            );
          });
      }, options.heartbeatMs)
    : undefined;
  heartbeat?.unref();
  try {
    return await fn();
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    try {
      const owner = JSON.parse(await readFile(ownerPath, "utf8")) as { token?: string };
      if (owner.token === token) await rm(lockPath, { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
