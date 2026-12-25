import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, readJsonBody, sendJson } from "./http.js";
import type { LocalPrincipal } from "./local-access.js";
import { ledgerBindingChange, ledgerBindingTargets } from "../domain/project-ledger.js";
import {
  boardActorId,
  type BoardActionContext,
  type BoardTransitionAction
} from "../domain/project-board.js";
import type { ProjectDataGateway, ProjectDataRuntime } from "../workspace/project-data-service.js";
import { requirementContext } from "./requirement-context.js";

export interface LedgerProject {
  projectId: string;
  projectName: string;
  projectDirectory: string;
}

export interface ProjectDataRoutePorts {
  /** Opened once at service start; every ledger request uses this one service. */
  runtime: ProjectDataRuntime;
  /** The serving backend's identity, so each backend keeps its own directory binding. */
  backendId: string;
  /** The admitted caller; board ownership derives from it, never from the request body. */
  principal: LocalPrincipal;
  /** Resolve a project from the local catalog; a path from a request is never used. */
  project(projectId: string): Promise<LedgerProject | undefined>;
  /**
   * The project a Task belongs to, for the current-project tool boundary.
   * Undefined when the Task or its project no longer exists; a failed read rejects.
   */
  taskProject(taskId: string): Promise<LedgerProject | undefined>;
}

const BACKEND_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,200}$/;
const BOARD_ACTIONS: readonly BoardTransitionAction[] = ["pause", "release", "cancel"];

async function bindProject(
  service: ProjectDataGateway,
  project: LedgerProject,
  backendId: string
): Promise<void> {
  await service.ensureProject({
    projectId: project.projectId,
    projectName: project.projectName,
    projectDirectory: project.projectDirectory,
    backendId
  });
}

function declaredBackend(request: IncomingMessage, fallback: string): string | undefined {
  const value = request.headers["x-formicand-backend-id"];
  if (value === undefined) return undefined;
  const text = typeof value === "string" ? value : "";
  if (!BACKEND_ID.test(text)) throw new HttpError(400, "后端身份格式不合法", "invalid_backend_id");
  return text || fallback;
}

/**
 * Board ownership comes from the admitted principal. A remote backend is
 * already authenticated by its own session; it declares its local actor, which
 * is namespaced so one backend's host cannot look like another's.
 */
function boardContext(
  request: IncomingMessage,
  ports: ProjectDataRoutePorts,
  backendId: string
): BoardActionContext {
  const declared = request.headers["x-formicand-actor"];
  if (declared !== undefined) {
    if (typeof declared !== "string" || declared === "host")
      throw new HttpError(403, "远程后端不能声明本机用户身份", "board_actor_denied");
    return { backendId, actor: { id: boardActorId(declared), host: false } };
  }
  return ports.principal.kind === "host"
    ? { backendId, actor: { id: "host", host: true } }
    : { backendId, actor: { id: `session:${ports.principal.sessionId}`, host: false } };
}

function boardHandlerFor(
  body: Record<string, unknown>,
  project: LedgerProject,
  backendId: string,
  taskId?: string
): unknown {
  const input = body.handler;
  if (input === undefined && taskId) return { backendId, projectId: project.projectId, taskId };
  if (input === undefined) return undefined;
  const handler = input as Record<string, unknown>;
  if (handler.backendId !== backendId)
    throw new HttpError(403, "处理者属于另一后端", "board_handler_mismatch");
  if (handler.projectId !== project.projectId)
    throw new HttpError(409, "处理者与看板需求不属于同一项目", "board_project_mismatch");
  if (taskId !== undefined && handler.taskId !== taskId)
    throw new HttpError(403, "处理者与当前会话不一致", "board_handler_mismatch");
  return handler;
}

/** What the shared store is, which projects it holds and which directory each backend bound. */
async function handleSharedDataRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  ports: ProjectDataRoutePorts
): Promise<boolean> {
  if (url.pathname === "/api/project-data") {
    if (request.method !== "GET") throw new HttpError(405, "method not allowed");
    const service = await ports.runtime.service();
    sendJson(response, 200, service.description);
    return true;
  }
  if (url.pathname === "/api/project-data/projects") {
    if (request.method !== "GET") throw new HttpError(405, "method not allowed");
    const service = await ports.runtime.service();
    sendJson(response, 200, { projects: await service.projects() });
    return true;
  }
  if (url.pathname === "/api/project-data/bindings/check") {
    if (request.method !== "POST") throw new HttpError(405, "method not allowed");
    const body = await readJsonBody(request);
    const backendId = declaredBackend(request, ports.backendId) ?? ports.backendId;
    const service = await ports.runtime.service();
    sendJson(response, 200, {
      checks: await service.checkBindings(backendId, ledgerBindingTargets(body.targets))
    });
    return true;
  }
  if (url.pathname === "/api/project-data/bindings") {
    if (request.method !== "POST" && request.method !== "DELETE")
      throw new HttpError(405, "method not allowed");
    const service = await ports.runtime.service();
    const body = await readJsonBody(request);
    const declared = declaredBackend(request, ports.backendId);
    const backendId = declared ?? ports.backendId;
    if (request.method === "DELETE") {
      // Only a remote backend lets go over HTTP; this backend releases its own
      // binding in process, when the project itself is deleted.
      if (!declared || declared === ports.backendId)
        throw new HttpError(400, "解除绑定需要声明远端后端身份", "backend_required");
      sendJson(response, 200, await service.releaseProject(body.projectId, declared));
      return true;
    }
    const project = await service.ensureProject(
      {
        projectId: body.projectId,
        projectName: body.projectName,
        projectDirectory: body.projectDirectory,
        bindingChange: ledgerBindingChange(body.bindingChange),
        backendId
      },
      { bindingOnly: true }
    );
    sendJson(response, 200, { project });
    return true;
  }
  return false;
}

/**
 * The ledger and board HTTP surface.
 *
 * Two shapes reach the same service: the UI names a project, while the Main
 * tool names only its own Task and therefore cannot address another project.
 * A scoped Task header on the project shape is checked too, so a tool that
 * crafts another project's URL is refused instead of trusted. A remote backend
 * authenticates once and declares its stable backend id; it binds its own local
 * directory, which the authority stores apart from every execution path.
 */
export async function handleProjectDataRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  ports: ProjectDataRoutePorts
): Promise<boolean> {
  if (await handleSharedDataRequest(request, response, url, ports)) return true;
  const projectMatch = url.pathname.match(
    /^\/api\/projects\/([^/]+)\/(ledger|board|main-sessions)(?:\/([^/]+))?$/
  );
  const taskMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/(ledger|board)$/);
  if (!projectMatch && !taskMatch) return false;
  const declared = declaredBackend(request, ports.backendId);
  // The project's local session view resolves this backend's own catalog and
  // local execution facts; only an authenticated secondary backend uses the
  // shared business surface here.
  if (projectMatch?.[2] === "main-sessions" && !declared) return false;
  const service = await ports.runtime.service();
  response.setHeader("cache-control", "no-store");
  const backendId = declared ?? ports.backendId;
  let project: LedgerProject;
  let scopedTaskId: string | undefined;
  if (projectMatch) {
    project = await resolveProject(projectMatch[1], request, ports, declared);
  } else {
    const taskId = decodeURIComponent(taskMatch![1]);
    const resolved = await ports.taskProject(taskId);
    if (!resolved) throw new HttpError(404, "会话不属于任何项目", "project_unbound");
    project = resolved;
    scopedTaskId = taskId;
  }
  if (!declared) await bindProject(service, project, ports.backendId);
  const kind = (projectMatch?.[2] ?? taskMatch?.[2]) as "ledger" | "board" | "main-sessions";
  const itemId = projectMatch?.[3] === undefined ? undefined : decodeURIComponent(projectMatch[3]);

  const ask = { request, response, url, ports, service, project, backendId, itemId };
  if (kind === "main-sessions") return answerMainSessions(ask);
  if (kind === "board") return answerBoard(ask, declared, scopedTaskId);
  return answerLedger(ask);
}

interface ProjectAsk {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  ports: ProjectDataRoutePorts;
  service: ProjectDataGateway;
  project: LedgerProject;
  backendId: string;
  /** The session, board entry or requirement the path names. */
  itemId: string | undefined;
}

/**
 * Shared session metadata for a secondary backend. The Task it names and the Pi
 * history stay on the backend that owns it, so this surface only records
 * identity; it never starts or cancels a process.
 */
async function answerMainSessions({
  request,
  response,
  service,
  project,
  backendId,
  itemId
}: ProjectAsk): Promise<true> {
  if (request.method === "GET") {
    if (itemId !== undefined)
      return reply(response, 200, {
        record: await service.getMainSession(project.projectId, itemId)
      });
    return reply(response, 200, {
      projectId: project.projectId,
      records: await service.listMainSessions(project.projectId)
    });
  }
  if (request.method !== "POST") throw new HttpError(405, "method not allowed");
  const body = await readJsonBody(request);
  switch (body.action) {
    case "create":
      return reply(response, 201, {
        record: await service.createMainSession(project.projectId, {
          title: body.title,
          entryKind: body.entryKind,
          kind: body.kind,
          // The admitted backend owns the Task container; never a body field.
          backendId,
          taskId: body.taskId,
          requirementId: body.requirementId
        })
      });
    case "discard":
      return reply(response, 200, {
        discarded: await service.discardMainSession(project.projectId, backendId, body.taskId)
      });
    case "adopt":
      return reply(response, 200, {
        adopted: await service.adoptMainSessionTasks(
          project.projectId,
          backendId,
          Array.isArray(body.tasks) ? (body.tasks as Array<{ taskId: string }>) : []
        )
      });
    case "find_by_task": {
      const record = await service.findMainSessionByTask(project.projectId, backendId, body.taskId);
      if (!record) throw new HttpError(404, "找不到该 Maestro 会话", "not_found");
      return reply(response, 200, { record });
    }
    case "set_requirement": {
      const record = await service.getMainSession(project.projectId, body.sessionId);
      assertSessionOwner(record, backendId);
      return reply(response, 200, {
        record: await service.setMainSessionRequirement(project.projectId, body.sessionId, body.requirementId)
      });
    }
    case "record_run": {
      const record = await service.getMainSession(project.projectId, body.sessionId);
      assertSessionOwner(record, backendId);
      if (record.session.taskId !== body.taskId)
        throw new HttpError(409, "运行不属于该会话的历史容器", "session_task_mismatch");
      return reply(response, 200, {
        run: await service.recordMainSessionRun(project.projectId, body.sessionId, {
          runId: body.runId,
          taskId: body.taskId,
          requirementId: body.requirementId,
          state: body.state
        })
      });
    }
    case "settle_run": {
      // Settling is optional by contract: a Run from before sessions existed,
      // or one that already settled, simply has nothing to update.
      const record = await service.findMainSessionByTask(project.projectId, backendId, body.taskId);
      return reply(response, 200, {
        settled: record
          ? await service.settleMainSessionRun(project.projectId, body.taskId, body.runId, body.state)
          : 0
      });
    }
    default:
      throw new HttpError(400, "未知的 Maestro 会话操作");
  }
}

async function answerBoard(
  { request, response, ports, service, project, backendId, itemId }: ProjectAsk,
  declared: string | undefined,
  scopedTaskId: string | undefined
): Promise<true> {
  if (request.method === "GET") {
    if (itemId !== undefined) {
      const entry = await service.boardEntry(project.projectId, itemId);
      return reply(response, 200, {
        entry,
        events: await service.boardEvents(project.projectId, itemId)
      });
    }
    return reply(response, 200, {
      projectId: project.projectId,
      entries: await service.boardEntries(project.projectId)
    });
  }
  if (request.method !== "POST") throw new HttpError(405, "method not allowed");
  const body = await readJsonBody(request);
  const context = boardContext(request, ports, backendId);
  if (body.action === "publish")
    return reply(response, 201, {
      entry: await service.publishBoardEntry(project.projectId, body, context)
    });
  if (body.action === "claim") {
    if (scopedTaskId === undefined && !declared && body.handler !== undefined) {
      const handler = body.handler as Record<string, unknown>;
      const bound = await ports.taskProject(String(handler.taskId ?? ""));
      if (!bound || bound.projectId !== project.projectId)
        throw new HttpError(403, "认领者会话不属于当前项目", "board_handler_mismatch");
    }
    const handler = boardHandlerFor(body, project, backendId, scopedTaskId);
    return reply(response, 200, {
      entry: await service.boardAction(
        project.projectId,
        body.boardId,
        "claim",
        { ...body, handler },
        context
      )
    });
  }
  if (typeof body.action === "string" && BOARD_ACTIONS.includes(body.action as BoardTransitionAction))
    return reply(response, 200, {
      entry: await service.boardAction(
        project.projectId,
        body.boardId,
        body.action as BoardTransitionAction,
        body,
        context
      )
    });
  throw new HttpError(400, "未知的看板操作");
}

async function answerLedger({ request, response, url, service, project, itemId }: ProjectAsk): Promise<true> {
  if (request.method === "GET") {
    if (itemId !== undefined)
      return reply(response, 200, {
        requirement: await service.getRequirement(project.projectId, itemId)
      });
    const limit = url.searchParams.get("limit");
    const after = url.searchParams.get("after");
    return reply(response, 200, {
      projectId: project.projectId,
      requirements: await service.queryRequirements(project.projectId, {
        text: url.searchParams.get("q") ?? undefined,
        status: url.searchParams.get("status") ?? undefined,
        limit: limit === null || limit === "" ? undefined : Number(limit),
        ...(after === null ? {} : { after })
      })
    });
  }
  if (request.method !== "POST") throw new HttpError(405, "method not allowed");
  const body = await readJsonBody(request);
  const requirementId = typeof body.requirementId === "string" ? body.requirementId : undefined;
  switch (body.action) {
    case "query":
      return reply(response, 200, {
        projectId: project.projectId,
        requirements: await service.queryRequirements(project.projectId, {
          text: body.q,
          status: body.status,
          limit: body.limit,
          ...(body.after === undefined ? {} : { after: body.after })
        })
      });
    case "lookup":
      return reply(response, 200, {
        lookup: await service.lookupRequirements(project.projectId, body.request, body.paths)
      });
    case "count_since_tidy":
      return reply(response, 200, { merged: await service.mergedSinceTidy(project.projectId) });
    case "tidy":
      return reply(response, 200, { tidy: await service.tidyLedger(project.projectId) });
    case "finish_tidy":
      return reply(
        response,
        200,
        await service.finishLedgerTidy(project.projectId, body.documents, body.readAt)
      );
    case "merge_requirements":
      return reply(response, 200, {
        requirement: await service.mergeRequirements(project.projectId, {
          from: body.from,
          into: body.into,
          expectedRevision: body.expectedRevision,
          fromRevision: body.fromRevision,
          summary: body.summary,
          taskId: body.taskId
        })
      });
    case "context":
      if (!requirementId) throw new HttpError(400, "context 需要 requirementId");
      return reply(response, 200, {
        context: await requirementContext(service, project.projectId, project.projectDirectory, requirementId)
      });
    case "get":
      if (!requirementId) throw new HttpError(400, "get 需要 requirementId");
      return reply(response, 200, {
        requirement: await service.getRequirement(project.projectId, requirementId)
      });
    case "create":
      return reply(response, 201, {
        requirement: await service.createRequirement(project.projectId, {
          title: body.title,
          description: body.description,
          summary: body.summary,
          aliases: body.aliases,
          source: body.source,
          references: body.references
        })
      });
    case "update":
      if (!requirementId) throw new HttpError(400, "update 需要 requirementId");
      return reply(response, 200, {
        requirement: await service.updateRequirement(project.projectId, requirementId, {
          expectedRevision: body.expectedRevision,
          title: body.title,
          description: body.description,
          summary: body.summary,
          aliases: body.aliases,
          history: body.history,
          status: body.status,
          note: body.note,
          taskId: body.taskId
        })
      });
    default:
      throw new HttpError(400, "未知的台账操作");
  }
}

async function resolveProject(
  encodedProjectId: string,
  request: IncomingMessage,
  ports: ProjectDataRoutePorts,
  declared: string | undefined
): Promise<LedgerProject> {
  const projectId = decodeURIComponent(encodedProjectId);
  if (declared) {
    // A secondary backend names the shared project; its local directory was
    // bound through the bindings route, so the authority never resolves it
    // through its own catalog and never uses a remote path as execution root.
    return { projectId, projectName: projectId, projectDirectory: "" };
  }
  const scopedTask = request.headers["x-formicand-task-id"];
  if (scopedTask !== undefined) {
    const taskId = typeof scopedTask === "string" ? scopedTask : "";
    const bound = taskId ? await ports.taskProject(taskId) : undefined;
    if (!bound || bound.projectId !== projectId)
      throw new HttpError(403, "台账工具只能访问当前会话所属项目", "project_scope_denied");
  }
  const resolved = await ports.project(projectId);
  if (!resolved) throw new HttpError(404, "项目不存在");
  return resolved;
}

/** A session's Run belongs to the backend that holds its history. */
function assertSessionOwner(record: { session: { backendId: string } }, backendId: string): void {
  if (record.session.backendId !== backendId)
    throw new HttpError(403, "该会话由另一后端执行，不能在此记录", "session_backend_mismatch");
}

function reply(response: ServerResponse, status: number, body: unknown): true {
  sendJson(response, status, body);
  return true;
}
