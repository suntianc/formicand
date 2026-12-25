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
    capacityNotice(remaining, advice, beforeHandoff) {
      const prefix =
        `Context capacity: about ${remaining} tokens remain. ` +
        (beforeHandoff < remaining ? `About ${beforeHandoff} before automatic handoff. ` : "");
      if (advice.kind === "review")
        return (
          prefix +
          `Automatic cleanup can prioritize finished work. If earlier outputs are no longer needed, use clear_context inspect once to review ${advice.count} suggestions. Use mark for one batch at most, skip uncertain results and continue the task.`
        );
      if (advice.kind === "automatic")
        return prefix + "Automatic cleanup is active. Continue your task without manual cleanup.";
      return (
        prefix +
        "Save essential decisions, constraints and next steps in session_notes before a possible window change. Leave cleanup to the runtime and continue your task." +
        (pi.getActiveTools().includes("memory")
          ? " Save to memory what a later session would still need."
          : "")
      );
    },
    clearContextTool:
      "Cleanup is automatic. inspect shows remaining capacity and recommended result IDs. Use mark with ids from inspect only for finished work. It changes priority, not capacity. Skip uncertain results and continue working after one batch. Recover originals via read_history. Use window explicitly for a fresh context after this step. Save essential notes in session_notes first."
  });
}
