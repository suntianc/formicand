import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, readJsonBody } from "./http.js";
import { reply, type ProjectDevelopmentRoutePorts } from "./development-route-scope.js";
/**
 * The fixed-candidate review surface.
 *
 * Reads are project-scoped and may name a development. Writes that bind or
 * verify a work item's identity need a Main Task, so the durable queue — not
 * the request body — decides which call, agent and checkout are involved.
 */
export async function handleReviewRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  ports: ProjectDevelopmentRoutePorts,
  scope: {
    projectId: string;
    taskId?: string;
    scopedTaskId?: string;
    itemId?: string;
    /** An authenticated remote backend: the authority only stores its facts. */
    declared?: string;
  }
): Promise<boolean> {
  const service = ports.service;
  const task = scope.taskId ?? scope.scopedTaskId;
  const list = async (developmentId?: string) => ({
    projectId: scope.projectId,
    ...(developmentId
      ? {
          plan:
            (task
              ? await service.reviewPlanForTask(task, developmentId)
              : await service.reviewPlan(scope.projectId, developmentId)) ?? null
        }
      : {}),
    ...(developmentId
      ? {
          qualification:
            (await (
              task
                ? service.deliveryForTask(task, developmentId)
                : service.delivery(scope.projectId, developmentId)
            )
              // eslint-disable-next-line no-restricted-syntax -- 交付资格缺失是正常状态；读取失败时列表仍要返回其余字段，这里用 null 表示没有资格记录
              .catch(() => undefined)) ?? null
        }
      : {}),
    reviews: task
      ? await service.queryReviewsForTask(task, developmentId)
      : await service.queryReviews(scope.projectId, developmentId)
  });
  const requireTask = () => {
    if (!task) throw new HttpError(400, "该审查操作须来自 Main 会话", "review_task_required");
    return task;
  };

  if (request.method === "GET") {
    if (scope.itemId !== undefined) {
      const review = task
        ? await service.getReviewForTask(task, scope.itemId)
        : await service.getReview(scope.projectId, scope.itemId);
      return reply(response, 200, { review });
    }
    return reply(response, 200, await list(url.searchParams.get("developmentId") ?? undefined));
  }
  if (request.method !== "POST") throw new HttpError(405, "method not allowed");
  const body = await readJsonBody(request);
  switch (body.action) {
    case "query":
      return reply(
        response,
        200,
        await list(typeof body.developmentId === "string" ? body.developmentId : undefined)
      );
    case "get": {
      if (typeof body.reviewId !== "string") throw new HttpError(400, "get 需要 reviewId");
      const review = task
        ? await service.getReviewForTask(task, body.reviewId)
        : await service.getReview(scope.projectId, body.reviewId);
      return reply(response, 200, { review });
    }
    case "plan": {
      if (scope.declared)
        return reply(response, 200, {
          plan: await service.recordReviewPlan(scope.projectId, body.developmentId, body)
        });
      const plan = task
        ? await service.setReviewPlanForTask(task, body)
        : await service.setReviewPlan(scope.projectId, body);
      return reply(response, 200, { plan });
    }
    case "start": {
      if (scope.declared)
        return reply(response, 201, {
          review: await service.recordReview(scope.projectId, body.developmentId, body)
        });
      const review = task
        ? await service.startReviewForTask(task, body)
        : await service.startReview(scope.projectId, undefined, body);
      return reply(response, 201, { review });
    }
    case "update": {
      if (!scope.declared) throw new HttpError(403, "审查状态只能由执行后端记录", "review_owner_only");
      return reply(response, 200, {
        review: await service.recordReviewUpdate(scope.projectId, body.reviewId, body)
      });
    }
    case "attach_reviewer": {
      if (scope.declared) throw new HttpError(403, "审查须在执行后端进行", "review_owner_only");
      const review = await service.attachReviewerForTask(requireTask(), body);
      return reply(response, 200, { review });
    }
    case "record_finding": {
      if (scope.declared) throw new HttpError(403, "审查须在执行后端进行", "review_owner_only");
      const review = task
        ? await service.recordFindingForTask(task, body)
        : await service.recordFinding(scope.projectId, body);
      return reply(response, 200, { review });
    }
    case "rule_finding": {
      if (scope.declared) throw new HttpError(403, "审查须在执行后端进行", "review_owner_only");
      const review = task
        ? await service.ruleFindingForTask(task, body)
        : await service.ruleFinding(scope.projectId, body);
      return reply(response, 200, { review });
    }
    case "record_rework": {
      if (scope.declared) throw new HttpError(403, "审查须在执行后端进行", "review_owner_only");
      const review = await service.recordReworkForTask(requireTask(), body);
      return reply(response, 200, { review });
    }
    case "change_approach": {
      if (scope.declared) throw new HttpError(403, "审查须在执行后端进行", "review_owner_only");
      const review = task
        ? await service.changeApproachForTask(task, body)
        : await service.changeApproach(scope.projectId, body);
      return reply(response, 200, { review });
    }
    case "complete": {
      if (scope.declared) throw new HttpError(403, "审查须在执行后端进行", "review_owner_only");
      const review = task
        ? await service.completeReviewForTask(task, body)
        : await service.completeReview(scope.projectId, body);
      return reply(response, 200, { review });
    }
    case "delivery": {
      if (scope.declared) throw new HttpError(403, "审查须在执行后端进行", "review_owner_only");
      if (typeof body.developmentId !== "string") throw new HttpError(400, "delivery 需要 developmentId");
      const qualification = task
        ? await service.deliveryForTask(task, body.developmentId)
        : await service.delivery(scope.projectId, body.developmentId);
      return reply(response, 200, { qualification });
    }
    default:
      throw new HttpError(400, "未知的审查操作");
  }
}
