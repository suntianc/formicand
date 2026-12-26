import type { ToolImage, ToolImageQuery } from "../kit/tool-image.js";
import { LocalSelectionError } from "../local-agents/selection.js";
import { RequestInputError } from "../kit/request-input-error.js";
import { MainMessageEditConflict } from "../runtime/main-message-edit.js";
import { type IncomingMessage, type ServerResponse } from "node:http";
import type { ModelLevels } from "../kit/model/model-levels.js";
import { HttpError, readJsonBody, localRequestUrl, responseSignal, sendJson } from "./http.js";
import { protocolInfo } from "./backend-protocol.js";
import type { CatalogEvents } from "./catalog-events.js";
import type { LocalAccess } from "./local-access.js";
import { handleSessionRequest } from "./session-routes.js";
import { type CommandRunner } from "./management-commands.js";
import { ProjectCatalogError } from "../workspace/project-catalog.js";
import {
  ProjectDataConflictError,
  ProjectDataError,
  ProjectDirectoryConflictError
} from "../domain/project-ledger.js";
import { handleProjectDataRequest, type LedgerProject } from "./project-data-routes.js";
import type { ProjectDataRuntime } from "../workspace/project-data-service.js";
import type { MainRunLauncher } from "./main-run-launch.js";
import type { MainCapacityService } from "./main-capacity-service.js";
import { handleMainCapacityRequest } from "./main-capacity-routes.js";
import { handleMainSessionRequest } from "./main-session-routes.js";
import { handleDevelopmentRequest } from "./project-development-routes.js";
import type { ProjectDevelopmentService } from "./project-development-service.js";
import type { createMainSessionService } from "./main-session-service.js";
import { MainRequestConflictError } from "../runtime/main-request-retry.js";
import { MainRequestSnapshotError } from "../storage/main-request-store.js";
import { InputStore } from "../workspace/input-store.js";
import { handleUploadRequest } from "./upload-routes.js";
import { handleBrowserSidebarRequest } from "./browser-sidebar-routes.js";
import { handleComputerRequest } from "./computer-routes.js";
import type { ComputerUse } from "../kit/computer/computer-use.js";

import type { createWebSearchSettings } from "./web-search-settings.js";
import type { createModelSettings } from "./model-settings.js";
import type { createDashboardRunService, RunServicePorts } from "./run-service.js";
import { ProjectCloneError, type ProjectCloneService } from "./project-clone-service.js";
import { handleSkillRequest } from "./skill-routes.js";
import type { SkillService } from "./skill-service.js";
import { handleMcpRequest } from "./mcp-routes.js";
import type { McpService } from "./mcp-service.js";
import { handleComposerRequest } from "./composer-routes.js";
import type { ProjectFileIndex } from "../workspace/project-file-index.js";
import { handleAgentRequest } from "./agent-routes.js";
import { handleMemoryRequest } from "./memory-routes.js";
import { handleHistoryRequest } from "./history-routes.js";
import { handleStorageSpaceRequest } from "./storage-space-routes.js";
import type { StorageSpace } from "./storage-space.js";
import type { HistoryService } from "./history-service.js";
import { handleLinkPreviewRequest } from "./link-preview-routes.js";
import type { LinkPreviewService } from "./link-preview-service.js";
import type { NodeResources } from "./node-resources.js";
import type { MemoryService } from "./memory-service.js";
import type { AgentService } from "./agent-service.js";
import type { ComposerService } from "./composer-service.js";
import { handleProjectCloneRequest } from "./project-clone-routes.js";
import { handleSubagentRequest } from "./subagent-routes.js";
import type { SubagentBackend } from "./subagent-backend.js";
import { isMissingTask, type createWorkspaceDirectory } from "./workspace-directory.js";

type WorkspaceDirectory = ReturnType<typeof createWorkspaceDirectory>;
type RunService = ReturnType<typeof createDashboardRunService>;

import { handleNodeRequest } from "./node-routes.js";
import { handleQueenLinkRequest, type QueenLink } from "./queen-link-routes.js";
import { handleSelfUpdateRequest, type SelfUpdate } from "./self-update-routes.js";
import type { NodeJobs } from "./node-jobs.js";
import { handleProjectCatalogRequest } from "./project-catalog-routes.js";
import { handleLocalProgramRequest } from "./local-program-routes.js";
import type { LocalPrograms } from "../local-agents/programs.js";
import { handleModelSettingsRequest } from "./model-settings-routes.js";
import { handleTaskConversationRequest } from "./task-conversation-routes.js";
import { handleTaskLifecycleRequest } from "./task-lifecycle-routes.js";
import { handleTaskFileRequest } from "./task-file-routes.js";

export interface DashboardRoutePorts {
  backendInfo(): { backendId: string; pid: number; startedAt: string };
  access: LocalAccess;
  /** Durable receipts for idempotent change commands; absent in partial handlers. */
  commands?: CommandRunner;
  /** Snapshot and resumable catalog events; absent in partial handlers. */
  events?: CatalogEvents;
  /** Shared project ledger; absent only in partial handlers that serve one router. */
  projectData?: ProjectDataRuntime;
  /** Persistent project Main sessions; absent only in partial handlers that serve one router. */
  mainSessions?: ReturnType<typeof createMainSessionService>;
  /** Requirement development records and their isolated Git checkouts. */
  developments?: ProjectDevelopmentService;
  /** Delegated work items and the processes that run them. */
  subagents?: SubagentBackend;
  /** Git clones behind the add-project dialog; absent in partial handlers. */
  projectClones?: ProjectCloneService;
  /** Skill settings; absent in partial handlers. */
  skills?: SkillService;
  mcp?: McpService;
  composer?: ComposerService;
  /** The listing of project files behind `@` and file-reference lookup. */
  projectFiles: ProjectFileIndex;
  agents?: AgentService;
  /** Main's memory and Settings → Memory; absent in partial handlers. */
  memories?: MemoryService;
  /** Absent in partial handlers. */
  storageSpace?: StorageSpace;
  history?: HistoryService;
  /** Icons and titles behind web links in messages; absent in partial handlers. */
  linkPreviews?: LinkPreviewService;
  /** This machine's CPU, memory and disk use, which Queen shows for each computer; absent in partial handlers. */
  nodeResources?: { read(): Promise<NodeResources> };
  /** Work a paired Queen sends this computer; absent in partial handlers. */
  nodeJobs?: NodeJobs;
  /** The server edition's link to Queen; absent when a desktop app keeps it. */
  queenLink?: QueenLink;
  selfUpdate?: SelfUpdate;
  mainCapacity?: MainCapacityService;
  uploads?: InputStore;
  computer: ComputerUse;
  computerHostRequest?: (input: unknown, signal?: AbortSignal) => Promise<unknown>;
  dashboardUrl: string;
  webSearchSettings: ReturnType<typeof createWebSearchSettings>;
  modelSettings: ReturnType<typeof createModelSettings>;
  localPrograms?: LocalPrograms;
  workspaceRoot(): string;
  globalTaskPayload: WorkspaceDirectory["globalTaskPayload"];
  locateTask: WorkspaceDirectory["locateTask"];
  withTaskProjectLock: WorkspaceDirectory["withTaskProjectLock"];
  taskListItem: WorkspaceDirectory["taskListItem"];
  projectForRoot: WorkspaceDirectory["projectForRoot"];
  projectForId: WorkspaceDirectory["projectForId"];
  listProjects: WorkspaceDirectory["listProjects"];
  availableModels(): Promise<Array<{ id: string } & ModelLevels>>;
  resolveWorkspacePath(value: unknown): Promise<string>;
  createProject: WorkspaceDirectory["createProject"];
  moveBrowserTask(taskId: string, projectId: string): ReturnType<WorkspaceDirectory["moveBrowserTask"]>;
  updateProject(
    projectId: string,
    input: { projectName?: unknown; projectDirectory?: unknown }
  ): Promise<unknown>;
  archiveProject(projectId: string): Promise<{ projectId: string; removedAt: string; taskIds: string[] }>;
  /** Delete a project and everything the app keeps for it; its folder stays. */
  deleteProject(
    projectId: string,
    deletion?: import("./direct-workspace-service.js").DirectDeletion
  ): Promise<{ projectId: string; taskIds: string[] }>;
  createProjectTask: WorkspaceDirectory["createProjectTask"];
  createTemporaryTask: WorkspaceDirectory["createTemporaryTask"];
  createTemporaryWorkspace: WorkspaceDirectory["createTemporaryWorkspace"];
  normalizeModel(value: unknown): string | undefined;
  runtimeValue(name: "FORMICAND_API_BASE" | "FORMICAND_API_KEY" | "FORMICAND_MODEL"): string | undefined;
  startMainRun: RunService["startMainRun"];
  pauseTask: RunService["pauseTask"];
  compactMainContext: RunService["compactMainContext"];
  stopTask: RunService["stopTask"];
  launchMainRun: MainRunLauncher;
  editMainMessage: RunService["editMainMessage"];
  forkConversation(
    sourceTaskId: string,
    input: {
      taskId: string;
      messageId: string;
      title?: string;
      goal?: string;
      dispatchedBy?: "queen";
      note?: string;
    }
  ): Promise<{ taskId: string }>;
  messageVersion(taskId: string, versionId: string): Promise<unknown>;
  /** Whether a Main turn is running right now, resident process or not. */
  mainTurnActive: RunService["taskTurnActive"];
  /** Whether any Main turn is running right now; a resting resident Main does not count. */
  anyTurnActive(): Promise<boolean>;
  cancelTask: RunService["cancelTask"];
  taskLifecycle: RunService["taskLifecycle"];
  queuedMessageAction: RunService["queuedMessageAction"];
  queueInterjection: RunService["queueInterjection"];
  interjectionTarget: RunService["interjectionTarget"];
  resumeHumanAnswers: RunService["resumeHumanAnswers"];
  taskDetails(
    taskId: string,
    window?: import("../runtime/conversation-page.js").HistoryWindow
  ): Promise<unknown>;
  toolCallImage(taskId: string, input: ToolImageQuery): Promise<ToolImage>;
  toolCallDetail(taskId: string, input: { callId: string; runId?: string }): Promise<unknown>;
  appendRunEvent: RunServicePorts["appendRunEvent"];
}

/** Requests the desktop host makes with its own credential, never from a page. */
const HOST_PATHS = ["/api/host/attachment-reference", "/api/host/computer", "/api/host/computer/connect"];

async function handleHostRequest(
  request: IncomingMessage,
  response: ServerResponse,
  ports: DashboardRoutePorts,
  desktopConnections: Set<ServerResponse>
): Promise<void> {
  if (request.method !== "POST") throw new HttpError(405, "method not allowed");
  if (
    request.headers.origin !== undefined ||
    request.headers["sec-fetch-site"] !== undefined ||
    request.headers.cookie !== undefined ||
    typeof request.headers["x-formicand-token"] !== "string" ||
    !request.headers["x-formicand-token"]
  )
    throw new HttpError(403, "需要本地连接凭据", "host_credential_required");
  const principal = ports.access.principalOf(request);
  const body = await readJsonBody(request, 16 * 1024);
  const identity = ports.backendInfo();
  if (
    body.backendId !== identity.backendId ||
    body.pid !== identity.pid ||
    body.startedAt !== identity.startedAt
  )
    throw new HttpError(409, "后端身份已改变，请重新连接", "backend_identity_changed");
  if (request.url === "/api/host/attachment-reference") {
    if (principal.kind !== "host") throw new HttpError(403, "仅限桌面宿主", "host_credential_required");
    if (!ports.uploads) throw new HttpError(404, "附件服务不可用");
    sendJson(response, 201, await ports.uploads.reference(body.path));
    return;
  }
  if (!ports.computerHostRequest) throw new HttpError(404, "窗口访问不可用");
  if (request.url === "/api/host/computer/connect") {
    if (principal.kind !== "host") throw new HttpError(403, "仅限桌面宿主", "host_credential_required");
    if (Object.keys(body).some((key) => !["backendId", "pid", "startedAt"].includes(key)))
      throw new HttpError(400, "无效的桌面连接");
    if (response.destroyed) return;
    desktopConnections.add(response);
    const heartbeat = setInterval(() => response.write("\n"), 30_000);
    response.once("close", () => {
      clearInterval(heartbeat);
      desktopConnections.delete(response);
      if (!desktopConnections.size) ports.computer.connect(false);
    });
    ports.computer.connect(true);
    response.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
    response.write("connected\n");
    return;
  }
  const input = body.input as { operation?: unknown } | undefined;
  const safe =
    input?.operation === "status" || input?.operation === "access" || input?.operation === "release-sessions";
  if (principal.kind !== "host" && !safe)
    throw new HttpError(403, "请在执行主机处理窗口访问权限", "host_credential_required");
  const result = await ports.computerHostRequest(body.input, responseSignal(response));
  if (!response.destroyed) sendJson(response, 200, { ...identity, result });
}

/**
 * The snapshot names the cursor it was taken at; the subscription replays from
 * that cursor, so a change made between the two is never lost.
 */
async function handleEventRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  events: CatalogEvents,
  backendId: string
): Promise<boolean> {
  if (request.method === "GET" && url.pathname === "/api/events/snapshot") {
    sendJson(response, 200, await events.snapshot());
    return true;
  }
  if (request.method === "GET" && url.pathname === "/api/events/stream") {
    const raw = url.searchParams.get("cursor");
    const after = raw === null || raw === "" ? Number.NaN : Number(raw);
    if (!Number.isInteger(after) || after < 0)
      throw new HttpError(
        400,
        "事件订阅需要快照给出的 cursor（非负整数）；先取 GET /api/events/snapshot",
        "cursor_required"
      );
    // Another set of data at the same address may well have come as far as this cursor.
    const from = url.searchParams.get("backend");
    if (from !== null && from !== backendId)
      throw new HttpError(409, "这个 cursor 属于另一个后端；请重新获取快照", "cursor_unknown");
    const admitted = await events.cursorState(after);
    if (!admitted.ok)
      throw new HttpError(
        409,
        admitted.code === "cursor_unknown"
          ? `cursor ${after} 不属于本次后端事件序列（当前 ${admitted.cursor}）；请重新获取快照`
          : `cursor ${after} 早于保留窗口（${admitted.earliest}–${admitted.cursor}）；请重新获取快照`,
        admitted.code
      );
    await events.subscribe(request, response, after);
    return true;
  }
  return false;
}

/** Say what went wrong as far as the caller may know, and log what it may not. */
function sendFailure(request: IncomingMessage, response: ServerResponse, error: unknown): void {
  if (response.destroyed) return;
  const known =
    error instanceof RequestInputError ||
    error instanceof MainMessageEditConflict ||
    error instanceof HttpError ||
    error instanceof ProjectCatalogError ||
    error instanceof ProjectCloneError ||
    error instanceof ProjectDataError ||
    error instanceof MainRequestConflictError ||
    error instanceof MainRequestSnapshotError;
  if ((!known || error.status >= 500) && !(error instanceof URIError)) {
    const kind = error instanceof Error ? error.name : typeof error;
    const code =
      error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
    console.error("[formicand] Dashboard request failed", { method: request.method, kind, code });
  }
  if (response.headersSent) response.destroy();
  else
    sendJson(response, known ? error.status : error instanceof URIError ? 400 : 500, {
      error:
        known && error.status < 500
          ? error.message
          : error instanceof URIError
            ? "请求地址编码无效"
            : error instanceof ProjectDataError && error.code === "storage_unavailable"
              ? "项目数据存储不可用，请检查共享服务或本地数据库"
              : "服务内部错误",
      ...(error instanceof LocalSelectionError ? { code: "local_program_unavailable" } : {}),
      ...(error instanceof HttpError && error.code ? { code: error.code } : {}),
      ...(error instanceof ProjectDataError && error.code ? { code: error.code } : {}),
      ...(error instanceof ProjectDirectoryConflictError && error.restoreProject
        ? { details: { restoreProject: error.restoreProject } }
        : {}),
      ...(error instanceof ProjectDataConflictError && error.currentRevision !== undefined
        ? { currentRevision: error.currentRevision }
        : {}),
      ...(error instanceof MainMessageEditConflict ||
      error instanceof MainRequestConflictError ||
      error instanceof MainRequestSnapshotError
        ? { code: error.code }
        : {})
    });
}

/** HTTP validation and response mapping; all durable work is delegated to services. */
export function createDashboardHandler(
  ports: DashboardRoutePorts
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const { dashboardUrl, globalTaskPayload, locateTask } = ports;
  /** A Task that no longer exists belongs to no project; other lookup failures reach the request. */
  const locateExistingTask = (taskId: string) =>
    locateTask(taskId).catch((error: unknown) => {
      if (isMissingTask(error)) return undefined;
      throw error;
    });
  const project = async (projectId: string): Promise<LedgerProject | undefined> => {
    const found = await ports.projectForId(projectId);
    return found
      ? {
          projectId: found.projectId,
          projectName: found.projectName,
          projectDirectory: found.projectDirectory
        }
      : undefined;
  };
  const taskProject = async (taskId: string) => {
    const location = await locateExistingTask(taskId);
    return location?.projectId ? project(location.projectId) : undefined;
  };
  const desktopConnections = new Set<ServerResponse>();
  return async (request, response) => {
    try {
      const url = localRequestUrl(request, dashboardUrl);
      if (HOST_PATHS.includes(request.url ?? "")) {
        await handleHostRequest(request, response, ports, desktopConnections);
        return;
      }
      if (!url.pathname.startsWith("/api/")) {
        sendJson(response, 404, { error: "not found" });
        return;
      }
      if (request.method === "OPTIONS") {
        response.writeHead(204);
        response.end();
        return;
      }
      const principal = ports.access.principalOf(request);
      // Identity read-only: a host uses it to confirm that the process it
      // recorded is the one answering here, never to learn configuration.
      if (request.method === "GET" && url.pathname === "/api/backend") {
        sendJson(response, 200, { ...ports.backendInfo(), protocol: protocolInfo() });
        return;
      }
      if (await handleSessionRequest(request, response, url, ports.access, ports.backendInfo, principal))
        return;
      // A command receipt is how a client reconciles after a lost response: ask
      // whether its command landed, then retry with the same operation id.
      const operationMatch = url.pathname.match(/^\/api\/operations\/([^/]+)$/);
      if (request.method === "GET" && operationMatch && ports.commands) {
        const receipt = await ports.commands.read(
          principal.principalId,
          decodeURIComponent(operationMatch[1])
        );
        if (!receipt)
          throw new HttpError(404, "找不到该 operationId 的结果；命令可能尚未执行", "operation_unknown");
        sendJson(response, 200, receipt);
        return;
      }
      // Bind desktop request epochs before any awaited router can cross a
      // stop/revoke/resume boundary while this request is still being admitted.
      if (await handleComputerRequest(request, response, url, ports.computer, locateTask)) return;
      if (
        ports.events &&
        (await handleEventRequest(request, response, url, ports.events, ports.backendInfo().backendId))
      )
        return;
      if (
        ports.projectData &&
        (await handleProjectDataRequest(request, response, url, {
          runtime: ports.projectData,
          backendId: ports.backendInfo().backendId,
          principal,
          project,
          taskProject
        }))
      )
        return;
      if (
        ports.subagents &&
        (await handleSubagentRequest(request, response, url, { backend: ports.subagents }))
      )
        return;
      if (
        ports.developments &&
        (await handleDevelopmentRequest(request, response, url, {
          service: ports.developments,
          backendId: ports.backendInfo().backendId,
          taskProject
        }))
      )
        return;
      if (ports.mainSessions && (await handleMainSessionRequest(request, response, url, ports.mainSessions)))
        return;
      if (ports.mainCapacity && (await handleMainCapacityRequest(request, response, url, ports.mainCapacity)))
        return;
      if (ports.uploads && (await handleUploadRequest(request, response, url, ports.uploads))) return;
      if (request.method === "GET" && url.pathname === "/api/tasks") {
        response.setHeader("cache-control", "no-store");
        sendJson(response, 200, {
          ...(await globalTaskPayload()),
          connectionProfileId: ports.modelSettings.status().activeProfileId,
          // The desktop host reads this before an update instead of opening every Task's detail.
          turnActive: await ports.anyTurnActive()
        });
        return;
      }
      if (await handleProjectCloneRequest(request, response, url, ports.projectClones)) return;
      if (await handleSkillRequest(request, response, url, ports.skills)) return;
      if (await handleMcpRequest(request, response, url, ports.mcp)) return;
      if (await handleComposerRequest(request, response, url, ports.composer)) return;
      if (await handleAgentRequest(request, response, url, ports)) return;
      if (await handleMemoryRequest(request, response, url, ports.memories)) return;
      if (await handleHistoryRequest(request, response, url, ports.history)) return;
      if (await handleStorageSpaceRequest(request, response, url, ports)) return;
      if (await handleLinkPreviewRequest(request, response, url, ports.linkPreviews)) return;
      if (await handleNodeRequest(request, response, url, ports)) return;
      if (await handleQueenLinkRequest(request, response, url, ports.queenLink, principal)) return;
      if (await handleSelfUpdateRequest(request, response, url, ports.selfUpdate, principal)) return;
      if (await handleBrowserSidebarRequest(request, response, url, ports, principal)) return;
      if (await handleProjectCatalogRequest(request, response, url, ports, principal)) return;
      if (await handleLocalProgramRequest(request, response, url, ports)) return;
      if (await handleModelSettingsRequest(request, response, url, ports)) return;
      if (await handleTaskConversationRequest(request, response, url, ports, principal)) return;
      if (await handleTaskFileRequest(request, response, url, ports)) return;
      await handleTaskLifecycleRequest(request, response, url, ports);
    } catch (error) {
      sendFailure(request, response, error);
    }
  };
}
