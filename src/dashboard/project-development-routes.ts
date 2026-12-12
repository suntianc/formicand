import { readOnlyRead, reply, type ProjectDevelopmentRoutePorts } from "./development-route-scope.js";
export type { ProjectDevelopmentRoutePorts } from "./development-route-scope.js";
import { handleReviewRequest } from "./development-review-routes.js";
import { handleMergeRequest } from "./development-merge-routes.js";
import { handleDeliveryRequest } from "./development-delivery-routes.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, readJsonBody, sendJson } from "./http.js";
import { DevelopmentExistsError, developmentWorkspace } from "../domain/project-development.js";
import { ticketWrite } from "../domain/development-ticket.js";
export type { DevelopmentProject } from "./project-development-service.js";

const PROJECT_PATH =
  /^\/api\/projects\/([^/]+)\/(developments|merge-config|reviews|merges|deliveries)(?:\/([^/]+))?$/;
const TASK_PATH = /^\/api\/tasks\/([^/]+)\/(developments|reviews|merges|deliveries)(?:\/([^/]+))?$/;
const BACKEND_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,200}$/;

function declaredBackend(request: IncomingMessage): string | undefined {
  const value = request.headers["x-formicand-backend-id"];
  if (value === undefined) return undefined;
  const text = typeof value === "string" ? value : "";
  if (!BACKEND_ID.test(text)) throw new HttpError(400, "后端身份格式不合法", "invalid_backend_id");
  return text || undefined;
}

/**
 * The development-record HTTP surface.
 *
 * Two shapes reach the same service: the UI/API names a project, while the Main
 * tool names only its own Task and therefore cannot address another project. A
 * Task-scoped header on the project shape is checked too, so a tool that crafts
 * another project's URL is refused. The URL never selects a repository or a
 * checkout directory; both come from the project catalog and the configured
 * merge entry.
 */
export async function handleDevelopmentRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  ports: ProjectDevelopmentRoutePorts
): Promise<boolean> {
  const projectMatch = url.pathname.match(PROJECT_PATH);
  const taskMatch = url.pathname.match(TASK_PATH);
  if (!projectMatch && !taskMatch) return false;
  response.setHeader("cache-control", "no-store");
  const declared = declaredBackend(request);
  const readOnly = readOnlyRead(request);
  const backendId = declared ?? ports.backendId;
  let projectId: string;
  let taskId: string | undefined;
  let scopedTaskId: string | undefined;
  if (projectMatch) {
    projectId = decodeURIComponent(projectMatch[1]);
    const scopedTask = request.headers["x-formicand-task-id"];
    if (scopedTask !== undefined) {
      const task = typeof scopedTask === "string" ? scopedTask : "";
      const bound = task ? await ports.taskProject(task) : undefined;
      if (!bound || bound.projectId !== projectId)
        throw new HttpError(403, "开发记录只能访问当前会话所属项目", "project_scope_denied");
      scopedTaskId = task;
    }
  } else {
    taskId = decodeURIComponent(taskMatch![1]);
    const bound = await ports.taskProject(taskId);
    if (!bound) throw new HttpError(404, "会话不属于任何项目", "project_unbound");
    projectId = bound.projectId;
  }
  const itemId =
    projectMatch?.[3] !== undefined
      ? decodeURIComponent(projectMatch[3])
      : taskMatch?.[3] !== undefined
        ? decodeURIComponent(taskMatch[3])
        : undefined;
  const kind = (projectMatch?.[2] ?? taskMatch?.[2] ?? "developments") as
    "developments" | "merge-config" | "reviews" | "merges" | "deliveries";

  if (kind === "deliveries") {
    return handleDeliveryRequest(request, response, url, ports, {
      projectId,
      taskId,
      scopedTaskId,
      itemId,
      declared,
      readOnly
    });
  }

  if (kind === "reviews") {
    return handleReviewRequest(request, response, url, ports, {
      projectId,
      taskId,
      scopedTaskId,
      itemId,
      declared
    });
  }

  if (kind === "merges") {
    return handleMergeRequest(request, response, url, ports, {
      projectId,
      taskId,
      scopedTaskId,
      itemId,
      declared,
      readOnly
    });
  }

  if (kind === "merge-config") {
    if (taskId !== undefined) return false;
    if (request.method === "GET")
      return reply(response, 200, { mergeConfig: (await ports.service.mergeConfig(projectId)) ?? null });
    if (request.method !== "POST") throw new HttpError(405, "method not allowed");
    const body = await readJsonBody(request);
    const input = {
      repository: body.repository,
      targetBranch: body.targetBranch,
      // A remote backend configures the entry it can reach; a local request
      // defaults to the serving backend.
      executionBackendId: body.executionBackendId ?? declared
    };
    // An authenticated remote backend already checked its own repository. The
    // authority stores the shared entry and never executes or validates a path
    // that belongs to another host's checkout.
    return reply(response, 200, {
      mergeConfig: declared
        ? await ports.service.recordMergeConfig(projectId, input, declared)
        : await ports.service.setMergeConfig(projectId, input)
    });
  }

  // The list carries each development's tickets, so a page that groups
  // requirements by phase reads them in the same request.
  const listing = async () => {
    const developments = taskId
      ? await ports.service.listForTask(taskId, backendId, { readOnly })
      : await ports.service.list(projectId, backendId, { readOnly });
    return {
      projectId,
      developments,
      tickets: await ports.service.ticketSummaries(
        projectId,
        developments.map((development) => development.developmentId)
      )
    };
  };
  if (request.method === "GET") {
    if (itemId !== undefined)
      return reply(response, 200, {
        development: taskId
          ? await ports.service.getForTask(taskId, itemId, backendId, { readOnly })
          : await ports.service.get(projectId, itemId, backendId, { readOnly })
      });
    return reply(response, 200, await listing());
  }
  if (request.method !== "POST") throw new HttpError(405, "method not allowed");
  const body = await readJsonBody(request);
  try {
    switch (body.action) {
      case "direct":
      case "preview_direct":
      case "promote_direct": {
        if (
          !taskId ||
          declared ||
          readOnly ||
          itemId !== undefined ||
          (request.headers["x-formicand-task-id"] !== undefined &&
            request.headers["x-formicand-task-id"] !== taskId)
        )
          throw new HttpError(403, "Direct 仅在所属会话的执行后端可用", "direct_scope_denied");
        return reply(response, 200, await ports.service.directForTask(taskId, body));
      }
      case "context_handoff": {
        if (!taskId) throw new HttpError(400, "交接页需要会话 ID");
        if (body.directoryOnly === true)
          return reply(response, 200, await ports.service.workingDirectoryForTask(projectId, taskId));
        return reply(response, 200, { development: await ports.service.contextHandoffForTask(taskId) });
      }
      case "query":
        return reply(response, 200, await listing());
      case "get": {
        if (typeof body.developmentId !== "string") throw new HttpError(400, "get 需要 developmentId");
        return reply(response, 200, {
          development: taskId
            ? await ports.service.getForTask(taskId, body.developmentId, backendId, { readOnly })
            : await ports.service.get(projectId, body.developmentId, backendId, { readOnly })
        });
      }
      case "create":
        // A remote backend owns the repository and the checkout; the authority
        // only records the shared fact it validated and never prepares a
        // workspace in another host's data root.
        if (declared)
          return reply(response, 201, {
            development: await ports.service.record(projectId, taskId ? { ...body, taskId } : body)
          });
        return reply(response, 201, {
          development: taskId
            ? await ports.service.createForTask(taskId, body)
            : await ports.service.create(projectId, body)
        });
      case "update": {
        if (typeof body.developmentId !== "string") throw new HttpError(400, "update 需要 developmentId");
        return reply(response, 200, {
          development: taskId
            ? await ports.service.updateForTask(taskId, body.developmentId, body, backendId)
            : await ports.service.update(projectId, body.developmentId, body, backendId)
        });
      }
      case "ensure_workspace": {
        // Continuing a checkout is an execution-host action. The authority must
        // not run Git against a repository that belongs to another backend.
        if (declared)
          throw new HttpError(403, "需求现场只能在执行后端继续", "development_workspace_owner_only");
        if (typeof body.developmentId !== "string")
          throw new HttpError(400, "ensure_workspace 需要 developmentId");
        return reply(response, 200, {
          development: taskId
            ? await ports.service.ensureWorkspaceForTask(taskId, body.developmentId)
            : await ports.service.ensureWorkspace(projectId, body.developmentId)
        });
      }
      case "find_by_requirement": {
        const development = taskId
          ? await ports.service.findForTask(taskId, body.requirementId, backendId, { readOnly })
          : await ports.service.find(projectId, body.requirementId, backendId, { readOnly });
        if (!development) throw new HttpError(404, "该需求还没有开发记录", "not_found");
        return reply(response, 200, { development });
      }
      case "tickets": {
        if (typeof body.developmentId !== "string") throw new HttpError(400, "tickets 需要 developmentId");
        return reply(response, 200, {
          tickets: taskId
            ? await ports.service.ticketsForTask(taskId, body.developmentId)
            : await ports.service.tickets(projectId, body.developmentId)
        });
      }
      case "write_tickets": {
        if (typeof body.developmentId !== "string")
          throw new HttpError(400, "write_tickets 需要 developmentId");
        // Execution progress is the program's own record; only an
        // authenticated backend relays it to the authority.
        const write = ticketWrite(body, { progress: Boolean(declared) });
        return reply(response, 200, {
          tickets: taskId
            ? await ports.service.writeTicketsForTask(taskId, body.developmentId, write)
            : await ports.service.writeTickets(projectId, body.developmentId, write)
        });
      }
      case "integrate_ticket": {
        if (declared)
          throw new HttpError(403, "票只能在需求现场所在后端并入", "development_workspace_owner_only");
        if (typeof body.developmentId !== "string")
          throw new HttpError(400, "integrate_ticket 需要 developmentId");
        return reply(
          response,
          200,
          taskId
            ? await ports.service.integrateTicketForTask(taskId, body)
            : await ports.service.integrateTicket(projectId, body)
        );
      }
      case "start_ticket": {
        if (declared)
          throw new HttpError(403, "票只能在需求现场所在后端开工", "development_workspace_owner_only");
        if (!taskId) throw new HttpError(400, "start_ticket 只能由对话里的 Main 调用");
        if (typeof body.developmentId !== "string")
          throw new HttpError(400, "start_ticket 需要 developmentId");
        return reply(response, 200, await ports.service.startTicketForTask(taskId, body));
      }
      case "sync_target": {
        if (declared)
          throw new HttpError(403, "目标分支只能在需求现场所在后端合并", "development_workspace_owner_only");
        if (typeof body.developmentId !== "string")
          throw new HttpError(400, "sync_target 需要 developmentId");
        return reply(
          response,
          200,
          taskId
            ? await ports.service.syncTargetForTask(taskId, body)
            : await ports.service.syncTarget(projectId, body)
        );
      }
      case "next": {
        if (typeof body.developmentId !== "string") throw new HttpError(400, "next 需要 developmentId");
        return reply(response, 200, {
          next: taskId
            ? await ports.service.nextForTask(taskId, body.developmentId)
            : await ports.service.next(projectId, body.developmentId)
        });
      }
      case "record_workspace": {
        if (taskId !== undefined) throw new HttpError(400, "record_workspace 只能按项目记录");
        if (typeof body.developmentId !== "string")
          throw new HttpError(400, "record_workspace 需要 developmentId");
        const workspace = developmentWorkspace(body.workspace);
        if (workspace.backendId !== backendId)
          throw new HttpError(403, "现场属于另一后端", "development_workspace_backend_mismatch");
        return reply(response, 200, {
          development: await ports.service.recordWorkspace(projectId, body.developmentId, workspace)
        });
      }
      default:
        throw new HttpError(400, "未知的开发记录操作");
    }
  } catch (error) {
    if (error instanceof DevelopmentExistsError) {
      sendJson(response, 409, {
        error: error.message,
        code: error.code,
        developmentId: error.developmentId
      });
      return true;
    }
    throw error;
  }
}
