import type { ChildProcess } from "node:child_process";
import { join } from "node:path";
import { humanAnswerTurn } from "../runtime/human-answer-turn.js";
import { HumanRequestStore, missingAnswerMessages, type HumanRequest } from "../runtime/human.js";
import { InboxStore } from "../runtime/scheduler.js";
import {
  type RunServicePorts,
  type LaunchMainRun,
  type ResumeHumanAnswers
} from "./run-service-contracts.js";
import type { createResidentMainRegistry } from "./resident-main-registry.js";

export function createHumanRunRecovery({
  humanResumes,
  locateTask,
  humanWakeups,
  adoptResidentMain,
  activeRuns,
  startMainRun
}: {
  humanResumes: Map<string, ReturnType<ResumeHumanAnswers>>;
  locateTask: RunServicePorts["locateTask"];
  humanWakeups: Set<string>;
  adoptResidentMain: ReturnType<typeof createResidentMainRegistry>["adoptResidentMain"];
  activeRuns: Map<string, ChildProcess>;
  startMainRun: LaunchMainRun;
}) {
  async function answerState(taskWorkspace: string, taskId: string, runId: string, requests: HumanRequest[]) {
    const inbox = new InboxStore(
      join(taskWorkspace, taskId, "runs", runId, "agents", "main", "inbox-store.json")
    );
    const messages = await inbox.list("main");
    const missing = missingAnswerMessages(requests, runId, messages);
    const pending = messages.filter(
      (message) =>
        message.kind === "human_command" &&
        message.state !== "consumed" &&
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- payload 来自 inbox-store.json 的持久化消息，旧记录可能没有该字段，直接读会抛错
        (message.payload as { type?: string })?.type === "human.answer"
    );
    return { inbox, pending, missing };
  }

  async function pendingHumanAnswers(
    taskWorkspace: string,
    taskId: string,
    runId?: string,
    requests?: HumanRequest[]
  ) {
    if (!runId) return [];
    const { pending, missing } = await answerState(
      taskWorkspace,
      taskId,
      runId,
      requests ?? (await new HumanRequestStore(taskWorkspace).list(taskId, "answered", runId))
    );
    return [...pending, ...missing.map(({ message }) => message)];
  }

  function resumeHumanAnswers(taskId: string): Promise<{ status: string; error?: string }> {
    const existing = humanResumes.get(taskId);
    if (existing) return existing;
    const operation = (async () => {
      const location = await locateTask(taskId);
      const runId = location.task.activeRunId;
      if (location.task.status === "cancelled" || !runId) {
        humanWakeups.delete(taskId);
        return { status: "cancelled" };
      }
      const human = new HumanRequestStore(location.workspaceRoot);
      const requests = await human.list(taskId, undefined, runId);
      if (requests.some((request) => request.status === "pending" && request.delivery !== "inbox")) {
        humanWakeups.delete(taskId);
        return { status: "waiting" };
      }
      const {
        inbox,
        pending: answers,
        missing
      } = await answerState(location.workspaceRoot, taskId, runId, requests);
      // If a process exited between the decision write and enqueue, repair
      // only the receipt. In particular, never rerun a confirmed operation.
      for (const { request } of missing) {
        const stored = await human.enqueueAnswer(request);
        if (stored.state !== "consumed") answers.push(stored);
      }
      if (!answers.length) {
        humanWakeups.delete(taskId);
        return { status: "delivered" };
      }
      // A turn that is still producing, or still waiting on the question, takes
      // the answer in the process it owns. A settled Run's answer is a new
      // demand: it goes through admission and the queue like any other, so the
      // resident process is never the reason a full budget is bypassed.
      // Paused work remains paused until the person explicitly resumes it.
      if (location.task.pause || location.task.status === "paused") return { status: "paused" };
      if (
        ["running", "waiting"].includes(location.task.status) &&
        ((await adoptResidentMain(taskId, location)) || activeRuns.has(taskId))
      ) {
        humanWakeups.add(taskId);
        return { status: "resuming" };
      }
      humanWakeups.delete(taskId);
      // The prior Dashboard process has stopped. Its unacknowledged answer
      // leases must be available to the resumed session immediately.
      for (const message of answers) if (message.state === "leased") await inbox.release(message.messageId);
      // Resume an asynchronous decision with its original Inbox envelope.
      // Rebuilding a user message would drop the request id, skipped steps
      // and the result of an approved write. Only old blocking tools used a
      // synthetic answer turn and a separate receipt.
      const legacy = answers.filter(
        (message) => (message.payload as { delivery?: string }).delivery !== "inbox"
      );
      const prompt = legacy
        .map((message) => {
          const payload = message.payload as { question: string; answer: string };
          return humanAnswerTurn(payload.question, payload.answer);
        })
        .join("\n\n");
      // A full external budget keeps the submitted answers in the durable
      // Inbox and queues this resume; the program starts it when a slot frees.
      const resumed = await startMainRun(taskId, prompt, runId, true, undefined, undefined, {
        source: "human",
        origin: "internal",
        queueWhenFull: true
      });
      if (resumed.status === "failed") return { status: "error", error: resumed.error };
      // The answers are this demand's own input. Their Inbox copies are the
      // delivery receipt for a waiting tool, not a second instruction the next
      // turn must read again, so they are consumed with the accepted demand.
      for (const message of legacy) {
        try {
          const lease = await inbox.leaseMessage("main", message.messageId, 60_000, "run-service");
          if (lease?.state === "leased" && lease.lease?.consumerId === "run-service")
            await inbox.consume(message.messageId);
        } catch (error) {
          console.error(
            `[formicand] consuming a durable answer failed: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
      return { status: resumed.status === "queued" ? "queued" : "running" };
    })()
      .catch((error) => ({ status: "error", error: error instanceof Error ? error.message : String(error) }))
      .finally(() => {
        humanResumes.delete(taskId);
      });
    humanResumes.set(taskId, operation);
    return operation;
  }

  return { pendingHumanAnswers, resumeHumanAnswers };
}
