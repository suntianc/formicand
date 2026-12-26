import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { id, now, type Importance, type InboxMessage } from "../domain/types.js";
import { atomicWrite } from "../storage/atomic-file.js";
import { withFileLock } from "../storage/file-lock.js";
import { notifyAgentProcess } from "./agent-wake.js";
import { matchProcessIdentity, processIsAlive, type ProcessIdentity } from "./process-identity.js";

export type WorkStatus = "queued" | "leased" | "completed" | "failed" | "cancelled";

export interface WorkItem {
  stepId: string;
  taskId: string;
  runId: string;
  agentId: string;
  importance: Importance;
  payload: unknown;
  status: WorkStatus;
  attempts: number;
  /** Byte where this continuation starts in its agent's append-only output. */
  traceOffset?: number;
  maxAttempts?: number;
  /** The earliest time this queued retry may be claimed; absent means now. */
  notBefore?: string;
  /**
   * A terminal outcome recorded before its callback reached Main's Inbox.
   *
   * The outcome must be durable before the callback (a reader that sees the
   * callback must also see the settled row), while Main must not treat the call
   * as settled until the callback is there. This flag is the durable "settled,
   * callback on its way" state; it is cleared once the callback is queued.
   */
  callbackPending?: boolean;
  createdAt: string;
  updatedAt: string;
  lease?: { workerId: string; token: string; expiresAt: string };
  error?: string;
}

const priority: Record<Importance, number> = { critical: 0, high: 1, normal: 2, background: 3 };

/** Durable JSON-file scheduler for the first single-process P2 runtime. */
export class DurableScheduler {
  private mutex: Promise<void> = Promise.resolve();
  constructor(private readonly queuePath: string) {}

  async enqueue(
    input: Omit<WorkItem, "status" | "attempts" | "createdAt" | "updatedAt">,
    options: { requireIdleAgent?: boolean; traceOffset?: () => Promise<number> } = {}
  ): Promise<WorkItem> {
    return this.withLock(async () => {
      const items = await this.readItems();
      const existing = items.find((item) => item.stepId === input.stepId);
      if (existing) return existing;
      // Two rework requests may both finish preflight before either queues.
      // Reserve the one session and checkout under the same lock as the write.
      if (options.requireIdleAgent) {
        const busy = items.find(
          (item) => item.agentId === input.agentId && (item.status === "queued" || item.status === "leased")
        );
        if (busy) throw new Error("该子助手已有一个续接工作项在运行（" + busy.stepId + "）");
      }
      const item: WorkItem = {
        ...input,
        // Take the boundary under the same lock as the idle check and enqueue.
        // A retry keeps the original offset, even if an earlier attempt wrote output.
        ...(options.traceOffset ? { traceOffset: await options.traceOffset() } : {}),
        maxAttempts: Math.max(1, input.maxAttempts ?? 1),
        status: "queued",
        attempts: 0,
        createdAt: now(),
        updatedAt: now()
      };
      items.push(item);
      await this.writeItems(items);
      return item;
    });
  }

  async claim(workerId: string, leaseMs = 60_000, stepId?: string): Promise<WorkItem | undefined> {
    return this.withLock(async () => {
      const items = await this.readItems();
      const at = Date.now();
      this.reclaimExpiredInMemory(items, at);
      const candidate = items
        .filter(
          (item) =>
            item.status === "queued" &&
            (!stepId || item.stepId === stepId) &&
            // A retry waits for its scheduled time; claiming it early would
            // repeat the attempt that just failed before its backoff ended.
            (!item.notBefore || Date.parse(item.notBefore) <= at)
        )
        .sort(
          (a, b) => priority[a.importance] - priority[b.importance] || a.createdAt.localeCompare(b.createdAt)
        )[0];
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- 没有排队的工作项时过滤结果为空，索引 [0] 在运行期返回 undefined
      if (!candidate) {
        await this.writeItems(items);
        return undefined;
      }
      const token = id("lease");
      candidate.status = "leased";
      candidate.attempts += 1;
      candidate.notBefore = undefined;
      candidate.lease = { workerId, token, expiresAt: new Date(at + leaseMs).toISOString() };
      candidate.updatedAt = now();
      await this.writeItems(items);
      return candidate;
    });
  }

  /** Serialize process registration and prompt delivery with cancellation and reclaim. */
  async whileLeased<T>(stepId: string, token: string, start: () => Promise<T>): Promise<T | undefined> {
    return this.withLock(async () => {
      const item = (await this.readItems()).find((candidate) => candidate.stepId === stepId);
      if (item?.lease?.token === token) return start();
      return undefined;
    });
  }

  /** Requeue expired leases, or dead-letter them after maxAttempts. */
  async reclaimExpired(): Promise<WorkItem[]> {
    return this.withLock(async () => {
      const items = await this.readItems();
      const changed = this.reclaimExpiredInMemory(items, Date.now());
      if (changed.length > 0) await this.writeItems(items);
      return changed;
    });
  }

  /** Extend a live lease while a model/tool call is still running. */
  async renew(stepId: string, token: string, leaseMs = 60_000): Promise<WorkItem> {
    return this.withLock(async () => {
      const items = await this.readItems();
      const item = items.find((candidate) => candidate.stepId === stepId);
      if (!item) throw new Error(`unknown step: ${stepId}`);
      if (item.status !== "leased" || item.lease?.token !== token)
        throw new Error(`lease mismatch for step: ${stepId}`);
      item.lease.expiresAt = new Date(Date.now() + Math.max(1_000, leaseMs)).toISOString();
      item.updatedAt = now();
      await this.writeItems(items);
      return item;
    });
  }

  async complete(
    stepId: string,
    token: string,
    options: { callbackPending?: boolean } = {}
  ): Promise<WorkItem> {
    return this.finish(stepId, token, "completed", undefined, options);
  }

  /**
   * Record a failed attempt.
   *
   * A retryable attempt is requeued at once with its next allowed time, so the
   * caller can schedule the next start instead of leaving the item leased until
   * the lease expires.
   */
  async fail(
    stepId: string,
    token: string,
    error: string,
    retryAfterMs = 0,
    options: { callbackPending?: boolean; retry?: boolean } = {}
  ): Promise<WorkItem> {
    return this.withLock(async () => {
      const items = await this.readItems();
      const item = items.find((candidate) => candidate.stepId === stepId);
      if (!item) throw new Error(`unknown step: ${stepId}`);
      if (item.status === "failed" || item.status === "completed" || item.status === "cancelled") return item;
      if (item.status !== "leased" || item.lease?.token !== token)
        throw new Error(`lease mismatch for step: ${stepId}`);
      const retry = options.retry !== false && item.attempts < (item.maxAttempts ?? 1);
      item.error = error;
      item.lease = undefined;
      item.status = retry ? "queued" : "failed";
      item.notBefore =
        retry && retryAfterMs > 0 ? new Date(Date.now() + retryAfterMs).toISOString() : undefined;
      item.callbackPending = !retry && options.callbackPending === true ? true : undefined;
      item.updatedAt = now();
      await this.writeItems(items);
      return item;
    });
  }

  /**
   * Record a terminal failure for an item that never started.
   *
   * Recovery can refuse a queued item before any worker owns it — its stored
   * role request no longer resolves, for example — so there is no lease token to
   * match. Without this the refusal would be dropped and the same item would be
   * re-driven on every pass while the Task waits for it forever.
   */
  async failUnstarted(
    stepId: string,
    error: string,
    options: { callbackPending?: boolean } = {}
  ): Promise<WorkItem> {
    return this.withLock(async () => {
      const items = await this.readItems();
      const item = items.find((candidate) => candidate.stepId === stepId);
      if (!item) throw new Error(`unknown step: ${stepId}`);
      if (item.status === "completed" || item.status === "failed" || item.status === "cancelled") return item;
      // A lease means another owner is already executing this item. Its own
      // settlement is the outcome; a caller that failed to start it must not
      // overwrite a run it never held — that would hide the real result and
      // report a failure for work that later succeeds.
      if (item.status === "leased" || item.lease) return item;
      item.status = "failed";
      item.error = error;
      item.lease = undefined;
      item.callbackPending = options.callbackPending === true ? true : undefined;
      item.updatedAt = now();
      await this.writeItems(items);
      return item;
    });
  }

  async cancel(stepId: string, options: { callbackPending?: boolean } = {}): Promise<WorkItem> {
    return this.withLock(async () => {
      const items = await this.readItems();
      const item = items.find((candidate) => candidate.stepId === stepId);
      if (!item) throw new Error(`unknown step: ${stepId}`);
      if (item.status === "completed" || item.status === "failed" || item.status === "cancelled") return item;
      item.status = "cancelled";
      item.lease = undefined;
      item.callbackPending = options.callbackPending === true ? true : undefined;
      item.updatedAt = now();
      await this.writeItems(items);
      return item;
    });
  }

  /** The terminal row's callback is durable: the call is settled for readers. */
  async clearCallbackPending(stepId: string): Promise<void> {
    await this.withLock(async () => {
      const items = await this.readItems();
      const item = items.find((candidate) => candidate.stepId === stepId);
      if (!item || item.callbackPending === undefined) return;
      item.callbackPending = undefined;
      item.updatedAt = now();
      await this.writeItems(items);
    });
  }

  async list(): Promise<WorkItem[]> {
    return this.withLock(() => this.readItems());
  }

  private async finish(
    stepId: string,
    token: string,
    status: "completed" | "failed",
    error?: string,
    options: { callbackPending?: boolean } = {}
  ): Promise<WorkItem> {
    return this.withLock(async () => {
      const items = await this.readItems();
      const item = items.find((candidate) => candidate.stepId === stepId);
      if (!item) throw new Error(`unknown step: ${stepId}`);
      if (item.status === status) return item;
      if (item.status !== "leased" || item.lease?.token !== token)
        throw new Error(`lease mismatch for step: ${stepId}`);
      item.status = status;
      item.error = error;
      item.lease = undefined;
      item.callbackPending = options.callbackPending === true ? true : undefined;
      item.updatedAt = now();
      await this.writeItems(items);
      return item;
    });
  }

  private async readItems(): Promise<WorkItem[]> {
    try {
      const items: unknown = JSON.parse(await readFile(this.queuePath, "utf8"));
      if (
        !Array.isArray(items) ||
        !items.every(
          (item) =>
            item &&
            typeof item.stepId === "string" &&
            typeof item.taskId === "string" &&
            ["queued", "leased", "completed", "failed", "cancelled"].includes(item.status)
        )
      )
        throw new Error("任务队列记录损坏，请保留文件后恢复备份。");
      return items as WorkItem[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  private async writeItems(items: WorkItem[]): Promise<void> {
    await atomicWrite(this.queuePath, `${JSON.stringify(items, null, 2)}\n`);
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.mutex;
    let release!: () => void;
    this.mutex = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await withFileLock(this.queuePath, fn);
    } finally {
      release();
    }
  }

  private reclaimExpiredInMemory(items: WorkItem[], at: number): WorkItem[] {
    const changed: WorkItem[] = [];
    for (const item of items) {
      if (item.status !== "leased" || !item.lease || Date.parse(item.lease.expiresAt) > at) continue;
      item.lease = undefined;
      // A lease can expire after a worker has made no terminal progress. Give
      // that attempt one chance to be reclaimed before dead-lettering; an
      // explicit fail still follows the normal maxAttempts boundary.
      if (item.attempts <= (item.maxAttempts ?? 1)) {
        item.status = "queued";
        item.error = `lease expired after attempt ${item.attempts}`;
      } else {
        item.status = "failed";
        item.error = `lease expired after ${item.attempts} attempt(s)`;
      }
      item.updatedAt = now();
      changed.push(item);
    }
    return changed;
  }
}

/** How long a leased Inbox message stays with its consumer before another may take it. */
export const INBOX_MESSAGE_LEASE_MS = 60_000;

/** Durable Inbox with lease/consume semantics and duplicate enqueue protection. */
export class InboxStore {
  private mutex: Promise<void> = Promise.resolve();
  constructor(private readonly filePath: string) {}

  async enqueue(message: InboxMessage): Promise<InboxMessage> {
    return this.withLock(async () => {
      const messages = await this.read();
      const existing = messages.find((candidate) => candidate.messageId === message.messageId);
      if (existing) return existing;
      messages.push(message);
      await this.write(messages);
      this.wakeOwner();
      return message;
    });
  }

  /**
   * Open the first turn a launch brings.
   *
   * A promoted queued message already owns a durable row; the launch owns that
   * row, so it replaces the lease the promotion took instead of leaving a copy
   * its own process can never read. Any other id is a normal first turn.
   */
  async startTurn(message: InboxMessage): Promise<InboxMessage> {
    return this.withLock(async () => {
      const messages = await this.read();
      const index = messages.findIndex((candidate) => candidate.messageId === message.messageId);
      if (index >= 0) {
        if (messages[index].state === "consumed") return messages[index];
        messages[index] = message;
      } else messages.push(message);
      await this.write(messages);
      this.wakeOwner();
      return message;
    });
  }

  async lease(
    recipientAgentId: string,
    leaseMs = INBOX_MESSAGE_LEASE_MS,
    consumerId = `consumer-${process.pid}`,
    owner?: ProcessIdentity
  ): Promise<InboxMessage | undefined> {
    return this.withLock(async () => {
      const messages = await this.read();
      const reclaimed = await this.reclaimExpiredInMemory(messages);
      const message = messages
        .filter((candidate) => candidate.recipientAgentId === recipientAgentId && candidate.state === "ready")
        .sort((a, b) => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt))[0];
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- 没有可租用的消息时过滤结果为空，索引 [0] 在运行期返回 undefined
      if (!message) {
        // Nothing was leased and reclaiming changed nothing: rewriting an
        // unchanged Inbox would wake a file-watching reader for no reason.
        if (reclaimed) await this.write(messages);
        return undefined;
      }
      message.state = "leased";
      message.lease = {
        consumerId,
        expiresAt: new Date(Date.now() + Math.max(1_000, leaseMs)).toISOString(),
        ...(owner ? { owner } : {})
      };
      await this.write(messages);
      return message;
    });
  }

  /** Lease one specific ready message, used to acknowledge a callback that
   * was delivered directly to an active Pi session. */
  async leaseMessage(
    recipientAgentId: string,
    messageId: string,
    leaseMs = INBOX_MESSAGE_LEASE_MS,
    consumerId = `consumer-${process.pid}`,
    owner?: ProcessIdentity
  ): Promise<InboxMessage | undefined> {
    return this.withLock(async () => {
      const messages = await this.read();
      await this.reclaimExpiredInMemory(messages);
      const message = messages.find(
        (candidate) => candidate.recipientAgentId === recipientAgentId && candidate.messageId === messageId
      );
      if (!message || message.state !== "ready") {
        await this.write(messages);
        return message;
      }
      message.state = "leased";
      message.lease = {
        consumerId,
        expiresAt: new Date(Date.now() + Math.max(1_000, leaseMs)).toISOString(),
        ...(owner ? { owner } : {})
      };
      await this.write(messages);
      return message;
    });
  }

  /** Wait owns the body until its tool result is saved, or its process exits. */
  async claimReadyCallbackForWait(
    callId: string,
    consumerId: string,
    owner?: ProcessIdentity
  ): Promise<InboxMessage | undefined> {
    return this.withLock(async () => {
      const messages = await this.read();
      await this.reclaimExpiredInMemory(messages);
      const message = messages.find(
        (candidate) =>
          candidate.recipientAgentId === "main" &&
          candidate.kind === "callback" &&
          candidate.callId === callId &&
          candidate.state === "ready"
      );
      if (!message) return undefined;
      message.state = "leased";
      message.lease = {
        consumerId,
        expiresAt: new Date(Date.now() + INBOX_MESSAGE_LEASE_MS).toISOString(),
        ...(owner ? { owner } : {})
      };
      await this.write(messages);
      return message;
    });
  }

  /** A wait result that never reached durable Main context must be redelivered after a crash. */
  async recoverAbandonedWaitCallbacks(): Promise<void> {
    await this.withLock(async () => {
      const messages = await this.read();
      let changed = false;
      for (const message of messages) {
        if (message.state !== "leased" || !waitOwner(message) || (await consumerKeepsLease(message)))
          continue;
        message.state = "ready";
        message.lease = undefined;
        changed = true;
      }
      if (changed) await this.write(messages);
    });
  }

  /** Release an unsuccessful wait from this process; never release another live owner's work. */
  async releaseCurrentWaitCallbacks(consumerId?: string): Promise<void> {
    await this.withLock(async () => {
      const messages = await this.read();
      let changed = false;
      for (const message of messages) {
        if (
          message.state !== "leased" ||
          waitOwner(message) !== process.pid ||
          (consumerId !== undefined && message.lease?.consumerId !== consumerId)
        )
          continue;
        message.state = "ready";
        message.lease = undefined;
        changed = true;
      }
      if (changed) await this.write(messages);
    });
  }

  /** Promote only an unclaimed follow-up; leasing and promotion share the same lock. */
  async promoteUserMessage(messageId: string): Promise<InboxMessage | undefined> {
    return this.withLock(async () => {
      const messages = await this.read();
      const message = messages.find(
        (candidate) => candidate.messageId === messageId && candidate.recipientAgentId === "main"
      );
      const payload = message?.payload as { type?: string; delivery?: string } | undefined;
      if (!message || message.kind !== "human_command" || payload?.type !== "human.message") return undefined;
      if (payload.delivery === "steer") return message;
      if (message.state !== "ready" || payload.delivery !== "followUp") return undefined;
      payload.delivery = "steer";
      await this.write(messages);
      this.wakeOwner();
      return message;
    });
  }

  /**
   * The work was stopped before Main read these answers: they wait for its next
   * turn (see `isStopRecord`), or until the person asks to go on with them.
   */
  async holdAnswers(hold = true): Promise<void> {
    await this.withLock(async () => {
      const messages = await this.read();
      let changed = false;
      for (const message of messages) {
        const payload = message.payload as { type?: string; stopped?: boolean } | undefined;
        if (message.recipientAgentId !== "main" || message.state !== "ready") continue;
        if (payload?.type !== "human.answer" || Boolean(payload.stopped) === hold) continue;
        payload.stopped = hold || undefined;
        changed = true;
      }
      if (changed) await this.write(messages);
    });
  }

  /** Cancellation and delivery contend for the same ready message under the file lock. */
  async cancelUserMessage(messageId: string): Promise<boolean> {
    return this.withLock(async () => {
      const messages = await this.read();
      const message = messages.find(
        (item) => item.messageId === messageId && item.recipientAgentId === "main"
      );
      const payload = message?.payload as
        { type?: string; delivery?: string; cancelled?: boolean } | undefined;
      if (!message || message.kind !== "human_command" || payload?.type !== "human.message") return false;
      if (payload.cancelled) return true;
      if (message.state !== "ready" || payload.delivery !== "followUp") return false;
      payload.cancelled = true;
      message.state = "consumed";
      await this.write(messages);
      return true;
    });
  }

  async consume(messageId: string): Promise<InboxMessage> {
    return this.withLock(async () => {
      const messages = await this.read();
      const message = messages.find((candidate) => candidate.messageId === messageId);
      if (!message) throw new Error(`unknown inbox message: ${messageId}`);
      if (message.state === "consumed") return message;
      if (message.state !== "leased") throw new Error(`message is not leased: ${messageId}`);
      message.state = "consumed";
      message.lease = undefined;
      await this.write(messages);
      return message;
    });
  }

  /**
   * Retire ready messages that another Inbox now holds.
   *
   * The copy is written first, so a crash in between leaves the message in
   * both Inboxes and only the active Run's is read. A message some consumer
   * already took is that consumer's and stays as it is.
   */
  async handOff(messageIds: readonly string[]): Promise<void> {
    await this.withLock(async () => {
      const messages = await this.read();
      const handed = messages.filter(
        (message) => message.state === "ready" && messageIds.includes(message.messageId)
      );
      if (handed.length === 0) return;
      for (const message of handed) message.state = "consumed";
      await this.write(messages);
    });
  }

  /** Return a leased message to ready state after a retryable handler failure. */
  async release(messageId: string): Promise<InboxMessage> {
    return this.withLock(async () => {
      const messages = await this.read();
      const message = messages.find((candidate) => candidate.messageId === messageId);
      if (!message) throw new Error(`unknown inbox message: ${messageId}`);
      if (message.state === "consumed" || message.state === "ready") return message;
      message.state = "ready";
      message.lease = undefined;
      await this.write(messages);
      return message;
    });
  }

  async list(recipientAgentId?: string): Promise<InboxMessage[]> {
    return this.withLock(async () => {
      const messages = await this.read();
      return recipientAgentId
        ? messages.filter((message) => message.recipientAgentId === recipientAgentId)
        : messages;
    });
  }

  private async read(): Promise<InboxMessage[]> {
    try {
      const records: unknown = JSON.parse(await readFile(this.filePath, "utf8"));
      if (
        !Array.isArray(records) ||
        !records.every(
          (message) =>
            message &&
            typeof message.messageId === "string" &&
            ["ready", "leased", "consumed"].includes(message.state)
        )
      )
        throw new Error("收件箱记录损坏，请保留文件后恢复备份。");
      const messages = records as InboxMessage[];
      // A lease names the process that may still deliver its message. Without
      // that identity a reader cannot tell a live lease from an abandoned one.
      if (
        messages.some(
          (message) => message.state === "leased" && typeof message.lease?.consumerId !== "string"
        )
      )
        throw new Error("收件箱记录损坏：租约缺少消费者身份，请保留文件后恢复备份。");
      return messages;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }
  /**
   * Tell the process that reads this Inbox that work is ready.
   *
   * The write is already durable; this is only the wake-up, so a process that
   * has ended, never registered a channel or cannot be reached misses the
   * nudge and still finds the message in its Inbox at its next boundary.
   */
  private wakeOwner(): void {
    notifyAgentProcess(dirname(this.filePath));
  }

  private async write(messages: InboxMessage[]): Promise<void> {
    await atomicWrite(this.filePath, `${JSON.stringify(messages, null, 2)}\n`);
  }
  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.mutex;
    let release!: () => void;
    this.mutex = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      // The owner is this host's process: a Main that was killed between
      // taking the lock and releasing it must not stall the next reader for the
      // whole timeout. Recovery only reclaims an owner whose pid is gone.
      return await withFileLock(this.filePath, fn, { recoverDeadOwner: true });
    } finally {
      release();
    }
  }

  /** Returns whether an expired lease had to be reclaimed. */
  private async reclaimExpiredInMemory(messages: InboxMessage[]): Promise<boolean> {
    const at = Date.now();
    let changed = false;
    for (const message of messages) {
      if (message.state !== "leased" || !message.lease || Date.parse(message.lease.expiresAt) > at) continue;
      // A lease held by a live consumer is not late. The message may already be
      // queued in that process and still waiting for its context, and giving it
      // to that same consumer again would deliver it twice. This applies to
      // every message kind, not only the wait callbacks. A lease that recorded
      // the holder's OS start time is checked by identity, so a reused pid is
      // never mistaken for the process that took it.
      if (await consumerKeepsLease(message)) continue;
      message.state = "ready";
      message.lease = undefined;
      changed = true;
    }
    return changed;
  }
}

/**
 * The process a consumer id names, for ids written as `<kind>-<pid>-<rest>`.
 *
 * Main's own consumers do not carry a pid and therefore keep the ordinary lease
 * expiry; a consumer that does carry one keeps its messages while it runs.
 */
function consumerOwnerPid(consumerId: string | undefined): number | undefined {
  const match = consumerId?.match(/^(?:wait|agent)-(\d+)-/);
  if (!match) return undefined;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** Only a confirmed exit or a different process may release an identified consumer's lease. */
async function consumerKeepsLease(message: InboxMessage): Promise<boolean> {
  const lease = message.lease;
  if (lease?.owner?.startedAt) return (await matchProcessIdentity(lease.owner)) !== false;
  const pid = lease?.owner?.pid ?? consumerOwnerPid(lease?.consumerId);
  return pid !== undefined && processIsAlive(pid);
}

function waitOwner(message: InboxMessage): number | undefined {
  if (message.kind !== "callback") return;
  return consumerOwnerPid(message.lease?.consumerId);
}
