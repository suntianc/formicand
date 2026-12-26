import { requestLedgers } from "../runtime/run-ledger-read.js";
import {
  latestEditableTarget,
  readMessageVersions,
  messageVersionSummaries,
  readArchivedMessageVersion,
  versionRuntimeEvents
} from "../runtime/main-message-edit.js";
import { basename, join } from "node:path";
import { mainContextUsagePath, type SessionContextUsage } from "../runtime/session-context-usage.js";
import { readRunRuntimeEvents, readTaskRuntimeEvents } from "../runtime/conversation-history.js";
import { DetailMetadataRevisions } from "./detail-metadata-revisions.js";
import { readConversationWindow } from "./task-conversation-history.js";
import type { HistoryWindow } from "../runtime/conversation-page.js";
import { readToolImage } from "../runtime/tool-image.js";
import type { ToolImageQuery } from "../kit/tool-image.js";
import { extractToolCallDetail } from "../runtime/tool-event-summary.js";
import { MainRequestStore, mainRequestPath } from "../storage/main-request-store.js";
import { CoordinatorRuntime } from "../runtime/coordinator-runtime.js";
import { listJobs } from "../tools/jobs.js";
import { HumanRequestStore } from "../runtime/human.js";
import { readSubagentProgress } from "../runtime/progress.js";
import { readRunStatistics } from "../runtime/run-statistics.js";
import { listTaskArtifacts } from "../workspace/artifact-store.js";

import { readJsonFile, readJsonLines } from "./event-stream.js";
import { mainIsAlive, readHeartbeat } from "../runtime/main-heartbeat.js";
import { readSleep } from "../runtime/main-sleep.js";
import { createModelSettings } from "./model-settings.js";
import { projectRoleSettings, resolveModelRole } from "../runtime/role-models.js";
import { createWorkspaceDirectory } from "./workspace-directory.js";
import { HttpError } from "./http.js";
import { copyMainConversation } from "../runtime/conversation-fork.js";
import { stripReferencesBlock } from "../runtime/composer-references.js";

import type { FormicandConfig } from "../runtime/config.js";
import type { RunService } from "./run-service.js";

type WorkspaceDirectory = ReturnType<typeof createWorkspaceDirectory>;

export function createTaskConversationService({
  workspaces,
  coordinator,
  runs,
  runtimeConfig,
  runtimeValue,
  modelSettings
}: {
  workspaces: Pick<
    WorkspaceDirectory,
    "locateTask" | "taskListItem" | "createProjectTask" | "createTemporaryTask"
  >;
  coordinator: Pick<CoordinatorRuntime, "waitForSubagents">;
  runs: Pick<RunService, "taskTurnActive" | "mainProcessRunning" | "pendingHumanAnswers" | "cancellations">;
  runtimeConfig: Pick<FormicandConfig, "modelProviders">;
  runtimeValue: () => string | undefined;
  modelSettings: Pick<ReturnType<typeof createModelSettings>, "config">;
}) {
  const { locateTask, taskListItem } = workspaces;
  const { pendingHumanAnswers } = runs;
  const metadataChanges = new DetailMetadataRevisions();

  /**
   * A new conversation beside the source, in the same project (or temporary
   * folder), that starts from one reply's history. Only the transcript is
   * copied; the new conversation is settled, so its last reply reads as the
   * answer and the next message continues from it.
   */
  async function forkConversation(
    sourceTaskId: string,
    input: {
      taskId: string;
      messageId: string;
      title?: string;
      /** What the new conversation is for, when that is not the source's goal. */
      goal?: string;
      dispatchedBy?: "queen";
      note?: string;
    }
  ) {
    const source = await locateTask(sourceTaskId);
    const goal = input.goal ?? (source.task.goal ? stripReferencesBlock(source.task.goal) : source.task.goal);
    const metadata = {
      goal,
      ...(input.dispatchedBy ? { dispatchedBy: input.dispatchedBy } : {}),
      ...(source.task.browserSession && !input.dispatchedBy
        ? { browserSession: source.task.browserSession }
        : {})
    };
    const temporaryRoot = source.task.temporaryWorkspaceRoot;
    if (temporaryRoot) await workspaces.createTemporaryTask(input.taskId, metadata, temporaryRoot);
    else await workspaces.createProjectTask(input.taskId, source.projectId, metadata);
    const target = await locateTask(input.taskId);
    try {
      const copied = await copyMainConversation(
        { root: source.workspaceRoot, taskId: sourceTaskId },
        { root: target.workspaceRoot, taskId: input.taskId },
        input.messageId,
        input.note
      );
      if (!copied) throw new HttpError(404, "这条回复已不在当前会话里，无法 Fork。");
      if (input.title) await target.store.updateTask(input.taskId, { title: input.title });
      // A Task leaves "created" only through a run; the copy stands for one.
      await target.store.transitionTask(input.taskId, "running", { reason: "conversation_fork" });
      await target.store.transitionTask(input.taskId, "completed", { reason: "conversation_fork" });
    } catch (error) {
      await target.store.deleteTask(input.taskId);
      throw error;
    }
    return taskListItem(await locateTask(input.taskId));
  }

  async function taskDetails(taskId: string, window?: HistoryWindow): Promise<unknown> {
    // A run may settle while the slower history reads are in progress. Keep
    // that snapshot active instead of pairing stale task data with an idle run.
    // A resident Main is alive while it is idle; "active" is about a turn.
    const activeAtStart = await runs.taskTurnActive(taskId);
    const location = await locateTask(taskId);
    const { task } = location;
    const taskWorkspace = location.workspaceRoot;
    const runId = task.activeRunId;
    // The page reads the calls, not how long this zero-timeout check took: a
    // timing that differed on every read made each poll redraw the conversation.
    const { waitedMs: _waited, ...coordination } = runId
      ? await coordinator.waitForSubagents({ taskId, runId, workspaceRoot: taskWorkspace, timeoutMs: 0 })
      : { calls: [], pending: [], callbackPending: [], timedOut: false, waitedMs: 0 };
    const messageVersions = await readMessageVersions(taskWorkspace, taskId);
    const contextUsage = await readJsonFile<SessionContextUsage | null>(
      mainContextUsagePath(taskWorkspace, taskId),
      null
    );
    const ledgerRead = requestLedgers();
    const currentRunEvents = runId
      ? await readJsonLines(join(taskWorkspace, taskId, "runs", runId, "run_events.jsonl"), 30)
      : [];
    const history = await readConversationWindow(
      taskWorkspace,
      taskId,
      task,
      messageVersions,
      activeAtStart,
      currentRunEvents,
      window,
      ledgerRead
    );
    const artifacts = await listTaskArtifacts({ workspaceRoot: taskWorkspace, taskId, runId });
    const progress = runId
      ? await readSubagentProgress({
          taskId,
          runId,
          workspaceRoot: taskWorkspace,
          artifacts,
          ledgerRead
          // eslint-disable-next-line no-restricted-syntax -- 进度只是详情里的可选项，读取失败按无进度返回
        }).catch(() => null)
      : null;
    const jobs = runId
      ? // A jobs folder that does not exist yet lists as empty.
        await listJobs({
          directory: join(taskWorkspace, taskId, "runs", runId, "agents", "main", "jobs")
        })
      : [];
    const heartbeat = await readHeartbeat(taskWorkspace, taskId);
    const mainRunning = runs.mainProcessRunning(taskId) || mainIsAlive(heartbeat);
    const active = activeAtStart;
    let damagedRetry = false;
    const requestStore = new MainRequestStore(mainRequestPath(taskWorkspace, taskId), taskId);
    const retry =
      !active && ["failed", "waiting"].includes(task.status)
        ? // eslint-disable-next-line no-restricted-syntax -- 请求记录损坏时置 damagedRetry，由 retryRequestUnavailable 告知前端需要重发
          await requestStore.pending().catch(() => {
            damagedRetry = true;
            return undefined;
          })
        : undefined;
    const retryRequest =
      retry && retry.taskId === taskId && retry.runId === runId && retry.state !== "completed"
        ? { requestId: retry.requestId, model: retry.model.id }
        : undefined;
    const lastFailure = [...currentRunEvents].reverse().find((event) => event.type === "main.run_failed")
      ?.payload as { failure?: { kind?: string } } | undefined;
    const retryRequestUnavailable =
      !active &&
      ["failed", "waiting"].includes(task.status) &&
      !retryRequest &&
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- damagedRetry 在上面的 catch 回调里赋值，TS 在读取处看不到这次写入
      (damagedRetry || lastFailure?.failure?.kind === "model_request");
    const statistics = await readRunStatistics({ workspaceRoot: taskWorkspace, task, active, ledgerRead });
    const humanRequests = (await new HumanRequestStore(taskWorkspace).list(taskId)).filter(
      (request) => request.status !== "pending" || !runId || request.runId === runId
    );
    // eslint-disable-next-line no-restricted-syntax -- 停泊记录缺失或损坏按未停泊展示，任务详情仍要返回其余字段
    const parked = await readSleep(taskWorkspace, taskId).catch(() => undefined);
    const humanResumePending =
      !active &&
      !task.pause &&
      !["cancelled", "paused"].includes(task.status) &&
      !humanRequests.some((request) => request.status === "pending" && request.delivery !== "inbox") &&
      (await pendingHumanAnswers(taskWorkspace, taskId, runId, humanRequests)).length > 0;
    let editableMessage;
    let editableMessageError;
    try {
      editableMessage = await latestEditableTarget(taskWorkspace, taskId, runId);
      // eslint-disable-next-line no-restricted-syntax -- 校验失败的原因已经由 editableMessageError 反馈给用户，历史消息保留
    } catch {
      editableMessageError = "原消息或附件记录无法校验，历史已保留，请重新添加有效附件并主动发送新消息。";
    }
    const defaultModel =
      !active && runtimeConfig.modelProviders ? idleMainModel(task.projectDirectory) : undefined;
    const metadata = {
      task: await taskListItem(location),
      workspaceRoot: location.projectDirectory,
      storageRoot: taskWorkspace,
      projectId: location.projectId,
      projectName: location.projectName,
      projectDirectory: location.projectDirectory,
      coordination,
      artifacts,
      editableMessage,
      ...(editableMessageError ? { editableMessageError } : {}),
      conversationVersions: messageVersionSummaries(messageVersions),
      conversationVersion: messageVersions?.versionId,
      contextUsage:
        !messageVersions || contextUsage?.sessionFile === basename(messageVersions.sessionFile)
          ? contextUsage && {
              tokens: contextUsage.tokens,
              contextWindow: contextUsage.contextWindow,
              window: contextUsage.window
            }
          : null,
      retryRequest,
      ...(retryRequestUnavailable ? { retryRequestUnavailable: true } : {}),
      progress,
      statistics,
      humanRequests,
      jobs: jobs.map(({ jobId, command, state, exitCode, signal, logPath }) => ({
        jobId,
        command,
        state,
        exitCode,
        signal,
        logPath
      })),
      humanResumePending,
      ...(parked ? { parked: { wakeAt: parked.wakeAt, reason: parked.reason } } : {}),
      runtime: {
        active,
        /** A resident Main process exists for this Task, idle or working. */
        mainRunning,
        stopping: runs.cancellations.has(taskId),
        model: task.mainSelection || !defaultModel ? task.model || runtimeValue() : defaultModel,
        ...(defaultModel && task.mainSelection ? { defaultModel } : {})
      }
    };
    return {
      ...(window ? metadataChanges.diff(taskId, metadata, window.metadataRevision) : metadata),
      ...history
    };
  }

  /** The model the next Main run of a Task in this project uses: the project's own, else the host's. */
  function idleMainModel(projectDirectory: string | undefined): string | undefined {
    const config = modelSettings.config();
    if (!projectDirectory || !projectRoleSettings(config, "main", projectDirectory)?.profileId)
      return runtimeValue();
    return resolveModelRole(config, { role: "main", projectDirectory }).model;
  }

  async function messageVersion(taskId: string, versionId: string) {
    const location = await locateTask(taskId);
    return readArchivedMessageVersion(location.workspaceRoot, taskId, versionId);
  }

  /** Fetch one tool call's full arguments and output on demand from durable run logs. */
  async function toolCallDetail(
    taskId: string,
    { callId, runId }: { callId: string; runId?: string }
  ): Promise<unknown> {
    const location = await locateTask(taskId);
    const taskWorkspace = location.workspaceRoot;
    if (runId) {
      const runEvents = await readRunRuntimeEvents(taskWorkspace, taskId, runId);
      const found = extractToolCallDetail(runEvents, callId);
      if (found) return { taskId, ...found };
    }
    const messageVersions = await readMessageVersions(taskWorkspace, taskId);
    const allEvents = versionRuntimeEvents(
      await readTaskRuntimeEvents(taskWorkspace, taskId),
      messageVersions
    );
    const found = extractToolCallDetail(allEvents, callId);
    if (!found) throw new HttpError(404, "未找到该工具调用记录");
    return { taskId, ...found };
  }

  async function toolCallImage(taskId: string, query: ToolImageQuery) {
    const { workspaceRoot } = await locateTask(taskId);
    const image = await readToolImage(workspaceRoot, taskId, query);
    if (!image) throw new HttpError(404, "未找到这次工具调用的图片");
    return image;
  }

  return { taskDetails, forkConversation, messageVersion, toolCallDetail, toolCallImage };
}
