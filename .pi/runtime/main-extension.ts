import { createMainFiles } from "./tools/main-files.ts";
import { createMainPromptSources } from "./main-prompt-sources.ts";
import { registerMainDomainTools } from "./main-domain-tools.ts";
import { createMainSessionPersistence } from "./main-session-persistence.ts";
import { savedTurnModel, turnModelChanged } from "./main-turn-model.ts";
import { createMainJobs } from "./main-jobs.ts";
import { registerMainLifecycle } from "./main-lifecycle.ts";
import { readQueuedUserTurn } from "../../dist/src/runtime/queued-user-turn.js";
import { promptHasImage } from "../../dist/src/workspace/input-store.js";
import { stripReferencesBlock } from "../../dist/src/runtime/composer-references.js";
import { webToolSecrets } from "../../dist/src/runtime/web-search-config.js";
import type {
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry
} from "@earendil-works/pi-coding-agent";
import { readPersistedSessionReceiptKeys } from "../../dist/src/runtime/main-inbox-delivery.js";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { emptyMainContextState, readMainContextState } from "../../dist/src/runtime/main-context.js";
import {
  MAIN_CONTINUATION_TYPE,
  isMainContinuationMessage,
  registerMainContinuation
} from "../../dist/src/runtime/main-continuation.js";
import type { PiThinkingLevel } from "../../dist/src/kit/model/model-settings.js";
import { configuredWorkspaceRoot, runtimeSettingsEnv } from "../../dist/src/runtime/runtime-settings.js";
import {
  configuredMainMaxTokens,
  configuredContextWindow,
  configuredModelApi,
  configuredReasoningEffort,
  configuredSupportsReasoningEffort,
  configuredSupportsPromptCacheKey,
  configuredSupportsImages,
  normalizeReasoningEffort
} from "../../dist/src/kit/model/model-settings.js";
import { createFormicandModel } from "../../dist/src/kit/model/model-profile.js";
import { MAIN_MODEL_FROM_CONFIG } from "../../dist/src/runtime/main-turn-model.js";
import { recordModelRequests } from "../../dist/src/runtime/model-request-recording.js";
import { ModelRequestRecorder } from "../../dist/src/storage/model-request-recorder.js";
import {
  MainRequestStore,
  mainRequestPath,
  parseMainRequestModel
} from "../../dist/src/storage/main-request-store.js";
import { MainRequestRetry, mainRequestEnvironment } from "../../dist/src/runtime/main-request-retry.js";
import { JsonlEventStore } from "../../dist/src/storage/event-store.js";
import { LocalWorkspaceStore } from "../../dist/src/workspace/workspace-store.js";
import { projectForDirectory } from "../../dist/src/workspace/project-catalog.js";
import { capabilityProvider } from "../../dist/src/runtime/capability-provider.js";
import { attachmentCapabilityProvider } from "../../dist/src/workspace/attachment-capabilities.js";
import { withMainRuntimeContext } from "./main-context-prompt.ts";
import { withSystemLayout } from "./system-prompt-layout.ts";
import {
  MAIN_SETTINGS_UPDATE_TYPE,
  mainPromptSections,
  promptSettings,
  settingsUpdateIsStale
} from "../../dist/src/runtime/main-prompt-snapshot.js";
import { errorMessage, loadConfig, textFromMessage } from "./helpers.ts";
import { registerMemoryTool } from "./tools/memory.ts";
import { createProjectLedgerClient } from "../../dist/src/runtime/project-ledger-client.js";
import { CORE_TOOLS, registerCapabilityTools } from "./tools/capabilities.ts";
import { blockedToolCall, taskProtectedPaths } from "./protected-call.ts";
import { protectedCallRefusal } from "../../dist/src/tools/protected-call.js";
import { shellTools } from "../../dist/src/kit/shell-tools.js";
import { registerFormicandProvider } from "./provider.ts";
import { registerSessionContext } from "./session-context.ts";
import { registerContextWindows } from "./context-windows.ts";
import { createProjectDevelopmentClient } from "../../dist/src/runtime/project-development-client.js";
import type { WindowDevelopment } from "../../dist/src/runtime/session-handoff.js";
import { registerSessionHistoryTools } from "./tools/session-history.ts";
import { mainContextUsagePath } from "../../dist/src/runtime/session-context-usage.js";

export async function registerMainExtension(pi: ExtensionAPI) {
  const config = loadConfig();
  const runtimeEnv = runtimeSettingsEnv(config);
  const supportsImages = configuredSupportsImages(runtimeEnv);
  const supportsReasoningEffort = configuredSupportsReasoningEffort(runtimeEnv);
  const currentThinkingLevel = (): PiThinkingLevel =>
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- 旧版 Pi 宿主不提供 getThinkingLevel，缺方法时回退到配置的推理强度
    normalizeReasoningEffort(pi.getThinkingLevel?.() ?? configuredReasoningEffort(runtimeEnv));
  const baseUrl = process.env.FORMICAND_API_BASE ?? config.baseUrl ?? config.apiBase;
  const apiKey = process.env.FORMICAND_API_KEY ?? config.apiKey;
  const modelId = process.env.FORMICAND_MODEL ?? config.model ?? "glm-5.3";
  let memoryTool: ReturnType<typeof registerMemoryTool>;
  const workspaceRoot = configuredWorkspaceRoot(config);
  const taskId = process.env.FORMICAND_TASK_ID ?? config.taskId ?? `task-${randomUUID()}`;
  const dashboardUrl = process.env.FORMICAND_DASHBOARD_URL;
  const projectDirectory = resolve(process.env.FORMICAND_PROJECT_DIR ?? process.cwd());
  const files = createMainFiles(
    pi,
    projectDirectory,
    taskId,
    dashboardUrl && process.env.FORMICAND_API_TOKEN
      ? createProjectDevelopmentClient({ dashboardUrl, taskId })
      : undefined
  );
  let historyBridge: ReturnType<typeof createProjectLedgerClient> | undefined;
  // The other sessions of this project, through the Dashboard that owns the catalog.
  registerSessionHistoryTools(
    pi,
    dashboardUrl
      ? (input) =>
          (historyBridge ??= createProjectLedgerClient({ dashboardUrl, taskId, label: "历史搜索" })).history(
            input
          )
      : undefined,
    files
  );
  const folding = registerSessionContext(pi, mainContextUsagePath(workspaceRoot, taskId), projectDirectory);
  // A stable task id gives the Main Run a stable Inbox across Pi restarts.
  // Override either value when deliberately starting a fresh run.
  const mainRunId = process.env.FORMICAND_RUN_ID ?? `main-${taskId}`;
  // Each step of a window change goes to the Run's ledger, in order, so the
  // conversation can show it while it runs (web/assets/context-window-progress.js).
  const runLedger = new JsonlEventStore(join(workspaceRoot, taskId, "runs", mainRunId, "run_events.jsonl"));
  let windowSteps = Promise.resolve();
  const windows = registerContextWindows(
    pi,
    {
      workspaceRoot,
      taskId,
      runId: mainRunId,
      ...(dashboardUrl && process.env.FORMICAND_API_TOKEN
        ? {
            readDevelopment: async (signal) => {
              const response = await createProjectDevelopmentClient({ dashboardUrl, taskId })(
                { action: "context_handoff" },
                signal
              );
              return response.development as WindowDevelopment | undefined;
            }
          }
        : {})
    },
    {
      folding,
      onProgress: ({ phase, ...payload }) => {
        const event = {
          eventId: `window-${randomUUID()}`,
          type: `main.window_${phase}`,
          taskId,
          runId: mainRunId,
          agentId: "main",
          occurredAt: new Date().toISOString(),
          payload: "error" in payload ? { ...payload, error: payload.error.slice(0, 500) } : payload
        };
        // Showing the change is not the change: a ledger that cannot be written is logged and passed by.
        windowSteps = windowSteps
          .then(() => runLedger.append(event))
          .catch((error: unknown) => {
            console.error(`[Formicand] Window progress was not recorded: ${errorMessage(error)}`);
          });
      }
    }
  );
  // Register checkout hooks before compaction and keep the model's tool order stable.
  files.registerTools();
  const taskWorkspace = resolve(workspaceRoot, taskId);
  const harnessRoot = process.env.FORMICAND_HARNESS_ROOT ?? process.cwd();
  const promptSources = await createMainPromptSources(pi, {
    config,
    workspaceRoot,
    taskId,
    projectDirectory,
    harnessRoot,
    promptModel: () => (currentModel ? `${currentModel.provider}/${currentModel.id}` : modelId),
    readMemoryIndex: () => memoryIndexSection(),
    replaying: () => requestRetry?.isReplaying === true
  });
  // The turn that is starting and the connection it moves onto (set once the model is known).
  let beforeTurnEvent: BeforeAgentStartEvent | undefined;
  let beforeTurnModel: (() => Promise<void>) | undefined;
  const capabilityProviders = capabilityProvider(
    new Map([["attachments", attachmentCapabilityProvider(harnessRoot)]])
  );
  let requestRetry: MainRequestRetry | undefined;
  let freshRetryContext = false;
  let recentContext: unknown[] = [];
  const persistence = createMainSessionPersistence(workspaceRoot, taskId, mainRunId);
  const { persistSessionContext, receiptKeysFor, updateRuntime } = persistence;
  const materializeRequestSnapshot = async (): Promise<void> => {
    await requestRetry?.store.materialize();
  };

  const jobs = createMainJobs(workspaceRoot, taskId, mainRunId, taskWorkspace, projectDirectory);
  let interjectionImages: boolean | undefined;
  const lifecycle = registerMainLifecycle(pi, {
    workspaceRoot,
    taskId,
    mainRunId,
    runtimeEnv,
    windows,
    pollJobs: jobs.pollJobs,
    userInterjection(text) {
      interjectionImages = interjectionImages || promptHasImage(text);
    },
    isReplaying: () => requestRetry?.isReplaying === true,
    replayWithoutNewContext: () => Boolean(process.env.FORMICAND_MAIN_RETRY_REQUEST_ID) && !freshRetryContext,
    async persistSession(ctx) {
      await persistSessionContext(ctx, { force: true });
    },
    materializeRequestSnapshot,
    updateRuntime
  });
  const { coordinator, humanStore, questionStore, inboxDelivery, deliverCallbacks } = lifecycle;
  /**
   * Record a refused write to a protected path.
   *
   * A refusal is worth seeing after the fact and not only in the transcript
   * the model reads. Diagnostics must never interfere with the refusal itself.
   */
  const appendGuardEvent = async (path: string, pattern: string, toolName: string): Promise<void> => {
    try {
      await new JsonlEventStore(join(workspaceRoot, taskId, "runs", mainRunId, "run_events.jsonl")).append({
        eventId: `guard-${randomUUID()}`,
        type: "guard.write_refused",
        taskId,
        runId: mainRunId,
        agentId: "main",
        occurredAt: new Date().toISOString(),
        payload: { path, pattern, toolName }
      });
      // eslint-disable-next-line no-restricted-syntax -- 拒绝写入已经通过 tool_call 返回给模型，诊断事件写入失败只少了事后记录
    } catch {
      /* diagnostics only */
    }
  };
  // The guard covers Main as well as Subagents: neither edits this harness.
  const guard = taskProtectedPaths(projectDirectory);

  pi.on("tool_call", async (event) => {
    const refused =
      blockedToolCall(event.toolName, event.input, guard, files.cwd()) ??
      (["bash", "powershell"].includes(event.toolName)
        ? await files.refuseWrite(event.toolName, event.input)
        : undefined);
    if (!refused) return undefined;
    void appendGuardEvent(refused.path, refused.pattern, event.toolName);
    return { block: true, reason: refused.reason };
  });

  /**
   * The memory index, read when the prompt is generated. Memory adds to the
   * conversation and never gates it: a failed read is stated in the section instead.
   */
  const memoryIndexSection = async (): Promise<string> => {
    if (!memoryTool) return "";
    try {
      return await memoryTool.index();
    } catch (error) {
      // Memory only adds context, so a failed read is reported in its section rather than failing the turn.
      return `The memory index could not be read this turn: ${errorMessage(error)}`;
    }
  };

  // Only fixed roots belong in the system prefix. A checkout can change on any tool call.
  const workspaceSection = [
    `Project directory: ${projectDirectory}`,
    `Task workspace: ${taskWorkspace}`,
    `work/: ${join(taskWorkspace, "agents", "main", "work")}`,
    `artifacts/: ${join(taskWorkspace, "artifacts")}`,
    "read, edit, write, bash, grep, find and ls resolve relative paths from the current working directory in the latest runtime state. It takes precedence over older paths in the history. browse_workspace and a collaborator's outputFiles resolve paths from the Task workspace, so use absolute paths for Task files."
  ].join("\n");
  let mcpProblem: string | undefined;

  const prepareMainTurn = async (notify: (problem: string) => void, context: readonly SessionEntry[]) => {
    // Real Pi assembles this hook before the per-request context hook, so tool
    // discovery must finish here to exist on the first model request.
    await beforeTurnModel?.();
    const { update } = await promptSources.currentPrompt(notify, context);
    // Uploads and desktop grants happen inside the conversation and apply at once.
    await capabilityTools.refresh();
    return update;
  };
  const notifyOnce = (notify: (problem: string) => void) => (problem: string) => {
    // Report a problem once, not again on every turn it persists.
    if (problem !== mcpProblem) notify(problem);
    mcpProblem = problem;
  };

  pi.on("before_agent_start", async (event, ctx) => {
    beforeTurnEvent = event;
    // A retry is the same step, even when a custom message wakes a fresh Pi.
    if (!requestRetry?.isReplaying) {
      const user = event.messageType === "user";
      const hasImage = user && (Boolean(event.images?.length) || promptHasImage(event.prompt));
      capabilityTools.begin("turn", hasImage || interjectionImages);
      interjectionImages = undefined;
    }
    const update = await prepareMainTurn(
      notifyOnce((problem) => ctx.ui.notify(problem, "warning")),
      ctx.sessionManager.buildContextEntries()
    );
    // RPC resumes can enter here without running the continuation command.
    // Restoring only at the provider boundary is too late for Pi's executor.
    if (requestRetry?.isReplaying) await requestRetry.restore();
    // Settings saved since the prompt was written follow the turn's input, and the prompt stays as it was.
    return update ? { message: update } : undefined;
  });

  if (process.env.FORMICAND_MAIN_CONTINUATION) {
    registerMainContinuation(pi, async (ctx) => {
      beforeTurnEvent = undefined;
      // The update, if any, is added by the turn this continuation starts.
      await prepareMainTurn(
        (problem) => console.error(`[Formicand] ${problem}`),
        ctx.sessionManager.buildContextEntries()
      );
      await requestRetry?.restore();
    });
  }
  pi.on("context_with_system", async (event, ctx) => {
    const prompt = promptSources.head;
    const messages = prompt
      ? withSystemLayout(event.messages, (current) => {
          const projectContext = promptSources.projectContext(current.project_context);
          return mainPromptSections(promptSettings(prompt), {
            preamble: current.preamble ?? "",
            workspace: workspaceSection,
            ...(projectContext ? { projectContext } : {})
          });
        })
      : event.messages;
    let runtime = emptyMainContextState();
    if (persistence.paths) {
      try {
        await persistence.pendingWrites;
        runtime = await readMainContextState(persistence.paths);
      } catch (error) {
        ctx.ui.notify(`Maestro current context refresh failed: ${errorMessage(error)}`, "warning");
      }
    }
    return {
      messages: withMainRuntimeContext(messages, { runtime, cwd: files.cwd(), work: files.context() })
    };
  });

  // Keep a bounded copy of the user-facing Main transcript. It is passed to
  // Coordinator automatically, so Main only needs to provide `task`.
  pi.on("context", async (event, ctx) => {
    // A new context window gets a prompt written now; a settings update from
    // before it is already part of that prompt and is left out.
    const prompt = await promptSources.promptForRequest(
      notifyOnce((problem) => ctx.ui.notify(problem, "warning")),
      ctx.sessionManager.buildContextEntries()
    );
    const messages = event.messages.filter(
      (message) =>
        !isMainContinuationMessage(message) &&
        !(
          prompt &&
          message.role === "custom" &&
          message.customType === MAIN_SETTINGS_UPDATE_TYPE &&
          settingsUpdateIsStale(message.timestamp, prompt)
        )
    );
    recentContext = messages.slice(-8);
    const firstUser = messages.find((message) => message.role === "user");
    const goal = firstUser ? stripReferencesBlock(textFromMessage(firstUser)).trim() : "";
    if (goal) {
      const store = new LocalWorkspaceStore(workspaceRoot);
      const task = await store.readTask(taskId);
      const normalizedGoal = task.goal?.trim() || goal.slice(0, 2_000);
      if (!task.goal?.trim()) await store.updateTask(taskId, { goal: normalizedGoal });
      void updateRuntime({
        runtimeGoal: normalizedGoal,
        // The goal itself lives in `runtimeGoal` and in the user's message;
        // repeating it in the event line would show it twice in one request.
        runtimeLastEvent: { type: "user_goal_observed", summary: "goal recorded" }
      });
    }
    try {
      await persistSessionContext(ctx, { force: false });
      if (!requestRetry?.isReplaying) {
        const messageKeys = receiptKeysFor(messages);
        if (messageKeys.length > 0) {
          const allowedKeys = new Set(persistence.receipts);
          if (messageKeys.some((key) => !allowedKeys.has(key))) {
            const onDiskKeys = await readPersistedSessionReceiptKeys(
              ctx.sessionManager.getSessionFile(),
              taskId,
              mainRunId
            );
            for (const key of onDiskKeys) allowedKeys.add(key);
          }
          await inboxDelivery.acknowledge(messages, { allowedKeys });
        }
        if (process.env.FORMICAND_MAIN_RETRY_REQUEST_ID) freshRetryContext = true;
      }
      await updateRuntime({ runtimePendingDelegations: inboxDelivery.queuedCount });
      // Uploads and desktop grants made during a turn apply to its next request.
      await capabilityTools.refresh();
    } catch (error) {
      ctx.ui.notify(`Maestro context snapshot failed: ${errorMessage(error)}`, "warning");
    }
    return {
      messages: messages.map((message) => {
        const queued = message.role === "user" ? readQueuedUserTurn(message.content) : undefined;
        return queued ? { ...message, content: [{ type: "text" as const, text: queued.text }] } : message;
      })
    };
  });

  async function resetWindowTools() {
    capabilityTools.begin("window");
    await capabilityTools.refresh();
  }
  pi.on("turn_end", async (event) => {
    // An Inbox instruction can join a running turn without starting a new one.
    if (interjectionImages !== undefined) {
      capabilityTools.begin("turn", interjectionImages);
      interjectionImages = undefined;
      await capabilityTools.refresh();
      return;
    }
    // clear_context appends its handoff to this boundary without invoking
    // session_compact. A native compaction uses the separate hook below.
    if (event.entries.some((entry) => entry.type === "compaction")) return resetWindowTools();
    await capabilityTools.finishStep(
      event.toolResults.some((result) => result.toolName === "project_create" && !result.isError),
      event.toolResults.some((result) => result.content.some((part) => part.type === "image"))
    );
  });
  pi.on("agent_before_settle", async (event) => {
    if (event.entries.some((entry) => entry.type === "compaction")) await resetWindowTools();
  });
  pi.on("session_compact", async (_event, ctx) => {
    await resetWindowTools();
    await persistSessionContext(ctx, { force: true });
  });

  /**
   * What this resident process sends with, as of its latest turn.
   *
   * A resident Main serves many turns. When the Dashboard resolved its
   * connection from this host's saved configuration it marks the launch, and
   * every later turn re-reads the connection, protocol, model and image
   * capability saved now; the launch values are only the first turn's.
   */
  let currentModel: ReturnType<typeof createFormicandModel> | undefined;
  let currentApiKey = apiKey;
  let currentCacheKey = configuredSupportsPromptCacheKey(runtimeEnv);
  let currentSupportsImages = supportsImages;
  let currentSupportsReasoningEffort = supportsReasoningEffort;
  let currentModelId = modelId;
  // The model request recorder keeps this list and takes out every key in it;
  // a model's key and search keys saved later join it as they come into use.
  const recordedSecrets: string[] = [];
  const recordSecrets = (secrets: readonly (string | undefined)[]) => {
    for (const secret of secrets)
      if (secret && !recordedSecrets.includes(secret)) recordedSecrets.push(secret);
  };
  if (baseUrl && apiKey) {
    const model = process.env.FORMICAND_MAIN_RETRY_MODEL
      ? parseMainRequestModel(process.env.FORMICAND_MAIN_RETRY_MODEL)
      : createFormicandModel({
          baseUrl,
          connectionId: process.env.FORMICAND_CONNECTION_ID,
          api: configuredModelApi(runtimeEnv),
          model: modelId,
          maxTokens: configuredMainMaxTokens(runtimeEnv),
          contextWindow: configuredContextWindow(runtimeEnv),
          supportsImages: configuredSupportsImages(runtimeEnv),
          supportsReasoningEffort
        });
    requestRetry = new MainRequestRetry(
      new MainRequestStore(mainRequestPath(workspaceRoot, taskId), taskId),
      mainRunId,
      () => mainRequestEnvironment(workspaceRoot, taskId, projectDirectory),
      process.env.FORMICAND_MAIN_RETRY_REQUEST_ID || undefined,
      (names) => capabilityTools.restoreSelection(names),
      async (deferredContext) => {
        try {
          await deliverCallbacks();
          if (deferredContext && !inboxDelivery.queuedCount)
            pi.sendMessage(
              { customType: MAIN_CONTINUATION_TYPE, content: [], display: false },
              { triggerTurn: true, deliverAs: "steer" }
            );
        } catch (error) {
          console.error(`[Formicand] Deferred callback delivery: ${errorMessage(error)}`);
        }
      }
    );
    const retry = requestRetry;
    recordSecrets([apiKey, ...webToolSecrets(promptSources.web)]);
    const recorder = new ModelRequestRecorder(
      join(taskWorkspace, "sessions", "main", `${mainRunId}-requests.jsonl`),
      { taskId, runId: mainRunId, agentId: "main" },
      recordedSecrets
    );
    const publishModel = (
      next: ReturnType<typeof createFormicandModel>,
      key: string,
      supportsPromptCacheKey: boolean
    ) => {
      // A model switched to mid-run brings its own key.
      recordSecrets([key]);
      registerFormicandProvider(pi, {
        model: next,
        apiKey: key,
        sessionId: `formicand:${taskId}:main`,
        supportsPromptCacheKey,
        wrap: (streams) => recordModelRequests(streams, recorder, retry)
      });
    };
    publishModel(model, apiKey, currentCacheKey);
    currentModel = model;

    /**
     * Move the process onto the connection saved for the turn that is starting.
     *
     * The Inbox hands over a turn only after the previous one settled, so no
     * model request is on the wire here: the provider, the session model and
     * the thinking level can all change at this boundary. A launch pinned by
     * the environment is never marked, so it keeps its connection. The limits
     * the connection leaves to its provider are applied here exactly as the
     * launch applied them, or the turn would run with the host file's defaults.
     */
    const adoptSavedTurnModel = async (event: BeforeAgentStartEvent) => {
      if (process.env[MAIN_MODEL_FROM_CONFIG] !== "1") return;
      // An exact retry resends the archived connection; changing it would
      // change the request the retry exists to prove.
      if (retry.isReplaying) return;
      const saved = await savedTurnModel(
        event,
        workspaceRoot,
        taskId,
        projectDirectory,
        currentThinkingLevel()
      );
      if (!saved) return;
      const { turn, model: next } = saved;
      const cacheKey = turn.profile.supportsPromptCacheKey;
      const modelChanged = turnModelChanged(currentModel, next);
      if (modelChanged || currentApiKey !== turn.apiKey || currentCacheKey !== cacheKey)
        publishModel(next, turn.apiKey, cacheKey);
      if (modelChanged && !(await pi.setModel(next)))
        throw new Error("保存的模型连接未通过 Pi 的认证，本回合仍沿用当前连接");
      if (pi.getThinkingLevel() !== turn.thinkingLevel) pi.setThinkingLevel(turn.thinkingLevel);
      const imagesChanged = currentSupportsImages !== turn.supportsImages;
      currentModel = next;
      currentApiKey = turn.apiKey;
      currentCacheKey = cacheKey;
      currentSupportsImages = turn.supportsImages;
      currentSupportsReasoningEffort = turn.profile.supportsReasoningEffort;
      currentModelId = turn.model;
      // Image-only tools follow the connection that now sends the turn.
      if (imagesChanged) await capabilityTools.refresh();
    };
    beforeTurnModel = async () => {
      if (beforeTurnEvent) await adoptSavedTurnModel(beforeTurnEvent);
    };
  }

  const toolContext = {
    capabilityProvider: capabilityProviders,
    refreshCapabilities: (groups?: string[]) => capabilityTools.refresh(groups),
    apiKey,
    baseUrl,
    coordinator,
    currentThinkingLevel,
    deliverCallbacks: () => deliverCallbacks(),
    files,
    flushSessionContext: (ctx: Pick<ExtensionContext, "sessionManager">) =>
      persistSessionContext(ctx, { force: true }),
    materializeRequestSnapshot,
    harnessRoot,
    humanStore,
    inboxDelivery,
    ...jobs,
    // Only the job launcher knows the final working directory for relative shell writes.
    async checkJobWrite(command: string, cwd: string) {
      const refused =
        protectedCallRefusal("bash", { command }, guard, cwd) ??
        (await files.refuseWrite("bash", { command }, cwd));
      if (!refused) return;
      void appendGuardEvent(refused.path, refused.pattern, "start_job");
      throw new Error(refused.reason);
    },
    mainRunId,
    get modelId() {
      return currentModelId;
    },
    projectDirectory,
    questionStore,
    get recentContext() {
      return recentContext;
    },
    set recentContext(value) {
      recentContext = value;
    },
    runtimeEnv,
    // load_skill offers the skills this conversation's prompt lists.
    skillCatalogNow: promptSources.skillCatalogNow,
    get supportsReasoningEffort() {
      return currentSupportsReasoningEffort;
    },
    get supportsImages() {
      return currentSupportsImages;
    },
    taskId,
    taskWorkspace,
    updateRuntime,
    get web() {
      const web = promptSources.web;
      recordSecrets(webToolSecrets(web));
      return web;
    },
    workspaceRoot
  };
  const {
    memoryTool: registeredMemory,
    toolGroups,
    browserTools,
    cuaScripts
  } = registerMainDomainTools(pi, toolContext);
  memoryTool = registeredMemory;
  pi.on("session_shutdown", async () => {
    if (lifecycle.sessionContext) {
      await persistSessionContext(lifecycle.sessionContext, { force: true }).catch((error) => {
        console.error(`[Formicand] Session context flush on shutdown failed: ${errorMessage(error)}`);
      });
    }
    await materializeRequestSnapshot().catch((error) => {
      console.error(
        `[Formicand] Request snapshot materialization on shutdown failed: ${errorMessage(error)}`
      );
    });
    await lifecycle.close();
    jobs.stopWatching();
    await cuaScripts.dispose();
    await browserTools.dispose();
    await persistence.pendingWrites;
  });
  const capabilityTools = registerCapabilityTools(pi, {
    additionalGroups: toolGroups,
    phase: files.phase,
    workId: files.workId,
    workspaceRoot,
    taskId,
    // Read per refresh: a resident Main can move to a text-only connection
    // between turns, and image-only tools go with the model that can see.
    get supportsImages() {
      return currentSupportsImages;
    }
  });
  pi.on("session_start", async (event, ctx) => {
    capabilityTools.begin("window");
    lifecycle.setSession(ctx);
    if (event.reason !== "startup") {
      await cuaScripts.reset();
      await browserTools.closeAll();
    }
    if (!baseUrl || !apiKey) ctx.ui.notify("请在 Formicand 的模型设置中配置连接。", "warning");
    else {
      const activeTools = shellTools(pi.getActiveTools());
      // tool_search stays declared with no MCP server at all, so the first server
      // added or the last removed does not change the tool list the prefix is cached under.
      const toolSearch = pi.getAllTools().some((tool) => tool.name === "tool_search") ? ["tool_search"] : [];
      const requiredTools = [...CORE_TOOLS, "find", "grep", "ls", ...toolSearch];
      const missingTools = requiredTools.filter((name) => !activeTools.includes(name));
      pi.setActiveTools([...activeTools, ...missingTools]);
      const taskStore = new LocalWorkspaceStore(workspaceRoot);
      // A conversation started in a project's folder joins that project.
      const project = await projectForDirectory(workspaceRoot, projectDirectory);
      await taskStore.createTask(taskId, project ? { projectId: project.projectId } : { projectDirectory });
      await taskStore.createRun(taskId, mainRunId);
      await capabilityTools.refresh();
      await persistence.initialize();
      await lifecycle.startInbox(ctx);
    }
  });
  return toolContext;
}

export type FormicandToolContext = Awaited<ReturnType<typeof registerMainExtension>>;
