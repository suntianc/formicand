import { ui } from "../ui/language.js";
import { visibleDialog } from "../ui/modal.js";
import { isPrimaryModifier } from "../ui/keyboard-shortcuts.js";
import { animateLayout, reducedMotion } from "../ui/motion.js";
import { slidePane } from "../ui/pane-slide.js";
import { conversationTitle, truncate } from "./work-title.js";

export function createWorkView({
  browserSessions,
  $,
  state,
  trustPrompt,
  humanQuestions,
  projectController,
  conversationReadState,
  conversationHistory,
  newSession,
  firstUse,
  requirementPanel,
  renderConversation,
  reconcileAttachments,
  renderArtifactDrawer,
  updateSendButton,
  renderRunControl,
  renderBackgroundJobs,
  markRendered,
  composerModel
}) {
  let lastReadSelection;

  function renderConversationList() {
    if (lastReadSelection !== state.selected) {
      if (state.selected) conversationReadState.setUnread(state.selected, false);
      lastReadSelection = state.selected;
    }
    if (state.projectsLoaded) {
      const url = new URL(location.href);
      if (state.selected) url.searchParams.set("task", state.selected);
      else url.searchParams.delete("task");
      if (url.href !== location.href) history.replaceState(null, "", url.href);
    }
    projectController.render();
    conversationHistory.visit(state.selected);
    renderRunControl();
    syncIdleComposer();
  }

  function renderAll(options) {
    if (!state.selected) return renderEmpty();
    void trustPrompt.check();
    const detail = state.detail || {};
    const task = detail.task || {};
    paintTopbarContext();
    renderBackgroundJobs();
    updateSendButton();
    renderRunControl();
    renderConversation(detail.messages || [], task, options);
    humanQuestions.update(detail);
    renderRightPanel();
    markRendered(detail);
  }

  function renderRightPanel() {
    reconcileAttachments(state.detail?.artifacts || []);
    requirementPanel.render();
    renderArtifactDrawer();
  }
  function renderEmpty() {
    markRendered(undefined);
    const firstMessage = state.localMessages[0];
    if (firstMessage) renderConversation([], { taskId: firstMessage.taskId });
    else if (firstUse.undecided() || firstUse.active()) firstUse.render();
    else newSession.render();
    syncIdleComposer();
    humanQuestions.update(null);
    renderRightPanel();
    paintTopbarContext();
    renderBackgroundJobs();
  }

  /**
   * Before a conversation exists the same composer belongs to either the
   * first-use guide or the new-session start, so one place decides its chrome.
   */
  let paneBeforeWelcome;
  function syncIdleComposer() {
    const welcome = !state.selected;
    const collapsed = "output-collapsed";
    if (welcome && paneBeforeWelcome === undefined) {
      paneBeforeWelcome = document.body.classList.contains(collapsed);
      document.body.classList.add(collapsed);
      requirementPanel.paintToggle();
    } else if (!welcome && paneBeforeWelcome !== undefined) {
      document.body.classList.toggle(collapsed, paneBeforeWelcome);
      paneBeforeWelcome = undefined;
      requirementPanel.paintToggle();
    }
    newSession.sync();
    firstUse.sync();
    // The guide's composer cannot start a session, so it offers no project picker;
    // adding a project is a step above it.
    if (firstUse.blocksSending()) $("#composer-project").hidden = true;
  }
  // After a window change the usage rolls down to the new window's share.
  let usageShown;
  let usageRoll;
  function rollUsage(label, from, to) {
    const start = performance.now();
    const frame = (now) => {
      const progress = Math.min(1, (now - start) / 400);
      const value = Math.round(from + (to - from) * (1 - (1 - progress) ** 3));
      label.textContent = ui`上下文 ${value}%`;
      label.style.setProperty("--context-used", String(value));
      usageRoll = progress < 1 ? requestAnimationFrame(frame) : undefined;
    };
    usageRoll = requestAnimationFrame(frame);
  }
  function paintTopbarContext() {
    composerModel.syncProject();
    const idleTitle = firstUse.active() ? ui("开始使用") : ui("新会话");
    const name = state.selected
      ? conversationTitle(state.detail?.task || state.tasks.find((task) => task.taskId === state.selected))
      : idleTitle;
    $("#topbar-task").textContent = truncate(name, 44);
    $("#topbar-task").title = name;
    const usageLabel = $("#context-usage");
    const usage = state.selected === state.detail?.task?.taskId ? state.detail?.contextUsage : null;
    usageLabel.hidden = usage?.tokens == null;
    if (usage?.tokens != null) {
      const numbers = new Intl.NumberFormat(document.documentElement.lang);
      const used = numbers.format(usage.tokens);
      const limit = numbers.format(usage.contextWindow);
      usageLabel.title = ui`上下文窗口 ${usage.window} · 已用 ${used} / ${limit} tokens`;
      const percent = Math.round((100 * usage.tokens) / usage.contextWindow);
      const previous = usageShown;
      usageShown = { taskId: state.selected, window: usage.window, percent };
      if (previous?.taskId !== state.selected || previous.percent !== percent) {
        if (usageRoll !== undefined) cancelAnimationFrame(usageRoll);
        usageRoll = undefined;
        if (previous?.taskId === state.selected && previous.window !== usage.window && !reducedMotion())
          rollUsage(usageLabel, previous.percent, percent);
      }
      if (usageRoll === undefined) {
        usageLabel.textContent = ui`上下文 ${percent}%`;
        usageLabel.style.setProperty("--context-used", String(percent));
      }
      usageLabel.setAttribute("aria-label", usageLabel.title);
    }
    // The title row names where the conversation lives and what it is working on.
    const task = state.selected
      ? state.detail?.task || state.tasks.find((entry) => entry.taskId === state.selected)
      : null;
    const projectId = task?.projectId ?? (state.selected ? null : state.selectedProjectId);
    browserSessions?.paint(task);
    const project = projectId ? state.projects.find((entry) => entry.projectId === projectId) : null;
    $("#topbar-project").hidden = !project;
    $("[data-topbar-project-name]").textContent = project?.projectName ?? "";
    $("#topbar-project").title = project?.projectDirectory || project?.workspaceRoot || "";
    const requirement = state.selected ? requirementPanel.records()?.requirement : null;
    const chip = $("#topbar-requirement");
    chip.hidden = !requirement || requirementPanel.records()?.taskId !== state.selected;
    if (!chip.hidden) {
      chip.textContent = name === requirement.title ? ui("需求进度") : ui`需求 · ${requirement.title}`;
      chip.title = ui`查看需求进度：${requirement.title}`;
    }
  }
  let paneOpener;
  async function toggleOutputPane() {
    const opening = document.body.classList.contains("output-collapsed");
    const returnFocus = $("#agent-pane").contains(document.activeElement);
    if (opening) paneOpener = document.activeElement;
    const toggle = () => document.body.classList.toggle("output-collapsed");
    // When switching from files, the reader eases directly to the progress column.
    if ($(".app-layout").hasAttribute("data-reader")) toggle();
    // On a narrower window it is a drawer over the conversation, with its own motion.
    else if (window.matchMedia("(max-width: 1279px)").matches) animateLayout(toggle, { part: "pane" });
    else slidePane(toggle, "pane", $("#agent-pane"));
    requirementPanel.paintToggle();
    if (!document.body.classList.contains("output-collapsed")) {
      renderRightPanel();
      if (window.matchMedia("(max-width: 1279px)").matches)
        $("#agent-pane").querySelector("button:not(:disabled)")?.focus({ preventScroll: true });
    } else if (returnFocus)
      (paneOpener?.isConnected && paneOpener !== document.body ? paneOpener : $("#output-pane-toggle")).focus(
        { preventScroll: true }
      );
  }

  return {
    renderAll,
    renderEmpty,
    renderRightPanel,
    renderConversationList,
    paintTopbarContext,
    toggleOutputPane
  };
}

export function bindWorkShortcuts({
  $,
  beginNewConversation,
  openTaskSearch,
  toggleOutputPane,
  artifactDrawerOpen,
  openFiles,
  readerShortcut,
  closeArtifactDrawer
}) {
  const floatingPanelOpen = () =>
    window.matchMedia("(max-width: 1279px)").matches &&
    !document.body.classList.contains("output-collapsed") &&
    $("#agent-pane").getClientRects().length > 0;
  document.addEventListener("pointerdown", (event) => {
    if (
      floatingPanelOpen() &&
      !artifactDrawerOpen() &&
      !event.target.closest(
        '#agent-pane, #output-pane-toggle, #files-pane-toggle, #topbar-requirement, dialog[open], [role="dialog"], .modal-backdrop'
      )
    )
      void toggleOutputPane();
  });
  $("#new-conversation").addEventListener("click", beginNewConversation);
  $("#titlebar-new-session").addEventListener("click", () => beginNewConversation());
  function showProgress() {
    const opening = document.body.classList.contains("output-collapsed");
    if (opening) void toggleOutputPane();
    const focus = () => {
      if (!opening || floatingPanelOpen())
        $("#agent-pane").querySelector("button:not(:disabled), [tabindex]")?.focus({ preventScroll: true });
    };
    if (artifactDrawerOpen()) closeArtifactDrawer({ afterClose: focus });
    else if (!opening) focus();
  }
  $("#topbar-requirement").addEventListener("click", showProgress);
  $("#output-pane-toggle").addEventListener("click", () => {
    if (artifactDrawerOpen()) showProgress();
    else void toggleOutputPane();
  });
  $("#files-pane-toggle").addEventListener("click", () => {
    if (artifactDrawerOpen()) closeArtifactDrawer({ restoreFocus: true });
    else openFiles();
  });
  $("[data-panel-collapse]")?.addEventListener("click", () => void toggleOutputPane());
  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || !$("#settings-entry").hidden) return;
    const modifier = isPrimaryModifier(event);
    if (modifier && event.key.toLowerCase() === "p" && $("#task-search:not([hidden])")) {
      event.preventDefault();
      return;
    }
    if (event.isComposing || (!modifier && event.key !== "Escape") || visibleDialog()) return;
    if (modifier && event.key.toLowerCase() === "p") {
      event.preventDefault();
      openTaskSearch();
    }
    if (modifier && event.key.toLowerCase() === "k") {
      event.preventDefault();
      beginNewConversation();
    }
    if ($("#work-entry").hidden) return;
    if (artifactDrawerOpen()) {
      readerShortcut(event);
      return;
    }
    if (event.key === "Escape" && floatingPanelOpen()) {
      event.preventDefault();
      void toggleOutputPane();
    }
  });
}
