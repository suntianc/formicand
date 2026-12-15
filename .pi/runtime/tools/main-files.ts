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
import { checkoutWriteRefusal } from "../protected-call.ts";
import type { ProjectDevelopmentClient } from "../../../dist/src/runtime/project-development-client.js";
import { directOrigin } from "../../../dist/src/domain/project-development.js";
import { registerSearchTools } from "./file-search.ts";

import { DIRECTORY_MARKER as marker, type Checkout } from "../../../dist/src/runtime/session-work.js";
import { registerWorkContext } from "./work-context.ts";
interface Development {
  developmentId: string;
  status: string;
  workspace?: { workspaceId: string; directory: string; state: string };
}

export function createMainFiles(
  pi: ExtensionAPI,
  project: string,
  taskId: string,
  client?: ProjectDevelopmentClient
) {
  let current: Checkout | undefined;
  const work = registerWorkContext(pi, taskId, () => current);
  let merging = false;
  let unavailable = false;
  const recovery = "Direct 草稿尚未恢复。请用 direct 重新选择，或用同一需求的 create 接续移交。";
  const cwd = () => current?.directory ?? project;
  function select(next?: Checkout) {
    current = next;
    merging = unavailable = false;
    work.selected(current);
  }
  function active(record: Development) {
    const site = record.workspace;
    if (record.status === "active" && site?.state === "ready" && isAbsolute(site.directory))
      return {
        directory: site.directory,
        developmentId: record.developmentId,
        originDraftId: directOrigin(site.workspaceId)
      };
    return undefined;
  }
  function changed(action: unknown, result: Record<string, unknown>) {
    work.drafts(result);
    const record = result.development as Development | undefined;
    const direct = result.direct as Checkout | undefined;
    if (action === "direct" && direct && isAbsolute(direct.directory))
      select({ directory: direct.directory, draftId: direct.draftId ?? "original", title: direct.title });
    if (record) {
      const opened = active(record);
      if (["create", "resume", "promote_direct"].includes(String(action)) && opened)
        select({
          ...opened,
          ...(action === "promote_direct" && current?.draftId ? { originDraftId: current.draftId } : {})
        });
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
      const next = active(record);
      if (!next) select();
      else if (next.originDraftId !== current?.originDraftId || next.directory !== current?.directory)
        select(next);
    }
  }
  pi.on("session_start", async (_event, ctx) => {
    work.restore(ctx);
    current = undefined;
    unavailable = false;
    if (!client) return;
    const entry = ctx.sessionManager
      .getBranch()
      .findLast((e) => e.type === "custom" && e.customType === marker);
    const data =
      entry?.type === "custom" ? (entry.data as { taskId: string; current?: Checkout }) : undefined;
    current = data?.taskId === taskId ? data.current : undefined;
    if (!entry || (current && !current.developmentId)) {
      // Older sessions predate the selection marker. Resolve only this Task's own checkout.
      try {
        const draftId = current ? (current.draftId ?? "original") : undefined;
        const result = await client({ action: "context_handoff", directoryOnly: true, draftId });
        work.drafts(result);
        const directory = result.directory;
        if (typeof directory === "string" && isAbsolute(directory)) {
          const restored: Checkout = {
            directory,
            ...(typeof result.developmentId === "string" ? { developmentId: result.developmentId } : {}),
            ...(typeof result.developmentId === "string"
              ? {}
              : { draftId: typeof result.draftId === "string" ? result.draftId : "original" }),
            ...(typeof result.title === "string" ? { title: result.title } : {}),
            ...(typeof result.originDraftId === "string" ? { originDraftId: result.originDraftId } : {})
          };
          if (!current || restored.directory !== current.directory || restored.draftId !== current.draftId)
            select(restored);
          else current = restored;
        } else if (current || result.unavailable) {
          unavailable = true;
          ctx.ui.notify(recovery, "warning");
        }
      } catch (error) {
        unavailable = !!current;
        if ((error as { status?: number }).status !== 404)
          ctx.ui.notify(
            `无法恢复开发目录：${error instanceof Error ? error.message : String(error)}`,
            "warning"
          );
      }
    }
  });
  // Recheck the selected record on a resumed turn and while a merge can finish asynchronously.
  pi.on("before_agent_start", async () => {
    await refresh();
    await work.inspect(true);
  });
  pi.on("context_with_system", async () => {
    if (merging) await refresh();
  });

  // Pi resolves @, ~ and file URLs before it invokes these operations.
  const refuseWrite = (tool: string, input: unknown) =>
    current
      ? checkoutWriteRefusal(tool, input, current.directory, !current.developmentId, project)
      : undefined;
  async function writable(path: string) {
    const refusal = await refuseWrite("write", { path });
    if (refusal) throw new Error(refusal.reason);
  }
  async function save(path: string, content: string) {
    await writable(path);
    await writeFile(path, content, "utf8");
    if (current && containsFilePath(current.directory, path)) work.wrote();
  }
  function register<P extends TSchema, D, S>(tool: ToolDefinition<P, D, S>) {
    pi.registerTool({
      ...tool,
      execute(id, params, signal, update, ctx) {
        if (unavailable) throw new Error(recovery);
        return tool.execute(id, params, signal, update, { ...ctx, cwd: cwd() });
      }
    });
  }
  function registerTools() {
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
  }
  return {
    registerTools,
    cwd,
    refuseWrite,
    changed,
    focus: work.focus,
    context: () => (unavailable ? recovery : work.context()),
    unavailable: () => unavailable,
    workId: work.workId,
    draftId: () => current?.draftId,
    draftStatus: work.draftStatus,
    takeEdit: work.takeEdit,
    phase: () => current && (current.developmentId ? "project_development" : "project_preview")
  };
}
