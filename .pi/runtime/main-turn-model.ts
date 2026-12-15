import { readQueuedUserTurn } from "../../dist/src/runtime/queued-user-turn.js";
import type { BeforeAgentStartEvent } from "@earendil-works/pi-coding-agent";
import { readAcceptedMainMessage } from "../../dist/src/runtime/main-message-edit.js";
import { createFormicandModel } from "../../dist/src/kit/model/model-profile.js";
import { withEndpointLimits } from "../../dist/src/kit/model/model-catalog.js";
import { MAIN_TURN_MODEL, resolveMainTurnModel } from "../../dist/src/runtime/main-turn-model.js";
import type { PiThinkingLevel } from "../../dist/src/kit/model/model-settings.js";
import { errorMessage, loadConfig } from "./helpers.ts";
type TurnModel = ReturnType<typeof createFormicandModel>;
export async function savedTurnModel(
  event: BeforeAgentStartEvent,
  workspaceRoot: string,
  taskId: string,
  projectDirectory: string,
  currentLevel: PiThinkingLevel
) {
  const saved = loadConfig();
  const identity = event.messageType === "user" ? readQueuedUserTurn(event.prompt) : undefined;
  // An explicit level belongs to the message that opened this turn. The
  // Run's input file only names the newest accepted message, so a message
  // queued after this one must not replace the level this turn picked.
  const accepted = identity
    ? await readAcceptedMainMessage(workspaceRoot, taskId, identity.messageId).catch((error) => {
        // A record this turn cannot use only drops its optional level: the
        // saved connection's own level still applies to the turn.
        console.error(`[Formicand] Turn input record: ${errorMessage(error)}`);
        return undefined;
      })
    : undefined;
  // An answer or callback has no composer message of its own. Keep the
  // level of the turn being continued instead of reapplying Main's default.
  const explicitLevel =
    accepted?.thinkingLevel ?? (!identity || process.env[MAIN_TURN_MODEL] ? currentLevel : undefined);
  const selection = resolveMainTurnModel(saved, {
    ...(explicitLevel ? { thinkingLevel: explicitLevel } : {}),
    projectDirectory
  });
  if (!selection) return;
  // The launch applied the endpoint's own limits to this connection; the
  // turn must not re-resolve from the host file alone, which would drop the
  // advertised output cap, context window and image support.
  const turn = await withEndpointLimits(selection, saved);
  const next = createFormicandModel({
    baseUrl: turn.baseUrl,
    connectionId: turn.connectionId || process.env.FORMICAND_CONNECTION_ID,
    api: turn.profile.api,
    model: turn.model,
    maxTokens: turn.profile.mainMaxTokens,
    contextWindow: turn.profile.contextWindow,
    supportsImages: turn.supportsImages,
    supportsReasoningEffort: turn.profile.supportsReasoningEffort
  });
  return { turn, model: next };
}
export function turnModelChanged(currentModel: TurnModel | undefined, next: TurnModel) {
  return (
    !currentModel ||
    currentModel.provider !== next.provider ||
    currentModel.id !== next.id ||
    currentModel.api !== next.api ||
    currentModel.baseUrl !== next.baseUrl ||
    currentModel.reasoning !== next.reasoning ||
    currentModel.maxTokens !== next.maxTokens ||
    currentModel.contextWindow !== next.contextWindow ||
    currentModel.input.join(",") !== next.input.join(",") ||
    JSON.stringify(currentModel.compat) !== JSON.stringify(next.compat)
  );
}
