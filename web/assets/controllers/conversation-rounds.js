import { sentAttachments } from "../ui/attachment-cards.js";
import { userText } from "./conversation-user-text.js";
import { criteriaReceipt } from "./requirement-sections.js";
import { mainAuthor } from "../ui/reply-author.js";
import { browserQuotes, browserReads, pageLinks } from "../ui/browser-session.js";
import { ui } from "../ui/language.js";
import { splitUploadedFiles } from "../uploaded-files.js";
import { markReferences, splitReferences } from "../references.js";
import { finalAnswerIndex, exchangeExecutionState } from "../conversation.js";
import { answeredRequestFor } from "../human-questions.js";
import { escapeHtml as esc } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { executionElapsedMs } from "../execution-time.js";
import { fingerprint } from "../ui/fingerprint.js";
const RECENT_LIVE_EXCHANGES = 12;
const estimateUserHeight = (text) =>
  Math.max(52, Math.min(480, 44 + Math.ceil(Math.max(1, text.length) / 42) * 22));
const estimateMainHeight = (text) => Math.max(140, Math.min(2800, Math.round(110 + text.length * 0.48)));
function sameRefArray(left, right) {
  if (left === right) return true;
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) if (left[index] !== right[index]) return false;
  return true;
}

function sameSingleExchange(left, right) {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.key === right.key &&
    left.awaitingDelivery === right.awaitingDelivery &&
    left.continued === right.continued &&
    sameRefArray(left.messages, right.messages) &&
    sameRefArray(left.events, right.events)
  );
}

/**
 * What the person typed, shown as typed. Read as Markdown, a pasted list with
 * indented, hard-wrapped items turned every number into "1." and split
 * sentences into paragraphs; like Codex, the prompt keeps its own lines.
 */
function typedTextOf(text, references = []) {
  const shown = text.replace(/\s+$/, "");
  return shown ? userText(markReferences(shown, references, esc)) : "";
}

/**
 * A sent message's parts: the typed words for the bubble, and its uploads,
 * which sit above the bubble as cards (an image as its thumbnail), as Codex
 * shows a prompt with files.
 */
function renderUserText(source, markdown, key, localUploads) {
  // `/` and `@` words are marked where they stand; the manifest in front is for Main.
  const { text, references } = splitReferences(source);
  const typedText = (words) => typedTextOf(words, references);
  const uploaded = localUploads?.length ? { text, files: localUploads } : splitUploadedFiles(text);
  if (uploaded.files.length)
    return {
      hasText: Boolean(uploaded.text.trim()),
      body: typedText(uploaded.text),
      uploads: sentAttachments(uploaded.files),
      uploadKey: uploaded.files.map((file) => file.uploadId).join(",")
    };

  const marker = "\n\nAttached files:\n";
  const boundary = text.indexOf(marker);
  if (boundary < 0) return { body: typedText(text), uploads: "", hasText: Boolean(text.trim()) };
  const attachments = text.slice(boundary + marker.length);
  return {
    hasText: Boolean(text.slice(0, boundary).trim()),
    body: ui`${typedText(text.slice(0, boundary))}<details class="message-attachments" data-activity-key="${esc(key)}"><summary>查看附件内容</summary>${markdown(attachments)}</details>`,
    uploads: ""
  };
}

export function createConversationRounds({
  state,
  messageEdit,
  markdown,
  visibleText,
  userActions,
  replyActions,
  renderLiveActivity,
  renderRoundFold,
  renderThinkingPlaceholder,
  hasOpenHistory
}) {
  let historyMarkup = new Map();
  let virtualShellCache = new Map();
  // Memoized history context so streaming frames do not rescan runtimeEvents
  // or serialize artifacts/coordination/jobs on every delta.
  let cachedContext;
  const isCallbackEvent = (record) =>
    (record?.type === "runtime_event" ? record.payload : record)?.message?.customType ===
    "formicand-callback";

  function computeHistoryContext(taskId, detail, windows) {
    const events = detail?.runtimeEvents;
    const prev = cachedContext;
    const sameInputs =
      prev &&
      prev.taskId === taskId &&
      prev.conversationVersion === detail?.conversationVersion &&
      prev.storageRoot === detail?.storageRoot &&
      prev.workspaceRoot === detail?.workspaceRoot &&
      prev.artifacts === detail?.artifacts &&
      prev.humanRequests === detail?.humanRequests &&
      prev.editableMessage === detail?.editableMessage &&
      prev.coordination === detail?.coordination &&
      prev.progress === detail?.progress &&
      prev.jobs === detail?.jobs &&
      prev.windows === windows;
    if (sameInputs && events === prev.eventsRef && (events?.length ?? 0) >= prev.eventsLen) {
      let appendedCallbacks = false;
      for (let index = prev.eventsLen; index < (events?.length ?? 0); index += 1) {
        if (isCallbackEvent(events[index])) {
          prev.callbacks.push(events[index]);
          appendedCallbacks = true;
        }
      }
      prev.eventsLen = events?.length ?? 0;
      if (!appendedCallbacks) return prev.value;
    }
    const callbacks = Array.isArray(events) ? events.filter(isCallbackEvent) : [];
    const value = fingerprint([
      taskId,
      detail?.conversationVersion,
      detail?.storageRoot,
      detail?.workspaceRoot,
      detail?.artifacts,
      detail?.humanRequests,
      detail?.editableMessage,
      detail?.coordination,
      detail?.progress,
      detail?.jobs,
      windows.map((window) => window.id),
      callbacks
    ]);
    cachedContext = {
      taskId,
      conversationVersion: detail?.conversationVersion,
      storageRoot: detail?.storageRoot,
      workspaceRoot: detail?.workspaceRoot,
      artifacts: detail?.artifacts,
      humanRequests: detail?.humanRequests,
      editableMessage: detail?.editableMessage,
      coordination: detail?.coordination,
      progress: detail?.progress,
      jobs: detail?.jobs,
      windows,
      eventsRef: events,
      eventsLen: events?.length ?? 0,
      callbacks,
      value
    };
    return value;
  }

  function render({
    task,
    rounds,
    windows,
    windowDividers,
    resendActive,
    currentExchangeIndex,
    failure,
    paused,
    editing,
    virtualizeEnabled,
    virtualWindow,
    measuredHeights
  }) {
    let inlineEditorRendered = false;
    const nextHistoryMarkup = new Map();
    const nextVirtualShellCache = new Map();
    const roundPartSignatures = [];
    const exchangeKeys = [];
    const exchangeVirtualized = [];
    let activeStreamingCandidate;
    // Only settled historical rounds can be reused. Current/retry/edit state
    // remains live, and replaced history is checked by compact structural hash.
    const historyContext = computeHistoryContext(task.taskId, state.detail, windows);
    const lifecycleEvents = state.detail?.events;
    const lifecycleEventsLen = lifecycleEvents?.length ?? 0;
    const recentStart = Math.max(0, rounds.length - RECENT_LIVE_EXCHANGES);

    const renderUserBubble = (message, viewKey, extraClass = "") => {
      const text = visibleText(message.content);
      if (!text.trim() && !message.localUploads?.length) return "";
      if (message.delivery === "followUp" && message.pending) return "";
      // An answer the person gave to Formicand's own question is not a new
      // request. It has to travel to the model as a user turn for the run to
      // continue, but showing it as one made the transcript read as if they
      // had asked for something twice. It is rendered where it belongs:
      // attached to the question it answers.
      const answered = answeredRequestFor(message, state.detail?.humanRequests);
      if (answered) {
        const key = `${task.taskId}:human-answer:${answered.requestId}`;
        return ui`<article class="chat-message human-answer" data-view-key="${esc(key)}"><div class="message-copy"><details class="human-answer-details" data-activity-key="${esc(key)}"><summary title="已回答，点击查看问题和回复">${icon("help")}<span>回答问题</span>${icon("check", "human-answer-check")}<span class="sr-only">已回答</span></summary><div class="human-answer-content"><div class="human-answer-question">${esc(answered.question)}</div><div class="human-answer-value markdown-body">${markdown(answered.answer)}</div></div></details></div></article>`;
      }
      const editor = messageEdit?.markup(task.taskId, message.id) || "";
      if (editor) inlineEditorRendered = true;
      const editable = message.id && message.id === state.detail?.editableMessage?.messageId;
      const typed = renderUserText(text, markdown, viewKey + ":attachments", message.localUploads);
      // Upload IDs already exist before the request and survive its acknowledgement.
      // Keep the decoded thumbnails and any expanded list when the message ID arrives.
      if (typed.uploadKey) viewKey = `${task.taskId}:uploads:${typed.uploadKey}`;
      // An attachment-only message has no words, so no empty bubble under its cards.
      const bubble = editor
        ? `<div class="markdown-body">${typed.body}</div>${editor}${messageEdit.actions?.(task.taskId, message.id) || ""}`
        : typed.body && `<div class="markdown-body">${typed.body}</div>`;
      const cls = `chat-message user${editor ? " is-editing" : ""}${extraClass ? ` ${extraClass}` : ""}`;
      return `<article class="${cls}" data-history-message="${esc(`user:${message.id || message.timestamp}`)}" data-view-key="${esc(viewKey)}"><div class="message-copy">${editor ? "" : typed.uploads}${editor ? "" : browserQuotes(message.browserSources?.filter((page) => page.selection))}${bubble ? `<div class="user-message-bubble">${bubble}</div>` : ""}${editor ? "" : userActions(message, editable, typed.hasText)}</div></article>`;
    };

    const renderFinalBubble = (message, active, round, receipt = "") => {
      const text = visibleText(message.content);
      if (!text.trim()) return "";
      return `<article class="chat-message main" data-history-message="${esc(`assistant:${message.id || message.timestamp}`)}" data-answer-kind="final"${message.id ? ` data-message-id="${esc(message.id)}"` : ""}><div class="message-copy">${mainAuthor(message.timestamp)}${task.browserSession ? pageLinks(browserReads(round)) : ""}<div class="markdown-body">${markdown(text)}</div>${browserQuotes(message.browserSources)}${receipt}${active ? "" : replyActions(message, round)}</div></article>`;
    };

    const parts = rounds.map((round, roundIndex) => {
      const isCurrent = round.isCurrent;
      const cacheKey = `${task.taskId}:${round.key}`;
      exchangeKeys.push(cacheKey);
      const historyOpen = hasOpenHistory(cacheKey);
      const cacheable =
        !isCurrent &&
        !(
          editing &&
          round.exchanges.some((exchange) =>
            exchange.messages.some((message) => message.id === messageEdit.editingMessageId)
          )
        ) &&
        !round.exchanges.some((entry) => entry.awaitingDelivery) &&
        !historyOpen;
      const inLiveWindow =
        !virtualizeEnabled ||
        (virtualWindow.end < 0 && roundIndex >= recentStart) ||
        (roundIndex >= virtualWindow.start && roundIndex <= virtualWindow.end);
      const canVirtualize =
        cacheable &&
        round.exchanges.length === 1 &&
        !inLiveWindow &&
        !round.lead.messages.some(
          (message) =>
            windowDividers.has(message) ||
            (message.role === "user" && answeredRequestFor(message, state.detail?.humanRequests))
        );
      if (canVirtualize) {
        const exchange = round.lead;
        const execution = exchangeExecutionState(exchange.events);
        const interrupted = ["cancelled", "failed", "paused", "waiting"].includes(execution.terminal);
        const finalIndex = interrupted ? -1 : finalAnswerIndex(exchange.messages, state.detail, false);
        if (finalIndex >= 0) {
          exchangeVirtualized.push(true);
          const measured = measuredHeights.get(cacheKey);
          const userIndex = exchange.messages.findIndex(
            (message) =>
              message.role === "user" &&
              !(message.delivery === "followUp" && message.pending) &&
              visibleText(message.content).trim()
          );
          const userMessage = userIndex >= 0 ? exchange.messages[userIndex] : undefined;
          const finalMessage = exchange.messages[finalIndex];
          const userH = userMessage
            ? measured?.userH || estimateUserHeight(visibleText(userMessage.content))
            : 0;
          const mainH = measured?.mainH || estimateMainHeight(visibleText(finalMessage.content));
          const shellKey = `${cacheKey}:${roundIndex}:${userMessage?.id || userIndex}:${finalMessage.id || ""}:${userH}:${mainH}`;
          let shell = virtualShellCache.get(shellKey);
          if (!shell) {
            const userShell = userMessage
              ? `<article class="chat-message user is-virtual-shell" data-history-message="${esc(`user:${userMessage.id || userMessage.timestamp}`)}" data-view-key="${esc(`${cacheKey}:user:${userMessage.id || userIndex}`)}" data-virtual-exchange="${roundIndex}" style="min-height:${userH}px"></article>`
              : "";
            const mainShell = `<article class="chat-message main is-virtual-shell" data-history-message="${esc(`assistant:${finalMessage.id || finalMessage.timestamp}`)}" data-answer-kind="final" data-virtual-exchange="${roundIndex}"${finalMessage.id ? ` data-message-id="${esc(finalMessage.id)}"` : ""} style="min-height:${mainH}px"></article>`;
            const markup = `${userShell}${mainShell}`;
            shell = { markup, sig: fingerprint(markup) };
          }
          nextVirtualShellCache.set(shellKey, shell);
          roundPartSignatures.push(shell.sig);
          return shell.markup;
        }
      }
      exchangeVirtualized.push(false);
      const cached = historyMarkup.get(cacheKey);
      const singleExchange = round.exchanges.length === 1 ? round.lead : undefined;
      // The append-only projector retains historical exchange identities.
      // Only single-exchange rounds use this shortcut; multi-input rounds
      // (`singleExchange === undefined`) always compare structural fingerprints.
      if (
        cacheable &&
        singleExchange &&
        cached?.context === historyContext &&
        cached.open === historyOpen &&
        cached.lifecycleEventsRef === lifecycleEvents &&
        cached.lifecycleEventsLen === lifecycleEventsLen &&
        sameSingleExchange(cached.exchange, singleExchange)
      ) {
        nextHistoryMarkup.set(cacheKey, cached);
        roundPartSignatures.push(cached.partFingerprint);
        return cached.markup;
      }
      const elapsed = cacheable ? executionElapsedMs(round.events, lifecycleEvents) : undefined;
      if (
        cacheable &&
        singleExchange &&
        cached?.context === historyContext &&
        cached.exchange === singleExchange &&
        cached.open === historyOpen &&
        cached.elapsed === elapsed
      ) {
        const updated = { ...cached, lifecycleEventsRef: lifecycleEvents, lifecycleEventsLen };
        nextHistoryMarkup.set(cacheKey, updated);
        roundPartSignatures.push(updated.partFingerprint);
        return updated.markup;
      }
      const signature = cacheable ? fingerprint([round.exchanges, elapsed, historyOpen]) : undefined;
      if (cacheable && cached?.context === historyContext && cached.signature === signature) {
        const updated = {
          ...cached,
          exchange: singleExchange,
          lifecycleEventsRef: lifecycleEvents,
          lifecycleEventsLen
        };
        nextHistoryMarkup.set(cacheKey, updated);
        roundPartSignatures.push(updated.partFingerprint);
        return updated.markup;
      }
      const active =
        isCurrent &&
        !state.detail?.parked &&
        Boolean(state.detail?.runtime?.active || state.submittingTaskId === task.taskId || resendActive);

      // Single-exchange round: standard L0 -> L1 -> L2 -> L3 rendering.
      if (singleExchange) {
        const exchange = singleExchange;
        const execution = exchangeExecutionState(exchange.events);
        const interrupted = ["cancelled", "failed", "paused", "waiting"].includes(execution.terminal);
        const waiting = execution.terminal === "waiting" && task.status === "waiting";
        const finalIndex = interrupted ? -1 : finalAnswerIndex(exchange.messages, state.detail, isCurrent);
        const finalText = finalIndex >= 0 ? visibleText(exchange.messages[finalIndex].content).trim() : "";
        const historyKey = `${task.taskId}:${exchange.key}`;
        const stopped =
          execution.stopped ??
          (execution.terminal === "cancelled" && !(isCurrent && failure) ? {} : undefined);
        const {
          markup: workflow,
          streamingAnswer,
          criteriaRecords = []
        } = renderLiveActivity(
          exchange.events,
          active,
          finalIndex >= 0,
          finalText,
          historyOpen,
          historyKey,
          (interrupted && !waiting && !paused) || (isCurrent && Boolean(failure)),
          isCurrent,
          stopped
        );
        const workflowIndex = !active && finalIndex >= 0 ? finalIndex : -1;
        if (active && workflowIndex < 0 && streamingAnswer) {
          activeStreamingCandidate = {
            roundIndex,
            exchange,
            historyKey,
            expectedKey: streamingAnswer.expectedKey,
            streaming: streamingAnswer.state
          };
        }
        const rendered =
          exchange.messages
            .map((message, index) => {
              if (message.role === "user")
                return renderUserBubble(message, `${historyKey}:user:${message.id || index}`);
              if (index !== finalIndex) return "";
              return `${index === workflowIndex ? workflow : ""}${renderFinalBubble(message, active, round, index === workflowIndex ? criteriaReceipt(criteriaRecords) : "")}`;
            })
            .map((markup, index) => markup + (windowDividers.get(exchange.messages[index]) ?? ""))
            .join("") +
          (workflowIndex < 0
            ? active
              ? `<article class="chat-message main" data-view-key="${esc(`${historyKey}:response`)}" data-answer-kind="pending" aria-busy="true"><div class="message-copy">${workflow || renderThinkingPlaceholder(historyKey)}</div></article>`
              : workflow
            : "");
        const partFingerprint = fingerprint(rendered);
        if (cacheable)
          nextHistoryMarkup.set(cacheKey, {
            context: historyContext,
            signature,
            markup: rendered,
            partFingerprint,
            exchange,
            open: historyOpen,
            elapsed,
            lifecycleEventsRef: lifecycleEvents,
            lifecycleEventsLen
          });
        roundPartSignatures.push(partFingerprint);
        return rendered;
      }

      // Multi-input round (mid-run interjections or waiting-state follow-ups):
      // Live while active (chronological L1 around each user bubble). Once the
      // tail settles with a final answer, one L0 fold summarizes the whole
      // round above the interjected user bubbles, and expanding L0 interleaves
      // each segment's L1 back into its exact chronological position.
      const tail = round.tail;
      const tailExecution = exchangeExecutionState(tail.events);
      const tailInterrupted = ["cancelled", "failed", "paused", "waiting"].includes(tailExecution.terminal);
      const tailWaiting = tailExecution.terminal === "waiting" && task.status === "waiting";
      const tailStopped =
        tailExecution.stopped ??
        (tailExecution.terminal === "cancelled" && !(isCurrent && failure) ? {} : undefined);
      const finalIndex =
        tailInterrupted || tail.awaitingDelivery
          ? -1
          : finalAnswerIndex(tail.messages, state.detail, isCurrent);
      const finalText = finalIndex >= 0 ? visibleText(tail.messages[finalIndex].content).trim() : "";
      const roundKey = cacheKey;
      const segmentKeyFor = (ex, segIndex) => (segIndex === 0 ? roundKey : `${roundKey}:ex:${ex.key}`);
      const tailIndex = round.exchanges.length - 1;
      const tailActive = active && round.indices[tailIndex] === currentExchangeIndex;
      const tailResult = renderLiveActivity(
        tail.events,
        tailActive,
        finalIndex >= 0,
        finalText,
        false,
        segmentKeyFor(tail, tailIndex),
        (tailInterrupted && !tailWaiting && !paused) || (isCurrent && Boolean(failure)),
        isCurrent,
        tailStopped,
        { rawL1: true }
      );
      const roundCollapsible = !active && tailResult.collapsible && finalIndex >= 0;

      const renderExchangeUsers = (ex, segIndex, extraClass = "") =>
        ex.messages
          .map((message, index) => {
            if (message.role !== "user") return "";
            const bubble = renderUserBubble(
              message,
              `${segmentKeyFor(ex, segIndex)}:user:${message.id || index}`,
              extraClass
            );
            return bubble + (windowDividers.get(message) ?? "");
          })
          .join("");

      let rendered = "";
      if (roundCollapsible) {
        const segmentResults = round.exchanges.map((ex, segIndex) =>
          segIndex === tailIndex
            ? tailResult
            : renderLiveActivity(
                ex.events,
                false,
                false,
                "",
                false,
                segmentKeyFor(ex, segIndex),
                false,
                false,
                undefined,
                {
                  rawL1: true
                }
              )
        );
        const hasAnyActivity = segmentResults.some((result) => result.hasActivity);
        const leadUsers = renderExchangeUsers(round.lead, 0);
        const fold = hasAnyActivity
          ? renderRoundFold(roundKey, round.events, historyOpen, historyOpen ? segmentResults[0].markup : "")
          : "";
        const middle = round.exchanges
          .slice(1)
          .map((ex, offset) => {
            const segIndex = offset + 1;
            const userMarkup = renderExchangeUsers(ex, segIndex, historyOpen ? "" : "is-round-interjection");
            const segMarkup =
              historyOpen && segmentResults[segIndex].hasActivity && segmentResults[segIndex].markup
                ? `<div class="execution-timeline execution-continuation">${segmentResults[segIndex].markup}</div>`
                : "";
            return `${userMarkup}${segMarkup}`;
          })
          .join("");
        const finalMessage = tail.messages[finalIndex];
        const finalMarkup =
          renderFinalBubble(
            finalMessage,
            false,
            round,
            criteriaReceipt(segmentResults.flatMap((result) => result.criteriaRecords ?? []))
          ) + (windowDividers.get(finalMessage) ?? "");
        const preview = historyOpen
          ? ""
          : (segmentResults.findLast((result) => result.previewMarkup)?.previewMarkup() ?? "");
        rendered = `${leadUsers}${fold}${middle}${preview}${finalMarkup}`;
      } else {
        rendered = round.exchanges
          .map((ex, segIndex) => {
            const exIndex = round.indices[segIndex];
            const exActive = active && exIndex === currentExchangeIndex;
            const exKey = segmentKeyFor(ex, segIndex);
            const userMarkup = renderExchangeUsers(ex, segIndex);
            if (ex.awaitingDelivery) return userMarkup;
            const segResult =
              segIndex === tailIndex
                ? tailResult
                : renderLiveActivity(
                    ex.events,
                    exActive,
                    false,
                    "",
                    false,
                    exKey,
                    false,
                    exActive,
                    undefined,
                    {
                      rawL1: true
                    }
                  );
            const body = exActive
              ? `<article class="chat-message main" data-view-key="${esc(`${exKey}:response`)}" data-answer-kind="pending" aria-busy="true"><div class="message-copy">${segResult.markup || renderThinkingPlaceholder(exKey)}</div></article>`
              : segResult.markup
                ? `<article class="chat-message main" data-view-key="${esc(`${exKey}:response`)}" data-answer-kind="continuation"><div class="message-copy">${segResult.markup}</div></article>`
                : "";
            return `${userMarkup}${body}`;
          })
          .join("");
      }
      const partFingerprint = fingerprint(rendered);
      if (cacheable)
        nextHistoryMarkup.set(cacheKey, {
          context: historyContext,
          signature,
          markup: rendered,
          partFingerprint,
          open: historyOpen,
          elapsed,
          lifecycleEventsRef: lifecycleEvents,
          lifecycleEventsLen
        });
      roundPartSignatures.push(partFingerprint);
      return rendered;
    });
    historyMarkup = nextHistoryMarkup;
    virtualShellCache = nextVirtualShellCache;
    return {
      parts,
      roundPartSignatures,
      exchangeKeys,
      exchangeVirtualized,
      activeStreamingCandidate,
      inlineEditorRendered
    };
  }
  function clear() {
    historyMarkup.clear();
    virtualShellCache.clear();
    cachedContext = undefined;
  }
  return { render, clear };
}
