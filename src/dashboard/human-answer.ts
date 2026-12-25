import { RequestInputError } from "../kit/request-input-error.js";
import { HumanRequestClosed, HumanRequestStore, type HumanRequest } from "../runtime/human.js";
import { HttpError } from "./http.js";
import { applyMcpAnswer, undoMcpAnswer } from "./mcp-answer.js";
import { applyProposalAnswer, readAgentModelChoice } from "./proposal-answer.js";
import { unarchiveOnMessage } from "./catalog-publication.js";
import type { DashboardRoutePorts } from "./routes.js";

export type HumanAnswerPorts = Pick<
  DashboardRoutePorts,
  | "locateTask"
  | "withTaskProjectLock"
  | "appendRunEvent"
  | "resumeHumanAnswers"
  | "events"
  | "taskLifecycle"
  | "taskListItem"
  | "mcp"
  | "skills"
  | "agents"
>;

// An explicit null skips exactly one preference. Free-form strings remain
// valid for existing clients. No change proposal accepts the skip protocol.
export function readHumanReply(request: HumanRequest, answer: unknown, parts: unknown) {
  if (parts === undefined) {
    if (typeof answer !== "string" || !answer.trim()) throw new RequestInputError("请先选择选项或填写回答");
    return { answer, skipped: [] };
  }
  const questions = request.questions ?? [request];
  if (
    request.proposal ||
    request.delivery !== "inbox" ||
    answer !== undefined ||
    !Array.isArray(parts) ||
    parts.length !== questions.length
  )
    throw new RequestInputError("回答与问题不匹配");
  const skipped: number[] = [];
  const replies = questions.map((question, index) => {
    const part: unknown = parts[index];
    if (part === null && !question.required) {
      skipped.push(index);
      return "已跳过（未选择，不代表同意）";
    }
    if (typeof part !== "string" || !part.trim()) throw new RequestInputError("请先回答必答问题");
    return part.trim();
  });
  return {
    answer:
      replies.length === 1
        ? replies[0]
        : replies.map((reply, index) => `${index + 1}. ${questions[index].question}\n${reply}`).join("\n\n"),
    skipped
  };
}

/** Record the answer to a conversation's question, apply what it confirms and let Main go on. */
export async function answerHumanRequest(
  ports: HumanAnswerPorts,
  taskId: string,
  requestId: string,
  readReply: () => Promise<{ answer?: unknown; parts?: unknown; secrets?: unknown; agentModel?: unknown }>
) {
  const { locateTask } = ports;
  const location = await locateTask(taskId);
  const human = new HumanRequestStore(location.workspaceRoot);
  const question = await human.read(taskId, requestId);
  if (
    question.status === "cancelled" ||
    question.runId !== location.task.activeRunId ||
    location.task.status === "cancelled"
  )
    throw new HttpError(409, "该问题所属运行已变更或取消，请刷新任务。");
  const reply = await readReply();
  const { answer, skipped } = readHumanReply(question, reply.answer, reply.parts);
  // A confirmed MCP server is tested and saved first, with the secrets typed on its card.
  const change: { accepted: boolean; mcp?: Awaited<ReturnType<typeof applyMcpAnswer>> } = {
    accepted: false
  };
  const record = () =>
    human.submitAnswer(taskId, requestId, answer, async (current, text) => {
      const latest = await locateTask(taskId);
      if (
        latest.task.activeRunId !== current.runId ||
        latest.task.status === "cancelled" ||
        latest.projectId !== location.projectId ||
        latest.workspaceRoot !== location.workspaceRoot
      )
        throw new HumanRequestClosed("question scope changed");
      const agentModel = readAgentModelChoice(current, text, reply.agentModel);
      change.mcp = await applyMcpAnswer(ports.mcp, current, text, reply.secrets);
      const proposalOutcome = await applyProposalAnswer(ports, location.projectId, current, text, agentModel);
      change.accepted = true;
      return { skipped, proposalOutcome, ...(change.mcp ? { mcpOutcome: change.mcp.outcome } : {}) };
    });
  let result: Awaited<ReturnType<typeof record>>;
  try {
    const projectProposal =
      question.proposal && "scope" in question.proposal && question.proposal.scope === "project";
    result = projectProposal ? await ports.withTaskProjectLock(taskId, record) : await record();
  } catch (error) {
    if (error instanceof HumanRequestClosed)
      throw new HttpError(409, "该问题已关闭，请刷新任务。", "human_request_closed");
    await undoMcpAnswer(
      ports.mcp,
      change.mcp,
      async () => (await human.read(taskId, requestId)).status === "answered"
    );
    throw error;
  }
  if (change.accepted) {
    await ports.appendRunEvent(location.workspaceRoot, taskId, question.runId, "human.answer_submitted", {
      requestId
    });
  }
  // The answer is stored: the conversation leaves the archive even if resuming fails.
  await unarchiveOnMessage(ports, taskId);
  return { request: result.request, resume: await ports.resumeHumanAnswers(taskId) };
}
