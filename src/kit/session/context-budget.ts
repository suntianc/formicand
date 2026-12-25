/** Pi sizes text at four UTF-16 code units per token. Use UTF-8 bytes
 * for admission so non-ASCII output consumes a more conservative share. */
export const LARGE_RESULT_CHARS = 20_000;
export const textTokens = (text: string) => Math.ceil(Buffer.byteLength(text) / 4);

const REPLY_TOKENS = 8192;

/** Pi resolves these fields for the selected provider/model before we size the window. */
interface Compaction {
  enabled: boolean;
  reserveTokens: number;
}

/**
 * All quantities here are tokens. Pi triggers strictly above W - R. When
 * compaction is off, the physical window is still a finite working budget.
 * Crossing a threshold never changes Pi's reserve or requests a model call.
 */
export function contextBudget(windowTokens: number, usedTokens: number, compaction: Compaction, growth = 0) {
  const reservedTokens = compaction.enabled ? compaction.reserveTokens : 0;
  const effectiveTokens = Math.max(0, windowTokens - reservedTokens);
  const remainingTokens = Math.max(0, effectiveTokens - usedTokens);
  // Recent growth may only increase the fixed working reserve, never borrow it.
  const bufferTokens = Math.min(Math.max(REPLY_TOKENS, growth), Math.ceil(effectiveTokens * 0.2));
  // The most the next request may carry: Pi hands off above W - R, and with
  // little or no reserve the reply still needs room.
  const inputLimit = Math.min(
    effectiveTokens,
    windowTokens - Math.min(REPLY_TOKENS, Math.ceil(windowTokens * 0.2))
  );
  const pressureAt = Math.min(Math.floor(windowTokens * 0.82), effectiveTokens - bufferTokens);
  const noticeAt = Math.min(Math.floor(windowTokens * 0.75), Math.floor(pressureAt * 0.9));
  // Keep the established 100K / half-window start and half-batch minimum
  // where they fit. Even a very large model override must leave pressure reachable.
  const editAt = Math.min(100_000, Math.floor(windowTokens / 2), noticeAt);
  const normalMinimum = Math.max(1, Math.ceil(editAt / 2));
  const pressureMinimum = Math.min(normalMinimum, Math.max(512, Math.ceil(windowTokens * 0.05)));
  const pressure = usedTokens > pressureAt;
  const minimumSavings = pressure ? pressureMinimum : normalMinimum;
  // Leave at least a pressure batch of headroom. With automatic handoff
  // enabled, aim further down, at 70% of what can be used before it.
  const cleanupTarget = Math.max(
    0,
    Math.min(
      pressureAt - pressureMinimum,
      compaction.enabled ? Math.floor(effectiveTokens * 0.7) : pressureAt
    )
  );
  // A step may fill what is left before the working buffer, however many
  // results it takes. Only a filling window tightens a single result further
  // than LARGE_RESULT_CHARS.
  const occupancy = effectiveTokens ? usedTokens / effectiveTokens : 1;
  const cap = occupancy < 0.7 ? Infinity : occupancy < 0.85 ? 2500 : 1250;
  const turnBudget = remainingTokens - Math.min(bufferTokens, Math.ceil(remainingTokens / 2));
  const resultBudget = Math.min(cap, Math.floor(turnBudget / 2));
  return {
    windowTokens,
    reservedTokens,
    effectiveTokens,
    usedTokens,
    remainingTokens,
    bufferTokens,
    inputLimit,
    noticeAt,
    pressureAt,
    editAt,
    pressure,
    pressureMinimum,
    minimumSavings,
    cleanupTarget,
    resultBudget,
    turnBudget,
    targetSavings: Math.max(minimumSavings, usedTokens - cleanupTarget)
  };
}

export type ContextBudget = ReturnType<typeof contextBudget>;

/** Parallel results draw on one step budget in the order they arrive. Dividing
 * it by their number would cut every one of them, and the model answers that by
 * reading in ever smaller pieces. Never charge a tool's raw, archived body. */
export function resultAllowance(budget: ContextBudget, spent: number) {
  return Math.max(0, Math.min(budget.resultBudget, budget.turnBudget - spent));
}

interface CleanupCandidate {
  savings: number;
  /** Estimated tokens from this result through the end of the current projection. */
  suffixTokens: number;
  marked: boolean;
  duplicate: boolean;
  refetchable: boolean;
  /** From one of the latest steps: the model may still be working from it. */
  fresh: boolean;
  /** From the step that just ended: no request has carried it to the model yet. */
  unseen: boolean;
}

export const cleanupPriority = (item: CleanupCandidate) =>
  item.marked ? 0 : item.duplicate ? 1 : item.refetchable ? 2 : 3;

function batch<T extends CleanupCandidate>(
  ordered: T[],
  budget: ContextBudget,
  cacheRead: number | null,
  goal = budget.targetSavings
) {
  const selected: T[] = [];
  let estimatedSavings = 0;
  let earliest = budget.usedTokens;
  for (const item of ordered) {
    selected.push(item);
    estimatedSavings += item.savings;
    earliest = Math.min(earliest, Math.max(0, budget.usedTokens - item.suffixTokens));
    if (estimatedSavings >= goal) break;
  }
  // A prefix hit on the last request is evidence for only that part of
  // the suffix. No receipt means unknown, not zero-cost cache rebuilding.
  const estimatedSuffix = Math.max(0, budget.usedTokens - earliest - estimatedSavings);
  const estimatedRewrite =
    cacheRead === null ? null : Math.min(estimatedSuffix, Math.max(0, cacheRead - earliest));
  return { selected, estimatedSavings, estimatedPrefix: earliest, estimatedSuffix, estimatedRewrite };
}

/** Compare two stable priority orders without moving a result across a priority boundary. */
export function planCleanup<T extends CleanupCandidate>(
  candidates: readonly T[],
  budget: ContextBudget,
  cacheRead: number | null,
  requestsSinceEdit: number | null
) {
  if (budget.usedTokens <= budget.editAt) return;
  if (!budget.pressure && requestsSinceEdit !== null && requestsSinceEdit <= 2) return;
  const byPriority = (a: T, b: T) => cleanupPriority(a) - cleanupPriority(b);
  const settled = candidates.filter((item) => !item.fresh);
  const ordered = [...settled].sort(byPriority);
  let plan = batch(ordered, budget, cacheRead);
  // Past the pressure line the next request may still fit. Above zero, it does not.
  const overflow = budget.usedTokens - budget.inputLimit;
  if (budget.pressure && plan.estimatedSavings < Math.max(budget.minimumSavings, overflow)) {
    ordered.push(...candidates.filter((item) => item.fresh && !item.unseen).sort(byPriority));
    plan = batch(ordered, budget, cacheRead);
  }
  if (plan.estimatedSavings < overflow) {
    // Results the model has never seen go last, and only as many as the gap takes.
    const unseen = candidates.filter((item) => item.unseen).sort(byPriority);
    const rescue = batch([...ordered, ...unseen], budget, cacheRead, overflow);
    // If even that cannot avoid a handoff, leave them whole for its summary.
    const handoff =
      budget.reservedTokens > 0 && budget.usedTokens - rescue.estimatedSavings > budget.effectiveTokens;
    if (!handoff) plan = rescue;
  }
  // A small batch is not worth rebuilding the cache, unless it makes the next request fit.
  const fits = overflow > 0 && plan.estimatedSavings >= overflow;
  if (plan.estimatedSavings < budget.minimumSavings && !fits) return;
  if (!budget.pressure && plan.estimatedRewrite !== null && plan.estimatedRewrite > 0) {
    const later = batch([...settled].reverse().sort(byPriority), budget, cacheRead);
    if (
      later.estimatedPrefix > plan.estimatedPrefix &&
      later.estimatedRewrite !== null &&
      later.estimatedRewrite < plan.estimatedRewrite
    )
      plan = later;
    // Below notice, wait if even two more requests would not repay this rewrite.
    if (
      budget.usedTokens <= budget.noticeAt &&
      plan.estimatedRewrite !== null &&
      plan.estimatedRewrite > 2 * plan.estimatedSavings
    )
      return;
  }
  return plan;
}
