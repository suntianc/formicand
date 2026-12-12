import type { PiRecord } from "./pi-rpc.js";

/**
 * One step of a turn as the desktop shows it: a Pi session record cut down to
 * what Formicand's conversation view reads, stamped with when it happened.
 */
export type ActivityRecord = { type: string; occurredAt: string } & Record<string, unknown>;

/** Past this many characters a string the conversation view shows is cut short. */
const CLIP_CHARS = 4_000;
/** A thought is read in full more often than a tool's output, so it keeps more. */
const THOUGHT_CHARS = 20_000;
const CLIP_ITEMS = 100;
const CLIP_DEPTH = 6;
const SOURCE_TITLE_CHARS = 200;

function clipText(text: string, limit = CLIP_CHARS): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** A tool's arguments or output, with long strings, long lists and deep nesting cut short. */
function clip(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return clipText(value);
  if (typeof value !== "object" || value === null) return value;
  if (depth >= CLIP_DEPTH) return "…";
  if (Array.isArray(value)) return value.slice(0, CLIP_ITEMS).map((item) => clip(item, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clip(item, depth + 1)]));
}

/** A content part of a message or tool result, without signatures or image bytes. */
function part(value: unknown): unknown {
  const item = value as Record<string, unknown>;
  if (item.type === "text") return { type: "text", text: String(item.text ?? "") };
  if (item.type === "thinking")
    return { type: "thinking", thinking: clipText(String(item.thinking ?? ""), THOUGHT_CHARS) };
  if (item.type === "toolCall")
    return { type: "toolCall", id: item.id, name: item.name, arguments: clip(item.arguments) };
  if (item.type === "image") return { type: "image", mimeType: item.mimeType };
  return { type: item.type };
}

/** What a tool gave back: its content parts, each text cut short. */
function toolResult(value: unknown): unknown {
  const content = (value as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return clip(value);
  return {
    content: content.map((item) => {
      const kept = part(item) as Record<string, unknown>;
      return kept.type === "text" ? { type: "text", text: clipText(String(kept.text)) } : kept;
    })
  };
}

/**
 * The page a `visit` read, as the reply's sources list shows it: its address
 * and title, from the tool's details rather than its output, which is cut short.
 */
function webSource(record: PiRecord): { source?: { url: string; title?: string } } {
  if (record.toolName !== "visit" || record.isError === true) return {};
  const details = (record.result as { details?: Record<string, unknown> } | undefined)?.details;
  if (typeof details?.url !== "string") return {};
  const title = typeof details.title === "string" ? details.title.replace(/\s+/g, " ").trim() : "";
  return { source: { url: details.url, ...(title ? { title: clipText(title, SOURCE_TITLE_CHARS) } : {}) } };
}

const ASSISTANT_UPDATES = new Set([
  "text_delta",
  "text_end",
  "thinking_delta",
  "thinking_end",
  "toolcall_start",
  "toolcall_delta",
  "toolcall_end"
]);

/**
 * A Pi record as the turn keeps or streams it: `keep` for the steps a client
 * reads back from history, `live` for the pieces of a message being written,
 * which its kept ending replaces. Anything else is left out.
 */
export function activityRecord(record: PiRecord): { record: ActivityRecord; keep: boolean } | undefined {
  const occurredAt = new Date().toISOString();
  const kept = (value: Record<string, unknown>) => ({
    record: { ...value, type: record.type, occurredAt },
    keep: true
  });
  switch (record.type) {
    case "turn_start":
    case "turn_end":
      return kept({});
    case "message_start":
    case "message_end": {
      const message = record.message as Record<string, unknown> | undefined;
      if (message?.role !== "assistant") return undefined;
      if (record.type === "message_start")
        return kept({ message: { role: "assistant", timestamp: message.timestamp } });
      return kept({
        message: {
          role: "assistant",
          content: Array.isArray(message.content) ? message.content.map(part) : [],
          stopReason: message.stopReason,
          ...(typeof message.errorMessage === "string" ? { errorMessage: message.errorMessage } : {}),
          timestamp: message.timestamp
        }
      });
    }
    case "message_update": {
      const update = record.assistantMessageEvent as Record<string, unknown> | undefined;
      if (typeof update?.type !== "string" || !ASSISTANT_UPDATES.has(update.type)) return undefined;
      const call = update.toolCall as Record<string, unknown> | undefined;
      return {
        record: {
          type: record.type,
          occurredAt,
          assistantMessageEvent: {
            type: update.type,
            contentIndex: update.contentIndex,
            ...(typeof update.delta === "string" ? { delta: update.delta } : {}),
            ...(typeof update.content === "string" ? { content: update.content } : {}),
            ...(call
              ? {
                  toolCall: {
                    id: call.id,
                    name: call.name,
                    ...(update.type === "toolcall_end" ? { arguments: clip(call.arguments) } : {})
                  }
                }
              : {})
          }
        },
        keep: false
      };
    }
    case "tool_execution_start":
      return kept({ toolCallId: record.toolCallId, toolName: record.toolName, args: clip(record.args) });
    case "tool_execution_end":
      return kept({
        toolCallId: record.toolCallId,
        toolName: record.toolName,
        result: toolResult(record.result),
        isError: record.isError === true,
        ...webSource(record)
      });
    case "auto_retry_start":
      return kept({
        attempt: record.attempt,
        maxAttempts: record.maxAttempts,
        errorMessage: typeof record.errorMessage === "string" ? clipText(record.errorMessage) : undefined
      });
    case "auto_retry_end":
      return kept({ success: record.success === true, attempt: record.attempt });
    default:
      return undefined;
  }
}

const TOOL_TARGET_CHARS = 200;

/** What a tool call works on, in one line: its command, path or pattern. */
export function toolTarget(args: unknown): string {
  const fields = (args ?? {}) as Record<string, unknown>;
  const value = [fields.command, fields.path, fields.pattern].find((item) => typeof item === "string");
  const line = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return line.length > TOOL_TARGET_CHARS ? `${line.slice(0, TOOL_TARGET_CHARS)}…` : line;
}
