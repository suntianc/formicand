import { agentAvatar, agentDisplayName } from "../agent-names.js";
import { formatRunDuration } from "../run-overview.js";
import { escapeHtml as esc } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { replyTime } from "../ui/time-format.js";
import { userText } from "./conversation-user-text.js";
import { subagentModelIcon } from "./subagent-model.js";

export const dispatchKey = ({ taskId, runId, agentId, callId }) =>
  `${taskId}:dispatch:${runId}:${agentId}:${callId}`;
export const ended = (state) => ["completed", "failed", "timed_out", "cancelled"].includes(state);

export function dispatchAttributes(taskId, runId, agent) {
  if (!taskId || !runId || !agent.agentId || !agent.callId) return "";
  return `type="button" data-dispatch-task="${esc(taskId)}" data-run="${esc(runId)}" data-call="${esc(agent.callId)}" data-agent="${esc(agent.agentId)}" aria-controls="conversation"`;
}

export function subagentName(agent) {
  const name = agent.name || agentDisplayName(agent.agentId);
  const suffix = / [A-Z]+$/.exec(name);
  // Keep the generation legible even when the genus needs an ellipsis.
  return suffix
    ? `<span>${esc(name.slice(0, suffix.index))}</span><span>${esc(suffix[0])}</span>`
    : esc(name);
}

export function subagentTime(agent, paused, now) {
  if (paused && !ended(agent.state)) return `<span class="subagent-time">${ui("已暂停")}</span>`;
  if (agent.state === "queued") return `<span class="subagent-time">${ui("排队中")}</span>`;
  const start = Date.parse(agent.startedAt);
  if (!Number.isFinite(start)) return "";
  if (!ended(agent.state))
    return `<span class="subagent-time" data-live-since="${start}" data-ui-owned="timer:${start}">${now ? formatRunDuration(now - start) : ""}</span>`;
  return `<span class="subagent-time">${esc(formatRunDuration(Date.parse(agent.endedAt) - start))}</span>`;
}

export function dispatchTitle(agent) {
  const { agentId, taskId, state } = agent;
  const status = {
    running: ui("运行中"),
    queued: ui("排队中"),
    completed: ui("已完成"),
    failed: ui("失败"),
    timed_out: ui("超时"),
    cancelled: ui("已停止"),
    paused: ui("已暂停")
  };
  const indicator =
    state === "running"
      ? '<formicand-spinner class="ui-spinner" data-state="running" aria-hidden="true"></formicand-spinner>'
      : state === "completed"
        ? icon("check")
        : state === "failed" || state === "timed_out"
          ? icon("triangle-alert")
          : "";
  const time = state === "queued" || state === "paused" ? "" : subagentTime(agent, false, Date.now());
  return `<button type="button" class="dispatch-back" data-dispatch-back>${icon("arrow-left")}${ui("返回主会话")}</button>
    ${agentAvatar(agentId, taskId)}<h1 class="subagent-name">${subagentName(agent)}</h1>
    <span class="dispatch-readonly">${icon("eye")}${ui("只读")}</span>
    <span class="dispatch-state" data-state="${esc(state || "loading")}" role="status">${indicator}${esc(status[state] || "")}</span>${time}`;
}

// Local programs emit sequential deltas without Pi's contentIndex. Give
// adjacent chunks one block and keep tools between them. Their closing
// snapshot can repeat the whole response (Claude/agy) or its last answer
// (Codex). An indexed Pi stream already has its own snapshot identity.
export function dispatchActivity(records, stream = {}) {
  // One message can span several network and display pages. Normalize each
  // chunk only once. Codex can close just the last text block. Antigravity
  // joins text across thought chunks within the same step between tools.
  let { block = 0, previous, text = "", blockStart = 0, stepStart = 0, nextStep = 0 } = stream;
  const normalized = [];
  for (const record of records) {
    const event = record.payload;
    const update = event.assistantMessageEvent;
    // Local runners send no thinking_end. A following answer, tool or
    // successful snapshot ends the thought. A cancelled stream can end mid-thought.
    if (
      previous === "thinking_delta" &&
      (update?.type === "text_delta" ||
        event.type.startsWith("tool_execution_") ||
        (event.type === "message_end" && !["error", "aborted", "length"].includes(event.message.stopReason)))
    ) {
      const assistantMessageEvent = { type: "thinking_end", contentIndex: block };
      normalized.push({
        type: "runtime_event",
        runId: record.runId,
        payload: { type: "message_update", assistantMessageEvent }
      });
    }
    if (event.type === "message_update" && update?.contentIndex == null) {
      if (previous !== update.type) {
        block++;
        if (update.type === "text_delta") {
          blockStart = text.length;
          stepStart = nextStep;
        }
      }
      previous = update.type;
      if (update.type === "text_delta") text += update.delta || "";
      normalized.push({
        ...record,
        payload: { ...event, assistantMessageEvent: { ...update, contentIndex: block } }
      });
      continue;
    }
    const streamingText = previous === "text_delta";
    previous = undefined;
    if (event.type === "message_start" || event.type === "turn_start" || event.type === "turn_end") {
      text = "";
      blockStart = stepStart = 0;
      block = 0;
    }
    nextStep = text.length;
    if (event.type === "message_end" && block) {
      const content = event.message.content;
      const final =
        typeof content === "string"
          ? content
          : content?.length === 1 && content[0].type === "text" && content[0].text;
      // After a tool, a short answer may merely match the end of the
      // previous progress report. Only deduplicate across a tool on an
      // exact match. Keep any suffix that arrived only in the final frame.
      if (typeof final === "string" && final) {
        const closed = { ...record, payload: { ...event, message: { ...event.message, content: [] } } };
        const snapshots = [text, text.slice(stepStart), text.slice(blockStart)];
        if (!snapshots.includes(final) && !(streamingText && text.endsWith(final))) {
          // A one-block snapshot uses index zero. Give its new text the next
          // index instead, so the Pi projector doesn't move it before progress.
          const prefix = streamingText && snapshots.find((part) => final.startsWith(part));
          const delta = prefix ? final.slice(prefix.length) : final;
          const assistantMessageEvent = { type: "text_delta", contentIndex: block + 1, delta };
          normalized.push({ ...record, payload: { type: "message_update", assistantMessageEvent } });
        }
        normalized.push(closed);
        continue;
      }
    }
    normalized.push(record);
  }
  Object.assign(stream, { block, previous, text, blockStart, stepStart, nextStep });
  return normalized;
}

export function dispatchMessages(agent, renderLiveActivity) {
  const key = dispatchKey(agent);
  const task = agent.task
    ? `<article class="chat-message user" data-view-key="${esc(key)}:brief"><div class="message-copy"><div class="dispatch-author">${agentAvatar("main")}${ui("Maestro 派发")}</div><div class="user-message-bubble"><div class="markdown-body">${userText(esc(agent.task))}</div></div></div></article>`
    : "";
  const active = agent.state === "running";
  const role = agent.role === "reviewer" ? ui("审查") : ui("执行");
  const time = Number.isFinite(Date.parse(agent.startedAt)) && replyTime(Date.parse(agent.startedAt));
  const heading = `<header class="reply-author">${agentAvatar(agent.agentId, agent.taskId)}<strong class="subagent-name">${subagentName(agent)}</strong><span class="subagent-role-tag">${esc(role)}</span>${subagentModelIcon(agent, 14)}${time ? `<time class="reply-time" datetime="${esc(time.iso)}">${esc(time.short)}</time>` : ""}</header>`;
  const activity = agent.pages
    .slice(agent.firstPage)
    .map(
      (page, index) =>
        renderLiveActivity(
          page.events,
          active && page === agent.pages.at(-1),
          false,
          "",
          true,
          `${key}:page:${agent.firstPage + index}`,
          false,
          false,
          undefined,
          { rawL1: true, readOnly: true }
        ).markup
    )
    .join("");
  const note = agent.error || (!activity && ended(agent.state) ? ui("暂无执行记录") : "");
  const body = `<article class="chat-message main" data-view-key="${esc(key)}:output"><div class="message-copy">${heading}${activity}${note ? `<p class="tool-detail-state">${esc(note)}</p>` : ""}</div></article>`;
  return task + body;
}
