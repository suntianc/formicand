// Only these requests are known to send no user input. A newly added operation
// must not silently turn an interrupted write into a safe-to-retry read.
const reads = new Set(["list", "observe", "screenshot", "wait_for_handoff"]);
const actions = new Set([
  "computer_act",
  "computer_open_app",
  "browser_act",
  "browser_open",
  "browser_close"
]);

export function maySendInput(toolName: string, operation?: unknown) {
  if (toolName === "browser_handoff") return typeof operation !== "string" || !reads.has(operation);
  return actions.has(toolName);
}
