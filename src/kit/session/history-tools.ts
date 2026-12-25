import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { sessionHistory, type SessionHistory } from "./session-history.js";
import { sessionDataDirectory } from "./tool-results.js";

/**
 * `search_history` and `read_history`: the way back to what the context no
 * longer holds. A cleared result names its entry, an archived one its path,
 * and a window left behind is found by searching.
 */
export const HISTORY_TOOLS = ["search_history", "read_history"] as const;

/** Formicand Maestro's way to the other sessions of its project; no other agent has one. */
export type ProjectHistory = (input: Record<string, unknown>) => Promise<Record<string, unknown>>;

export interface HistoryToolOptions {
  history?: SessionHistory;
  projectHistory?: ProjectHistory;
}

const text = (value: string) => ({ type: "text" as const, text: value });

export function registerHistoryTools(pi: ExtensionAPI, options: HistoryToolOptions = {}): void {
  const { history = sessionHistory(), projectHistory } = options;
  pi.registerTool({
    name: "search_history",
    label: "Search session history",
    description:
      "Find literal text in this session, including earlier windows, newest first. For output use role=toolResult. For a command or path use role=assistant and optionally tool. Check the call and time. Read the match by id, its output by resultId. For multiple matches in one entry choose from calls[] by tool and snippet, then use that call's resultId if present." +
      (projectHistory
        ? " Scope project searches other sessions here, newest session first. Pass session to read_history."
        : ""),
    parameters: Type.Object({
      query: Type.String({ minLength: 1, maxLength: 300 }),
      ...(projectHistory && {
        scope: Type.Optional(Type.Union([Type.Literal("session"), Type.Literal("project")]))
      }),
      role: Type.Optional(
        Type.Union([
          Type.Literal("user"),
          Type.Literal("assistant"),
          Type.Literal("toolResult"),
          Type.Literal("custom")
        ])
      ),
      tool: Type.Optional(
        Type.String({
          description: "Exact tool name. With role=assistant search its calls, otherwise its results."
        })
      ),
      before: Type.Optional(
        Type.String({ description: "Only search entries before this entry ID of this session." })
      ),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 }))
    }),
    async execute(_id, params, signal, _update, ctx) {
      const search = {
        query: params.query,
        ...(params.role && { role: params.role }),
        ...(params.tool && { tool: params.tool }),
        limit: params.limit ?? 10
      };
      if (projectHistory && "scope" in params && params.scope === "project") {
        if (params.before !== undefined) throw new Error("before applies only to scope session.");
        const result = await projectHistory({ action: "search", ...search });
        const matches = result.matches as unknown[];
        return { content: [text(JSON.stringify(matches))], details: { count: matches.length } };
      }
      const entries = ctx.sessionManager.getEntries();
      const before =
        params.before === undefined
          ? entries.length
          : entries.findIndex((entry) => entry.id === params.before);
      if (before < 0) throw new Error("The history cursor is not an entry in this session.");
      const matches = await history.search(
        sessionDataDirectory(ctx.sessionManager),
        entries,
        { ...search, before },
        signal
      );
      return { content: [text(JSON.stringify(matches))], details: { count: matches.length } };
    }
  });
  pi.registerTool({
    name: "read_history",
    label: "Read session history",
    description:
      "Read original history by placeholder ID, archive path or search hit id. Use the hit's field and offset only with its own id. To read a matched call's output, pass resultId as id. Continue at the returned end if needed. Character offsets start at 0, image numbers at 1." +
      (projectHistory ? " Name the session a project search returned to read from another session." : ""),
    parameters: Type.Object({
      id: Type.String({ minLength: 1 }),
      ...(projectHistory && {
        session: Type.Optional(Type.String({ minLength: 1, description: "Another session's ID." }))
      }),
      start: Type.Optional(Type.Integer({ minimum: 0, description: "Start character offset (inclusive)." })),
      end: Type.Optional(Type.Integer({ minimum: 0, description: "End character offset (exclusive)." })),
      field: Type.Optional(Type.Literal("structured")),
      image: Type.Optional(Type.Integer({ minimum: 1 }))
    }),
    async execute(_id, params, _signal, _update, ctx) {
      const read = {
        ...(params.start !== undefined && { start: params.start }),
        ...(params.end !== undefined && { end: params.end }),
        ...(params.field && { field: params.field }),
        ...(params.image !== undefined && { image: params.image })
      };
      if (projectHistory && "session" in params && params.session !== undefined) {
        const result = await projectHistory({
          action: "read",
          session: params.session,
          id: params.id,
          ...read
        });
        return {
          content: result.content as Awaited<ReturnType<SessionHistory["read"]>>,
          details: { session: params.session, id: params.id }
        };
      }
      const entry = history.entryById(ctx.sessionManager.getEntries(), params.id);
      if (!entry) throw new Error("No conversation entry with that ID in this session.");
      return {
        content: await history.read(sessionDataDirectory(ctx.sessionManager), entry, read),
        details: { id: entry.id }
      };
    }
  });
}
