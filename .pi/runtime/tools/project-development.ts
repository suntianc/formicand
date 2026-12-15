import { workHistory, workSourceText } from "../../../dist/src/runtime/session-work.js";
import { readSessionNotes, sessionNotesPath } from "../../../dist/src/runtime/session-notes.js";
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
      "Use direct to continue a draft. For independent edits, use direct with draftId=new and a short title; use draftId=list to find saved drafts, then direct with the exact ID to resume one. After testing, show the current diff with preview_direct and checks. No ledger record is created.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: previewActions },
        draftId: tool.parameters.properties.draftId,
        title: tool.parameters.properties.title,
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
      async execute(_callId, params, _signal, _update, ctx): Promise<RuntimeToolResult> {
        const input = params as Record<string, unknown>;
        if (
          definition === preview &&
          (typeof input.action !== "string" || !previewActions.includes(input.action))
        )
          throw new Error("project_preview 仅允许 direct 和 preview_direct");
        const needsDraft = input.action === "preview_direct" || input.action === "promote_direct";
        const draftId = context.files.draftId();
        if (needsDraft && (!draftId || (input.draftId !== undefined && input.draftId !== draftId)))
          throw new Error("请先用 direct 选择要预览或交付的 Direct 草稿。");
        const previous = context.files.workId();
        const result = await tool.execute(needsDraft ? { ...input, draftId } : input);
        context.files.changed(input.action, result);
        // The diff belongs to the conversation view. Main already has the checkout.
        const draft = result.direct as Record<string, unknown> | undefined;
        const visible = draft ? { ...result, direct: { ...draft, patch: undefined } } : result;
        const selected = context.files.workId();
        const content = [{ type: "text" as const, text: JSON.stringify(visible) }];
        if (
          selected &&
          selected !== previous &&
          (draft?.reused || input.action === "resume" || input.action === "create")
        ) {
          const history = workHistory(ctx.sessionManager.getBranch(), context.taskId);
          if (history.key === selected && history.sources.length > 1) {
            content.push({ type: "text", text: workSourceText(history, 1500) });
            const notes = await readSessionNotes(sessionNotesPath(ctx.sessionManager, selected)).catch(
              (error: unknown) => {
                console.warn("[Formicand] Could not restore the selected work's notes", error);
                return "Notes unavailable. Use session_notes read to retry.";
              }
            );
            if (notes)
              content.push({
                type: "text",
                text: "Agent notes from this work, verify against current files:\n" + notes.slice(-900)
              });
          }
        }
        return { content, details: result };
      }
    });
  return tool;
}
