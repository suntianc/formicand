import { readQueuedUserTurn } from "./queued-user-turn.js";
import { humanAnswerTurn } from "./human-answer-turn.js";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { InboxStore } from "./scheduler.js";
import { mainContextPaths, updateMainContextRuntime } from "./main-context.js";
import { JsonlEventStore } from "../storage/event-store.js";
import { withFileLock } from "../storage/file-lock.js";
import { clearSleep } from "./main-sleep.js";
import type { InboxMessage } from "../domain/types.js";

interface DeliveredMessage {
  customType: string;
  content: string;
  display: boolean;
  details: Record<string, unknown>;
}

interface InboxIdentity {
  taskId?: string;
  runId?: string;
  messageId?: string;
}

interface ContextMessage {
  role?: string;
  content?: unknown;
  type?: string;
  toolName?: string;
  isError?: boolean;
  message?: ContextMessage;
  details?: { _formicandInbox?: InboxIdentity; _formicandInboxMessages?: InboxIdentity[] };
}

/**
 * Process-level commands a resident Main reads from its own Inbox.
 *
 * They are not model input: they start, resume or interrupt the local turn
 * loop, and are consumed as soon as that has happened. Interrupt and resume
 * live here because the backend must not depend on this process's stdin or on
 * a second control channel.
 */
export const MAIN_CONTROL_TYPES = ["main.interrupt", "main.resume", "main.pause", "main.compact"] as const;
export type MainControlType = (typeof MAIN_CONTROL_TYPES)[number];

/**
 * What a stop leaves behind: the callback of a Subagent call it cancelled, the
 * report of a background job it ended, or an answer Main had not read yet. Main
 * reads it with its next turn; it never starts one.
 */
export function isStopRecord(message: Pick<InboxMessage, "kind" | "payload">): boolean {
  const payload = message.payload as { type?: unknown; status?: unknown; stopped?: unknown } | undefined;
  return (
    (message.kind === "callback" && payload?.status === "cancelled") ||
    ((payload?.type === "job.finished" || payload?.type === "human.answer") && payload.stopped === true)
  );
}

/** A message the person sent into the running turn, not one queued for after it. */
export function isSteeredHumanMessage(message: Pick<InboxMessage, "kind" | "payload">): boolean {
  const payload = message.payload as { type?: unknown; delivery?: unknown; cancelled?: unknown } | undefined;
  return (
    message.kind === "human_command" &&
    payload?.type === "human.message" &&
    payload.delivery !== "followUp" &&
    payload.cancelled !== true
  );
}

export function isMainControlType(value: unknown): value is MainControlType {
  return typeof value === "string" && (MAIN_CONTROL_TYPES as readonly string[]).includes(value);
}

/** What the receiver should do beyond appending a custom message. */
export interface MainInboxSendOptions {
  triggerTurn: boolean;
  deliverAs: "steer" | "followUp" | "nextTurn";
  /**
   * The first user turn of a Run carries the person's own message, not the
   * Inbox envelope. It starts the turn as a real user message.
   */
  userTurn?: { messageId: string };
}

export type MainInboxSend = (
  message: DeliveredMessage,
  options: MainInboxSendOptions
) => void | Promise<void>;

export interface MainInboxDeliveryOptions {
  includeFollowUps?: boolean;
  /**
   * A paused Main keeps arriving work durable in the Inbox instead of opening
   * a turn; control messages still reach the process so it can resume.
   */
  paused?: boolean;
  /** Run a process-level command; `true` means it was handled and consumed. */
  onControl?: (type: MainControlType, message: InboxMessage) => Promise<boolean>;
  /**
   * Keep durable human answers queued instead of opening a turn.
   *
   * A Run that is idle is resumed by the backend, which is what admits the
   * answer to the external budget; an answer the interrupt-free Inbox delivered
   * on its own would start that turn beside the budget. While a turn is running
   * the answer is still steered into it, which is what a waiting tool reads.
   */
  holdAnswers?: boolean;
  /**
   * Hand everything ready in this pass to Pi before any turn starts.
   *
   * At process startup, one trigger starts the Run. On a later idle wake,
   * "userTurn" batches an opening user prompt or a group of Inbox answers.
   */
  batchStart?: boolean | "userTurn";
}

/** Pi's sendMessage is fire-and-forget. Queuing is not acknowledgement:
 * keep Inbox leases until the message appears in Main's saved context. */
export interface InboxReceiptRef {
  runId: string;
  messageId: string;
  delivery?: "wait";
}

/** Extract all Inbox receipts that `acknowledge()` will consume from a session/context list. */
export function extractInboxReceipts(
  context: unknown[],
  taskId: string,
  defaultRunId: string
): InboxReceiptRef[] {
  const seen = new Map<string, InboxReceiptRef>();
  const record = (runId: string, messageId: string, delivery?: "wait") => {
    const key = `${runId}:${messageId}`;
    const existing = seen.get(key);
    if (!existing) seen.set(key, delivery ? { runId, messageId, delivery } : { runId, messageId });
    else if (delivery === "wait" && existing.delivery !== "wait") existing.delivery = "wait";
  };
  for (const value of context) {
    if (!value || typeof value !== "object") continue;
    const entry = value as ContextMessage;
    const message = entry.type === "message" ? entry.message : entry;
    if (!message) continue;
    const user = message;
    // wait_for_subagents returns the settled calls as its tool result, so
    // the callbacks that carried the same results are acknowledged with it;
    // leaving them queued would show the model the outcome a second time.
    if (user.role === "toolResult" && user.toolName === "wait_for_subagents" && !user.isError) {
      const receipts = user.details?._formicandInboxMessages;
      for (const receipt of Array.isArray(receipts) ? receipts : []) {
        if (
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- 回执数组来自 Pi 会话上下文，历史 transcript 里可能混入 null 条目
          receipt?.taskId !== taskId ||
          typeof receipt.messageId !== "string" ||
          typeof receipt.runId !== "string"
        )
          continue;
        record(receipt.runId, receipt.messageId, "wait");
      }
    }
    const initial = user.role === "user" ? readQueuedUserTurn(user.content) : undefined;
    if (initial?.taskId === taskId) record(initial.runId, initial.messageId);
    if (message.role !== "custom" && message.type !== "custom_message") continue;
    const identity = message.details?._formicandInbox;
    if (identity?.taskId === taskId && identity.runId === defaultRunId && identity.messageId)
      record(identity.runId, identity.messageId);
  }
  return [...seen.values()];
}

export function inboxReceiptKey(receipt: Pick<InboxReceiptRef, "runId" | "messageId">): string {
  return `${receipt.runId}:${receipt.messageId}`;
}

/** Collect receipt keys backed by an on-disk Pi transcript `.jsonl` file. */
export async function readPersistedSessionReceiptKeys(
  sessionFile: string | undefined,
  taskId: string,
  defaultRunId: string
): Promise<Set<string>> {
  const keys = new Set<string>();
  if (!sessionFile) return keys;
  let raw: string;
  try {
    raw = await readFile(sessionFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return keys;
    throw error;
  }
  const entries: unknown[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
      // eslint-disable-next-line no-restricted-syntax -- 仅核对磁盘上已完整落盘的会话条目，忽略尾部不完整 JSON 行
    } catch {
      /* ignore incomplete trailing jsonl line */
    }
  }
  for (const receipt of extractInboxReceipts(entries, taskId, defaultRunId))
    keys.add(inboxReceiptKey(receipt));
  return keys;
}

/**
 * Select entries eligible for Inbox acknowledgement:
 * - Current active branch entries are backed by `messages.json` (already persisted by the caller).
 * - Other-branch entries are backed by Pi's on-disk transcript `.jsonl`, so they are included only
 *   when their entry ids actually appear in the persisted session file on disk.
 */
export async function selectDurableAckEntries(options: {
  branch: readonly unknown[];
  allEntries: readonly unknown[];
  sessionFile?: string;
  taskId: string;
  runId: string;
}): Promise<unknown[]> {
  const branchIds = new Set<string>();
  for (const entry of options.branch) {
    if (entry && typeof entry === "object" && "id" in entry && typeof entry.id === "string")
      branchIds.add(entry.id);
  }
  const otherEntries = options.allEntries.filter(
    (entry) =>
      !(
        entry &&
        typeof entry === "object" &&
        "id" in entry &&
        typeof entry.id === "string" &&
        branchIds.has(entry.id)
      )
  );
  if (otherEntries.length === 0) return [...options.branch];
  if (extractInboxReceipts(otherEntries, options.taskId, options.runId).length === 0)
    return [...options.branch];
  if (!options.sessionFile) return [...options.branch];
  let raw: string;
  try {
    raw = await readFile(options.sessionFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [...options.branch];
    throw error;
  }
  const persistedIds = new Set<string>();
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as { id?: unknown };
      if (typeof parsed.id === "string") persistedIds.add(parsed.id);
      // eslint-disable-next-line no-restricted-syntax -- 仅核对磁盘上已完整落盘的条目 ID，忽略尾部不完整 JSON 行
    } catch {
      /* ignore incomplete trailing jsonl line */
    }
  }
  const durableOther = otherEntries.filter(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      "id" in entry &&
      typeof entry.id === "string" &&
      persistedIds.has(entry.id)
  );
  return [...options.branch, ...durableOther];
}

export class MainInboxDelivery {
  private readonly inbox: InboxStore;
  private readonly events: JsonlEventStore;
  private readonly receiptLock: string;
  private readonly queued = new Set<string>();
  private readonly recorded = new Set<string>();
  private readonly consumerId = `main-${randomUUID()}`;
  private delivery = Promise.resolve();
  private humanAnswerWaits = 0;

  private readonly inboxFile: string;

  constructor(
    private readonly workspaceRoot: string,
    private readonly taskId: string,
    private readonly runId: string
  ) {
    const runPath = join(workspaceRoot, taskId, "runs", runId);
    this.inboxFile = join(runPath, "agents", "main", "inbox-store.json");
    this.inbox = new InboxStore(this.inboxFile);
    this.events = new JsonlEventStore(join(runPath, "run_events.jsonl"));
    this.receiptLock = join(runPath, "agents", "main", ".inbox-consumed");
  }

  get queuedCount(): number {
    return this.queued.size;
  }

  /** The durable file a running Main watches for new work. */
  get inboxPath(): string {
    return this.inboxFile;
  }

  /** Work that has not been consumed yet, whether or not it is leased. */
  async pending(): Promise<InboxMessage[]> {
    return (await this.inbox.list("main")).filter((message) => message.state !== "consumed");
  }

  /**
   * Return messages this process queued but never confirmed.
   *
   * A process can end between queueing a message and reading it. Releasing
   * those leases makes the message readable now instead of after the lease
   * expires, and the next Main for this Run still reads it exactly once.
   */
  async releaseUnconfirmed(): Promise<void> {
    if (this.queued.size === 0) return;
    await this.delivery;
    for (const message of await this.inbox.list("main")) {
      if (!this.queued.has(message.messageId)) continue;
      if (message.state !== "leased" || message.lease?.consumerId !== this.consumerId) continue;
      await this.inbox.release(message.messageId);
      this.queued.delete(message.messageId);
    }
  }

  /** A Pi message can remain queued beyond its Inbox lease. While this
   * process still owns that pending delivery, wait must not take its body. */
  isQueued(messageId: string): boolean {
    return this.queued.has(messageId);
  }

  /** askhuman reads its answer as a tool result. While it waits, recovery
   * copies must stay durable without also being injected into Main's turn. */
  holdHumanAnswers(): () => void {
    this.humanAnswerWaits += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.humanAnswerWaits -= 1;
    };
  }

  deliver(
    send: MainInboxSend,
    {
      includeFollowUps = true,
      paused = false,
      holdAnswers = false,
      onControl,
      batchStart = false
    }: MainInboxDeliveryOptions = {}
  ): Promise<void> {
    const delivery = this.delivery.then(async () => {
      await this.inbox.recoverAbandonedWaitCallbacks();
      const ready = (await this.inbox.list("main"))
        .filter(
          (message) =>
            !this.queued.has(message.messageId) &&
            (message.state === "ready" ||
              (message.state === "leased" && Date.parse(message.lease?.expiresAt ?? "") <= Date.now()))
        )
        .filter(
          (message) =>
            includeFollowUps ||
            message.kind !== "human_command" ||
            (message.payload as { type?: unknown; delivery?: unknown } | undefined)?.type !==
              "human.message" ||
            (message.payload as { delivery?: unknown }).delivery !== "followUp"
        )
        .sort((a, b) => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt));
      // At startup the whole queue is context the first request must already
      // contain: everything but one message is appended without opening a
      // turn, and the initial user turn (or, without one, the resume command
      // or the last message) is what starts the single run.
      const openingUserTurn = batchStart && !paused ? ready.find(isOpeningUserTurn) : undefined;
      const answersReady =
        batchStart === "userTurn" &&
        !paused &&
        !holdAnswers &&
        !this.humanAnswerWaits &&
        ready.some(isHumanAnswerMessage);
      const trigger =
        openingUserTurn ?? (batchStart === true || answersReady ? startupTrigger(ready) : undefined);
      const candidates = trigger
        ? [...ready.filter((message) => message.messageId !== trigger.messageId), trigger]
        : ready;
      for (const candidate of candidates) {
        const candidatePayload = candidate.payload as { type?: string; delivery?: string } | undefined;
        const candidateType = candidatePayload?.type;
        const control = isMainControlType(candidateType) ? candidateType : undefined;
        if (
          !includeFollowUps &&
          candidate.kind === "human_command" &&
          candidatePayload?.type === "human.message" &&
          candidatePayload.delivery === "followUp"
        )
          continue;
        // Ordinary work waits for the resume control message; a command is
        // what resumes it, so commands are read in either state.
        if (paused && !control) continue;
        // A startup batch has exactly one trigger. Any other command would
        // start a turn of its own, so it waits for the next pass.
        if (trigger && control && candidate.messageId !== trigger.messageId) continue;
        if ((this.humanAnswerWaits || holdAnswers) && isHumanAnswerMessage(candidate)) continue;
        const message = await this.inbox.leaseMessage("main", candidate.messageId, 60_000, this.consumerId);
        if (message?.state !== "leased" || message.lease?.consumerId !== this.consumerId) continue;
        // A tool can start waiting while the asynchronous lease is acquired.
        if (this.humanAnswerWaits && isHumanAnswerMessage(message)) {
          await this.inbox.release(message.messageId);
          continue;
        }
        if (control) {
          try {
            if (!(await onControl?.(control, message))) {
              await this.inbox.release(message.messageId);
              continue;
            }
            await this.inbox.consume(message.messageId);
            await this.recordConsumed(message);
          } catch (error) {
            await this.inbox.release(message.messageId);
            throw error;
          }
          continue;
        }
        this.queued.add(message.messageId);
        try {
          const payload =
            message.payload && typeof message.payload === "object"
              ? (message.payload as Record<string, unknown>)
              : { payload: message.payload };
          // A finished job rides the external_event channel, since it is the
          // same shape of news: something outside this turn changed. It is
          // labelled separately so Main is not told its own training run was an
          // external observation.
          const isJobFinished = message.kind === "external_event" && payload.type === "job.finished";
          const isExternalEvent = message.kind === "external_event" && !isJobFinished;
          const isHumanAnswer = message.kind === "human_command" && payload.type === "human.answer";
          const isUserMessage = message.kind === "human_command" && payload.type === "human.message";
          const followUp = isUserMessage && payload.delivery === "followUp";
          const isSubagentQuestion = message.kind === "subagent_question";
          // Pi owns Main's execution lifecycle. Only agent_start may reopen
          // the Task: queue acceptance is not a started turn, and a disposed
          // sender must not leave a stopped Task permanently running.
          // Any delivered message means Main is awake, so the standing wake
          // condition it parked on has been met. One clear covers callbacks,
          // human answers, external events and scheduled wakes alike. A park left
          // behind by a failed clear only delays automatic completion, which
          // finish_task overrides, so it must not fail the delivery itself.
          await clearSleep(this.workspaceRoot, this.taskId).catch(async (error) => {
            await this.events
              .append({
                eventId: `event_${randomUUID()}`,
                type: "main.park_clear_failed",
                taskId: this.taskId,
                runId: this.runId,
                agentId: "main",
                occurredAt: new Date().toISOString(),
                payload: {
                  messageId: message.messageId,
                  error: error instanceof Error ? error.message : String(error)
                }
              })
              // eslint-disable-next-line no-restricted-syntax -- 这条事件本身就是清理失败的记录，写不进事件流时投递仍必须继续
              .catch(() => {});
          });
          // The first message of a Run starts that Run's turn as the person's
          // own request, not as an aside to work already in flight. Later
          // user messages keep the "supplement while working" framing.
          // Keep the legacy transcript marker when recovering an old blocking
          // question. This turn acknowledges the original answer's receipt.
          const recoveredAnswer =
            isHumanAnswer &&
            payload.delivery !== "inbox" &&
            trigger?.messageId === message.messageId &&
            typeof payload.question === "string" &&
            typeof payload.answer === "string"
              ? humanAnswerTurn(payload.question, payload.answer)
              : undefined;
          const initialTurn =
            recoveredAnswer !== undefined || (isUserMessage && payload.initial === true && !followUp);
          await send(
            {
              customType: initialTurn
                ? "formicand-user-turn"
                : isUserMessage
                  ? "formicand-user-message"
                  : isJobFinished
                    ? "formicand-job-finished"
                    : isExternalEvent
                      ? "formicand-external-event"
                      : isHumanAnswer
                        ? "formicand-human-answer"
                        : isSubagentQuestion
                          ? "formicand-subagent-question"
                          : "formicand-callback",
              // A user message is delivered as what it is — the person speaking —
              // rather than wrapped in the Inbox envelope the machinery uses. The
              // envelope reads as a system notice, and Main treated it as one.
              content: initialTurn
                ? (recoveredAnswer ?? String(payload.message ?? ""))
                : isUserMessage
                  ? followUp
                    ? `用户排队的下一条请求（当前工作结束后处理）：\n${String(payload.message ?? "")}`
                    : `用户在你工作期间补充了一句话：\n${String(payload.message ?? "")}\n\n如果它改变了当前该做的事，就据此调整；如果只是补充信息，记下来继续。不要重新开始已经完成的部分。`
                  : `Formicand ${isJobFinished ? "job finished" : isExternalEvent ? "external event" : isHumanAnswer ? "human answer" : isSubagentQuestion ? "subagent question" : "callback"} received from Inbox:\n${JSON.stringify(message.payload)}`,
              display: true,
              details: {
                ...payload,
                _formicandInbox: { taskId: this.taskId, runId: this.runId, messageId: message.messageId }
              }
            },
            {
              // A cancelled Subagent's result is a record of the stop that
              // cancelled it, not new work: it reaches Main's context without
              // starting a turn, so a stopped round stays stopped.
              triggerTurn:
                !isStopRecord(message) &&
                (trigger === undefined ? true : message.messageId === trigger.messageId),
              // Pi appends nextTurn messages immediately after its opening prompt.
              deliverAs: followUp
                ? "followUp"
                : openingUserTurn && isUserMessage && !initialTurn
                  ? "nextTurn"
                  : "steer",
              ...(initialTurn ? { userTurn: { messageId: message.messageId } } : {})
            }
          );
        } catch (error) {
          this.queued.delete(message.messageId);
          await this.inbox.release(message.messageId);
          throw error;
        }
      }
    });
    // eslint-disable-next-line no-restricted-syntax -- 上次投递的拒绝已经由返回的 delivery 交给调用方，串行链只需保持可继续排队
    this.delivery = delivery.catch(() => {});
    return delivery;
  }

  async acknowledge(context: unknown[], options?: { allowedKeys?: ReadonlySet<string> }): Promise<void> {
    const extracted = extractInboxReceipts(context, this.taskId, this.runId);
    const receipts = options?.allowedKeys
      ? extracted.filter((receipt) => options.allowedKeys!.has(inboxReceiptKey(receipt)))
      : extracted;
    if (!receipts.length) return;
    const byRun = new Map<string, { ids: Set<string>; waitIds: Set<string> }>();
    for (const receipt of receipts) {
      let group = byRun.get(receipt.runId);
      if (!group) {
        group = { ids: new Set<string>(), waitIds: new Set<string>() };
        byRun.set(receipt.runId, group);
      }
      group.ids.add(receipt.messageId);
      if (receipt.delivery === "wait") group.waitIds.add(receipt.messageId);
    }
    for (const [runId, group] of byRun) {
      if (runId === this.runId) await this.consumeReceipts(group.ids, group.waitIds);
      else
        await new MainInboxDelivery(this.workspaceRoot, this.taskId, runId).consumeReceipts(
          group.ids,
          group.waitIds
        );
    }
  }

  private async consumeReceipts(ids: Set<string>, waitIds: Set<string>): Promise<void> {
    if (!ids.size) return;
    for (const message of await this.inbox.list("main")) {
      if (!ids.has(message.messageId)) continue;
      if (message.state !== "consumed") {
        // A restored Pi session may already contain a message whose old
        // process exited between persistence and Inbox acknowledgement.
        if (message.state === "ready")
          await this.inbox.leaseMessage("main", message.messageId, 60_000, this.consumerId);
        await this.inbox.consume(message.messageId);
      }
      try {
        // Consumption and its UI receipt are separate durable writes. Recover
        // an exit or write failure between them without resending the input.
        await this.recordConsumed(message, waitIds.has(message.messageId) ? "wait" : undefined);
      } finally {
        this.queued.delete(message.messageId);
      }
    }
  }

  /** After settlement, successful results are durable; cancelled/failed waits may be delivered again. */
  async settle(context: unknown[]): Promise<void> {
    await this.acknowledge(context);
    await this.inbox.releaseCurrentWaitCallbacks();
  }

  private async recordConsumed(message: InboxMessage, delivery?: "wait"): Promise<void> {
    if (this.recorded.has(message.messageId)) return;
    const type = message.kind === "callback" ? "callback.consumed" : "inbox.consumed";
    const eventId = `event_inbox_consumed_${message.messageId}`;
    // Use a separate lock because EventStore.list/append acquire their own
    // event-file lock. The receipt keeps the message's deterministic identity,
    // so receipt repair stays idempotent across processes and retries.
    const appended = await withFileLock(
      this.receiptLock,
      async () => {
        const events = await this.events.list(this.runId);
        if (events.some((event) => event.type === type && event.eventId === eventId)) return false;
        await this.events.append({
          eventId,
          type,
          taskId: this.taskId,
          runId: this.runId,
          agentId: "main",
          callId: message.callId,
          occurredAt: new Date().toISOString(),
          payload: {
            messageId: message.messageId,
            kind: message.kind,
            delivery: delivery ?? (message.payload as { delivery?: string } | undefined)?.delivery
          }
        });
        return true;
      },
      { recoverDeadOwner: true }
    );
    this.recorded.add(message.messageId);
    if (!appended) return;
    const payload = message.payload as { type?: string } | undefined;
    // A user turn's receipt is the conversation itself; naming it as a runtime
    // event would also make the request context differ between the first send
    // and its retries, which must carry the same messages.
    if (message.kind === "human_command" && payload?.type === "human.message") return;
    const isHumanAnswer = message.kind === "human_command" && payload?.type === "human.answer";
    const isJobFinished = message.kind === "external_event" && payload?.type === "job.finished";
    await updateMainContextRuntime(mainContextPaths(this.workspaceRoot, this.taskId), {
      runtimeLastEvent: {
        type: isHumanAnswer
          ? "human_answer_received"
          : isJobFinished
            ? "job_finished"
            : message.kind === "external_event"
              ? "external_event_received"
              : message.kind === "subagent_question"
                ? "subagent_question_received"
                : "subagent_callback_received",
        // The event's body already reached the model as the delivered message.
        // Repeating it in the runtime state line would put one Inbox message
        // into the same request twice; the reference is what the line adds.
        ...(runtimeEventReference(message, payload) ?? {})
      }
    });
  }
}

function isOpeningUserTurn(message: InboxMessage): boolean {
  return isSteeredHumanMessage(message) && (message.payload as { initial?: unknown }).initial === true;
}

/** Without an opening user prompt, resume or the last eligible message wakes Main. */
function startupTrigger(messages: readonly InboxMessage[]): InboxMessage | undefined {
  const control = [...messages].reverse().find((message) => {
    const payload = message.payload as { type?: unknown } | undefined;
    return isMainControlType(payload?.type) && payload.type !== "main.compact";
  });
  return control ?? [...messages].reverse().find((message) => !isStopRecord(message));
}

/** Name the runtime event without repeating its model input. */
function runtimeEventReference(
  message: InboxMessage,
  payload: Record<string, unknown> | undefined
): { summary: string } | undefined {
  const candidate = [
    message.callId,
    payload?.callId,
    payload?.requestId,
    payload?.jobId,
    payload?.questionId,
    payload?.eventId,
    message.messageId
  ].find((value): value is string => typeof value === "string" && value.length > 0);
  return candidate ? { summary: `id: ${candidate}` } : undefined;
}

export function isHumanAnswerMessage(message: InboxMessage): boolean {
  const payload = message.payload as { type?: unknown } | undefined;
  return message.kind === "human_command" && payload?.type === "human.answer";
}
