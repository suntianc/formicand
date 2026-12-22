import { applyStreamingTextDeltas } from "../activity.js";
import { atConversationEnd } from "./conversation-layout.js";
import { reconcileMarkup, reconcileParts } from "../ui/reconcile.js";
import { hydrateLinkPreviews } from "../link-previews.js";

// Standalone code, Markdown links (also split over two lines), paths and URLs.
const REFERENCE_START = /^[ \t]*(?:[`(/]|!?\[|[a-z]:[\\/]|(?:https?|file):\/\/)/im;

function stableParagraphs(text) {
  const last = text.lastIndexOf("\n\n");
  if (last < 0) return 0;
  const complete = text.slice(0, last);
  if (!/[`~$\\\r]/.test(complete) && !REFERENCE_START.test(complete)) return last + 2;
  // Fenced code can span blank lines. Only advance past a complete fence or
  // inline code whose opening and closing runs are on the same line.
  let fence = "",
    possibleReference = false,
    end = 0,
    offset = 0;
  for (const line of text.split("\n")) {
    offset += line.length + 1;
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim())
        fence = "";
    } else if (marker) fence = marker[1];
    else if (/(?:~~|\$\$|\\[[(]|\r|`)/.test(line.replace(/(^|[^`])`[^`\n]+`(?!`)/g, "$1"))) break;
    // A blank line does not end a group of file/link cards. Keep the last
    // group editable until prose arrives, including a link split after its label.
    else if (!line && !possibleReference && offset <= text.length) end = offset;
    if (line.trim()) possibleReference = !marker && REFERENCE_START.test(line);
  }
  return end;
}

export function patchStreamingAnswer({
  scroll,
  messages,
  task,
  streamRecords,
  fast,
  lastRender,
  state,
  messageEdit,
  renderStreamingAnswerBody,
  bindArtifactLinks,
  findStreamingAnswerNode
}) {
  if (!fast || !Array.isArray(streamRecords) || !streamRecords.length) return undefined;
  if (state.selected !== task.taskId || lastRender?.taskId !== task.taskId) return undefined;
  if (fast.taskId !== task.taskId || !fast.runId || fast.runId !== task.activeRunId) return undefined;
  if (fast.taskStatus !== task.status) return undefined;
  if (state.detail?.parked || !(state.detail?.runtime?.active || state.submittingTaskId === task.taskId))
    return undefined;
  if (messageEdit?.editingMessageId && state.selected === task.taskId) return undefined;
  if (
    messages !== fast.messagesRef ||
    state.localMessages !== fast.localMessagesRef ||
    state.detail?.conversationVersion !== fast.conversationVersion
  )
    return undefined;
  const events = state.detail?.runtimeEvents;
  if (
    events !== fast.eventsRef ||
    events.length !== fast.eventsLen + streamRecords.length ||
    fast.eventsLen <= 0 ||
    events[fast.eventsLen - 1] !== fast.tailRecord
  )
    return undefined;
  let combinedDelta = "";
  const contentIndex = fast.streaming.contentIndex;
  for (let index = 0; index < streamRecords.length; index += 1) {
    const record = streamRecords[index];
    if (events[fast.eventsLen + index] !== record) return undefined;
    if (record?.type !== "runtime_event" || record.runId !== fast.runId) return undefined;
    const payload = record.payload;
    if (payload?.type !== "message_update") return undefined;
    const update = payload.assistantMessageEvent;
    if (update?.type !== "text_delta" || update.contentIndex !== contentIndex) return undefined;
    combinedDelta += String(update.delta || "");
  }
  const applied = applyStreamingTextDeltas(fast.streaming, contentIndex, combinedDelta);
  if (!applied.ok || `${fast.historyKey}:${applied.answerKey}` !== fast.expectedKey) return undefined;
  let answerEl = fast.answerEl;
  if (
    !answerEl?.isConnected ||
    answerEl.dataset?.activityKey !== fast.expectedKey ||
    !answerEl.hasAttribute("data-streaming-answer") ||
    (scroll.contains && !scroll.contains(answerEl))
  ) {
    answerEl = findStreamingAnswerNode([scroll], fast.expectedKey);
  }
  const bodyEl = answerEl?.querySelector?.(".markdown-body");
  if (!answerEl || !bodyEl) return undefined;
  const wasAtEnd = atConversationEnd(scroll);
  const text = applied.answerText;
  // Plain text cannot change any earlier Markdown nodes. Keep the existing
  // text node even as long paragraphs arrive one token at a time.
  const tail = bodyEl.lastElementChild?.lastChild;
  if (
    fast.plainText !== undefined &&
    tail?.nodeType === 3 &&
    bodyEl === fast.bodyEl &&
    text === fast.plainText + combinedDelta &&
    /^[\p{L}\p{N} ,，。？！、]+$/u.test(combinedDelta)
  ) {
    if (tail.appendData) tail.appendData(combinedDelta);
    else tail.nodeValue += combinedDelta;
    fast.plainText = text;
  } else {
    const stable =
      bodyEl === fast.bodyEl && text.startsWith(fast.stablePrefix ?? "") ? (fast.stablePrefix ?? "") : "";
    const remainder = text.slice(stable.length);
    const end = stableParagraphs(remainder);
    const prefix = end > 1 ? remainder.slice(0, end) : "";
    const start = stable ? (bodyEl.childNodes[fast.stableNodes] ?? null) : bodyEl.firstChild;
    // Keep a leading newline on a detached suffix so the streaming parser
    // still recognizes an unfinished heading or list marker after a paragraph.
    // Fences, backtick spans and display math may cross blank lines. Leave
    // these blocks in the mutable suffix so later tokens can close them.
    if (prefix) {
      const [count] = reconcileParts(
        bodyEl,
        [renderStreamingAnswerBody(prefix), renderStreamingAnswerBody("\n" + remainder.slice(end))],
        start
      );
      fast.stablePrefix = stable + prefix;
      fast.stableNodes = (stable ? fast.stableNodes : 0) + count;
    } else if (stable) reconcileParts(bodyEl, [renderStreamingAnswerBody("\n" + remainder)], start);
    else {
      fast.stablePrefix = "";
      fast.stableNodes = 0;
      reconcileMarkup(bodyEl, renderStreamingAnswerBody(text));
    }
    fast.plainText =
      /^[\p{L}\p{N} ,，。？！、]+$/u.test(text) &&
      bodyEl.childElementCount === 1 &&
      bodyEl.firstElementChild.tagName === "P" &&
      bodyEl.firstElementChild.childNodes.length === 1 &&
      bodyEl.textContent === text
        ? text
        : undefined;
  }
  bindArtifactLinks([bodyEl]);
  hydrateLinkPreviews([bodyEl]);
  fast.streaming = applied.nextState;
  fast.eventsLen += streamRecords.length;
  fast.tailRecord = streamRecords.at(-1);
  fast.answerEl = answerEl;
  fast.bodyEl = bodyEl;
  // Mark the active round's cached signature stale so the next full render
  // always reconciles it cleanly against the authoritative full projection.
  if (lastRender?.partSignatures && fast.activePartIndex < lastRender.partSignatures.length)
    lastRender.partSignatures[fast.activePartIndex] = "";
  if (wasAtEnd) scroll.scrollTop = scroll.scrollHeight;
  return bodyEl;
}
