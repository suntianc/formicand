import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerContextWindows as registerKitContextWindows } from "../../dist/src/kit/session/context-windows.js";
import type { SummaryModel } from "../../dist/src/kit/session/handoff-summary.js";
import type { WindowProgress } from "../../dist/src/kit/session/context-windows.js";
import {
  SUMMARY_INSTRUCTIONS,
  sessionHandoff,
  type HandoffScope
} from "../../dist/src/runtime/session-handoff.js";
import { roleCompletion } from "../../dist/src/runtime/role-completion.js";
import { resolveUtilityModel } from "../../dist/src/runtime/utility-model.js";
import { loadConfig } from "./helpers.ts";

/**
 * The host's utility model, read from the saved settings at each window
 * change so a resident process follows a change without restarting.
 */
function utilityModel(): SummaryModel | undefined {
  try {
    const selection = resolveUtilityModel(loadConfig());
    return (
      selection && { complete: roleCompletion(selection), contextWindow: selection.profile.contextWindow }
    );
  } catch (error) {
    console.warn(
      "[Formicand] The utility model is unusable; using the session's model:",
      error instanceof Error ? error.message : String(error)
    );
  }
}

/** Formicand's context windows: its records on the handoff page, session notes and memory. */
export function registerContextWindows(
  pi: ExtensionAPI,
  scope: HandoffScope,
  { onProgress }: { onProgress?: (progress: WindowProgress) => void } = {}
) {
  return registerKitContextWindows(pi, {
    ...(onProgress ? { onProgress } : {}),
    summaryInstructions: SUMMARY_INSTRUCTIONS,
    summaryModel: utilityModel,
    handoff: ({ ctx, ...rest }) =>
      sessionHandoff({
        session: ctx.sessionManager,
        entries: ctx.sessionManager.getBranch(),
        scope,
        ...rest
      }),
    capacityNotice: (remaining) =>
      `Context capacity: about ${remaining} tokens remain. Use session_notes to save constraints, progress and next steps before the window changes.${pi.getActiveTools().includes("memory") ? " Save to memory what a later session would still need." : ""}`,
    clearContextTool:
      "Start a fresh context window after this step. Save working notes first with session_notes. Earlier entries remain available through search_history and read_history."
  });
}
