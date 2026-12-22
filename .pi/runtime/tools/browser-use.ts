import { handoffCalls } from "../../../dist/src/kit/browser/handoff-calls.js";
import { handoffSchema } from "../../../dist/src/kit/browser/handoff-schema.js";
import { handoffText } from "../../../dist/src/kit/browser/observation-format.js";
import { handoffDescription, handoffFeedback } from "../../../dist/src/kit/browser/browser-observation.js";
import { resolve } from "node:path";
import { browserHandoffDirectory } from "../../../dist/src/kit/browser/handoff-locations.js";
import { BrowserHandoff, handoffInput } from "../../../dist/src/kit/browser/macos-browser-handoff.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerIsolatedBrowser } from "../../../dist/src/kit/browser/browser-tools.js";
import type { FormicandToolContext } from "../extension.ts";
import type { RuntimeToolResult } from "../helpers.ts";
import { createVisualFeedback } from "./visual-feedback.ts";

/** The lifecycle owner must closeAll on session change and dispose on shutdown. */
export function registerBrowserTools(pi: ExtensionAPI, context: FormicandToolContext) {
  const visual = createVisualFeedback(context.taskWorkspace);
  const controller = registerIsolatedBrowser(pi, context.taskWorkspace, context.supportsImages, visual);
  const text = (details: unknown): RuntimeToolResult => ({
    content: [{ type: "text", text: JSON.stringify(details) }],
    details
  });
  const handoffDirectory = browserHandoffDirectory();
  const handoff = handoffDirectory
    ? new BrowserHandoff(handoffDirectory, context.taskId, context.workspaceRoot, {
        task: context.taskWorkspace,
        roots: [context.taskWorkspace, context.projectDirectory]
      })
    : undefined;
  const call = handoffCalls();
  if (handoff)
    pi.registerTool({
      name: "browser_handoff",
      label: "Browser extension",
      description: handoffDescription({ scripts: true }),
      parameters: handoffSchema(handoffInput),
      async execute(id, params, signal, _update, ctx) {
        try {
          const parsed = handoffInput.parse(params);
          const input =
            parsed.operation === "upload"
              ? { ...parsed, paths: parsed.paths.map((path) => resolve(ctx.cwd, path)) }
              : parsed;
          const supportsImages = ctx.model?.input.includes("image") ?? context.supportsImages;
          if (!supportsImages && ["screenshot", "click_at", "drag"].includes(input.operation))
            return {
              ...text({
                transport: "extension",
                dispatchStatus: "not_sent",
                error: "当前模型不支持图像输入；请用 observe 返回的控件操作"
              }),
              isError: true
            };
          const result = handoffFeedback(
            input,
            await call(input, (command) => handoff.run(command, signal), {
              script: id.startsWith("cua-rpc-"),
              signal
            })
          );
          if ("image" in result && result.image)
            return await visual(
              { transport: "extension", ...result },
              supportsImages,
              { kind: "browser", label: "pageId" in input ? (input.pageId ?? "") : "" },
              signal
            );
          return handoffText(input, { transport: "extension", ...result });
        } catch (error) {
          return {
            ...text({
              transport: "extension",
              dispatchStatus: "not_sent",
              error: error instanceof Error ? error.message : String(error)
            }),
            isError: true
          };
        }
      }
    });
  return {
    releaseHandoff: () => handoff?.close(),
    setHandoffCursorSuppressed: (suppressed: boolean) => handoff?.setCursorSuppressed(suppressed),
    dispose: () => Promise.all([handoff?.close(), controller.dispose()]),
    closeAll: () => Promise.all([handoff?.close(), controller.reset()])
  };
}
