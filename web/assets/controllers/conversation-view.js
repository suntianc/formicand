import { createConversationViewport } from "./conversation-viewport.js";
import { patchStreamingAnswer } from "./conversation-stream-view.js";
import { stoppedRequestFailure } from "./conversation-failure.js";
import { patchConversationParts, readingAnchor } from "./conversation-parts.js";
import { withResentEdit } from "./conversation-resend.js";
import { createConversationRounds } from "./conversation-rounds.js";
import { atConversationEnd } from "./conversation-layout.js";
import { hydrateLinkPreviews } from "../link-previews.js";
import { createToolDetailControls } from "./tool-detail-controls.js";
import { createConversationActivityView } from "./conversation-activity-view.js";
import { language, ui } from "../ui/language.js";
import { copyFromButton } from "../ui/copy.js";
import { welcomeMarkup } from "./new-session.js";
import { replyTime } from "../ui/time-format.js";
import { installReplySources, replySources } from "../ui/reply-sources.js";
import { browserReads, hydrateBrowserReply } from "../ui/browser-session.js";
import { createConversationProjection } from "./conversation-projection.js";
import { assistantDisplayContent } from "../activity.js";
import { isMachineTurn, groupConversationRounds } from "../conversation.js";
import { renderMarkdown } from "../markdown.js";
import { artifactReferencePath, resolveArtifactLink } from "../artifacts.js";
import { escapeHtml as esc } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { playMotion, reducedMotion, rememberMotionPhase } from "../ui/motion.js";
import { createStreamReveal } from "../ui/stream-reveal.js";
import { contextWindowDividers, contextWindowPending } from "../ui/context-window.js";
import { selectedWindowProgress } from "../context-window-progress.js";
import { fingerprint } from "../ui/fingerprint.js";
import { dispatchKey, dispatchMessages } from "./subagent-view.js";
import { reconcileMarkup } from "../ui/reconcile.js";

/** Two placeholder rounds in the shape of the conversation that is loading. */
function conversationSkeleton() {
  const round = (bubble, lines) =>
    `<div class="conversation-skeleton-round"><span class="conversation-skeleton-bubble" style="--w:${bubble}"></span>${lines
      .map((width) => `<span class="conversation-skeleton-line" style="--w:${width}"></span>`)
      .join("")}</div>`;
  return `<div class="conversation-skeleton" role="status" data-history-loading><span class="sr-only">${esc(
    ui("正在加载对话…")
  )}</span>${round("42%", ["100%", "94%", "97%", "58%"])}${round("28%", ["88%", "71%"])}</div>`;
}

function queryInRoots(roots, selector) {
  const results = [];
  for (const root of roots) {
    if (!root || root.nodeType !== 1) continue;
    if (root.matches?.(selector)) results.push(root);
    if (root.querySelectorAll) for (const node of root.querySelectorAll(selector)) results.push(node);
  }
  return results;
}

/** Renders conversation history; networking and application windows are supplied by the page. */
export function createConversationView({
  state,
  $,
  textContent,
  retry,
  retryDetail,
  retryWindow,
  edit,
  messageEdit,
  openArtifact,
  openFiles,
  fork,
  resolveFile,
  loadToolDetail,
  hydrateImages = () => {}
}) {
  const streamReveal = createStreamReveal();
  let pendingWindow;
  const activityStates = new Map();
  const browserChecks = new Map();
  // Session-scoped on-demand L3 tool detail cache. Cleared on task switch so
  // large tool arguments/outputs never accumulate across conversations.
  const TOOL_DETAIL_CACHE_LIMIT = 32;
  let toolDetailTaskId;
  let toolDetailEpoch = 0;
  const toolDetails = new Map();
  const resetToolDetails = (taskId) => {
    if (toolDetailTaskId === taskId) return;
    toolDetailTaskId = taskId;
    toolDetailEpoch += 1;
    toolDetails.clear();
  };
  const toolDetailFor = loadToolDetail
    ? (taskId, call) => {
        if (!taskId || !call?.id) return undefined;
        resetToolDetails(state.subagent || taskId);
        const scope = state.subagent ? dispatchKey(state.subagent) : call.runId || "";
        const detailKey = `${scope}:${call.toolOffset ?? ""}:${call.id}:${call.completed ? "done" : "live"}`;
        const cached = toolDetails.get(detailKey);
        if (cached) {
          toolDetails.delete(detailKey);
          toolDetails.set(detailKey, cached);
          return cached;
        }
        const epoch = toolDetailEpoch;
        const live = call.completed && toolDetails.get(detailKey.slice(0, -4) + "live");
        const entry = live?.status === "ready" ? { ...live, detailKey } : { status: "loading", detailKey };
        toolDetails.set(detailKey, entry);
        if (toolDetails.size > TOOL_DETAIL_CACHE_LIMIT) {
          const oldest = toolDetails.keys().next().value;
          if (oldest !== undefined) toolDetails.delete(oldest);
        }
        const dispatch = state.subagent;
        Promise.resolve(loadToolDetail(taskId, call.id, call.runId, call.toolOffset)).then(
          (data) => {
            if (epoch !== toolDetailEpoch || state.selected !== taskId || state.subagent !== dispatch) return;
            toolDetails.set(detailKey, {
              status: "ready",
              detailKey,
              runId: data?.runId,
              arguments: data?.arguments,
              result: data?.result
            });
            redrawActivities();
          },
          () => {
            if (epoch !== toolDetailEpoch || state.selected !== taskId || state.subagent !== dispatch) return;
            toolDetails.set(detailKey, { status: "error", detailKey });
            redrawActivities();
          }
        );
        return entry;
      }
    : undefined;
  const markdown = (source, options = {}) => {
    if (state.subagent) return renderMarkdown(source, options);
    return renderMarkdown(source, {
      resolveLocalLink: (path) => resolveArtifactLink(state.detail, path),
      resolveArtifactPath: (path) => artifactReferencePath(state.detail, path),
      resolveFile,
      // Bare web addresses and long paths in a reply read as chips, like written links.
      linkify: true,
      ...options
    });
  };
  const hasOpenActivity = (prefix) => {
    const match = `${prefix}:`;
    for (const [key, entry] of activityStates) if (entry?.open && key.startsWith(match)) return true;
    return false;
  };
  const isHistoryOpenFor = (key) => {
    if (state.executionHistoryOpen.has(key)) return Boolean(state.executionHistoryOpen.get(key));
    return hasOpenActivity(key);
  };
  const toolControls = createToolDetailControls($("#conversation"), redrawActivities);
  const { renderLiveActivity, renderRoundFold, renderThinkingPlaceholder, renderStreamingAnswerBody } =
    createConversationActivityView({
      markdown,
      activityContext: () => ({
        taskId: state.selected,
        detail: state.subagent ? { storageRoot: state.detail?.storageRoot } : (state.detail ?? {})
      }),
      isHistoryOpen: isHistoryOpenFor,
      isActivityOpen: (key) => Boolean(activityStates.get(key)?.open),
      toolControls,
      toolDetailFor
    });
  const visibleText = (content) =>
    Array.isArray(content)
      ? content
          .map((part) => (typeof part === "string" ? part : part?.type === "text" ? part.text || "" : ""))
          .join("")
      : String(textContent(content) || "");
  // The copy button owns its temporary checkmark across catalog and stream refreshes.
  const copyKey = (message) => esc(`copy:${language}:${message.id ?? message.timestamp ?? ""}`);
  // Under a sent message, as Codex shows it: when it was sent, copy, and edit
  // for the one message that can still be edited.
  const userActions = (message, editable, hasText) => {
    const time = Number.isFinite(message.timestamp) ? replyTime(message.timestamp) : undefined;
    return `<div class="user-message-actions" role="toolbar" aria-label="${ui("消息操作")}">${
      time
        ? `<time class="user-message-time" datetime="${esc(time.iso)}" title="${esc(time.full)}">${esc(time.short)}</time>`
        : ""
    }${hasText ? `<button type="button" class="app-button" data-user-copy data-ui-owned="${copyKey(message)}" aria-label="${ui("复制消息")}" title="${ui("复制消息")}">${icon("copy")}</button>` : ""}${
      editable
        ? `<button type="button" class="app-button" data-edit-message="${esc(message.id)}" aria-label="${ui("编辑消息")}" title="${ui("编辑消息")}">${icon("pencil")}</button>`
        : ""
    }</div>`;
  };
  // A settled reply can draw on pages read before and after a mid-round instruction.
  const replyActions = (message, round) => {
    return `<div class="reply-actions${round.isCurrent ? " is-latest" : ""}" role="toolbar" aria-label="${ui("回复操作")}"><button type="button" class="reply-action" data-reply-copy data-ui-owned="${copyKey(message)}" title="${ui("复制回复")}" aria-label="${ui("复制回复")}">${icon("copy")}</button>${
      message.id && fork
        ? `<button type="button" class="reply-action" data-reply-fork="${esc(message.id)}" data-ui-owned="fork:${esc(message.id)}" title="${ui("从这条回复 Fork 出新会话")}">${icon("git-branch")}<span>Fork</span></button>`
        : ""
    }${replySources(round.events, `${state.selected}:${round.key}`, state.detail?.task?.browserSession ? browserReads(round) : [], state.detail?.task?.browserSession?.page)}</div>`;
  };
  const errorDetailsOpen = new Set();
  const boundNodes = new WeakSet();
  let lastRenderArgs;
  // What the conversation's children were built from: one markup string per
  // exchange, how many top-level nodes each became, and the trailing parts.
  let lastRender;
  // The messages already on screen for the conversation shown, so only a
  // message that arrives while it is open slides in. Opening a conversation
  // fades it in as a whole instead of replaying every message.
  let shownMessages = { taskId: undefined, keys: new Set(), count: 0 };
  function animateArrivals(scroll, taskId, historyPrepend) {
    // Settled replies and their virtual shells carry a history key. Counting
    // them keeps the next arrival in the same slot when a placeholder settles.
    const articles = [
      ...scroll.querySelectorAll(".chat-message:is([data-view-key], [data-history-message])")
    ];
    // Optimistic user messages already have a positional view key before
    // their durable history id arrives.
    const keyOf = (article) => article.dataset.viewKey || article.dataset.historyMessage;
    const keys = articles.map(keyOf);
    const opened = shownMessages.taskId !== taskId;
    const grew = !opened && articles.length > shownMessages.count;
    const arrived = opened
      ? []
      : articles.slice(shownMessages.count).filter((article) => !shownMessages.keys.has(keyOf(article)));
    shownMessages = { taskId, keys: new Set(keys), count: articles.length };
    if (historyPrepend || reducedMotion()) return;
    if (opened && articles.length) playMotion(scroll, "fade");
    // A message whose key changed in place (a local message confirmed by the
    // server) does not add to the count and stays still.
    if (grew) for (const article of arrived) playMotion(article, "message");
  }
  let streamFastState;
  let renderedEditTask;
  const viewport = createConversationViewport({
    currentRender: () =>
      !state.subagent && lastRenderArgs && state.selected === lastRenderArgs.task?.taskId
        ? lastRender
        : undefined,
    redraw: () => renderConversation(lastRenderArgs.messages, lastRenderArgs.task, { virtualScroll: true })
  });
  // The newest message sent from this page that the view has already scrolled
  // to. Sending scrolls to the end once; after that the reader's position
  // decides, so scrolling up while a reply streams is not pulled back (#24).
  let followedLocal;
  const thinkingPhase = rememberMotionPhase();
  const detailsOpen = (node) => (typeof node.open === "boolean" ? node.open : node.hasAttribute("open"));
  const readable = (node) => {
    if (!detailsOpen(node)) return false;
    for (let parent = node.parentElement; parent; parent = parent.parentElement)
      if (parent.tagName === "DETAILS" && !detailsOpen(parent)) return false;
    return true;
  };
  const readingCopies = (node) =>
    [...node.querySelectorAll(".reasoning-copy, .tool-copy")].filter(
      (copy) => copy.closest("details[data-activity-key]") === node
    );
  const restoreReadingPosition = (node) => {
    const saved = activityStates.get(node.dataset.activityKey);
    if (!saved || !readable(node)) return;
    for (const [index, copy] of readingCopies(node).entries()) {
      const position = saved.positions?.[copy.dataset.readingKey || index];
      if (!position) continue;
      copy.scrollTop = position.scrollTop;
      copy.scrollLeft = position.scrollLeft;
    }
  };
  const rememberActivity = (node) => {
    const saved = activityStates.get(node.dataset.activityKey);
    if (!detailsOpen(node) && !saved?.positions) {
      activityStates.delete(node.dataset.activityKey);
      return;
    }
    const copies = readable(node) ? readingCopies(node) : [];
    activityStates.delete(node.dataset.activityKey);
    if (activityStates.size >= 1024) activityStates.delete(activityStates.keys().next().value);
    activityStates.set(node.dataset.activityKey, {
      open: detailsOpen(node),
      positions: copies.length
        ? Object.fromEntries(
            copies.map((copy, index) => [
              copy.dataset.readingKey || index,
              {
                scrollTop: copy.scrollTop || 0,
                scrollLeft: copy.scrollLeft || 0
              }
            ])
          )
        : saved?.positions || {}
    });
  };
  const isLazyDisclosure = (node) =>
    node.classList.contains("execution-history") ||
    node.classList.contains("process-segment") ||
    node.classList.contains("tool-details");
  const hasLazyBody = (node) => {
    if (node.classList.contains("execution-history"))
      return Boolean(node.querySelector(":scope > .execution-timeline")) || node.dataset.l0Expanded === "1";
    if (node.classList.contains("process-segment"))
      return Boolean(node.querySelector(":scope > .live-workflow"));
    if (node.classList.contains("tool-details"))
      return Boolean(node.querySelector(":scope > .tool-details-body"));
    return true;
  };
  const hasOpenHistory = (cacheKey) => isHistoryOpenFor(cacheKey);
  const roundRenderer = createConversationRounds({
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
  });
  function redrawActivities() {
    if (state.subagent) renderSubagent(true);
    else if (lastRenderArgs && state.selected === lastRenderArgs.task?.taskId)
      renderConversation(lastRenderArgs.messages, lastRenderArgs.task, { preserveScroll: true });
  }
  const rerenderForToggle = (node) => {
    if (!isLazyDisclosure(node) || detailsOpen(node) === hasLazyBody(node)) return;
    redrawActivities();
  };
  const normalizedAssistantCache = new WeakMap();
  const normalizeMessages = (messages) => {
    // Presentation repair applies only to assistant output. Original messages
    // remain durable and user-authored Markdown/code is never normalized.
    return (messages || []).map((message) => {
      if (message.role !== "assistant") return message;
      let cached = normalizedAssistantCache.get(message);
      if (!cached || cached.content !== message.content) {
        cached = {
          content: message.content,
          normalized: { ...message, content: assistantDisplayContent(message.content, { includeRaw: true }) }
        };
        normalizedAssistantCache.set(message, cached);
      }
      return cached.normalized;
    });
  };
  const projectExchanges = createConversationProjection(normalizeMessages);
  const conversation = $("#conversation");
  installReplySources(conversation);
  conversation?.addEventListener("click", async (event) => {
    const detailRetry = event.target.closest?.("[data-tool-detail-retry]");
    if (detailRetry) {
      const retryKey = detailRetry.dataset.toolDetailRetry;
      if (retryKey) toolDetails.delete(retryKey);
      redrawActivities();
      return;
    }
    const userCopy = event.target.closest?.("[data-user-copy]");
    if (userCopy) {
      const typed = userCopy.closest(".chat-message.user")?.querySelector(".user-text")?.textContent ?? "";
      await copyFromButton(userCopy, typed);
      return;
    }
    const button = event.target.closest?.("[data-reply-copy], [data-reply-fork]");
    const article = button?.closest(".chat-message.main");
    if (!article) return;
    const messageId = article.dataset.messageId;
    if (button.hasAttribute("data-reply-fork")) {
      if (button.disabled) return;
      button.disabled = true;
      try {
        await fork?.(state.selected, button.dataset.replyFork);
      } finally {
        if (button.isConnected) button.disabled = false;
      }
      return;
    }
    const message = messageId && state.detail?.messages?.find((entry) => entry.id === messageId);
    const source = message
      ? visibleText(assistantDisplayContent(message.content, { includeRaw: true })).trim()
      : article.querySelector(".markdown-body")?.innerText || "";
    await copyFromButton(button, source);
  });

  function renderFailure(task, failure) {
    const open = errorDetailsOpen.has(task.taskId);
    return ui`<div class="request-error" role="alert" data-recovery-task="${esc(task.taskId)}">
      <div class="run-error-head">${icon("circle-alert")}<strong>${esc(failure.title)}</strong>${failure.retryCount ? ui`<span class="run-error-retry">${ui("已自动重试 ")}${failure.retryCount}${ui("次")}</span>` : ""}</div>
      <div class="request-error-actions">
        <button data-retry-request data-ui-owned="retry:${esc(task.taskId)}" type="button" title="${ui("从中断的步骤继续")}">${icon("rotate-ccw")}<span>重试</span></button>
        <button data-error-details type="button" aria-expanded="${open}">${icon("chevron-down")}<span>查看详情</span></button>
      </div>
      <div class="run-error-detail" data-error-detail ${open ? "" : "hidden"}>
        ${failure.errorType ? ui`<p data-error-type>错误类型：${esc(failure.errorType)}</p>` : ""}
        <p>${esc(failure.message)} ${allPreservedMessage(task)}${failure.suggestRetry === false ? "" : ui("可以手动重试继续。")}</p>
      </div>
    </div>`;
  }
  function allPreservedMessage(task) {
    return task.taskId && state.detail?.messages?.length ? ui("你发送的内容和已有过程已保留。") : "";
  }
  function bindArtifactLinks(roots) {
    if (openFiles)
      for (const list of queryInRoots(roots, ".reference-list")) {
        if (
          list.nextElementSibling?.hasAttribute("data-all-files") ||
          list.querySelectorAll("[data-file-ref],[data-message-artifact]").length < 2
        )
          continue;
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.allFiles = "";
        button.innerHTML = `${icon("folder")}${ui("全部文件")}${icon("chevron-right")}`;
        button.addEventListener("click", () => openFiles(""));
        list.after(button);
      }
    queryInRoots(roots, "[data-message-artifact]").forEach((link) => {
      if (boundNodes.has(link)) return;
      boundNodes.add(link);
      link.addEventListener("click", (event) => {
        // ⌘/Ctrl clicks open the file in its default application; backend-files.js keeps the browser from a new window.
        if (event.button || event.altKey) return;
        event.preventDefault();
        const path = link.dataset.messageArtifact;
        const taskId = link.dataset.messageTask;
        if (
          state.selected === taskId &&
          state.detail?.task?.taskId === taskId &&
          state.detail.artifacts?.some(
            (artifact) => artifact.taskId === taskId && artifact.relativePath === path
          )
        )
          openArtifact?.(path, {
            inApp: event.metaKey || event.ctrlKey,
            line: Number(link.dataset.fileLine) || undefined
          });
      });
    });
  }

  function findStreamingAnswerNode(roots, expectedKey) {
    for (const node of queryInRoots(roots, "[data-streaming-answer]")) {
      if (node.dataset?.activityKey === expectedKey) return node;
    }
    return undefined;
  }

  /** What has the keyboard, so a replaced row can take it back. */
  function focusedDisclosure(scroll, taskId) {
    const focused = scroll.ownerDocument.activeElement;
    const detail = focused?.tagName === "SUMMARY" ? focused.parentElement : undefined;
    const recovery = focused?.closest?.("[data-recovery-task]");
    return {
      activityKey: detail?.dataset.activityKey,
      historyKey: detail?.dataset.historyKey,
      retry: recovery?.dataset.recoveryTask === taskId && Boolean(focused?.hasAttribute("data-retry-request"))
    };
  }

  // While a sent user message is still local, its exchange key is positional
  // ("position:N"). Once persistence confirms the message's real key, carry
  // over any disclosures and focus the reader already opened during the run.
  function carryProvisionalKeys(exchanges, taskId, focus) {
    const provisionalStates = [...activityStates].filter(([key]) => key.startsWith(taskId + ":position:"));
    for (const [exchangeIndex, exchange] of exchanges.entries()) {
      const provisional = `${taskId}:position:${exchangeIndex}`;
      const actual = `${taskId}:${exchange.key}`;
      if (provisional === actual) continue;
      if (state.executionHistoryOpen.has(provisional)) {
        if (!state.executionHistoryOpen.has(actual))
          state.executionHistoryOpen.set(actual, state.executionHistoryOpen.get(provisional));
        state.executionHistoryOpen.delete(provisional);
      }
      const prefix = `${provisional}:`;
      for (const [key, value] of provisionalStates) {
        if (!key.startsWith(prefix)) continue;
        const migrated = `${actual}:${key.slice(prefix.length)}`;
        if (!activityStates.has(migrated)) activityStates.set(migrated, value);
        activityStates.delete(key);
      }
      if (focus.historyKey === provisional) focus.historyKey = actual;
      if (focus.activityKey?.startsWith(prefix))
        focus.activityKey = `${actual}:${focus.activityKey.slice(prefix.length)}`;
    }
  }

  /** Nothing to draw yet: the history on its way, why it did not come, or the welcome. */
  function renderEmpty(task) {
    viewport.deactivate();
    if (state.detail?.loading) {
      const conversation = $("#conversation");
      if (!state.detail.loadError) {
        if (!conversation.querySelector("[data-history-loading]"))
          conversation.innerHTML = conversationSkeleton();
      } else conversation.replaceChildren();
      if (state.detail.loadError) {
        const error = document.createElement("p");
        error.textContent = state.detail.loadError;
        const button = document.createElement("button");
        button.className = "app-button is-secondary";
        button.textContent = ui("重试");
        button.onclick = () => retryDetail(task.taskId);
        conversation.append(error, button);
      }
      lastRender = undefined;
      roundRenderer.clear();
      streamFastState = undefined;
      return;
    }
    const conversation = $("#conversation");
    if (!conversation.querySelector(".welcome-empty"))
      conversation.innerHTML = welcomeMarkup("welcome-empty");
    thinkingPhase.clear();
    lastRender = undefined;
    roundRenderer.clear();
    streamFastState = undefined;
    renderedEditTask = undefined;
  }

  /** The parts after the last round: a restored edit, why the task stopped, and a window being changed. */
  function trailingMarkup(task, { inlineEditorRendered, failure, windowProgress }) {
    // A restored edit can outlive its message after another window branches
    // the conversation. Keep its draft reachable for cancellation or recovery.
    const restoredEditor = inlineEditorRendered
      ? ""
      : messageEdit?.markup(task.taskId, messageEdit.editingMessageId) || "";
    return (
      (restoredEditor
        ? `<article class="chat-message user is-editing" data-view-key="${esc(`${task.taskId}:restored-edit`)}"><div class="message-copy"><div class="user-message-bubble">${restoredEditor}${messageEdit.actions?.(task.taskId, messageEdit.editingMessageId) || ""}</div></div></article>`
        : "") +
      (failure ? renderFailure(task, failure) : "") +
      contextWindowPending(windowProgress)
    );
  }

  /** The divider drawn while the change ran turns solid where the new window begins. */
  function settleWindowDivider(scroll, taskId, windows, windowProgress) {
    const pendingBefore = pendingWindow;
    pendingWindow = windowProgress?.kind === "compacting" ? { taskId, windows: windows.length } : undefined;
    if (pendingBefore?.taskId === taskId && !pendingWindow && windows.length > pendingBefore.windows)
      [...scroll.querySelectorAll(".context-window-divider:not(.is-pending)")]
        .at(-1)
        ?.classList.add("is-arriving");
  }

  function bindRecovery(roots, scroll, task) {
    const ownsRecovery = () => state.selected === task.taskId && state.detail?.task?.taskId === task.taskId;
    for (const [selector, action] of [
      ["[data-edit-message]", () => edit?.(task.taskId, state.detail?.editableMessage)],
      ["[data-retry-request]", () => retry?.(task.taskId)],
      ["[data-window-retry]", () => retryWindow?.(task.taskId)]
    ]) {
      const node = queryInRoots(roots, selector)[0];
      if (!node || boundNodes.has(node)) continue;
      boundNodes.add(node);
      node.addEventListener("click", async () => {
        if (!ownsRecovery() || node.disabled) return;
        if (!node.matches("[data-retry-request], [data-window-retry]")) return action();
        node.disabled = true;
        node.setAttribute("aria-busy", "true");
        const label = node.querySelector("span");
        if (label) label.textContent = ui("正在重试…");
        try {
          await action();
        } finally {
          node.disabled = false;
          node.removeAttribute("aria-busy");
          if (label) label.textContent = ui("重试");
        }
      });
    }
    const detailsButton = queryInRoots(roots, "[data-error-details]")[0];
    if (detailsButton && !boundNodes.has(detailsButton)) {
      boundNodes.add(detailsButton);
      detailsButton.addEventListener("click", () => {
        const panel = scroll.querySelector("[data-error-detail]");
        if (!panel) return;
        const expanded = detailsButton.getAttribute("aria-expanded") !== "true";
        detailsButton.setAttribute("aria-expanded", String(expanded));
        panel.hidden = !expanded;
        if (expanded) errorDetailsOpen.add(task.taskId);
        else errorDetailsOpen.delete(task.taskId);
      });
    }
  }

  function bindActivities(roots, focus) {
    queryInRoots(roots, "details[data-activity-key]").forEach((node) => {
      const saved = activityStates.get(node.dataset.activityKey);
      if (saved) {
        node.open = saved.open;
        restoreReadingPosition(node);
      }
      const remember = () => {
        if (node.isConnected) rememberActivity(node);
      };
      if (!boundNodes.has(node)) {
        boundNodes.add(node);
        node.addEventListener("toggle", () => {
          remember();
          if (node.isConnected) {
            rerenderForToggle(node);
            restoreReadingPosition(node);
          }
        });
      }
      readingCopies(node).forEach((copy) => {
        if (boundNodes.has(copy)) return;
        boundNodes.add(copy);
        copy.addEventListener("scroll", remember, { passive: true });
      });
      if (node.dataset.activityKey === focus.activityKey) {
        const history = node.closest(".execution-history");
        (history && !history.open ? history : node)
          .querySelector("summary")
          ?.focus?.({ preventScroll: true });
      }
    });
  }

  function bindHistories(roots, focus) {
    queryInRoots(roots, ".execution-history").forEach((history) => {
      const savedOpen = isHistoryOpenFor(history.dataset.historyKey);
      history.open = savedOpen;
      if (!boundNodes.has(history)) {
        boundNodes.add(history);
        history.addEventListener("toggle", () => {
          if (history.isConnected) {
            state.executionHistoryOpen.set(history.dataset.historyKey, detailsOpen(history));
            rerenderForToggle(history);
            if (detailsOpen(history))
              history.querySelectorAll("details[data-activity-key]").forEach(restoreReadingPosition);
          }
        });
      }
      if (history.dataset.historyKey === focus.historyKey)
        history.querySelector("summary")?.focus?.({ preventScroll: true });
    });
  }

  /** Stay at the end, follow a message just sent, or keep the reader's line where it was. */
  function followReader(
    scroll,
    { anchor, virtualScroll, preserveScroll, wasAtEnd, resendActive, previousTop }
  ) {
    // Creation, steering and its acknowledgement can replace a row. The
    // upload snapshot belongs to one send and stays the same through all three.
    const latest = state.localMessages.at(-1);
    const latestLocal = latest?.localUploads ?? latest;
    const sent = !state.subagent && Boolean(latestLocal) && latestLocal !== followedLocal;
    if (!state.subagent) followedLocal = latestLocal;
    if (virtualScroll) {
      if (anchor?.node.isConnected && typeof anchor.top === "number") {
        const delta = (anchor.node.offsetTop ?? anchor.top) - anchor.top;
        if (delta !== 0) scroll.scrollTop = previousTop + delta;
      }
    } else if (!preserveScroll && (wasAtEnd || sent || resendActive)) {
      scroll.scrollTop = scroll.scrollHeight;
    }
  }

  /** Remember the answer being written, so its next words go straight into it. */
  function rememberStreamingAnswer({ task, messages, exchanges, candidate, roots, scroll, partOffset }) {
    const tailRecord = state.detail?.runtimeEvents?.at(-1);
    const ownsTail =
      candidate.exchange === exchanges.at(-1) &&
      !candidate.exchange.awaitingDelivery &&
      !candidate.exchange.continued &&
      tailRecord !== undefined &&
      candidate.exchange.events.at(-1) === tailRecord;
    if (!ownsTail || state.detail.parked || !task.activeRunId) return;
    const answerEl =
      findStreamingAnswerNode(roots, candidate.expectedKey) ||
      findStreamingAnswerNode([scroll], candidate.expectedKey);
    const bodyEl = answerEl?.querySelector?.(".markdown-body");
    if (!bodyEl) return;
    streamFastState = {
      taskId: task.taskId,
      runId: task.activeRunId,
      taskStatus: task.status,
      messagesRef: messages,
      localMessagesRef: state.localMessages,
      conversationVersion: state.detail?.conversationVersion,
      eventsRef: state.detail.runtimeEvents,
      eventsLen: state.detail.runtimeEvents.length,
      tailRecord,
      activePartIndex: partOffset + candidate.roundIndex,
      historyKey: candidate.historyKey,
      expectedKey: candidate.expectedKey,
      streaming: candidate.streaming,
      answerEl,
      bodyEl
    };
  }

  /** One read-only round in the same scroll surface, with the same disclosure
   * state, activity projection and lazy tool rendering as the parent. */
  function renderSubagent(preserve = false) {
    const agent = state.subagent;
    if (!agent || state.selected !== agent.taskId) return;
    resetToolDetails(agent);
    const note = agent.loadError
      ? `<div class="tool-detail-state" role="status">${esc(agent.loadError)}</div>`
      : "";
    if (agent.loading) {
      reconcileMarkup(conversation, note || conversationSkeleton());
      return;
    }
    const follow = !preserve && atConversationEnd(conversation);
    const top = conversation.scrollTop;
    const focus = focusedDisclosure(conversation, agent.taskId);
    for (const node of conversation.querySelectorAll("details[data-activity-key]")) rememberActivity(node);
    reconcileMarkup(conversation, dispatchMessages(agent, renderLiveActivity) + note);
    finishTranscript(conversation, agent, [conversation], focus, {
      changed: true,
      preserveScroll: !follow,
      wasAtEnd: follow,
      previousScrollTop: top
    });
  }

  function renderConversation(
    messages,
    task,
    { preserveScroll: keepScroll = false, virtualScroll = false, historyPrepend = false, streamRecords } = {}
  ) {
    if (state.subagent) {
      if (task?.taskId === state.selected) lastRenderArgs = { messages, task };
      return;
    }
    const scroll = $("#conversation");
    if (!keepScroll && !virtualScroll && streamRecords?.length) {
      const updatedBody = patchStreamingAnswer({
        scroll,
        messages,
        task,
        streamRecords,
        fast: streamFastState,
        lastRender,
        state,
        messageEdit,
        renderStreamingAnswerBody,
        bindArtifactLinks,
        findStreamingAnswerNode
      });
      if (updatedBody) {
        lastRenderArgs = { messages, task };
        return updatedBody;
      }
    }
    streamFastState = undefined;
    lastRenderArgs = { messages, task };
    const resend = messageEdit?.resending?.(task.taskId);
    const edited = withResentEdit(messages, state.detail?.runtimeEvents || [], task, resend);
    const { resendActive } = edited;
    messages = edited.messages;
    const localMessages = resendActive ? [] : state.localMessages;
    viewport.select(scroll, task.taskId);
    if (lastRender?.taskId !== task.taskId) browserChecks.clear();
    resetToolDetails(task.taskId);
    // Capture live blocks as well as saved history, including before an empty
    // conversation replaces this task. Keys include the task and request.
    for (const history of scroll.querySelectorAll(".execution-history"))
      state.executionHistoryOpen.set(history.dataset.historyKey, detailsOpen(history));
    for (const node of scroll.querySelectorAll("details[data-activity-key]")) rememberActivity(node);
    const focus = focusedDisclosure(scroll, task.taskId);
    const all = [
      ...(messages || []).filter(
        (message) =>
          !isMachineTurn(message) &&
          (message.role === "user" ||
            (message.role === "assistant" &&
              (message.stopReason !== "toolUse" || visibleText(message.content).trim())))
      ),
      ...localMessages
    ];
    const exchanges = projectExchanges(
      messages || [],
      localMessages,
      edited.runtimeEvents,
      state.detail?.conversationVersion
    );
    carryProvisionalKeys(exchanges, task.taskId, focus);
    const currentExchangeIndex = exchanges.findLastIndex((exchange) => !exchange.awaitingDelivery);
    const windows = state.detail?.contextWindows ?? [];
    const windowDividers = contextWindowDividers(windows, exchanges);
    const failure = stoppedRequestFailure(
      task,
      state.detail,
      exchanges[currentExchangeIndex],
      state.submittingTaskId === task.taskId || resendActive
    );
    const paused = task.status === "paused" ? task.pause || {} : undefined;
    if (!all.length && !failure && !paused && !messageEdit?.editingMessageId) {
      renderEmpty(task);
      return;
    }
    const wasAtEnd = atConversationEnd(scroll);
    const editing = Boolean(messageEdit?.editingMessageId && !resend && state.selected === task.taskId);
    const preserveScroll =
      keepScroll ||
      (!resendActive &&
        state.selected === task.taskId &&
        (editing || (renderedEditTask === task.taskId && !state.detail?.runtime?.active)));
    const previousScrollTop = scroll.scrollTop || 0;
    const previous =
      lastRender &&
      lastRender.taskId === task.taskId &&
      // The welcome screen can replace a rejected first message with one node.
      // Retrying the same draft reuses its task ID and markup, but not that DOM.
      lastRender.firstChild === scroll.firstChild &&
      scroll.childNodes.length === lastRender.counts.reduce((sum, count) => sum + count, 0)
        ? lastRender
        : undefined;
    const rounds = groupConversationRounds(exchanges, state.detail, currentExchangeIndex, windowDividers);
    const viewportState = viewport.prepare(scroll, task.taskId, rounds, previous, historyPrepend);
    // Take the anchor before virtual rounds fill in, so a height change above
    // the viewport keeps the reader's line stationary.
    const anchor = virtualScroll ? readingAnchor(scroll, previousScrollTop) : undefined;
    const {
      parts,
      roundPartSignatures,
      exchangeKeys,
      exchangeVirtualized,
      activeStreamingCandidate,
      inlineEditorRendered
    } = roundRenderer.render({
      task,
      rounds,
      windows,
      windowDividers,
      resendActive,
      currentExchangeIndex,
      failure,
      paused,
      editing,
      ...viewportState
    });
    const exchangePartOffset = windowDividers.has(undefined) ? 1 : 0;
    const partSignatures = [...roundPartSignatures];
    if (windowDividers.has(undefined)) {
      const leading = windowDividers.get(undefined);
      parts.unshift(leading);
      partSignatures.unshift(fingerprint(leading));
    }
    const windowProgress = selectedWindowProgress(state);
    const trailingPart = trailingMarkup(task, { inlineEditorRendered, failure, windowProgress });
    parts.push(trailingPart);
    partSignatures.push(fingerprint(trailingPart));
    const { changed, bindRoots, counts } = patchConversationParts(scroll, previous, parts, partSignatures);
    settleWindowDivider(scroll, task.taskId, windows, windowProgress);
    if (changed) {
      lastRender = {
        taskId: task.taskId,
        firstChild: scroll.firstChild,
        partSignatures,
        counts,
        exchangeKeys,
        exchangeVirtualized,
        exchangePartOffset
      };
      if (!virtualScroll && (!previous || parts.length !== previous.partSignatures.length))
        animateArrivals(scroll, task.taskId, historyPrepend);
      streamReveal.apply(scroll);
      bindRecovery(bindRoots, scroll, task);
      bindArtifactLinks(bindRoots);
      hydrateLinkPreviews(bindRoots);
      if (task.browserSession)
        for (const article of queryInRoots(bindRoots, '.chat-message.main[data-answer-kind="final"]'))
          hydrateBrowserReply(article, browserChecks);
    }
    finishTranscript(scroll, task, bindRoots, focus, {
      changed,
      anchor,
      virtualScroll,
      preserveScroll,
      wasAtEnd,
      resendActive,
      previousScrollTop
    });
    renderedEditTask = editing ? task.taskId : undefined;
    if (activeStreamingCandidate && !editing && !virtualScroll && !failure && !paused)
      rememberStreamingAnswer({
        task,
        messages,
        exchanges,
        candidate: activeStreamingCandidate,
        roots: changed ? bindRoots : [scroll],
        scroll,
        partOffset: exchangePartOffset
      });
  }

  // Both views use the same step disclosures, tool controls and scroll
  // restoration. Only the parent renders editable messages and recovery UI.
  function finishTranscript(
    scroll,
    task,
    bindRoots,
    focus,
    { changed, anchor, virtualScroll, preserveScroll, wasAtEnd, resendActive, previousScrollTop }
  ) {
    if (changed) {
      hydrateImages(bindRoots);
      bindActivities(bindRoots, focus);
      bindHistories(bindRoots, focus);
      if (focus.retry) scroll.querySelector("[data-retry-request]")?.focus?.({ preventScroll: true });
      followReader(scroll, {
        anchor,
        virtualScroll,
        preserveScroll,
        wasAtEnd,
        resendActive,
        previousTop: previousScrollTop
      });
    }
    toolControls.bind();
    messageEdit?.bind(scroll, task.taskId);
    if (preserveScroll) scroll.scrollTop = previousScrollTop;
    if (changed)
      thinkingPhase.restore(
        queryInRoots(bindRoots, "[data-thinking-key]"),
        (node) => node.dataset.thinkingKey
      );
  }

  // The final round is one render part even when the user interjected. Its
  // siblings are a possible window divider, earlier rounds and the trailing UI.
  function lastRoundMessages() {
    const root = $("#conversation");
    if (
      !state.selected ||
      lastRender?.taskId !== state.selected ||
      !lastRender.exchangeKeys.length ||
      root.firstChild !== lastRender.firstChild
    )
      return [];
    const { counts, exchangeKeys, exchangePartOffset } = lastRender;
    const part = exchangePartOffset + exchangeKeys.length - 1;
    const end = root.childNodes.length - counts[part + 1];
    const messages = [];
    for (let i = end - counts[part]; i < end; i++) {
      const node = root.childNodes[i];
      if (node?.matches?.('.chat-message.user, .chat-message.main[data-answer-kind="final"]'))
        messages.push(node);
    }
    return messages;
  }

  return { renderConversation, renderSubagent, lastRoundMessages };
}
