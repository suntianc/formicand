import { parseToolImageIndex, parseToolImageQuery, sendToolImage } from "../kit/tool-image.js";
import { directDeletion } from "./development-route-scope.js";
import { RequestInputError } from "../kit/request-input-error.js";
import { type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { HttpError, readJsonBody, sendJson } from "./http.js";
import { readAgentTrajectory } from "../runtime/agent-trajectory.js";
import { subagentConversation, subagentToolImage } from "../runtime/subagent-conversation.js";
import { readJsonFile } from "./event-stream.js";

import type { DashboardRoutePorts } from "./routes.js";
import { publishTask } from "./catalog-publication.js";
import { requestMainPromptRefresh } from "../runtime/main-prompt-snapshot.js";

const safeId = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

export async function handleTaskLifecycleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  ports: Pick<
    DashboardRoutePorts,
    | "access"
    | "locateTask"
    | "pauseTask"
    | "stopTask"
    | "cancelTask"
    | "taskLifecycle"
    | "taskDetails"
    | "toolCallDetail"
    | "toolCallImage"
    | "taskListItem"
    | "events"
    | "compactMainContext"
  >
): Promise<void> {
  const {
    locateTask,
    pauseTask,
    stopTask,
    cancelTask,
    taskLifecycle,
    taskDetails,
    toolCallDetail,
    taskListItem
  } = ports;
  function requireImageSession() {
    // A Run credential is shared by runs. It cannot authorize viewing other tasks' screenshots.
    if (ports.access.isRunRequest(request))
      throw new HttpError(403, "请在客户端查看工具图片", "human_session_required");
  }
  const toolCallMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/tool-call(\/image)?$/);
  if (request.method === "GET" && toolCallMatch) {
    const taskId = decodeURIComponent(toolCallMatch[1]);
    if (!safeId.test(taskId)) throw new RequestInputError("unsafe task id");
    if (toolCallMatch[2]) {
      requireImageSession();
      const image = await ports.toolCallImage(taskId, parseToolImageQuery(url.searchParams));
      sendToolImage(response, image);
      return;
    }
    const callId = (url.searchParams.get("callId") ?? "").trim();
    if (!callId || callId.length > 256 || /[\0\r\n]/.test(callId)) {
      sendJson(response, 400, { error: "无效的工具调用标识" });
      return;
    }
    const rawRunId = url.searchParams.get("runId")?.trim() || undefined;
    if (rawRunId && !safeId.test(rawRunId)) {
      sendJson(response, 400, { error: "无效的运行标识" });
      return;
    }
    sendJson(response, 200, await toolCallDetail(taskId, { callId, runId: rawRunId }));
    return;
  }
  const dispatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/agents\/([^/]+)\/conversation$/);
  if (request.method === "GET" && dispatch) {
    const taskId = decodeURIComponent(dispatch[1]);
    const agentId = decodeURIComponent(dispatch[2]);
    const runId = url.searchParams.get("runId") ?? "";
    const callId = url.searchParams.get("callId") ?? "";
    const toolCallId = url.searchParams.get("toolCallId") ?? undefined;
    const toolOffset = url.searchParams.get("toolOffset");
    const imageIndex = url.searchParams.get("imageIndex");
    if (imageIndex !== null) requireImageSession();
    const after = url.searchParams.get("after") ?? "0";
    const validOffset = (value: string) => /^\d{1,16}$/.test(value) && Number.isSafeInteger(Number(value));
    if (
      agentId === "main" ||
      ![taskId, agentId, runId, callId].every((id) => id.length <= 256 && safeId.test(id)) ||
      !validOffset(after) ||
      (imageIndex !== null && (toolOffset === null || url.searchParams.size !== 5)) ||
      (toolOffset !== null && (!toolCallId || !validOffset(toolOffset))) ||
      (toolCallId !== undefined &&
        (!toolCallId.trim() || toolCallId.length > 256 || /[\0\r\n]/.test(toolCallId)))
    )
      throw new RequestInputError("无效的子助手执行记录标识");
    const { workspaceRoot, task } = await locateTask(taskId);
    const query = {
      taskId,
      agentId,
      runId,
      callId,
      toolCallId,
      toolOffset: toolOffset === null ? undefined : Number(toolOffset),
      after: Number(after),
      paused: task.activeRunId === runId && task.status === "paused"
    };
    response.setHeader("cache-control", "no-store");
    if (imageIndex !== null) {
      const image = await subagentToolImage(workspaceRoot, query, parseToolImageIndex(imageIndex));
      if (!image) throw new HttpError(404, "未找到这次工具调用的图片");
      sendToolImage(response, image);
      return;
    }
    const result = await subagentConversation(workspaceRoot, query);
    if (result) sendJson(response, 200, result);
    else sendJson(response, 404, { error: "未找到该执行记录" });
    return;
  }
  const trajectoryMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/agents\/([^/]+)\/trajectory$/);
  if (request.method === "GET" && trajectoryMatch) {
    const taskId = decodeURIComponent(trajectoryMatch[1]);
    const agentId = decodeURIComponent(trajectoryMatch[2]);
    if (!safeId.test(taskId) || !safeId.test(agentId)) throw new RequestInputError("unsafe task or agent id");
    const location = await locateTask(taskId);
    const task = location.task;
    const taskWorkspace = location.workspaceRoot;
    const runId = task.activeRunId;
    if (!runId) {
      sendJson(response, 200, { entries: [], total: 0 });
      return;
    }
    if (!safeId.test(runId)) throw new RequestInputError("unsafe run id");
    if (agentId !== "main") {
      const queue = await readJsonFile<Array<{ agentId: string }>>(
        join(taskWorkspace, taskId, "runs", runId, "queue.json"),
        []
      );
      if (!queue.some((entry) => entry.agentId === agentId)) {
        sendJson(response, 404, { error: "智能体不存在" });
        return;
      }
    }
    const tracePath =
      agentId === "main"
        ? join(taskWorkspace, taskId, "runs", runId, "runtime-output.log")
        : join(taskWorkspace, taskId, "runs", runId, "agents", "subagents", agentId, "agent-output.log");
    sendJson(response, 200, await readAgentTrajectory(tracePath));
    return;
  }
  const match = url.pathname.match(/^\/api\/tasks\/([^/]+)(?:\/action)?$/);
  if (!match) {
    sendJson(response, 404, { error: "not found" });
    return;
  }
  const taskId = decodeURIComponent(match[1]);
  if (request.method === "GET") {
    response.setHeader("cache-control", "no-store");
    const header = request.headers["x-formicand-history"];
    if (header === undefined) {
      sendJson(response, 200, await taskDetails(taskId));
      return;
    }
    const match =
      typeof header === "string" &&
      /^(\d{1,9})(?:;(\d{1,9});([0-9a-f]{64}|-);(\d{1,9});(\d{1,9});([0-9a-f]{64});(\d{1,16});([a-zA-Z0-9._-]{1,256}))?$/.exec(
        header
      );
    if (!match || Number(match[1]) < 1) {
      sendJson(response, 400, { error: "Invalid conversation history window" });
      return;
    }
    sendJson(
      response,
      200,
      await taskDetails(taskId, {
        limit: Number(match[1]),
        metadataRevision:
          typeof request.headers["x-formicand-detail-revision"] === "string"
            ? request.headers["x-formicand-detail-revision"]
            : undefined,
        ...(match[2]
          ? {
              previousLimit: Number(match[2]),
              stamp: match[3],
              messageCount: Number(match[4]),
              eventCount: Number(match[5]),
              digest: match[6],
              oldestTime: Number(match[7]),
              oldestRun: match[8]
            }
          : {})
      })
    );
    return;
  }
  if (request.method === "DELETE") {
    await taskLifecycle.deleteTask(taskId, directDeletion(request, url, taskId));
    await ports.events?.taskDeleted(taskId);
    sendJson(response, 200, { taskId, deleted: true });
    return;
  }
  if (request.method === "PATCH") {
    const body = await readJsonBody(request);
    const patch: { title?: string; pinned?: boolean; archived?: boolean } = {};
    if (body.title !== undefined) {
      if (
        typeof body.title !== "string" ||
        !body.title.trim() ||
        body.title.trim().length > 100 ||
        /[\0\r\n]/.test(body.title)
      )
        throw new RequestInputError("会话名称需为 1–100 个字符");
      patch.title = body.title.trim();
    }
    for (const field of ["pinned", "archived"] as const) {
      if (body[field] !== undefined) {
        if (typeof body[field] !== "boolean") throw new RequestInputError(`${field} 必须为布尔值`);
        patch[field] = body[field];
      }
    }
    sendJson(
      response,
      200,
      await publishTask(ports.events, await taskListItem(await taskLifecycle.updateTask(taskId, patch)))
    );
    return;
  }
  if (request.method === "POST" && url.pathname.endsWith("/action")) {
    const body = await readJsonBody(request);
    const action = body.action;
    if (action === "compact") {
      const result = await ports.compactMainContext(taskId);
      sendJson(response, result.error ? 409 : result.queued ? 202 : 200, result);
      return;
    }
    if (action === "reload") {
      // Settings saved since the conversation began reach Main's prompt at its next turn.
      await requestMainPromptRefresh((await locateTask(taskId)).workspaceRoot, taskId);
      sendJson(response, 200, { reload: "next-turn" });
      return;
    }
    if (
      action !== "pause" &&
      action !== "stop" &&
      action !== "cancel" &&
      action !== "resume" &&
      action !== "complete"
    )
      throw new RequestInputError("unsupported task action");
    const location = await locateTask(taskId);
    if (action === "pause") {
      const paused = await pauseTask(taskId);
      if (paused.refused) {
        sendJson(response, 409, { error: "当前没有运行中的 Maestro" });
        return;
      }
      sendJson(
        response,
        200,
        await publishTask(ports.events, await taskListItem({ ...location, task: paused.task }))
      );
      return;
    }
    if (action === "stop") {
      const stopped = await stopTask(taskId);
      if (stopped.refused) {
        sendJson(response, 409, {
          error: stopped.refused === "paused" ? "已暂停的会话请先继续" : "当前没有正在运行的回合"
        });
        return;
      }
      sendJson(response, 202, stopped);
      return;
    }
    if (action === "complete") {
      const result = await taskLifecycle.completeTask(taskId);
      if (result.task)
        sendJson(
          response,
          200,
          await publishTask(ports.events, await taskListItem({ ...location, task: result.task }))
        );
      else sendJson(response, 409, result);
      return;
    }
    const next = action === "cancel" ? await cancelTask(taskId) : await taskLifecycle.resumeTask(taskId);
    sendJson(response, 200, await publishTask(ports.events, await taskListItem({ ...location, task: next })));
    return;
  }
  sendJson(response, 405, { error: "method not allowed" });
}
