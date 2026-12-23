import type { IncomingMessage, ServerResponse } from "node:http";
import { browserSidebar, sidebarRequest } from "./browser-sidebar.js";
import { publishTask } from "./catalog-publication.js";
import { HttpError, readJsonBody, sendJson } from "./http.js";
import type { LocalPrincipal } from "./local-access.js";
import { commandContent, runCommand, sendCommandOutcome } from "./management-commands.js";
import type { DashboardRoutePorts } from "./routes.js";

export async function handleBrowserSidebarRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  ports: DashboardRoutePorts,
  principal: LocalPrincipal
) {
  const move = /^\/api\/tasks\/(task_[a-f0-9-]{36})\/browser-project$/.exec(url.pathname);
  if (!move && url.pathname !== "/api/browser-sidebar") return false;
  if (request.method !== "POST") throw new HttpError(405, "method not allowed");
  if (ports.access.isRunRequest(request)) throw new HttpError(403, "请在客户端操作浏览器会话");
  const body = await readJsonBody(request);
  response.setHeader("cache-control", "no-store");
  if (move) {
    const projectId = body.projectId;
    if (typeof projectId !== "string" || !projectId.trim()) throw new HttpError(400, "请选择项目");
    sendCommandOutcome(
      response,
      await runCommand(ports.commands, {
        principalId: principal.principalId,
        operationId: body.operationId,
        command: "tasks.browser-project",
        content: { taskId: move[1], projectId },
        apply: async () => ({
          status: 200,
          body: await publishTask(ports.events, await ports.moveBrowserTask(move[1], projectId))
        })
      })
    );
    return true;
  }
  const input = sidebarRequest.safeParse(body);
  if (!input.success) throw new HttpError(400, "浏览器会话参数无效，请检查网页、消息或附件大小");
  const data = input.data;
  if ("operationId" in data) {
    sendCommandOutcome(
      response,
      await runCommand(ports.commands, {
        principalId: principal.principalId,
        operationId: data.operationId,
        command: "browser." + data.action,
        content: commandContent(data),
        apply: async () => ({ status: 200, body: await browserSidebar(ports, data) })
      })
    );
  } else sendJson(response, 200, await browserSidebar(ports, data));
  return true;
}
