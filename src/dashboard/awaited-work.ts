import { join } from "node:path";
import { HumanRequestStore } from "../runtime/human.js";
import { readSleep } from "../runtime/main-sleep.js";
import { countOwedNotices } from "../runtime/owed-notices.js";
import { InboxStore } from "../runtime/scheduler.js";
import { SubagentQuestionStore } from "../runtime/subagent-questions.js";
import { listJobs } from "../tools/jobs.js";
import { hasUnreadTurn } from "./resident-main.js";
import type { RunServicePorts } from "./run-service-contracts.js";
import type { TaskLocation } from "./workspace-directory.js";

/** Where the Main of a Task's current Run keeps its background commands and its messages. */
export function mainFiles({ workspaceRoot, task }: TaskLocation) {
  if (!task.activeRunId) return undefined;
  const directory = join(workspaceRoot, task.taskId, "runs", task.activeRunId, "agents", "main");
  return {
    runId: task.activeRunId,
    jobsDirectory: join(directory, "jobs"),
    inbox: new InboxStore(join(directory, "inbox-store.json"))
  };
}

/** Whether a conversation whose turn ended still expects something, other than an answer, that will wake it. */
export async function awaitsWork(
  location: TaskLocation,
  subagents: RunServicePorts["subagents"]
): Promise<boolean> {
  const { workspaceRoot, task } = location;
  const { taskId } = task;
  const main = mainFiles(location);
  if (!main) return false;
  return (
    (await listJobs({ directory: main.jobsDirectory })).some((job) => job.state === "running") ||
    (await countOwedNotices(workspaceRoot, taskId)) > 0 ||
    Boolean(await readSleep(workspaceRoot, taskId)) ||
    (await new SubagentQuestionStore(workspaceRoot).list(taskId, "pending")).length > 0 ||
    // A stopped turn leaves what it had picked up to the next one.
    (await hasUnreadTurn(main.inbox, task.completion?.signal !== "interrupted")) ||
    ((await subagents?.unfinishedWork?.({ taskId, runId: main.runId })) ?? false)
  );
}

/**
 * Whether a conversation's last turn was stopped or cut short, and neither an
 * answer nor anything else is to come that would start another. Work handed to
 * Subagents is for the caller to ask about.
 */
export async function restsAfterStop(location: TaskLocation): Promise<boolean> {
  const { task, workspaceRoot } = location;
  if (task.status !== "waiting" || task.completion?.signal !== "interrupted" || task.pause) return false;
  const open = await new HumanRequestStore(workspaceRoot).list(task.taskId, "pending", task.activeRunId);
  return !open.length && !(await awaitsWork(location, undefined));
}
