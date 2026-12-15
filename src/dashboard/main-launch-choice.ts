import { join } from "node:path";
import { normalizeReasoningEffort } from "../kit/model/model-settings.js";
import { whenMissing } from "../platform/missing-file.js";
import { mainInputPath, readMainInput } from "../runtime/main-continuation.js";
import { connectionIdOf } from "../runtime/model-providers.js";
import type { ModelRoleRequest } from "../runtime/role-models.js";
import { readRunLedger } from "../runtime/run-ledger-read.js";
import type { MainLaunchOptions } from "./run-service-contracts.js";
import type { TaskLocation } from "./workspace-directory.js";

/** A summary or title that falls back to Main belongs to this conversation too. */
export function conversationModelRequest(task: TaskLocation["task"]): ModelRoleRequest {
  return {
    projectDirectory: task.projectDirectory,
    ...(task.mainSelection ? { model: task.model, ...task.mainSelection } : { taskModel: task.model })
  };
}

/** Old Tasks only recorded the chosen provider on the launch and the latest level on the input. */
async function previousChoice({ task, workspaceRoot }: TaskLocation, runId: string, model: string) {
  const ledger = join(workspaceRoot, task.taskId, "runs", runId, "run_events.jsonl");
  const [input, events] = await Promise.all([
    readMainInput(mainInputPath(workspaceRoot, task.taskId, runId)),
    readRunLedger(ledger).catch(whenMissing([]))
  ]);
  const last = events.reverse().find((event) => event.type === "main.run_spawned")?.payload?.modelSelection;
  const selection = last?.model === model ? last : undefined;
  const level = input?.thinkingLevel ?? selection?.thinkingLevel;
  return {
    profileId:
      typeof selection?.connectionId === "string" ? connectionIdOf(selection.connectionId, model) : undefined,
    thinkingLevel: level === undefined ? undefined : normalizeReasoningEffort(level, "thinkingLevel")
  };
}

/** Resolve once, before a turn can be handed to a resident, queued or started in a new process. */
export async function withConversationChoice(
  location: TaskLocation,
  options: MainLaunchOptions
): Promise<MainLaunchOptions> {
  const { task } = location;
  const { requestedModel, submission, retryRequestId } = options;
  if (!task.model) return options;
  if (submission?.profileId && submission.profileId !== task.mainSelection?.profileId) return options;
  if (requestedModel && requestedModel !== task.model) return options;
  const wake =
    options.resume &&
    (!options.prompt.trim() || submission?.origin === "internal" || submission?.source === "inbox");
  const choice =
    task.mainSelection ??
    (wake && task.activeRunId ? await previousChoice(location, task.activeRunId, task.model) : undefined);
  if (!choice) return options;
  return {
    ...options,
    // An exact retry still takes its model and request body from the original snapshot.
    ...(!retryRequestId ? { requestedModel: task.model } : {}),
    submission: {
      ...submission,
      ...(choice.profileId ? { profileId: choice.profileId } : {}),
      ...(!submission?.thinkingLevel && choice.thinkingLevel ? { thinkingLevel: choice.thinkingLevel } : {})
    }
  };
}
