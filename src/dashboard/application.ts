import { RequestInputError } from "../kit/request-input-error.js";
import { createWebSearchSettings } from "./web-search-settings.js";
import { createSkillService } from "./skill-service.js";
import { createMcpService } from "./mcp-service.js";
import { createComposerService } from "./composer-service.js";
import { createProjectFileIndex } from "../workspace/project-file-index.js";
import { createLocalPrograms } from "../local-agents/programs.js";
import { assertApiModel } from "../local-agents/selection.js";
import { createAgentService } from "./agent-service.js";
import { createMemoryService } from "./memory-service.js";
import { closeDirect } from "./direct-workspace-service.js";
import { createProjectDeletion } from "./project-deletion.js";
import { leaveLine } from "./task-lifecycle.js";
import { createHistoryService } from "./history-service.js";
import { createLinkPreviewService } from "./link-preview-service.js";
import { createNodeResources } from "./node-resources.js";
import { createStorageSpace } from "./storage-space.js";
import { ProjectCatalogError } from "../workspace/project-catalog.js";
import { createNodeJobs } from "./node-jobs.js";
import { restsAfterStop } from "./awaited-work.js";
import { agentLocations, resolveAgent } from "../runtime/agent-definitions.js";
import { homedir } from "node:os";
import { atomicWrite } from "../storage/atomic-file.js";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { id, now } from "../domain/types.js";
import { InboxStore } from "../runtime/scheduler.js";
import { oweNotice } from "../runtime/owed-notices.js";
import { formicandConfigPath, readFormicandConfig, readHostFormicandConfig } from "../runtime/config.js";
import { normalizeReasoningEffort } from "../kit/model/model-settings.js";
import { availableModels as catalogModels, selectionLimits } from "../kit/model/model-catalog.js";
import { modelLevels, type ModelLevels } from "../kit/model/model-levels.js";
import { connectionProfile } from "../kit/model/connection-profile.js";
import { formicandDataPaths } from "../../scripts/data-home.cjs";
import { CoordinatorRuntime } from "../runtime/coordinator-runtime.js";
import { findSubagentCall, subagentWorkItems } from "../runtime/progress.js";
import { JsonlEventStore } from "../storage/event-store.js";
import { InputStore } from "../workspace/input-store.js";

import { readJsonFile } from "./event-stream.js";
import { readHeartbeat } from "../runtime/main-heartbeat.js";
import { createModelSettings } from "./model-settings.js";
import { launchKeyProblem, resolveModelRole } from "../runtime/role-models.js";
import { resolveUtilityModel } from "../runtime/utility-model.js";
import { createSessionTitles } from "./session-titles.js";
import { publishTask } from "./catalog-publication.js";
import { createDashboardHandler, type DashboardRoutePorts } from "./routes.js";
import { createDashboardRunService } from "./run-service.js";
import { LocalAccess } from "./local-access.js";
import { FileCommandRunner } from "./management-commands.js";
import { createCatalogEvents } from "./catalog-events.js";
import { createProjectCloneService } from "./project-clone-service.js";
import { EventLedger } from "./event-ledger.js";
import { createWorkspaceDirectory, isMissingTask, type TaskLocation } from "./workspace-directory.js";
import { createMainSessionService } from "./main-session-service.js";
import { createMainCapacityService } from "./main-capacity-service.js";
import { hasUnfinishedSubagentWork } from "../runtime/subagent-work.js";
import { createMainRunLauncher } from "./main-run-launch.js";
import { conversationModelRequest } from "./main-launch-choice.js";
import { MainCapacityStore, mainCapacityStatePath } from "../storage/main-capacity-store.js";
import { withFileLock } from "../storage/file-lock.js";
import { ProjectBindings } from "../workspace/project-bindings.js";
import { ProjectDataRuntime } from "../workspace/project-data-service.js";
import { createProjectDevelopmentService } from "./project-development-service.js";
import { createSubagentBackend } from "./subagent-backend.js";
import { attachmentGrants } from "../workspace/attachment-capabilities.js";
import { ComputerUse, ComputerUseError } from "../kit/computer/computer-use.js";
import type { ComputerDriver } from "../kit/computer/computer-use.js";
import { createComputerPlatform } from "../kit/computer/computer-platform.js";

import { createTaskConversationService } from "./task-conversation-service.js";
import { createComputerHostRequest } from "./computer-host-service.js";
import type { QueenLink } from "./queen-link-routes.js";
import type { SelfUpdate } from "./self-update-routes.js";
import type { NodeBackend } from "../kit/link/node-server.js";
export interface DashboardOptions {
  projectRoot?: string;
  port: number;
  computerDriver?: ComputerDriver;
  computerClock?: () => number;
  /** Published by the managed backend after it starts listening. */
  runBackendEndpoint?: string;
  /** The server edition's own link to Queen, answered by this backend; the desktop keeps its link in its window's host. */
  queenLink?: (getBackend: () => NodeBackend | undefined) => QueenLink;
  /** What keeps an installed server edition current; `idle` says whether a restart would interrupt nothing. */
  selfUpdate?: (idle: () => Promise<boolean>) => SelfUpdate;
  /** Supplied by a host that persists identity; otherwise this process is the identity. */
  backendIdentity?: { backendId: string; startedAt: string };
}

/** Assemble one local Dashboard; importing this module never opens a port or installs signals. */
export function createDashboardApplication(options: DashboardOptions) {
  const projectRoot = resolve(options.projectRoot ?? process.env.FORMICAND_HARNESS_ROOT ?? process.cwd());
  const port = options.port;
  const backendIdentity = options.backendIdentity ?? { backendId: id("backend"), startedAt: now() };
  /**
   * Where this Dashboard answers.
   *
   * One constant, because the Agent's host-dependent tools reach this Dashboard
   * over HTTP and the browser reaches the same origin. Deriving it twice is how
   * they drift; assuming the default port breaks every instance that is not on
   * it, including every test.
   */
  const dashboardUrl = `http://127.0.0.1:${port}`;
  // The host-owned credential store is overlaid here, so child processes and routes share it.
  const runtimeConfig = readHostFormicandConfig(projectRoot);
  const data = formicandDataPaths(process.env, runtimeConfig, projectRoot);
  const workspaceRoot = data.workspaceRoot;
  const coordinator = new CoordinatorRuntime();
  const computerPlatform = createComputerPlatform(
    projectRoot,
    undefined,
    undefined,
    undefined,
    join(dirname(data.globalIndex), "cua-driver")
  );
  const computerDriver: ComputerDriver = options.computerDriver ?? computerPlatform.driver;
  const globalIndexPath = data.globalIndex;
  /**
   * Local session authorization for this data root.
   *
   * It lives beside the backend identity so sessions survive a restart, and it
   * reads the host credential the serving process published. The credential is
   * read through a getter because a daemon sets it before assembling services.
   */
  const access = new LocalAccess(dirname(globalIndexPath), () => process.env.FORMICAND_API_TOKEN);
  /**
   * Durable receipts for idempotent change commands, beside the sessions and
   * the backend identity so a restart can answer a retry with the saved result.
   */
  const commands = new FileCommandRunner(join(dirname(globalIndexPath), "operations"));
  /**
   * The shared project ledger's one authority.
   *
   * Opened from the resolved configuration and reported through `ready`: a
   * configuration that cannot be served refuses to start rather than falling
   * back to a new local database.
   */
  const projectData = new ProjectDataRuntime({
    config: runtimeConfig.projectData,
    env: process.env,
    configPath: formicandConfigPath(projectRoot),
    dataRoot: dirname(globalIndexPath),
    backendId: backendIdentity.backendId
  });
  const workspaces = createWorkspaceDirectory(
    workspaceRoot,
    globalIndexPath,
    runtimeValue,
    (root, taskId, runId): boolean => runs.ownsMainProcess(root, taskId, runId),
    new ProjectBindings(() => projectData.service(), backendIdentity.backendId, dirname(globalIndexPath))
  );
  /** A Task that no longer exists reads as absent; any other lookup failure reaches the caller. */
  const locateExistingTask = (taskId: string): Promise<TaskLocation | undefined> =>
    workspaces.locateTask(taskId).catch((error: unknown) => {
      if (isMissingTask(error)) return undefined;
      throw error;
    });
  const mainSessions = createMainSessionService({
    runtime: projectData,
    backendId: backendIdentity.backendId,
    project: async (projectId) => {
      const project = await workspaces.projectForId(projectId);
      return project
        ? {
            projectId: project.projectId,
            projectName: project.projectName,
            projectDirectory: project.projectDirectory
          }
        : undefined;
    },
    projectTasks: workspaces.projectTasks,
    createProjectTask: workspaces.persistProjectTask,
    capacity: {
      settings: () => runtimeConfig.mainCapacity,
      sessionUsage: (projectId) =>
        mainCapacity
          .sessionUsage(projectId)
          .then((usage) =>
            usage ? { regular: usage.regular, continuation: usage.continuation } : undefined
          ),
      noteSession: (record) => mainCapacity.noteSession(record),
      withCreateLock: (action) => mainCapacity.withCreateLock(action)
    }
  });
  /**
   * External Main capacity for this backend.
   *
   * The quotas are public configuration; the slots and the queue are local
   * execution facts beside the backend identity, because a pid and a waiting
   * Run belong to this host alone.
   */
  const mainCapacity = createMainCapacityService({
    store: new MainCapacityStore(mainCapacityStatePath(dirname(globalIndexPath))),
    backendId: backendIdentity.backendId,
    settings: () => runtimeConfig.mainCapacity,
    persistSettings: async (next) => {
      const path = formicandConfigPath(projectRoot);
      await withFileLock(path, async () => {
        const previous = existsSync(path) ? readFormicandConfig(projectRoot, { FORMICAND_CONFIG: path }) : {};
        const persisted = { ...previous, mainCapacity: next };
        await atomicWrite(path, `${JSON.stringify(persisted, null, 2)}\n`, { mode: 0o600 });
      });
      runtimeConfig.mainCapacity = next;
    },
    projects: async () =>
      (await (await projectData.service()).projects()).map((project) => ({
        projectId: project.projectId,
        projectName: project.projectName
      })),
    sessions: async (projectId) => await (await projectData.service()).listMainSessions(projectId),
    ...(process.env.FORMICAND_MAIN_CAPACITY_RETRY_MS
      ? { retryBaseMs: Number(process.env.FORMICAND_MAIN_CAPACITY_RETRY_MS) }
      : {}),
    taskState: async (taskId) => {
      const location = await locateExistingTask(taskId);
      if (!location) return undefined;
      return {
        status: location.task.status,
        ...(location.task.activeRunId ? { activeRunId: location.task.activeRunId } : {}),
        stopped: await restsAfterStop(location)
      };
    },
    unfinishedWork: async (taskId, runId) => {
      const location = await locateExistingTask(taskId);
      if (!location) return false;
      return hasUnfinishedSubagentWork({ workspaceRoot: location.workspaceRoot, taskId, runId });
    },
    restOnQuestion: (taskId, runId) => runs.restOnQuestion(taskId, runId),
    heartbeat: async (taskId) => {
      const location = await locateExistingTask(taskId);
      if (!location) return undefined;
      const beat = await readHeartbeat(location.workspaceRoot, taskId);
      return beat
        ? {
            pid: beat.pid,
            host: beat.host,
            runId: beat.runId,
            updatedAt: beat.updatedAt,
            ...(beat.turnActive === undefined ? {} : { turnActive: beat.turnActive })
          }
        : undefined;
    }
  });
  /**
   * Requirement development records: the shared goal/baseline through the
   * ledger gateway, and an isolated `git worktree` under the data root.
   */
  const developmentRoot = join(dirname(globalIndexPath), "development-workspaces");
  const deliveryRoot = join(dirname(globalIndexPath), "delivery-sync");
  const developments = createProjectDevelopmentService({
    runtime: projectData,
    backendId: backendIdentity.backendId,
    startedAt: backendIdentity.startedAt,
    developmentRoot,
    // A published merge that the shared store has not accepted yet is kept on
    // this host until its ledger/board delivery is written.
    deliveryRoot,
    // Test-only crash window: kill this process between the target update and
    // its record so recovery has to reconcile against real Git facts.
    ...(process.env.FORMICAND_MERGE_FAULT_INJECT
      ? { mergeFaultInject: process.env.FORMICAND_MERGE_FAULT_INJECT }
      : {}),
    workItems: async (taskId) => {
      let workspaceRoot: string;
      try {
        ({ workspaceRoot } = await workspaces.locateTask(taskId));
      } catch (error) {
        // A deleted conversation has no work items left that could still run.
        if (isMissingTask(error)) return [];
        throw error;
      }
      return subagentWorkItems({ workspaceRoot, taskId });
    },
    // Review identity comes from this Task's own durable queue, never a body.
    call: async (taskId, callId) => {
      const location = await locateExistingTask(taskId);
      if (!location) return undefined;
      return findSubagentCall({ workspaceRoot: location.workspaceRoot, taskId, callId });
    },
    // Checks Main started outside its turn report back the way a finished job
    // does: an Inbox event on the Task's current Run, which wakes its Main.
    notifyTask: async (taskId, noticeId, payload) => {
      const { workspaceRoot: root, task } = await workspaces.locateTask(taskId);
      if (!task.activeRunId) return;
      await new InboxStore(
        join(root, taskId, "runs", task.activeRunId, "agents", "main", "inbox-store.json")
      ).enqueue({
        messageId: noticeId,
        recipientAgentId: "main",
        kind: "external_event",
        eventId: `event-${noticeId}`,
        priority: 10,
        state: "ready",
        followsTask: true,
        payload,
        createdAt: now()
      });
      // A live Main reads it on its own. One that has exited, or a finished
      // Task, is brought back by the guardian; ask for its pass now instead
      // of at the next interval.
      runs.nudgeMainGuardian();
    },
    oweTaskNotice: async (taskId, key, subject) => {
      const { workspaceRoot: root } = await workspaces.locateTask(taskId);
      return oweNotice(root, taskId, key, subject);
    },
    project: async (projectId) => {
      const project = await workspaces.projectForId(projectId);
      return project
        ? {
            projectId: project.projectId,
            projectName: project.projectName,
            projectDirectory: project.projectDirectory
          }
        : undefined;
    },
    taskProject: async (taskId) => {
      const location = await locateExistingTask(taskId);
      if (!location?.projectId) return undefined;
      const project = await workspaces.projectForId(location.projectId);
      return project
        ? {
            projectId: project.projectId,
            projectName: project.projectName,
            projectDirectory: project.projectDirectory
          }
        : undefined;
    }
  });
  // Retry delivery facts this host published but could not record while the
  // shared service was unreachable. One bounded interval in this process only
  // looks at local pending facts, so no user read or restart is required.
  const deliverySyncTickMs = Number(process.env.FORMICAND_DELIVERY_SYNC_TICK_MS);
  developments.startDeliveryRecovery(
    Number.isFinite(deliverySyncTickMs) && deliverySyncTickMs > 0 ? deliverySyncTickMs : undefined
  );
  // Checkouts of developments merged or withdrawn while this backend was not
  // running, or before it removed them, go in one background pass per project.
  void workspaces.projectCatalog
    .list()
    .then((projects) => developments.cleanDevelopmentSites(projects.map((project) => project.projectId)))
    .catch((error: unknown) => {
      // Skipped this time; the next start, merge or withdrawal cleans again.
      console.error(
        `[formicand] 启动时清理开发现场失败，本次跳过：${error instanceof Error ? error.message : String(error)}`
      );
    });
  const { knownWorkspaceRoots, locateTask, taskListItem, globalTaskPayload } = workspaces;
  /**
   * The durable catalog event log, beside the sessions and receipts.
   *
   * A client reconciles against it after a disconnect: the snapshot and its
   * cursor come from the same serialized section, so a change made in the
   * handoff is replayed instead of lost, and a cursor older than the retained
   * log is refused so the client takes a fresh snapshot.
   */
  const catalogEvents = createCatalogEvents({
    ledger: EventLedger.open(join(dirname(globalIndexPath), "events"), backendIdentity.backendId, {
      ...(process.env.FORMICAND_EVENT_LEDGER_RECORDS
        ? { maxRecords: Number(process.env.FORMICAND_EVENT_LEDGER_RECORDS) }
        : {}),
      ...(process.env.FORMICAND_EVENT_FAULT_INJECT
        ? { faultInject: process.env.FORMICAND_EVENT_FAULT_INJECT }
        : {})
    }),
    readCatalog: globalTaskPayload,
    ...(process.env.FORMICAND_EVENT_RECONCILE_MS
      ? { reconcileMs: Number(process.env.FORMICAND_EVENT_RECONCILE_MS) }
      : {})
  });
  /**
   * Git clones for the add-project dialog. The record carries the operation
   * identity; a project exists only after git exits successfully.
   */
  const projectClones = createProjectCloneService({
    dataRoot: join(dirname(globalIndexPath), "project-clones"),
    createProject: async (input) => {
      const project = await workspaces.createProject({
        projectName: input.projectName,
        projectDirectory: input.projectDirectory
      });
      await catalogEvents.project(project);
      return project;
    },
    projectForDirectory: async (directory) => {
      const project = await workspaces.projectForRoot(directory);
      return project
        ? {
            projectId: project.projectId,
            projectName: project.projectName,
            projectDirectory: project.projectDirectory
          }
        : undefined;
    }
  });
  const computer: ComputerUse = new ComputerUse(
    computerDriver,
    options.computerClock ?? Date.now,
    async (taskId) => {
      const location = await locateTask(taskId);
      if (runs.cancellations.has(taskId) || location.task.status === "cancelled")
        throw new ComputerUseError(409, "任务已结束", "task_ended");
    }
  );
  const modelSettings = createModelSettings(projectRoot, runtimeConfig);
  const localPrograms = createLocalPrograms({
    config: () => runtimeConfig.localPrograms,
    save: modelSettings.saveLocalProgram,
    changed: catalogEvents.localProgram
  });
  const uploads = new InputStore(join(dirname(globalIndexPath), "uploads"));
  /**
   * Delegated execution for every workspace root this backend serves.
   *
   * Main requests work through its own Task; the backend registers the item in
   * that Run's durable queue, launches it, and settles it. It is one owner per
   * root, so concurrent hosts cannot take the same work item.
   */
  const subagents = createSubagentBackend({
    localPrograms,
    projectRoot,
    dashboardUrl,
    locateTask,
    workspaceRoots: knownWorkspaceRoots,
    config: () => runtimeConfig,
    resolveMainModel: (request) => resolveModelRole(runtimeConfig, request),
    withDirectDraft: developments.withDirectDraft,
    development: async ({ taskId, developmentId }) => {
      const site = await developments.dispatchSiteForTask(taskId, developmentId);
      return { directory: site.directory };
    },
    reviewDevelopment: async ({ taskId, reviewId }) =>
      (await developments.getReviewForTask(taskId, reviewId)).developmentId,
    frozenCandidate: async ({ taskId, developmentId, reviewId }) =>
      await developments.frozenCandidateForTask(taskId, developmentId, reviewId),
    importReview: async ({ taskId, reviewId, callId, review }) =>
      await developments.importReviewerForTask(taskId, { reviewId, callId, review }),
    grants: async ({ taskId, attachments }) => {
      const location = await locateTask(taskId);
      return await attachmentGrants(join(location.workspaceRoot, taskId), attachments);
    },
    agent: async ({ taskId, name }) =>
      await resolveAgent(
        await agentLocations(data.home, (await locateTask(taskId)).task.projectDirectory),
        name
      ),
    configPath: () => formicandConfigPath(projectRoot),
    piAgentDir: () => data.piAgentDir,
    ...(process.env.FORMICAND_SUBAGENT_POLL_MS
      ? { pollMs: Number(process.env.FORMICAND_SUBAGENT_POLL_MS) }
      : {})
  });
  const sessionTitles = createSessionTitles({
    utilityModel: () => resolveUtilityModel(runtimeConfig),
    mainModel: ({ task }) => resolveModelRole(runtimeConfig, conversationModelRequest(task)),
    saveTitle: async (taskId, title) => {
      // A title the user gave while the request ran is theirs to keep.
      if ((await locateTask(taskId)).task.title) return;
      await publishTask(
        catalogEvents,
        await taskListItem(await runs.taskLifecycle.updateTask(taskId, { title }))
      );
    }
  });
  // A test fixture that counts model requests switches the extra one off.
  const nameConversation =
    process.env.FORMICAND_DISABLE_SESSION_TITLES === "1"
      ? () => {}
      : (location: TaskLocation) => sessionTitles.afterRun(location);
  const runs = createDashboardRunService({
    closeDirect: (projectId, taskId, deletion) =>
      closeDirect({ developmentRoot }, projectId, taskId, deletion),
    onTurnSettled: nameConversation,
    onRunFinalized: async (location, runId, status) => {
      nameConversation(location);
      if (!location.projectId) return;
      // A Run keeps the session that owned it after it settles.
      await mainSessions.settle(location.projectId, location.task.taskId, runId, status);
    },
    releaseTaskWindows: (taskId) => computer.finishTask(taskId),
    uploads,
    projectRoot,
    dashboardUrl,
    runCredential: access.runCredential(),
    runBackendEndpoint: options.runBackendEndpoint,
    coordinator,
    subagents,
    locateTask,
    readWindowDevelopment: developments.contextHandoffForTask,
    mainSessions: {
      resolve: (location, input) => mainSessions.resolve(location, input)
    },
    mainCapacity,
    mainGuardian: {
      workspaceRoots: knownWorkspaceRoots,
      // A host with no Main connection has nothing to launch, and a connection
      // added later is seen on the next cycle.
      modelConfigured: () => Boolean(runtimeValue("FORMICAND_API_BASE") && runtimeValue("FORMICAND_API_KEY"))
    },
    withTaskProjectLock: workspaces.withTaskProjectLock,
    resolveMainModel: (request) => resolveModelRole(runtimeConfig, request),
    resolveUtilityModel: () => resolveUtilityModel(runtimeConfig),
    endpointLimits: (selection) => selectionLimits(selection, runtimeConfig),
    // The Run's work ended: release what it held, though its process lives on.
    onRunSettled: (taskId) => computer.finishTask(taskId),
    onRunExit: (taskId) => computer.finishTask(taskId),
    normalizeModel,
    appendRunEvent,
    readJsonFile
  });
  /**
   * `anyTurnActive`: whether any resident Main is producing an answer right now.
   *
   * The Run outlives its turn, so settings that the next turn reads may be
   * changed while the process rests; only a turn in flight holds them.
   */
  const { startMainRun, resumeHumanAnswers, anyTurnActive } = runs;
  const launchMainRun = createMainRunLauncher({ locateTask, mainSessions, startMainRun });
  /**
   * Start the demand that just got a slot.
   *
   * Everything a queued request needs is in its durable entry, so a restart or
   * a completion starts exactly that demand through the same launcher the page
   * uses — no second scheduler and no second Run identity.
   */
  mainCapacity.attachStarter(async (entry) => {
    // Work from a paired Queen has yet to be given its conversation.
    if (await nodeJobs.take(entry)) return;
    const result = await launchMainRun({
      taskId: entry.taskId,
      prompt: entry.prompt,
      runId: entry.runId,
      resume: entry.resume,
      ...(entry.model ? { model: entry.model } : {}),
      ...(entry.retryRequestId ? { retryRequestId: entry.retryRequestId } : {}),
      // A Task standing in for its session has none to name yet.
      ...(entry.sessionId === entry.taskId ? {} : { mainSessionId: entry.sessionId }),
      ...(entry.requirementId ? { requirementId: entry.requirementId } : {}),
      ...(entry.submission?.body === undefined ? {} : { body: entry.submission.body }),
      ...(entry.submission?.profileId ? { profileId: entry.submission.profileId } : {}),
      ...(entry.submission?.thinkingLevel
        ? {
            thinkingLevel: normalizeReasoningEffort(entry.submission.thinkingLevel, "thinkingLevel")
          }
        : {}),
      ...(entry.submission?.attachmentIds ? { attachmentIds: entry.submission.attachmentIds } : {}),
      ...(entry.submission?.textAttachments ? { textAttachments: entry.submission.textAttachments } : {}),
      ...(entry.submission?.source ? { source: entry.submission.source } : {}),
      admittedRequestId: entry.requestId,
      queueWhenFull: false
    });
    if (result.status === "failed") throw new Error(result.error);
  });

  function runtimeValue(
    name: "FORMICAND_API_BASE" | "FORMICAND_API_KEY" | "FORMICAND_MODEL"
  ): string | undefined {
    if (name === "FORMICAND_API_BASE")
      return process.env[name] || runtimeConfig.baseUrl || runtimeConfig.apiBase;
    if (name === "FORMICAND_API_KEY")
      return launchKeyProblem(runtimeConfig) ? undefined : process.env[name] || runtimeConfig.apiKey;
    return process.env[name] || runtimeConfig.model || "glm-5.3";
  }

  function normalizeModel(value: unknown): string | undefined {
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value !== "string") throw new RequestInputError("model 必须是字符串");
    const model = value.trim();
    assertApiModel(model);
    // Model ids are passed to a child process as one argv item. Keep the
    // accepted alphabet deliberately narrow so a UI request can never turn
    // into shell syntax or an oversized environment value.
    if (!model || model.length > 160 || !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(model))
      throw new RequestInputError("model id 不合法");
    return model;
  }

  /**
   * The connection's models, each with the reasoning levels it accepts (#27):
   * none but off when the connection sends no reasoning settings.
   */
  async function availableModels(): Promise<Array<{ id: string } & ModelLevels>> {
    const baseUrl = runtimeValue("FORMICAND_API_BASE");
    const sends = connectionProfile(runtimeConfig).supportsReasoningEffort;
    const catalog = await catalogModels({
      ...runtimeConfig,
      model: runtimeValue("FORMICAND_MODEL") ?? "glm-5.3",
      baseUrl,
      apiKey: runtimeValue("FORMICAND_API_KEY")
    });
    return Promise.all(
      catalog.map(async (entry) => ({
        id: entry.id,
        ...(sends
          ? await modelLevels({
              baseUrl: baseUrl ?? "",
              model: entry.id,
              endpoint: entry.levels,
              manual: runtimeConfig.reasoningLevels
            })
          : { levels: ["off" as const], source: "manual" as const })
      }))
    );
  }

  async function appendRunEvent(
    taskWorkspace: string,
    taskId: string,
    runId: string,
    type: string,
    payload: unknown
  ): Promise<void> {
    const events = new JsonlEventStore(join(taskWorkspace, taskId, "runs", runId, "run_events.jsonl"));
    await events.append({
      eventId: id("event"),
      type,
      taskId,
      runId,
      agentId: "main",
      occurredAt: now(),
      payload
    });
  }

  async function resolveWorkspacePath(value: unknown): Promise<string> {
    if (typeof value !== "string" || !value.trim() || !isAbsolute(value))
      throw new RequestInputError("workspaceRoot 必须是本机绝对路径");
    const path = resolve(value);
    try {
      if (!(await stat(path)).isDirectory()) throw new RequestInputError("workspaceRoot 不是目录");
    } catch (error) {
      if (error instanceof Error && error.message === "workspaceRoot 不是目录") throw error;
      throw new RequestInputError("workspaceRoot 不存在或无法访问");
    }
    return path;
  }

  const computerHostRequest = createComputerHostRequest(computer, () => computerDriver);
  const { taskDetails, forkConversation, messageVersion, toolCallDetail, toolCallImage } =
    createTaskConversationService({
      workspaces,
      coordinator,
      runs,
      runtimeConfig,
      runtimeValue: () => runtimeValue("FORMICAND_MODEL"),
      modelSettings
    });
  const projectFiles = createProjectFileIndex();
  const storageSpace = createStorageSpace({
    home: data.home,
    conversations: workspaces.storedConversations,
    workspaceRoot,
    async working({ taskId, status }) {
      try {
        return status === "running" || (await runs.taskTurnActive(taskId));
      } catch (error) {
        // Deleted meanwhile, or its project's record is gone.
        if (isMissingTask(error)) return false;
        throw error;
      }
    },
    whileIdle: (taskId, action) =>
      runs.withIdleProjectTasks(
        [taskId],
        async () => {
          const waiting = await mainCapacity.waiting(taskId);
          // A start that failed for good keeps its row and begins nothing by itself.
          if (waiting && waiting.state !== "failed")
            throw new ProjectCatalogError("这个会话正在排队，轮到它做完后再清理", 409);
          return action();
        },
        "清理工作文件"
      )
  });
  const routes: DashboardRoutePorts = {
    projectData,
    storageSpace,
    mainSessions,
    developments,
    projectClones,
    mcp: createMcpService({
      home: data.home,
      userHome: homedir(),
      piAgentDir: data.piAgentDir,
      harnessRoot: projectRoot
    }),
    agents: createAgentService({
      harnessRoot: projectRoot,
      home: data.home,
      userHome: homedir(),
      projectForId: workspaces.projectForId,
      localProgramProblem: localPrograms.problem,
      builtins: { config: modelSettings.config, save: modelSettings.saveRole }
    }),
    nodeResources: createNodeResources(),
    linkPreviews: createLinkPreviewService({ cacheRoot: join(data.home, "cache", "link-previews") }),
    memories: createMemoryService({
      home: data.home,
      projectForId: workspaces.projectForId,
      taskProjectId: async (taskId) => (await workspaces.locateTask(taskId)).projectId
    }),
    history: createHistoryService({
      taskProjectId: async (taskId) => (await workspaces.locateTask(taskId)).projectId,
      projectTasks: workspaces.projectTasks
    }),
    composer: createComposerService({
      harnessRoot: projectRoot,
      home: data.home,
      userHome: homedir(),
      projectForId: workspaces.projectForId,
      async polishModel(request) {
        const { utilityCompletion } = await import("../runtime/role-completion.js");
        return utilityCompletion(
          () => resolveUtilityModel(runtimeConfig),
          resolveModelRole(runtimeConfig, request)
        ).complete;
      },
      fileIndex: projectFiles
    }),
    projectFiles,
    skills: createSkillService({
      harnessRoot: projectRoot,
      home: data.home,
      userHome: homedir(),
      projectForId: workspaces.projectForId
    }),
    mainCapacity,
    launchMainRun,
    access,
    commands,
    events: catalogEvents,
    backendInfo: () => ({
      backendId: backendIdentity.backendId,
      pid: process.pid,
      startedAt: backendIdentity.startedAt
    }),
    uploads,
    computer,
    computerHostRequest,
    dashboardUrl,
    // A resident Main keeps its Run between turns, so "a Run exists" is not "a
    // turn is running": both settings services may only refuse while a turn is
    // actually producing an answer, and the next turn reads what was saved.
    webSearchSettings: createWebSearchSettings(projectRoot, runtimeConfig, anyTurnActive),
    modelSettings,
    localPrograms,
    globalTaskPayload,
    locateTask,
    withTaskProjectLock: workspaces.withTaskProjectLock,
    projectForRoot: workspaces.projectForRoot,
    projectForId: workspaces.projectForId,
    listProjects: workspaces.listProjects,
    workspaceRoot: () => workspaceRoot,
    availableModels,
    resolveWorkspacePath,
    createProject: workspaces.createProject,
    moveBrowserTask: (taskId, projectId) =>
      workspaces.moveBrowserTask(taskId, projectId, (ids, action) =>
        runs.withIdleProjectTasks(ids, action, "移动浏览器会话")
      ),
    updateProject: (projectId, input) =>
      workspaces.updateProject(projectId, input, runs.withIdleProjectTasks),
    async archiveProject(projectId) {
      const archived = await workspaces.archiveProject(projectId, (taskIds, action) =>
        runs.withIdleProjectTasks(
          taskIds,
          async () => {
            for (const taskId of taskIds) await leaveLine(mainCapacity, await workspaces.locateTask(taskId));
            return action();
          },
          "归档项目"
        )
      );
      await nodeJobs.leaveProject(projectId, { deleted: false });
      return archived;
    },
    deleteProject: createProjectDeletion({
      workspaces,
      runs,
      mainCapacity,
      forgetJobs: (projectId) => nodeJobs.leaveProject(projectId, { deleted: true }),
      projectData,
      backendId: backendIdentity.backendId,
      storageRoot: workspaceRoot,
      home: data.home,
      developmentRoot,
      deliveryRoot
    }),
    createProjectTask: workspaces.createProjectTask,
    createTemporaryTask: workspaces.createTemporaryTask,
    createTemporaryWorkspace: workspaces.createTemporaryWorkspace,
    normalizeModel,
    runtimeValue,
    startMainRun,
    pauseTask: runs.pauseTask,
    compactMainContext: runs.compactMainContext,
    stopTask: runs.stopTask,
    editMainMessage: runs.editMainMessage,
    forkConversation,
    messageVersion,
    mainTurnActive: runs.taskTurnActive,
    anyTurnActive,
    cancelTask: runs.cancelTask,
    taskLifecycle: runs.taskLifecycle,
    queuedMessageAction: runs.queuedMessageAction,
    queueInterjection: runs.queueInterjection,
    interjectionTarget: runs.interjectionTarget,
    resumeHumanAnswers,
    subagents,
    taskDetails,
    toolCallDetail,
    toolCallImage,
    taskListItem,
    appendRunEvent
  };
  const nodeJobs = createNodeJobs({
    ...routes,
    path: join(dirname(globalIndexPath), "node-jobs.json"),
    mainCapacity,
    closeIdleMain: runs.closeIdleMain,
    mainProcessRunning: runs.mainProcessRunning,
    openWork: developments.openWorkForTask
  });
  routes.nodeJobs = nodeJobs;
  const queenLink = options.queenLink?.(() =>
    server.listening ? { url: dashboardUrl, token: access.linkCredential() } : undefined
  );
  routes.queenLink = queenLink;
  const selfUpdate = options.selfUpdate?.(
    async () =>
      !(await anyTurnActive()) &&
      (await workspaces.globalTaskPayload()).tasks.every(({ status }) => status !== "running") &&
      // Stopping ends a clone, and what it had fetched is lost.
      (await projectClones.list()).every(({ state }) => state !== "cloning" && state !== "registering")
  );
  routes.selfUpdate = selfUpdate;
  const handleRequest = createDashboardHandler(routes);
  const server = createServer((request, response) => {
    void handleRequest(request, response);
  });
  server.once("listening", () => void mainCapacity.start());
  // Take over the Mains a previous backend left running before any management
  // call can be asked about them: close, pause, interrupt and insertion all
  // read the adopted state, not the next message.
  server.once("listening", () => void runs.adoptExistingMains());
  // Delegated processes a previous backend launched outlive it; take them over
  // before any request can ask about their work item.
  server.once("listening", () => void subagents.start());
  server.once("listening", () => runs.startMainGuardian());
  // Why a pairing cannot be used is also what `formicand status` says; it never holds up the start.
  server.once("listening", () => {
    queenLink?.start().catch((error: unknown) => {
      console.warn("没能连接 Queen", error instanceof Error ? error.message : error);
    });
    selfUpdate?.open().catch((error: unknown) => {
      // An update problem must not keep the backend from running; the log keeps it.
      console.error("[update] 更新模块没能准备好：", error);
    });
  });

  return {
    server,
    runs,
    dashboardUrl,
    routePorts: routes,
    computerHostRequest,
    /** Resolves when the project data service is migrated and reachable. */
    ready: projectData.ready.then(() =>
      workspaces.projectCatalog.recoverBindings(catalogEvents.previousProjectDirectories)
    ),
    /**
     * Resolves with how long each step took, so a slow restart names the step that held it.
     * `asked` is false when the backend gives up on its own instead of being told to stop.
     */
    async stop({ asked = true } = {}): Promise<Record<string, number>> {
      const steps: Record<string, number> = {};
      const step = async (name: string, work: () => unknown) => {
        const started = performance.now();
        await work();
        steps[name] = Math.round(performance.now() - started);
      };
      // Queen sees this computer go before what it could still be asked for is gone.
      queenLink?.close();
      selfUpdate?.close({ asked });
      await step("storageSpace", () => storageSpace.stop());
      await step("subagents", () => subagents.stop());
      await step("deliveryRecovery", () => developments.stopDeliveryRecovery());
      await step("developmentSites", () => developments.developmentSitesIdle());
      await step("localPrograms", () => localPrograms.stop());
      await step("catalogEvents", () => catalogEvents.close());
      computer.releaseSessions();
      // A recovery cycle must not start a Main into a service that is going
      // away, and it must finish before capacity stops admitting.
      await step("mainGuardian", () => runs.stopMainGuardian());
      server.closeAllConnections();
      await step("projectClones", () => projectClones.stop());
      // Stop admitting before the processes exit, so no shutdown release
      // starts the next demand while the service is going away.
      await step("mainCapacity", () => mainCapacity.stop());
      await step("runs", () => runs.stop());
      await step("server", () => new Promise<void>((done) => server.close(() => done())));
      // After the listener is closed, so no in-flight ledger request loses its database.
      await step("projectData", () => projectData.close());
      return steps;
    }
  };
}
