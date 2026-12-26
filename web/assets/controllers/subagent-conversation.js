import { createVisiblePoll } from "../ui/visible-poll.js";
import { visibleDialog } from "../ui/modal.js";
import { reconcileMarkup } from "../ui/reconcile.js";
import { ui } from "../ui/language.js";
import { dispatchActivity, dispatchKey, dispatchTitle, ended } from "./subagent-view.js";
import { atConversationEnd } from "./conversation-layout.js";
import { historyScrollAnchor } from "./conversation-pages.js";
import { retainPendingToolImages } from "./tool-images.js";

// The transport can split a tool from its result. Pi usually has short turns,
// but a local runner can keep one turn open for the whole dispatch. Split
// these after a group of tools has finished, never inside a parallel group.
const PAGE_TURNS = 8;
const PAGE_TOOLS = 12;
const activityPage = () => ({ turns: 0, tools: 0, events: [] });
function appendActivity(agent, records, reset, following) {
  if (reset) {
    agent.pages = [activityPage()];
    agent.stream = {};
    agent.runningTools = new Set();
  }
  let page = agent.pages.at(-1);
  for (const record of dispatchActivity(records, agent.stream)) {
    const { type, toolCallId } = record.payload;
    const newTurn = type === "turn_start";
    if (newTurn) agent.runningTools.clear();
    const afterTools =
      page.tools >= PAGE_TOOLS &&
      !agent.runningTools.size &&
      page.events.at(-1)?.payload.type === "tool_execution_end" &&
      (type === "message_update" || type === "message_start" || type === "tool_execution_start");
    if ((newTurn && (page.turns >= PAGE_TURNS || page.tools >= PAGE_TOOLS)) || afterTools) {
      page = activityPage();
      agent.pages.push(page);
    }
    if (newTurn) page.turns++;
    if (type === "tool_execution_start" || type === "tool_execution_update")
      agent.runningTools.add(toolCallId);
    if (type === "tool_execution_end") {
      agent.runningTools.delete(toolCallId);
      page.tools++;
    }
    page.events.push(record);
  }
  if (reset || following) agent.firstPage = Math.max(0, agent.pages.length - 2);
}

function dispatchPath({ taskId, runId, agentId, callId }, options) {
  const query = new URLSearchParams({ runId, callId, ...options });
  return `/api/tasks/${encodeURIComponent(taskId)}/agents/${encodeURIComponent(agentId)}/conversation?${query}`;
}

/** Keep the parent Task, its draft and SSE connection selected while inspecting one dispatch. */
export function createSubagentConversation({
  state,
  $,
  api,
  view,
  selectParent,
  onOpen,
  renderList,
  renderParent,
  updateScrollback
}) {
  const layout = $("#app-layout");
  const scroll = $("#conversation");
  const title = $("#dispatch-title");
  let parent, poll, request, listFrame;
  const current = (agent) => state.subagent === agent && state.selected === agent.taskId;
  const visible = () => !layout.hidden && layout.dataset.entry === "work";

  function stop() {
    cancelAnimationFrame(listFrame);
    listFrame = undefined;
    poll?.dispose();
    poll = undefined;
    request?.abort();
    request = undefined;
  }

  function close({ restore = true } = {}) {
    if (!parent) return;
    stop();
    const { nodes, position, following, opener } = parent;
    parent.releaseImages();
    parent = undefined;
    state.subagent = undefined;
    layout.removeAttribute("data-dispatch");
    title.hidden = true;
    title.replaceChildren();
    scroll.replaceChildren(...nodes);
    if (!restore) return;
    if (!following) scroll.scrollTop = position;
    renderParent({ preserveScroll: !following });
    if (following) scroll.scrollTop = scroll.scrollHeight;
    const target = opener?.isConnected && opener.getClientRects().length ? opener : $("#composer-input");
    target.focus({ preventScroll: true });
  }

  function paint(agent, updateHeader = true) {
    if (updateHeader) {
      reconcileMarkup(title, dispatchTitle(agent));
      // The tree measures and restores its own scroll position. Let the
      // conversation finish changing size first and coalesce header updates.
      listFrame ??= requestAnimationFrame(() => {
        listFrame = undefined;
        if (current(agent)) renderList();
      });
    }
    view.renderSubagent();
    updateScrollback();
  }

  async function refresh(agent) {
    if (!current(agent)) return;
    if (!visible()) return poll?.setActive(false);
    let response;
    try {
      response = await api(dispatchPath(agent, { after: agent.next || 0 }), { signal: request.signal });
      if (!current(agent)) return;
      if (!visible()) return poll?.setActive(false);
      if (dispatchKey(response) !== dispatchKey(agent) || (response.more && response.next <= response.after))
        throw new Error("Mismatched dispatch");
    } catch (error) {
      if (!current(agent) || error.name === "AbortError") return;
      const missing = error.status === 404;
      agent.loadError = missing ? ui("暂无执行记录") : ui("无法加载完整记录");
      if (missing) poll?.dispose();
      view.renderSubagent();
      return;
    }
    const { runtimeEvents: records, ...page } = response;
    const reset = page.after === 0;
    const launch = page.model && { program: page.program, model: page.model, modelName: page.modelName };
    // The clock owns the timer. Streaming text does not change the project
    // tree, and skipping a non-visible log record changes only the cursor.
    const updateHeader =
      agent.loading ||
      agent.state !== page.state ||
      agent.endedAt !== page.endedAt ||
      (!!launch && (agent.model !== launch.model || agent.program !== launch.program));
    const changed =
      updateHeader ||
      agent.loadError ||
      records.length ||
      agent.error !== page.error ||
      (reset && agent.next);
    // A failed second page must leave the previous output and cursor intact.
    if (reset || records.length)
      appendActivity(
        agent,
        records,
        reset,
        atConversationEnd(scroll) && !scroll.querySelector("details[open]")
      );
    Object.assign(agent, page, launch, { loading: false, loadError: undefined });
    // Cancellation can be recorded before the process flushes its last log
    // line. Likewise the failure reason reaches the ledger after the queue.
    if (ended(agent.state) && !page.settling && !page.more) poll?.dispose();
    if (changed) paint(agent, updateHeader);
  }

  function open(node) {
    const { dispatchTask: taskId, run: runId, agent: agentId, call: callId } = node.dataset;
    if (!taskId || !runId || !agentId || !callId) return;
    if (state.selected !== taskId || state.personalAgentOpen) selectParent(taskId);
    if (state.selected !== taskId) return;
    onOpen();
    const identity = { taskId, runId, agentId, callId };
    if (state.subagent && dispatchKey(state.subagent) === dispatchKey(identity)) return;
    stop();
    if (!parent) {
      parent = {
        nodes: Array.from(scroll.childNodes),
        releaseImages: retainPendingToolImages(scroll),
        position: scroll.scrollTop,
        following: atConversationEnd(scroll),
        opener: node
      };
      const row = [...scroll.querySelectorAll("[data-dispatch-task]")].find(
        (item) => item.dataset.call === callId && item.dataset.run === runId && item.dataset.agent === agentId
      );
      if (row?.dataset.dispatchHistory) state.executionHistoryOpen.set(row.dataset.dispatchHistory, true);
      layout.setAttribute("data-dispatch", "");
      title.hidden = false;
    }
    scroll.replaceChildren();
    const agent = { ...identity, loading: true, firstPage: 0, pages: [] };
    state.subagent = agent;
    request = new AbortController();
    paint(agent);
    title.querySelector("[data-dispatch-back]").focus({ preventScroll: true });
    // Commit the cursor with each painted page. Let the browser handle input
    // between reads and resume from that cursor after a failure or tab switch.
    poll = createVisiblePoll({
      run: () => refresh(agent),
      intervalMs: () => (agent.more && !agent.loadError ? 0 : 1000),
      immediate: true
    });
  }

  scroll.addEventListener("click", (event) => {
    const node = event.target.closest("[data-dispatch-task]");
    if (node && !state.subagent) open(node);
  });
  title.addEventListener("click", (event) => {
    if (event.target.closest("[data-dispatch-back]")) close();
  });
  document.addEventListener("keydown", (event) => {
    if (
      !parent ||
      event.defaultPrevented ||
      event.isComposing ||
      event.key !== "Escape" ||
      layout.dataset.entry !== "work" ||
      !$("#settings-entry").hidden ||
      visibleDialog() ||
      [...document.querySelectorAll('[role="menu"]')].some((menu) => menu.getClientRects().length)
    )
      return;
    event.preventDefault();
    close();
  });
  return {
    open,
    close,
    loadEarlier() {
      const agent = state.subagent;
      if (!agent?.firstPage) return;
      const restore = historyScrollAnchor(scroll);
      agent.firstPage--;
      view.renderSubagent(true);
      restore();
    },
    sync() {
      if (state.subagent && !current(state.subagent)) close({ restore: false });
      poll?.setActive(visible());
    },
    toolImagePath(image) {
      const agent = state.subagent;
      const toolOffset = image.closest("[data-tool-offset]")?.dataset.toolOffset;
      const query = new URLSearchParams(image.dataset.toolImage);
      if (
        !agent ||
        toolOffset === undefined ||
        image.dataset.toolTask !== agent.taskId ||
        query.get("runId") !== agent.runId
      )
        return;
      return dispatchPath(agent, {
        toolCallId: query.get("callId"),
        toolOffset,
        imageIndex: query.get("index")
      });
    },
    loadToolDetail(taskId, toolCallId, runId, toolOffset) {
      const agent = state.subagent;
      if (agent)
        return api(dispatchPath(agent, { toolCallId, ...(toolOffset === undefined ? {} : { toolOffset }) }), {
          signal: request.signal
        });
      return api(
        `/api/tasks/${encodeURIComponent(taskId)}/tool-call?callId=${encodeURIComponent(toolCallId)}${
          runId ? `&runId=${encodeURIComponent(runId)}` : ""
        }`
      );
    }
  };
}
