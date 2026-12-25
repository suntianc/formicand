import { readdir, stat } from "node:fs/promises";
import type { AgentDefinition, AgentEntry } from "../runtime/agent-definitions.js";
import type { ReviewConclusion } from "../runtime/subagent-review.js";
import { dirname, join } from "node:path";
import type { FormicandConfig } from "../runtime/config.js";
import type { CapabilityGrant } from "../runtime/capability-provider.js";
import type {
  DelegatedModelRequest,
  ModelRoleRequest,
  ModelRoleSnapshot,
  ResolvedModelRole
} from "../runtime/role-models.js";
import type { PiThinkingLevel } from "../kit/model/model-settings.js";
import {
  builtinAgentSettings,
  apiDelegation,
  modelRoleSnapshot,
  resolveDelegatedModelRole,
  roleConnectionEnv,
  roleSettings
} from "../runtime/role-models.js";
import { hasUnfinishedSubagentWork } from "../runtime/subagent-work.js";
import {
  SubagentDispatchService,
  type SubagentCancelAccepted,
  type SubagentCancelRequest,
  type SubagentDispatchAccepted,
  type SubagentDispatchRequest
} from "../runtime/subagent-dispatch.js";
import {
  claimSubagentOwnership,
  readLiveSubagentOwner,
  releaseSubagentOwnership,
  type SubagentOwnership
} from "../runtime/subagent-owner.js";
import { LocalWorkspaceStore } from "../workspace/workspace-store.js";
import type { TaskLocation } from "./workspace-directory.js";
import { createFailureLog } from "./failure-log.js";
import { createLocalPrograms, type LocalPrograms } from "../local-agents/programs.js";
import { LocalSelectionError, PROGRAM_LABELS, type LocalSelection } from "../local-agents/selection.js";
import type { LocalLaunch } from "../local-agents/launch.js";
import { fitLevel } from "../kit/model/model-levels.js";

/**
 * The serving backend for delegated agent processes.
 *
 * One Dashboard owns delegated execution for every workspace root it serves:
 * it registers work items, launches the processes the queue says are runnable,
 * renews their leases, takes over the ones a previous backend left running, and
 * projects their exits.
 */
export interface SubagentBackendPorts {
  projectRoot: string;
  dashboardUrl: string;
  locateTask(taskId: string): Promise<TaskLocation>;
  workspaceRoots(): Promise<string[]>;
  /** This host's saved configuration; read again at every start boundary. */
  config(): FormicandConfig;
  localPrograms?: LocalPrograms;
  resolveMainModel(request: ModelRoleRequest): ResolvedModelRole;
  withDirectDraft?(
    taskId: string,
    draftId: string,
    dispatch: (directory: string) => Promise<SubagentDispatchAccepted>
  ): Promise<SubagentDispatchAccepted>;
  /** The requirement checkout a bound work item forks from. */
  development(input: { taskId: string; developmentId: string }): Promise<{ directory: string } | undefined>;
  reviewDevelopment(input: { taskId: string; reviewId: string }): Promise<string>;
  /** The candidate frozen for the requirement's open review. */
  frozenCandidate(input: {
    taskId: string;
    developmentId: string;
    reviewId?: string;
  }): Promise<{ repository: string; commit: string; reviewId?: string; brief?: string } | undefined>;
  /** Import a finished Reviewer's conclusion into the review it examined, before Main is called back. */
  importReview?(input: {
    taskId: string;
    reviewId: string;
    callId: string;
    review?: ReviewConclusion;
  }): Promise<string>;
  /** The custom Agent a delegation names, resolved for the Task's project. */
  agent?(input: { taskId: string; name: string }): Promise<AgentEntry & { definition: AgentDefinition }>;
  /** Grants for the upload IDs Main named. */
  grants(input: { taskId: string; attachments: unknown }): Promise<CapabilityGrant[]>;
  /** Where this host keeps its configuration file and Pi profile. */
  configPath?(): string | undefined;
  piAgentDir?(): string | undefined;
  pollMs?: number;
  leaseMs?: number;
  /** How often the whole workspace is re-scanned for work nobody is watching. */
  sweepMs?: number;
  /** How long a refused ownership claim is trusted before it is re-examined. */
  refusalRecheckMs?: number;
}

export interface SubagentBackend {
  /** Take ownership and adopt what a previous backend left behind. */
  start(): Promise<void>;
  dispatch(request: SubagentDispatchRequest): Promise<SubagentDispatchAccepted>;
  cancel(request: SubagentCancelRequest): Promise<SubagentCancelAccepted>;
  running(input: { taskId: string; runId: string }): Promise<boolean>;
  /** Whether this Run still has delegated work in flight or undelivered. */
  unfinishedWork(input: { taskId: string; runId: string }): Promise<boolean>;
  ownership(workspaceRoot: string): SubagentOwnership | undefined;
  stop(): Promise<void>;
}

interface TrackedRun {
  workspaceRoot: string;
  taskId: string;
  runId: string;
}

const key = (input: TrackedRun) => `${input.workspaceRoot}\0${input.taskId}\0${input.runId}`;

export function createSubagentBackend(ports: SubagentBackendPorts): SubagentBackend {
  const programs =
    ports.localPrograms ??
    createLocalPrograms({
      config: () => ports.config().localPrograms,
      async save() {
        throw new Error("派活服务不能修改本机程序设置");
      },
      async changed() {}
    });
  async function checkLocal(selection: LocalSelection) {
    if (selection.program !== "claude")
      throw new LocalSelectionError(
        PROGRAM_LABELS[selection.program] + " 尚不支持在此版本运行，请在设置中选择其他程序"
      );
    return programs.forDispatch(selection);
  }
  const services = new Map<string, SubagentDispatchService>();
  const tracked = new Map<string, TrackedRun>();
  // Discovery repeats every few seconds; a lasting failure is logged once.
  const discoveryFailures = createFailureLog();
  const ownership = new Map<string, SubagentOwnership>();
  // A refusal is re-examined on this cadence: the owner it lost to can die, and
  // a backend that refused once must then take the root rather than serve it
  // half-owned until a restart.
  const refusalCheckedAt = new Map<string, number>();
  const refusalRecheckMs = Math.max(0, ports.refusalRecheckMs ?? 5_000);
  // Runs a discovery pass found with nothing unfinished, by the state of the
  // files that would change when work is added. Rereading them under the
  // queue lock every pass cost a lock per Run of every Task, every few seconds.
  const idleRuns = new Map<string, string>();
  let timer: ReturnType<typeof setInterval> | undefined;
  const pendingMaintenance = new Set<Promise<void>>();
  function maintainInBackground(work: Promise<void>) {
    const trackedWork = work.finally(() => pendingMaintenance.delete(trackedWork));
    pendingMaintenance.add(trackedWork);
  }
  let sweeping = false;
  let stopping = false;
  /** Read through a function so a callback body does not narrow the flag to false. */
  const isStopping = (): boolean => stopping;

  const serviceFor = (workspaceRoot: string): SubagentDispatchService => {
    const existing = services.get(workspaceRoot);
    if (existing) return existing;
    const service = new SubagentDispatchService({
      workspaceRoot,
      harnessRoot: ports.projectRoot,
      ...(ports.pollMs === undefined ? {} : { pollMs: ports.pollMs }),
      ...(ports.leaseMs === undefined ? {} : { leaseMs: ports.leaseMs }),
      development: (input) => ports.development(input),
      reviewDevelopment: ports.reviewDevelopment,
      frozenCandidate: (input) => ports.frozenCandidate(input),
      ...(ports.importReview ? { importReview: ports.importReview } : {}),
      grants: (input) => ports.grants(input),
      ...(ports.agent ? { agent: (input) => ports.agent!(input) } : {}),
      builtinAgent: ({ role, projectDirectory }) =>
        builtinAgentSettings(ports.config(), role, projectDirectory),
      roleProfile: (role, directory) => roleSettings(ports.config(), role, directory).profileId,
      checkLocal,
      recordLimit: programs.recordLimit,
      // A settled item can be the prerequisite that unblocks another one.
      // Waiting for the next sweep would delay that start by a full cycle, so
      // the run is re-evaluated as soon as its queue row is terminal.
      onSettled: (result) => {
        maintainInBackground(
          followSettled(workspaceRoot, result.taskId, result.runId).catch((error) =>
            console.error(
              `[formicand] starting dependent subagent work failed: ${
                error instanceof Error ? error.message : String(error)
              }`
            )
          )
        );
      },
      env: async (input) => {
        const config = ports.config();
        const selection = resolveDelegatedModelRole(config, input.delegation, {});
        if (selection && "kind" in selection) {
          const { settings, executablePath, version, subscription, offered } = await checkLocal(selection);
          const requested = selection.thinkingLevel ?? offered?.defaultEffort;
          const effort =
            offered && requested
              ? offered.levels.length
                ? fitLevel(requested, offered.levels)
                : undefined
              : requested;
          const launch: LocalLaunch = {
            program: selection.program,
            model: selection.model,
            effort,
            runPermission: selection.runPermission,
            executablePath,
            version,
            inheritUserConfig: settings.inheritUserConfig,
            formicandEntrypoint: subscription && settings.formicandEntrypoint
          };
          const configPath = ports.configPath?.();
          return {
            env: {
              FORMICAND_LOCAL_AGENT: JSON.stringify(launch),
              ...(configPath
                ? { FORMICAND_CONFIG: configPath, FORMICAND_CONFIG_ROOT: dirname(configPath) }
                : {}),
              ...(config.subagentTimeoutMs !== undefined &&
              process.env.FORMICAND_SUBAGENT_TIMEOUT_MS === undefined
                ? { FORMICAND_SUBAGENT_TIMEOUT_MS: String(config.subagentTimeoutMs) }
                : {})
            },
            snapshot: {
              ...selection,
              ...(offered?.name ? { modelName: offered.name } : {}),
              thinkingLevel: effort,
              connectionName: PROGRAM_LABELS[selection.program]
            }
          };
        }
        return delegatedEnv(
          {
            ...input,
            config,
            resolveMainModel: ports.resolveMainModel,
            projectRoot: ports.projectRoot,
            configPath: ports.configPath?.(),
            piAgentDir: ports.piAgentDir?.()
          },
          selection
        );
      }
    });
    services.set(workspaceRoot, service);
    return service;
  };

  async function claim(workspaceRoot: string): Promise<boolean> {
    const cached = ownership.get(workspaceRoot);
    if (cached?.owned) return true;
    if (cached) {
      if (Date.now() - (refusalCheckedAt.get(workspaceRoot) ?? 0) < refusalRecheckMs) return false;
      // Still the same live owner: keep refusing without claiming each cycle.
      const live = await readLiveSubagentOwner(workspaceRoot);
      if (live && live.pid === cached.owner?.pid) {
        refusalCheckedAt.set(workspaceRoot, Date.now());
        return false;
      }
    }
    const claimed = await claimSubagentOwnership(workspaceRoot);
    ownership.set(workspaceRoot, claimed);
    if (claimed.owned) refusalCheckedAt.delete(workspaceRoot);
    else refusalCheckedAt.set(workspaceRoot, Date.now());
    return claimed.owned;
  }

  /** Re-evaluate one Run after one of its items settled. */
  async function followSettled(workspaceRoot: string, taskId: string, runId: string): Promise<void> {
    if (stopping) return;
    const run = { workspaceRoot, taskId, runId };
    if (!(await claim(workspaceRoot))) return;
    tracked.set(key(run), run);
    await serviceFor(workspaceRoot).maintain({ taskId, runId });
  }

  async function track(workspaceRoot: string, taskId: string, runId: string): Promise<void> {
    const run = { workspaceRoot, taskId, runId };
    if (!(await claim(workspaceRoot))) return;
    tracked.set(key(run), run);
  }

  /**
   * Adopt and start everything this workspace's own records say is runnable.
   *
   * A record left by a backend that is gone (or by one that started a process
   * the instant before it stopped) has no owner watching it; this pass is what
   * turns such a record back into an observed process instead of a work item
   * Main waits for forever. Only runs with unfinished work are tracked.
   */
  async function discover(workspaceRoot: string): Promise<void> {
    if (isStopping() || !(await claim(workspaceRoot))) return;
    // A root whose task list cannot be read fails this pass for that root only;
    // the caller reports it and the next periodic pass tries again.
    const tasks = await new LocalWorkspaceStore(workspaceRoot).listTasks();
    for (const task of tasks) {
      const runsKey = `${workspaceRoot}\0${task.taskId}`;
      const runs = await readdir(join(workspaceRoot, task.taskId, "runs"), { withFileTypes: true }).then(
        (entries) => {
          discoveryFailures.clear(runsKey);
          return entries;
        },
        (error: NodeJS.ErrnoException) => {
          // A Task without a runs folder has never run.
          if (error.code === "ENOENT") return [];
          // One unreadable Task does not stop the scan of the others.
          discoveryFailures.report(
            runsKey,
            error,
            (failure) => `subagent discovery skipped ${task.taskId}: ${failure}`
          );
          return [];
        }
      );
      for (const entry of runs) {
        if (!entry.isDirectory()) continue;
        const run = { workspaceRoot, taskId: task.taskId, runId: entry.name };
        const runKey = key(run);
        if (tracked.has(runKey)) continue;
        const state = await workState(run);
        if (idleRuns.get(runKey) === state) continue;
        if (!(await hasUnfinishedWork(run))) {
          idleRuns.set(runKey, state);
          continue;
        }
        idleRuns.delete(runKey);
        await serviceFor(workspaceRoot).adopt({ taskId: run.taskId, runId: run.runId });
        tracked.set(runKey, run);
      }
    }
  }

  async function sweep(): Promise<void> {
    if (sweeping || stopping) return;
    sweeping = true;
    try {
      for (const run of [...tracked.values()]) {
        const service = serviceFor(run.workspaceRoot);
        try {
          await service.maintain({ taskId: run.taskId, runId: run.runId });
          if (!(await hasUnfinishedWork(run)) && !(await service.running(run))) tracked.delete(key(run));
        } catch (error) {
          console.error(
            `[formicand] subagent maintenance failed for ${run.taskId}/${run.runId}: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
        }
      }
    } finally {
      sweeping = false;
    }
  }

  /**
   * What would change when a Run gains work: its queue is rewritten by rename,
   * and a new Subagent adds a folder. Neither existing means it never had any.
   */
  async function workState(run: TrackedRun): Promise<string> {
    const root = join(run.workspaceRoot, run.taskId, "runs", run.runId);
    const changed = (path: string) =>
      stat(path).then(
        (info) => `${info.ino}:${info.mtimeMs}`,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return "none";
          throw error;
        }
      );
    return `${await changed(join(root, "queue.json"))}|${await changed(join(root, "agents", "subagents"))}`;
  }

  async function hasUnfinishedWork(run: TrackedRun): Promise<boolean> {
    return hasUnfinishedSubagentWork(run);
  }

  const discoverReported = (root: string) =>
    discover(root).then(
      () => discoveryFailures.clear(root),
      (error: unknown) =>
        discoveryFailures.report(
          root,
          error,
          (failure) => `subagent discovery failed for ${root}: ${failure}`
        )
    );

  return {
    async start() {
      if (!stopping) {
        // A startup scan that fails (a workspace root removed underneath it) is
        // reported and retried by the periodic pass; it must not surface as an
        // unhandled rejection in a fire-and-forget startup hook.
        const roots = await ports.workspaceRoots().catch((error: unknown) => {
          console.error(
            `[formicand] subagent discovery skipped at startup: ${error instanceof Error ? error.message : String(error)}`
          );
          return [];
        });
        await Promise.all(roots.map(discoverReported));
      }
      const interval = Math.max(100, ports.pollMs ?? 1_000);
      const sweepEvery = Math.max(1, Math.round((ports.sweepMs ?? 5_000) / interval));
      let cycles = 0;
      timer = setInterval(() => {
        if (isStopping()) return;
        cycles += 1;
        if (!sweeping) maintainInBackground(sweep());
        if (cycles % sweepEvery === 0)
          maintainInBackground(
            (async () => {
              const roots = await ports.workspaceRoots();
              discoveryFailures.clear("workspace roots");
              for (const root of roots) {
                if (isStopping()) return;
                await discoverReported(root);
              }
            })().catch((error: unknown) =>
              discoveryFailures.report(
                "workspace roots",
                error,
                (failure) => `subagent discovery failed: ${failure}`
              )
            )
          );
      }, interval);
      timer.unref();
    },

    async dispatch(request) {
      const location = await ports.locateTask(request.taskId);
      const runId = request.runId?.trim() || location.task.activeRunId;
      if (!runId) throw new Error("当前对话没有可派单的运行");
      await track(location.workspaceRoot, request.taskId, runId);
      const dispatch = (directory?: string) =>
        serviceFor(location.workspaceRoot).dispatch({ ...request, runId }, directory);
      const accepted =
        request.draftId && ports.withDirectDraft
          ? await ports.withDirectDraft(request.taskId, request.draftId, dispatch)
          : await dispatch();
      tracked.set(key({ workspaceRoot: location.workspaceRoot, taskId: request.taskId, runId }), {
        workspaceRoot: location.workspaceRoot,
        taskId: request.taskId,
        runId
      });
      return accepted;
    },

    async cancel(request) {
      const location = await ports.locateTask(request.taskId);
      const runId = request.runId?.trim() || location.task.activeRunId;
      if (runId) await track(location.workspaceRoot, request.taskId, runId);
      return await serviceFor(location.workspaceRoot).cancel({ ...request, ...(runId ? { runId } : {}) });
    },

    async running(input) {
      const location = await ports.locateTask(input.taskId);
      return await serviceFor(location.workspaceRoot).running(input);
    },

    async unfinishedWork(input) {
      const location = await ports.locateTask(input.taskId);
      return hasUnfinishedSubagentWork({
        workspaceRoot: location.workspaceRoot,
        taskId: input.taskId,
        runId: input.runId
      });
    },

    ownership(workspaceRoot) {
      return ownership.get(workspaceRoot);
    },

    async stop() {
      stopping = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      // Finish the last queue write before a replacement backend takes ownership.
      await Promise.all(pendingMaintenance);
      for (const workspaceRoot of services.keys())
        await releaseSubagentOwnership(workspaceRoot)
          // eslint-disable-next-line no-restricted-syntax -- 后端正在退出：释放属主失败时记录里的 pid 已不存在，下一个后端会按身份接管
          .catch(() => undefined);
      for (const service of services.values()) service.close();
      services.clear();
      tracked.clear();
      if (!ports.localPrograms) await programs.stop();
    }
  };
}

/**
 * The environment one delegated item launches with.
 *
 * The binding is read at this start boundary; an ordinary item with no binding
 * keeps the connection its Main Run was admitted with. Nothing secret is
 * written into the durable queue: only the non-sensitive snapshot is recorded
 * so the interface can label the model this launch chose.
 */
export function delegatedEnv(
  input: {
    taskId: string;
    runId: string;
    callId: string;
    agentId: string;
    role: "executor" | "reviewer";
    delegation: DelegatedModelRequest;
    grants: CapabilityGrant[];
    thinkingLevel?: PiThinkingLevel;
    projectDirectory?: string;
    config: FormicandConfig;
    resolveMainModel(request: ModelRoleRequest): ResolvedModelRole;
    projectRoot: string;
    configPath?: string;
    piAgentDir?: string;
  },
  resolved = resolveDelegatedModelRole(input.config, input.delegation, {})
): { env: NodeJS.ProcessEnv; snapshot?: ModelRoleSnapshot } {
  // The custom Agent's level, then the role's, then the bound connection's own.
  const bound = apiDelegation(resolved);
  // Unbound, the item runs on Main's connection: an Agent or role level still
  // wins over the level Main is running at.
  const roleLevel = roleSettings(input.config, input.role, input.delegation.projectDirectory).thinkingLevel;
  const fallbackLevel = input.delegation.thinkingLevel ?? roleLevel ?? input.thinkingLevel;
  const fallback = bound
    ? undefined
    : input.resolveMainModel({
        ...(input.delegation.model ? { model: input.delegation.model } : {}),
        ...(fallbackLevel ? { thinkingLevel: fallbackLevel } : {}),
        ...(input.delegation.projectDirectory ? { projectDirectory: input.delegation.projectDirectory } : {})
      });
  const selection = bound ?? fallback!;
  return {
    env: {
      ...roleConnectionEnv(selection),
      FORMICAND_WORKSPACE: join(input.projectRoot, input.taskId),
      FORMICAND_TASK_ID: input.taskId,
      FORMICAND_RUN_ID: input.runId,
      ...(input.projectDirectory ? { FORMICAND_PROJECT_DIR: input.projectDirectory } : {}),
      ...(input.configPath
        ? { FORMICAND_CONFIG: input.configPath, FORMICAND_CONFIG_ROOT: dirname(input.configPath) }
        : {}),
      ...(input.piAgentDir ? { PI_CODING_AGENT_DIR: input.piAgentDir } : {}),
      ...(input.grants.length > 0 ? { FORMICAND_AGENT_GRANTS: JSON.stringify(input.grants) } : {})
    },
    // The label is recorded for every launch, not only a role-bound one: the
    // status view names the model a work item actually ran on.
    snapshot: { ...modelRoleSnapshot(selection), role: input.role }
  };
}
