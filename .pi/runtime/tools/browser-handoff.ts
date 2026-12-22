import { handoffCalls } from "../../../dist/src/kit/browser/handoff-calls.js";
import { handoffSchema } from "../../../dist/src/kit/browser/handoff-schema.js";
import { handoffText } from "../../../dist/src/kit/browser/observation-format.js";
import { handoffDescription, handoffFeedback } from "../../../dist/src/kit/browser/browser-observation.js";
import { basename, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { windowsBrowserHandoffHome } from "../../../dist/src/kit/browser/handoff-locations.js";
import { mainSessionTitleFromGoal } from "../../../dist/src/domain/main-session.js";
import { BrowserHandoff, handoffCommand } from "../../../dist/src/kit/browser/windows-browser-handoff.js";
import { LocalWorkspaceStore, TaskNotFound } from "../../../dist/src/workspace/workspace-store.js";
import type { FormicandToolContext } from "../extension.ts";
import { errorMessage, type RuntimeToolResult } from "../helpers.ts";
import { createVisualFeedback } from "./visual-feedback.ts";

export function registerBrowserHandoff(pi: ExtensionAPI, context: FormicandToolContext) {
  const home = windowsBrowserHandoffHome();
  if (!home) return;
  const visual = createVisualFeedback(context.taskWorkspace);
  let receiver: Promise<BrowserHandoff> | undefined;
  async function currentLabel() {
    const task = await new LocalWorkspaceStore(context.workspaceRoot)
      .readTask(context.taskId)
      .catch((error: unknown) => {
        if (error instanceof TaskNotFound) return undefined;
        throw error;
      });
    const title = mainSessionTitleFromGoal(
      task?.title || task?.goal,
      basename(context.projectDirectory || context.taskWorkspace)
    );
    return title + " · " + context.taskId.replace(/^task-/, "").slice(0, 18);
  }
  const get = () =>
    (receiver ??= (async () => {
      const service = new BrowserHandoff(
        join(home, "sessions"),
        await currentLabel(),
        context.taskWorkspace,
        { task: context.taskWorkspace, roots: [context.taskWorkspace, context.projectDirectory] }
      );
      await service.start();
      return service;
    })().catch((error: unknown) => {
      receiver = undefined;
      throw error;
    }));
  let backendIdentity: string | undefined;
  async function identity() {
    const base = process.env.FORMICAND_DASHBOARD_URL;
    if (!base) return "local-cli";
    const res = await fetch(new URL("/api/backend", base), {
      redirect: "error",
      signal: AbortSignal.timeout(2000),
      headers: process.env.FORMICAND_API_TOKEN ? { "x-formicand-token": process.env.FORMICAND_API_TOKEN } : {}
    });
    if (!res.ok) throw new Error("无法验证当前后端，请重新连接");
    const info = z
      .object({ backendId: z.string(), pid: z.number(), startedAt: z.string() })
      .parse(await res.json());
    return JSON.stringify(info);
  }
  async function validatedReceiver() {
    let current: string;
    try {
      current = await identity();
    } catch (error) {
      await reset();
      backendIdentity = undefined;
      throw error;
    }
    if (backendIdentity !== undefined && backendIdentity !== current) await reset();
    backendIdentity = current;
    // The extension stops the released receiver. Publish a fresh one only on the next browser use.
    const previous = receiver;
    if (previous && (await previous).connectionLost && previous === receiver) await reset();
    return get();
  }
  const reset = async () => {
    const old = receiver;
    receiver = undefined;
    await (await old)?.close();
  };
  pi.on("session_start", async (event) => {
    if (event.reason !== "startup") await reset();
  });
  pi.on("session_shutdown", reset);
  const call = handoffCalls();
  pi.registerTool({
    name: "browser_handoff",
    label: "会话浏览器标签页",
    description: handoffDescription({ windows: true, scripts: true }),
    parameters: handoffSchema(handoffCommand),
    async execute(id, params, signal, _onUpdate, ctx): Promise<RuntimeToolResult> {
      try {
        const parsed = handoffCommand.parse(params);
        const supportsImages = ctx.model?.input.includes("image") ?? context.supportsImages;
        if (!supportsImages && ["screenshot", "click_at", "drag"].includes(parsed.operation))
          throw Error("当前模型不支持图像输入；请用 observe 返回的控件操作");
        const command =
          parsed.operation === "upload"
            ? { ...parsed, paths: parsed.paths.map((path) => resolve(ctx.cwd, path)) }
            : parsed;
        const service = await validatedReceiver();
        if (command.operation === "list" || command.operation === "wait_for_handoff")
          await service.rename(await currentLabel());
        const details = handoffFeedback(
          command,
          await call(command, (next) => service.execute(next, signal), {
            script: id.startsWith("cua-rpc-"),
            signal
          })
        );
        if ("image" in details && details.image && "pageId" in command)
          return await visual(details, supportsImages, { kind: "browser", label: command.pageId }, signal);
        return handoffText(command, details);
      } catch (error) {
        const details = { error: errorMessage(error), dispatchStatus: "not_sent" };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(details) }],
          details,
          isError: true
        };
      }
    }
  });
  return {
    attached_browser: {
      description: "Read existing Chrome or Edge tabs in place on Windows. Use background copies for input.",
      tools: ["browser_handoff"]
    }
  };
}
