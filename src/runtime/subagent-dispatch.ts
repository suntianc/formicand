import {
  delegatedLocalSelection,
  parseLocalSelection,
  LocalSelectionError,
  type LocalProgram,
  type LocalSelection
} from "../local-agents/selection.js";
import { continuationSession, NEW_WORK, type ExhaustedLimit } from "../local-agents/launch.js";
import { RequestInputError } from "../kit/request-input-error.js";
import type { ReviewConclusion, ReviewScope } from "./subagent-review.js";
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { id, now, transitionCall, type Call } from "../domain/types.js";
import { JsonlEventStore } from "../storage/event-store.js";
import { git } from "../workspace/development-workspace.js";
import type { WorkItemSite } from "../workspace/work-item-workspace.js";
import { LocalWorkspaceStore } from "../workspace/workspace-store.js";
import { agentDisplayName, reserveSubagentIdentity } from "./agent-identity.js";
import { agentProcessDirectory } from "./agent-process.js";
import type { CapabilityGrant } from "./capability-provider.js";
import type {
  BuiltinAgentSettings,
  DelegatedModelRequest,
  ModelRoleSnapshot,
  ResolvedLocalModelRole
} from "./role-models.js";
import type { PiThinkingLevel } from "../kit/model/model-settings.js";
import { DurableScheduler, type WorkItem } from "./scheduler.js";
import { SubagentProcessService, type SubagentProcessResult } from "./subagent-processes.js";
import { resolveCapabilities } from "./task-capabilities.js";
import {
  agentSnapshot,
  BUILTIN_AGENT_NAMES,
  type AgentDefinition,
  type AgentEntry
} from "./agent-definitions.js";
import { whenMissing } from "../platform/missing-file.js";

/**
 * The backend's half of delegation.
 *
 * Main asks for a work item; this service registers it in the Run's durable
 * queue — the one record a status read, a wait, a restart and a reviewer all
 * agree on — and then answers with the identity the requester needs. Launching
 * is the process service's job, so a queued item is the same durable fact
 * whether it is started now, after its prerequisites finish, or by a backend
 * that adopted this workspace.
 */

/** What Main's `call_subagent` request contributes. Nothing here is trusted as a path or identity. */
export interface SubagentDispatchRequest {
  taskId: string;
  /** The Run the item belongs to; refused when it is no longer the Task's own Run. */
  runId?: string;
  task: string;
  role: "executor" | "reviewer";
  /** A custom Agent by name; its permission decides the role. */
  agent?: string;
  dependsOn?: string[];
  draftId?: string;
  developmentId?: string;
  continueCallId?: string;
  reviewId?: string;
  /** Explicit upload IDs this work item may inspect. */
  attachments?: unknown;
  /** One-off connection choice, resolved on this host when the item starts. */
  profileId?: string;
  model?: string;
  /** The reasoning level the launching Run used; only an unbound item inherits it. */
  thinkingLevel?: PiThinkingLevel;
}

export interface SubagentDispatchAccepted {
  callId: string;
  taskId: string;
  runId: string;
  agentId: string;
  name: string;
  role: "executor" | "reviewer";
  /** The custom Agent this item runs as. */
  agent?: string;
  draftId?: string;
  developmentId?: string;
  workspace?: string;
  continuedFrom?: string;
  dependsOn?: string[];
}

interface LaunchEnvironment {
  env: NodeJS.ProcessEnv;
  snapshot?: ModelRoleSnapshot | (ResolvedLocalModelRole & { connectionName: string });
}

export interface SubagentDispatchPorts {
  workspaceRoot: string;
  harnessRoot: string;
  /** Lease a launched item holds; renewed by every maintenance cycle. */
  leaseMs?: number;
  pollMs?: number;
  /** The requirement checkout a bound item forks from. */
  reviewDevelopment?(input: { taskId: string; reviewId: string }): Promise<string>;
  development?(input: { taskId: string; developmentId: string }): Promise<{ directory: string } | undefined>;
  /**
   * The frozen candidate a Reviewer must examine.
   *
   * A Reviewer never reads the start-time HEAD: the candidate commit is fixed
   * when the review is frozen, so a later commit in the Executor's checkout
   * cannot move the site under it.
   */
  frozenCandidate?(input: {
    taskId: string;
    developmentId: string;
    /** The review to examine; required when several are frozen at once. */
    reviewId?: string;
  }): Promise<
    { repository: string; commit: string; reviewId?: string; brief?: string; scope?: ReviewScope } | undefined
  >;
  /** The custom Agent a delegation names, fixed for the item; an error names a missing one. */
  agent?(input: { taskId: string; name: string }): Promise<AgentEntry & { definition: AgentDefinition }>;
  /** What the user set for a built-in role in this project, read when the item is dispatched. */
  builtinAgent?(input: { role: "executor" | "reviewer"; projectDirectory?: string }): BuiltinAgentSettings;
  roleProfile?(role: "executor" | "reviewer", directory?: string): string | undefined;
  checkLocal?(selection: LocalSelection): Promise<unknown>;
  recordLimit?(program: LocalProgram, limit: ExhaustedLimit): void;
  /** Grants for the upload IDs Main named; refused here, before any work item exists. */
  grants?(input: { taskId: string; attachments: unknown }): Promise<CapabilityGrant[]>;
  /**
   * The environment one item launches with, resolved when it actually starts.
   *
   * The returned snapshot is non-sensitive and only labels the model this
   * launch chose; the connection itself stays in the environment.
   */
  env?(input: {
    taskId: string;
    runId: string;
    callId: string;
    agentId: string;
    role: "executor" | "reviewer";
    delegation: DelegatedModelRequest;
    grants: CapabilityGrant[];
    thinkingLevel?: PiThinkingLevel;
  }): LaunchEnvironment | Promise<LaunchEnvironment>;
  onSettled?(result: SubagentProcessResult): void | Promise<void>;
  /**
   * Bring a finished Reviewer's conclusion into the review it examined, before
   * Main is called back; the text it returns goes into that callback.
   */
  importReview?(input: {
    taskId: string;
    reviewId: string;
    callId: string;
    review?: ReviewConclusion;
  }): Promise<string>;
}

export interface SubagentCancelRequest {
  taskId: string;
  runId?: string;
  callId: string;
  reason?: string;
}

export interface SubagentCancelAccepted {
  callId: string;
  agentId: string;
  status: "cancelled" | "already_terminal";
  previousStatus: string;
}

interface StoredContinuation {
  fromCallId: string;
  /**
   * The call whose Pi session this turn continues.
   *
   * A rework of a rework still appends to the first session, so the transcript
   * and the agent identity stay the same across every round.
   */
  sessionCallId?: string;
}

interface StoredPayload {
  localProgram?: LocalProgram;
  task?: string;
  projectDirectory?: string;
  workItemSite?: WorkItemSite;
  reviewSite?: { repository: string; commit: string; directory: string };
  developmentId?: string;
  continuation?: StoredContinuation;
  dependsOn?: string[];
  delegation?: DelegatedModelRequest;
  thinkingLevel?: PiThinkingLevel;
  capabilityGrants?: CapabilityGrant[];
  /** The custom Agent's definition as it was when the item was dispatched. */
  agentDefinition?: AgentDefinition;
  /** A built-in Executor's or Reviewer's skills, MCP servers and extra prompt at dispatch. */
  builtinAgent?: BuiltinAgentSettings;
  /** What a Reviewer's findings may cite, from the frozen review. */
  reviewScope?: ReviewScope;
}

export class SubagentDispatchService {
  private readonly processes: SubagentProcessService;

  constructor(private readonly ports: SubagentDispatchPorts) {
    this.processes = new SubagentProcessService({
      workspaceRoot: ports.workspaceRoot,
      harnessRoot: ports.harnessRoot,
      env: {},
      ...(ports.pollMs === undefined ? {} : { pollMs: ports.pollMs }),
      ...(ports.leaseMs === undefined ? {} : { leaseMs: ports.leaseMs }),
      envFor: async (item) => await this.envFor(item),
      recordLimit: ports.recordLimit,
      onSettled: (result) => this.ports.onSettled?.(result),
      ...(ports.importReview ? { importReview: ports.importReview } : {})
    });
  }

  /** Whether this Run still has a delegated process in flight. */
  async running(input: { taskId: string; runId: string }): Promise<boolean> {
    return this.processes.running(input);
  }

  /** Take over the processes a previous backend left running for this Run. */
  async adopt(input: { taskId: string; runId: string }): Promise<void> {
    await this.processes.adopt(input);
  }

  /** Start anything that became runnable and keep the running leases alive. */
  async maintain(input: { taskId: string; runId: string }): Promise<void> {
    await this.processes.maintain(input);
    await this.processes.startQueued(input);
  }

  /**
   * Register one work item and start it when its prerequisites allow.
   *
   * Everything that can be refused is refused before the first durable write,
   * so a rejected request leaves no work item Main would later have to
   * reconcile. Once the item is queued, a start failure is that item's own
   * outcome — with its own callback — instead of an error the model interprets.
   */
  async dispatch(
    request: SubagentDispatchRequest,
    draftDirectory?: string
  ): Promise<SubagentDispatchAccepted> {
    if (
      !!draftDirectory !== !!request.draftId ||
      (request.draftId && (request.developmentId || request.reviewId || request.continueCallId))
    )
      throw new RequestInputError("Direct 草稿派单必须使用已选草稿，且不能同时指定正式开发、审查或续接。");
    const taskId = request.taskId;
    if (!/^[A-Za-z0-9._-]+$/.test(taskId)) throw new Error("派单的任务 ID 不合法");
    const named = await this.namedAgent(taskId, request);
    const role = named.role;
    const taskWorkspace = join(this.ports.workspaceRoot, taskId);
    const task = await new LocalWorkspaceStore(this.ports.workspaceRoot).readTask(taskId);
    const runId = request.runId?.trim() || task.activeRunId;
    if (!runId) throw new Error("当前对话没有可派单的运行");
    if (!/^[A-Za-z0-9._-]+$/.test(runId)) throw new Error("派单的运行 ID 不合法");
    if (task.activeRunId && task.activeRunId !== runId)
      throw new Error("派单的运行已经结束或已更换；不要在旧运行里继续派单");
    const runPath = join(this.ports.workspaceRoot, taskId, "runs", runId);
    const scheduler = new DurableScheduler(join(runPath, "queue.json"));
    const events = new JsonlEventStore(join(runPath, "run_events.jsonl"));
    const items = await scheduler.list();
    const terminal = (status: string) =>
      status === "completed" || status === "failed" || status === "cancelled";
    const dependsOn = [
      ...new Set(
        (request.dependsOn ?? []).filter(
          (stepId): stepId is string => typeof stepId === "string" && stepId.trim().length > 0
        )
      )
    ];
    if (dependsOn.length > 0) {
      const known = new Set(items.map((item) => item.stepId));
      const unknown = dependsOn.filter((stepId) => !known.has(stepId));
      if (unknown.length > 0)
        throw new RequestInputError(
          `dependsOn 引用了本 Run 中不存在的工作项：${unknown.join("、")}；只能依赖已委派的 callId`
        );
    }
    const continued = request.continueCallId
      ? await this.continuation(items, request.continueCallId, taskWorkspace, terminal)
      : undefined;
    // A rework is the same Agent: the definition the first round ran with, not a newer one.
    const agentDefinition = continued?.agentDefinition ?? named.entry?.definition;
    // A local profile owns its model. Never carry the previous model across an API/local switch.
    // Keep the original Agent's instructions and tools. Check its current program
    // even when Maestro continued by call id without repeating the Agent's name.
    const currentAgent =
      continued?.agentDefinition && this.ports.agent
        ? (named.entry ?? (await this.ports.agent({ taskId, name: continued.agentDefinition.name })))
            .definition
        : agentDefinition;
    const profileId = request.profileId?.trim() || currentAgent?.profile;
    const explicitModel = request.model?.trim() || undefined;
    const local = delegatedLocalSelection(profileId, explicitModel);
    const model =
      explicitModel ??
      (local || parseLocalSelection(currentAgent?.profile) ? undefined : currentAgent?.model);
    const builtinAgent = agentDefinition
      ? undefined
      : (continued?.builtinAgent ??
        this.ports.builtinAgent?.({
          role,
          ...(task.projectDirectory ? { projectDirectory: task.projectDirectory } : {})
        }));
    if (continued && request.agent && continued.agentDefinition?.name !== request.agent)
      throw new Error(`工作项 ${request.continueCallId} 不是 Agent ${request.agent} 做的，不能以它续接`);
    if (continued && role !== "executor")
      throw new Error("continueCallId 只能续接 Executor 工作项，Reviewer 不能续接");
    if (draftDirectory && role === "reviewer")
      throw new Error(
        "Reviewer 需要冻结的候选版本。仅预览时请用 Executor 只读核对当前草稿，正式交付时用 promote_direct 和 freeze_candidate。"
      );
    if (request.reviewId && (role !== "reviewer" || continued)) throw new Error("reviewId 只能用于独立审查");
    const selected = delegatedLocalSelection(
      profileId ?? this.ports.roleProfile?.(role, task.projectDirectory),
      model
    );
    if (continued) {
      const session = await continuationSession(continued.directory, selected?.program);
      if (!session) {
        const files = await readdir(continued.directory).catch(whenMissing([] as string[]));
        if (!files.some((file) => file.endsWith(".jsonl")))
          throw new LocalSelectionError(
            "工作项 " +
              request.continueCallId +
              " 没有可续接的会话记录；不能新建 Agent 冒充原上下文。" +
              NEW_WORK
          );
      }
    }
    if (selected) await this.ports.checkLocal?.(selected);
    const requestedDevelopment =
      request.developmentId?.trim() ||
      (request.reviewId
        ? await this.ports.reviewDevelopment?.({ taskId, reviewId: request.reviewId })
        : undefined);
    if (request.reviewId && !requestedDevelopment) throw new Error("审查没有对应的开发记录");
    if (continued && requestedDevelopment && continued.developmentId !== requestedDevelopment)
      throw new Error(`工作项 ${request.continueCallId} 不属于需求 ${requestedDevelopment}`);
    const developmentId = continued?.developmentId ?? requestedDevelopment;
    const development = developmentId ? await this.ports.development?.({ taskId, developmentId }) : undefined;
    if (developmentId && !development?.directory)
      throw new Error(`需求 ${developmentId} 没有本机就绪的现场；先用同一需求的 create 接上它再派单`);
    const callId = `call-${randomUUID()}`;
    const boundWorkspace = development
      ? {
          developmentDirectory: resolve(development.directory),
          directory: join(resolve(development.directory), "..", "work-items", callId),
          branch: `formicand/work/${callId}`
        }
      : undefined;
    const workItemSite = continued?.workItemSite ?? boundWorkspace;
    const projectDirectory = workItemSite?.directory ?? draftDirectory ?? task.projectDirectory;
    if (!projectDirectory) throw new Error("这个对话没有项目目录，也没有需求现场；无法为工作项确定运行位置");
    // The identity and the site are decided together: a Reviewer's checkout is
    // its own process directory, and its candidate is frozen before it exists.
    const { agentId } = continued
      ? { agentId: continued.agentId }
      : await reserveSubagentIdentity(taskWorkspace);
    const reviewed =
      role === "reviewer"
        ? await this.reviewSite({
            taskId,
            runId,
            agentId,
            developmentId,
            development,
            workItemSite,
            projectDirectory,
            ...(request.reviewId?.trim() ? { reviewId: request.reviewId.trim() } : {})
          })
        : undefined;
    const reviewSite = reviewed && {
      repository: reviewed.repository,
      commit: reviewed.commit,
      directory: reviewed.directory
    };
    const capabilityGrants =
      request.attachments === undefined ? [] : await this.grants(taskId, request.attachments);
    const delegation: DelegatedModelRequest = {
      role,
      ...(profileId ? { profileId } : {}),
      ...(model ? { model } : {}),
      ...(agentDefinition?.thinking ? { thinkingLevel: agentDefinition.thinking } : {}),
      ...(agentDefinition ? { customAgent: true } : {}),
      ...(agentDefinition?.runPermission ? { runPermission: agentDefinition.runPermission } : {}),
      // The user's project, not the item's checkout: its role settings are keyed by it.
      ...(task.projectDirectory ? { projectDirectory: task.projectDirectory } : {})
    };
    const call: Call = {
      callId,
      callerAgentId: "main",
      calleeAgentId: agentId,
      importance: "normal",
      callbackPolicy: "on_complete",
      interruptOnCallback: false,
      state: "created",
      createdAt: now(),
      updatedAt: now()
    };
    // The item is durably visible from here on: wait/status tools and a backend
    // that adopts this Run read this row, not a notification from this process.
    const work = {
      stepId: callId,
      taskId,
      runId,
      agentId,
      importance: "normal" as const,
      payload: {
        ...(selected ? { localProgram: selected.program } : {}),
        task: [reviewed?.brief, request.task].filter(Boolean).join("\n\n"),
        projectDirectory,
        ...(request.draftId ? { draftId: request.draftId } : {}),
        ...(workItemSite ? { workItemSite } : {}),
        ...(reviewSite ? { reviewSite } : {}),
        ...(reviewed?.reviewId ? { reviewId: reviewed.reviewId } : {}),
        ...(developmentId ? { developmentId } : {}),
        ...(continued
          ? {
              continuation: {
                fromCallId: request.continueCallId!,
                ...(continued.sessionCallId !== request.continueCallId
                  ? { sessionCallId: continued.sessionCallId }
                  : {})
              }
            }
          : {}),
        ...(dependsOn.length > 0 ? { dependsOn } : {}),
        ...(request.thinkingLevel ? { thinkingLevel: request.thinkingLevel } : {}),
        delegation,
        capabilityGrants,
        ...(agentDefinition ? { agentDefinition } : {}),
        ...(builtinAgent ? { builtinAgent } : {}),
        ...(reviewed?.scope ? { reviewScope: reviewed.scope } : {})
      },
      maxAttempts: resolveCapabilities(task.capabilities).maxAttempts
    };
    await scheduler.enqueue(work, {
      requireIdleAgent: !!continued,
      traceOffset: continued ? () => this.processes.continuationOffset({ taskId, runId, agentId }) : undefined
    });
    await events.append(
      event({ taskId, runId }, callId, "call.accepted", "coordinator", {
        call: transitionCall(call, "accepted")
      })
    );
    await events.append(event({ taskId, runId }, callId, "step.queued", "coordinator", { callId, agentId }));
    // Which Agent definition the item runs: name, where it came from, permission and model source.
    if (named.entry)
      await events.append(
        event({ taskId, runId }, callId, "call.agent_selected", agentId, {
          callId,
          agent: agentSnapshot(named.entry)
        })
      );
    if (continued)
      await events.append(
        event({ taskId, runId }, callId, "call.continued", agentId, {
          callId,
          fromCallId: request.continueCallId,
          agentId
        })
      );
    await this.processes.startQueued({ taskId, runId });
    return {
      callId,
      taskId,
      runId,
      agentId,
      name: agentDisplayName(agentId),
      role,
      ...(agentDefinition ? { agent: agentDefinition.name } : {}),
      ...(developmentId ? { developmentId } : {}),
      ...(request.draftId ? { draftId: request.draftId } : {}),
      ...(workItemSite ? { workspace: workItemSite.directory } : {}),
      ...(request.continueCallId ? { continuedFrom: request.continueCallId } : {}),
      ...(dependsOn.length > 0 ? { dependsOn } : {})
    };
  }

  /** Stop one delegated process group; the durable queue keeps the terminal outcome. */
  async cancel(request: SubagentCancelRequest): Promise<SubagentCancelAccepted> {
    const runId = request.runId?.trim() || (await this.runFor(request.taskId));
    const scheduler = new DurableScheduler(
      join(this.ports.workspaceRoot, request.taskId, "runs", runId, "queue.json")
    );
    const item = (await scheduler.list()).find((candidate) => candidate.stepId === request.callId);
    if (!item) throw new Error(`unknown subagent call: ${request.callId}`);
    if (["completed", "failed", "cancelled"].includes(item.status))
      return {
        callId: item.stepId,
        agentId: item.agentId,
        status: "already_terminal",
        previousStatus: item.status
      };
    await this.processes.stop({
      taskId: request.taskId,
      runId: item.runId,
      callId: request.callId
    });
    // A queued item whose prerequisites never finished has no process to stop:
    // its outcome is the queue row and the callback Main reads next.
    const after = (await scheduler.list()).find((candidate) => candidate.stepId === request.callId);
    if (after && !["completed", "failed", "cancelled"].includes(after.status))
      await this.processes.cancelUnstarted(
        { taskId: request.taskId, runId: item.runId, callId: request.callId },
        request.reason ?? "Cancelled before it started"
      );
    return {
      callId: item.stepId,
      agentId: item.agentId,
      status: "cancelled",
      previousStatus: item.status
    };
  }

  close(): void {
    this.processes.close();
  }

  /** The Run that owns a call, for a cancel request that did not name one. */
  private async runFor(taskId: string): Promise<string> {
    const task = await new LocalWorkspaceStore(this.ports.workspaceRoot).readTask(taskId);
    const runId = task.activeRunId;
    if (!runId) throw new Error("这个对话没有正在运行的子代理");
    return runId;
  }

  /**
   * Validate a rework that must continue an existing Executor session.
   *
   * The earlier call stays terminal: this appends one turn to the same
   * transcript and checkout instead of running a fresh Agent that merely
   * carries the same name.
   */
  private async continuation(
    items: WorkItem[],
    fromCallId: string,
    taskWorkspace: string,
    terminal: (status: string) => boolean
  ): Promise<{
    agentId: string;
    workItemSite: WorkItemSite;
    developmentId: string;
    sessionCallId: string;
    directory: string;
    agentDefinition?: AgentDefinition;
    builtinAgent?: BuiltinAgentSettings;
  }> {
    const original = items.find((item) => item.stepId === fromCallId);
    if (!original) throw new Error(`continueCallId 引用了本 Run 中不存在的工作项：${fromCallId}`);
    const payload = (original.payload ?? {}) as StoredPayload;
    if ((payload.delegation?.role ?? "executor") !== "executor")
      throw new Error(`工作项 ${fromCallId} 不是 Executor，不能续接`);
    if (!terminal(original.status))
      throw new Error(`工作项 ${fromCallId} 还没有结束（${original.status}）；不能重复执行正在运行的工作项`);
    const inFlight = items.find((item) => item.agentId === original.agentId && !terminal(item.status));
    if (inFlight) throw new Error(`工作项 ${fromCallId} 已有一个续接工作项在运行（${inFlight.stepId}）`);
    if (!payload.workItemSite?.directory || !payload.workItemSite.branch || !payload.developmentId)
      throw new Error(`工作项 ${fromCallId} 没有可续接的独立需求现场`);
    const sessionCallId = sessionRoot(items, fromCallId);
    const sessionDirectory = join(taskWorkspace, "sessions", original.agentId, "pi", sessionCallId);
    return {
      directory: sessionDirectory,
      agentId: original.agentId,
      workItemSite: payload.workItemSite,
      developmentId: payload.developmentId,
      sessionCallId,
      ...(payload.agentDefinition ? { agentDefinition: payload.agentDefinition } : {}),
      ...(payload.builtinAgent ? { builtinAgent: payload.builtinAgent } : {})
    };
  }

  /**
   * The Reviewer's checkout of one frozen candidate.
   *
   * A requirement-bound review pins the candidate recorded by the frozen
   * review, never the checkout's current HEAD, so advancing the Executor's
   * branch between dispatch and start cannot move the site under the Reviewer.
   */
  private async reviewSite(input: {
    taskId: string;
    runId: string;
    agentId: string;
    developmentId?: string;
    development?: { directory: string };
    workItemSite?: WorkItemSite;
    projectDirectory: string;
    reviewId?: string;
  }): Promise<{
    repository: string;
    commit: string;
    directory: string;
    reviewId?: string;
    brief?: string;
    scope?: ReviewScope;
  }> {
    if (input.developmentId && input.development) {
      const frozen = await this.ports.frozenCandidate?.({
        taskId: input.taskId,
        developmentId: input.developmentId,
        ...(input.reviewId ? { reviewId: input.reviewId } : {})
      });
      // A frozen review names the commit exactly. Without one the candidate is
      // still pinned here, at dispatch, so the Reviewer's site cannot follow a
      // later commit in the Executor's checkout while it waits to start.
      return {
        repository: resolve(frozen?.repository ?? input.development.directory),
        commit: frozen?.commit ?? (await headCommit(input.development.directory)),
        ...(frozen?.reviewId ? { reviewId: frozen.reviewId } : {}),
        ...(frozen?.brief ? { brief: frozen.brief } : {}),
        ...(frozen?.scope ? { scope: frozen.scope } : {}),
        directory: input.workItemSite
          ? resolve(input.workItemSite.directory)
          : join(
              agentProcessDirectory(
                this.ports.workspaceRoot,
                input.taskId,
                input.runId,
                "reviewer",
                input.agentId
              ),
              "review-site"
            )
      };
    }
    const repository = resolve(input.projectDirectory);
    return {
      repository,
      commit: await headCommit(repository),
      directory: join(
        agentProcessDirectory(this.ports.workspaceRoot, input.taskId, input.runId, "reviewer", input.agentId),
        "review-site"
      )
    };
  }

  /**
   * The role and custom Agent a request names. `executor` and `reviewer` are
   * the built-in roles; any other name is a custom Agent whose permission sets
   * the role — `write` runs as an Executor, `read` in a Reviewer's checkout.
   */
  private async namedAgent(
    taskId: string,
    request: SubagentDispatchRequest
  ): Promise<{ role: "executor" | "reviewer"; entry?: AgentEntry & { definition: AgentDefinition } }> {
    const name = request.agent?.trim();
    if (!name) return { role: request.role };
    if ((BUILTIN_AGENT_NAMES as readonly string[]).includes(name)) {
      if (request.role !== name)
        throw new Error(`agent=${name} 与 role=${request.role} 不一致；只写其中一个`);
      return { role: request.role };
    }
    if (!this.ports.agent) throw new Error("这个节点不能派自定义 Agent");
    const entry = await this.ports.agent({ taskId, name });
    const role = entry.definition.permission === "write" ? "executor" : "reviewer";
    if (request.role !== role && request.role !== "executor")
      throw new Error(
        `Agent ${name} 的权限是 ${entry.definition.permission}，不能以 role=${request.role} 派出`
      );
    return { role, entry };
  }

  private async grants(taskId: string, attachments: unknown): Promise<CapabilityGrant[]> {
    if (!this.ports.grants) throw new Error("本次运行无法授予附件能力");
    return await this.ports.grants({ taskId, attachments });
  }

  /**
   * The environment one launched item runs with.
   *
   * Resolved at start, so a changed role binding applies to the next start
   * instead of a connection fact copied into shared data when it was queued.
   */
  private async envFor(item: WorkItem): Promise<NodeJS.ProcessEnv> {
    const payload = (item.payload ?? {}) as StoredPayload;
    const role = payload.delegation?.role === "reviewer" ? "reviewer" : "executor";
    const delegation: DelegatedModelRequest = payload.delegation ?? { role };
    if (this.ports.roleProfile) {
      const selected = delegatedLocalSelection(
        delegation.profileId ?? this.ports.roleProfile(role, delegation.projectDirectory),
        delegation.model
      );
      if (payload.localProgram && payload.localProgram !== selected?.program)
        throw new LocalSelectionError("排队期间子助手的本机程序已改变。" + NEW_WORK);
      if (payload.continuation)
        await continuationSession(
          join(
            this.ports.workspaceRoot,
            item.taskId,
            "sessions",
            item.agentId,
            "pi",
            payload.continuation.sessionCallId ?? payload.continuation.fromCallId
          ),
          selected?.program
        );
    }
    const resolved = this.ports.env
      ? await this.ports.env({
          taskId: item.taskId,
          runId: item.runId,
          callId: item.stepId,
          agentId: item.agentId,
          role,
          delegation,
          grants: payload.capabilityGrants ?? [],
          ...(payload.thinkingLevel ? { thinkingLevel: payload.thinkingLevel } : {})
        })
      : { env: {} };
    if (resolved.snapshot)
      await new JsonlEventStore(
        join(this.ports.workspaceRoot, item.taskId, "runs", item.runId, "run_events.jsonl")
      ).append(
        event({ taskId: item.taskId, runId: item.runId }, item.stepId, "call.model_selected", item.agentId, {
          callId: item.stepId,
          modelSelection: resolved.snapshot
        })
      );
    return resolved.env;
  }
}

/** The call whose original Pi or native session a continuation appends to. */
function sessionRoot(items: WorkItem[], callId: string): string {
  let current = callId;
  for (;;) {
    const item = items.find((candidate) => candidate.stepId === current);
    const from = ((item?.payload ?? {}) as StoredPayload).continuation;
    if (!from) return current;
    current = from.sessionCallId ?? from.fromCallId;
  }
}

async function headCommit(directory: string): Promise<string> {
  try {
    return await git(directory, ["rev-parse", "--verify", "HEAD^{commit}"]);
  } catch {
    throw new Error(
      `Reviewer 工作项没有可审查的候选：${directory} 不是可读提交的 Git 仓库；在需求下派单或先提交候选`
    );
  }
}

function event(
  input: { taskId: string; runId: string },
  callId: string,
  type: string,
  agentId: string,
  payload: unknown
) {
  return {
    eventId: id("event"),
    type,
    taskId: input.taskId,
    runId: input.runId,
    agentId,
    callId,
    occurredAt: now(),
    payload
  };
}
