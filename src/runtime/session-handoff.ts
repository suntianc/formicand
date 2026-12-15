import type { CompactionEntryDraft, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import {
  sessionHandoff as kitSessionHandoff,
  userMessages,
  type WindowDetails
} from "../kit/session/context-handoff.js";
import { summaryInstructions } from "../kit/session/handoff-summary.js";
import { workHistory, workSourceText } from "./session-work.js";
import { historyUserText } from "./session-history.js";
import { readSessionNotes, sessionNotesPath } from "./session-notes.js";
import { DurableScheduler } from "./scheduler.js";
import { workItemUnsettled } from "./subagent-work.js";
import { HumanRequestStore } from "./human.js";
import { SubagentQuestionStore } from "./subagent-questions.js";

/**
 * Formicand's records on a context window handoff: the development under
 * way, delegated work and questions still open, and the agent's session
 * notes. The page itself is the kit's.
 */

/** The most each record may take of the page. */
const SHARES = { development: 0.1, work: 0.1, notes: 0.2 };
const MAX_NOTES_CHARS = 8_000;

/** The opening of a new window's first message: what it is and where the rest lives. */
export const HANDOFF_INTRO =
  "This session continues from an earlier context window. The summary below covers the earlier work; the full earlier conversation and tool results remain available through search_history and read_history. Continue from where the work stopped without redoing what is done.";

/** The summary request for Main and delegated sessions, naming the records shown beside it. */
export const SUMMARY_INSTRUCTIONS = summaryInstructions(
  "recent user messages for this session and work, references to other work, the development record, outstanding delegated work and questions, and its notes"
);

function otherWorkIndex(items: ReturnType<typeof workHistory>["otherWork"], budget: number) {
  const lines: string[] = [];
  for (const { name, count, latest } of items) {
    const line = `${JSON.stringify(name.slice(0, 120))} · ${count} ${count === 1 ? "message" : "messages"} · latest ${latest}`;
    if (line.length > budget) break;
    lines.push(line);
    budget -= line.length + 1;
  }
  return lines.join("\n");
}

export interface WindowDevelopment {
  developmentId: string;
  goal: string;
  completionCriteria: string[];
  next: string;
}

export interface HandoffScope {
  workspaceRoot: string;
  taskId: string;
  runId?: string;
  /** Delegated sessions see the questions for their own call. */
  callId?: string;
  readDevelopment?: (signal?: AbortSignal) => Promise<WindowDevelopment | undefined>;
}

async function pendingWork(
  { callId, workspaceRoot, taskId, runId }: HandoffScope,
  history?: ReturnType<typeof workHistory>
) {
  const owner = (id: string) => {
    const work = history?.delegations.get(id);
    return work && work !== history?.key ? " [other work " + work + "]" : "";
  };
  if (!runId) return [];
  const questions = await new SubagentQuestionStore(workspaceRoot).list(taskId, "pending");
  const unresolved = questions.filter(
    (question) => question.runId === runId && (!callId || question.callId === callId)
  );
  const lines = unresolved.map(
    ({ questionId, agentName, question, callId }) =>
      `- Unanswered question ${questionId}${owner(callId)} from ${agentName}: ${question}`
  );
  if (callId) return lines;
  const queue = new DurableScheduler(join(workspaceRoot, taskId, "runs", runId, "queue.json"));
  const [items, human] = await Promise.all([
    queue.list(),
    new HumanRequestStore(workspaceRoot).list(taskId, "pending")
  ]);
  return [
    ...items.filter(workItemUnsettled).map(({ agentId, stepId, payload, createdAt, status }) => {
      const task = (payload as { task?: unknown } | undefined)?.task;
      return `- ${agentId}${owner(stepId)} (${stepId}, ${status}, dispatched ${createdAt})${typeof task === "string" ? `: ${task}` : ""}`;
    }),
    ...human
      .filter((request) => request.runId === runId)
      .map(({ requestId, question }) => `- Unanswered user question ${requestId}: ${question}`),
    ...lines
  ];
}

export async function sessionHandoff(input: {
  session: ExtensionContext["sessionManager"];
  entries: readonly SessionEntry[];
  scope: HandoffScope;
  contextWindow?: number;
  reason: WindowDetails["reason"];
  firstKeptEntryId: string | null;
  requestId?: string;
  /** The model's summary of the window being left; absent when none could be written. */
  summary?: string;
}): Promise<CompactionEntryDraft> {
  const { session, scope, reason } = input;
  const emergency = reason === "overflow";
  const unavailable = (label: string, error: unknown) => {
    console.warn(
      `[Formicand] Context handoff could not read ${label}:`,
      error instanceof Error ? error.message : String(error)
    );
  };
  const history = scope.callId ? undefined : workHistory(input.entries, scope.taskId);
  const readNotes = (workId?: string) =>
    readSessionNotes(sessionNotesPath(session, workId)).catch((error: unknown) => {
      unavailable(workId ? "work notes" : "session notes", error);
      return "Notes unavailable.";
    });
  const [notes, workNotes, work, development] = await Promise.all([
    readNotes(),
    history?.key ? readNotes(history.key) : "",
    pendingWork(scope, history).catch((error: unknown) => {
      unavailable("pending work", error);
      return ["Pending work records unavailable."];
    }),
    history?.site && !history.site.developmentId
      ? undefined
      : scope.readDevelopment?.(AbortSignal.timeout(emergency ? 500 : 3_000)).catch((error: unknown) => {
          unavailable("development", error);
          return undefined;
        })
  ]);
  const progress =
    development &&
    (!history?.topic || history.site) &&
    (!history?.site || history.site.developmentId === development.developmentId)
      ? [
          `Development ${development.developmentId}`,
          `Goal: ${development.goal}`,
          `Completion criteria: ${development.completionCriteria.join("; ")}`,
          `Next: ${development.next}`
        ].join("\n")
      : "";
  const noteShare = notes && workNotes ? SHARES.notes / 2 : SHARES.notes;
  return kitSessionHandoff({
    entries: input.entries,
    intro: HANDOFF_INTRO,
    sections: [
      {
        heading: "Current work",
        text: history ? (budget) => workSourceText(history, budget) : "",
        share: emergency ? 0.3 : 0.14,
        maxChars: emergency ? 950 : 2400
      },
      { heading: "Last observed checkout", text: history?.evidence ?? "", share: 0.06, maxChars: 950 },
      { heading: "Development progress", text: progress, share: SHARES.development },
      { heading: "In progress", text: work.join("\n"), share: SHARES.work },
      { heading: "Session notes", text: notes, share: noteShare, maxChars: MAX_NOTES_CHARS },
      { heading: "Current work notes", text: workNotes, share: noteShare, maxChars: MAX_NOTES_CHARS },
      {
        heading: "Session messages outside work",
        text: history ? (limit) => userMessages(history.unscoped, limit, "entry") : "",
        share: 0.16,
        expand: true
      },
      {
        heading: "Other work (history only)",
        text: history ? (limit) => otherWorkIndex(history.otherWork, limit) : "",
        share: 0.08,
        expand: true
      }
    ],
    userText: (entry) =>
      history && history.owners.get(entry.id) !== history.key ? undefined : historyUserText(entry),
    contextWindow: input.contextWindow,
    reason,
    firstKeptEntryId: input.firstKeptEntryId,
    requestId: input.requestId,
    summary: input.summary
  });
}
