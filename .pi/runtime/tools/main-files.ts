import {
  createBashToolDefinition,
  createEditToolDefinition,
  createLsToolDefinition,
  createPowerShellToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ExtensionAPI,
  type ToolDefinition
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { access, constants, mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { shellTools } from "../../../dist/src/kit/shell-tools.js";
import { containsFilePath } from "../../../dist/src/kit/file-path.js";
import { resolveFileTarget } from "../../../dist/src/tools/file-path.js";
import type { ProjectDevelopmentClient } from "../../../dist/src/runtime/project-development-client.js";
import { registerSearchTools } from "./file-search.ts";

interface Checkout {
  directory: string;
  developmentId?: string;
}
interface Development {
  developmentId: string;
  status: string;
  workspace?: { directory: string; state: string };
}

export function registerMainFiles(
  pi: ExtensionAPI,
  project: string,
  taskId: string,
  client?: ProjectDevelopmentClient
) {
  const marker = "formicand-working-directory";
  let current: Checkout | undefined;
  let merging = false;
  const cwd = () => current?.directory ?? project;
  function select(next?: Checkout) {
    current = next;
    merging = false;
    pi.appendEntry(marker, { taskId, current });
  }
  function active(record: Development) {
    const site = record.workspace;
    if (record.status === "active" && site?.state === "ready" && isAbsolute(site.directory))
      return { directory: site.directory, developmentId: record.developmentId };
    return undefined;
  }
  function changed(action: unknown, result: Record<string, unknown>) {
    const record = result.development as Development | undefined;
    const direct = result.direct as Checkout | undefined;
    if (action === "direct" && direct && isAbsolute(direct.directory))
      select({ directory: direct.directory });
    if (record) {
      const opened = active(record);
      if (["create", "resume", "promote_direct"].includes(String(action)) && opened) select(opened);
      else if (record.developmentId === current?.developmentId && record.status !== "active") select();
    }
    const merge = result.merge as { developmentId: string; state: string } | undefined;
    if (merge?.state === "merged" && merge.developmentId === current?.developmentId) select();
    else if (current?.developmentId && (action === "request_merge" || action === "apply_merge"))
      merging = true;
  }
  async function refresh() {
    const developmentId = current?.developmentId;
    if (!client || !developmentId) return;
    const result = await client({ action: "get", developmentId });
    const record = result.development as Development | undefined;
    if (record && record.developmentId === developmentId) {
      current = active(record);
      if (!current) merging = false;
    }
  }
  pi.on("session_start", async (_event, ctx) => {
    if (!client) return;
    const entry = ctx.sessionManager
      .getBranch()
      .findLast((e) => e.type === "custom" && e.customType === marker);
    const data =
      entry?.type === "custom" ? (entry.data as { taskId: string; current?: Checkout }) : undefined;
    current = data?.taskId === taskId ? data.current : undefined;
    if (!entry) {
      // Older sessions predate the selection marker. Resolve only this Task's own checkout.
      try {
        const result = await client({ action: "context_handoff", directoryOnly: true });
        const directory = result.directory;
        if (typeof directory === "string" && isAbsolute(directory))
          current = {
            directory,
            ...(typeof result.developmentId === "string" ? { developmentId: result.developmentId } : {})
          };
      } catch (error) {
        if ((error as { status?: number }).status !== 404)
          ctx.ui.notify(
            `无法恢复开发目录：${error instanceof Error ? error.message : String(error)}`,
            "warning"
          );
      }
    }
  });
  // Recheck the selected record on a resumed turn and while a merge can finish asynchronously.
  pi.on("before_agent_start", refresh);
  pi.on("context_with_system", async () => {
    if (merging) await refresh();
  });

  // Pi resolves @, ~ and file URLs before it invokes these operations.
  async function writable(path: string) {
    if (!current) return;
    if (
      containsFilePath(project, path) ||
      containsFilePath(await resolveFileTarget(project), await resolveFileTarget(path))
    )
      throw new Error(`开发副本已打开，请在 ${cwd()} 中修改文件。原项目目录只读。`);
  }
  async function save(path: string, content: string) {
    await writable(path);
    await writeFile(path, content, "utf8");
  }
  function register<P extends TSchema, D, S>(tool: ToolDefinition<P, D, S>) {
    pi.registerTool({
      ...tool,
      execute(id, params, signal, update, ctx) {
        return tool.execute(id, params, signal, update, { ...ctx, cwd: cwd() });
      }
    });
  }
  register(createReadToolDefinition(project));
  register(createLsToolDefinition(project));
  register(createBashToolDefinition(project));
  if (shellTools(["bash"]).includes("powershell")) register(createPowerShellToolDefinition(project));
  register(
    createEditToolDefinition(project, {
      operations: {
        async access(path) {
          await writable(path);
          await access(path, constants.R_OK | constants.W_OK);
        },
        readFile: (path) => readFile(path),
        writeFile: save
      }
    })
  );
  register(
    createWriteToolDefinition(project, {
      operations: {
        async mkdir(path) {
          await writable(path);
          await mkdir(path, { recursive: true });
        },
        writeFile: save
      }
    })
  );
  registerSearchTools(pi, project, cwd);
  return {
    cwd,
    changed,
    phase: () => current && (current.developmentId ? "project_development" : "project_preview")
  };
}
