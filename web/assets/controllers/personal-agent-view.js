import { installQueenHostMenu, installQueenShortcuts, queenWelcome } from "./personal-agent-welcome.js";
import { queenAuthor } from "../ui/reply-author.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { renderMarkdown } from "../markdown.js";
import { modelErrorDiagnostic, modelPolicyRejection, requestErrorMessage } from "../request-error.js";
import { projectLiveActivity } from "../activity.js";
import { reconcileMarkup } from "../ui/reconcile.js";
import { copyFromButton } from "../ui/copy.js";
import { createVisiblePoll } from "../ui/visible-poll.js";
import { replyTime } from "../ui/time-format.js";
import { createConversationActivityView } from "./conversation-activity-view.js";
import { proposalMarkup, proposalSecrets } from "./personal-agent-proposals.js";
import { sentAttachments } from "../ui/attachment-cards.js";
import { userText } from "./conversation-user-text.js";
import { installReplySources, replySources } from "../ui/reply-sources.js";
import { agentOffers, upgradeNeeded } from "./personal-agent-client.js";
import { avatarMarkup, avatarSources, presetSources } from "./personal-agent-avatar.js";
import { createPersonalAgentComposer } from "./personal-agent-composer.js";
import { createQueenSide } from "./queen-side.js";
import { jobsCard } from "../ui/queen-jobs.js";
import {
  asksToUpgrade,
  canUpgrade,
  updateNote,
  upgradeOutcome,
  UPGRADE_WAIT_MS
} from "./personal-agent-update.js";

const STATUS_POLL_MS = 10_000;
const FIRST_RETRY_MS = 2_000;
const LAST_RETRY_MS = 30_000;
/** How long a job has been going counts in minutes. */
const JOB_TICK_MS = 30_000;
/** Turns kept in the page; the Agent's history holds about as many. */
const KEPT_TURNS = 200;

/** The job a step sent to a computer, from what the tool answered. */
function sentJob(record) {
  if (record.type !== "tool_execution_end" || record.toolName !== "dispatch_job" || record.isError)
    return undefined;
  const text = record.result?.content?.find((part) => part.type === "text")?.text;
  // A long answer is cut short in the record; its id comes first.
  return /"id":"([^"]+)"/.exec(text ?? "")?.[1];
}

/** What the personal Agent is called wherever it is shown. */
export const AGENT_NAME = "Queen";

/** The machine a paired Agent runs on: its tailnet address or name, or this computer. */
export function agentName(agent) {
  if (!agent?.host) return ui("本机");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(agent.host)) return agent.host;
  return agent.host.split(".")[0] || agent.host;
}

/**
 * Turns built from kept events and the live stream, in the order their
 * messages arrived. Each turn holds its steps as the Agent recorded them from
 * Pi, in the shape Formicand's own conversation reads.
 */
export function createTurns() {
  const turns = new Map();
  let lastSeq = 0;
  const sameGroup = (a, b) => a.block === b.block && a.group === b.group;
  const remember = (choice, pending = false) => {
    const origin = choice && turns.get(choice.turnId);
    if (!origin) return;
    const choices = origin.choices ?? [];
    const prior = choices.find((seen) => sameGroup(seen, choice));
    if (prior && (pending || !prior.pending)) return;
    origin.choices = pending
      ? [...choices, { ...choice, pending: true }]
      : [
          ...choices.filter((seen) => !seen.pending),
          choice,
          ...choices.filter((seen) => seen.pending && seen !== prior)
        ];
  };
  // A state event is the complete queue. Kept messages take precedence over
  // stale queue snapshots, including during a history/stream replay.
  const syncQueue = (queue = []) => {
    let changed = false;
    for (const origin of turns.values()) {
      const choices = origin.choices ?? [];
      const incoming = queue.filter((choice) => choice.turnId === origin.id);
      if (!incoming.length && !choices.some((seen) => seen.pending)) continue;
      const kept = choices.filter((seen) => !seen.pending);
      const pending = incoming
        .filter((choice) => !kept.some((seen) => sameGroup(seen, choice)))
        .map((choice) => ({ ...choice, pending: true }));
      if (JSON.stringify(choices.filter((seen) => seen.pending)) === JSON.stringify(pending)) continue;
      origin.choices = kept.length || pending.length ? [...kept, ...pending] : undefined;
      changed = true;
    }
    return changed;
  };
  const turn = (id) => {
    let found = turns.get(id);
    if (!found) {
      found = {
        id,
        message: null,
        events: [],
        errors: [],
        /** The jobs it sent to the owner's computers, by id. */
        jobs: [],
        settled: false,
        settledAt: null,
        stopped: false
      };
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
      if (event.type === "state") return syncQueue(event.pendingChoices);
      if (typeof event.id !== "string") return false;
      const current = turn(event.id);
      if (event.type === "message") {
        remember(event.source?.choice);
        current.message = {
          text: event.text,
          files: event.files ?? [],
          from: event.source?.from,
          via: event.source?.via,
          at: event.at,
          pending: false
        };
      } else if (event.type === "activity") {
        // A stream replayed after its turn was kept can still send the pieces it had.
        if (current.settled) return false;
        const record = { ...event.record, runId: current.id };
        const job = sentJob(record);
        if (job) current.jobs.push(job);
        if (record.type === "message_end") {
          // The message's ending holds all it said; the pieces that built it are not kept.
          const start = current.events.findLastIndex((step) => step.type === "message_start");
          current.events = current.events.filter(
            (step, index) => index <= start || step.type !== "message_update"
          );
        }
        current.events.push(record);
      } else if (event.type === "retry") {
        // The failed turn runs on from where it broke off; its card goes until it ends again.
        current.settled = false;
        current.settledAt = null;
        current.stopped = false;
        current.errors = [];
      } else if (event.type === "error") current.errors.push(event.message);
      else if (event.type === "settled") {
        current.settled = true;
        current.settledAt = event.at;
        current.stopped = Boolean(event.stopped);
        current.events = current.events.filter((step) => step.type !== "message_update");
      } else return false;
      return true;
    },
    /** Forget the oldest turns past a count, as the Agent's own record does. */
    trim(limit) {
      for (const id of turns.keys()) {
        if (turns.size <= limit) break;
        turns.delete(id);
      }
    },
    /** A message sent from here, shown until the Agent starts its turn. */
    sent(id, text, files = [], choice) {
      const current = turn(id);
      current.message ??= { text, files, via: "client", at: new Date().toISOString(), pending: true };
      if (current.message.pending) remember(choice, true);
      return current.message.pending;
    },
    clear() {
      turns.clear();
      lastSeq = 0;
    }
  };
}

const filesMarkup = (files) => sentAttachments(files, true);

/**
 * Why a turn did not finish, told as Formicand's card tells a failed request:
 * a title, the kind of error, how often Pi retried on its own, and what to do.
 * Only known kinds are named; an unknown long provider body is not shown.
 */
export function turnFailure(reason, events = []) {
  const raw = String(reason ?? "");
  const policy = modelPolicyRejection(raw);
  const errorType = modelErrorDiagnostic(raw);
  const classified = policy ?? requestErrorMessage(raw);
  const interrupted = /连接已中断/.test(classified);
  const retry = events.findLast((event) => ["auto_retry_start", "auto_retry_end"].includes(event.type));
  const retryCount = Number.isInteger(retry?.attempt) && retry.attempt > 0 ? retry.attempt : 0;
  const exhausted = retry?.type === "auto_retry_end" && retry.success === false;
  return {
    title: policy
      ? ui("模型服务安全策略拒绝")
      : interrupted
        ? ui("模型连接中断")
        : errorType
          ? ui("模型请求未完成")
          : ui("这一轮没有完成"),
    retryCount,
    errorType: errorType || (interrupted ? ui("连接中断") : ui("原因未确定")),
    message: (exhausted ? ui`已自动重试 ${retryCount} 次，本次请求仍未完成。` : "") + classified,
    suggestRetry: !policy
  };
}

/** The key a turn's steps go by, which the open state of its rows hangs on. */
const turnKey = (id) => `pa:${id}`;
const lastStep = (turn) => projectLiveActivity(turn.events, { active: false }).turns.at(-1);

/**
 * A turn drawn as Formicand draws a round: the owner's message, the steps
 * folded into rows of what was done (open to read each one), Formicand's
 * thinking mark while it works, and the reply with its copy action.
 */
export function createTurnView({ isHistoryOpen, isActivityOpen, isErrorOpen, canRetry, jobsOf }) {
  let detail = null;
  // A reply's view (```ui) draws only in the personal Agent's conversation.
  const markdown = (source, options = {}) =>
    renderMarkdown(source, { linkify: true, genui: true, ...options });
  const { renderLiveActivity, renderThinkingPlaceholder } = createConversationActivityView({
    markdown,
    answerHeading: queenAuthor,
    activityContext: () => ({ taskId: undefined, detail }),
    isHistoryOpen,
    isActivityOpen
  });

  const replyActions = (turn, latest, key) => {
    const at = turn.settledAt;
    const time = at ? replyTime(Date.parse(at)) : undefined;
    return `<div class="reply-actions${latest ? " is-latest" : ""}" role="toolbar" aria-label="${esc(ui("回复操作"))}"><button type="button" class="reply-action" data-pa-copy title="${esc(ui("复制回复"))}" aria-label="${esc(ui("复制回复"))}">${icon("copy")}</button>${
      time
        ? `<span class="reply-time" tabindex="0"><time datetime="${esc(time.iso)}">${esc(time.short)}</time><span class="reply-time-full" role="tooltip">${esc(time.full)}</span></span>`
        : ""
    }${replySources(turn.events, key)}</div>`;
  };

  return (turn, latest) => {
    const parts = [];
    const message = turn.message;
    const key = turnKey(turn.id);
    // Tool calls can separate several answers in a single turn. Keep the
    // originating message on each answer, even inside a reopened history fold.
    const answerAttributes = (messageKey, body) => {
      if (!body.includes("data-genui=")) return "";
      return (
        ` data-genui-turn="${esc(turn.id)}" data-genui-message="${esc(messageKey ?? "")}"` +
        (turn.choices ? ` data-genui-choices="${esc(JSON.stringify(turn.choices))}"` : "")
      );
    };
    // The program's own notes to the brain: an answer to a proposal, whose card already
    // showed it, and a report on jobs, which the reply tells the owner about.
    if (message && message.via !== "confirmation" && message.from !== "node") {
      const text = message.text.replace(/\s+$/, "");
      parts.push(
        `<article class="chat-message user${message.pending ? " is-pending" : ""}" data-view-key="${esc(`${key}:user`)}"><div class="message-copy">${filesMarkup(message.files)}${text ? `<div class="user-message-bubble"><div class="markdown-body">${userText(esc(text))}</div></div>` : ""}</div></article>`
      );
    }
    const active = !turn.settled && Boolean(message) && !message.pending;
    if (!active && !turn.settled) return parts.join("");
    // The turn's own start and end, as a run's ledger gives them, so its fold says how long it took.
    const started = turn.events[0]?.occurredAt ?? message?.at;
    detail = {
      events: [
        ...(started ? [{ type: "main.turn_started", runId: turn.id, occurredAt: started }] : []),
        ...(turn.settledAt
          ? [{ type: "main.run_completed", runId: turn.id, occurredAt: turn.settledAt }]
          : [])
      ]
    };
    const interrupted = turn.stopped || turn.errors.length > 0;
    const last = turn.settled ? lastStep(turn) : undefined;
    const finalText = last?.answer?.trim() ?? "";
    const hasFinal = Boolean(finalText) && !interrupted;
    const jobs = jobsOf(turn);
    const { markup: workflow } = renderLiveActivity(
      turn.events,
      active,
      hasFinal,
      finalText,
      false,
      key,
      turn.errors.length > 0,
      true,
      turn.stopped ? {} : undefined,
      { answerAttributes }
    );
    if (active)
      parts.push(
        `<article class="chat-message main" data-view-key="${esc(`${key}:response`)}" data-answer-kind="pending" aria-busy="true"><div class="message-copy">${workflow || renderThinkingPlaceholder(key)}${jobs}</div></article>`
      );
    else {
      parts.push(workflow);
      if (hasFinal) {
        const body = markdown(finalText);
        parts.push(
          `<article class="chat-message main" data-view-key="${esc(`${key}:reply`)}"${answerAttributes(last.answerMessageKey, body)} data-answer-kind="final"><div class="message-copy">${queenAuthor}<div class="markdown-body">${body}</div>${jobs}${replyActions(turn, latest, key)}</div></article>`
        );
      } else if (jobs)
        parts.push(
          `<article class="chat-message main" data-view-key="${esc(`${key}:jobs`)}"><div class="message-copy">${jobs}</div></article>`
        );
    }
    // Pi's own retries each leave an error; the card tells the last.
    if (turn.errors.length) {
      const failure = turnFailure(turn.errors.at(-1), turn.events);
      const open = isErrorOpen(turn.id);
      const retry = latest && turn.settled && canRetry();
      parts.push(
        `<div class="request-error" role="alert" data-view-key="${esc(`${key}:error`)}"><div class="run-error-head">${icon("circle-alert")}<strong>${esc(failure.title)}</strong>${failure.retryCount ? `<span class="run-error-retry">${esc(ui("已自动重试 "))}${failure.retryCount}${esc(ui("次"))}</span>` : ""}</div><div class="request-error-actions">${retry ? `<button data-pa-turn-retry data-ui-owned="${esc(`${key}:retry`)}" type="button" title="${esc(ui("从中断的步骤继续"))}">${icon("rotate-ccw")}<span>${esc(ui("重试"))}</span></button>` : ""}<button data-pa-error-details type="button" aria-expanded="${open}">${icon("chevron-down")}<span>${esc(ui("查看详情"))}</span></button></div><div class="run-error-detail" data-pa-error-detail${open ? "" : " hidden"}><p data-error-type>${esc(ui("错误类型："))}${esc(failure.errorType)}</p><p>${esc(failure.message)}${retry && failure.suggestRetry ? ` ${esc(ui("可以手动重试继续。"))}` : ""}</p></div></div>`
      );
    }
    detail = null;
    return parts.join("");
  };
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
  openAppUpdates = () => {},
  onOpen = () => {},
  onClose = () => {},
  onVersion = () => {},
  onDevices = () => {},
  /** The owner's paired devices, which of them is this one, and whether Queen can be reached. */
  onComputers = () => {},
  /** What this window knows of a paired computer, by device id. */
  computerOf = () => undefined,
  /** Go to the session a job is in, on whichever computer that is. */
  openJobSession = () => {},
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
  installQueenShortcuts(pane, input);
  const hostMenu = installQueenHostMenu(topbar, openSettings);
  // A page with no desktop host never pairs, so it never offers files or models.
  const extras = client.available
    ? createPersonalAgentComposer({
        form,
        input,
        pane,
        side: $("#queen-pane"),
        client,
        isBusy: () => Boolean(brain?.busy),
        onChange: () => paintComposer(),
        showToast
      })
    : null;

  const side = createQueenSide({
    pane: $("#queen-pane"),
    toggle: $("#queen-pane-toggle"),
    layout,
    request: client.request,
    computerOf,
    openSession: openJobSession,
    hydrate: (root) => extras?.hydrate(root)
  });
  let status = null;
  let opened = false;
  let following;
  let retryTimer;
  let retryMs = FIRST_RETRY_MS;
  let brain = null;
  let offline = null;
  /** The Agent's `/status` from the last time it answered. */
  let agentStatus = null;
  /** The paired devices as she last told them; null until she has. */
  let devices = null;
  /** "agent" or "client" when that side must be upgraded before anything else is asked. */
  let mismatch = null;
  /** Where the Agent's updates stand. */
  let update = null;
  /** An upgrade under way: the version it leaves, the one it goes to, and whether the Agent has gone away since. */
  let upgrading = null;
  let confirmingUpgrade = false;
  /** The version whose reminder was closed. */
  let dismissedUpdate = null;
  /** The avatar and instructions the owner set, as the Agent last told them. */
  let profile = null;
  const turns = createTurns();
  const proposals = new Map();
  /** Cards being answered or refused an answer, kept across repaints. */
  const answering = new Map();
  /** Rendered settled turns, so streaming re-renders only the turn in progress. */
  const settledMarkup = new Map();
  let paintQueued = false;
  /** Which folds and rows the owner opened, by key; their bodies are drawn only while open. */
  const historyOpen = new Map();
  const activityOpen = new Map();
  /** Turns whose error card shows its details. */
  const errorOpen = new Set();
  const turnMarkup = createTurnView({
    isHistoryOpen: (key) => {
      if (historyOpen.has(key)) return historyOpen.get(key);
      for (const [opened, open] of activityOpen) if (open && opened.startsWith(`${key}:`)) return true;
      return false;
    },
    isActivityOpen: (key) => Boolean(activityOpen.get(key)),
    isErrorOpen: (id) => errorOpen.has(id),
    canRetry: () => agentOffers(agentStatus, "retry"),
    jobsOf: (turn) => jobsCard(side.pick(turn.jobs), side.look())
  });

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
      sidebar.innerHTML = ui`<div class="pa-sidebar-empty"><button class="new-conversation pa-connect" type="button" data-pa-connect><span class="new-icon"><span class="pa-avatar is-unlinked">${avatarMarkup(presetSources("queen"))}<span class="pa-link-mark">${icon(problem ? "triangle-alert" : "plus")}</span></span></span><span class="new-label">${problem ? ui("Queen 配对需要重置") : ui("接入 Queen")}</span></button></div>`;
      return;
    }
    const agent = status.agent;
    const online = agent.connected && !offline;
    const asking = side.asking();
    const pending = proposals.size + asking;
    const waiting = asking ? ui`${pending} 等你处理` : ui`${pending} 待审批`;
    reconcileMarkup(
      sidebar,
      ui`<section class="project-group pa-group" data-view-key="pa-group"><div class="project-heading"><button class="project-row pa-heading" type="button" data-pa-open title="${esc(agentName(agent))}"${opened ? ' aria-current="page"' : ""}><span class="project-disclosure"><span class="project-folder pa-avatar">${avatarMarkup(avatarSources(profile))}${brain?.busy || pending ? `<span class="pa-rail-state" data-kind="${pending ? "question" : "running"}" aria-hidden="true"></span>` : ""}<span class="pa-dot${online ? " is-online" : ""}" role="img" aria-label="${online ? ui("在线") : ui("未连接")}"></span></span></span><span class="project-name">Queen</span>${pending ? `<span class="pa-badge">${esc(waiting)}</span>` : ""}${brain?.busy ? `<formicand-spinner class="pa-activity" data-state="running" role="img" aria-label="${esc(ui("运行中"))}"></formicand-spinner>` : ""}</button><button class="project-settings" type="button" data-pa-settings aria-label="Queen 设置" title="Queen 设置">${icon("settings")}</button></div></section>`
    );
  }

  sidebar.addEventListener("click", (event) => {
    if (event.target.closest("[data-pa-connect]")) {
      if (status?.problem) openSettings();
      else openPairing();
    } else if (event.target.closest("[data-pa-settings]")) openSettings();
    else if (event.target.closest("[data-pa-open]")) open();
  });

  /**
   * Computers can be worked in through a Queen that offers it; with an older
   * one, or none, there is only this computer. Until she has said, whoever
   * listens keeps what was known, unless that came from another Queen.
   */
  function reportComputers({ changed = false } = {}) {
    const none = !paired() || (agentStatus && !agentOffers(agentStatus, "computers"));
    const known = none ? [] : (devices ?? (changed ? [] : null));
    if (known)
      onComputers({
        fingerprint: status?.device?.fingerprint ?? null,
        devices: known,
        reachable: !offline && !mismatch
      });
  }

  let refreshRevision = 0;
  let pairing = 0;
  async function refreshStatus() {
    if (!client.available) return;
    const revision = ++refreshRevision;
    const next = await client.status();
    if (revision !== refreshRevision) return;
    const first = status === null;
    const switched = status?.agent?.fingerprint !== next.agent?.fingerprint;
    if (switched) {
      pairing++;
      sending = false;
      stopping = false;
      profile = null;
      historyOpen.clear();
      activityOpen.clear();
      errorOpen.clear();
      dismissedUpdate = null;
      forgetConversation();
      list.replaceChildren();
    }
    status = next;
    if (first || switched) reportComputers({ changed: !first });
    client.bindAgent?.(status.agent?.fingerprint);
    extras?.select(status.agent);
    if (!paired() && opened) close();
    if (paired() && !following && !document.hidden) void follow();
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
    topbar.querySelector("[data-pa-topbar-name]").textContent = status?.agent ? AGENT_NAME : "";
    topbar.querySelector("[data-pa-host]").textContent = agentName(status?.agent);
    const online = Boolean(status?.agent?.connected && !offline);
    hostMenu.update(agentName(status?.agent), online);
    const dot = topbar.querySelector(".pa-dot");
    dot.classList.toggle("is-online", online);
    dot.setAttribute("aria-label", online ? ui("在线") : ui("未连接"));
  }

  function upgradeButton(label = ui("升级")) {
    return `<button type="button" class="app-button is-primary" data-pa-upgrade>${esc(label)}</button>`;
  }

  function paintBanner() {
    let markup = "";
    let tone = "";
    const target = update?.latest?.version ?? upgrading?.to ?? "";
    if (upgrading) {
      tone = "info";
      const note =
        update?.state === "downloading" ? updateNote(update) : ui`升级到 ${target}，完成后自动重连`;
      markup = ui`<formicand-spinner class="conversation-activity" data-state="running" aria-hidden="true"></formicand-spinner><span class="pa-banner-copy"><strong>正在升级 Queen</strong><small>${esc(note)}</small></span>`;
    } else if (offline)
      markup = ui`${icon("wifi-off")}<span class="pa-banner-copy"><strong>连不上 Queen</strong><small>${esc(offline)}</small></span><button type="button" class="app-button is-secondary" data-pa-retry>重试</button>`;
    else if (mismatch === "client")
      markup = ui`${icon("triangle-alert")}<span class="pa-banner-copy"><strong>这台电脑上的 Formicand 需要升级</strong><small>${esc(ui`Queen 已是 ${agentStatus?.version ?? ""}，升级 Formicand 后才能继续使用`)}</small></span><button type="button" class="app-button is-secondary" data-pa-app-updates>检查更新</button>`;
    else if (mismatch === "agent")
      markup = ui`${icon("triangle-alert")}<span class="pa-banner-copy"><strong>Queen 需要升级</strong><small>${esc(update && !update.automatic && update.reason ? ui`它不能自己升级：${update.reason}` : ui`它的版本 ${agentStatus?.version ?? ""} 比这台电脑上的 Formicand 旧`)}</small></span>${canUpgrade(update) ? upgradeButton() : ui`<button type="button" class="app-button is-secondary" data-pa-settings-open>查看</button>`}`;
    else if (brain?.state === "unconfigured")
      markup = ui`${icon("plug")}<span class="pa-banner-copy"><strong>Queen 还没有设置模型</strong></span><button type="button" class="app-button is-secondary" data-pa-model>去设置</button>`;
    else if (brain?.state === "restarting")
      markup = ui`${icon("triangle-alert")}<span class="pa-banner-copy"><strong>大脑正在重启</strong>${brain.problem ? `<small>${esc(brain.problem)}</small>` : ""}</span>`;
    else if (asksToUpgrade(update) && dismissedUpdate !== target) {
      tone = "info";
      if (confirmingUpgrade)
        markup = ui`${icon("triangle-alert")}<span class="pa-banner-copy"><strong>升级会打断正在进行的这一轮</strong><small>${esc(ui`Queen 会换上 ${target} 并重启`)}</small></span><button type="button" class="app-button is-secondary" data-pa-upgrade-cancel>取消</button>${upgradeButton(ui("打断并升级"))}`;
      else
        markup = ui`${icon("download")}<span class="pa-banner-copy"><strong>Queen 有新版本 ${esc(target)}</strong>${update.error ? `<small>${esc(update.error)}</small>` : !update.automatic && update.reason ? `<small>${esc(ui`它不能自己升级：${update.reason}`)}</small>` : ""}</span>${canUpgrade(update) ? upgradeButton() : ui`<button type="button" class="app-button is-secondary" data-pa-settings-open>查看</button>`}<button type="button" class="pa-banner-close" data-pa-update-dismiss aria-label="${esc(ui("关闭"))}">${icon("close")}</button>`;
    }
    banner.hidden = !markup;
    banner.classList.toggle("is-info", tone === "info");
    banner.innerHTML = markup;
  }
  banner.addEventListener("click", (event) => {
    if (event.target.closest("[data-pa-retry]")) reconnect();
    else if (event.target.closest("[data-pa-model]")) openSettings("model");
    else if (event.target.closest("[data-pa-settings-open]")) openSettings("version");
    else if (event.target.closest("[data-pa-app-updates]")) openAppUpdates();
    else if (event.target.closest("[data-pa-upgrade]")) void upgrade();
    else if (event.target.closest("[data-pa-upgrade-cancel]")) {
      confirmingUpgrade = false;
      paintBanner();
    } else if (event.target.closest("[data-pa-update-dismiss]")) {
      dismissedUpdate = update?.latest?.version ?? null;
      paintBanner();
    }
  });

  /** Repaint everything that shows the Agent's version or its updates. */
  function paintVersion() {
    paintBanner();
    paintComposer();
    onVersion();
  }

  /**
   * Ask the Agent to put its newest version in place now. A turn in progress
   * would be cut short, so the banner asks once more first; `confirmed` skips
   * that for a caller that already asked.
   */
  async function upgrade({ confirmed = false } = {}) {
    if (upgrading) return;
    if (brain?.busy && !confirmed && !confirmingUpgrade) {
      confirmingUpgrade = true;
      paintBanner();
      return;
    }
    confirmingUpgrade = false;
    upgrading = {
      from: agentStatus?.version ?? update?.current,
      to: update?.latest?.version,
      lost: false,
      since: Date.now()
    };
    paintVersion();
    try {
      update = await client.request("/update/install", { method: "POST" });
      // Nothing newer after all, or it could not start.
      if (update.state !== "installing") upgrading = null;
    } catch (error) {
      upgrading = null;
      showToast(error.message);
    }
    paintVersion();
  }

  /** Say how an upgrade ended, once the Agent's answers show it. */
  function settleUpgrade() {
    const outcome = upgradeOutcome(upgrading, agentStatus, update);
    if (!outcome) return;
    upgrading = null;
    if (outcome.done) showToast(ui`Queen 已升级到 ${outcome.version}`, { tone: "success" });
    else showToast(ui("Queen 没有升级成功"), { tone: "warn", detail: outcome.reason });
  }

  function paintConversation() {
    paintQueued = false;
    const near = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    const parts = [];
    const last = [...turns.turns.keys()].at(-1);
    for (const turn of turns.turns.values()) {
      const latest = turn.id === last;
      if (turn.settled) {
        let cached = settledMarkup.get(turn.id);
        if (cached?.latest !== latest || cached.choices !== turn.choices) {
          cached = { latest, choices: turn.choices, markup: turnMarkup(turn, latest) };
          settledMarkup.set(turn.id, cached);
        }
        parts.push(cached.markup);
      } else parts.push(turnMarkup(turn, latest));
    }
    pane.classList.toggle("is-greeting", !parts.length);
    reconcileMarkup(list, parts.length ? parts.join("") : queenWelcome());
    extras?.hydrate(list);
    if (near) list.scrollTop = list.scrollHeight;
  }
  // Opening a fold or a row draws what it holds; `toggle` does not bubble, so it is caught on the way down.
  list.addEventListener(
    "toggle",
    (event) => {
      const node = event.target;
      if (node.tagName !== "DETAILS") return;
      const history = node.dataset.historyKey;
      const activity = node.dataset.activityKey;
      const states = history ? historyOpen : activity ? activityOpen : null;
      if (!states) return;
      const key = history ?? activity;
      if (Boolean(states.get(key)) === node.open) return;
      states.set(key, node.open);
      settledMarkup.delete(key.split(":")[1]);
      schedulePaint();
    },
    true
  );
  installReplySources(list);
  list.addEventListener("click", async (event) => {
    const details = event.target.closest?.("[data-pa-error-details]");
    if (details) {
      const id = details.closest(".request-error").dataset.viewKey.split(":")[1];
      const open = !errorOpen.has(id);
      if (open) errorOpen.add(id);
      else errorOpen.delete(id);
      details.setAttribute("aria-expanded", String(open));
      details.closest(".request-error").querySelector("[data-pa-error-detail]").hidden = !open;
      settledMarkup.delete(id);
      return;
    }
    const retry = event.target.closest?.("[data-pa-turn-retry]");
    if (retry) {
      if (retry.disabled) return;
      retry.disabled = true;
      const id = retry.closest(".request-error").dataset.viewKey.split(":")[1];
      try {
        await client.request("/brain/retry", { method: "POST", body: { id } });
      } catch (error) {
        showToast(error.message);
      } finally {
        if (retry.isConnected) retry.disabled = false;
      }
      return;
    }
    const button = event.target.closest?.("[data-pa-copy]");
    if (!button) return;
    // The reply as it was written, Markdown and all, as Formicand copies its own.
    const id = button.closest(".chat-message.main")?.dataset.viewKey?.split(":")[1];
    const turn = id && turns.turns.get(id);
    const text = turn ? (lastStep(turn)?.answer?.trim() ?? "") : "";
    await copyFromButton(button, text);
  });
  list.addEventListener("click", (event) => {
    const job = event.target.closest?.("[data-queen-job]");
    if (job) side.show(job.dataset.queenJob);
  });
  /** What the turns say of the jobs they sent changed: the jobs, the computers they are on, or just the time. */
  function paintJobs() {
    let any = false;
    for (const turn of turns.turns.values()) {
      if (!turn.jobs.length) continue;
      any = true;
      settledMarkup.delete(turn.id);
    }
    if (any) schedulePaint();
  }
  const jobTicks = createVisiblePoll({ run: paintJobs, intervalMs: JOB_TICK_MS, active: false });
  const countJobs = () => jobTicks.setActive(opened && side.running());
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

  let sending = false;
  /** A stop asked for, until the turn it stops settles. */
  let stopping = false;
  /**
   * The composer's one key, as Formicand's: send, which rests on a quiet fill
   * while nothing is typed; while a turn runs and nothing is typed, stop. A
   * message typed meanwhile is sent to wait for the turn.
   */
  function paintComposer() {
    if (!brain?.busy) stopping = false;
    const showStop = stopping || (Boolean(brain?.busy) && !input.value.trim() && !extras?.hasFiles());
    stopButton.hidden = !showStop;
    stopButton.disabled = stopping;
    stopButton.setAttribute("aria-busy", String(stopping));
    stopButton.setAttribute("aria-label", stopping ? ui("正在停止") : ui("停止"));
    stopButton.title = stopping ? ui("正在停止…") : ui("停止（Esc）");
    sendButton.hidden = showStop;
    sendButton.setAttribute("aria-busy", String(sending));
    const uploading = Boolean(extras?.uploading());
    sendButton.disabled =
      sending ||
      uploading ||
      !agentStatus ||
      Boolean(offline) ||
      Boolean(mismatch) ||
      brain?.state === "unconfigured";
    sendButton.title = sending ? ui("正在发送…") : uploading ? ui("文件还在上传") : ui("发送（Enter）");
  }
  input.addEventListener("input", paintComposer);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !stopButton.hidden && !stopping) {
      event.preventDefault();
      stop();
      return;
    }
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    form.requestSubmit();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void send();
  });
  function stop() {
    stopping = true;
    paintComposer();
    client.request("/brain/stop", { method: "POST" }).catch((error) => {
      stopping = false;
      paintComposer();
      showToast(error.message);
    });
  }
  stopButton.addEventListener("click", stop);

  async function send() {
    const text = input.value;
    const files = extras?.files() ?? [];
    if ((!text.trim() && !files.length) || sendButton.disabled) return;
    const target = pairing;
    sending = true;
    paintComposer();
    try {
      if ((await post(text, files)) && target === pairing) {
        if (input.value === text) input.value = "";
        extras?.sent(files);
      }
    } finally {
      if (target === pairing) {
        sending = false;
        paintComposer();
      }
    }
  }

  /** Send a message, and the files kept for it, to the brain; false when it was refused, after saying why. */
  async function post(text, files = [], choice) {
    const target = pairing;
    try {
      const { id } = await client.request("/brain/messages", {
        method: "POST",
        body: files.length ? { text, files: files.map((file) => file.path) } : { text, choice }
      });
      if (target !== pairing) return false;
      const pending = turns.sent(id, text, files, choice);
      schedulePaint();
      list.scrollTop = list.scrollHeight;
      return choice && pending ? "queued" : true;
    } catch (error) {
      if (target === pairing) showToast(error.message);
      return false;
    }
  }

  // A button in a reply's view sends its choice as the owner's next message.
  list.addEventListener("genui-send", (event) => {
    const text = String(event.detail.text).trim();
    if (!event.detail.choice || !text || offline || mismatch || brain?.state === "unconfigured") return;
    event.detail.result = post(text, [], event.detail.choice);
  });

  function event(value) {
    if (value.type === "state") {
      brain = value;
      if (turns.apply(value)) schedulePaint();
      paintBanner();
      paintComposer();
      renderSidebar();
    } else if (value.type === "update") {
      const { type: _type, ...current } = value;
      update = current;
      // An upgrade the Agent starts on its own is followed as one asked for here.
      if (update.state === "installing" && !upgrading)
        upgrading = { from: update.current, to: update.latest?.version, lost: false, since: Date.now() };
      if (upgrading && update.state === "failed") settleUpgrade();
      paintVersion();
    } else if (value.type === "devices") {
      devices = value.devices;
      onDevices(devices);
      reportComputers();
    } else if (value.type === "proposal") {
      proposals.set(value.proposal.id, value.proposal);
      paintProposals();
    } else if (value.type === "proposal-closed") {
      proposals.delete(value.id);
      paintProposals();
    } else if (side.event(value)) {
      paintJobs();
      countJobs();
      renderSidebar();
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
    // A status read can get here before the retry does, which would then cut this off.
    clearTimeout(retryTimer);
    const controller = new AbortController();
    following = controller;
    const early = [];
    let loaded = false;
    try {
      const info = await client.request("/status", { signal: controller.signal });
      if (following !== controller) return;
      agentStatus = info;
      mismatch = upgradeNeeded(agentStatus);
      extras?.setAgent(mismatch ? null : agentStatus);
      side.setOffered({
        jobs: !mismatch && agentOffers(agentStatus, "jobs"),
        outputs: !mismatch && agentOffers(agentStatus, "outputs")
      });
      if (mismatch) {
        await versionsDiffer(controller);
        return;
      }
      let ready;
      const started = new Promise((resolve) => (ready = resolve));
      const streamed = client.follow(
        (value) => {
          if (following !== controller) return;
          ready();
          if (loaded) event(value);
          else early.push(value);
        },
        { signal: controller.signal }
      );
      const ended = streamed.then(() => {
        throw new Error(ui("Queen 关闭了连接"));
      });
      await Promise.race([started, ended]);
      if (following !== controller) return;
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
      if (agentOffers(agentStatus, "profile"))
        client.request("/profile").then(
          (value) => {
            if (following === controller) setProfile(value);
          },
          (error) => console.warn("Queen 的头像没读到", error)
        );
      // What the stream sent before the last event history already holds is in history too.
      const seen = early.findLastIndex(
        (value) => typeof value.seq === "number" && value.seq <= turns.lastSeq
      );
      const replay = early
        .splice(0)
        .filter((value, index) => index > seen || value.type !== "activity" || typeof value.seq === "number");
      loaded = true;
      for (const value of replay) event(value);
      offline = null;
      retryMs = FIRST_RETRY_MS;
      reportComputers();
      settleUpgrade();
      paintVersion();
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
      reportComputers();
      if (upgrading) {
        upgrading.lost = true;
        if (Date.now() - upgrading.since > UPGRADE_WAIT_MS) {
          upgrading = null;
          showToast(ui("升级后没有重新连上 Queen"), { tone: "warn", detail: offline });
        }
      }
      paintVersion();
      renderSidebar();
      paintTopbar();
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        if (!document.hidden) reconnect();
      }, retryMs);
      // While an upgrade restarts the Agent, look often so the page is back as soon as it is.
      retryMs = upgrading ? FIRST_RETRY_MS : Math.min(retryMs * 2, LAST_RETRY_MS);
    }
  }

  /**
   * The Agent and this page speak different versions: only `/update` is asked,
   * to offer the upgrade, and nothing is followed. The status poll looks again,
   * so the page picks up once both match.
   */
  async function versionsDiffer(controller) {
    const current =
      mismatch === "agent" ? await client.request("/update", { signal: controller.signal }) : null;
    if (following !== controller) return;
    following = undefined;
    update = current;
    brain = null;
    offline = null;
    reportComputers();
    retryMs = FIRST_RETRY_MS;
    turns.clear();
    settledMarkup.clear();
    proposals.clear();
    answering.clear();
    side.reset();
    settleUpgrade();
    paintVersion();
    paintProposals();
    paintTopbar();
    if (opened) paintConversation();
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

  function forgetConversation() {
    clearTimeout(retryTimer);
    following?.abort();
    following = undefined;
    brain = null;
    offline = null;
    agentStatus = null;
    devices = null;
    extras?.setAgent(null);
    mismatch = null;
    update = null;
    upgrading = null;
    confirmingUpgrade = false;
    turns.clear();
    settledMarkup.clear();
    proposals.clear();
    answering.clear();
    side.reset();
    paintProposals();
    paintVersion();
  }

  function open() {
    if (!paired()) return;
    onOpen();
    if (!opened && !offline) extras?.reloadModel();
    opened = true;
    layout.dataset.view = "personal-agent";
    conversationPane.hidden = true;
    pane.hidden = false;
    topbar.hidden = false;
    side.setVisible(true);
    countJobs();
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
    side.setVisible(false);
    countJobs();
    hostMenu.close();
    extras?.close();
    renderSidebar();
    onClose();
  }

  function setProfile(next) {
    profile = next;
    const sources = avatarSources(profile);
    for (const surface of [list, topbar])
      for (const theme of ["light", "dark"])
        surface.style.setProperty("--avatar-" + theme, `url("${sources[theme]}")`);
    renderSidebar();
  }

  return {
    open,
    close,
    /** The owner changed the avatar in settings. */
    setProfile,
    isOpen: () => opened,
    /** A computer came, went or was renamed: what is said of the jobs on it follows. */
    computersChanged() {
      side.paint();
      paintJobs();
    },
    refresh: () => {
      extras?.reloadModel();
      return refreshStatus();
    },
    upgrade,
    /** The Agent's version and updates as this page last heard them, for the settings page. */
    version: () => ({
      agentStatus,
      mismatch,
      update,
      upgrading: Boolean(upgrading),
      busy: Boolean(brain?.busy)
    })
  };
}
