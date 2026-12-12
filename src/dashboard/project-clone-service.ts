import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { ChildProcess } from "node:child_process";
import { ProcessHost } from "../runtime/process-host.js";
import { atomicWrite } from "../storage/atomic-file.js";
import { id, now } from "../domain/types.js";
import { stableJson } from "./management-commands.js";

export type ProjectCloneState = "cloning" | "registering" | "completed" | "failed" | "cancelled";

export interface ProjectCloneProject {
  projectId: string;
  projectName: string;
  projectDirectory: string;
}

type CatalogLookup =
  | { status: "found"; project: ProjectCloneProject }
  | { status: "missing" }
  | { status: "unavailable"; error: string };

export interface ProjectCloneView {
  cloneId: string;
  state: ProjectCloneState;
  progress: number;
  /** The folder's name, which becomes the project's. */
  name: string;
  destination: string;
  /** When the state last changed; with the clone id it names one outcome. */
  updatedAt: string;
  branch?: string;
  /** The automatic retry under way after a network failure, from 1. */
  attempt?: number;
  /** A failed clone that can run again with what the record or this process holds. */
  retryable?: boolean;
  error?: string;
  project?: ProjectCloneProject;
}

export interface ProjectCloneInput {
  remoteUrl: string;
  destination: string;
  branch?: string;
  operationId?: string;
}

interface ProjectCloneRecord extends Omit<ProjectCloneView, "name" | "attempt" | "retryable"> {
  version: 1;
  operationId?: string;
  /** Kept only when it carries no credential; see storableRemote. */
  remoteUrl?: string;
  fingerprint: string;
  createdAt: string;
}

export class ProjectCloneError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code?: string
  ) {
    super(message);
    this.name = "ProjectCloneError";
  }
}

interface RunningClone {
  /** The git process of the current attempt; absent between attempts. */
  child?: ChildProcess;
  key?: string;
  /** Used only to scrub git's own echo; never written or returned. */
  remoteUrl: string;
  cancelled: boolean;
  /** The service is stopping: the clone ends as interrupted, retryable next launch. */
  interrupted: boolean;
  percent: number;
  output: string;
  attempt: number;
  /**
   * The folder at the destination is this clone's own. Between emptying it
   * for a retry and creating it again it is not, and nothing there is removed.
   */
  ownsFolder: boolean;
  /** Ends the pause before an automatic retry early. */
  wake?: () => void;
  done: Promise<void>;
}

const CLONE_ID = /^[A-Za-z0-9_-]{1,100}$/;
/** Git may only speak these transports, whatever the host or repository config says. */
const ALLOWED_PROTOCOLS = ["file", "git", "http", "https", "ssh"];
export const GIT_ALLOW_PROTOCOL = ALLOWED_PROTOCOLS.join(":");
const OPERATION_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const URL_LIMIT = 2000;
const PATH_LIMIT = 4096;
const BRANCH_LIMIT = 200;
const OUTPUT_LIMIT = 8000;
const STALE_ERROR = "克隆被中断，未完成的文件夹已清理";
/** Network failures run again from scratch this many times before the clone fails. */
const AUTO_RETRIES = 2;
const STALE_AFTER_MS = 7 * 24 * 60 * 60_000;

function text(value: unknown, field: string, limit: number): string {
  if (typeof value !== "string" || !value.trim())
    throw new ProjectCloneError(`${field}不能为空`, 400, "clone_input_invalid");
  const trimmed = value.trim();
  if (trimmed.length > limit) throw new ProjectCloneError(`${field}过长`, 400, "clone_input_invalid");
  if (/[\0\r\n]/.test(trimmed))
    throw new ProjectCloneError(`${field}包含非法字符`, 400, "clone_input_invalid");
  return trimmed;
}

/** URLs are never echoed: a token can live in the path or query, not only in the authority. */
function redactRemote(value: string, remoteUrl?: string): string {
  let next = remoteUrl ? value.split(remoteUrl).join("[remote]") : value;
  next = next.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, "[remote]");
  return next;
}

/** A remote must name a supported transport or a local filesystem path. */
export function remoteUrlOf(value: string): string {
  const scheme = value.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  if (scheme) {
    const protocol = scheme[1].toLowerCase();
    if (!ALLOWED_PROTOCOLS.includes(protocol))
      throw new ProjectCloneError(
        `不支持 ${protocol} 协议；请使用 http、https、ssh、git 或 file 地址`,
        400,
        "clone_remote_protocol"
      );
    return value;
  }
  // scp-like user@host:path keeps using the host's SSH agent and keys.
  if (/^[^/@\s]+@[^/:\s]+:\S+$/.test(value)) return value;
  if (isAbsolute(value) || /^\.\.?[\\/]/.test(value) || /^[A-Za-z]:[\\/]/.test(value)) return value;
  throw new ProjectCloneError(
    "仓库地址不合法：请使用 http(s)、ssh、git、file 地址或本地路径",
    400,
    "clone_remote_invalid"
  );
}

function cloneId(value: string): string {
  if (!CLONE_ID.test(value)) throw new ProjectCloneError("克隆记录不存在", 404, "clone_not_found");
  return value;
}

/**
 * Git reports each phase from 0 to 100; the phases share one bar by weight,
 * as GitHub Desktop does, so the total never starts over between them.
 */
const PHASES: [RegExp, number][] = [
  [/^(?:remote:\s*)?(?:Counting|Compressing) objects/i, 10],
  [/^Receiving objects/i, 60],
  [/^Resolving deltas/i, 10],
  [/^(?:Updating files|Checking out files)/i, 20]
];

export function parseProgress(output: string): number | undefined {
  const lines = output.split(/[\r\n]+/).reverse();
  for (const line of lines) {
    const percent = line.match(/:\s*(\d{1,3})%/);
    if (!percent) continue;
    const phase = PHASES.findIndex(([pattern]) => pattern.test(line.trim()));
    if (phase < 0) continue;
    const before = PHASES.slice(0, phase).reduce((sum, [, weight]) => sum + weight, 0);
    return Math.floor(before + (PHASES[phase][1] * Math.min(100, Number(percent[1]))) / 100);
  }
  return undefined;
}

const AUTHENTICATION = /permission denied|authentication failed|could not read username|publickey/i;
/** Failures a second attempt can get past; a wrong address or credential cannot. */
const NETWORK =
  /early EOF|unexpected disconnect|remote end hung up unexpectedly|RPC failed|timed out|connection reset|connection refused|failed to connect|recv failure|transfer closed|SSL_ERROR|gnutls_handshake|HTTP\/2 stream|index-pack failed|invalid index-pack output|empty reply from server|network is unreachable/i;

export function networkFailure(output: string): boolean {
  return NETWORK.test(output) && !AUTHENTICATION.test(output) && !/repository .*not found/i.test(output);
}

/**
 * Whether the remote may be written to the record so a clone can be retried
 * after a restart. An address with a password, a token as user name or a query
 * stays in this process only. A token hidden in the path cannot be told from a
 * repository name; such an address reaches only the record, which is private
 * to the user (0600) and never returned by the API.
 */
export function storableRemote(value: string): boolean {
  const scheme = value.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  if (!scheme) return !/[?#]/.test(value);
  if (!URL.canParse(value)) return false;
  const parsed = new URL(value);
  if (parsed.password || parsed.search || parsed.hash) return false;
  return !parsed.username || ["ssh", "git"].includes(scheme[1].toLowerCase());
}

const NOISE =
  /^(Cloning into|remote:|Receiving objects|Resolving deltas|Updating files|Checking out files|Compressing objects|Enumerating objects|Counting objects|Total )/i;

/** The line that names what went wrong is more useful than git's summary. */
function failureMessage(output: string, code: number | null, remoteUrl?: string): string {
  // Git may echo the remote it was given, including tokens in its path or
  // query; that text reaches a response and a record, so the URL is removed.
  const lines = redactRemote(output, remoteUrl)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !NOISE.test(line));
  const authentication = lines.find((line) => AUTHENTICATION.test(line));
  if (authentication) return authentication.replace(/^fatal:\s*/i, "").replace(/^[^\s@]+@[^\s:]+:\s*/, "");
  // A failed upload-pack can end with generic instructions after the fatal cause.
  const cause = lines.find((line) => /^fatal:\s*/i.test(line)) ?? lines.at(-1);
  if (cause) return cause.replace(/^fatal:\s*/i, "");
  return code === null ? "无法启动 Git 克隆" : `Git 克隆失败（退出码 ${code}）`;
}

function fingerprintOf(input: { remoteUrl: string; destination: string; branch?: string }): string {
  return createHash("sha256").update(stableJson(input)).digest("hex");
}

async function missing(path: string): Promise<boolean> {
  try {
    await stat(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

export interface ProjectCloneService {
  /** Resolves after stale records were reconciled; every operation waits for it. */
  readonly ready: Promise<void>;
  start(input: ProjectCloneInput): Promise<ProjectCloneView>;
  /** Clones still running, failed ones and completed ones; cancelled clones are gone. */
  list(): Promise<ProjectCloneView[]>;
  status(value: string): Promise<ProjectCloneView>;
  cancel(value: string): Promise<ProjectCloneView>;
  /** Runs a failed clone again into the same folder, or finishes its registration. */
  retry(value: string): Promise<ProjectCloneView>;
  /** Forgets a clone that is no longer running. */
  remove(value: string): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Clone a repository into a new folder and register it as a project.
 *
 * The record is the operation's durable identity: it is written before git
 * starts, a repeated operation id returns it, cancellation removes the folder
 * it created, and startup turns any record no process owns into a failure.
 * Project registration happens only after git exits successfully, so an
 * interrupted clone is never registered.
 */
export function createProjectCloneService(options: {
  dataRoot: string;
  createProject: (input: { projectName: string; projectDirectory: string }) => Promise<ProjectCloneProject>;
  /** The catalog's current project for a folder, if any; recovery must not duplicate one. */
  projectForDirectory: (directory: string) => Promise<ProjectCloneProject | undefined>;
  gitCommand?: string;
  /** The pause before the first automatic retry; the second waits twice as long. */
  retryDelayMs?: number;
}): ProjectCloneService {
  const directory = resolve(options.dataRoot);
  const gitCommand = options.gitCommand ?? "git";
  const host = new ProcessHost();
  const running = new Map<string, RunningClone>();
  const retryDelayMs = options.retryDelayMs ?? 2_000;
  // Remotes that may not be written, for a retry while this process lives.
  const remotes = new Map<string, string>();
  let launches = 0;
  // A failed terminal write leaves a durable record for the next service to recover.
  const outcomeWriteFailures: unknown[] = [];

  const recordPath = (value: string) => join(directory, `${value}.json`);

  async function write(record: ProjectCloneRecord): Promise<void> {
    await atomicWrite(recordPath(record.cloneId), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  }

  function recordOf(value: unknown): ProjectCloneRecord | undefined {
    if (!value || typeof value !== "object") return undefined;
    const candidate = value as Partial<ProjectCloneRecord>;
    if (
      candidate.version !== 1 ||
      typeof candidate.cloneId !== "string" ||
      typeof candidate.destination !== "string" ||
      typeof candidate.fingerprint !== "string" ||
      typeof candidate.createdAt !== "string" ||
      typeof candidate.updatedAt !== "string" ||
      !["cloning", "registering", "completed", "failed", "cancelled"].includes(String(candidate.state))
    )
      return undefined;
    return candidate as ProjectCloneRecord;
  }

  async function records(): Promise<ProjectCloneRecord[]> {
    let names: string[];
    try {
      names = await readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const found: ProjectCloneRecord[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(await readFile(join(directory, name), "utf8"));
      } catch (error) {
        // A record half-written by a crash cannot be trusted, and one removed
        // since the listing is gone; the folder recovery cleans up is named by
        // the clone id either way.
        if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") continue;
        // One record that cannot be read must not stop recovery of the others.
        console.error(
          `[formicand] 克隆记录 ${name} 无法读取，本次略过：${error instanceof Error ? error.message : String(error)}`
        );
        continue;
      }
      const record = recordOf(parsed);
      if (record) found.push(record);
    }
    return found;
  }

  async function readRecord(value: string): Promise<ProjectCloneRecord | undefined> {
    try {
      return recordOf(JSON.parse(await readFile(recordPath(value), "utf8")));
    } catch (error) {
      // A missing record is the 404 path; damaged JSON is treated the same way
      // because the folder alone is not a clone identity.
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT")
        return undefined;
      throw error;
    }
  }

  function view(record: ProjectCloneRecord): ProjectCloneView {
    const live = running.get(record.cloneId);
    const attempt = live ? live.attempt : 0;
    return {
      cloneId: record.cloneId,
      state: record.state,
      progress:
        record.state === "completed" ? 100 : live ? Math.max(live.percent, record.progress) : record.progress,
      name: basename(record.destination),
      destination: record.destination,
      updatedAt: record.updatedAt,
      ...(record.branch === undefined ? {} : { branch: record.branch }),
      ...(attempt ? { attempt } : {}),
      ...(record.state === "failed"
        ? { retryable: record.progress === 100 || Boolean(record.remoteUrl ?? remotes.get(record.cloneId)) }
        : {}),
      ...(record.error === undefined ? {} : { error: record.error }),
      ...(record.project === undefined ? {} : { project: record.project })
    };
  }

  async function removeDestination(destination: string): Promise<string | undefined> {
    try {
      // Only the folder this operation created is removed; it is always a
      // fresh absolute path that did not exist before the clone started.
      await rm(destination, { recursive: true, force: true });
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * "missing" and "unavailable" are different answers: recovery may delete an
   * unregistered folder, but never one it could not verify.
   */
  async function projectAt(destination: string): Promise<CatalogLookup> {
    try {
      const project = await options.projectForDirectory(destination);
      return project ? { status: "found", project } : { status: "missing" };
    } catch (error) {
      return { status: "unavailable", error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Registration is idempotent: the catalog's existing project wins over a second create. */
  async function registerProject(destination: string): Promise<ProjectCloneProject> {
    const lookup = await projectAt(destination);
    if (lookup.status === "found") return lookup.project;
    return options.createProject({ projectName: basename(destination), projectDirectory: destination });
  }

  async function finish(record: ProjectCloneRecord, state: RunningClone, failure?: string): Promise<void> {
    const removeOwnFolder = async () =>
      state.ownsFolder ? removeDestination(record.destination) : undefined;
    if (state.interrupted && !state.cancelled) {
      // The app is quitting: like a crash, the folder goes and the next launch can retry.
      const cleanup = await removeOwnFolder();
      await write({
        ...record,
        state: "failed",
        progress: 0,
        error: cleanup ? `克隆被中断，未能清理目标文件夹：${cleanup}` : STALE_ERROR,
        updatedAt: now()
      });
      return;
    }
    if (state.cancelled) {
      const cleanup = await removeOwnFolder();
      await write({
        ...record,
        state: "cancelled",
        progress: 0,
        ...(cleanup ? { error: `已取消，但未能清理目标文件夹：${cleanup}` } : { error: undefined }),
        updatedAt: now(),
        project: undefined
      });
      return;
    }
    if (failure !== undefined) {
      const cleanup = await removeOwnFolder();
      await write({
        ...record,
        state: "failed",
        progress: 0,
        error: cleanup ? `${failure}（未能清理目标文件夹：${cleanup}）` : failure,
        updatedAt: now(),
        project: undefined
      });
      return;
    }
    await complete(record);
  }

  /** Registers a finished clone; the folder stays whatever happens to the catalog. */
  async function complete(record: ProjectCloneRecord): Promise<void> {
    // A crash inside registration must not look like a half-cloned folder:
    // the record names this state so recovery keeps the clone and finishes it.
    await write({
      ...record,
      state: "registering",
      progress: 100,
      error: undefined,
      project: undefined,
      updatedAt: now()
    });
    let project: ProjectCloneProject;
    try {
      project = await registerProject(record.destination);
    } catch (error) {
      const lookup = await projectAt(record.destination);
      if (lookup.status !== "found") {
        // The clone itself is complete. Keep the folder so a catalog failure
        // never destroys work the person can still use by hand.
        await write({
          ...record,
          state: "failed",
          progress: 100,
          error: `克隆完成但注册项目失败：${error instanceof Error ? error.message : String(error)}`,
          updatedAt: now(),
          project: undefined
        });
        return;
      }
      project = lookup.project;
    }
    await write({
      ...record,
      state: "completed",
      progress: 100,
      error: undefined,
      project,
      updatedAt: now()
    });
  }

  /** One git run; resolves with its failure, or nothing when the clone is in place. */
  function attemptClone(
    record: ProjectCloneRecord,
    state: RunningClone
  ): Promise<{ failure?: string; network: boolean }> {
    return new Promise((settleAttempt) => {
      // A stop or cancel that landed between attempts starts nothing more.
      if (state.cancelled || state.interrupted) {
        settleAttempt({ failure: "stopped", network: false });
        return;
      }
      const args = ["clone", "--progress", "--single-branch"];
      if (record.branch) args.push("--branch", record.branch);
      args.push("--", state.remoteUrl, record.destination);
      const key = `project-clone:${record.cloneId}:${++launches}`;
      let child: ChildProcess;
      try {
        child = host.start(key, gitCommand, args, {
          cwd: dirname(record.destination),
          // Keep HOME, SSH_AUTH_SOCK and helpers, but never let a host or repo
          // setting re-enable a command transport such as ext::.
          env: { ...process.env, GIT_ALLOW_PROTOCOL },
          stdio: ["ignore", "pipe", "pipe"]
        });
      } catch (error) {
        settleAttempt({ failure: error instanceof Error ? error.message : String(error), network: false });
        return;
      }
      state.child = child;
      state.key = key;
      const collect = (chunk: Buffer) => {
        state.output = `${state.output}${chunk.toString()}`.slice(-OUTPUT_LIMIT);
        const percent = parseProgress(state.output);
        if (percent !== undefined) state.percent = Math.max(state.percent, percent);
      };
      child.stderr?.on("data", collect);
      child.stdout?.on("data", collect);
      let settled = false;
      const settle = (result: { failure?: string; network: boolean }) => {
        if (settled) return;
        settled = true;
        state.child = undefined;
        state.key = undefined;
        host.processes.delete(key);
        settleAttempt(result);
      };
      child.once("error", (error) => {
        const missingGit = (error as NodeJS.ErrnoException).code === "ENOENT";
        settle({
          failure: missingGit ? "找不到 Git，请先安装 Git 并确认它在 PATH 中" : error.message,
          network: false
        });
      });
      child.once("close", (code) =>
        settle(
          code === 0
            ? { network: false }
            : {
                failure: failureMessage(state.output, code, state.remoteUrl),
                network: networkFailure(state.output)
              }
        )
      );
    });
  }

  function pause(state: RunningClone, ms: number): Promise<void> {
    return new Promise<void>((done) => {
      const timer = setTimeout(done, ms);
      state.wake = () => {
        clearTimeout(timer);
        done();
      };
    }).then(() => {
      state.wake = undefined;
    });
  }

  /**
   * Runs git until the clone is in place, a failure no retry can fix, or the
   * retries run out; a network failure starts over in an emptied folder.
   */
  function launch(initial: ProjectCloneRecord, remoteUrl: string): void {
    let resolveDone = () => {};
    const state: RunningClone = {
      remoteUrl,
      cancelled: false,
      interrupted: false,
      percent: 0,
      output: "",
      attempt: 0,
      ownsFolder: true,
      done: new Promise<void>((done) => {
        resolveDone = done;
      })
    };
    running.set(initial.cloneId, state);
    let record = initial;
    // The clone stays running until its outcome is written, registration
    // included, so a stop waits for it.
    void (async () => {
      let outcome = await attemptClone(record, state);
      // A cancel or stop lands while this loop awaits, so it is read afresh each time.
      const halted = () => state.cancelled || state.interrupted;
      while (outcome.failure !== undefined && outcome.network && state.attempt < AUTO_RETRIES && !halted()) {
        state.attempt += 1;
        await pause(state, retryDelayMs * state.attempt);
        if (halted()) break;
        const cleanup = await removeDestination(record.destination);
        if (cleanup) {
          outcome = { failure: `${outcome.failure}（重试前未能清空目标文件夹：${cleanup}）`, network: false };
          break;
        }
        state.ownsFolder = false;
        try {
          await mkdir(record.destination);
          state.ownsFolder = true;
        } catch (error) {
          // Whatever stands there now, such as a folder made meanwhile, is left alone.
          const reason = error instanceof Error ? error.message : String(error);
          outcome = { failure: `${outcome.failure}（重试前未能重建目标文件夹：${reason}）`, network: false };
          break;
        }
        state.percent = 0;
        state.output = "";
        record = { ...record, progress: 0, updatedAt: now() };
        await write(record);
        outcome = await attemptClone(record, state);
      }
      await finish(record, state, outcome.failure);
      // Only a failed clone may be retried; any other ends with no use for the address.
      if (outcome.failure === undefined || state.cancelled) remotes.delete(initial.cloneId);
    })()
      .catch((error: unknown) => {
        outcomeWriteFailures.push(error);
        // No caller waits on this loop; the record stays as it was until the next launch settles it.
        console.error(
          `[formicand] 克隆 ${initial.cloneId} 的结果未能写入：${error instanceof Error ? error.message : String(error)}`
        );
      })
      .finally(() => {
        running.delete(initial.cloneId);
        resolveDone();
      });
  }

  async function recover(): Promise<void> {
    for (const record of await records()) {
      if (record.state === "cloning" || record.state === "registering") {
        // A folder the catalog already references is never deleted, whatever
        // state the record was left in.
        const lookup = await projectAt(record.destination);
        if (lookup.status === "found") {
          await write({
            ...record,
            state: "completed",
            progress: 100,
            error: undefined,
            project: lookup.project,
            updatedAt: now()
          });
          continue;
        }
        if (lookup.status === "unavailable") {
          // Deleting here could destroy a folder the catalog may reference.
          await write({
            ...record,
            state: "failed",
            progress: record.state === "registering" ? 100 : 0,
            error: `无法确认目标文件夹是否已注册项目，已保留：${lookup.error}`,
            updatedAt: now()
          });
          continue;
        }
        if (record.state === "registering") {
          try {
            const project = await registerProject(record.destination);
            await write({
              ...record,
              state: "completed",
              progress: 100,
              error: undefined,
              project,
              updatedAt: now()
            });
          } catch (error) {
            // The clone is complete; keep it and report why registration failed.
            await write({
              ...record,
              state: "failed",
              progress: 100,
              error: `克隆完成但注册项目失败：${error instanceof Error ? error.message : String(error)}`,
              updatedAt: now(),
              project: undefined
            });
          }
          continue;
        }
        await removeDestination(record.destination);
        await write({ ...record, state: "failed", progress: 0, error: STALE_ERROR, updatedAt: now() });
        continue;
      }
      // Completed records stay for operation-id retries; older ones are history.
      if (Date.now() - Date.parse(record.updatedAt) > STALE_AFTER_MS)
        await rm(recordPath(record.cloneId), { force: true });
    }
  }
  const ready = recover();
  // A clone request awaits `ready` and gets this failure; until then it is only reported.
  void ready.catch((error: unknown) => {
    console.error(`[formicand] 克隆恢复失败：${error instanceof Error ? error.message : String(error)}`);
  });

  async function normalize(
    input: ProjectCloneInput
  ): Promise<{ remoteUrl: string; destination: string; branch?: string; operationId?: string }> {
    const remoteUrl = remoteUrlOf(text(input.remoteUrl, "仓库地址", URL_LIMIT));
    const destination = resolve(text(input.destination, "克隆位置", PATH_LIMIT));
    if (!isAbsolute(destination))
      throw new ProjectCloneError("克隆位置必须是本机绝对路径", 400, "clone_input_invalid");
    let branch: string | undefined;
    if (input.branch !== undefined && String(input.branch).trim()) {
      branch = text(input.branch, "分支", BRANCH_LIMIT);
      if (/\s/.test(branch))
        throw new ProjectCloneError("分支名称不能包含空白字符", 400, "clone_input_invalid");
    }
    let operationId: string | undefined;
    if (input.operationId !== undefined && String(input.operationId).trim()) {
      const value = String(input.operationId).trim();
      if (!OPERATION_ID.test(value))
        throw new ProjectCloneError("操作标识格式不合法", 400, "clone_input_invalid");
      operationId = value;
    }
    return { remoteUrl, destination, ...(branch ? { branch } : {}), ...(operationId ? { operationId } : {}) };
  }

  async function start(input: ProjectCloneInput): Promise<ProjectCloneView> {
    await ready;
    const normalized = await normalize(input);
    const fingerprint = fingerprintOf(normalized);
    if (normalized.operationId) {
      const existing = (await records()).find((record) => record.operationId === normalized.operationId);
      if (existing) {
        if (existing.fingerprint !== fingerprint)
          throw new ProjectCloneError("同一操作标识不能提交不同的克隆请求", 409, "clone_operation_conflict");
        return view(existing);
      }
    }
    if (!(await missing(normalized.destination)))
      throw new ProjectCloneError("目标文件夹已存在，请选择其他位置", 409, "clone_target_exists");
    const parent = dirname(normalized.destination);
    try {
      if (!(await stat(parent)).isDirectory())
        throw new ProjectCloneError("目标位置的上级文件夹不是目录", 400, "clone_input_invalid");
    } catch (error) {
      if (error instanceof ProjectCloneError) throw error;
      throw new ProjectCloneError("目标位置的上级文件夹不存在", 400, "clone_input_invalid");
    }
    const record: ProjectCloneRecord = {
      version: 1,
      cloneId: id("clone"),
      destination: normalized.destination,
      ...(normalized.operationId ? { operationId: normalized.operationId } : {}),
      ...(normalized.branch ? { branch: normalized.branch } : {}),
      ...(storableRemote(normalized.remoteUrl) ? { remoteUrl: normalized.remoteUrl } : {}),
      fingerprint,
      state: "cloning",
      progress: 0,
      createdAt: now(),
      updatedAt: now()
    };
    try {
      await mkdir(normalized.destination);
    } catch (error) {
      throw new ProjectCloneError(
        `无法创建目标文件夹：${error instanceof Error ? error.message : String(error)}`,
        400,
        "clone_target_unwritable"
      );
    }
    await write(record);
    // Git needs the original URL, including any embedded credentials; the
    // durable record keeps it only when it holds none.
    if (!record.remoteUrl) remotes.set(record.cloneId, normalized.remoteUrl);
    launch(record, normalized.remoteUrl);
    return view(record);
  }

  async function listViews(): Promise<ProjectCloneView[]> {
    await ready;
    return (await records())
      .filter((record) => record.state !== "cancelled")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(view);
  }

  async function status(value: string): Promise<ProjectCloneView> {
    await ready;
    const record = await readRecord(cloneId(value));
    if (!record) throw new ProjectCloneError("克隆记录不存在", 404, "clone_not_found");
    return view(record);
  }

  async function cancel(value: string): Promise<ProjectCloneView> {
    await ready;
    const record = await readRecord(cloneId(value));
    if (!record) throw new ProjectCloneError("克隆记录不存在", 404, "clone_not_found");
    if (record.state !== "cloning") return view(record);
    const state = running.get(record.cloneId);
    if (!state) {
      await removeDestination(record.destination);
      await write({ ...record, state: "failed", progress: 0, error: STALE_ERROR, updatedAt: now() });
      return view((await readRecord(record.cloneId)) as ProjectCloneRecord);
    }
    state.cancelled = true;
    state.wake?.();
    if (state.key) await host.stopKey(state.key);
    await state.done;
    const next = await readRecord(record.cloneId);
    return view(next ?? { ...record, state: "cancelled", progress: 0 });
  }

  async function retry(value: string): Promise<ProjectCloneView> {
    await ready;
    const record = await readRecord(cloneId(value));
    if (!record) throw new ProjectCloneError("克隆记录不存在", 404, "clone_not_found");
    if (record.state !== "failed" || running.has(record.cloneId))
      throw new ProjectCloneError("只有失败的克隆可以重试", 409, "clone_not_failed");
    if (record.progress === 100) {
      // The folder is complete; only the project is missing. It counts as
      // running meanwhile, so a removal or second retry waits and a stop finishes it.
      let resolveDone = () => {};
      running.set(record.cloneId, {
        remoteUrl: "",
        cancelled: false,
        interrupted: false,
        percent: 100,
        output: "",
        attempt: 0,
        ownsFolder: false,
        done: new Promise<void>((done) => {
          resolveDone = done;
        })
      });
      try {
        await complete(record);
      } finally {
        running.delete(record.cloneId);
        resolveDone();
      }
      // The folder is in place; git will not need the address again.
      if ((await readRecord(record.cloneId))?.state === "completed") remotes.delete(record.cloneId);
      return view((await readRecord(record.cloneId)) ?? record);
    }
    const remoteUrl = record.remoteUrl ?? remotes.get(record.cloneId);
    if (!remoteUrl)
      throw new ProjectCloneError(
        "仓库地址带有凭据，重启后没有保留，请重新添加项目",
        409,
        "clone_remote_unavailable"
      );
    if (!(await missing(record.destination)))
      throw new ProjectCloneError("目标文件夹已存在，请先移走它再重试", 409, "clone_target_exists");
    try {
      await mkdir(record.destination);
    } catch (error) {
      throw new ProjectCloneError(
        `无法创建目标文件夹：${error instanceof Error ? error.message : String(error)}`,
        400,
        "clone_target_unwritable"
      );
    }
    const next: ProjectCloneRecord = {
      ...record,
      state: "cloning",
      progress: 0,
      error: undefined,
      updatedAt: now()
    };
    await write(next);
    launch(next, remoteUrl);
    return view(next);
  }

  async function remove(value: string): Promise<void> {
    await ready;
    const record = await readRecord(cloneId(value));
    if (!record) throw new ProjectCloneError("克隆记录不存在", 404, "clone_not_found");
    if (running.has(record.cloneId) || record.state === "cloning" || record.state === "registering")
      throw new ProjectCloneError("克隆还在进行，请先取消", 409, "clone_running");
    remotes.delete(record.cloneId);
    await rm(recordPath(record.cloneId), { force: true });
  }

  async function stop(): Promise<void> {
    await ready;
    const pending = [...running.values()];
    for (const state of pending) {
      state.interrupted = true;
      state.wake?.();
    }
    await host.stop();
    await Promise.all(pending.map((state) => state.done));
    if (outcomeWriteFailures.length === 1) throw outcomeWriteFailures[0];
    if (outcomeWriteFailures.length) throw new AggregateError(outcomeWriteFailures, "克隆的结果未能全部写入");
  }

  return { ready, start, list: listViews, status, cancel, retry, remove, stop };
}
