import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";

type ModelKey = { provider: string; id: string };

function changedModel(message: AssistantMessage, model: ModelKey | undefined) {
  return model && (message.provider !== model.provider || message.model !== model.id);
}

/** Pi input excludes both cache fields. A missing receipt is not a zero-size request. */
function inputTokens(usage: Usage | undefined) {
  if (!usage) return;
  const { input, cacheRead, cacheWrite } = usage;
  const total = input + cacheRead + cacheWrite;
  return Number.isSafeInteger(total) && total > 0 ? total : undefined;
}

/** Recent two-request input growth, on this branch and model only. Never
 * compare across an edit, a handoff, or a gap in the provider's usage. */
export function recentGrowth(branch: readonly SessionEntry[], model?: ModelKey) {
  const samples: number[] = [];
  const inputs: number[] = [];
  for (let i = branch.length - 1; i >= 0 && inputs.length < 18; i--) {
    const entry = branch[i];
    if (entry.type === "model_change" || entry.type === "compaction" || entry.type === "context_edit") break;
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    if (changedModel(entry.message, model) || ["aborted", "error"].includes(entry.message.stopReason)) break;
    const input = inputTokens(entry.message.usage);
    if (input === undefined) break;
    if (inputs.length >= 2) {
      const growth = inputs[inputs.length - 2] - input;
      if (growth >= 0) samples.push(growth);
    }
    inputs.push(input);
  }
  // Lower order statistic for P90: one isolated spike need not move the line.
  samples.sort((a, b) => a - b);
  return samples.length < 2 ? 0 : samples[Math.floor(0.9 * (samples.length - 1))];
}

const READ_TURNS = 2;
const REPEATED_READ_TURNS = 4;
const MAX_PROTECTION_TURNS = 6;

/** Successful read_history receipts use the original entry ID even when
 * requested by archive path. Project reads belong to a different namespace. */
export function recentReadProtection(branch: readonly SessionEntry[], model?: ModelKey) {
  const sources = new Map<string, { latest: number; earliest: number; pages: string[]; localId?: string }>();
  let age = 0;
  let end = branch.length;
  for (let i = branch.length - 1; i >= 0 && age <= MAX_PROTECTION_TURNS + REPEATED_READ_TURNS; i--) {
    const entry = branch[i];
    if (entry.type === "model_change" || entry.type === "compaction") break;
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    if (changedModel(entry.message, model)) break;
    // Associate every parallel read with the model that requested it.
    for (let j = i + 1; j < end; j++) {
      const result = branch[j];
      if (result.type !== "message") continue;
      const message = result.message;
      if (message.role !== "toolResult" || message.toolName !== "read_history" || message.isError) continue;
      const details = message.details as { id?: unknown; session?: unknown } | undefined;
      if (typeof details?.id !== "string") continue;
      const session = typeof details.session === "string" ? details.session : undefined;
      const key = JSON.stringify([session, details.id]);
      const source = sources.get(key);
      if (source) {
        // After a quiet period, a fresh read starts its own protection period.
        if (age - source.earliest > REPEATED_READ_TURNS) continue;
        source.earliest = age;
        source.pages.push(result.id);
      } else if (age <= REPEATED_READ_TURNS) {
        sources.set(key, {
          latest: age,
          earliest: age,
          pages: [result.id],
          localId: session ? undefined : details.id
        });
      }
    }
    end = i;
    age++;
  }
  const protectedIds = new Set<string>();
  for (const { latest, earliest, pages, localId } of sources.values()) {
    // Repeated reads buy more time, but cannot perpetually renew the same pin.
    if (earliest > MAX_PROTECTION_TURNS || latest > (pages.length > 1 ? REPEATED_READ_TURNS : READ_TURNS))
      continue;
    if (localId) protectedIds.add(localId);
    for (const id of pages) protectedIds.add(id);
  }
  return protectedIds;
}
