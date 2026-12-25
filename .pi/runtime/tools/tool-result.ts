import type { RuntimeToolResult } from "../helpers.ts";

/** A tool answer the model reads as JSON and the conversation keeps as details. */
export function jsonResult(payload: Record<string, unknown>, isError = false): RuntimeToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    details: payload,
    ...(isError ? { isError: true } : {})
  };
}
