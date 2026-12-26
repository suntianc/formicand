import { recordedLocalModel } from "./activity-metrics.js";
import { readRunLedger } from "./run-ledger-read.js";
import { runtimeLogWindow, type LogWindow } from "./runtime-log-window.js";
import { readFile, readdir, stat, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "../kit/is-record.js";
import { visitSource } from "../kit/web/visit-source.js";
import { liveRuntimeOutput, runtimeLogEvents, type PositionedEvent } from "./runtime-output.js";
import { readQueuedUserTurn } from "./queued-user-turn.js";
import type { MainInput } from "./main-continuation.js";
import { conversationMessages, type ConversationMessage } from "./conversation-view.js";
import {
  summarizeToolArgs,
  summarizeToolPartialResult,
  summarizeToolResult,
  toolDisplaySummary
} from "./tool-event-summary.js";
import { whenMissing } from "../platform/missing-file.js";

export function runtimeEventRecord(
  taskId: string,
  runId: string,
  index: number,
  payload: Record<string, unknown>
): Record<string, unknown> {
  const message = payload.message as Record<string, unknown> | undefined;
  const queued = message?.role === "user" ? readQueuedUserTurn(message.content) : undefined;
  if (queued) payload = { ...payload, message: { ...message, id: queued.messageId, content: queued.text } };
  return {
    eventId: `runtime-${runId}-${index}`,
    type: "runtime_event",
    taskId,
    runId,
    agentId: "main",
    payload
  };
}

type ParsedLog = ReturnType<typeof runtimeLogEvents> & { key: string; bytes: number };
const parsedLogs = new Map<string, ParsedLog>();
// Charge the on-disk input size. Keep both large histories and empty log metadata bounded.
const logByteBudget = 24 * 1024 * 1024;
const logCountLimit = 512;
let cachedLogBytes = 0;

function dropCachedLog(path: string, entry: ParsedLog) {
  parsedLogs.delete(path);
  cachedLogBytes -= entry.bytes;
}

function cacheLog(path: string, entry: ParsedLog) {
  const previous = parsedLogs.get(path);
  if (previous) dropCachedLog(path, previous);
  if (entry.bytes > logByteBudget) return;
  parsedLogs.set(path, entry);
  cachedLogBytes += entry.bytes;
  for (const [oldest, value] of parsedLogs) {
    if (cachedLogBytes <= logByteBudget && parsedLogs.size <= logCountLimit) break;
    dropCachedLog(oldest, value);
  }
}

/**
 * A run's runtime log with the deltas of a message still being written.
 *
 * An ended run's log no longer changes, and a running one changes only at its
 * end; a log read before and unchanged since is not parsed again.
 */
async function readRuntimeLog(
  path: string,
  window?: LogWindow,
  file?: FileHandle
): Promise<PositionedEvent[]> {
  let parsed: ParsedLog | undefined;
  try {
    const info = file ? await file.stat() : await stat(path);
    const key = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
    if (window) {
      const tail = await runtimeLogWindow(
        path,
        key,
        info.size,
        window,
        info.size > logByteBudget,
        pageLogEvent
      );
      if (tail) return [...tail.events, ...(liveRuntimeOutput(path)?.openDeltas(tail.next) ?? [])];
    }
    parsed = parsedLogs.get(path);
    if (parsed?.key !== key) {
      parsed = {
        key,
        bytes: info.size,
        ...runtimeLogEvents(file ? await file.readFile("utf8") : await readFile(path, "utf8"))
      };
      cacheLog(path, parsed);
    } else {
      parsedLogs.delete(path);
      parsedLogs.set(path, parsed);
    }
  } catch (error) {
    // A run that failed to start may have no runtime-output.log.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    parsed = { key: "", bytes: 0, events: [], next: 0 };
  }
  const open = liveRuntimeOutput(path)?.openDeltas(parsed.next) ?? [];
  return open.length ? [...parsed.events, ...open] : parsed.events;
}

/** Read one Run's runtime events (including live open deltas) without scanning other Runs. */
export async function readRunRuntimeEvents(
  workspaceRoot: string,
  taskId: string,
  runId: string,
  file?: FileHandle
): Promise<Array<Record<string, unknown>>> {
  const path = join(workspaceRoot, taskId, "runs", runId, "runtime-output.log");
  const events = await readRuntimeLog(path, undefined, file);
  return events.map(({ index, event }) => runtimeEventRecord(taskId, runId, index, event));
}

export async function conversationRunIds(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** A conversation outlives its active run. Replay every run in creation order,
 * using the same identities as SSE, including repeated token deltas. */
export async function readTaskRuntimeEvents(
  workspaceRoot: string,
  taskId: string,
  selectedRuns?: readonly string[],
  inputsOnly = false,
  window?: LogWindow,
  ledgerRead = readRunLedger
): Promise<Array<Record<string, unknown>>> {
  const directory = join(workspaceRoot, taskId, "runs");
  const runIds = selectedRuns ?? (await conversationRunIds(directory));
  const runs = await Promise.all(
    runIds.map(async (runId) => {
      const path = join(directory, runId);
      const [metadata, ledger] = await Promise.all([
        // Early Runs never wrote run.json, and a new Run may have no ledger yet.
        readFile(join(path, "run.json"), "utf8").catch(whenMissing("{}")),
        ledgerRead(join(path, "run_events.jsonl")).catch(whenMissing([]))
      ]);
      let createdAt = "";
      try {
        createdAt = JSON.parse(metadata).createdAt || "";
        // eslint-disable-next-line no-restricted-syntax -- 更早版本的 run.json 没有 createdAt，解析失败只影响排序键，必须继续回放该 Run 的事件
      } catch {
        /* older runs may lack metadata */
      }
      const ledgerEvents = ledger.filter(
        (event) =>
          ["user.interjected", "user.message_promoted", "user.message_cancelled", "inbox.consumed"].includes(
            event.type
          ) ||
          /^main\.run_(completed|failed|waiting|cancelled|stopped)$/.test(event.type) ||
          /^main\.window_(requested|started|finished|failed)$/.test(event.type)
      );
      // Edit discovery uses runtime records only to establish membership of a Run.
      // Any saved ledger entry already establishes that same membership.
      const output =
        inputsOnly && ledgerEvents.length
          ? []
          : await readRuntimeLog(join(path, "runtime-output.log"), window);
      return { runId, createdAt, events: output, ledgerEvents };
    })
  );
  runs.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.runId.localeCompare(b.runId));
  return runs.flatMap((run) => {
    const records: Array<Record<string, unknown>> = run.events.map(({ index, event }) =>
      runtimeEventRecord(taskId, run.runId, index, event)
    );
    // A resident Main serves several rounds in one Run. A stop belongs to the
    // round it stopped, so it is placed after the last message written before
    // it rather than at the end of the Run, where a later round would claim it.
    const ledger = run.ledgerEvents.filter((event) => event.type !== "main.run_stopped");
    for (const stop of run.ledgerEvents.filter((event) => event.type === "main.run_stopped")) {
      const at = Date.parse(String(stop.occurredAt ?? ""));
      let before = -1;
      if (Number.isFinite(at))
        records.forEach((record, index) => {
          const time = (record.payload as { message?: { timestamp?: unknown } } | undefined)?.message
            ?.timestamp;
          if (typeof time === "number" && time <= at) before = index;
        });
      if (before < 0) ledger.push(stop);
      else records.splice(before + 1, 0, stop);
    }
    return [...records, ...ledger];
  });
}

const TIMING_BOUNDARY_TYPES = new Set([
  "main.run_spawned",
  "main.turn_delivered",
  "main.turn_started",
  "main.run_completed",
  "main.run_failed",
  "main.run_paused",
  "main.run_waiting",
  "main.run_stopped"
]);

/**
 * Slim lifecycle timing boundaries and local program labels across the visible Runs.
 *
 * The conversation view computes per-exchange durations from these ledger
 * boundaries. Reading only the active Run's last 30 lines drops earlier Runs
 * and truncates older turns in long resident Runs, turning "用时 X" into a
 * timeless fallback.
 */
export async function readTaskTimingEvents(
  workspaceRoot: string,
  taskId: string,
  selectedRuns?: readonly string[],
  ledgerRead = readRunLedger
): Promise<Array<Record<string, unknown>>> {
  const directory = join(workspaceRoot, taskId, "runs");
  const ids = selectedRuns ?? (await conversationRunIds(directory));
  const perRun = await Promise.all(
    ids.map(async (runId) => {
      const runPath = join(directory, runId);
      const [metadata, ledger] = await Promise.all([
        // Early Runs may lack run.json, and a new Run may have no ledger yet.
        readFile(join(runPath, "run.json"), "utf8").catch(whenMissing("{}")),
        ledgerRead(join(runPath, "run_events.jsonl")).catch(whenMissing([]))
      ]);
      let createdAt = "";
      try {
        createdAt = JSON.parse(metadata).createdAt || "";
        // eslint-disable-next-line no-restricted-syntax -- 元数据解析失败只影响排序，不影响读取边界事件
      } catch {
        /* older runs may lack metadata */
      }
      // Progress describes the active Run only. Preserve previous launch labels
      // without replaying private program configuration or earlier attempts.
      const launches = new Map<string, Record<string, unknown>>();
      const events: Record<string, unknown>[] = [];
      for (const value of ledger) {
        if (value.type === "call.model_selected" && typeof value.callId === "string") {
          const modelSelection = recordedLocalModel(value.payload);
          if (modelSelection)
            launches.set(value.callId, {
              eventId: value.eventId,
              type: value.type,
              runId,
              callId: value.callId,
              occurredAt: value.occurredAt,
              payload: { modelSelection }
            });
          else launches.delete(value.callId);
        }
        if (!TIMING_BOUNDARY_TYPES.has(value.type)) continue;
        events.push({
          ...(typeof value.eventId === "string" ? { eventId: value.eventId } : {}),
          runId: typeof value.runId === "string" ? value.runId : runId,
          type: value.type,
          occurredAt: value.occurredAt,
          ...(value.payload?.queuedWhilePaused ? { payload: { queuedWhilePaused: true } } : {})
        });
      }
      return { runId, createdAt, events: [...events, ...launches.values()] };
    })
  );
  perRun.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.runId.localeCompare(b.runId));
  return perRun.flatMap((run) => run.events);
}

/** Recover older messages from immutable run logs when an earlier version
 * replaced messages.json with a fresh Pi session on each follow-up. */
export function messagesWithRuntimeHistory(
  saved: ConversationMessage[],
  events: Array<Record<string, unknown>>
): ConversationMessage[] {
  const cancelled = new Set(
    events
      .filter((event) => event.type === "user.message_cancelled")
      .map((event) => (event.payload as { messageId?: string } | undefined)?.messageId)
  );
  const consumed = new Map<string | undefined, string>();
  for (const record of events) {
    if (record.type !== "inbox.consumed") continue;
    const messageId = (record.payload as { messageId?: string } | undefined)?.messageId;
    const occurredAt = record.occurredAt;
    if (typeof messageId !== "string" || !messageId || typeof occurredAt !== "string") continue;
    const timestamp = Date.parse(occurredAt);
    if (!Number.isFinite(timestamp)) continue;
    const previous = consumed.get(messageId);
    // A replay or receipt repair in a later Run must not move the original
    // input. Invalid receipts cannot hide a subsequent valid delivery time.
    if (!previous || timestamp < Date.parse(previous)) consumed.set(messageId, occurredAt);
  }
  const promotedIds = new Set(
    events
      .filter(
        (event) =>
          ["user.message_promoted", "inbox.consumed"].includes(String(event.type)) &&
          (event.payload as { delivery?: string } | undefined)?.delivery === "steer"
      )
      .map((event) => (event.payload as { messageId?: string }).messageId)
  );
  const history = events.flatMap((record) => {
    if (record.type === "user.interjected") {
      const payload = (record.payload ?? {}) as {
        message?: string;
        messageId?: string;
        createdAt?: string;
        delivery?: "steer" | "followUp";
      };
      if (typeof payload.message !== "string" || cancelled.has(payload.messageId)) return [];
      const promoted = payload.messageId && promotedIds.has(payload.messageId);
      const delivery = promoted ? "steer" : payload.delivery;
      return [
        {
          id: payload.messageId || String(record.eventId),
          role: "user" as const,
          content: payload.message,
          timestamp: Date.parse(
            consumed.get(payload.messageId) || payload.createdAt || String(record.occurredAt)
          ),
          interjected: delivery !== "followUp" || !consumed.has(payload.messageId),
          delivery,
          pending: delivery === "followUp" && !consumed.has(payload.messageId)
        }
      ];
    }
    const event =
      record.type === "runtime_event" ? (record.payload as Record<string, unknown> | undefined) : record;
    if (event?.type !== "message_end") return [];
    const projected = conversationMessages([event.message]);
    const incoming = event.message as { role?: string; customType?: string } | undefined;
    if (incoming?.role !== "custom" || incoming.customType !== "formicand-user-message") return projected;
    // SDK runtime custom timestamps describe queue acceptance, not delivery.
    // A saved Pi entry replaces this below with its exact context timestamp.
    return projected.map((message) => {
      const receipt = consumed.get(message.id);
      const timestamp = receipt ? Date.parse(receipt) : undefined;
      return timestamp !== undefined && Number.isFinite(timestamp) ? { ...message, timestamp } : message;
    });
  });
  const used = new Set<number>();
  for (const message of saved) {
    const index = history.findIndex(
      (entry, index) =>
        !used.has(index) &&
        entry.role === message.role &&
        ((entry.id && entry.id === message.id) ||
          (entry.timestamp !== undefined && message.timestamp !== undefined
            ? entry.timestamp === message.timestamp
            : JSON.stringify(entry.content) === JSON.stringify(message.content)))
    );
    if (index < 0) {
      used.add(history.length);
      history.push(message);
    } else {
      history[index] = message;
      used.add(index);
    }
  }
  // Delivered Pi messages and the queue ledger share one stable identity.
  // Prefer the actual context position over an earlier submission timestamp.
  const seenIds = new Set<string>();
  return history
    .filter((message) => {
      if (!message.id) return true;
      if (seenIds.has(message.id)) return false;
      seenIds.add(message.id);
      return true;
    })
    .sort((a, b) => (a.timestamp !== undefined && b.timestamp !== undefined ? a.timestamp - b.timestamp : 0));
}

function messagePlainText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      typeof part === "string"
        ? part
        : part && typeof part === "object" && "text" in part
          ? String((part as { text?: unknown }).text ?? "")
          : ""
    )
    .join("");
}

/** Older Pi sessions appended startup steering before the prompt that opened the turn.
 * Reorder only adjacent user bubbles whose acceptance records establish the opposite order. */
export async function orderStartupSteering(
  messages: ConversationMessage[],
  events: Array<Record<string, unknown>>,
  acceptedInput: (id: string) => Promise<MainInput | undefined>
): Promise<ConversationMessage[]> {
  if (
    !messages.some(
      (message, i) => message.role === "user" && !message.delivery && messages[i - 1]?.delivery === "steer"
    )
  )
    return messages;
  const submitted = new Map<string, { runId: string; at: number }>();
  for (const event of events) {
    if (event.type !== "user.interjected" || typeof event.runId !== "string") continue;
    const payload = event.payload as { messageId?: string; createdAt?: string } | undefined;
    const at = Date.parse(payload?.createdAt ?? "");
    if (payload?.messageId && Number.isFinite(at))
      submitted.set(payload.messageId, { runId: event.runId, at });
  }
  const ordered = messages.slice();
  for (let i = 1; i < ordered.length; i++) {
    const prompt = ordered[i];
    if (
      prompt.role !== "user" ||
      prompt.delivery ||
      !prompt.id ||
      ordered[i - 1].delivery !== "steer" ||
      !submitted.has(ordered[i - 1].id ?? "")
    )
      continue;
    const input = await acceptedInput(prompt.id);
    if (!input?.runId) continue;
    let first = i;
    while (first > 0) {
      const previous = ordered[first - 1];
      const sent = submitted.get(previous.id ?? "");
      if (previous.delivery !== "steer" || sent?.runId !== input.runId || sent.at < input.submittedAt) break;
      first--;
    }
    if (first === i) continue;
    ordered.splice(i, 1);
    ordered.splice(first, 0, { ...prompt, timestamp: input.submittedAt });
  }
  return ordered;
}

/**
 * Keep an accepted Run input visible before Pi writes its first context snapshot.
 *
 * Message edits branch `messages.json` to the prefix before the edited turn and
 * let the newly spawned Pi process append the rewritten message on startup.
 * Projecting the accepted `main-input.json` (with the exact `messageId` and
 * `submittedAt` Pi will persist) closes that gap so the conversation never
 * drops the edited message, hides the previous answer, or flashes empty.
 */
export function withPendingMainInput(
  messages: ConversationMessage[],
  input: MainInput | undefined
): ConversationMessage[] {
  if (!input || input.source === "human") return messages;
  const text = readQueuedUserTurn(input.prompt)?.text ?? input.prompt;
  if (!text.trim()) return messages;
  const alreadyPresent = messages.some(
    (message) =>
      message.role === "user" &&
      ((input.messageId && message.id === input.messageId) ||
        (!message.delivery &&
          Number.isFinite(message.timestamp) &&
          (message.timestamp as number) >= input.submittedAt &&
          messagePlainText(message.content) === text))
  );
  if (alreadyPresent) return messages;
  return [
    ...messages,
    {
      ...(input.messageId ? { id: input.messageId } : {}),
      role: "user",
      content: text,
      timestamp: input.submittedAt
    }
  ];
}

type Payload = Record<string, unknown> & {
  type?: unknown;
  message?: Record<string, unknown>;
  assistantMessageEvent?: Record<string, unknown>;
  toolCallId?: unknown;
};

/**
 * A saved history without what later events repeat.
 *
 * Every token delta is logged, and once a message ends its snapshot carries
 * the same content again, as do the block endings and the turn's end. A tool's
 * progress updates are likewise replaced by its final result. The page draws
 * the settled parts from the snapshot and the result, so only the events of a
 * message or tool still in progress keep their bodies, for the live view.
 * Event ids keep their log index, so a stream resumes after the last one sent.
 */
export function settledRuntimeEvents(
  records: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  const dropped = new Set<number>();
  const slimmed = new Map<number, Record<string, unknown>>();
  const deltas = new Map<string, number[]>();
  const blockEnds = new Map<string, number[]>();
  const toolStarts = new Map<string, number[]>();
  const ended = new Set<string>();
  const progress = new Map<string, number[]>();
  // Keep each run's highest runtime_event index so SSE `?after=` watermarks
  // (`runtimeLogMarks`) never regress when trailing noise events are dropped.
  const lastRuntimeByRun = new Map<string, number>();
  records.forEach((record, index) => {
    if (record.type === "runtime_event") lastRuntimeByRun.set(String(record.runId), index);
  });
  const remember = (lookup: Map<string, number[]>, key: string, index: number) => {
    const open = lookup.get(key);
    if (open) open.push(index);
    else lookup.set(key, [index]);
  };
  const slimToolCallUpdate = (index: number) => {
    const record = records[index];
    const payload = record.payload as Payload;
    const { content: _content, partial: _partial, toolCall, ...update } = payload.assistantMessageEvent ?? {};
    const call = toolCall as Record<string, unknown> | undefined;
    const { message: _message, usage: _usage, ...restPayload } = payload;
    slimmed.set(index, {
      ...record,
      payload: {
        ...restPayload,
        assistantMessageEvent: call
          ? { ...update, toolCall: { type: call.type, id: call.id, name: call.name } }
          : update
      }
    });
  };
  const settle = (stream: string) => {
    for (const index of deltas.get(stream) ?? []) dropped.add(index);
    for (const index of blockEnds.get(stream) ?? []) slimToolCallUpdate(index);
    for (const index of toolStarts.get(stream) ?? []) {
      const payload = records[index].payload as Payload;
      const call = payload.assistantMessageEvent?.toolCall as Record<string, unknown> | undefined;
      if (call && "arguments" in call) slimToolCallUpdate(index);
    }
    deltas.delete(stream);
    blockEnds.delete(stream);
    toolStarts.delete(stream);
  };
  records.forEach((record, index) => {
    if (record.type !== "runtime_event") return;
    const runId = String(record.runId);
    const isRunWatermark = lastRuntimeByRun.get(runId) === index;
    const stream = `${runId}:${String(record.agentId)}`;
    const payload = (record.payload ?? {}) as Payload;
    // The conversation view renders neither extension prompts nor start-only
    // system/toolResult envelopes (tool results come from tool_execution_end).
    if (
      !isRunWatermark &&
      (payload.type === "extension_ui_request" ||
        (payload.type === "message_start" &&
          (payload.message?.role === "toolResult" || payload.message?.role === "system")))
    ) {
      dropped.add(index);
      return;
    }
    const update = payload.assistantMessageEvent?.type;
    if (payload.type === "message_update" && typeof update === "string") {
      if (update.endsWith("_delta")) remember(deltas, stream, index);
      else if (update.endsWith("_end")) remember(blockEnds, stream, index);
      else if (update === "toolcall_start") remember(toolStarts, stream, index);
      return;
    }
    if (payload.type === "tool_execution_update" || payload.type === "tool_execution_end") {
      const call = `${stream}:${String(payload.toolCallId)}`;
      if (payload.type === "tool_execution_update") remember(progress, call, index);
      else {
        for (const update of progress.get(call) ?? []) dropped.add(update);
        progress.delete(call);
      }
      return;
    }
    if (payload.type === "turn_start") ended.delete(stream);
    if (payload.type === "message_end") {
      settle(stream);
      if (payload.message?.role === "assistant") ended.add(stream);
    }
    if (payload.type !== "turn_end") return;
    settle(stream);
    // The turn's message is the one that just ended, and its tool results were
    // each logged as their own message; keep only what tells the turn apart.
    if (ended.has(stream) && payload.message) {
      const { role, id, timestamp, stopReason } = payload.message;
      const { toolResults: _results, ...rest } = payload;
      slimmed.set(index, { ...record, payload: { ...rest, message: { role, id, timestamp, stopReason } } });
    }
    ended.delete(stream);
  });
  if (!dropped.size && !slimmed.size) return records;
  return records.flatMap((record, index) => (dropped.has(index) ? [] : [slimmed.get(index) ?? record]));
}

/** Discard duplicate envelopes as large log lines arrive, before collecting the visible runs together.
 * Keep every message timestamp and all input used to reconstruct turns and resolve history windows. */
function pageLogEvent(event: Record<string, unknown>) {
  const role = (event.message as { role?: string } | undefined)?.role;
  if (
    event.type === "agent_end" ||
    ((event.type === "message_start" || event.type === "message_end") &&
      (role === "toolResult" || role === "system")) ||
    event.type === "tool_execution_update" ||
    event.type === "tool_execution_end" ||
    event.type === "tool_execution_start"
  ) {
    return viewRuntimeEvent({ type: "runtime_event", payload: event }).payload as Record<string, unknown>;
  }
  return event;
}

const ASSISTANT_START_KEYS = new Set(["role", "id", "timestamp", "stopReason", "errorMessage"]);
const ASSISTANT_META_KEYS = ["usage", "api", "provider", "model", "responseId", "cost"] as const;

/**
 * Strip provider signatures and bulky toolCall arguments from conversation
 * messages returned to the browser; full tool arguments are fetched on demand.
 */
export function viewConversationMessage(message: ConversationMessage): ConversationMessage {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return message;
  let changed = false;
  const nextContent: unknown[] = [];
  for (const raw of message.content) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      nextContent.push(raw);
      continue;
    }
    let part = raw as Record<string, unknown>;
    if ("thinkingSignature" in part || "textSignature" in part) {
      const { thinkingSignature: _thinking, textSignature: _text, ...stripped } = part;
      part = stripped;
      changed = true;
    }
    if (part.type === "toolCall" && part.arguments !== undefined) {
      const summarized = summarizeToolArgs(part.arguments);
      if (summarized.omitted) {
        part = { ...part, ...toolDisplaySummary(part), arguments: summarized.args, detailOmitted: true };
        changed = true;
      }
    }
    nextContent.push(part);
  }
  return changed ? { ...message, content: nextContent } : message;
}

/**
 * A runtime event as the conversation view needs it.
 *
 * Every Run records Pi's full system prompt (start and end) and an
 * `agent_end` carrying the whole message list again; together they are most of
 * a long conversation's history and the page reads none of it. Tool results,
 * callback starts, assistant start envelopes, provider metadata and each
 * update's running snapshot/token count repeat what other events carry, and
 * reasoning signatures are only for the provider. The events stay, so
 * identities and order are unchanged; only those bodies are dropped.
 */
export function viewRuntimeEvent(record: Record<string, unknown>): Record<string, unknown> {
  if (record.type !== "runtime_event") return record;
  const payload = record.payload as Record<string, unknown> | undefined;
  if (payload?.type === "agent_end" && "messages" in payload) {
    const { messages: _messages, ...rest } = payload;
    return { ...record, payload: rest };
  }
  // Each streamed update repeats the message's running token count, message
  // snapshot and partial block state; the page draws updates from
  // assistantMessageEvent's own delta/content and reads stats separately.
  if (payload?.type === "message_update") {
    const update = payload.assistantMessageEvent as Record<string, unknown> | undefined;
    const hasPartial = Boolean(update && "partial" in update);
    const call = update?.type === "toolcall_end" && isRecord(update.toolCall) ? update.toolCall : undefined;
    const compact = call && summarizeToolArgs(call.arguments);
    if (!("usage" in payload) && !("message" in payload) && !hasPartial && !compact?.omitted) return record;
    const { usage: _usage, message: _message, ...rest } = payload;
    if (update && (hasPartial || compact?.omitted)) {
      const { partial: _partial, ...restUpdate } = update;
      if (call && compact?.omitted) {
        restUpdate.toolCall = {
          ...call,
          ...toolDisplaySummary(call),
          arguments: compact.args,
          detailOmitted: true
        };
      }
      return { ...record, payload: { ...rest, assistantMessageEvent: restUpdate } };
    }
    return { ...record, payload: rest };
  }
  // Tool calls keep small args/results inline and replace bulky bodies with
  // summaries; the UI fetches full arguments and outputs on demand at L3.
  if (payload?.type === "tool_execution_start") {
    const summarized = summarizeToolArgs(payload.args);
    if (!summarized.omitted) return record;
    return {
      ...record,
      payload: { ...payload, ...toolDisplaySummary(payload), args: summarized.args, detailOmitted: true }
    };
  }
  if (payload?.type === "tool_execution_update") {
    const summarized = summarizeToolPartialResult(payload.partialResult);
    if (!summarized.omitted) return record;
    return {
      ...record,
      payload: { ...payload, partialResult: summarized.partialResult, detailOmitted: true }
    };
  }
  if (payload?.type === "tool_execution_end") {
    // A paged log may already carry the source extracted before its first projection.
    const source = payload.source === undefined ? visitSource(payload) : undefined;
    const summarizedArgs = "args" in payload ? summarizeToolArgs(payload.args) : undefined;
    const summarizedResult = summarizeToolResult(payload.result, payload.isError === true);
    const omitted = summarizedArgs?.omitted || summarizedResult.omitted;
    if (!omitted && !source) return record;
    return {
      ...record,
      payload: {
        ...payload,
        ...(source ? { source } : {}),
        ...(summarizedArgs?.omitted ? { args: summarizedArgs.args } : {}),
        ...(summarizedResult.omitted ? { result: summarizedResult.result } : {}),
        ...(omitted ? { ...toolDisplaySummary(payload), detailOmitted: true } : {})
      }
    };
  }
  const message = payload?.message as Record<string, unknown> | undefined;
  // Assistant message_start only marks the message boundary (role/id/timestamp).
  // Pi logs provider/model/usage and sometimes content here, all repeated later.
  if (payload?.type === "message_start" && message?.role === "assistant") {
    if (Object.keys(message).every((key) => ASSISTANT_START_KEYS.has(key))) return record;
    const slim: Record<string, unknown> = { role: "assistant" };
    if ("id" in message) slim.id = message.id;
    if ("timestamp" in message) slim.timestamp = message.timestamp;
    if ("stopReason" in message) slim.stopReason = message.stopReason;
    if ("errorMessage" in message) slim.errorMessage = message.errorMessage;
    return { ...record, payload: { ...payload, message: slim } };
  }
  // The provider's signatures let a later request resume the reasoning, and
  // usage/provider metadata belong to run statistics; bulky toolCall arguments
  // are summarized here too and fetched on demand when L3 expands.
  if (message?.role === "assistant") {
    const content = Array.isArray(message.content)
      ? (message.content as Array<Record<string, unknown>>)
      : undefined;
    let contentChanged = false;
    let nextContent: Array<Record<string, unknown>> | undefined;
    if (content) {
      nextContent = [];
      for (const part of content) {
        let current = part;
        if ("thinkingSignature" in current || "textSignature" in current) {
          const { thinkingSignature: _thinking, textSignature: _text, ...stripped } = current;
          current = stripped;
          contentChanged = true;
        }
        if (current.type === "toolCall" && current.arguments !== undefined) {
          const summarized = summarizeToolArgs(current.arguments);
          if (summarized.omitted) {
            current = {
              ...current,
              ...toolDisplaySummary(current),
              arguments: summarized.args,
              detailOmitted: true
            };
            contentChanged = true;
          }
        }
        nextContent.push(current);
      }
    }
    const hasMeta = ASSISTANT_META_KEYS.some((key) => key in message);
    if (!contentChanged && !hasMeta) return record;
    const nextMessage: Record<string, unknown> = { ...message };
    if (hasMeta) for (const key of ASSISTANT_META_KEYS) delete nextMessage[key];
    if (contentChanged && nextContent) nextMessage.content = nextContent;
    return { ...record, payload: { ...payload, message: nextMessage } };
  }
  if (payload?.type !== "message_start" && payload?.type !== "message_end") return record;
  if (message?.role === "system")
    return { ...record, payload: { ...payload, message: { role: "system", timestamp: message.timestamp } } };
  // A tool result is drawn from its tool_execution_end, which carries it too.
  if (message?.role === "toolResult") {
    const { role, toolCallId, toolName, isError, timestamp } = message;
    return {
      ...record,
      payload: { ...payload, message: { role, toolCallId, toolName, isError, timestamp } }
    };
  }
  // A callback is read from its message_end, the start repeats the report.
  if (payload.type === "message_start" && message?.customType === "formicand-callback") {
    const details = message.details as Record<string, unknown> | undefined;
    const { role, customType, timestamp } = message;
    return {
      ...record,
      payload: {
        ...payload,
        message: {
          role,
          customType,
          timestamp,
          details: { callId: details?.callId, status: details?.status }
        }
      }
    };
  }
  return record;
}
