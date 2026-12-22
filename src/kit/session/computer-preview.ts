import { maySendInput } from "../computer/input-effects.js";

const tools = new Set([
  "computer_status",
  "computer_discover",
  "computer_select",
  "computer_open_app",
  "computer_act",
  "computer_wait",
  "computer_observe",
  "browser_handoff",
  "browser_act",
  "browser_observe",
  "browser_wait",
  "browser_open",
  "browser_close",
  "cua_script"
]);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

// Copy host metadata only. In particular never use the script's value, its logs
// or fragments of a page's text to infer what the host dispatched.
function facts(value: unknown, fields: string) {
  const out: Record<string, unknown> = {};
  if (isRecord(value))
    for (const key of fields.split(" ")) {
      const item = value[key];
      if (
        typeof item === "boolean" ||
        typeof item === "number" ||
        (typeof item === "string" && item.length <= 256)
      )
        out[key] = item;
    }
  return out;
}
const targetKeys = "sessionId pageId sourcePageId workingPageId pageKind stateOrigin urlDiverged";
const resultKeys =
  "requestId dispatchStatus requiresObservation status errorCode next checkStatus checked valueMatchesInput vmReset";
function summary(value: Record<string, unknown>) {
  const out = facts(value, targetKeys + " " + resultKeys + " observationId nextCursor cursorKind truncated");
  if (isRecord(value.targetCheck)) out.targetCheck = facts(value.targetCheck, "status moved");
  for (const key of ["currentTarget", "followedWindow", "session", "check", "parts", "receipt", "coverage"]) {
    const field = value[key];
    if (field === null) out[key] = null;
    if (isRecord(field))
      out[key] = facts(
        field,
        targetKeys +
          " " +
          resultKeys +
          " kind reason waitedMs type key matches scope partial virtual available"
      );
  }
  if (Array.isArray(value.actionTypes))
    out.actionTypes = value.actionTypes
      .filter((type) => typeof type === "string" && type.length <= 32)
      .slice(0, 32);
  return out;
}

/** Always leave the archive path as the first line for read_history and forks. */
export function computerPreview(name: string, details: unknown, path: string) {
  if (!tools.has(name) || !isRecord(details)) return;
  const out = summary(details);
  if (isRecord(details.observation)) out.observation = summary(details.observation);
  if (name === "cua_script" && Array.isArray(details.calls)) {
    if (isRecord(details.recovery))
      out.recovery = facts(details.recovery, "pageId pageKind basis scope filtered partial");
    const inputs = details.calls
      .filter(isRecord)
      .filter((call) => typeof call.toolName === "string" && maySendInput(call.toolName, call.operation));
    out.inputCount = inputs.length;
    const calls: unknown[] = [];
    for (const call of inputs.slice().reverse()) {
      const item = { ...facts(call, "step action operation toolName"), ...summary(call) };
      if (JSON.stringify([item, ...calls]).length > 6500) break;
      calls.unshift(item);
    }
    out.recentInputs = calls;
  }
  const hint = name.startsWith("computer_")
    ? " Use computer_observe with a smaller maxElements for fresh controls."
    : " Observe the current target before further input.";
  return `${JSON.stringify(out)}\nFull evidence: read_history(${JSON.stringify({ id: path })}).${hint}`;
}
