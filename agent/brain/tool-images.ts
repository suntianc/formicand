import { imageParts, decodeToolImage, type ToolImageQuery } from "../../src/kit/tool-image.js";
import type { ActivityRecord } from "./activity.js";
import type { KeptEvent } from "./transcript.js";

// Queen keeps a compact transcript, without pictures. Keep recent image parts
// in memory only, keyed by the exact activity object that the transcript kept.
// Eviction or restarting Queen leaves the original caption in the conversation.
const limit = 32 * 1024 * 1024;
export class TurnImages {
  private readonly kept = new Map<ActivityRecord, { parts: Record<string, unknown>[]; size: number }>();
  private bytes = 0;

  remember(record: ActivityRecord, result: unknown) {
    const parts = imageParts(result).map(({ type, mimeType, data }) => ({ type, mimeType, data }));
    const size = parts.reduce((total, { data }) => total + (typeof data === "string" ? data.length : 0), 0);
    if (!size || size > limit) return;
    this.kept.set(record, { parts, size });
    this.bytes += size;
    for (const [key, entry] of this.kept) {
      if (this.bytes <= limit && this.kept.size <= 128) break;
      this.kept.delete(key);
      this.bytes -= entry.size;
    }
  }

  get(history: KeptEvent[], { runId, callId, index }: ToolImageQuery) {
    let match: ActivityRecord | undefined;
    for (const event of history) {
      if (
        event.type !== "activity" ||
        event.id !== runId ||
        event.record.type !== "tool_execution_end" ||
        event.record.toolCallId !== callId
      )
        continue;
      if (match) return;
      match = event.record;
    }
    const entry = match && this.kept.get(match);
    return entry && index < entry.parts.length ? decodeToolImage(entry.parts[index]) : undefined;
  }
}
