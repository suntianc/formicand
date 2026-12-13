import { createRequirementHandoff, hasHandoff } from "./requirement-handoff.js";
import { createArtifactCatalog } from "./artifact-catalog.js";
import { agentAvatar, agentDisplayName } from "../agent-names.js";
import { artifactRequestUrls, artifactVersion } from "../artifacts.js";
import { requirementProgress } from "../requirement-stages.js";
import { fileIcon } from "../ui/file-icons.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { playMotion } from "../ui/motion.js";
import {
  FLAT_LIMIT,
  FOLDED_ROWS,
  changesMarkup,
  criteriaMarkup,
  phaseMarkup,
  shortCommit
} from "./requirement-sections.js";
import { escapeHtml as esc } from "../ui/html.js";

const SOURCE_LABELS = { internal: "内部", external: "外部", legacy: "遗留" };
const REFRESH_MS = 4_000;

const enc = encodeURIComponent;

function compactTokens(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
  const tokens = Number(value);
  // The panel reads out in the design's units: millions once a value is large.
  if (tokens >= 100_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(tokens);
}

const baseName = (path) =>
  String(path || "")
    .split("/")
    .filter(Boolean)
    .at(-1) || String(path || "");

/**
 * The requirement panel: one conversation's requirement, its phase, criteria,
 * change, attachments and usage.
 *
 * The panel reads the records the backend keeps — the Main session's
 * requirement, the ledger requirement, the delivery view and the published
 * artifacts — and renders the phase through the shared mapping, so it never
 * invents progress the records do not show. Reads are keyed to the selected
 * Task and dropped when the selection moves; a refresh keeps the previous
 * records on screen until new ones arrive.
 */
export function createRequirementPanel({
  isWorkActive,
  state,
  $,
  api,
  onCollapse,
  openArtifact,
  openPreview,
  onRendered = () => {}
}) {
  let loaded = null;
  let loading = null;
  let epoch = 0;
  let expanded = false;
  let bodySignature;
  let usageSignature;
  let stage = "";
  // What the reader unfolded in this conversation's lists.
  let unfolded = new Set();
  const catalog = createArtifactCatalog({ openArtifact, attachmentRow });
  const handoff = createRequirementHandoff({
    openDiff: () => openPreview({ tab: "diff" }),
    openFiles: () => {
      const files = state.detail?.artifacts ?? [];
      if (files.length === 1) openArtifact(files[0].relativePath, { inApp: true });
      else if (files.length) catalog.open(state.selected, files, "");
    }
  });
  function handoffData(progress) {
    if (!progress || !loaded?.view || loaded.taskId !== state.selected) return null;
    return {
      records: loaded,
      progress,
      project: state.projects?.find((p) => p.projectId === loaded.projectId)?.projectName,
      files: state.detail?.artifacts ?? []
    };
  }
  // Below this width the panel is a drawer over the conversation, so the title
  // row control has room for the panel's name and phase.
  const narrowWindow = window.matchMedia?.("(max-width: 1279px)") ?? { matches: false };

  /**
   * The title-row control that opens and closes this panel.
   *
   * Its name carries the phase the panel is showing wherever the panel floats
   * over the conversation; its expanded state and the panel it controls stay
   * programmatic at every width.
   */
  function paintToggle() {
    const toggle = $("#output-pane-toggle");
    if (!toggle) return;
    const name = ui("需求进度");
    const text = stage ? `${name} · ${ui(stage)}` : name;
    const label = narrowWindow.matches ? text : ui("切换任务面板");
    const value = toggle.querySelector("[data-panel-toggle-label]");
    if (value && value.textContent !== text) value.textContent = text;
    toggle.setAttribute("aria-label", label);
    toggle.title = label;
    toggle.setAttribute("aria-controls", "agent-pane");
    toggle.setAttribute("aria-expanded", String(!document.body.classList.contains("output-collapsed")));
  }
  narrowWindow.addEventListener?.("change", paintToggle);

  const selectedProjectId = () => {
    const detail = state.detail;
    return detail?.projectId ?? detail?.task?.projectId ?? null;
  };

  /** The records behind the selected conversation, or what is missing to show. */
  async function readRecords(taskId, projectId, active) {
    let sessions;
    try {
      sessions = await api(`/api/projects/${enc(projectId)}/main-sessions`, { cache: "no-store" });
    } catch (error) {
      // A directory that is not a shared project has no requirement records;
      // the conversation's attachments and usage still apply.
      if (error?.status === 404) return {};
      throw error;
    }
    if (!active()) return;
    const session = (sessions.sessions || []).find((entry) => entry.taskId === taskId);
    let requirementId = session?.currentRequirementId;
    if (!requirementId) {
      // A conversation that predates sessions still records its development.
      // The Task-scoped list is a project read, so the Task itself decides.
      const developments = await api(`/api/tasks/${enc(taskId)}/developments`, { cache: "no-store" });
      if (!active()) return;
      requirementId = (developments.developments || []).find(
        (entry) => entry.taskId === taskId
      )?.requirementId;
    }
    if (!requirementId) return { session };
    const [ledger, deliveries] = await Promise.all([
      api(`/api/projects/${enc(projectId)}/ledger/${enc(requirementId)}`, { cache: "no-store" }),
      api(`/api/projects/${enc(projectId)}/deliveries`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "view", requirementId })
      }).catch((error) => {
        if (error?.status === 404) return {};
        throw error;
      })
    ]);
    return { session, requirement: ledger.requirement, view: deliveries.view };
  }

  async function ensure(taskId) {
    // The hidden Work panel must not replay a pending delivery while Observe is reading it.
    if (!isWorkActive()) return;
    const projectId = selectedProjectId();
    if (loading?.taskId === taskId && loading.projectId === projectId) return;
    const refreshing = loaded?.taskId === taskId && loaded.projectId === projectId;
    if (refreshing && Date.now() - loaded.at < REFRESH_MS) return;
    if (loaded?.taskId !== taskId) {
      loaded = null;
      bodySignature = undefined;
      usageSignature = undefined;
      unfolded = new Set();
    }
    const current = ++epoch;
    loading = { taskId, projectId };
    const active = () => current === epoch && isWorkActive();
    try {
      const records = await readRecords(taskId, projectId, active);
      if (records && active()) loaded = { taskId, projectId, at: Date.now(), ...records };
    } catch (error) {
      if (!active()) return;
      if (refreshing) loaded.at = Date.now();
      else loaded = { taskId, projectId, at: Date.now(), error: error.message };
    } finally {
      if (current === epoch) {
        loading = null;
        render();
      }
    }
  }

  /** Forget the records; `keepTaskId` keeps them when the reset is for the Task already shown. */
  function reset(keepTaskId) {
    if (keepTaskId && (loaded?.taskId === keepTaskId || loading?.taskId === keepTaskId)) return;
    catalog.close();
    handoff.close();
    epoch += 1;
    loading = null;
    loaded = null;
    bodySignature = undefined;
    usageSignature = undefined;
    expanded = false;
    unfolded = new Set();
  }

  function progressOf() {
    const view = loaded?.view;
    return requirementProgress({
      requirement: loaded?.requirement,
      board: view?.board,
      development: view?.development,
      plan: view?.plan,
      reviews: view?.reviews,
      merges: view?.merges,
      delivery: view?.delivery,
      roles: view?.roles,
      agents: state.detail?.progress?.agents,
      waitingForReply: (state.detail?.humanRequests || []).some((request) => request.status === "pending")
    });
  }

  // ---- rendering -------------------------------------------------------------

  function tagValues(requirement, view, session) {
    const values = [];
    const source = requirement.source?.kind;
    if (source) values.push(ui(SOURCE_LABELS[source] ?? source));
    const owner = view?.board?.assignment;
    if (owner?.kind === "user") values.push(ui("归属 我"));
    else if (owner?.actorId) values.push(ui`归属 ${agentDisplayName(owner.actorId)}`);
    if (!owner && session?.kind === "continuation") values.push(ui("接续"));
    return values;
  }

  function renderChanges(view) {
    const diff = view?.diff;
    const merge = [...(view?.merges || [])].reverse().find((entry) => entry.state === "merged");
    if (!diff && !merge) return "";
    const compact = (state.detail?.artifacts?.length ?? 0) > FLAT_LIMIT && !!diff?.files.length;
    const summary = compact
      ? `<div class="rp-change-summary"><button data-unfold="changes" type="button" aria-expanded="${unfolded.has("changes")}">${icon(unfolded.has("changes") ? "chevron-down" : "chevron-right")}${ui("改动")} <span class="rp-count">${diff.files.length}</span></button><button type="button" class="rp-link" data-open-diff>${ui("查看 diff")}</button></div>`
      : "";
    if (compact && !unfolded.has("changes")) return summary;
    return (
      summary +
      changesMarkup({
        summary: compact,
        files: diff?.files || [],
        commit: shortCommit(diff?.candidateCommit ?? merge?.candidate?.commit),
        unfolded
      })
    );
  }

  function attachmentRow(artifact, label, size) {
    const path = artifact.relativePath;
    const name = artifact.displayName || baseName(path);
    const href = artifactRequestUrls(state.selected, path, artifactVersion(artifact)).downloadUrl;
    const downloadLabel = esc(ui`下载 ${name}`);
    return `<span class="rp-attachment"><button type="button" class="rp-attachment-open" data-artifact="${esc(
      path
    )}" title="${esc(path || name)}">${fileIcon(path || name)}<span class="rp-attachment-name">${esc(
      label ?? name
    )}</span></button>${size ? `<small>${esc(size)}</small>` : ""}<a class="rp-download" href="${esc(href)}" download="${esc(
      name
    )}" aria-label="${downloadLabel}" title="${downloadLabel}">${icon("download")}</a></span>`;
  }

  // Bound both kinds of row. A folder with thousands of exports costs one row.
  function attachmentRows(artifacts) {
    if (artifacts.length <= FLAT_LIMIT) return artifacts.map((artifact) => attachmentRow(artifact));
    const rows = [];
    const folders = new Map();
    for (const artifact of artifacts) {
      const path = artifact.relativePath;
      const slash = path.indexOf("/");
      if (slash < 1) {
        if (rows.length < FOLDED_ROWS) rows.push(attachmentRow(artifact));
        continue;
      }
      const name = path.slice(0, slash);
      if (folders.size < FOLDED_ROWS || folders.has(name)) folders.set(name, (folders.get(name) ?? 0) + 1);
    }
    for (const [name, count] of folders)
      rows.push(
        `<button type="button" class="rp-folder" data-catalog="${esc(name)}">${icon("chevron-right")}${icon("folder")}<span class="rp-attachment-name">${esc(name)}</span><span class="rp-spacer"></span><span class="rp-folder-count">${count}</span></button>`
      );
    return rows;
  }

  function renderAttachments() {
    const artifacts = state.detail?.artifacts || [];
    if (!artifacts.length) return "";
    const many = artifacts.length > FLAT_LIMIT;
    const browse = many
      ? `<button type="button" class="rp-browse" data-catalog="">${ui("查看全部")}${icon("chevron-right")}</button>`
      : "";
    return `<section class="rp-section${many ? " rp-deliverables" : ""}"><div class="rp-section-head"><h3 class="rp-label">${many ? ui("交付物") : ui("附件")}</h3><span class="rp-count">${artifacts.length}</span>${browse}</div><div class="rp-attachments" id="output-list">${attachmentRows(
      artifacts
    ).join("")}</div></section>`;
  }

  const noRequirementNote = () => `<p class="rp-empty">${icon("list-checks")}${ui("未关联需求")}</p>`;

  function bodyMarkup(progress) {
    if (!state.selected) return noRequirementNote();
    // Files published by the conversation are its own records, so they stay
    // reachable even when no requirement is linked to it.
    const attachments = renderAttachments();
    if (!loaded) return attachments;
    if (loaded.error)
      return `<p class="rp-error" role="alert">${esc(loaded.error)}<button type="button" class="rp-link" data-retry>${ui("重试")}</button></p>${attachments}`;
    if (!loaded.requirement) return attachments || noRequirementNote();
    const values = tagValues(loaded.requirement, loaded.view, loaded.session);
    return `<div class="rp-identity"><h3 class="rp-title" title="${esc(loaded.requirement.title)}">${esc(
      loaded.requirement.title
    )}</h3>${
      values.length
        ? `<div class="rp-tags">${values.map((value) => `<span class="rp-tag">${esc(value)}</span>`).join("")}</div>`
        : ""
    }</div>${phaseMarkup(progress, state.selected, { handoff: Boolean(loaded.view) && hasHandoff(progress) })}${criteriaMarkup(progress.criteria, unfolded)}${renderChanges(loaded.view)}${attachments}`;
  }

  function modelName() {
    // The model this session's Main ran on. `runtime.model` names the model the
    // next run would use once the session is idle, so it is only a fallback.
    const model = state.detail?.task?.model || state.detail?.runtime?.model;
    return model ? String(model).split("/").pop() : "";
  }

  function usageModel() {
    const statistics = state.detail?.statistics;
    const view = loaded?.view;
    const agents = statistics?.agents || [];
    const roleAgent = (role) => {
      const entry = (view?.roles || []).find((candidate) => candidate.role === role);
      return { entry, agent: entry ? agents.find((agent) => agent.agentId === entry.agentId) : undefined };
    };
    const main = agents.find((agent) => agent.agentId === "main");
    const executor = roleAgent("executor");
    const reviewer = roleAgent("reviewer");
    const roles = [
      { id: "main", name: ui("Main"), agent: modelName(), usage: main?.usage?.totalTokens ?? null },
      {
        id: "executor",
        agentId: executor.entry?.agentId,
        name: ui("Executor"),
        agent: executor.entry ? agentDisplayName(executor.entry.agentId) : "",
        usage: executor.agent?.usage?.totalTokens ?? null
      },
      {
        id: "reviewer",
        agentId: reviewer.entry?.agentId,
        name: ui("Reviewer"),
        agent: reviewer.entry ? agentDisplayName(reviewer.entry.agentId) : "",
        usage: reviewer.agent?.usage?.totalTokens ?? null
      }
    ].filter((role) => role.id === "main" || role.agent);
    const largest = Math.max(1, ...roles.map((role) => Number(role.usage) || 0));
    const activityAgents = state.detail?.task?.activity?.agents || [];
    const toolCalls = activityAgents.reduce(
      (sum, agent) =>
        sum + (agent.samples || []).reduce((count, sample) => count + (sample.toolCalls || 0), 0),
      0
    );
    const subagents = agents.filter((agent) => agent.agentId !== "main").length;
    const usage = statistics?.usage;
    // Cache writes are input the provider billed while filling its cache.
    const split =
      usage && usage.totalTokens
        ? [
            {
              id: "input",
              label: ui("输入"),
              value: (Number(usage.input) || 0) + (Number(usage.cacheWrite) || 0)
            },
            { id: "output", label: ui("输出"), value: Number(usage.output) || 0 },
            { id: "cache", label: ui("缓存命中"), value: Number(usage.cacheRead) || 0 }
          ]
        : [];
    return {
      available: Boolean(statistics),
      total: usage?.totalTokens ?? null,
      split,
      roles,
      largest,
      facts: [
        toolCalls ? ui("{count} 次工具调用").replace("{count}", String(toolCalls)) : "",
        subagents ? ui("{count} 个子 Agent").replace("{count}", String(subagents)) : ""
      ].filter(Boolean)
    };
  }

  function usageText(model) {
    // Elapsed time belongs to the run bar, which counts it live.
    return model.total === null ? ui("Token 未知") : `${compactTokens(model.total)} tokens`;
  }

  /** The usage row; opened, a card above it splits the tokens by kind and by role. */
  function renderUsage(model) {
    if (!model.available) return "";
    const head = `<button type="button" class="rp-usage-head" data-usage-toggle aria-expanded="${expanded}" aria-controls="requirement-usage-detail">${icon(
      "gauge"
    )}<span class="rp-usage-label">${ui("用量")}</span><span class="rp-spacer"></span><span class="rp-usage-value">${esc(
      usageText(model)
    )}</span>${icon(expanded ? "chevron-up" : "chevron-right")}</button>`;
    if (!expanded) return `<div class="rp-usage" data-expanded="false">${head}</div>`;
    const sum = model.split.reduce((total, part) => total + part.value, 0) || 1;
    const split = model.split.length
      ? `<div class="rp-split-bar" aria-hidden="true">${model.split
          .map(
            (part) =>
              `<span class="rp-split-part" data-part="${part.id}" style="flex-grow:${part.value / sum}"></span>`
          )
          .join("")}</div><div class="rp-split">${model.split
          .map(
            (part) =>
              `<div class="rp-split-item" data-part="${part.id}"><span class="rp-split-label">${esc(
                part.label
              )}</span><span class="rp-split-value">${esc(compactTokens(part.value))}</span></div>`
          )
          .join("")}</div>`
      : "";
    const roles = model.roles
      .map(
        (role) =>
          `<div class="rp-role" data-role="${esc(role.id)}"><div class="rp-role-top">${agentAvatar(role.id === "main" ? "main" : role.agentId, state.selected)}<span class="rp-role-name">${esc(
            role.name
          )}</span><span class="rp-role-agent">${esc(role.agent)}</span><span class="rp-spacer"></span><span class="rp-role-value">${esc(
            compactTokens(role.usage)
          )}</span></div><div class="rp-role-track"><div class="rp-role-fill" style="transform:scaleX(${(
            (Number(role.usage) || 0) / model.largest
          ).toFixed(4)})"></div></div></div>`
      )
      .join("");
    const facts = model.facts.length
      ? `<div class="rp-divider"></div><p class="rp-facts">${model.facts.map(esc).join(" · ")}</p>`
      : "";
    return `<div class="rp-usage" data-expanded="true"><div class="rp-usage-card" id="requirement-usage-detail" role="group" aria-label="${ui(
      "用量"
    )}"><div class="rp-usage-total"><strong>${esc(compactTokens(model.total))}</strong><span>tokens</span></div>${split}<div class="rp-divider"></div><div class="rp-roles">${roles}</div>${facts}</div>${head}</div>`;
  }

  function bindBody() {
    const body = $("[data-requirement-body]");
    if (!body) return;
    body.querySelector("[data-retry]")?.addEventListener("click", () => {
      loaded = null;
      loading = null;
      bodySignature = undefined;
      epoch += 1;
      render();
    });
    body.querySelector("[data-open-handoff]")?.addEventListener("click", () => {
      const data = handoffData(progressOf());
      if (data && hasHandoff(data.progress)) handoff.open(data);
    });
    body.querySelector("[data-open-diff]")?.addEventListener("click", () => openPreview({ tab: "diff" }));
    for (const node of body.querySelectorAll("[data-open-file]"))
      node.addEventListener("click", () => openPreview({ tab: "file", path: node.dataset.openFile }));
    const activate = (node, run) => {
      const open = (event) => {
        if (event.target.closest(".rp-download")) return;
        run(event);
      };
      node.addEventListener("click", open);
      node.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          open(event);
        }
      });
    };
    for (const node of body.querySelectorAll("[data-artifact]"))
      activate(node, (event) =>
        openArtifact(node.dataset.artifact, { inApp: event.metaKey || event.ctrlKey })
      );
    for (const button of body.querySelectorAll("[data-catalog]"))
      button.addEventListener("click", () =>
        catalog.open(state.selected, state.detail.artifacts, button.dataset.catalog)
      );
    for (const node of body.querySelectorAll("[data-unfold]"))
      node.addEventListener("click", () => {
        const key = node.dataset.unfold;
        if (unfolded.has(key)) unfolded.delete(key);
        else unfolded.add(key);
        bodySignature = undefined;
        render();
        body.querySelector(`[data-unfold="${CSS.escape(key)}"]`)?.focus();
      });
  }

  function setUsageOpen(value, { focus = true } = {}) {
    if (expanded === value) return;
    expanded = value;
    usageSignature = undefined;
    render();
    if (focus) $("[data-requirement-usage] [data-usage-toggle]")?.focus();
    const card = $("[data-requirement-usage] .rp-usage-card");
    if (card) playMotion(card, "usage");
  }

  // The open card closes on Escape or a press anywhere outside it.
  document.addEventListener("keydown", (event) => {
    if (
      !event.isComposing &&
      event.key === "Escape" &&
      expanded &&
      $("[data-requirement-usage] .rp-usage-card")
    ) {
      event.preventDefault();
      setUsageOpen(false);
    }
  });
  document.addEventListener("pointerdown", (event) => {
    if (!expanded) return;
    const usage = $("[data-requirement-usage]");
    if (usage && !usage.contains(event.target)) setUsageOpen(false, { focus: false });
  });

  function bindUsage() {
    const toggle = $("[data-requirement-usage] [data-usage-toggle]");
    toggle?.addEventListener("click", () => setUsageOpen(!expanded));
  }

  /** What kind of content the body shows and which phases and criteria are done. */
  function bodyMarks(body) {
    return {
      kind: `${state.selected}|${loaded?.requirement?.requirementId ?? (loaded ? "work" : "none")}`,
      done: new Set(
        [...body.querySelectorAll('.rp-step[data-state="done"]')].map((step) => step.dataset.step)
      ),
      checked: [...body.querySelectorAll(".rp-check")].map((check) => check.dataset.checked === "true")
    };
  }

  /**
   * New content fades in; on the same requirement, a phase that just finished
   * pops its check and newly met criteria light up one after another.
   */
  function animateBody(body, before) {
    const after = bodyMarks(body);
    if (after.kind !== before.kind) {
      playMotion(body, "fade");
      return;
    }
    const pop = (node, order = 0) => node && playMotion(node, "checked", { order });
    for (const step of body.querySelectorAll('.rp-step[data-state="done"]'))
      if (!before.done.has(step.dataset.step)) pop(step.querySelector(".rp-node"));
    let order = 0;
    body.querySelectorAll(".rp-check").forEach((check, index) => {
      if (check.dataset.checked === "true" && before.checked[index] === false)
        pop(check.querySelector(".ui-icon"), order++);
    });
  }

  function render() {
    if (!$("[data-requirement-panel]")) return;
    catalog.update(state.selected, state.detail?.artifacts);
    // The selected requirement's phase also labels the run bar, so the records
    // are read even while the panel itself is collapsed. The panel keeps its
    // last rendering for the moment it reopens.
    // A temporary workspace belongs to no project, so it has no requirement
    // records to read; the conversation's own usage still applies.
    if (state.selected && selectedProjectId()) ensure(state.selected);
    const progress = loaded?.requirement ? progressOf() : undefined;
    handoff.update(handoffData(progress));
    stage = progress?.label ?? "";
    onRendered(stage);
    paintToggle();
    if (document.body.classList.contains("output-collapsed")) return;
    const body = $("[data-requirement-body]");
    const usage = $("[data-requirement-usage]");
    if (!body || !usage) return;
    const model = usageModel();
    const signature = JSON.stringify([
      state.selected,
      progress?.steps,
      progress?.label,
      progress?.paused,
      loaded?.error ?? null,
      loaded?.session ?? null,
      loaded?.requirement ?? null,
      loaded?.view
        ? [
            loaded.view.stage,
            loaded.view.diff,
            loaded.view.reviews,
            loaded.view.merges,
            loaded.view.roles,
            loaded.view.development?.status,
            loaded.view.development?.reason,
            loaded.view.board?.assignment
          ]
        : null,
      (state.detail?.artifacts ?? []).map((row) => [row.relativePath, row.displayName, artifactVersion(row)])
    ]);
    if (signature !== bodySignature) {
      bodySignature = signature;
      const before = bodyMarks(body);
      const scrollTop = body.scrollTop;
      body.innerHTML = bodyMarkup(progress);
      body.scrollTop = scrollTop;
      bindBody();
      animateBody(body, before);
    }
    const nextUsage = JSON.stringify([model.available, expanded, model.roles, model.split, model.facts]);
    if (nextUsage !== usageSignature) {
      usageSignature = nextUsage;
      usage.innerHTML = renderUsage(model);
      bindUsage();
    }
    const value = usage.querySelector(".rp-usage-value");
    if (value) value.textContent = usageText(model);
  }

  return {
    render,
    reset,
    // Ticket assignments can change on another backend without a local Task event.
    refreshVisibleDevelopment() {
      if (
        loaded?.taskId === state.selected &&
        ["active", "paused"].includes(loaded?.view?.development?.status) &&
        $("[data-requirement-panel]")?.getClientRects().length &&
        !document.body.classList.contains("output-collapsed")
      )
        ensure(state.selected);
    },
    /** Repaint the title-row control after its panel opened or closed. */
    paintToggle,
    /** The records the panel already read, for the caller that opens the preview drawer. */
    records: () => loaded,
    progress: () => (loaded?.requirement ? progressOf() : null),
    /** Re-read after the conversation's records changed outside polling. */
    reload() {
      if (!state.selected) return;
      loaded = null;
      bodySignature = undefined;
      epoch += 1;
      render();
    },
    setExpanded(value) {
      expanded = Boolean(value);
      usageSignature = undefined;
      render();
    },
    collapse: () => onCollapse()
  };
}
