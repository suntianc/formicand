import type { IncomingMessage, ServerResponse } from "node:http";
import type { DashboardRoutePorts } from "./routes.js";
import { HttpError, readJsonBody, sendJson } from "./http.js";

/** More than Queen has open on one computer. */
const LISTED_JOBS = 100;

/**
 * What a paired Queen may ask of this computer. The desktop host passes on
 * requests from its link only under `/api/node/`, so nothing else here is
 * within Queen's reach.
 */
export async function handleNodeRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  ports: Pick<DashboardRoutePorts, "access" | "listProjects" | "nodeResources" | "nodeJobs">
): Promise<boolean> {
  if (!url.pathname.startsWith("/api/node/")) return false;
  // An Agent working on this computer must not give work or answers in Queen's name.
  if (ports.access.isRunRequest(request))
    throw new HttpError(403, "这组接口只供接入的 Queen 使用", "human_session_required");
  response.setHeader("cache-control", "no-store");
  if (request.method === "GET" && url.pathname === "/api/node/projects") {
    sendJson(response, 200, {
      projects: (await ports.listProjects()).map(({ projectId, projectName, projectDirectory }) => ({
        id: projectId,
        name: projectName,
        directory: projectDirectory
      }))
    });
    return true;
  }
  if (request.method === "GET" && url.pathname === "/api/node/resources" && ports.nodeResources) {
    sendJson(response, 200, await ports.nodeResources.read());
    return true;
  }
  const jobs = ports.nodeJobs;
  const path = /^\/api\/node\/jobs(?:\/([^/]+)(?:\/(message|stop|answer)(?:\/([^/]+))?)?)?$/.exec(
    url.pathname
  );
  if (!jobs || !path) {
    sendJson(response, 404, { error: "没有这个接口" });
    return true;
  }
  const [id = "", action, questionId = ""] = path.slice(1).map((part) => part && decodeURIComponent(part));
  const route = [request.method, id && "id", action, questionId && "question"].filter(Boolean).join(" ");
  if (route === "GET") {
    const ids = [...new Set(url.searchParams.getAll("id"))];
    if (ids.length > LISTED_JOBS) throw new HttpError(400, `一次最多查询 ${LISTED_JOBS} 件活`);
    sendJson(response, 200, { jobs: await jobs.list(ids) });
  } else if (route === "GET id") sendJson(response, 200, await jobs.read(id));
  else if (route === "POST") sendJson(response, 200, await jobs.start(await readJsonBody(request)));
  else if (route === "POST id message")
    sendJson(response, 200, await jobs.message(id, await readJsonBody(request)));
  else if (route === "POST id stop") sendJson(response, 200, await jobs.stop(id));
  else if (route === "POST id answer question")
    sendJson(response, 200, await jobs.answer(id, questionId, await readJsonBody(request)));
  else sendJson(response, 404, { error: "没有这个接口" });
  return true;
}
