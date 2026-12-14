import type { IncomingMessage, ServerResponse } from "node:http";
import { resolveTaskArtifact } from "../workspace/artifact-store.js";
import { pathParts, UnsafePath } from "../workspace/contained-path.js";
import type { ProjectFileIndex } from "../workspace/project-file-index.js";
import {
  localAbsolutePath,
  ProjectFileMissing,
  projectFileVersion,
  projectReference,
  resolveProjectFile
} from "../workspace/project-files.js";
import { serveFile } from "./file-response.js";
import { HttpError, sendJson } from "./http.js";
import type { TaskLocation } from "./workspace-directory.js";

/** Most candidates one file reference offers. */
const REFERENCE_MATCHES = 20;

const TASK_FILE_PATH =
  /^\/api\/tasks\/([^/]+)\/(artifact|project-files|project-file|project-file\/resolve|file-location)$/;

export interface TaskFilePorts {
  locateTask(taskId: string): Promise<TaskLocation>;
  projectFiles: ProjectFileIndex;
}

function requestedPath(url: URL): string {
  const path = url.searchParams.get("path") ?? "";
  if (!path || path.length > 4096) throw new HttpError(400, "文件路径不合法");
  return path;
}

async function artifactFile(location: TaskLocation, taskId: string, relativePath: string) {
  try {
    return await resolveTaskArtifact({ workspaceRoot: location.workspaceRoot, taskId, relativePath });
  } catch (error) {
    if (error instanceof UnsafePath || (error instanceof Error && "code" in error && error.code === "ENOENT"))
      throw new HttpError(400, "产出物路径无效或文件不存在");
    throw error;
  }
}
async function projectFile(location: TaskLocation, path: string) {
  try {
    return await resolveProjectFile(location.projectDirectory, path);
  } catch (error) {
    if (error instanceof UnsafePath) throw new HttpError(400, "文件路径无效");
    if (error instanceof ProjectFileMissing) throw new HttpError(404, error.message, "file_missing");
    if (["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? ""))
      throw new HttpError(403, `没有权限读取这个文件：${path}`, "file_forbidden");
    throw error;
  }
}

/**
 * The files one session can preview: its published artifacts, the files of
 * its project folder (a session without a project reads its own temporary
 * folder), and any regular file on this machine named by its absolute path.
 * Artifact and project paths are resolved and contained by their source.
 */
export async function handleTaskFileRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  ports: TaskFilePorts
): Promise<boolean> {
  const match = url.pathname.match(TASK_FILE_PATH);
  if (!match || request.method !== "GET") return false;
  const taskId = decodeURIComponent(match[1]);
  const location = await ports.locateTask(taskId);
  const route = match[2];
  if (route === "artifact") {
    const relativePath = url.searchParams.get("path") ?? "";
    const { absolutePath, stat, artifact } = await artifactFile(location, taskId, relativePath);
    await serveFile(request, response, url, {
      absolutePath,
      stat,
      path: relativePath,
      ...(artifact.mimeType ? { mimeType: artifact.mimeType } : {}),
      version: artifact.sha256,
      endpoint: `/api/tasks/${encodeURIComponent(taskId)}/artifact?path=${encodeURIComponent(relativePath)}`
    });
    return true;
  }
  if (route === "project-files") {
    const folder = url.searchParams.get("folder") ?? "";
    const query = url.searchParams.get("q") ?? "";
    const offset = url.searchParams.get("offset") ?? "0";
    if (folder.length > 4096 || query.length > 512 || !/^\d{1,6}$/.test(offset))
      throw new HttpError(400, "项目文件查询不合法");
    try {
      if (folder && pathParts(folder).includes(".git")) throw new UnsafePath();
    } catch (error) {
      if (error instanceof UnsafePath) throw new HttpError(400, "项目文件路径无效");
      throw error;
    }
    const page = await ports.projectFiles.browse(location.projectDirectory, folder, query, Number(offset));
    sendJson(response, 200, page);
    return true;
  }
  if (route === "project-file") {
    const path = requestedPath(url);
    const { absolutePath, stat } = await projectFile(location, path);
    await serveFile(request, response, url, {
      absolutePath,
      stat,
      path,
      version: projectFileVersion(stat),
      endpoint: `/api/tasks/${encodeURIComponent(taskId)}/project-file?path=${encodeURIComponent(path)}`
    });
    return true;
  }
  if (route === "project-file/resolve") {
    const reference = await projectReference(location.projectDirectory, requestedPath(url));
    if (!reference) {
      sendJson(response, 200, { matches: [] });
      return true;
    }
    try {
      await projectFile(location, reference);
      sendJson(response, 200, { matches: [reference] });
      return true;
    } catch (error) {
      // A shortened path or a bare name is looked up in the project's listing;
      // a full path that names no file (or a folder) names no other file either.
      if (!(error instanceof HttpError)) throw error;
      if (localAbsolutePath(reference) && [400, 404].includes(error.status)) {
        sendJson(response, 200, { matches: [] });
        return true;
      }
      if (error.status !== 404) throw error;
    }
    sendJson(response, 200, {
      matches: await ports.projectFiles.candidates(location.projectDirectory, reference, REFERENCE_MATCHES)
    });
    return true;
  }
  const source = url.searchParams.get("source");
  const path = requestedPath(url);
  if (source === "artifact") {
    const { absolutePath } = await artifactFile(location, taskId, path);
    sendJson(response, 200, { absolutePath });
    return true;
  }
  if (source === "project") {
    sendJson(response, 200, { absolutePath: (await projectFile(location, path)).absolutePath });
    return true;
  }
  throw new HttpError(400, "文件来源不合法");
}
