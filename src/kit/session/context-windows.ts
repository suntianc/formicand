import {
  convertToLlm,
  estimateTokens,
  serializeConversation,
  SettingsManager,
  type CompactionEntryDraft,
  type CompactionResult,
  type ContextEditEntryDraft,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
  type TurnEndEvent
} from "@earendil-works/pi-coding-agent";
import { getCurrentSystemMessage, isContextOverflow, type ToolCall } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import { MARK_LIMIT, previewResults, reviewResults } from "./context-review.js";
import { recentGrowth, recentReadProtection } from "./context-feedback.js";
import {
  cleanupPriority,
  contextBudget,
  planCleanup,
  resultAllowance,
  textTokens,
  type ContextBudget
} from "./context-budget.js";
import {
  CONTEXT_CAPACITY_NOTICE,
  CONTEXT_WINDOW_REQUEST,
  latestWindow,
  recentContextTail,
  windowDetails,
  type WindowDetails
} from "./context-handoff.js";
import { withFallbackModel, writeHandoffSummary, type SummaryModel } from "./handoff-summary.js";
import { prepareToolResult, sessionDataDirectory } from "./tool-results.js";
import { fitHistoryPage } from "./session-history.js";

const RESULT_MARK = "formicand-context-mark";
const BUDGET_DECISION = "formicand-context-budget";

/** An edit invalidates prior usage. Pi counts only the active system sections and tools. */
function projectedSize(messages: TurnEndEvent["context"]["contextMessages"]) {
  const system = getCurrentSystemMessage(messages);
  let tokens = system ? estimateTokens(system) : 0;
  for (const message of messages) if (message.role !== "system") tokens += estimateTokens(message);
  return tokens;
}

/** Resolve the merged compaction settings with the same SDK method as AgentSession. */
function currentBudget(pi: ExtensionAPI, ctx: ExtensionContext, usage = ctx.getContextUsage()) {
  if (!usage || usage.tokens === null || !Number.isSafeInteger(usage.tokens) || usage.tokens < 0) return;
  const { compaction } = pi.getSettings();
  const settings = SettingsManager.inMemory({ compaction }).getCompactionSettings(ctx.model);
  return contextBudget(
    usage.contextWindow,
    usage.tokens,
    settings,
    recentGrowth(ctx.sessionManager.getBranch(), ctx.model)
  );
}

const contextParameters = Type.Object(
  {
    action: Type.Union([Type.Literal("inspect"), Type.Literal("mark"), Type.Literal("window")]),
    ids: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: MARK_LIMIT })),
    reason: Type.Optional(Type.String({ description: "Why a fresh window is useful now." }))
  },
  { additionalProperties: false }
);

/**
 * A step of a window change, for an application that shows it while it runs.
 * `requested` is a change waiting for the step in flight to end; `finished`
 * comes when the handoff is ready, just before the session records it.
 */
export type WindowProgress = {
  reason: WindowDetails["reason"];
  requestId?: string;
} & ({ phase: "requested" | "started" | "finished" } | { phase: "failed"; error: string });

type CapacityAdvice = { kind: "automatic" | "handoff" } | { kind: "review"; count: number };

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
  /** One capacity tip per window, escalating to handoff advice only if pressure persists. */
  capacityNotice?: (remainingTokens: number, advice: CapacityAdvice, beforeHandoff: number) => string;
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
      parameters: contextParameters,
      // Pi validates the returned object against contextParameters. Old calls in
      // resumed conversations may still use fold with the retired summary field.
      prepareArguments(args) {
        if (args && typeof args === "object" && "action" in args && args.action === "fold")
          return { action: "mark", ...("ids" in args && { ids: args.ids }) } as Static<
            typeof contextParameters
          >;
        return args as Static<typeof contextParameters>;
      },
      async execute(_id, params, _signal, _update, ctx) {
        if (params.action !== "mark" && params.ids)
          throw new Error("Only the mark action accepts result ids.");
        if (params.action !== "window") {
          if (!options.folding) throw new Error("Result marking is unavailable in this session.");
          const review = options.folding.review(ctx);
          if (params.action === "inspect") {
            const usage = ctx.getContextUsage();
            const budget = currentBudget(pi, ctx, usage);
            const view = budget
              ? inspection(review, budget, review.justOffered)
              : previewResults(review, { used: usage?.tokens, capacity: usage?.contextWindow }, Infinity);
            return { content: [{ type: "text", text: JSON.stringify(view) }], details: view };
          }
          const ids = params.ids ?? [];
          // Inspect itself moves the boundary of the five most recent results.
          // Recheck eligibility against all candidates, not just the next preview.
          const selected = review.candidates.filter(({ id }) => ids.includes(id));
          if (!ids.length || selected.length !== ids.length)
            throw new Error("Supply distinct eligible result IDs from inspect. Nothing was marked.");
          const tokens = selected.reduce((sum, item) => sum + item.savings, 0);
          // Append only after the whole batch is valid. A custom entry is branch-local
          // and durable, but never participates in Pi's model-facing projection.
          pi.appendEntry(RESULT_MARK, { ids });
          return {
            content: [
              {
                type: "text",
                text: `Marked ${ids.length} result${ids.length === 1 ? "" : "s"} (~${tokens} tokens) for priority cleanup. Context remains unchanged until automatic cleanup runs.`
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
    if (!options.capacityNotice) return;
    // The preceding tool-result hook may already have freed space in this batch.
    const trimmed = event.entries.some((entry) => entry.type === "context_edit");
    const usage = ctx.getContextUsage();
    const budget = currentBudget(
      pi,
      ctx,
      trimmed && usage ? { ...usage, tokens: projectedSize(event.context.contextMessages) } : usage
    );
    if (!budget || budget.usedTokens <= budget.noticeAt) return;
    const branch = ctx.sessionManager.getBranch();
    const current = latestWindow(branch);
    const inWindow = branch.slice(current ? branch.indexOf(current) + 1 : 0).reverse();
    const previous = inWindow.find(
      (entry) => entry.type === "custom_message" && entry.customType === CONTEXT_CAPACITY_NOTICE
    );
    const urgent = budget.pressure;
    if (previous?.type === "custom_message" && (!urgent || previous.details === "handoff")) return;
    // Never ask the model to inspect the list it just received. Keep the
    // handoff warning independent of whether the model reviewed on its own.
    if (!urgent && event.toolResults.some(offeredReview)) return;
    let advice: CapacityAdvice = { kind: "automatic" };
    if (urgent) advice = { kind: "handoff" };
    else if (!trimmed && options.folding) advice = options.folding.advice(ctx, event, budget);
    if (
      advice.kind === "review" &&
      inWindow.some(
        (e) => e.type === "message" && e.message.role === "toolResult" && offeredReview(e.message)
      )
    )
      advice = { kind: "automatic" };
    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message",
          customType: CONTEXT_CAPACITY_NOTICE,
          content: options.capacityNotice(
            Math.max(0, budget.windowTokens - budget.usedTokens),
            advice,
            budget.remainingTokens
          ),
          details: advice.kind,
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

const RECENT_RESULTS = 5;
/**
 * A step can read dozens of files, so a count alone would clear what the model
 * has just read and not used yet. Results of these steps wait as well, and
 * those of the step that just ended wait longest: see planCleanup.
 */
const RECENT_STEPS = 3;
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
  /** Main may change checkouts. Resolve relative paths against the directory at the time of the call. */
  directories?: (branch: readonly SessionEntry[]) => ReadonlyMap<string, string>;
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
  options: ToolResultTrimOptions,
  refetchable: ReadonlySet<string>
) {
  // The branch is the source of truth after a restart, a fork or a return to an earlier turn.
  const branch = ctx.sessionManager.getBranch();
  const edited = new Set<string>();
  const marked = new Set<string>();
  let requestsSinceEdit: number | null = null;
  for (const entry of branch) {
    if (entry.type === "context_edit") {
      edited.add(entry.targetId);
      requestsSinceEdit = 0;
    }
    if (entry.type === "model_change" || entry.type === "compaction") requestsSinceEdit = null;
    if (entry.type === "message" && entry.message.role === "assistant" && requestsSinceEdit !== null)
      requestsSinceEdit++;
    if (entry.type !== "custom" || entry.customType !== RESULT_MARK) continue;
    const data = entry.data as { ids?: unknown } | undefined;
    if (!Array.isArray(data?.ids)) continue;
    for (const id of data.ids) if (typeof id === "string") marked.add(id);
  }
  const directories = options.directories?.(branch);
  const readRecently = recentReadProtection(branch, ctx.model);
  const results: { id: string; message: ToolResultMessage; turn: number; cwd: string; prefix: number }[] = [];
  const calls = new Map<string, ToolCall>();
  let turn = 0;
  let projectedTokens = 0;
  for (const { sourceEntry, messages } of contextEntries) {
    for (const message of messages) {
      if (message.role === "assistant") {
        turn++;
        for (const part of message.content) if (part.type === "toolCall") calls.set(part.id, part);
      } else if (message.role === "toolResult") {
        const id = sourceEntry.id;
        results.push({ id, message, turn, cwd: directories?.get(id) ?? ctx.cwd, prefix: projectedTokens });
      }
      if (message.role !== "system") projectedTokens += estimateTokens(message);
    }
  }
  const kept =
    options.keep?.(
      results.map(({ message }) => message),
      branch
    ) ?? new Set();
  // A result that a later call with the same arguments showed again loses nothing when cleared.
  const seen = new Map<string, { latest: ToolResultMessage; count: number }>();
  const candidates = [];
  for (let index = results.length - 1; index >= 0; index--) {
    const { id, message, turn: resultTurn, cwd } = results[index];
    const call = calls.get(message.toolCallId);
    if (!call || call.name !== message.toolName || edited.has(id)) continue;
    const signature = `${cwd}\u0000${call.name}\u0000${JSON.stringify(call.arguments)}`;
    const newer = seen.get(signature);
    const laterCalls = newer?.count ?? 0;
    seen.set(signature, { latest: message, count: laterCalls + 1 });
    if (index >= results.length - RECENT_RESULTS || kept.has(message)) continue;
    const duplicate =
      newer?.latest.isError === message.isError &&
      JSON.stringify(newer.latest.content) === JSON.stringify(message.content);
    if (!duplicate && !marked.has(id) && readRecently.has(id)) continue;
    const spent = duplicate || marked.has(id);
    const content = [{ type: "text" as const, text: clearedResult(id) }];
    const savings = estimateTokens(message) - estimateTokens({ ...message, content });
    if (savings <= 0) continue;
    candidates.push({
      id,
      call,
      cwd,
      savings,
      suffixTokens: projectedTokens - results[index].prefix,
      content,
      turnsAgo: turn - resultTurn,
      isError: message.isError,
      marked: marked.has(id),
      duplicate,
      refetchable: refetchable.has(message.toolName),
      fresh: !spent && turn - resultTurn < RECENT_STEPS,
      unseen: !spent && turn === resultTurn,
      laterCalls,
      changed: newer !== undefined && !newer.latest.isError && !duplicate
    });
  }
  // Stable order within a cleanup priority: oldest first.
  return { candidates: candidates.reverse(), requestsSinceEdit };
}

type Candidate = ReturnType<typeof eligibleResults>["candidates"][number];

function offeredReview(message: ToolResultMessage) {
  if (message.toolName !== "clear_context" || message.isError) return false;
  const details = message.details as { candidates?: unknown } | undefined;
  return Array.isArray(details?.candidates) && details.candidates.length > 0;
}

function inspection(review: ReturnType<typeof reviewResults>, budget: ContextBudget, justOffered = false) {
  const { usedTokens: used, windowTokens: capacity } = budget;
  // An inspection must not tip the window into urgent cleanup and immediately
  // invalidate its own suggestions.
  const room = justOffered && used > budget.editAt ? 0 : budget.pressureAt - used;
  return previewResults(
    review,
    {
      used,
      capacity,
      remaining: Math.max(0, capacity - used),
      ...(budget.reservedTokens && { beforeHandoff: budget.remainingTokens })
    },
    room
  );
}

/** By the time we send a notice, a full-sized cleanup has already had its
 * chance. A mark can only change which results go into the next smaller batch. */
function nextBatchAdvice(results: Candidate[], budget: ContextBudget): CapacityAdvice {
  const goal = Math.max(budget.pressureMinimum, budget.pressureAt + 1 - budget.cleanupTarget);
  const review = reviewResults(results);
  const { cleanup } = review;
  if (cleanup.markedTokens + cleanup.duplicateTokens >= goal) return { kind: "automatic" };
  const recommended = new Set(inspection(review, budget).candidates.map((item) => item.id));
  let saved = 0;
  for (const item of results.sort((a, b) => cleanupPriority(a) - cleanupPriority(b))) {
    if (saved >= goal && recommended.has(item.id)) return { kind: "review", count: recommended.size };
    saved += item.savings;
  }
  return { kind: saved < budget.pressureMinimum ? "handoff" : "automatic" };
}

function editsForTurn(
  event: TurnEndEvent,
  ctx: ExtensionContext,
  options: ToolResultTrimOptions,
  refetchable: ReadonlySet<string>,
  budget: ContextBudget
): TurnEndEvent["entries"] {
  if (budget.usedTokens <= budget.editAt) return [];
  // The model has not yet seen this turn's preview. Give it one step to
  // choose a batch. Consecutive inspections and urgent pressure cannot wait.
  if (!budget.pressure && event.toolResults.some(offeredReview)) return [];
  const { candidates, requestsSinceEdit } = eligibleResults(
    event.context.contextEntries,
    ctx,
    options,
    refetchable
  );
  const usage = event.message.role === "assistant" ? event.message.usage : undefined;
  const cacheRead =
    usage && (usage.cacheRead > 0 || ("cacheReadReported" in usage && usage.cacheReadReported === true))
      ? usage.cacheRead
      : null;
  const plan = planCleanup(candidates, budget, cacheRead, requestsSinceEdit);
  if (!plan) return [];
  const { selected, ...estimates } = plan;
  const entries = selected.map(({ id, content }): ContextEditEntryDraft => ({
    type: "context_edit",
    targetId: id,
    replacement: { content }
  }));
  // One non-projected, numeric record per actual batch. No tool IDs or bodies.
  const data = { ...budget, ...estimates, cacheRead, requestsSinceEdit, results: entries.length };
  return [...entries, { type: "custom", customType: BUDGET_DECISION, data }];
}

/**
 * Keep tool results from crowding the window: a large result is archived
 * beside the session with a preview left in its place, and once the window
 * fills, old results are cleared in one batch.
 */
export function registerToolResultTrim(pi: ExtensionAPI, options: ToolResultTrimOptions = {}) {
  const refetchable = new Set<string>([...REFETCHABLE_TOOLS, ...(options.refetchable ?? [])]);
  // The first result sees the completed assistant usage. Pi already counts
  // earlier sequential results by the time later ones arrive, but persists
  // parallel results only after they all finish. Freeze one budget for both.
  let turn: ContextBudget | undefined;
  let spent = 0;
  const resetTurn = () => {
    turn = undefined;
    spent = 0;
  };
  pi.on("turn_start", resetTurn);
  pi.on("session_start", resetTurn);
  pi.on("session_compact", resetTurn);
  pi.on("model_select", resetTurn);
  pi.on("tool_result", async (event, ctx) => {
    // Nested tool calls feed script execution. Their outer result is sized separately.
    if (event.parentToolCallId) return;
    if (ctx.model) turn ??= currentBudget(pi, ctx);
    const { toolName, toolCallId, content, isError } = event;
    const images = content.filter((block) => block.type === "image");
    const imageTokens = images.length
      ? estimateTokens({ role: "toolResult", toolName, toolCallId, content: images, isError, timestamp: 0 })
      : 0;
    const allowance = turn ? Math.max(0, resultAllowance(turn, spent) - imageTokens) : undefined;
    spent += imageTokens;
    // Never turn a recovered page into another archive. Control receipts
    // already bound their own previews and must stay valid JSON.
    const paged =
      toolName === "read_history" || (toolName === "session_notes" && event.input.action === "read");
    if (paged || toolName === "clear_context" || !ctx.sessionManager.getSessionFile()) {
      const page = paged && allowance !== undefined ? fitHistoryPage(content, allowance) : undefined;
      spent += textTokens(
        (page ?? content).flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n")
      );
      return page ? { content: page } : undefined;
    }
    const result = prepareToolResult(event, allowance);
    // Reserve synchronously, before a parallel result can claim this space.
    spent += result.tokens;
    if (!result.save) return;
    await result.save(sessionDataDirectory(ctx.sessionManager));
    return result.replacement;
  });
  pi.on("turn_end", (event, ctx) => {
    if (event.outcome !== "completed") return;
    const budget = currentBudget(pi, ctx);
    if (!budget) return;
    const entries = editsForTurn(event, ctx, options, refetchable, budget);
    if (entries.length) return { entries: [...event.entries, ...entries] };
  });
  return {
    advice(ctx: ExtensionContext, event: TurnEndEvent, budget: ContextBudget) {
      return nextBatchAdvice(
        eligibleResults(event.context.contextEntries, ctx, options, refetchable).candidates,
        budget
      );
    },
    review(ctx: ExtensionContext) {
      const projection = ctx.sessionManager.buildSessionProjection();
      const { candidates } = eligibleResults(projection.entries, ctx, options, refetchable);
      const last = projection.messages
        .slice()
        .reverse()
        .find((m) => m.role === "toolResult" || m.role === "user");
      return {
        ...reviewResults(candidates),
        justOffered: last?.role === "toolResult" && offeredReview(last)
      };
    }
  };
}
