import { randomUUID } from "node:crypto";
import { fork, spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { atomicWrite } from "../storage/atomic-file.js";
import { withFileLock } from "../storage/file-lock.js";
import { whenMissing } from "../platform/missing-file.js";
import { usesProcessGroups } from "../platform/process-group.js";
import { isWindowsJobId, stopWindowsJob } from "../platform/windows-job-object.js";
import { stopWindowsJobTree } from "../platform/windows-job-tree.js";

/**
 * Long commands the model supervises instead of a timer.
 *
 * A fixed deadline cannot tell a healthy job from a wedged one: a training run
 * writing a line every thirty seconds and an installer stuck on a prompt look
 * identical to a clock, so any value either kills real work or waits forever on
 * dead work. The model can tell them apart, given the evidence — how long it
 * has run, whether the log is still growing, what the last lines say.
 *
 * Jobs are recorded on disk, not only in memory. A job outliving the Agent that
 * started it is the normal case here: a three-hour training run survives a
 * context reset, a crash, and a supervisor restart, and the Agent that comes
 * back must still be able to find it, read its log and kill it. Liveness comes
 * from the pid, so a record is never mistaken for a running process.
 */

export interface JobRecord {
  jobId: string;
  command: string;
  cwd: string;
  logPath: string;
  pid?: number;
  startedAt: string;
  /** The kernel job owning the Windows worker and the commands it starts. */
  windowsJobId?: string;
  windowsJobHost?: string;
  exitCode?: number;
  signal?: string;
  finishedAt?: string;
  /** The process never started; distinct from a command's nonzero exit code. */
  spawnError?: string;
}

export interface JobStatus {
  jobId: string;
  command: string;
  state: "running" | "exited";
  elapsedMs: number;
  exitCode?: number;
  signal?: string;
  spawnError?: string;
  logPath: string;
  logBytes: number;
  /** Milliseconds since the log last grew. Silence is evidence, not a verdict. */
  quietMs: number;
  tail: string;
  /** Set when the process is gone but no exit was recorded — a crash, or a restart. */
  note?: string;
  /** The person had this job stopped, whatever way it then ended. */
  stopped?: true;
}

export interface JobsOptions {
  /** Directory holding job records and logs. Usually the Agent's own logs/jobs. */
  directory: string;
}

export interface StartJobInput extends JobsOptions {
  command: string;
  cwd: string;
  shell?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Called once the job has ended and its exit is on disk. It must not throw. */
  onExit?: () => void;
}

/**
 * Jobs this process started whose exit it has not written yet.
 *
 * Node reaps a child before the exit handler can write its record, so for that
 * moment the pid is gone and the record says nothing: read from disk alone the
 * job would look like one that ended unobserved, with its exit code lost. The
 * process that will write the code knows better and reads it as still running.
 */
const exitsToRecord = new Set<string>();

export async function startJob(
  input: StartJobInput
): Promise<{ jobId: string; logPath: string; pid?: number }> {
  await mkdir(input.directory, { recursive: true });
  const jobId = await nextJobId(input.directory);
  const logPath = join(input.directory, `${jobId}.log`);
  const log = openSync(logPath, "a", 0o600);
  const record: JobRecord = {
    jobId,
    command: input.command,
    cwd: input.cwd,
    logPath,
    startedAt: new Date().toISOString()
  };
  async function failToStart(error: Error): Promise<never> {
    const message = `Failed to start job ${jobId} in ${input.cwd}: ${error.message}`;
    // Keep the original launch error even if recording it also fails.
    const outcome = await finishJobRecord(input.directory, {
      ...record,
      spawnError: message,
      finishedAt: new Date().toISOString()
      // eslint-disable-next-line no-restricted-syntax -- 正在上抛启动失败，记录写失败不能让原始错误丢失或被替换
    }).catch(() => {});
    if (outcome?.windowsJobId === record.windowsJobId && outcome?.signal === "SIGKILL")
      throw new Error(`Job ${jobId} was stopped before the command started`);
    throw new Error(message, { cause: error });
  }
  let child: ReturnType<typeof spawn>;
  let started: Promise<Error | undefined>;
  try {
    const options = {
      cwd: input.cwd,
      env: { ...process.env, ...input.env },
      windowsHide: true,
      detached: true
    };
    if (usesProcessGroups) {
      child = spawn(input.command, { ...options, shell: input.shell ?? true, stdio: ["ignore", log, log] });
      started = new Promise((resolve) => {
        child.once("spawn", () => resolve(undefined));
        child.once("error", resolve);
      });
    } else {
      record.windowsJobId = randomUUID();
      record.windowsJobHost = hostname();
      child = fork(new URL("../platform/windows-job-worker.js", import.meta.url), [], {
        ...options,
        execArgv: [],
        stdio: ["ignore", log, log, "ipc"]
      });
      started = new Promise((resolve) => {
        child.once("error", resolve);
        child.once("exit", () => resolve(new Error("Windows job worker exited before reporting startup")));
        child.once("message", (reply: { started?: boolean; message?: string; code?: string }) => {
          resolve(reply.started ? undefined : Object.assign(new Error(reply.message), { code: reply.code }));
        });
        child.once("spawn", () => {
          child.send(
            { command: input.command, shell: input.shell ?? true, windowsJobId: record.windowsJobId },
            (error) => {
              if (error) resolve(error);
            }
          );
        });
      });
    }
  } catch (error) {
    return failToStart(error instanceof Error ? error : new Error(String(error)));
  } finally {
    closeSync(log);
  }
  record.pid = child.pid;
  const path = recordPath(input.directory, jobId);
  exitsToRecord.add(path);
  const recorded = writeRecord(input.directory, record);
  // Subscribe before awaiting disk I/O: a short job can exit while its initial
  // record is being written. Persist its exit after that write, in order.
  child.on("exit", (code, signal) => {
    const finished = {
      ...record,
      exitCode: code ?? undefined,
      signal: signal ?? undefined,
      finishedAt: new Date().toISOString()
    };
    void Promise.all([recorded, started])
      .then(([, error]) => (error ? undefined : finishJobRecord(input.directory, finished)))
      // eslint-disable-next-line no-restricted-syntax -- 退出记录写失败时日志与 pid 检查仍是权威证据，不能让它变成未处理的 rejection
      .catch(() => {
        /* the log and the pid check remain authoritative */
      })
      .finally(() => {
        exitsToRecord.delete(path);
        input.onExit?.();
      });
  });
  await recorded;
  const spawnError = await started;
  if (spawnError) {
    delete record.pid;
    return failToStart(spawnError);
  }
  // The parent must be able to exit while the job keeps running; the record on
  // disk is what a later Agent uses to find it again.
  child.unref();
  return { jobId, logPath, pid: child.pid };
}

/** No readable record by that id: never started here, removed, or not a job record. */
export class UnknownJobError extends Error {
  constructor(jobId: string) {
    super(`unknown job: ${jobId}`);
  }
}

export async function jobStatus(
  input: JobsOptions & { jobId: string; tailBytes?: number }
): Promise<JobStatus> {
  const record = await readRecord(input.directory, input.jobId);
  if (!record) throw new UnknownJobError(input.jobId);
  const tailBytes = input.tailBytes ?? 4_000;
  let logBytes = 0;
  let modifiedMs = Date.parse(record.startedAt);
  // A job that has not written anything yet may have no log file.
  const info = await stat(record.logPath).catch(whenMissing(undefined));
  if (info) {
    logBytes = info.size;
    modifiedMs = info.mtimeMs;
  }

  const recordedExit = record.finishedAt !== undefined;
  const alive =
    !recordedExit &&
    record.pid !== undefined &&
    (exitsToRecord.has(recordPath(input.directory, record.jobId)) || pidAlive(record.pid));
  const finishedMs = record.finishedAt ? Date.parse(record.finishedAt) : undefined;
  return {
    jobId: record.jobId,
    command: record.command,
    state: alive ? "running" : "exited",
    elapsedMs: (finishedMs ?? Date.now()) - Date.parse(record.startedAt),
    exitCode: record.exitCode,
    signal: record.signal,
    ...(record.spawnError ? { spawnError: record.spawnError } : {}),
    logPath: record.logPath,
    logBytes,
    quietMs: Math.max(0, Date.now() - modifiedMs),
    tail: await readTail(record.logPath, tailBytes),
    ...((await stat(stopPath(input.directory, record.jobId)).catch(whenMissing(undefined)))
      ? { stopped: true as const }
      : {}),
    // A process that is gone without a recorded exit ended while nothing was
    // watching. The log is still the evidence for what it did.
    ...(!alive && !recordedExit
      ? {
          note: "the process is no longer running and no exit status was recorded; it ended while unobserved — read the log to see how far it got"
        }
      : {})
  };
}

export async function listJobs(input: JobsOptions): Promise<JobStatus[]> {
  let entries: string[];
  try {
    entries = (await readdir(input.directory)).filter((name) => name.endsWith(".json"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const statuses: JobStatus[] = [];
  for (const entry of entries.sort()) {
    try {
      statuses.push(
        await jobStatus({ directory: input.directory, jobId: entry.replace(/\.json$/, ""), tailBytes: 400 })
      );
    } catch (error) {
      // A record removed meanwhile, truncated, or from another version is skipped; the rest are still listed.
      if (error instanceof UnknownJobError || error instanceof SyntaxError) continue;
      throw error;
    }
  }
  return statuses;
}

/**
 * Stop the shell and its descendants. On POSIX give the group time to exit.
 */
export async function killJob(input: JobsOptions & { jobId: string; graceMs?: number }): Promise<JobStatus> {
  const record = await readRecord(input.directory, input.jobId);
  if (!record) throw new UnknownJobError(input.jobId);
  const graceMs = input.graceMs ?? 5_000;
  if (record.windowsJobId !== undefined) {
    if (record.finishedAt === undefined)
      await withFileLock(recordPath(input.directory, input.jobId), async () => {
        const current = await readRecord(input.directory, input.jobId);
        if (!current || current.windowsJobId !== record.windowsJobId)
          throw new Error("The recorded Windows job was replaced");
        if (current.finishedAt !== undefined) return;
        if (current.pid === undefined || !current.windowsJobId)
          throw new Error("Invalid Windows job identity");
        const info = await stat(recordPath(input.directory, input.jobId));
        const outcome = await stopWindowsJob(
          current.windowsJobId,
          current.pid,
          Date.parse(current.startedAt),
          info.mtimeMs
        );
        if (outcome === "terminated")
          await writeRecord(input.directory, {
            ...current,
            signal: "SIGKILL",
            finishedAt: new Date().toISOString()
          });
      });
    return jobStatus(input);
  }
  if (record.finishedAt === undefined && record.pid !== undefined && pidAlive(record.pid)) {
    if (!usesProcessGroups) {
      const info = await stat(recordPath(input.directory, input.jobId));
      // A concurrent exit replaces the launch record with a newer timestamp.
      // Only use the timestamp if it still describes the running record.
      if ((await readRecord(input.directory, input.jobId))?.finishedAt !== undefined) return jobStatus(input);
      await stopWindowsJobTree(record.pid, Date.parse(record.startedAt), info.mtimeMs);
    } else {
      signalGroup(record.pid, "SIGTERM");
      const deadline = Date.now() + graceMs;
      while (pidAlive(record.pid) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (pidAlive(record.pid)) signalGroup(record.pid, "SIGKILL");
    }
    // The exit handler only fires in the process that spawned the job, so
    // record the outcome here too for an Agent that inherited it.
    const current = await readRecord(input.directory, input.jobId);
    if (current && current.finishedAt === undefined) {
      await writeRecord(input.directory, {
        ...current,
        signal: usesProcessGroups ? "SIGTERM" : "SIGKILL",
        finishedAt: new Date().toISOString()
        // eslint-disable-next-line no-restricted-syntax -- 进程已被杀死，这里补写的退出记录失败时 jobStatus 仍会按 pid 与日志报告状态
      }).catch(() => {});
    }
  }
  return jobStatus({ directory: input.directory, jobId: input.jobId });
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
    // eslint-disable-next-line no-restricted-syntax -- 进程组可能已不存在（kill 抛 ESRCH），需要回退到单个 pid 再试一次
  } catch {
    try {
      process.kill(pid, signal);
      // eslint-disable-next-line no-restricted-syntax -- 进程已退出，信号无法送达属预期结果，调用方无需区分
    } catch {
      /* already gone */
    }
  }
}

async function nextJobId(directory: string): Promise<string> {
  let highest = 0;
  // A fresh directory has no jobs yet; one that cannot be listed must not restart numbering over existing records.
  for (const name of await readdir(directory).catch(whenMissing([]))) {
    const match = /^job-(\d+)\.json$/.exec(name);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return `job-${highest + 1}`;
}

/** Kept beside the record: the process that started the job rewrites the record when it exits. */
function stopPath(directory: string, jobId: string): string {
  return recordPath(directory, jobId).replace(/\.json$/, ".stopped");
}

/** Stop every running job because the person stopped the work they belong to. */
export async function stopJobs(input: JobsOptions): Promise<void> {
  const running = (await listJobs(input)).filter((job) => job.state === "running");
  await Promise.all(
    running.map(async ({ jobId }) => {
      await writeFile(stopPath(input.directory, jobId), "");
      await killJob({ directory: input.directory, jobId });
    })
  );
}

function recordPath(directory: string, jobId: string): string {
  if (!/^[a-zA-Z0-9._-]+$/.test(jobId)) throw new Error(`unsafe job id: ${jobId}`);
  return join(directory, `${jobId}.json`);
}

async function writeRecord(directory: string, record: JobRecord): Promise<void> {
  await atomicWrite(recordPath(directory, record.jobId), `${JSON.stringify(record, null, 2)}\n`);
}

// Startup, process exit and a stop from another Agent can finish the same worker concurrently.
async function finishJobRecord(directory: string, record: JobRecord): Promise<JobRecord> {
  if (record.windowsJobId === undefined) {
    await writeRecord(directory, record);
    return record;
  }
  return withFileLock(recordPath(directory, record.jobId), async () => {
    const current = await readRecord(directory, record.jobId);
    if (current && (current.windowsJobId !== record.windowsJobId || current.finishedAt !== undefined))
      return current;
    await writeRecord(directory, record);
    return record;
  });
}

async function readRecord(directory: string, jobId: string): Promise<JobRecord | undefined> {
  try {
    const value = JSON.parse(await readFile(recordPath(directory, jobId), "utf8")) as Partial<JobRecord>;
    if (
      typeof value.jobId !== "string" ||
      typeof value.command !== "string" ||
      typeof value.startedAt !== "string"
    )
      return undefined;
    if (value.windowsJobId !== undefined || value.windowsJobHost !== undefined) {
      if (
        !isWindowsJobId(value.windowsJobId) ||
        (value.windowsJobHost !== undefined &&
          (typeof value.windowsJobHost !== "string" || !value.windowsJobHost.trim())) ||
        (value.pid !== undefined && (!Number.isSafeInteger(value.pid) || value.pid <= 0)) ||
        (value.finishedAt !== undefined &&
          (typeof value.finishedAt !== "string" || !Number.isFinite(Date.parse(value.finishedAt))))
      )
        throw new Error(`Invalid recorded Windows job identity: ${jobId}`);
      if (
        value.finishedAt === undefined &&
        (usesProcessGroups || value.windowsJobHost?.toLowerCase() !== hostname().toLowerCase())
      )
        throw new Error(`Windows job ${jobId} can only be managed on its recorded Windows host`);
    }
    return value as JobRecord;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function readTail(path: string, bytes: number): Promise<string> {
  try {
    const info = await stat(path);
    if (info.size <= bytes) return await readFile(path, "utf8");
    // Read only the tail, so a multi-gigabyte training log does not have to be
    // loaded to answer "what happened most recently".
    const handle = await (await import("node:fs/promises")).open(path, "r");
    try {
      const buffer = Buffer.alloc(bytes);
      await handle.read(buffer, 0, bytes, info.size - bytes);
      return `…${buffer.toString("utf8")}`;
    } finally {
      await handle.close();
    }
  } catch (error) {
    // A log that is not written yet, or was rotated away, has an empty tail.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}
