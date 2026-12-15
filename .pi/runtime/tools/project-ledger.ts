import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createProjectLedgerTool } from "../../../dist/src/runtime/project-ledger-tool.js";
import { registerProjectDevelopmentTool } from "./project-development.ts";
import type { FormicandToolContext } from "../extension.ts";
import type { RuntimeToolResult } from "../helpers.ts";

type Input = Record<string, unknown>;

/** Keep the schema and the execution boundary on the same list of actions. */
function actions(names: string[], properties: Input, execute: (input: Input) => Promise<Input>) {
  return {
    parameters: {
      type: "object",
      properties: { action: { type: "string", enum: names }, ...properties },
      required: ["action"],
      additionalProperties: false
    },
    execute(input: Input) {
      if (typeof input.action !== "string" || !names.includes(input.action))
        throw new Error(`当前工具仅允许 ${names.join(", ")}`);
      return execute(input);
    }
  };
}

/** Registration keeps the original ledger available only for archived request replay. */
export function registerProjectTools(
  pi: ExtensionAPI,
  context: FormicandToolContext
): Record<string, { description: string; tools: string[] }> {
  const dashboardUrl = process.env.FORMICAND_DASHBOARD_URL;
  if (!dashboardUrl) return {};
  const development = registerProjectDevelopmentTool(pi, context, dashboardUrl);
  const ledger = createProjectLedgerTool({ dashboardUrl, taskId: context.taskId });
  const fields = ledger.parameters.properties;
  const { developmentId, full } = development.parameters.properties;
  const {
    request,
    paths,
    q,
    status,
    requirementId,
    title,
    description,
    aliases,
    summary,
    sourceKind,
    sourceReference
  } = fields;
  const read = {
    name: "project_read",
    label: "Project History",
    description:
      "Read formal project history, rules, board and development status. For trial edits and draft selection skip this tool and enable project_preview. For feature ownership use lookup with the user's words, then paths and context. development_get takes developmentId and optional full.",
    ...actions(
      ["lookup", "context", "query", "get", "board", "development_get", "development_query"],
      { request, paths, q, status, requirementId, developmentId, full },
      (input) => {
        if (input.action === "development_get") return development.execute({ ...input, action: "get" });
        if (input.action === "development_query") return development.execute({ action: "query" });
        return ledger.execute(input);
      }
    )
  };
  const create = {
    name: "project_create",
    label: "Register Feature",
    description:
      "Register one genuinely new long-lived feature after checking ownership. Reuse existing features and misc for unowned changes. This never starts development.",
    parameters: {
      type: "object",
      properties: { title, description, aliases, summary, sourceKind, sourceReference },
      required: ["title", "description"],
      additionalProperties: false
    },
    execute: ledger.registerFeature
  };
  const admin = {
    name: "project_admin",
    label: "Maintain Ledger",
    description:
      "Maintain features or manage published board items when requested. Claim a board item as this Task. Pause, release or cancel only this conversation's items.",
    ...actions(
      [
        "update",
        "tidy",
        "merge_requirements",
        "finish_tidy",
        "claim_board",
        "pause_board",
        "release_board",
        "cancel_board"
      ],
      {
        requirementId,
        status,
        title,
        description,
        aliases,
        summary,
        from: fields.from,
        into: fields.into,
        boardId: fields.boardId,
        requestId: fields.requestId,
        expectedRevision: fields.expectedRevision,
        fromRevision: fields.fromRevision,
        history: fields.history,
        documents: fields.documents,
        readAt: fields.readAt,
        note: fields.note
      },
      ledger.execute
    )
  };
  for (const tool of [ledger, read, create, admin])
    pi.registerTool({
      name: tool.name,
      executionMode: "sequential",
      label: tool.label,
      description: tool.description,
      parameters: Type.Unsafe(tool.parameters as Parameters<typeof Type.Unsafe>[0]),
      async execute(_callId, params): Promise<RuntimeToolResult> {
        const result = await tool.execute(params as Record<string, unknown>);
        let visible: Record<string, unknown> = result;
        if (tool === read) {
          const direct = context.files.draftStatus();
          if (direct) {
            // Return the local drafts beside a listing of formal work. Let
            // the next call select a draft without a second ledger lookup.
            const action = (params as { action: string }).action;
            if (
              direct.selected &&
              (action === "query" || action === "development_query") &&
              !pi.getActiveTools().includes("project_development") &&
              !pi.getActiveTools().includes("project_preview")
            )
              await context.refreshCapabilities(["project_read", "project_preview"]);
            const enabled = pi.getActiveTools().includes("project_preview");
            const draftTools =
              (enabled ? "" : "Enable project_preview via enable_tools. ") +
              "For drafts stop querying the ledger. Use project_preview action direct with draftId=new and a short title for an independent trial, or a listed ID to resume. preview_direct shows the current diff.";
            visible = { direct, draftTools, ...result };
          }
        }
        return { content: [{ type: "text", text: JSON.stringify(visible) }], details: result };
      }
    });
  return {
    project_read: {
      description: "Read features, board, history and development status.",
      tools: [read.name]
    },
    project_preview: { description: "Try changes in an isolated Direct draft.", tools: ["project_preview"] },
    project_development: {
      description: "Promote a draft or develop, review and merge a feature.",
      tools: [development.name]
    },
    project_create: {
      description: "Register one new feature after checking ownership.",
      tools: [create.name]
    },
    project_admin: {
      description: "Maintain the ledger or claim and manage board items.",
      tools: [admin.name]
    }
  };
}
