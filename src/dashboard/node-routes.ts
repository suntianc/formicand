import type { IncomingMessage, ServerResponse } from "node:http";
import type { DashboardRoutePorts } from "./routes.js";
import { sendJson } from "./http.js";

/**
 * What a paired Queen may ask of this computer. The desktop host passes on
 * requests from its link only under `/api/node/`, so nothing else here is
 * within Queen's reach.
 */
export async function handleNodeRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  ports: Pick<DashboardRoutePorts, "listProjects" | "nodeResources">
): Promise<boolean> {
  if (!url.pathname.startsWith("/api/node/")) return false;
  response.setHeader("cache-control", "no-store");
  if (request.method === "GET" && url.pathname === "/api/node/projects")
    sendJson(response, 200, {
      projects: (await ports.listProjects()).map(({ projectId, projectName, projectDirectory }) => ({
        id: projectId,
        name: projectName,
        directory: projectDirectory
      }))
    });
  else if (request.method === "GET" && url.pathname === "/api/node/resources" && ports.nodeResources)
    sendJson(response, 200, await ports.nodeResources.read());
  else sendJson(response, 404, { error: "没有这个接口" });
  return true;
}
