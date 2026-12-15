import {
  convertToLlm,
  estimateTokens,
  serializeConversation,
  type CompactionEntryDraft,
  type CompactionResult,
  type ContextEditEntryDraft,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
  type TurnEndEvent
} from "@earendil-works/pi-coding-agent";
import { isContextOverflow, type ToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  CONTEXT_CAPACITY_NOTICE,
  CONTEXT_WINDOW_REQUEST,
  latestWindow,
  recentContextTail,
  windowDetails,
  type WindowDetails
} from "./context-handoff.js";
import { withFallbackModel, writeHandoffSummary, type SummaryModel } from "./handoff-summary.js";
import { archiveNotice, archiveToolResult, sessionDataDirectory } from "./tool-results.js";
import { truncateToolText } from "../tool-output.js";

const NOTICE_THRESHOLD = 0.75;
const RESULT_MARK = "formicand-context-mark";
const MARK_LIMIT = 12;

/**
 * A step of a window change, for an application that shows it while it runs.
 * `requested` is a change waiting for the step in flight to end; `finished`
 * comes when the handoff is ready, just before the session records it.
 */
export type WindowProgress = {
  reason: WindowDetails["reason"];
  requestId?: string;
} & ({ phase: "requested" | "started" | "finished" } | { phase: "failed"; error: string });

/** How one application fills in the context windows the kit manages. */
export interface ContextWindowOptions {
  /** The handoff page, from the summary and the application's records. */
  handoff(input: {
    ctx: ExtensionContext;
    reason: WindowDetails["reason"];
    summary: string | undefined;
    contextWindow: number | undefined;
    firstKeptEntryId: string | null;
    requestId: string | undefined;
  }): Promise<CompactionEntryDraft>;
  /** From `summaryInstructions`, naming the records the page shows. */
  summaryInstructions: string;
  /** A cheaper model for the summary, asked at each window change; the session's own model otherwise. */
  summaryModel?: () => SummaryModel | undefined;
  /** The note added once the window is three quarters full; none when absent. */
  capacityNotice?: (remainingTokens: number) => string;
  /** The description of a `clear_context` tool the agent can call; no tool when absent. */
  clearContextTool?: string;
  folding?: ReturnType<typeof registerToolResultTrim>;
  /** Told each step of a window change; the application keeps its own failures to itself. */
  onProgress?: (progress: WindowProgress) => void;
}

/** The model's summary of the window being left: the cheaper model's, else the session's own. */
function summarizeWindow(
  ctx: ExtensionContext,
  options: ContextWindowOptions,
  signal?: AbortSignal
): Promise<string | undefined> {
  const model = ctx.model;
  if (!model) return Promise.resolve(undefined);
  const summarizer = withFallbackModel(options.summaryModel?.(), {
    contextWindow: ctx.getContextUsage()?.contextWindow ?? model.contextWindow,
    complete: (context, abort) =>
      ctx.modelRegistry.streamSimple(model, context, { signal: abort, cacheRetention: "none" }).result()
  });
  return writeHandoffSummary(
    serializeConversation(convertToLlm(ctx.sessionManager.buildSessionProjection().messages)),
    summarizer.contextWindow,
    summarizer.complete,
    options.summaryInstructions,
    signal
  );
}

function overflowAlreadyRecovered(branch: SessionEntry[]): boolean {
  const window = latestWindow(branch);
  if (!window || windowDetails(window.details)?.reason !== "overflow") return false;
  return !branch
    .slice(branch.indexOf(window) + 1)
    .some(
      (entry) =>
        entry.type === "message" &&
        (entry.message.role === "user" ||
          (entry.message.role === "assistant" &&
            !["error", "aborted", "length"].includes(entry.message.stopReason)))
    );
}

/**
 * Replace Pi's compaction with handoff windows: at Pi's threshold, after an
 * overflow, or when asked, the conversation so far becomes one handoff page
 * and a short recent tail.
 */
export function registerContextWindows(pi: ExtensionAPI, options: ContextWindowOptions) {
  let toolRequested = false;
  pi.on("session_start", () => {
    toolRequested = false;
  });

  const progress = (
    phase: "requested" | "started" | "finished",
    reason: WindowDetails["reason"],
    requestId?: string
  ) => options.onProgress?.({ phase, reason, ...(requestId ? { requestId } : {}) });
  const failed = (reason: WindowDetails["reason"], requestId: string | undefined, error: unknown) =>
    options.onProgress?.({
      phase: "failed",
      reason,
      ...(requestId ? { requestId } : {}),
      error: error instanceof Error ? error.message : String(error)
    });

  const build = async (
    ctx: ExtensionContext,
    reason: WindowDetails["reason"],
    requestId?: string,
    signal?: AbortSignal
  ) => {
    progress("started", reason, requestId);
    try {
      const draft = await draftWindow(ctx, reason, requestId, signal);
      progress("finished", reason, requestId);
      return draft;
    } catch (error) {
      failed(reason, requestId, error);
      throw error;
    }
  };
  const draftWindow = async (
    ctx: ExtensionContext,
    reason: WindowDetails["reason"],
    requestId?: string,
    signal?: AbortSignal
  ) => {
    const contextWindow = ctx.getContextUsage()?.contextWindow ?? ctx.model?.contextWindow;
    // An overflow leaves no room for a summary request; its handoff is the records alone.
    const summary = reason === "overflow" ? undefined : await summarizeWindow(ctx, options, signal);
    try {
      return await options.handoff({
        ctx,
        reason,
        summary,
        contextWindow,
        firstKeptEntryId:
          reason === "overflow"
            ? null
            : recentContextTail(ctx.sessionManager.buildSessionProjection(), estimateTokens, contextWindow),
        requestId
      });
    } catch (error) {
      console.warn(
        "[context] Using a minimal context handoff:",
        error instanceof Error ? error.message : String(error)
      );
      const details: WindowDetails = { kind: "formicand-context-window", reason, requestId };
      return {
        type: "compaction" as const,
        summary: `# Context window handoff\n\n${summary ?? "The records for this handoff could not be read."}`,
        firstKeptEntryId: null,
        details
      };
    }
  };

  pi.on("session_before_compact", async (event, ctx) => {
    const draft = await build(
      ctx,
      event.reason,
      event.reason === "manual" && event.customInstructions?.startsWith("compact-")
        ? event.customInstructions
        : undefined,
      event.signal
    );
    const compaction: CompactionResult = {
      summary: draft.summary,
      // @ts-expect-error Pi 1.5.2's hook type omits the null cut accepted by SessionManager.appendCompaction.
      firstKeptEntryId: draft.firstKeptEntryId,
      tokensBefore: event.preparation.tokensBefore,
      details: draft.details
    };
    return { compaction };
  });

  if (options.clearContextTool)
    pi.registerTool({
      name: "clear_context",
      label: "Manage context",
      description: options.clearContextTool,
      executionMode: "sequential",
      parameters: Type.Object({
        action: Type.Optional(
          Type.Union([Type.Literal("inspect"), Type.Literal("fold"), Type.Literal("window")])
        ),
        ids: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: MARK_LIMIT })),
        summary: Type.Optional(Type.String({ minLength: 1, maxLength: 600 })),
        reason: Type.Optional(Type.String({ description: "Why a fresh window is useful now." }))
      }),
      async execute(_id, params, _signal, _update, ctx) {
        if (
          params.action === "inspect" ||
          params.action === "fold" ||
          params.ids ||
          params.summary !== undefined
        ) {
          if (!options.folding) throw new Error("Selective folding is unavailable in this session.");
          const candidates = options.folding.candidates(ctx);
          if (params.action === "inspect") {
            const usage = ctx.getContextUsage();
            const remaining =
              usage && usage.tokens !== null ? Math.max(0, usage.contextWindow - usage.tokens) : undefined;
            const view = { remaining, candidates: candidates.slice(0, MARK_LIMIT).map(candidatePreview) };
            return { content: [{ type: "text", text: JSON.stringify(view) }], details: view };
          }
          const ids = params.ids ?? [];
          // Inspect itself moves the boundary of the five most recent results.
          // Recheck eligibility against all candidates, not just the next preview.
          const selected = candidates.filter(({ id }) => ids.includes(id));
          if (params.action !== "fold" || !ids.length || selected.length !== ids.length)
            throw new Error("Supply distinct eligible result IDs from inspect. Nothing was marked.");
          const tokens = selected.reduce((sum, item) => sum + item.savings, 0);
          // Append only after the whole batch is valid. A custom entry is branch-local
          // and durable, but never participates in Pi's model-facing projection.
          const summary = params.summary?.trim();
          pi.appendEntry(RESULT_MARK, { ids, ...(summary && { summary }) });
          return {
            content: [
              {
                type: "text",
                text:
                  ids.length === 1
                    ? `Marked 1 result (~${tokens} tokens). It will be released first when space is needed.`
                    : `Marked ${ids.length} results (~${tokens} tokens). They will be released first when space is needed.`
              }
            ],
            details: { marked: ids, tokens }
          };
        }
        toolRequested = true;
        progress("requested", "manual");
        return {
          content: [{ type: "text", text: "A new context window will start at this step boundary." }],
          details: { scheduled: true, reason: params.reason }
        };
      }
    });

  async function requestedWindow(ctx: ExtensionContext) {
    const branch = ctx.sessionManager.getBranch();
    const window = latestWindow(branch);
    const request = branch
      .slice(window ? branch.indexOf(window) + 1 : 0)
      .filter((entry) => entry.type === "custom" && entry.customType === CONTEXT_WINDOW_REQUEST)
      .at(-1);
    if (!toolRequested && !request) return;
    const requestId =
      request?.type === "custom" && typeof request.data === "string" ? request.data : undefined;
    const draft = await build(ctx, "manual", requestId);
    toolRequested = false;
    return draft;
  }

  pi.on("turn_end", async (event, ctx) => {
    if (event.outcome !== "completed") return;
    // Pi keeps the entries the last handler returns: add to what earlier ones wrote.
    const manual = await requestedWindow(ctx);
    if (manual) return { entries: [...event.entries, manual] };
    const branch = ctx.sessionManager.getBranch();
    const current = latestWindow(branch);
    const windowStart = current ? branch.indexOf(current) + 1 : 0;
    if (
      branch
        .slice(windowStart)
        .some((entry) => entry.type === "custom_message" && entry.customType === CONTEXT_CAPACITY_NOTICE)
    )
      return;
    const usage = ctx.getContextUsage();
    if (!options.capacityNotice || !usage || usage.tokens === null) return;
    // The preceding tool-result hook may already have freed space in this batch.
    const tokens = event.entries.some((entry) => entry.type === "context_edit")
      ? event.context.contextMessages.reduce((total, message) => total + estimateTokens(message), 0)
      : usage.tokens;
    if (tokens <= usage.contextWindow * NOTICE_THRESHOLD) return;
    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message",
          customType: CONTEXT_CAPACITY_NOTICE,
          content: options.capacityNotice(Math.max(0, usage.contextWindow - tokens)),
          display: false
        }
      ]
    };
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    // Pi checks overflow first. A session consisting of one huge input can
    // have no legal native preparation, so its hook is never called.
    const branch = ctx.sessionManager.getBranch();
    if (event.outcome === "error" && !overflowAlreadyRecovered(branch)) {
      const last = branch
        .filter((entry) => entry.type === "message" && entry.message.role === "assistant")
        .at(-1);
      if (
        last?.type === "message" &&
        last.message.role === "assistant" &&
        last.message.stopReason === "error" &&
        isContextOverflow(last.message)
      ) {
        return { entries: [await build(ctx, "overflow")], continue: true };
      }
    }
    const manual = await requestedWindow(ctx);
    if (manual) return { entries: [manual] };
  });

  return {
    async fromComposer(ctx: ExtensionContext, requestId: string): Promise<void> {
      if (
        ctx.sessionManager
          .getBranch()
          .some(
            (entry) =>
              (entry.type === "compaction" && windowDetails(entry.details)?.requestId === requestId) ||
              (entry.type === "custom" &&
                entry.customType === CONTEXT_WINDOW_REQUEST &&
                entry.data === requestId)
          )
      )
        return;
      if (!ctx.isIdle()) {
        pi.appendEntry(CONTEXT_WINDOW_REQUEST, requestId);
        progress("requested", "manual", requestId);
        return;
      }
      try {
        await new Promise<void>((resolve, reject) => {
          ctx.compact({
            customInstructions: requestId,
            onComplete: () => resolve(),
            onError: reject
          });
        });
      } catch (error) {
        // Pi can refuse before the handoff is built, which then never reports.
        failed("manual", requestId, error);
        throw error;
      }
    }
  };
}

const LARGE_RESULT_CHARS = 20_000;
const RESULT_PREVIEW_CHARS = 1_000;
/**
 * Clearing old results costs one cache miss on everything after the first
 * cleared result, and saves on every later request. Measured on real runs
 * (2026-11), starting at 100K tokens and clearing at least half that each time
 * cost least; a small window starts at half of itself.
 */
const EDIT_START_TOKENS = 100_000;
const EDIT_START_WINDOW_SHARE = 0.5;
const MINIMUM_SAVINGS_SHARE = 0.5;
const RECENT_RESULTS = 5;
/**
 * What stands in for an old result. The call that produced it stays visible,
 * so this only adds the way back: the entry read_history restores it from.
 */
const clearedResult = (id: string) => `[Old tool result content cleared; read_history id ${id}]`;
/**
 * Tools whose result the agent has again by calling them again: a file, a
 * search, a page, the screen. Their old results go before those that are gone
 * once cleared, such as a command's output, which only read_history restores.
 */
export const REFETCHABLE_TOOLS = [
  "read",
  "grep",
  "find",
  "ls",
  "search",
  "visit",
  "search_history",
  "read_history",
  "computer_observe",
  "computer_status",
  "computer_discover"
] as const;

type ToolResultMessage = Extract<
  TurnEndEvent["context"]["contextEntries"][number]["messages"][number],
  { role: "toolResult" }
>;

export interface ToolResultTrimOptions {
  /** Results the agent still needs whole, given every result in the context in order. */
  keep?: (
    results: readonly ToolResultMessage[],
    branch: readonly SessionEntry[]
  ) => ReadonlySet<ToolResultMessage>;
  /** The app's own tools to add to REFETCHABLE_TOOLS. */
  refetchable?: readonly string[];
}

function eligibleResults(
  contextEntries: TurnEndEvent["context"]["contextEntries"],
  ctx: ExtensionContext,
  keep: ToolResultTrimOptions["keep"],
  refetchable: ReadonlySet<string>
) {
  // The branch is the source of truth after a restart, a fork or a return to an earlier turn.
  const branch = ctx.sessionManager.getBranch();
  const edited = new Set<string>();
  const marked = new Set<string>();
  for (const entry of branch) {
    if (entry.type === "context_edit") edited.add(entry.targetId);
    if (entry.type !== "custom" || entry.customType !== RESULT_MARK) continue;
    const data = entry.data as { ids?: unknown } | undefined;
    if (!Array.isArray(data?.ids)) continue;
    for (const id of data.ids) if (typeof id === "string") marked.add(id);
  }
  const results = contextEntries.flatMap(({ sourceEntry, messages }) =>
    messages.flatMap((message) => (message.role === "toolResult" ? [{ id: sourceEntry.id, message }] : []))
  );
  const kept =
    keep?.(
      results.map(({ message }) => message),
      branch
    ) ?? new Set();
  // A result that a later call with the same arguments showed again loses nothing when cleared.
  const calls = new Map<string, ToolCall>();
  for (const { messages } of contextEntries)
    for (const message of messages)
      if (message.role === "assistant")
        for (const part of message.content) if (part.type === "toolCall") calls.set(part.id, part);
  const shownAgain = new Set<ToolResultMessage>();
  const seen = new Map<string, ToolResultMessage>();
  for (const { message } of [...results].reverse()) {
    const call = calls.get(message.toolCallId);
    if (!call || call.name !== message.toolName) continue;
    const signature = `${call.name}\u0000${JSON.stringify(call.arguments)}`;
    const newer = seen.get(signature);
    if (
      newer &&
      newer.isError === message.isError &&
      JSON.stringify(newer.content) === JSON.stringify(message.content)
    )
      shownAgain.add(message);
    seen.set(signature, message);
  }
  // Within each priority the original order is stable, oldest first.
  const priority = ({ id, message }: (typeof results)[number]) =>
    marked.has(id) ? 0 : shownAgain.has(message) ? 1 : refetchable.has(message.toolName) ? 2 : 3;
  const candidates = results
    .slice(0, -RECENT_RESULTS)
    .filter(
      ({ id, message }) =>
        !edited.has(id) && !kept.has(message) && calls.get(message.toolCallId)?.name === message.toolName
    )
    .sort((a, b) => priority(a) - priority(b));

  return candidates.flatMap(({ id, message }) => {
    const content = [{ type: "text" as const, text: clearedResult(id) }];
    const savings = estimateTokens(message) - estimateTokens({ ...message, content });
    return savings > 0
      ? [{ id, message, savings, content, call: calls.get(message.toolCallId), marked: marked.has(id) }]
      : [];
  });
}

type Candidate = ReturnType<typeof eligibleResults>[number];
function commandPreview(call?: ToolCall) {
  if (call?.name !== "bash" && call?.name !== "powershell") return;
  const command = call.arguments.command;
  if (typeof command !== "string") return;
  const line = command.split(/[\r\n\v\f\u0085\u2028\u2029]/, 1)[0].trim();
  // Stop at the first credential label. Quoted values, nested JSON and shell
  // expansions can contain spaces and delimiters, so never resume after it.
  const safe = line.replace(/(token|key|secret|password|bearer).*/i, "$1 [REDACTED]");
  return Array.from(safe).slice(0, 80).join("");
}

function candidatePreview({ id, message, savings, call }: Candidate) {
  const command = commandPreview(call);
  const path: unknown = call?.name === "read" ? call.arguments.path : undefined;
  const file = typeof path === "string" ? path.split(/[\\/]/).at(-1)?.slice(-100) : undefined;
  return {
    id,
    tool: message.toolName,
    call: message.toolCallId,
    ...(file ? { file } : {}),
    ...(command ? { command } : {}),
    tokens: savings
  };
}

function editsForTurn(
  event: TurnEndEvent,
  ctx: ExtensionContext,
  options: ToolResultTrimOptions,
  refetchable: ReadonlySet<string>
): ContextEditEntryDraft[] {
  const usage = ctx.getContextUsage();
  if (!usage || usage.tokens === null) return [];
  const start = Math.min(EDIT_START_TOKENS, usage.contextWindow * EDIT_START_WINDOW_SHARE);
  if (usage.tokens <= start) return [];
  const candidates = eligibleResults(event.context.contextEntries, ctx, options.keep, refetchable);
  const entries: ContextEditEntryDraft[] = [];
  const edit = ({ id, content }: Candidate): ContextEditEntryDraft => ({
    type: "context_edit",
    targetId: id,
    replacement: { content }
  });
  // A smaller batch is worthwhile under imminent pressure. Otherwise avoid
  // breaking the provider's cached prefix for a small one-off saving.
  const minimum =
    usage.tokens > usage.contextWindow * 0.82
      ? Math.min(start * MINIMUM_SAVINGS_SHARE, Math.max(512, usage.contextWindow * 0.05))
      : start * MINIMUM_SAVINGS_SHARE;
  let saved = 0;
  for (const item of candidates) {
    entries.push(edit(item));
    saved += item.savings;
    if (saved >= minimum) return entries;
  }
  // Too little to clear yet: a small edit would not repay the cache it breaks.
  return [];
}

/**
 * Keep tool results from crowding the window: a large result is archived
 * beside the session with a preview left in its place, and once the window
 * fills, old results are cleared in one batch.
 */
export function registerToolResultTrim(pi: ExtensionAPI, options: ToolResultTrimOptions = {}) {
  const refetchable = new Set<string>([...REFETCHABLE_TOOLS, ...(options.refetchable ?? [])]);
  pi.on("tool_result", async (event, ctx) => {
    // Nested tool calls feed script execution. Their outer result is sized separately.
    if (event.parentToolCallId) return;
    const { toolName, toolCallId, content, structuredContent, isError, details } = event;
    const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
    const structuredText = structuredContent === undefined ? "" : JSON.stringify(structuredContent);
    if (Math.max(text.length, structuredText.length) <= LARGE_RESULT_CHARS) return;
    if (!ctx.sessionManager.getSessionFile()) return;
    const path = await archiveToolResult(sessionDataDirectory(ctx.sessionManager), {
      toolName,
      toolCallId,
      content,
      structuredContent,
      isError
    });
    const size = Math.ceil(Buffer.byteLength(text || structuredText) / 1024);
    return {
      content: [
        {
          type: "text",
          text: `${archiveNotice(path, size)}\n\nPreview:\n${truncateToolText(text || structuredText, RESULT_PREVIEW_CHARS)}`
        },
        ...content.filter((block) => block.type === "image")
      ],
      // A view of the conversation shows the result itself; only the model sees the preview.
      details: {
        ...(details && typeof details === "object" ? details : {}),
        archivedOutput: { content, structuredContent }
      }
    };
  });
  pi.on("turn_end", (event, ctx) => {
    if (event.outcome !== "completed") return;
    const entries = editsForTurn(event, ctx, options, refetchable);
    if (entries.length) return { entries: [...event.entries, ...entries] };
  });
  return {
    candidates(ctx: ExtensionContext) {
      const candidates = eligibleResults(
        ctx.sessionManager.buildSessionProjection().entries,
        ctx,
        options.keep,
        refetchable
      );
      return candidates.filter(
        ({ message, savings, marked }) =>
          !marked &&
          savings >= 64 &&
          !message.isError &&
          (refetchable.has(message.toolName) ||
            message.toolName === "bash" ||
            message.toolName === "powershell")
      );
    }
  };
}
