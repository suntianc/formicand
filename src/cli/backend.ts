import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { availableLocalHttpPort } from "../platform/local-http-port.js";
import { once } from "node:events";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import type { DashboardOptions } from "../dashboard/application.js";
import { observeBackendStop, requestBackendStop, clearBackendStop } from "../platform/backend-stop.js";
import { backendStartupTrace } from "./backend-startup-trace.js";
import { runBackendEndpointPath } from "../runtime/run-backend-endpoint.js";
import { formicandHome } from "../../scripts/data-home.cjs";
import { readFormicandConfig } from "../runtime/config.js";
import { processIsAlive } from "../runtime/process-identity.js";
import { applyProxyEnvironment } from "../kit/model/http-transport.js";
import { withFileLock } from "../storage/file-lock.js";
import {
  BackendInstanceConflict,
  backendPaths,
  codeBuild,
  codeRoot,
  ensureBackendIdentity,
  inspectBackend,
  startupIsAlive,
  probeBackend,
  readBackendInstance,
  readBackendStarting,
  removeBackendInstance,
  removeBackendStarting,
  writeBackendInstance,
  writeBackendStarting,
  type BackendInstance,
  type BackendPaths,
  type BackendStarting
} from "../dashboard/backend-instance.js";

/**
 * The standalone backend: one process per data root that keeps serving after
 * the client that started it is gone.
 *
 * `start` returns once the detached process has published its instance record,
 * so the caller's lifetime is not the backend's lifetime. `stop` asks the
 * recorded process to finish its managed work and exit. Neither command nor
 * importing this module registers a system service.
 *
 * Starting or serving directly obeys one ownership rule for a data root. A
 * startup claim names the startup responsible for the boot; a spawned child
 * publishes its instance record under the lifecycle lock only while it still
 * owns that claim, and a direct `serve` takes the same lock and either reuses a
 * verifiable live instance or refuses with a clear conflict. That is what keeps
 * a second entry from overwriting a running instance's record and orphaning its
 * process.
 */

/** A cold first launch can spend this window warming file caches and antivirus scans. */
const START_TIMEOUT_MS = 60_000;
/**
 * How long `stop` waits for the daemon's own teardown before forcing it.
 *
 * This bounds the controller, not the daemon: the daemon waits for
 * `application.stop()` to settle and never exits mid-teardown. The value covers
 * the bounded stages the daemon itself owns — in-flight MCP startup, the MCP
 * SDK's close bounds, process-host grace and run finalisations — with headroom.
 * If it is exhausted, `stop` verifies the process is gone and reports
 * `incomplete` instead of claiming a clean stop; the instance record is kept so
 * the next start can reclaim the same backend identity.
 */
const TEARDOWN_BUDGET_MS = 30_000;
/**
 * A lock holder may be a slow stop or a startup. Waiting for it is better than
 * failing a second command with a lock timeout shorter than the work in flight.
 */
const LOCK_TIMEOUT_MS = Math.max(START_TIMEOUT_MS, TEARDOWN_BUDGET_MS) + 5_000;

export interface BackendStatus {
  state: "started" | "running" | "stopped" | "incomplete" | "absent" | "stale" | "starting" | "conflict";
  backendId?: string;
  pid?: number;
  port?: number;
  url?: string;
  startedAt?: string;
  reason?: string;
}

/** The execution instance a client intended to stop, captured when it attached. */
export type BackendStopIdentity = Pick<BackendInstance, "backendId" | "pid" | "url" | "startedAt"> & {
  token?: string;
};

function publicStatus(value: BackendInstance): BackendStatus {
  return {
    state: "running",
    backendId: value.backendId,
    pid: value.pid,
    port: value.port,
    url: value.url,
    startedAt: value.startedAt
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

async function logTail(paths: BackendPaths, bytes = 4_000): Promise<string> {
  try {
    const handle = await open(paths.logPath, "r");
    try {
      const info = await handle.stat();
      const length = Math.min(info.size, bytes);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, info.size - length);
      return buffer.toString("utf8").trim();
    } finally {
      await handle.close();
    }
    // eslint-disable-next-line no-restricted-syntax -- 日志文件在启动早期可能尚未创建，读取失败只影响附加的日志尾巴，原始错误仍会抛出
  } catch {
    return "";
  }
}

function startupConflict(claim: BackendStarting): BackendInstanceConflict {
  return new BackendInstanceConflict(`后端正在启动（pid ${claim.pid}），请稍后重试`);
}

/** Wait for a startup that owns the claim to publish its instance record. */
async function waitForStartup(
  paths: BackendPaths,
  claim: BackendStarting
): Promise<BackendInstance | undefined> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const current = await readBackendInstance(paths);
    if (current.value) {
      const probe = await probeBackend(current.value);
      if (probe.ok) return current.value;
    }
    if (!processIsAlive(claim.pid)) return undefined;
    await delay(100);
  }
  return undefined;
}

/** Start a detached backend, or report the one already serving this data root. */
export async function startBackend(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
  executable = process.execPath,
  onStage?: (stage: "lock_wait" | "lock_acquired" | "backend_spawned" | "waiting_for_owner") => void,
  onTrialClaim?: (claimDigest: string) => void
): Promise<BackendStatus> {
  const paths = backendPaths(formicandHome(env));
  onStage?.("lock_wait");
  const prepared = await withFileLock(
    join(paths.runtimeDir, "backend-lifecycle"),
    async (): Promise<
      | { kind: "running"; instance: BackendInstance }
      | { kind: "waiting"; claim: BackendStarting }
      | { kind: "starting"; claim: BackendStarting; instanceToken: string; spawned: SpawnedBackend }
    > => {
      onStage?.("lock_acquired");
      const inspection = await inspectBackend(paths);
      if (inspection.state === "running") return { kind: "running", instance: inspection.instance };
      if (inspection.state === "conflict") throw new BackendInstanceConflict(inspection.reason);
      const starting = await readBackendStarting(paths);
      if (starting.value && (await startupIsAlive(starting.value)))
        return { kind: "waiting", claim: starting.value };
      if (starting.exists) await removeBackendStarting(paths);
      await ensureBackendIdentity(paths);
      if (inspection.state === "stale") {
        await clearBackendStop(paths.runtimeDir, inspection.instance);
        await removeBackendInstance(paths, inspection.instance);
      }
      const claimToken = randomBytes(32).toString("hex");
      const instanceToken = env.FORMICAND_API_TOKEN?.trim() || randomBytes(32).toString("hex");
      onTrialClaim?.(tokenDigest(claimToken));
      const claim: BackendStarting = {
        version: 1,
        token: claimToken,
        pid: process.pid,
        startedAt: new Date().toISOString()
      };
      await writeBackendStarting(paths, claim);
      try {
        const spawned = await spawnBackend(paths, env, cwd, claimToken, instanceToken, executable);
        onStage?.("backend_spawned");
        return { kind: "starting", claim, instanceToken, spawned };
      } catch (error) {
        // eslint-disable-next-line no-restricted-syntax -- 启动失败后放弃归属记录，删除失败不能覆盖将要抛出的 spawn 错误
        await removeBackendStarting(paths, claimToken).catch(() => undefined);
        throw error;
      }
    },
    { recoverDeadOwner: true, timeoutMs: LOCK_TIMEOUT_MS }
  );
  if (prepared.kind === "running") return { ...publicStatus(prepared.instance), state: "running" };
  if (prepared.kind === "waiting") {
    onStage?.("waiting_for_owner");
    // Another startup owns the root. It publishes the instance record without
    // the lock, so wait for it here rather than holding the lock it needs.
    const observed = await waitForStartup(paths, prepared.claim);
    if (observed) return { ...publicStatus(observed), state: "running" };
    throw startupConflict(prepared.claim);
  }
  try {
    const instance = await waitForRecord(paths, prepared.spawned);
    return { ...publicStatus(instance), state: "started" };
  } catch (error) {
    await prepared.spawned.terminate();
    await removeBackendInstance(paths, { pid: prepared.spawned.pid, token: prepared.instanceToken }).catch(
      // eslint-disable-next-line no-restricted-syntax -- 启动失败路径上清理实例记录，删除失败由下面重新抛出的原错误承接
      () => undefined
    );
    throw error;
  } finally {
    // eslint-disable-next-line no-restricted-syntax -- 无论启动成败都放弃归属记录；记录残留由下一次启动按 pid 存活检查回收
    await removeBackendStarting(paths, prepared.claim.token).catch(() => undefined);
  }
}

function tokenDigest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Revoke only this trial's pending startup, or return the instance it already published. */
export async function reclaimTrialStartup(env: NodeJS.ProcessEnv, claimDigest: string) {
  const paths = backendPaths(formicandHome(env));
  return withFileLock(
    join(paths.runtimeDir, "backend-lifecycle"),
    async () => {
      const { value: claim } = await readBackendStarting(paths);
      if (claim && tokenDigest(claim.token) === claimDigest) await removeBackendStarting(paths, claim.token);
      const inspection = await inspectBackend(paths);
      if (
        !("instance" in inspection) ||
        !inspection.instance ||
        inspection.instance.claimDigest !== claimDigest
      )
        return;
      if (inspection.state === "conflict") throw new BackendInstanceConflict(inspection.reason);
      return { state: inspection.state, instance: inspection.instance };
    },
    { recoverDeadOwner: true, timeoutMs: LOCK_TIMEOUT_MS }
  );
}

interface SpawnedBackend {
  pid: number;
  exitStatus(): { code: number | null; signal: NodeJS.Signals | null } | undefined;
  spawnError(): Error | undefined;
  terminate(): Promise<void>;
}

async function spawnBackend(
  paths: BackendPaths,
  env: NodeJS.ProcessEnv,
  cwd: string,
  claimToken: string,
  instanceToken: string,
  executable: string
): Promise<SpawnedBackend> {
  await mkdir(paths.runtimeDir, { recursive: true });
  await mkdir(dirname(paths.logPath), { recursive: true });
  const log = openSync(paths.logPath, "a", 0o600);
  let child: ChildProcess;
  try {
    // Reading a long conversation makes mostly short-lived objects. The default young generation grows
    // to hold them and is not returned afterwards.
    const args = ["--max-semi-space-size=2", fileURLToPath(import.meta.url), "serve", "--claim", claimToken];
    child = spawn(executable, args, {
      cwd,
      env: { ...env, FORMICAND_API_TOKEN: instanceToken },
      // The serving process owns its lifetime even after the launching Windows client exits.
      detached: true,
      windowsHide: true,
      stdio: ["ignore", log, log]
    });
  } finally {
    closeSync(log);
  }
  child.unref();
  let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let error: Error | undefined;
  child.once("exit", (code, signal) => {
    exit = { code, signal };
  });
  child.once("error", (failure) => {
    error = failure;
  });
  const pid = child.pid;
  if (!pid) {
    // ENOENT/EPERM is delivered on the next tick; preserve its OS code for startup diagnostics.
    try {
      await once(child, "spawn");
    } catch (cause) {
      throw new Error("后端进程未能启动", { cause });
    }
    throw new Error("后端进程未能启动：没有进程 id");
  }
  return {
    pid,
    exitStatus: () => exit,
    spawnError: () => error,
    async terminate() {
      try {
        process.kill(pid, "SIGKILL");
        // eslint-disable-next-line no-restricted-syntax -- 子进程可能已自行退出，ESRCH 无需处理；随后仍会等待 exit 事件
      } catch {
        /* the daemon already exited */
      }
      if (!exit) await new Promise<void>((done) => child.once("exit", () => done()));
    }
  };
}

/** Wait for a spawned daemon to publish a record that proves it is this process. */
async function waitForRecord(paths: BackendPaths, spawned: SpawnedBackend): Promise<BackendInstance> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    const failure = spawned.spawnError();
    if (failure) throw new Error(`后端启动失败：${failure.message}`);
    const record = await readBackendInstance(paths);
    if (record.value?.pid === spawned.pid) {
      const probe = await probeBackend(record.value);
      if (probe.ok) return record.value;
    }
    const exit = spawned.exitStatus();
    if (exit) throw new Error(`后端启动失败（${exit.code ?? exit.signal}）：\n${await logTail(paths)}`);
    if (Date.now() >= deadline) throw new Error(`后端启动超时：\n${await logTail(paths)}`);
    await delay(50);
  }
}

/**
 * Explicitly stop the backend for this data root, letting it finish managed
 * work first. `stopped` means the daemon exited after completing its own
 * teardown; a forced or incomplete teardown reports `incomplete` and leaves the
 * instance record for the next start to reclaim.
 */
export async function stopBackend(
  env: NodeJS.ProcessEnv = process.env,
  expected?: BackendStopIdentity
): Promise<BackendStatus> {
  const paths = backendPaths(formicandHome(env));
  return withFileLock(
    join(paths.runtimeDir, "backend-lifecycle"),
    async () => {
      const inspection = await inspectBackend(paths);
      if (inspection.state === "conflict") throw new BackendInstanceConflict(inspection.reason);
      const starting = await readBackendStarting(paths);
      const startupAlive = await startupIsAlive(starting.value);
      if (inspection.state === "absent") {
        if (startupAlive) throw startupConflict(starting.value!);
        if (expected) throw new BackendInstanceConflict("后端实例已退出或身份已变化，请重新连接");
        return { state: "absent" };
      }
      const instance = inspection.instance;
      if (
        expected &&
        (instance.backendId !== expected.backendId ||
          instance.pid !== expected.pid ||
          instance.url !== expected.url ||
          instance.startedAt !== expected.startedAt ||
          (expected.token !== undefined && instance.token !== expected.token))
      )
        throw new BackendInstanceConflict("后端实例身份已变化，拒绝停止，请重新连接");
      if (inspection.state === "stale") {
        if (startupAlive) throw startupConflict(starting.value!);
        if (starting.exists) await removeBackendStarting(paths);
        await clearBackendStop(paths.runtimeDir, instance);
        await removeBackendInstance(paths, instance);
        return { ...publicStatus(instance), state: "stopped", reason: inspection.reason };
      }
      await requestBackendStop(paths.runtimeDir, instance);
      const deadline = Date.now() + TEARDOWN_BUDGET_MS;
      while (processIsAlive(instance.pid) && Date.now() < deadline) await delay(50);
      const forced = processIsAlive(instance.pid);
      if (forced) {
        try {
          process.kill(instance.pid, "SIGKILL");
          // eslint-disable-next-line no-restricted-syntax -- 进程可能在存活检查与发送强杀信号之间退出，后续存活轮询会得出同样的结论
        } catch {
          /* the process exited between the check and the signal */
        }
        const forcedDeadline = Date.now() + 2_000;
        while (processIsAlive(instance.pid) && Date.now() < forcedDeadline) await delay(50);
      }
      if (processIsAlive(instance.pid))
        return {
          ...publicStatus(instance),
          state: "incomplete",
          reason: "后端进程在强制结束后仍然存活；实例记录已保留"
        };
      // The daemon removes its record as the last step of a complete teardown.
      // A record that outlived the process is the marker of an incomplete one.
      if ((await readBackendInstance(paths)).exists)
        return {
          ...publicStatus(instance),
          state: "incomplete",
          reason: forced
            ? `受管进程收尾未在 ${TEARDOWN_BUDGET_MS}ms 内完成，已强制结束；实例记录已保留`
            : "后端退出时未完成实例记录清理，实例记录已保留"
        };
      if (starting.exists) await removeBackendStarting(paths);
      return { ...publicStatus(instance), state: "stopped" };
    },
    { recoverDeadOwner: true, timeoutMs: LOCK_TIMEOUT_MS }
  );
}

/** Read the data root's view without changing it. */
export async function backendStatus(env: NodeJS.ProcessEnv = process.env): Promise<BackendStatus> {
  const paths = backendPaths(formicandHome(env));
  const inspection = await inspectBackend(paths);
  if (inspection.state === "running") return publicStatus(inspection.instance);
  const starting = await readBackendStarting(paths);
  if (starting.value && (await startupIsAlive(starting.value)))
    return {
      state: "starting",
      pid: starting.value.pid,
      reason: `后端正在启动（pid ${starting.value.pid}）`
    };
  if (inspection.state === "absent") return { state: "absent" };
  return {
    state: inspection.state,
    ...(inspection.instance
      ? { backendId: inspection.instance.backendId, pid: inspection.instance.pid }
      : {}),
    reason: inspection.reason
  };
}

/**
 * One data root has one serving process.
 *
 * A direct `serve` acquires the same ownership claim as a detached start.
 * A verified instance is reused,
 * an identity that cannot be confirmed is refused, and only the caller that
 * recorded the startup claim may publish the instance record.
 */
export type BackendServingStart =
  { kind: "existing"; instance: BackendInstance } | { kind: "claimed"; claim: BackendStarting };

export async function claimBackendServing(
  paths: BackendPaths,
  claimToken: string
): Promise<BackendServingStart> {
  const registered = await withFileLock(
    join(paths.runtimeDir, "backend-lifecycle"),
    async (): Promise<{ existing: BackendInstance } | { claim: BackendStarting }> => {
      const inspection = await inspectBackend(paths);
      if (inspection.state === "running") return { existing: inspection.instance };
      if (inspection.state === "conflict") throw new BackendInstanceConflict(inspection.reason);
      const starting = await readBackendStarting(paths);
      if (starting.value && (await startupIsAlive(starting.value))) throw startupConflict(starting.value);
      if (starting.exists) await removeBackendStarting(paths);
      await ensureBackendIdentity(paths);
      if (inspection.state === "stale") {
        await clearBackendStop(paths.runtimeDir, inspection.instance);
        await removeBackendInstance(paths, inspection.instance);
      }
      const claim: BackendStarting = {
        version: 1,
        token: claimToken,
        pid: process.pid,
        startedAt: new Date().toISOString()
      };
      await writeBackendStarting(paths, claim);
      return { claim };
    },
    { recoverDeadOwner: true, timeoutMs: LOCK_TIMEOUT_MS }
  );
  return "existing" in registered
    ? { kind: "existing", instance: registered.existing }
    : { kind: "claimed", claim: registered.claim };
}

/**
 * Publish the instance under the claim that started this boot.
 *
 * The claim is re-checked under the lock: a startup that lost ownership to a
 * newer one aborts instead of overwriting the record that process will serve.
 */
export async function publishBackendServing(
  paths: BackendPaths,
  claimToken: string,
  instance: BackendInstance
): Promise<void> {
  await withFileLock(
    join(paths.runtimeDir, "backend-lifecycle"),
    async () => {
      const claim = await readBackendStarting(paths);
      if (!claim.value || claim.value.token !== claimToken) throw new Error("后端启动归属已失效，未启动");
      await writeBackendInstance(paths, instance);
      await removeBackendStarting(paths, claimToken);
    },
    { recoverDeadOwner: true, timeoutMs: LOCK_TIMEOUT_MS }
  );
}

/** Give up a serving claim that never published an instance record. */
export async function releaseBackendServing(paths: BackendPaths, claimToken: string): Promise<void> {
  // eslint-disable-next-line no-restricted-syntax -- 调用方已在启动失败路径上，放弃归属是尽力清理；残留记录由下次启动按 pid 存活检查回收
  await removeBackendStarting(paths, claimToken).catch(() => undefined);
}

/**
 * Serve until an explicit stop.
 *
 * The instance record is the readiness signal clients wait for; it is written
 * after the port is listening and removed while the managed work settles. The
 * daemon awaits its own teardown: it never exits mid-cleanup, so a controller
 * that sees the process gone knows the record outcome is final. An instance
 * that already serves the data root is returned instead.
 */
export async function serveBackend({
  claimToken,
  ...edition
}: {
  /** The startup this process serves for; without it the process claims the data root itself. */
  claimToken?: string;
} & Pick<DashboardOptions, "queenLink" | "selfUpdate"> = {}): Promise<BackendStatus | undefined> {
  // Management clients only need lifecycle operations; load the server graph
  // inside the process that actually serves requests, before claiming a root.
  const trace = backendStartupTrace(process.env.FORMICAND_STARTUP_ATTEMPT);
  delete process.env.FORMICAND_STARTUP_ATTEMPT;
  const { createDashboardApplication } = await import("../dashboard/application.js");
  const build = await codeBuild();
  const root = await codeRoot();
  const env = process.env;
  const paths = backendPaths(formicandHome(env));
  // The models.dev copy lives in this backend's own data home, whatever an outer process named.
  env.FORMICAND_MODEL_CATALOG_CACHE = join(formicandHome(env), "cache", "models-dev.json");
  applyProxyEnvironment(readFormicandConfig());
  if (claimToken) {
    // A `start` child: the claim token is its authority, and publication
    // re-checks it under the lock. The parent may already be gone — the backend
    // must outlive the client that started it.
    const claim = await readBackendStarting(paths);
    if (!claim.value || claim.value.token !== claimToken) throw new Error("后端启动归属已失效，未启动");
  } else {
    // A direct serve: obey the same ownership rule as `start`.
    const started = await claimBackendServing(paths, randomBytes(32).toString("hex"));
    if (started.kind === "existing") return publicStatus(started.instance);
    claimToken = started.claim.token;
  }
  const identity = await ensureBackendIdentity(paths);
  const requested = env.FORMICAND_UI_PORT ? Number(env.FORMICAND_UI_PORT) : undefined;
  if (requested !== undefined && (!Number.isInteger(requested) || requested < 1 || requested > 65535))
    throw new Error("FORMICAND_UI_PORT 必须是 1–65535 的整数");
  let port: number;
  try {
    port = requested ?? (await availableLocalHttpPort());
  } catch (error) {
    await releaseBackendServing(paths, claimToken);
    throw error;
  }
  const token = env.FORMICAND_API_TOKEN?.trim() || randomBytes(32).toString("hex");
  env.FORMICAND_API_TOKEN = token;
  const startedAt = new Date().toISOString();
  const application = createDashboardApplication({
    port,
    ...edition,
    runBackendEndpoint: runBackendEndpointPath(paths.runtimeDir, identity.backendId),
    backendIdentity: { backendId: identity.backendId, startedAt }
  });
  try {
    await application.ready;
    trace?.applicationReady();
    await new Promise<void>((resolveListen, reject) => {
      application.server.once("error", reject);
      application.server.listen(port, "127.0.0.1", () => {
        trace?.listening();
        application.server.off("error", reject);
        resolveListen();
      });
    });
  } catch (error) {
    application.server.close();
    await releaseBackendServing(paths, claimToken);
    throw error;
  }
  const instance: BackendInstance = {
    version: 1,
    backendId: identity.backendId,
    createdAt: identity.createdAt,
    claimDigest: tokenDigest(claimToken),
    ...(build ? { build } : {}),
    codeRoot: root,
    pid: process.pid,
    port,
    url: application.dashboardUrl,
    token,
    startedAt
  };
  // Handlers exist before the record is published, so a stop that arrives
  // during publication is still a graceful teardown rather than a killed
  // process with a leftover record.
  let markReady!: () => void;
  const ready = new Promise<void>((done) => {
    markReady = done;
  });
  let published: BackendInstance | undefined;
  let closeStopObserver: (() => Promise<void>) | undefined;
  let stopping = false;
  let tearingDown = false;
  const teardown = (code: number) => {
    if (tearingDown) return;
    tearingDown = true;
    // No timer that exits mid-teardown: the controller bounds the wait and
    // treats a surviving record as an incomplete stop. Removing the record is
    // the daemon's own proof that managed cleanup completed.
    // Only the exit status and this log line remain once teardown fails.
    const failed = (error: unknown) => {
      console.error(
        `[formicand] backend teardown failed: ${error instanceof Error ? error.message : String(error)}`
      );
      process.exit(1);
    };
    const started = performance.now();
    void application
      .stop({ asked: code === 0 })
      // console.log drops a failed write, so a full disk cannot turn a clean teardown into a failed one.
      .then((steps) =>
        console.log(
          JSON.stringify({
            at: new Date().toISOString(),
            stage: "backend_teardown",
            elapsedMs: Math.round(performance.now() - started),
            steps
          })
        )
      )
      .then(() => closeStopObserver?.())
      .then(() => (published ? removeBackendInstance(paths, published) : undefined))
      .then(() => process.exit(code), failed);
  };
  const shutdown = (code: number) => {
    if (stopping) return;
    stopping = true;
    void ready.then(() => teardown(code));
  };
  process.on("SIGTERM", () => shutdown(0));
  process.on("SIGINT", () => shutdown(0));
  try {
    closeStopObserver = await observeBackendStop(paths.runtimeDir, instance, () => shutdown(0));
    await publishBackendServing(paths, claimToken, instance);
    published = instance;
    markReady();
  } catch (error) {
    markReady();
    teardown(1);
    throw error;
  }
  process.stdout.write(`formicand backend listening on ${instance.url}\n`);
  return undefined;
}

const HELP = `Usage: node dist/src/cli/backend.js <start|status|stop> [--help]
  start    Start a detached backend for the current data root, or report the running one
  status   Report the backend instance for the current data root
  stop     Ask the backend to finish managed work and exit
The backend keeps running after the client that started it exits. It never installs a system service.`;

function claimArgument(args: string[]): string | undefined {
  if (args.length === 0) return undefined;
  if (args.length !== 2 || args[0] !== "--claim" || !args[1])
    throw new Error("未知参数：serve 只接受内部启动归属 --claim <token>");
  const token = args[1];
  if (token.length > 200 || /[\s\0]/.test(token)) throw new Error("无效的后端启动归属");
  return token;
}

/** CLI entry for the standalone backend; importing this module starts nothing. */
export async function runBackendCommand(
  args: string[],
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  const [command = "status", ...rest] = args;
  if (command === "help" || args.some((argument) => isHelp(argument))) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (command === "serve") {
    const existing = await serveBackend({ claimToken: claimArgument(rest) });
    if (existing) process.stdout.write(`${JSON.stringify(existing)}\n`);
    return 0;
  }
  if (rest.length) throw new Error(`未知参数：${rest.join(" ")}`);
  if (command === "start") {
    process.stdout.write(`${JSON.stringify(await startBackend(env))}\n`);
    return 0;
  }
  if (command === "stop") {
    const result = await stopBackend(env);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return result.state === "incomplete" ? 1 : 0;
  }
  if (command === "status") {
    process.stdout.write(`${JSON.stringify(await backendStatus(env))}\n`);
    return 0;
  }
  throw new Error(`未知后端命令：${command}`);
}

function isHelp(value: string): boolean {
  return value === "--help" || value === "-h";
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  runBackendCommand(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  );
