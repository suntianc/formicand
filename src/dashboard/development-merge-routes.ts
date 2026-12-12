import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, readJsonBody } from "./http.js";
import { reply, type ProjectDevelopmentRoutePorts } from "./development-route-scope.js";
/**
 * The project merge entry.
 *
 * A local request applies or queues the candidate through the production
 * service. An authenticated remote backend only stores the operation and the
 * claims/updates it owns; the authority never runs that backend's Git.
 */
export async function handleMergeRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  ports: ProjectDevelopmentRoutePorts,
  scope: {
    projectId: string;
    taskId?: string;
    scopedTaskId?: string;
    itemId?: string;
    declared?: string;
    /** The observation entry's read: answer from stored records, act on nothing. */
    readOnly?: boolean;
  }
): Promise<boolean> {
  const service = ports.service;
  const task = scope.taskId ?? scope.scopedTaskId;
  const list = async (developmentId?: string) => ({
    projectId: scope.projectId,
    merges: task
      ? await service.queryMergesForTask(task, developmentId, { readOnly: scope.readOnly })
      : await service.queryMerges(scope.projectId, developmentId, { readOnly: scope.readOnly })
  });
  const one = async (mergeId: string) =>
    task ? service.getMergeForTask(task, mergeId) : service.getMerge(scope.projectId, mergeId);

  if (request.method === "GET") {
    if (scope.itemId !== undefined) return reply(response, 200, { merge: await one(scope.itemId) });
    return reply(response, 200, await list(url.searchParams.get("developmentId") ?? undefined));
  }
  if (request.method !== "POST") throw new HttpError(405, "method not allowed");
  const body = await readJsonBody(request);
  if (body.action !== "query" && body.action !== "get") {
    const taskHeader = request.headers["x-formicand-task-id"];
    if (
      scope.readOnly ||
      scope.itemId !== undefined ||
      (scope.taskId && taskHeader !== undefined && taskHeader !== scope.taskId)
    )
      throw new HttpError(403, "合入操作需要当前会话或项目的可写入口", "merge_scope_denied");
  }
  switch (body.action) {
    case "query":
      return reply(
        response,
        200,
        await list(typeof body.developmentId === "string" ? body.developmentId : undefined)
      );
    case "get": {
      if (typeof body.mergeId !== "string") throw new HttpError(400, "get 需要 mergeId");
      return reply(response, 200, { merge: await one(body.mergeId) });
    }
    case "create": {
      if (!scope.declared) throw new HttpError(403, "合入操作须由执行后端记录", "merge_owner_only");
      return reply(response, 201, {
        merge: await service.recordMerge(scope.projectId, body.developmentId, body, scope.declared)
      });
    }
    case "claim": {
      if (!scope.declared) throw new HttpError(403, "合入操作须由执行后端领取", "merge_owner_only");
      if (typeof body.mergeId !== "string") throw new HttpError(400, "claim 需要 mergeId");
      return reply(response, 200, {
        merge: await service.recordMergeClaim(scope.projectId, body.mergeId, body, scope.declared)
      });
    }
    case "update": {
      if (!scope.declared) throw new HttpError(403, "合入结果须由执行后端记录", "merge_owner_only");
      if (typeof body.mergeId !== "string") throw new HttpError(400, "update 需要 mergeId");
      return reply(response, 200, {
        merge: await service.recordMergeUpdate(scope.projectId, body.mergeId, body, scope.declared)
      });
    }
    case "request": {
      if (scope.declared) throw new HttpError(403, "合入申请须在执行主机上完成验收", "merge_owner_only");
      return reply(
        response,
        200,
        task
          ? await service.requestMergeForTask(task, body)
          : { merge: await service.requestMerge(scope.projectId, body) }
      );
    }
    case "apply": {
      if (scope.declared) throw new HttpError(403, "目标分支只能由执行后端更新", "merge_owner_only");
      return reply(response, 200, {
        merges: task ? await service.applyMergesForTask(task) : await service.applyMerges(scope.projectId)
      });
    }
    default:
      throw new HttpError(400, "未知的合入操作");
  }
}
