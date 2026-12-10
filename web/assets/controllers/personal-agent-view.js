import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { renderMarkdown } from "../markdown.js";
import { reconcileMarkup } from "../ui/reconcile.js";
import { createVisiblePoll } from "../ui/visible-poll.js";
import { proposalMarkup, proposalSecrets } from "./personal-agent-proposals.js";

const STATUS_POLL_MS = 10_000;
const FIRST_RETRY_MS = 2_000;
const LAST_RETRY_MS = 30_000;
/** Turns kept in the page; the Agent's history holds about as many. */
const KEPT_TURNS = 200;

/** The name a paired Agent goes by: its tailnet machine, or this computer. */
export function agentName(agent) {
  if (!agent?.host) return ui("本机");
  return agent.host.split(".")[0] || agent.host;
}

/** Turns built from kept events and the live stream, in the order their messages arrived. */
export function createTurns() {
  const turns = new Map();
  let lastSeq = 0;
  const turn = (id) => {
    let found = turns.get(id);
    if (!found) {
      found = { id, message: null, items: [], streaming: "", settled: false };
      turns.set(id, found);
    }
    return found;
  };
  return {
    turns,
    get lastSeq() {
      return lastSeq;
    },
    /** Apply one event; a kept event already seen is ignored. */
    apply(event) {
      if (typeof event.seq === "number") {
        if (event.seq <= lastSeq) return false;
        lastSeq = event.seq;
      }
      if (event.type === "state" || typeof event.id !== "string") return false;
      const current = turn(event.id);
      if (event.type === "message")
        current.message = { text: event.text, via: event.source?.via, at: event.at, pending: false };
      else if (event.type === "text") {
        // A turn's reply can be kept before its last pieces arrive from a stream that was replayed.
        if (current.settled) return false;
        current.streaming += event.delta;
      } else if (event.type === "reply") {
        current.items.push({ kind: "reply", text: event.text });
        current.streaming = "";
      } else if (event.type === "tool")
        current.items.push({ kind: "tool", name: event.name, target: event.target });
      else if (event.type === "notice") current.items.push({ kind: "notice", text: event.text });
      else if (event.type === "error") {
        // A failed attempt's half-written reply is not part of what comes next.
        current.items.push({ kind: "error", text: event.message });
        current.streaming = "";
      } else if (event.type === "settled") {
        current.settled = true;
        current.streaming = "";
      } else return false;
      return true;
    },
    /** A message sent from here, shown until the Agent starts its turn. */
    /** Forget the oldest turns past a count, as the Agent's own record does. */
    trim(limit) {
      for (const id of turns.keys()) {
        if (turns.size <= limit) break;
        turns.delete(id);
      }
    },
    sent(id, text) {
      const current = turn(id);
      current.message ??= { text, via: "client", at: new Date().toISOString(), pending: true };
    },
    clear() {
      turns.clear();
      lastSeq = 0;
    }
  };
}

function turnMarkup(turn) {
  const parts = [];
  const message = turn.message;
  // An answer to a proposal is the program's note to the brain; the card already showed it.
  if (message && message.via !== "confirmation")
    parts.push(
      `<article class="chat-message user${message.pending ? " is-pending" : ""}" data-view-key="pa-user:${esc(turn.id)}"><div class="message-copy"><div class="user-message-bubble"><div class="markdown-body"><div class="user-text">${esc(message.text.replace(/\s+$/, ""))}</div></div></div></div></article>`
    );
  const tools = [];
  const flushTools = (key) => {
    if (!tools.length) return;
    parts.push(
      `<div class="pa-tools" data-view-key="pa-tools:${esc(turn.id)}:${key}">${tools
        .map(
          (tool) =>
            `<div class="pa-tool">${icon("terminal")}<span class="pa-tool-name">${esc(tool.name)}</span>${tool.target ? `<span class="pa-tool-target">${esc(tool.target)}</span>` : ""}</div>`
        )
        .join("")}</div>`
    );
    tools.length = 0;
  };
  turn.items.forEach((item, index) => {
    if (item.kind === "tool") {
      tools.push(item);
      return;
    }
    flushTools(index);
    if (item.kind === "reply")
      parts.push(
        `<article class="chat-message main" data-view-key="pa-reply:${esc(turn.id)}:${index}"><div class="message-copy"><div class="markdown-body">${renderMarkdown(item.text, { genui: true })}</div></div></article>`
      );
    else
      parts.push(
        `<div class="pa-note${item.kind === "error" ? " is-error" : ""}" data-view-key="pa-note:${esc(turn.id)}:${index}" role="${item.kind === "error" ? "alert" : "status"}">${icon(item.kind === "error" ? "circle-alert" : "info")}<span>${esc(item.text)}</span></div>`
      );
  });
  flushTools("end");
  if (turn.streaming)
    parts.push(
      // Keyed as the reply it becomes, so a view drawn while streaming stays when it settles.
      `<article class="chat-message main is-streaming" data-view-key="pa-reply:${esc(turn.id)}:${turn.items.length}"><div class="message-copy"><div class="markdown-body">${renderMarkdown(turn.streaming, { genui: true, streaming: true })}</div></div></article>`
    );
  else if (!turn.settled && message && !message.pending)
    parts.push(
      `<div class="pa-working" data-view-key="pa-working:${esc(turn.id)}"><formicand-spinner class="conversation-activity" data-state="running" role="img" aria-label="${esc(ui("正在处理"))}"></formicand-spinner></div>`
    );
  return parts.join("");
}

/**
 * The personal Agent in the work sidebar and its one conversation in the
 * main column. Both follow the brain's event stream while paired; the kept
 * history fills in what came before.
 */
export function createPersonalAgentView({
  $,
  client,
  layout,
  openPairing,
  openSettings,
  onOpen = () => {},
  showToast
}) {
  const sidebar = $("#personal-agent-sidebar");
  const pane = $("#personal-agent-pane");
  const conversationPane = $("#conversation-pane");
  const list = $("#personal-agent-conversation");
  const input = $("#personal-agent-input");
  const form = $("#personal-agent-composer");
  const sendButton = form.querySelector("[data-pa-send]");
  const stopButton = form.querySelector("[data-pa-stop]");
  const banner = pane.querySelector("[data-pa-banner]");
  const proposalsTray = pane.querySelector("[data-pa-proposals]");
  const topbar = $("#topbar-personal-agent");

  let status = null;
  let opened = false;
  let collapsed = false;
  let following;
  let retryTimer;
  let retryMs = FIRST_RETRY_MS;
  let brain = null;
  let offline = null;
  const turns = createTurns();
  const proposals = new Map();
  /** Cards being answered or refused an answer, kept across repaints. */
  const answering = new Map();
  /** Rendered settled turns, so streaming re-renders only the turn in progress. */
  const settledMarkup = new Map();
  let paintQueued = false;

  const paired = () => Boolean(status?.agent);

  /* ---------------------------------------------------------------- sidebar */

  function renderSidebar() {
    if (!client.available) {
      sidebar.hidden = true;
      return;
    }
    sidebar.hidden = false;
    if (!paired()) {
      const problem = status?.problem;
      sidebar.innerHTML = ui`<div class="pa-sidebar-empty"><button class="new-conversation pa-connect" type="button" data-pa-connect><span class="new-icon">${icon(problem ? "triangle-alert" : "plus")}</span><span class="new-label">${problem ? ui("personal Agent 配对需要重置") : ui("接入 personal Agent")}</span></button></div>`;
      return;
    }
    const agent = status.agent;
    const online = agent.connected && !offline;
    const name = agentName(agent);
    const pending = proposals.size;
    reconcileMarkup(
      sidebar,
      ui`<section class="project-group pa-group${collapsed ? " collapsed" : ""}" data-view-key="pa-group"><div class="project-heading"><button class="project-row pa-heading" type="button" data-pa-toggle aria-expanded="${!collapsed}" title="${esc(agent.host ?? "127.0.0.1")}"><span class="pa-dot${online ? " is-online" : ""}" role="img" aria-label="${online ? ui("在线") : ui("未连接")}"></span><span class="project-name">${esc(name)}</span>${pending ? `<span class="pa-badge">${esc(ui`${pending} 待审批`)}</span>` : ""}</button><button class="project-settings" type="button" data-pa-settings aria-label="personal Agent 设置" title="personal Agent 设置">${icon("settings")}</button></div><div class="conversation-list" aria-label="personal Agent 的对话"><div class="conversation-row" data-view-key="pa-main"><button class="conversation-item${opened ? " active" : ""}" type="button" data-pa-open${opened ? ' aria-current="page"' : ""}><span class="conversation-item-title"><span class="conversation-title-text">主会话</span></span>${brain?.busy ? `<formicand-spinner class="conversation-activity" data-state="running" role="img" aria-label="${esc(ui("运行中"))}"></formicand-spinner>` : ""}</button></div></div></section>`
    );
  }

  sidebar.addEventListener("click", (event) => {
    if (event.target.closest("[data-pa-connect]")) {
      if (status?.problem) openSettings();
      else openPairing();
    } else if (event.target.closest("[data-pa-toggle]")) {
      collapsed = !collapsed;
      renderSidebar();
    } else if (event.target.closest("[data-pa-settings]")) openSettings();
    else if (event.target.closest("[data-pa-open]")) open();
  });

  async function refreshStatus() {
    if (!client.available) return;
    status = await client.status();
    if (!paired() && opened) close();
    keepFollowing();
    renderSidebar();
    paintTopbar();
  }
  createVisiblePoll({
    run: refreshStatus,
    intervalMs: STATUS_POLL_MS,
    immediate: true,
    active: client.available
  });

  /* ---------------------------------------------------------------- conversation */

  function paintTopbar() {
    topbar.querySelector("[data-pa-topbar-name]").textContent = status?.agent ? agentName(status.agent) : "";
    topbar
      .querySelector(".pa-dot")
      .classList.toggle("is-online", Boolean(status?.agent?.connected && !offline));
  }

  function paintBanner() {
    let markup = "";
    if (offline)
      markup = ui`${icon("wifi-off")}<span class="pa-banner-copy"><strong>连不上 personal Agent</strong><small>${esc(offline)}</small></span><button type="button" class="app-button is-secondary" data-pa-retry>重试</button>`;
    else if (brain?.state === "unconfigured")
      markup = ui`${icon("plug")}<span class="pa-banner-copy"><strong>personal Agent 还没有设置模型</strong></span><button type="button" class="app-button is-secondary" data-pa-model>去设置</button>`;
    else if (brain?.state === "restarting")
      markup = ui`${icon("triangle-alert")}<span class="pa-banner-copy"><strong>大脑正在重启</strong>${brain.problem ? `<small>${esc(brain.problem)}</small>` : ""}</span>`;
    banner.hidden = !markup;
    banner.innerHTML = markup;
  }
  banner.addEventListener("click", (event) => {
    if (event.target.closest("[data-pa-retry]")) reconnect();
    else if (event.target.closest("[data-pa-model]")) openSettings();
  });

  function paintConversation() {
    paintQueued = false;
    const near = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    const parts = [];
    for (const turn of turns.turns.values()) {
      if (turn.settled) {
        let markup = settledMarkup.get(turn.id);
        if (markup === undefined) {
          markup = turnMarkup(turn);
          settledMarkup.set(turn.id, markup);
        }
        parts.push(markup);
      } else parts.push(turnMarkup(turn));
    }
    reconcileMarkup(
      list,
      parts.length
        ? parts.join("")
        : ui`<div class="welcome-empty" data-view-key="pa-empty"><div class="welcome-symbol"><svg class="welcome-mark" aria-hidden="true"><use href="#i-formicand-mark" /></svg></div><h2>有什么可以帮忙的？</h2></div>`
    );
    if (near) list.scrollTop = list.scrollHeight;
  }
  const schedulePaint = () => {
    // Closed, the conversation is only kept; opening it paints it whole.
    if (paintQueued || !opened) return;
    paintQueued = true;
    requestAnimationFrame(paintConversation);
  };

  function paintProposals() {
    const pending = [...proposals.values()];
    proposalsTray.hidden = pending.length === 0;
    for (const id of answering.keys()) if (!proposals.has(id)) answering.delete(id);
    reconcileMarkup(
      proposalsTray,
      pending.map((proposal) => proposalMarkup(proposal, answering.get(proposal.id))).join("")
    );
    renderSidebar();
  }
  proposalsTray.addEventListener("click", (event) => {
    const button = event.target.closest("[data-pa-answer]");
    if (!button) return;
    const card = button.closest("[data-pa-proposal]");
    void answer(card, button.dataset.paAnswer === "approve");
  });
  proposalsTray.addEventListener("submit", (event) => event.preventDefault());

  async function answer(card, approve) {
    const id = card.dataset.paProposal;
    const proposal = proposals.get(id);
    if (!proposal || answering.get(id)?.busy) return;
    let secrets;
    if (approve) {
      secrets = proposalSecrets(card, proposal);
      if (secrets.missing) {
        answering.set(id, { error: ui`请填写 ${secrets.missing}` });
        paintProposals();
        return;
      }
    }
    answering.set(id, { busy: true });
    paintProposals();
    try {
      await client.request(`/proposals/${encodeURIComponent(id)}/answer`, {
        method: "POST",
        body: approve ? { approve, ...(secrets.values ? { secrets: secrets.values } : {}) } : { approve }
      });
      answering.delete(id);
      proposals.delete(id);
    } catch (failure) {
      answering.set(id, { error: failure.message });
    }
    paintProposals();
  }

  function paintComposer() {
    const busy = Boolean(brain?.busy);
    stopButton.hidden = !busy;
    sendButton.disabled = !input.value.trim() || Boolean(offline) || brain?.state === "unconfigured";
  }
  input.addEventListener("input", paintComposer);
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    form.requestSubmit();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void send();
  });
  stopButton.addEventListener("click", () => {
    client.request("/brain/stop", { method: "POST" }).catch((error) => showToast(error.message));
  });

  async function send() {
    const text = input.value;
    if (!text.trim() || sendButton.disabled) return;
    sendButton.disabled = true;
    try {
      if ((await post(text)) && input.value === text) input.value = "";
    } finally {
      paintComposer();
    }
  }

  /** Send a message to the brain; false when it was refused, after saying why. */
  async function post(text) {
    try {
      const { id } = await client.request("/brain/messages", { method: "POST", body: { text } });
      turns.sent(id, text);
      schedulePaint();
      list.scrollTop = list.scrollHeight;
      return true;
    } catch (error) {
      showToast(error.message);
      return false;
    }
  }

  // A button in a reply's view sends its choice as the owner's next message.
  list.addEventListener("genui-send", (event) => {
    const text = String(event.detail.text).trim();
    if (!text || offline || brain?.state === "unconfigured") return;
    event.detail.result = post(text);
  });

  function event(value) {
    if (value.type === "state") {
      brain = value;
      paintBanner();
      paintComposer();
      renderSidebar();
    } else if (value.type === "proposal") {
      proposals.set(value.proposal.id, value.proposal);
      paintProposals();
    } else if (value.type === "proposal-closed") {
      proposals.delete(value.id);
      paintProposals();
    } else if (turns.apply(value)) {
      if (value.type === "settled") settledMarkup.delete(value.id);
      if (value.type === "message" && turns.turns.size > KEPT_TURNS) {
        turns.trim(KEPT_TURNS);
        for (const id of settledMarkup.keys()) if (!turns.turns.has(id)) settledMarkup.delete(id);
      }
      schedulePaint();
    }
  }

  /**
   * Follow the stream while paired, so the sidebar shows work and proposals
   * with the conversation closed. History and pending proposals are read once
   * the stream has said its first word, so nothing falls between the two; on
   * loss, try again with backoff.
   */
  async function follow() {
    const controller = new AbortController();
    following = controller;
    const early = [];
    let loaded = false;
    let ready;
    const started = new Promise((resolve) => (ready = resolve));
    const streamed = client.follow(
      (value) => {
        ready();
        if (loaded) event(value);
        else early.push(value);
      },
      { signal: controller.signal }
    );
    const ended = streamed.then(() => {
      throw new Error(ui("personal Agent 关闭了连接"));
    });
    try {
      await Promise.race([started, ended]);
      const [history, listed] = await Promise.race([
        Promise.all([client.request("/brain/history"), client.request("/proposals")]),
        ended
      ]);
      if (following !== controller) return;
      turns.clear();
      settledMarkup.clear();
      proposals.clear();
      for (const kept of history.events) turns.apply(kept);
      for (const proposal of listed.proposals) proposals.set(proposal.id, proposal);
      // What the stream sent before the last event history already holds is in history too.
      const seen = early.findLastIndex(
        (value) => typeof value.seq === "number" && value.seq <= turns.lastSeq
      );
      const replay = early.splice(0).filter((value, index) => index > seen || value.type !== "text");
      loaded = true;
      for (const value of replay) event(value);
      offline = null;
      retryMs = FIRST_RETRY_MS;
      paintBanner();
      paintProposals();
      paintTopbar();
      if (opened) {
        paintConversation();
        list.scrollTop = list.scrollHeight;
      }
      paintComposer();
      await ended;
    } catch (error) {
      controller.abort();
      if (following !== controller) return;
      following = undefined;
      offline = error.message;
      paintBanner();
      paintComposer();
      renderSidebar();
      paintTopbar();
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        if (!document.hidden) reconnect();
      }, retryMs);
      retryMs = Math.min(retryMs * 2, LAST_RETRY_MS);
    }
  }

  function reconnect() {
    clearTimeout(retryTimer);
    following?.abort();
    following = undefined;
    refreshStatus().catch((error) => showToast(error.message));
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !following) reconnect();
  });

  /** Start following once paired; stop and forget the conversation once not. */
  function keepFollowing() {
    if (paired()) {
      if (!following && !document.hidden) void follow();
      return;
    }
    clearTimeout(retryTimer);
    following?.abort();
    following = undefined;
    brain = null;
    offline = null;
    turns.clear();
    settledMarkup.clear();
    proposals.clear();
    answering.clear();
    paintProposals();
    paintBanner();
  }

  function open() {
    if (!paired()) return;
    onOpen();
    opened = true;
    layout.dataset.view = "personal-agent";
    conversationPane.hidden = true;
    pane.hidden = false;
    topbar.hidden = false;
    paintTopbar();
    renderSidebar();
    paintBanner();
    paintConversation();
    list.scrollTop = list.scrollHeight;
    paintComposer();
    input.focus({ preventScroll: true });
  }

  /** Leave for a work conversation; the stream keeps the sidebar current. */
  function close() {
    if (!opened) return;
    opened = false;
    delete layout.dataset.view;
    pane.hidden = true;
    conversationPane.hidden = false;
    topbar.hidden = true;
    renderSidebar();
  }

  return {
    open,
    close,
    isOpen: () => opened,
    refresh: () => refreshStatus()
  };
}
