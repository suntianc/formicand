import { counts } from "./cache-pricing.mjs";

/** Count observable cleanup and recovery, without exporting arguments, paths or result text. */
export function contextActivity(entries) {
  const calls = new Map();
  const latest = new Map();
  const cleared = new Set();
  const marked = new Set();
  const readWindow = new Map();
  const stats = {
    managementCalls: 0,
    inspections: 0,
    maxShown: 0,
    maxCandidates: 0,
    maxSelectedRank: 0,
    marked: 0,
    released: 0,
    markedReleased: 0,
    historyReads: 0,
    repeatedReads: 0,
    repeatedCommands: 0,
    filesReopenedAfterHandoff: 0
  };
  let pendingBatch,
    lastAssistant,
    directory,
    window = 0,
    preview = [];
  for (const entry of entries) {
    if (entry.type === "compaction" || entry.type === "model_change") pendingBatch = undefined;
    if (entry.type === "custom" && entry.customType === "formicand-context-budget") {
      // Only known numeric fields leave the transcript. The next uncached
      // input is an observation, not a cost attributable to this edit.
      pendingBatch = { nextMiss: null };
      for (const key of [
        "usedTokens",
        "effectiveTokens",
        "pressureAt",
        "targetSavings",
        "estimatedSavings",
        "estimatedPrefix",
        "estimatedSuffix",
        "estimatedRewrite",
        "cacheRead",
        "requestsSinceEdit",
        "results"
      ]) {
        const value = entry.data?.[key];
        pendingBatch[key] = Number.isSafeInteger(value) && value >= 0 ? value : null;
      }
      (stats.batches ??= []).push(pendingBatch);
    }
    if (entry.type === "compaction") {
      // Replaying an observation after a handoff has a different cause.
      latest.clear();
      window++;
      preview = [];
    }
    if (entry.type === "custom" && entry.customType === "formicand-working-directory")
      directory = entry.data.current?.directory;
    if (entry.type === "custom" && entry.customType === "formicand-context-mark") {
      for (const id of entry.data.ids) {
        marked.add(id);
        stats.maxSelectedRank = Math.max(
          stats.maxSelectedRank,
          preview.findIndex((item) => item.id === id) + 1
        );
      }
    }
    if (entry.type === "context_edit") cleared.add(entry.targetId);
    const message = entry.message;
    if (message?.role === "assistant") {
      if (pendingBatch) {
        if (message.provider === lastAssistant?.provider && message.model === lastAssistant?.model)
          pendingBatch.nextMiss = counts(message.usage).miss;
        pendingBatch = undefined;
      }
      lastAssistant = message;
      for (const part of message.content) {
        if (part.type !== "toolCall") continue;
        calls.set(part.id, part);
        if (part.name === "clear_context") stats.managementCalls++;
      }
    }
    if (message?.role !== "toolResult" || message.isError) continue;
    const call = calls.get(message.toolCallId);
    if (!call) continue;
    if (call.name === "clear_context" && call.arguments.action === "inspect") {
      preview = message.details.candidates;
      stats.inspections++;
      stats.maxShown = Math.max(stats.maxShown, preview.length);
      const total = message.details.cleanup?.candidateCount;
      stats.maxCandidates =
        total === undefined || stats.maxCandidates === null ? null : Math.max(stats.maxCandidates, total);
    }
    if (call.name === "read_history" && !call.arguments.session && cleared.has(call.arguments.id))
      stats.historyReads++;
    if (!["read", "bash", "powershell"].includes(call.name)) continue;
    if (call.name === "read") {
      const file = JSON.stringify([directory, call.arguments.path]);
      // Ranges may change on a re-read. Count each path once per new window.
      if (readWindow.has(file) && readWindow.get(file) !== window) stats.filesReopenedAfterHandoff++;
      readWindow.set(file, window);
    }
    const signature = JSON.stringify([directory, call.name, call.arguments]);
    if (cleared.has(latest.get(signature))) {
      if (call.name === "read") stats.repeatedReads++;
      else stats.repeatedCommands++;
    }
    latest.set(signature, entry.id);
  }
  stats.marked = marked.size;
  stats.released = cleared.size;
  stats.markedReleased = [...marked].filter((id) => cleared.has(id)).length;
  return stats;
}
