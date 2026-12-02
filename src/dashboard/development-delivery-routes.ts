import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, readJsonBody } from "./http.js";
import { reply, type ProjectDevelopmentRoutePorts } from "./development-route-scope.js";
/**
 * Delivery reads and synchronization.
 *
 * A reader gets the persisted delivery receipt and its pending/synced state,
 * including the error that stopped the last attempt, so a sync failure is
 * visible instead of disappearing. A retry re-applies that persisted row; only
 * the configured execution backend may record a new receipt, and the authority
 * still verifies it against its own merged operation.
 */
export async function handleDeliveryRequest(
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
    deliveries: task
      ? await service.deliveriesForTask(task, developmentId, { readOnly: scope.readOnly })
      : await service.deliveries(scope.projectId, developmentId, { readOnly: scope.readOnly })
  });
  const one = async (deliveryId: string) =>
    task ? service.getDeliveryForTask(task, deliveryId) : service.getDelivery(scope.projectId, deliveryId);

  if (request.method === "GET") {
    if (scope.itemId !== undefined) return reply(response, 200, { delivery: await one(scope.itemId) });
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
      if (typeof body.deliveryId !== "string") throw new HttpError(400, "get 需要 deliveryId");
      return reply(response, 200, { delivery: await one(body.deliveryId) });
    }
    case "view": {
      const view = task
        ? await service.deliveryViewForTask(task, body, { readOnly: scope.readOnly })
        : await service.deliveryView(scope.projectId, body, { readOnly: scope.readOnly });
      return reply(response, 200, { view });
    }
    case "phases": {
      // The requirement list reads every phase of a project at once; a Task
      // reads its own requirement through view.
      if (task) throw new HttpError(400, "phases 读取整个项目，不按会话读取");
      return reply(response, 200, {
        phases: await service.deliveryPhases(
          scope.projectId,
          { readOnly: scope.readOnly },
          scope.declared ?? ports.backendId
        ),
        ...(scope.declared ? { workspaceBackendId: scope.declared } : {})
      });
    }
    case "diff": {
      // The patch is read from the checkout this backend owns. A remote
      // reader asks its own execution host, so the authority never runs Git
      // against another backend's directory.
      if (scope.declared) throw new HttpError(403, "diff 只能在需求现场所在后端读取", "delivery_owner_only");
      const patch = task
        ? await service.deliveryPatchForTask(task, body, { readOnly: scope.readOnly })
        : await service.deliveryPatch(scope.projectId, body, { readOnly: scope.readOnly });
      return reply(response, 200, { diff: patch });
    }
    case "locate": {
      // Like the diff, the path is in the checkout this backend owns.
      if (scope.declared) throw new HttpError(403, "只能在需求现场所在后端打开文件", "delivery_owner_only");
      const location = task
        ? await service.deliveryFileLocationForTask(task, body, { readOnly: scope.readOnly })
        : await service.deliveryFileLocation(scope.projectId, body, { readOnly: scope.readOnly });
      return reply(response, 200, location);
    }
    case "retry": {
      if (typeof body.deliveryId === "string") {
        const delivery = task
          ? await service.retryDeliveryForTask(task, body.deliveryId)
          : await service.retryDelivery(scope.projectId, body.deliveryId);
        return reply(response, 200, { delivery });
      }
      if (typeof body.developmentId === "string") {
        const delivery = task
          ? await service.retryDevelopmentDeliveryForTask(task, body.developmentId)
          : await service.retryDevelopmentDelivery(scope.projectId, body.developmentId);
        return reply(response, 200, { delivery });
      }
      throw new HttpError(400, "retry 需要 deliveryId 或 developmentId");
    }
    case "sync": {
      if (!scope.declared) throw new HttpError(403, "交付同步须由执行后端记录", "delivery_owner_only");
      return reply(response, 200, {
        delivery: await service.recordDelivery(scope.projectId, body.receipt, scope.declared)
      });
    }
    default:
      throw new HttpError(400, "未知的交付操作");
  }
}
