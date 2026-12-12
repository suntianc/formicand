import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createProjectDevelopmentTool } from "../../../dist/src/runtime/project-development-tool.js";
import type { FormicandToolContext } from "../extension.ts";
import type { RuntimeToolResult } from "../helpers.ts";

/** The development tool acts on this conversation's project only; no project id is an argument. */
export function registerProjectDevelopmentTool(pi: ExtensionAPI, context: FormicandToolContext) {
  const dashboardUrl = process.env.FORMICAND_DASHBOARD_URL;
  if (!dashboardUrl) return;
  const tool = createProjectDevelopmentTool({ dashboardUrl, taskId: context.taskId });
  pi.registerTool({
    name: tool.name,
    label: tool.label,
    description: tool.description,
    parameters: Type.Unsafe(tool.parameters as Parameters<typeof Type.Unsafe>[0]),
    async execute(_callId, params): Promise<RuntimeToolResult> {
      const result = await tool.execute(params as Record<string, unknown>);
      context.files.changed((params as Record<string, unknown>).action, result);
      // The diff belongs to the conversation view. Main already has the checkout.
      const preview = result.direct as Record<string, unknown> | undefined;
      const visible = preview ? { ...result, direct: { ...preview, patch: undefined } } : result;
      return { content: [{ type: "text", text: JSON.stringify(visible) }], details: result };
    }
  });
}
