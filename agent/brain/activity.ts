import { visitSource } from "../../src/kit/web/visit-source.js";
import type { PiRecord } from "./pi-rpc.js";
import { argumentSummary, clip, clipText, resultActivity } from "./tool-activity.js";

/**
 * One step of a turn as the desktop shows it: a Pi session record cut down to
 * what Formicand's conversation view reads, stamped with when it happened.
 */
export type ActivityRecord = { type: string; occurredAt: string } & Record<string, unknown>;

/** A thought is read in full more often than a tool's output, so it keeps more. */
const THOUGHT_CHARS = 20_000;
/** A content part of a message or tool result, without signatures or image bytes. */
function part(value: unknown): unknown {
  const item = value as Record<string, unknown>;
  if (item.type === "text") return { type: "text", text: String(item.text ?? "") };
  if (item.type === "thinking")
    return { type: "thinking", thinking: clipText(String(item.thinking ?? ""), THOUGHT_CHARS) };
  if (item.type === "toolCall")
    return {
      type: "toolCall",
      id: item.id,
      name: item.name,
      ...argumentSummary(item.name, item.arguments),
      arguments: clip(item.arguments)
    };
  if (item.type === "image") return { type: "image", mimeType: item.mimeType };
  return { type: item.type };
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
                    ...(update.type === "toolcall_end"
                      ? { ...argumentSummary(call.name, call.arguments), arguments: clip(call.arguments) }
                      : {})
                  }
                }
              : {})
          }
        },
        keep: false
      };
    }
    case "tool_execution_start":
      return kept({
        toolCallId: record.toolCallId,
        toolName: record.toolName,
        ...argumentSummary(record.toolName, record.args),
        args: clip(record.args)
      });
    case "tool_execution_end": {
      const source = visitSource(record);
      return kept({
        toolCallId: record.toolCallId,
        toolName: record.toolName,
        ...resultActivity(record),
        isError: record.isError === true,
        ...(source ? { source } : {})
      });
    }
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
