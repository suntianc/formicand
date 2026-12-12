import type { DirectDeletion } from "./direct-workspace-service.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, sendJson } from "./http.js";
import type { DevelopmentProject, ProjectDevelopmentService } from "./project-development-service.js";
export interface ProjectDevelopmentRoutePorts {
  service: ProjectDevelopmentService;
  /** The serving backend: it owns the checkout it records. */
  backendId: string;
  /**
   * The project a Task belongs to, from the local catalog; a path from a request is never used.
   * Undefined when the Task or its project no longer exists; a failed read rejects.
   */
  taskProject(taskId: string): Promise<DevelopmentProject | undefined>;
}
/**
 * The observation entry's marker: read the stored records, act on nothing.
 *
 * Only the documented value is accepted. Silently ignoring an unrecognized
 * marker would leave a caller believing it is watching a node while the read
 * replays that node's pending deliveries on its behalf.
 */
export function readOnlyRead(request: IncomingMessage): boolean {
  const value = request.headers["x-formicand-read-only"];
  if (value === undefined) return false;
  if (value !== "1") throw new HttpError(400, "只读标记格式不合法", "invalid_read_only");
  return true;
}

export function reply(response: ServerResponse, status: number, body: unknown): true {
  sendJson(response, status, body);
  return true;
}

export function deletionOptions(request: IncomingMessage, url: URL, taskId?: string): DirectDeletion {
  const owner = request.headers["x-formicand-task-id"];
  if (
    readOnlyRead(request) ||
    request.headers["x-formicand-backend-id"] !== undefined ||
    (owner !== undefined && owner !== taskId)
  )
    throw new HttpError(403, "删除操作需要所属会话或项目的可写入口", "delete_scope_denied");
  const mode = url.searchParams.get("direct") ?? "ask";
  if (mode !== "ask" && mode !== "save" && mode !== "discard")
    throw new HttpError(400, "无效的 Direct 清理选项");
  return { mode, saved: [] };
}
