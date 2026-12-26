import { readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "../kit/is-record.js";
import { sanitizeRecording } from "../kit/redact.js";
import { whenMissing } from "../platform/missing-file.js";
import { liveAgentModel, recordedAgentModel } from "./activity-metrics.js";
import { agentDisplayName } from "./agent-identity.js";
import { viewRuntimeEvent } from "./conversation-history.js";
import { readRunLedger } from "./run-ledger-read.js";
import { visitLines, withVerifiedLog } from "./runtime-log-window.js";
import type { WorkItem } from "./scheduler.js";
import { extractToolCallDetail, sanitizeDetailValue } from "./tool-event-summary.js";
import { toolResultImage } from "./tool-image.js";

interface Dispatch {
  taskId: string;
  runId: string;
  agentId: string;
  callId: string;
  after: number;
  toolCallId?: string;
  toolOffset?: number;
  paused?: boolean;
}

const PAGE_EVENTS = 256;
const PAGE_BYTES = 4 * 1024 * 1024;
// A cancelled process has a two-second stop grace period. Allow for the final
// flush and ledger append without polling archived, incomplete runs forever.
const SETTLEMENT_MS = 5_000;

// A delegated process receives a private startup prompt, extension messages and
// session metadata. Only the brief from the queue and visible output belong here.
function visibleOutput(bytes: Buffer): Record<string, unknown> | undefined {
  let event: unknown;
  try {
    event = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    // A launcher diagnostic or an interrupted line is not a runtime event.
    if (error instanceof SyntaxError) return;
    throw error;
  }
  if (!isRecord(event)) return;
  if (event.type === "runtime_event") event = event.payload;
  if (!isRecord(event)) return;
  const { type, occurredAt, timestamp, message, assistantMessageEvent: update } = event;
  const head = { type, occurredAt, timestamp };
  switch (type) {
    case "turn_start":
    case "turn_end":
      return head;
    case "message_start":
    case "message_end": {
      if (!isRecord(message) || message.role !== "assistant") return;
      const content = Array.isArray(message.content)
        ? message.content.filter(isRecord).map((part) => {
            if (part.type === "text") return { type: part.type, text: part.text };
            if (part.type === "thinking") return { type: part.type, thinking: part.thinking };
            if (part.type === "toolCall")
              return { type: part.type, id: part.id, name: part.name, arguments: part.arguments };
            // Preserve block indices in the presence of images or private signatures.
            return {};
          })
        : typeof message.content === "string"
          ? message.content
          : undefined;
      const { role, id, timestamp, stopReason } = message;
      return { ...head, message: { role, id, timestamp, stopReason, content } };
    }
    case "message_update": {
      if (
        !isRecord(update) ||
        typeof update.type !== "string" ||
        !/^(text|thinking)_(delta|end)$/.test(update.type)
      )
        return;
      const { type, contentIndex, delta, content } = update;
      return { ...head, assistantMessageEvent: { type, contentIndex, delta, content } };
    }
    case "tool_execution_start":
    case "tool_execution_update":
    case "tool_execution_end": {
      const { toolCallId, toolName, args, partialResult, result, isError } = event;
      if (typeof toolCallId !== "string") return;
      const call = { ...head, toolCallId, toolName };
      if (type === "tool_execution_start") return { ...call, args };
      if (type === "tool_execution_update") return { ...call, partialResult };
      return { ...call, args, result, isError };
    }
  }
}

/** A continuation uses the same file. Only a known start and end can identify a dispatch. */
function bounds(items: WorkItem[], index: number, size: number) {
  const start = items[index].traceOffset ?? (index === 0 ? 0 : undefined);
  const end = index + 1 < items.length ? items[index + 1].traceOffset : size;
  if (
    start === undefined ||
    end === undefined ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    end > size
  )
    return { start: 0, end: 0 };
  return { start, end };
}

async function readOutput(path: string, query: Dispatch, start: number, end: number, terminal: boolean) {
  const { taskId, runId, agentId, toolCallId } = query;
  const events: Record<string, unknown>[] = [];
  if (query.toolOffset !== undefined && query.toolOffset >= end - start) return;
  let after = toolCallId ? (query.toolOffset ?? 0) : query.after <= end - start ? query.after : 0;
  let from = start + after;
  let position = from;
  let more = false;
  if (from < end) {
    const read = await withVerifiedLog(path, async (file) => {
      // Resume at a complete line boundary, even if the cursor is stale.
      if (after && (await file.read(Buffer.alloc(1), 0, 1, from - 1)).buffer[0] !== 10) {
        if (toolCallId) return;
        after = 0;
        from = start;
        position = start;
      }
      await visitLines(
        file,
        from,
        end,
        (bytes) => {
          const index = position;
          position = Math.min(end, index + bytes.length + 1);
          const payload = visibleOutput(bytes);
          if (toolCallId) {
            // Providers can reuse a tool id in a later turn. An explicit
            // reference must identify the very first line of this occurrence.
            if (events.length && payload?.type === "turn_start") return false;
            const content = isRecord(payload?.message) && payload.message.content;
            const match =
              payload?.toolCallId === toolCallId ||
              (Array.isArray(content) &&
                content.some((part) => part?.type === "toolCall" && part.id === toolCallId));
            if (!match && index === from && query.toolOffset !== undefined) return false;
            if (match) {
              events.push({ type: "runtime_event", runId, payload: sanitizeRecording(payload) });
              if (payload?.type === "tool_execution_end") return false;
            }
          } else if (payload) {
            // Redact JSON strings before summarization can truncate them and
            // turn credentials into fragments that no longer parse as JSON.
            const projected = viewRuntimeEvent({
              type: "runtime_event",
              taskId,
              runId,
              agentId,
              eventId: `subagent-${query.callId}-${index}`,
              ...(payload.toolCallId || payload.type === "message_end" ? { toolOffset: index - start } : {}),
              payload: sanitizeRecording(payload)
            });
            // Small nested media can survive an inline preview. Apply the
            // detail renderer’s binary placeholders without clipping prose.
            events.push({ ...projected, payload: sanitizeDetailValue(projected.payload, Infinity) });
          }
          if (
            !toolCallId &&
            position < end &&
            (events.length >= PAGE_EVENTS || position - from >= PAGE_BYTES)
          ) {
            more = true;
            return false;
          }
        },
        terminal
      );
      return true;
    });
    if (!read) return;
  }
  return { runtimeEvents: events, after, next: position - start, more };
}

// A verified log can move between stat, realpath and open. Treat the same
// unavailable paths as the main conversation's tool images, not I/O errors.
function unavailableLog(error: unknown): undefined {
  if (["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
  throw error;
}

/** Resolve within the requested historical Run, including when a newer one is active. */
async function readDispatch(workspaceRoot: string, query: Dispatch) {
  const { taskId, runId, agentId, callId } = query;
  const taskDirectory = join(await realpath(workspaceRoot), taskId);
  const run = join(taskDirectory, "runs", runId);
  const path = join(run, "agents", "subagents", agentId, "agent-output.log");
  const queue = async () => {
    const rows: unknown = JSON.parse(
      await readFile(join(run, "queue.json"), "utf8").catch(whenMissing("[]"))
    );
    if (!Array.isArray(rows)) throw new Error("Invalid subagent queue");
    return rows.filter(
      (item): item is WorkItem =>
        isRecord(item) && item.taskId === taskId && item.runId === runId && item.agentId === agentId
    );
  };
  let items = await queue();
  const index = items.findIndex((item) => item.stepId === callId);
  if (index < 0) return;
  const item = items[index];
  const terminal = !["queued", "leased"].includes(item.status);
  const ledgerPath = join(run, "run_events.jsonl");
  const retry = item.attempts > 1;
  // Sample the ledger before the file size. Seeing a settlement event must
  // also mean that this response includes the process's last output.
  const ledger =
    !query.toolCallId && (!query.after || (terminal && (retry || item.status !== "completed")))
      ? (await readRunLedger(ledgerPath).catch(whenMissing([])))
          .filter((row) => row.callId === callId)
          .reverse()
      : [];
  // A retry can resolve a new role binding after its lease was claimed. Keep
  // following launch events without reparsing the entire Run on every poll.
  const launch =
    !query.toolCallId && query.after && retry && !terminal
      ? await liveAgentModel(ledgerPath, callId)
      : recordedAgentModel(ledger.find((row) => row.type === "call.model_selected")?.payload);
  const failure = ledger.find((row) => row.type === "run.failed" && !row.payload?.retryScheduled)?.payload;
  const timedOut = item.status === "failed" && failure?.state === "timed_out";
  const age = Date.now() - Date.parse(item.updatedAt);
  const settling =
    age >= 0 &&
    age < SETTLEMENT_MS &&
    ((item.status === "failed" && !failure) ||
      (item.status === "cancelled" && !ledger.some((row) => row.type === "run.cancelled")));
  const size = await stat(path)
    .then((file) => file.size)
    .catch(whenMissing(0))
    .catch(unavailableLog);
  if (size === undefined) return;
  // A continuation could have started between the queue read and stat. Its
  // offset is always published before it writes its first byte.
  if (size && index === items.length - 1) {
    items = await queue();
    if (items[index]?.stepId !== callId) return;
  }
  const { start, end } = bounds(items, index, size);
  const output = await readOutput(path, query, start, end, terminal && !settling).catch(unavailableLog);
  if (!output) return;
  return { taskDirectory, item, terminal, launch, timedOut, settling, output };
}

/** A tool id alone can repeat in a later turn or in the parent Run. */
export async function subagentToolImage(workspaceRoot: string, query: Dispatch, index: number) {
  if (!query.toolCallId || query.toolOffset === undefined) return;
  const record = await readDispatch(workspaceRoot, query);
  if (!record) return;
  const payload = record.output.runtimeEvents.at(-1)?.payload;
  return toolResultImage(record.taskDirectory, payload, index).catch(whenMissing(undefined));
}

export async function subagentConversation(workspaceRoot: string, query: Dispatch) {
  const { taskId, runId, agentId, callId } = query;
  const record = await readDispatch(workspaceRoot, query);
  if (!record) return;
  const { item, terminal, launch, timedOut, settling, output } = record;
  if (query.toolCallId)
    return sanitizeRecording(extractToolCallDetail(output.runtimeEvents, query.toolCallId));
  const payload = isRecord(item.payload) ? item.payload : {};
  return sanitizeRecording({
    taskId,
    runId,
    agentId,
    callId,
    name: agentDisplayName(agentId),
    role: isRecord(payload.delegation) && payload.delegation.role === "reviewer" ? "reviewer" : "executor",
    ...launch,
    task: typeof payload.task === "string" ? payload.task : "",
    state:
      query.paused && !terminal
        ? "paused"
        : timedOut
          ? "timed_out"
          : item.status === "leased"
            ? "running"
            : item.status,
    startedAt: item.createdAt,
    ...(settling ? { settling } : {}),
    ...(terminal ? { endedAt: item.updatedAt } : {}),
    ...(item.status === "failed" && typeof item.error === "string"
      ? { error: String(sanitizeRecording(item.error)).slice(0, 1200) }
      : {}),
    ...output
  });
}
