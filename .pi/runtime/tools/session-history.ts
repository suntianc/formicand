import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { createMainFiles } from "./main-files.ts";
import { Type } from "typebox";
import { formicandHistory, historyPage } from "../../../dist/src/runtime/session-history.js";
import {
  HISTORY_TOOLS,
  registerHistoryTools,
  type ProjectHistory
} from "../../../dist/src/kit/session/history-tools.js";
import {
  readSessionNotes,
  sessionNotesPath,
  writeSessionNotes
} from "../../../dist/src/runtime/session-notes.js";

export const SESSION_HISTORY_TOOLS = ["session_notes", ...HISTORY_TOOLS] as const;

const start = Type.Optional(Type.Integer({ minimum: 0, description: "Start character offset (inclusive)." }));
const end = Type.Optional(Type.Integer({ minimum: 0, description: "End character offset (exclusive)." }));
const text = (value: string) => ({ type: "text" as const, text: value });

function pageContent(value: string, from?: number, to?: number) {
  const page = historyPage(value, from, to);
  return [text(`Characters ${page.start}–${page.end} of ${page.length}.`), text(page.text)];
}

/** session_notes, and the history tools both apps share. */
export function registerSessionHistoryTools(
  pi: ExtensionAPI,
  projectHistory?: ProjectHistory,
  work?: Pick<ReturnType<typeof createMainFiles>, "workId" | "focus">
): void {
  pi.registerTool({
    name: "session_notes",
    executionMode: "sequential",
    label: "Session notes",
    description:
      "Read, append to, or rewrite notes for the current work. They survive window changes and restart." +
      (work
        ? " Use scope=session to read or write shared notes without switching work. Outside checkouts, focus accepts topic=new with text as title, list, an existing topic ID, or session."
        : ""),
    parameters: Type.Object({
      action: work
        ? Type.Union([
            Type.Literal("read"),
            Type.Literal("append"),
            Type.Literal("rewrite"),
            Type.Literal("focus")
          ])
        : Type.Union([Type.Literal("read"), Type.Literal("append"), Type.Literal("rewrite")]),
      ...(work ? { topic: Type.Optional(Type.String()), scope: Type.Optional(Type.Literal("session")) } : {}),
      text: Type.Optional(
        Type.String({ description: "Text to append or rewrite; an empty rewrite clears the notes." })
      ),
      start,
      end
    }),
    async execute(_id, params, _signal, _update, ctx) {
      if (params.action === "focus") {
        if (!work || typeof params.topic !== "string") throw new Error("Supply a topic to focus.");
        const result = work.focus(params.topic, params.text);
        return { content: [text(JSON.stringify(result))], details: result };
      }
      const path = sessionNotesPath(
        ctx.sessionManager,
        params.scope === "session" ? undefined : work?.workId()
      );
      if (params.action === "read")
        return { content: pageContent(await readSessionNotes(path), params.start, params.end), details: {} };
      if (!path) throw new Error("Session notes require a saved session.");
      if (params.text === undefined) throw new Error("Supply text to append or rewrite the notes.");
      const length = await writeSessionNotes(path, params.action, params.text);
      return { content: [text(`Saved session notes (${length} characters).`)], details: { length } };
    }
  });
  registerHistoryTools(pi, { history: formicandHistory, ...(projectHistory && { projectHistory }) });
}
