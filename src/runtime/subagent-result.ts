import { randomUUID } from "node:crypto";
import { join, relative, sep } from "node:path";
import { atomicWrite } from "../storage/atomic-file.js";
import { JsonlEventStore } from "../storage/event-store.js";
import type { ExhaustedLimit } from "../local-agents/launch.js";
import type { SubagentContext } from "./subagent-context.js";
import type { ReviewConclusion } from "./subagent-review.js";
import { SubagentQuestionStore } from "./subagent-questions.js";
import { listAgentOutputFiles } from "./progress.js";

export async function expireSubagentQuestions(
  workspaceRoot: string,
  { taskId, runId, callId, agentId }: Pick<SubagentContext, "taskId" | "runId" | "callId" | "agentId">
) {
  const guardEvents = new JsonlEventStore(join(workspaceRoot, taskId, "runs", runId, "run_events.jsonl"));
  // A question this attempt left open can never be answered once it ends.
  // Closing it here keeps a finished work item from parking its Task.
  try {
    const expired = await new SubagentQuestionStore(workspaceRoot).expireForCall(taskId, callId);
    if (expired.length > 0)
      await guardEvents.append({
        eventId: `question-expired-${randomUUID()}`,
        type: "question.expired_on_terminal",
        taskId,
        runId,
        agentId,
        callId,
        occurredAt: new Date().toISOString(),
        payload: { questionIds: expired.map((question) => question.questionId) }
      });
  } catch (error) {
    console.error("[formicand] 无法关闭子助手提问", callId, error instanceof Error ? error.name : "Error");
  }
}

/** Write the one authenticated outcome read by the host, including a structured Reviewer verdict. */
export async function finishSubagent(
  context: SubagentContext,
  result: {
    tracePath: string;
    response: string;
    review?: ReviewConclusion;
    stopReason?: string;
    error?: string;
    timedOut?: boolean;
    exhausted?: ExhaustedLimit;
  }
) {
  const { workspaceRoot, taskId, runId, callId, agentId, taskWorkspace, role, agent, token, resultPath } =
    context;
  await expireSubagentQuestions(workspaceRoot, context);
  // eslint-disable-next-line no-restricted-syntax -- 候选文件扫描失败不应阻止写出本轮结论；没有列表比没有结果记录更接近事实
  const outputFiles = await listAgentOutputFiles({ workspaceRoot, taskId, agentId }).catch(() => []);
  const error =
    result.error ??
    (role === "reviewer" && !agent && !result.review
      ? "Reviewer ended without submitting a review conclusion; call submit_review with a verdict and findings."
      : undefined);
  const termination = result.timedOut ? "timed_out" : !error && result.response ? "completed" : "failed";
  await atomicWrite(
    resultPath,
    JSON.stringify(
      {
        version: 1,
        taskId,
        runId,
        callId,
        agentId,
        role,
        token,
        termination,
        stopReason: error ? "error" : result.stopReason,
        response: result.response,
        outputFiles,
        review: result.review,
        diagnostics: {
          tracePath: relative(taskWorkspace, result.tracePath).split(sep).join("/"),
          resultPath: relative(taskWorkspace, resultPath).split(sep).join("/")
        },
        error,
        exhausted: result.exhausted,
        completedAt: new Date().toISOString()
      },
      null,
      2
    ) + "\n"
  );
  return error;
}
