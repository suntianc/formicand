import { ui } from "./ui/language.js";
import { toolExecutionFailed } from "./tool-result.js";
import { assistantDisplayContent, normalizeReasoningDisplay } from "./assistant-content.js";
export { assistantDisplayContent, normalizeReasoningDisplay } from "./assistant-content.js";

function plainReasoningLine(line) {
  // Keep code and math out of emphasis stripping: **kwargs, a**2**2 and
  // $a*b*c$ contain meaningful literal stars. Only prose is normalized.
  return line
    .split(/(`+[^`]+`+|\$\$[^$]*\$\$|\$[^$]+\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\])/g)
    .map((part, index) => {
      if (index % 2) return part.startsWith("`") ? part.replace(/^(`+)([\s\S]*?)\1$/, "$2") : part;
      return part
        .replace(/(?<![\p{L}\p{N}*_\\])(\*\*|__)(?=\S)(.*?\S)\1(?![\p{L}\p{N}*_])/gu, "$2")
        .replace(/(?<![\p{L}\p{N}*_\\])([*_])(?=\S)(.*?\S)\1(?![\p{L}\p{N}*_])/gu, "$2");
    })
    .join("");
}

// This is an excerpt of the model's own words, not a generated summary. Keep
// the first content line (including code when it comes first) so later streamed
// paragraphs cannot replace what the person has already started reading.
export function reasoningPreview(reasoning) {
  let fence;
  for (const rawLine of normalizeReasoningDisplay(reasoning).split(/\r?\n/)) {
    let line = rawLine.trim();
    const delimiter = /^(`{3,}|~{3,})/.exec(line)?.[1];
    if (delimiter) {
      fence = fence && delimiter[0] === fence[0] ? undefined : delimiter;
      continue;
    }
    if (!fence)
      line = plainReasoningLine(
        line.replace(/^(?:>\s*)+/, "").replace(/^(?:#{1,6}\s+|(?:[-*+]|\d+[.)])\s+)/, "")
      );
    if (!line || /^[\s#>*_`~=-]+$/.test(line)) continue;
    const ending = fence ? undefined : /[。！？!?]+[”’"'）)\]]*|\.+[”’"'）)\]]*(?=\s|$)/.exec(line);
    const sentence = ending ? line.slice(0, ending.index + ending[0].length) : line;
    const characters = Array.from(sentence);
    return characters.length > 88 ? `${characters.slice(0, 87).join("")}…` : sentence;
  }
  return "";
}

// True when a thought contains more than its single-line preview (extra lines,
// another sentence on the first line, truncation, or a fenced code block).
export function hasReasoningMore(reasoning, preview = reasoningPreview(reasoning)) {
  if (!preview) return false;
  let fence;
  let seenFirst = false;
  for (const rawLine of normalizeReasoningDisplay(reasoning).split(/\r?\n/)) {
    let line = rawLine.trim();
    const delimiter = /^(`{3,}|~{3,})/.exec(line)?.[1];
    if (delimiter) {
      fence = fence && delimiter[0] === fence[0] ? undefined : delimiter;
      continue;
    }
    if (!fence)
      line = plainReasoningLine(
        line.replace(/^(?:>\s*)+/, "").replace(/^(?:#{1,6}\s+|(?:[-*+]|\d+[.)])\s+)/, "")
      );
    if (!line || /^[\s#>*_`~=-]+$/.test(line)) continue;
    if (!seenFirst) {
      seenFirst = true;
      if (fence || line !== preview) return true;
      continue;
    }
    return true;
  }
  return false;
}

function displayMessageItems(blocks, { turnDone, streaming }) {
  const parts = [...blocks.entries()]
    // Content indexes retain message order even if the event window starts
    // mid-stream and the complete snapshot fills in earlier blocks later.
    .sort(([a], [b]) => (typeof a === "number" && typeof b === "number" ? a - b : 0))
    .map(([, item]) =>
      item.type === "reasoning"
        ? { ...item, type: "thinking", thinking: item.text }
        : item.type === "answer"
          ? { ...item, type: "text" }
          : item
    );
  return assistantDisplayContent(parts, { streaming, includeRaw: true })
    .map((part) => ({
      ...part,
      type: part.type === "thinking" ? "reasoning" : part.type === "text" ? "answer" : part.type,
      text: part.type === "thinking" ? part.thinking : part.text,
      done: Boolean(part.complete || turnDone)
    }))
    .filter((item) =>
      item.type === "tool" ? !item.interrupted : item.text || (item.type === "reasoning" && !item.done)
    );
}

function trailingAnswerSummary(items) {
  const last = items.at(-1);
  if (!last || last.type !== "answer" || last.done || !last.text) return undefined;
  let first = items.length - 1;
  while (first > 0 && items[first - 1].type === "answer" && items[first - 1].messageKey === last.messageKey)
    first -= 1;
  let text = "";
  for (let index = first; index < items.length; index += 1) text += items[index].text;
  return { key: items[first].key, text };
}

function buildStreamingAnswerState(lastMessage, displayItems) {
  const summary = trailingAnswerSummary(displayItems);
  if (!summary) return undefined;
  const sortedBlocks = [...lastMessage.blocks.entries()].sort(([a], [b]) =>
    typeof a === "number" && typeof b === "number" ? a - b : 0
  );
  const rawTail = sortedBlocks.at(-1);
  if (!rawTail || !Number.isInteger(rawTail[0]) || rawTail[1].type !== "answer" || rawTail[1].complete)
    return undefined;
  return {
    contentIndex: rawTail[0],
    answerKey: summary.key,
    blocks: new Map(sortedBlocks.map(([k, block]) => [k, { ...block }])),
    displayShape: displayItems.map((item) => ({
      type: item.type,
      key: item.key,
      done: item.done,
      text: item.text
    }))
  };
}

/**
 * Try applying pure `text_delta` chunks to the active answer block using the
 * exact same `assistantDisplayContent` normalization and envelope-splitting
 * rules as `buildLiveActivity`. Any structural change (such as a split `<think>`
 * tag creating a reasoning block or rewriting display keys) returns `{ ok: false }`
 * so the caller falls back to a full render.
 */
export function applyStreamingTextDeltas(state, contentIndex, delta) {
  if (!state || contentIndex !== state.contentIndex || typeof delta !== "string") return { ok: false };
  const target = state.blocks.get(contentIndex);
  if (!target || target.type !== "answer" || target.complete) return { ok: false };
  const nextBlocks = new Map(state.blocks);
  nextBlocks.set(contentIndex, { ...target, text: target.text + delta });
  const nextItems = displayMessageItems(nextBlocks, { streaming: true });
  if (nextItems.length !== state.displayShape.length) return { ok: false };
  for (let index = 0; index < nextItems.length; index += 1) {
    const prev = state.displayShape[index];
    const next = nextItems[index];
    if (next.type !== prev.type || next.key !== prev.key || next.done !== prev.done) return { ok: false };
    if (index < nextItems.length - 1 && next.text !== prev.text) return { ok: false };
  }
  const summary = trailingAnswerSummary(nextItems);
  if (!summary || summary.key !== state.answerKey) return { ok: false };
  return {
    ok: true,
    answerKey: summary.key,
    answerText: summary.text,
    nextState: {
      contentIndex: state.contentIndex,
      answerKey: state.answerKey,
      blocks: nextBlocks,
      displayShape: nextItems.map((item) => ({
        type: item.type,
        key: item.key,
        done: item.done,
        text: item.text
      }))
    }
  };
}

// Streaming deltas, block endings and message snapshots describe the same
// content blocks. Keep their identity within each assistant message so later
// snapshots update the transcript without appending the reasoning again.
export function projectLiveActivity(events, { active = true } = {}) {
  const turns = [];
  const visits = [];
  const callsById = new Map();
  let turn;
  let message;

  const startTurn = () => {
    turn = { messages: [], done: false };
    turns.push(turn);
    message = undefined;
  };
  const startMessage = () => {
    if (!turn) startTurn();
    message = { blocks: new Map(), key: `${turns.length - 1}:${turn.messages.length}` };
    turn.messages.push(message);
  };
  const blockKey = (type, index, id) => (Number.isInteger(index) ? index : `${type}:${id || "default"}`);
  const ensureBlock = (type, index, id) => {
    if (!message) startMessage();
    const key = blockKey(type, index, id);
    let item = message.blocks.get(key);
    if (!item) {
      item = { type, text: "", key: `${message.key}:${key}`, messageKey: message.key };
      message.blocks.set(key, item);
    }
    return item;
  };
  const applySummary = (call, source) => {
    if (source?.detailOmitted) call.detailOmitted = true;
    if (source?.toolSummary) call.toolSummary = { ...call.toolSummary, ...source.toolSummary };
  };
  const ensureCall = (id, index, name, runId) => {
    // A later assistant message may reuse the ID of a finished call.
    const known = id && callsById.get(id);
    const item =
      known && (known.messageKey === message?.key || !known.call.completed)
        ? known
        : ensureBlock("tool", index, id);
    item.call ||= {
      id,
      name,
      arguments: "",
      get result() {
        return prettyValue(this.rawResult);
      },
      subagent: false,
      statusLabel: ui("调用中")
    };
    if (id) {
      item.call.id = id;
      callsById.set(id, item);
    }
    if (name) item.call.name = name;
    if (runId && !item.call.runId) item.call.runId = runId;
    item.call.subagent = /subagent/i.test(String(item.call.name || ""));
    return item.call;
  };
  // Pi can stop before it dispatches a streamed tool call. Keep the block as
  // a text boundary, but don't show a task that never ran or bind a retry's
  // result to it if the provider reuses the ID.
  const interruptMessage = () => {
    if (!message) return;
    message.closed = true;
    for (const item of message.blocks.values()) {
      if (!item.call || item.call.executionStarted) continue;
      item.interrupted = true;
      callsById.delete(item.call.id);
    }
  };
  const applySnapshot = (snapshot, runId, toolOffset) => {
    if (snapshot?.role !== "assistant") return;
    const content =
      typeof snapshot.content === "string" ? [{ type: "text", text: snapshot.content }] : snapshot.content;
    if (!Array.isArray(content)) return;
    if (!message) startMessage();
    message.identity ??= snapshot.id ?? snapshot.timestamp;
    message.closed = true;
    content.forEach((part, index) => {
      if (part?.type === "thinking" || part?.type === "text") {
        const item = ensureBlock(part.type === "thinking" ? "reasoning" : "answer", index);
        item.text = String((part.type === "thinking" ? part.thinking : part.text) || "");
        // An interrupted snapshot retains the text, but does not complete a
        // block that never received its own ending. Already ended blocks stay
        // complete even if a later part of the message is interrupted.
        item.complete ||= !["error", "aborted", "length"].includes(snapshot.stopReason);
      }
      if (part?.type === "toolCall") {
        const call = ensureCall(part.id, index, part.name, runId);
        if (toolOffset !== undefined) call.toolOffset ??= toolOffset;
        if (part.arguments !== undefined) call.arguments = prettyValue(part.arguments);
        applySummary(call, part);
      }
    });
  };

  for (const record of events || []) {
    // Task details expose raw events; SSE can wrap them in `payload`.
    const source =
      record?.type === "runtime_event" && record.payload && typeof record.payload === "object"
        ? record.payload
        : record;
    const type = source?.type;
    if (type === "turn_start") {
      startTurn();
      continue;
    }
    if (type === "message_start" && source.message?.role === "assistant") {
      const identity = source.message.id ?? source.message.timestamp;
      // Older logs can contain deltas before their message_start. Attach the
      // late start to that implicit message rather than leaving a duplicate.
      const sameMessage = identity !== undefined && message?.identity === identity;
      if (!message || ((message.started || message.closed) && !sameMessage)) startMessage();
      message.started = true;
      message.identity = identity;
      continue;
    }
    if (type === "message_update") {
      const update = source.assistantMessageEvent || {};
      const index = update.contentIndex;
      const textType = update.type?.startsWith("thinking_")
        ? "reasoning"
        : update.type?.startsWith("text_")
          ? "answer"
          : undefined;
      if (textType) {
        const item = ensureBlock(textType, index);
        if (update.type.endsWith("_delta") && !item.complete && !message.closed)
          item.text += String(update.delta || "");
        // A saved history drops an ended block's text, which the message
        // snapshot that follows carries.
        if (update.type.endsWith("_end")) {
          if (typeof update.content === "string") item.text = update.content;
          item.complete = true;
        }
      }
      if (
        update.type === "toolcall_start" ||
        update.type === "toolcall_delta" ||
        update.type === "toolcall_end"
      ) {
        const call = ensureCall(
          update.toolCall?.id || update.id,
          index,
          update.toolCall?.name || update.toolName,
          record?.runId
        );
        if (update.type === "toolcall_delta") call.arguments += String(update.delta || "");
        if (update.type === "toolcall_end") {
          applySummary(call, update.toolCall);
          if (update.toolCall?.arguments !== undefined)
            call.arguments = prettyValue(update.toolCall.arguments);
          call.statusLabel = ui("执行中");
        }
      }
    }
    if (["tool_execution_start", "tool_execution_update", "tool_execution_end"].includes(type)) {
      const call = ensureCall(source.toolCallId, undefined, source.toolName, record?.runId);
      if (record?.toolOffset !== undefined) call.toolOffset ??= record.toolOffset;
      // A replay can begin with progress or the result, without the start.
      call.executionStarted = true;
      const at = recordedToolTime(source, record);
      applySummary(call, source);
      if (source.args !== undefined) call.arguments = prettyValue(source.args);
      if (type === "tool_execution_start") {
        call.statusLabel = ui("执行中");
        if (at !== undefined) call.startedAt ??= at;
      }
      if (type === "tool_execution_update" && source.partialResult !== undefined) {
        call.rawResult = source.partialResult;
      }
      if (type === "tool_execution_end") {
        if (active && source.toolName === "visit") visits.push(source);
        if (source.source) call.source = source.source;
        call.rawResult = userFacingResult(source.result);
        call.completed = true;
        call.failed = toolExecutionFailed(source);
        call.statusLabel = call.failed ? ui("调用失败") : ui("调用完成");
        if (at !== undefined) {
          call.endedAt = at;
          if (call.startedAt !== undefined && at >= call.startedAt) call.durationMs = at - call.startedAt;
        }
      }
    }
    if (type === "message_end" || type === "turn_end") {
      applySnapshot(source.message, record?.runId, record?.toolOffset);
      if (source.message?.role === "assistant" && ["error", "aborted"].includes(source.message.stopReason))
        interruptMessage();
      if (type === "turn_end" && turn) turn.done = true;
    }
    if (type === "auto_retry_start") {
      // A disconnected stream may lack both final snapshots.
      interruptMessage();
      if (turn) turn.done = true;
      turn = undefined;
      message = undefined;
    }
  }

  // An interrupted stream may never send message_end. Only the current
  // message can still receive the rest of a possible reasoning delimiter.
  // Project it once for both the rendered rows and subsequent fast updates.
  const live = active && message && !message.closed && !turn.done ? message : undefined;
  const liveItems = live && displayMessageItems(live.blocks, { streaming: true });
  const streaming = live && buildStreamingAnswerState(live, liveItems);
  const projected = turns
    .map((current) => {
      const items = current.messages.flatMap((entry) =>
        entry === live ? liveItems : displayMessageItems(entry.blocks, { turnDone: current.done })
      );
      return {
        reasoning: items
          .filter((item) => item.type === "reasoning")
          .map((item) => item.text)
          .join("\n\n"),
        // The final response belongs to one assistant message. Match its text
        // exactly as the persisted transcript does, including split blocks;
        // preceding commentary in the same turn remains part of the history.
        answerMessageKey: current.messages.at(-1)?.key,
        answer: items
          .filter((item) => item.type === "answer" && item.messageKey === current.messages.at(-1)?.key)
          .map((item) => item.text)
          .join(""),
        calls: items.filter((item) => item.type === "tool").map((item) => item.call),
        items,
        done: current.done
      };
    })
    .filter((current) => current.items.length);
  return { turns: projected, streaming, visits };
}

export function buildLiveActivity(events) {
  return projectLiveActivity(events).turns;
}

function recordedToolTime(source, record) {
  for (const value of [source?.occurredAt, record?.occurredAt, source?.timestamp, record?.timestamp]) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 100_000_000_000) return value;
    if (
      typeof value === "string" &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    ) {
      const time = Date.parse(value);
      if (Number.isFinite(time)) return time;
    }
  }
}

/**
 * A large result reaches the model as a preview with where the whole output
 * was saved; the user sees the output itself, kept beside it in the details.
 */
function userFacingResult(result) {
  const archived = result?.details?.archivedOutput;
  if (!archived) return result;
  const { archivedOutput: _archived, ...details } = result.details;
  const { structuredContent: _structured, details: _details, ...rest } = result;
  return {
    ...rest,
    content: archived.content,
    ...(archived.structuredContent === undefined ? {} : { structuredContent: archived.structuredContent }),
    ...(Object.keys(details).length ? { details } : {})
  };
}

function prettyValue(value) {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
    // eslint-disable-next-line no-restricted-syntax -- tool payloads may hold values JSON cannot serialize (cycles, BigInt); falling back to String keeps the activity readable
  } catch {
    return String(value);
  }
}
