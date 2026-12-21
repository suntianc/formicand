import { deletionOptions } from "./development-route-scope.js";
import { type IncomingMessage, type ServerResponse } from "node:http";
import { HttpError, readJsonBody, sendJson } from "./http.js";
import { type LocalPrincipal } from "./local-access.js";
import { commandContent, runCommand, sendCommandOutcome } from "./management-commands.js";

import type { DashboardRoutePorts } from "./routes.js";
import { publishProject, publishTask } from "./catalog-publication.js";

export async function handleProjectCatalogRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  ports: Pick<
    DashboardRoutePorts,
    | "commands"
    | "createProject"
    | "projectForId"
    | "updateProject"
    | "archiveProject"
    | "deleteProject"
    | "directDrafts"
    | "events"
  >,
  principal: LocalPrincipal
): Promise<boolean> {
  const draft = /^\/api\/direct-drafts(?:\/([a-f0-9]{64}))?$/.exec(url.pathname);
  if (draft && ports.directDrafts) {
    deletionOptions(request, url);
    const id = draft[1];
    response.setHeader("cache-control", "no-store");
    if (request.method === "GET")
      sendJson(
        response,
        200,
        id ? await ports.directDrafts.preview(id) : { drafts: await ports.directDrafts.list() }
      );
    else if (request.method === "DELETE" && id) sendJson(response, 200, await ports.directDrafts.discard(id));
    else throw new HttpError(405, "method not allowed");
    return true;
  }
  if (request.method === "POST" && url.pathname === "/api/projects") {
    const body = await readJsonBody(request);
    sendCommandOutcome(
      response,
      await runCommand(ports.commands, {
        principalId: principal.principalId,
        operationId: body.operationId,
        command: "projects.create",
        content: commandContent(body),
        apply: async () => {
          const { replacedProjectId, ...project } = await ports.createProject({
            projectName: body.projectName,
            projectDirectory: body.projectDirectory,
            ...(body.projectId === undefined ? {} : { projectId: body.projectId }),
            ...(body.restoreProjectId === undefined ? {} : { restoreProjectId: body.restoreProjectId })
          });
          if (replacedProjectId) await ports.events?.projectDeleted(replacedProjectId);
          await publishProject(ports.events, project);
          // A restored project's conversations were published as deleted; publish
          // them again so subscribers see them return (reconciling alone would
          // not revive them, since their own revisions did not change).
          for (const task of project.tasks) await publishTask(ports.events, task);
          return { status: 201, body: { project } };
        }
      })
    );
    return true;
  }
  // Read the local binding even if its volume is offline. Resolving a project
  // for execution here would also initialize its workspace.
  const directory = /^\/api\/projects\/([^/]+)\/directory$/.exec(url.pathname);
  if (request.method === "GET" && directory) {
    const project = await ports.projectForId(decodeURIComponent(directory[1]));
    if (!project) throw new HttpError(404, "找不到项目");
    response.setHeader("cache-control", "no-store");
    sendJson(response, 200, { projectDirectory: project.projectDirectory });
    return true;
  }
  const projectMatch = url.pathname.match(/^\/api\/projects\/([^/]+)$/);
  if (request.method === "PATCH" && projectMatch) {
    const body = await readJsonBody(request);
    const projectId = decodeURIComponent(projectMatch[1]);
    sendCommandOutcome(
      response,
      await runCommand(ports.commands, {
        principalId: principal.principalId,
        operationId: body.operationId,
        command: "projects.update",
        // The target is part of the command: one operation id may not mean
        // "rename A" on one retry and "rename B" on the next.
        content: commandContent({ ...body, projectId }),
        apply: async () => ({
          status: 200,
          body: {
            project: await publishProject(
              ports.events,
              (await ports.updateProject(projectId, {
                projectName: body.projectName,
                projectDirectory: body.projectDirectory
              })) as { projectId: string }
            )
          }
        })
      })
    );
    return true;
  }
  // Archiving only takes the project off the list; its folder and conversations stay.
  const archiveMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/archive$/);
  if (request.method === "POST" && archiveMatch) {
    const archived = await ports.archiveProject(decodeURIComponent(archiveMatch[1]));
    // The conversations leave the catalog with it.
    for (const taskId of archived.taskIds) await ports.events?.taskDeleted(taskId);
    await ports.events?.projectDeleted(archived.projectId);
    sendJson(response, 200, { projectId: archived.projectId, archived: true });
    return true;
  }
  // Deleting removes the project's conversations and app data; its folder stays.
  if (request.method === "DELETE" && projectMatch) {
    const options = deletionOptions(request, url);
    const deleted = await ports.deleteProject(decodeURIComponent(projectMatch[1]), options);
    for (const taskId of deleted.taskIds) await ports.events?.taskDeleted(taskId);
    await ports.events?.projectDeleted(deleted.projectId);
    sendJson(response, 200, {
      projectId: deleted.projectId,
      deleted: true,
      ...(options.saved.length ? { savedDirect: options.saved } : {})
    });
    return true;
  }
  return false;
}
