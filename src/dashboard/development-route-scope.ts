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
