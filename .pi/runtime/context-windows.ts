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
  {
    onProgress,
    folding
  }: {
    onProgress?: (progress: WindowProgress) => void;
    folding?: import("../../dist/src/kit/session/context-windows.js").ContextWindowOptions["folding"];
  } = {}
) {
  return registerKitContextWindows(pi, {
    ...(onProgress ? { onProgress } : {}),
    folding,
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
      `Context capacity: about ${remaining} tokens remain. Use clear_context inspect to find large completed results. Fold only finished steps or save essential constraints and next steps with session_notes.${pi.getActiveTools().includes("memory") ? " Save to memory what a later session would still need." : ""}`,
    clearContextTool:
      "inspect lists eligible result IDs, file names for reads, savings and remaining tokens. Select IDs directly from inspect. fold with ids and a short summary removes finished outputs from the active context only. Originals remain in read_history. window (default) starts a new window after this step. Save essential working notes first."
  });
}
