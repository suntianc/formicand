import type { AgentDefinition } from "./agent-definitions.js";
import type { LocalProgram } from "../local-agents/selection.js";
import type { BuiltinAgentSettings } from "./role-models.js";
import type { WorkItemSite } from "../workspace/work-item-workspace.js";
import type { ReviewScope } from "./subagent-review.js";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { DurableScheduler, type WorkItem, type WorkStatus } from "./scheduler.js";

const TERMINAL_STATUSES: readonly WorkStatus[] = ["completed", "failed", "cancelled"];

/** Whether one queue status is final. */
export function isTerminalWorkStatus(status: WorkStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

/**
 * Whether a work item is still something Main has to hear about.
 *
 * A terminal row whose callback has not been queued yet is not settled for
 * readers: the outcome exists, but not the record (the callback) Main reads it
 * from, so completion waits for both.
 */
export function workItemUnsettled(item: Pick<WorkItem, "status" | "callbackPending">): boolean {
  return !isTerminalWorkStatus(item.status) || item.callbackPending === true;
}

/**
 * Whether a Run still has delegated work in flight or an outcome Main has not
 * received yet.
 *
 * This is the one "is this Run finished with its delegates" fact: the external
 * budget keeps a slot for it (whatever the turn is doing), the subagent backend
 * keeps tracking the Run, and Main does not complete the Task while it is true.
 */
export async function hasUnfinishedSubagentWork(input: {
  workspaceRoot: string;
  taskId: string;
  runId: string;
}): Promise<boolean> {
  const runRoot = join(input.workspaceRoot, input.taskId, "runs", input.runId);
  // A queue that cannot be read is not "nothing unfinished": the caller keeps
  // the work open rather than settling it on a failed read.
  const items = await new DurableScheduler(join(runRoot, "queue.json")).list();
  if (items.some(workItemUnsettled)) return true;
  const agents = await readdir(join(runRoot, "agents", "subagents"), { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      // A Run without a subagents folder has no process records.
      if (error.code === "ENOENT") return [];
      throw error;
    }
  );
  for (const entry of agents) {
    if (!entry.isDirectory()) continue;
    const record = await readFile(join(runRoot, "agents", "subagents", entry.name, "process.json"), "utf8")
      .then((text) => JSON.parse(text) as { settledAt?: string })
      .catch((error: unknown) => {
        // No record, or a damaged one, names no process; the queue row is the conclusion.
        if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT")
          return undefined;
        throw error;
      });
    if (record && !record.settledAt) return true;
  }
  return false;
}

export interface SubagentWorkPayload {
  localProgram?: LocalProgram;
  draftId?: string;
  developmentId?: string;
  task?: string;
  projectDirectory?: string;
  workItemSite?: WorkItemSite;
  /** The frozen candidate a Reviewer examines, when the dispatcher knows it. */
  reviewSite?: unknown;
  /** The review that froze it; the Reviewer's conclusion is imported into it when the item finishes. */
  reviewId?: string;
  delegation?: { role?: string; projectDirectory?: string };
  dependsOn?: string[];
  /** The Executor session this item appends to; absent for a fresh call. */
  continuation?: { fromCallId: string; sessionCallId?: string };
  /** Capability grants this work item was dispatched with. */
  capabilityGrants?: unknown[];
  /** The custom Agent's definition, fixed when the item was dispatched. */
  agentDefinition?: AgentDefinition;
  /** A built-in role's skills, MCP servers and extra prompt, fixed when the item was dispatched. */
  builtinAgent?: BuiltinAgentSettings;
  /** What a Reviewer's findings may cite, fixed when its candidate was frozen. */
  reviewScope?: ReviewScope;
}
