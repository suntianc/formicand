import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createProjectDevelopmentTool } from "../../../dist/src/runtime/project-development-tool.js";
import type { FormicandToolContext } from "../extension.ts";
import type { RuntimeToolResult } from "../helpers.ts";

/** The development tool acts on this conversation's project only; no project id is an argument. */
export function registerProjectDevelopmentTool(
  pi: ExtensionAPI,
  context: FormicandToolContext,
  dashboardUrl: string
) {
  const tool = createProjectDevelopmentTool({ dashboardUrl, taskId: context.taskId });
  const previewActions = ["direct", "preview_direct"];
  const preview = {
    name: "project_preview",
    label: "Direct Preview",
    description:
      "Open or reuse this Task's isolated draft with direct. After testing, show the diff with preview_direct and checks. Neither action registers a feature or starts a development.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: previewActions },
        checks: tool.parameters.properties.checks
      },
      required: ["action"],
      additionalProperties: false
    }
  };
  for (const definition of [tool, preview])
    pi.registerTool({
      name: definition.name,
      executionMode: "sequential",
      label: definition.label,
      description: definition.description,
      parameters: Type.Unsafe(definition.parameters as Parameters<typeof Type.Unsafe>[0]),
      async execute(_callId, params): Promise<RuntimeToolResult> {
        const input = params as Record<string, unknown>;
        if (
          definition === preview &&
          (typeof input.action !== "string" || !previewActions.includes(input.action))
        )
          throw new Error("project_preview 仅允许 direct 和 preview_direct");
        const result = await tool.execute(input);
        context.files.changed(input.action, result);
        // The diff belongs to the conversation view. Main already has the checkout.
        const draft = result.direct as Record<string, unknown> | undefined;
        const visible = draft ? { ...result, direct: { ...draft, patch: undefined } } : result;
        return { content: [{ type: "text", text: JSON.stringify(visible) }], details: result };
      }
    });
  return tool;
}
