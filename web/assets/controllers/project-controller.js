import { deleteWithDirect } from "./direct-deletion.js";
import { countText } from "./session-attention.js";
import { ui } from "../ui/language.js";
import { sessionDate } from "../ui/time-format.js";
import { reconcileMarkup } from "../ui/reconcile.js";
import { icon } from "../ui/icons.js";
import { browserGroup, browserMark } from "../ui/browser-session.js";
import { createModal } from "../ui/modal.js";
import { createMotionGroup, playMotion, reducedMotion } from "../ui/motion.js";
import { mountProjectDirectory } from "./project-directory.js";
import { createMenu } from "../ui/menu.js";
import { escapeHtml as esc } from "../ui/html.js";
import { subagentModelIcon } from "./subagent-model.js";
import { dispatchAttributes, dispatchKey, subagentName, subagentTime } from "./subagent-view.js";
import { agentAvatar } from "../agent-names.js";
import { formatRunDuration } from "../run-overview.js";
import { selectedWindowProgress } from "../context-window-progress.js";

/** Project navigation, directory settings and creation do not mutate conversation drafts. */
export function createProjectController({
  state,
  $,
  api,
  storage,
  showToast,
  beginConversation,
  beginBrowserConversation,
  selectConversation,
  openDispatch,
  conversationTitle,
  openTaskMenu,
  quickTaskAction = () => {},
  onRendered = () => {},
  getNavigationIdentity,
  onSelectionChanged = () => {},
  isTaskVisible = () => true,
  isUnread = () => false,
  openAddProject,
  onUpdated = () => {},
  /** Clones running or failed, drawn after the projects (project-clones.js). */
  clones = { markup: () => "", bind: () => {} }
}) {
  /** Change commands carry an operation id; the fallback keeps partial handlers working. */
  const command = (path, options) => (api.command ? api.command(path, options) : api(path, options));
  let dialog,
    dialogEpoch = 0,
    saving = false;
  const localProjects = new Map(),
    localTasks = new Map(),
    projectLimits = new Map();
  const PROJECT_PAGE_SIZE = 5;
  const selectedKey = "formicand.selected-project.v1";
  const collapsedKey = "formicand.collapsed-projects.v1";
  const pinnedCollapsedKey = "formicand.collapsed-pinned.v1";
  const browserCollapsedKey = "formicand.collapsed-browser.v1";
  let browserCollapsed = false,
    browserLimit = 4;
  let pinnedCollapsed = false;
  try {
    state.selectedProjectId ||= storage?.getItem(selectedKey) || null;
    const remembered = JSON.parse(storage?.getItem(collapsedKey) || "null");
    if (Array.isArray(remembered))
      for (const id of remembered) if (typeof id === "string") state.collapsedProjects.add(id);
    pinnedCollapsed = storage?.getItem(pinnedCollapsedKey) === "1";
    browserCollapsed = storage?.getItem(browserCollapsedKey) === "1";
    // eslint-disable-next-line no-restricted-syntax -- the remembered selection and folds are optional; blocked storage just leaves the defaults
  } catch {
    /* optional persistence */
  }
  function rememberCollapsed() {
    try {
      storage?.setItem(collapsedKey, JSON.stringify([...state.collapsedProjects]));
      // eslint-disable-next-line no-restricted-syntax -- a full or blocked storage keeps the fold for this session only
    } catch {
      /* optional persistence */
    }
  }
  function setBrowserCollapsed(value) {
    browserCollapsed = value;
    try {
      storage?.setItem(browserCollapsedKey, browserCollapsed ? "1" : "0");
    } catch (error) {
      console.warn("Browser sidebar fold could not be saved", error);
    }
  }
  function rememberPinnedCollapsed() {
    try {
      storage?.setItem(pinnedCollapsedKey, pinnedCollapsed ? "1" : "0");
      // eslint-disable-next-line no-restricted-syntax -- a full or blocked storage keeps the fold for this session only
    } catch {
      /* optional persistence */
    }
  }
  // Below this width the sidebar is an icon rail, where every project shows
  // its tree only while open, so the project icon answers for its questions.
  const railWindow = window.matchMedia?.("(max-width: 1023px)") ?? { matches: false };
  // In the 640–1023 icon rail there is no text column for a standalone Pinned
  // section, so each project's hover tree keeps its pinned sessions reachable.
  const iconRail = window.matchMedia?.("(min-width: 640px) and (max-width: 1023px)") ?? { matches: false };
  const projects = () => state.projects || [];
  const rowKey = (task, agent) =>
    dispatchKey({
      taskId: task.taskId,
      runId: agent.runId || task.activeRunId,
      agentId: agent.agentId,
      callId: agent.callId
    });
  // Only Subagents still at work hang under their session. Finished ones stay
  // in the conversation and the progress panel; keeping them here made every
  // round add rows to the tree that never went away.
  const subagentsOf = (task) => {
    const current = state.subagent?.taskId === task.taskId ? state.subagent : undefined;
    const agents = (task.activity?.agents || []).filter(
      (agent) => agent.role === "subagent" && ["running", "waiting", "queued"].includes(agent.state)
    );
    // A selected history row can coexist with the current Run. Keep their
    // identities separate even when a Run reused a local identifier.
    if (current) {
      const key = dispatchKey(current);
      const index = agents.findIndex((agent) => rowKey(task, agent) === key);
      if (index < 0) agents.push(current);
      else if (current.state) agents[index] = { ...agents[index], ...current };
    }
    return agents;
  };
  // A paused conversation holds its Subagents too, and a queued one has not
  // started: both say so instead of counting.
  // The time is filled in by the clock after each render, so the markup stays
  // the same between polls.
  const subagentRow = (agent, task) => {
    const paused = task.status === "paused";
    const key = rowKey(task, agent);
    const current = state.subagent && dispatchKey(state.subagent) === key;
    const attrs = dispatchAttributes(task.taskId, agent.runId || task.activeRunId, agent);
    const content = `<span class="subagent-guide" aria-hidden="true"></span>${agentAvatar(agent.agentId, task.taskId)}<span class="subagent-name">${subagentName(agent)}</span>${subagentModelIcon(agent, 12)}${subagentTime(agent, paused)}`;
    const row = `class="subagent-row" data-view-key="${esc(key)}" data-state="${esc(agent.state || "loading")}"`;
    return attrs
      ? `<button ${row} ${attrs}${current ? ' aria-current="page"' : ""}>${content}</button>`
      : `<div ${row} data-agent="${esc(agent.agentId)}">${content}</div>`;
  };
  // The slot left of the title holds one state, a waiting question before
  // running work; a result not yet seen is a dot at the row's right end.
  const changingWindow = (task) =>
    task.taskId === state.selected && selectedWindowProgress(state)?.kind === "compacting";
  const taskLabel = (task) =>
    `${task.pendingQuestion ? `<span class="conversation-question" role="img" aria-label="${esc(ui("有待回答的问题"))}"></span>` : task.status === "running" || changingWindow(task) ? `<formicand-spinner class="conversation-activity" data-state="running" role="img" aria-label="${esc(ui("运行中"))}"></formicand-spinner>` : ""}<span class="conversation-item-title"><span class="conversation-title-text">${esc(conversationTitle(task))}</span></span>${isUnread(task.taskId) ? ui('<span class="conversation-unread" role="img" aria-label="未读"></span>') : ""}`;
  const taskRow = (task) => {
    const id = esc(task.taskId),
      agents = subagentsOf(task),
      expanded = agents.length > 0 && !state.collapsedSessions?.has(task.taskId),
      // With the personal Agent's conversation open, it is the one row shown as current.
      current = task.taskId === state.selected && !state.personalAgentOpen && !state.subagent;
    const disclosure = agents.length
      ? `<button class="conversation-toggle" type="button" data-session-toggle="${id}" aria-expanded="${expanded}" aria-label="${esc(expanded ? ui("收起子 Agent") : ui("展开子 Agent"))}">${icon(expanded ? "chevron-down" : "chevron-right")}</button>`
      : task.browserSession && !task.pendingQuestion && task.status !== "running" && !changingWindow(task)
        ? browserMark(task.browserSession.page)
        : '<span class="conversation-indent" aria-hidden="true"></span>';
    const subagents =
      expanded && agents.length
        ? `<div class="subagent-list" data-view-key="agents:${id}" aria-label="${esc(ui`${conversationTitle(task)}的子 Agent`)}">${agents.map((agent) => subagentRow(agent, task)).join("")}</div>`
        : "";
    const quick = task.browserSession
      ? `<button type="button" data-quick-action="menu" data-quick-task="${id}" aria-haspopup="menu" aria-label="${esc(ui("会话操作"))}" title="${esc(ui("会话操作"))}">${icon("more")}</button>`
      : `<button type="button" data-quick-action="pin" data-quick-task="${id}" aria-label="${esc(task.pinned ? ui("取消置顶") : ui("置顶"))}" title="${esc(task.pinned ? ui("取消置顶") : ui("置顶"))}">${icon("pin")}</button><button type="button" data-quick-action="archive" data-quick-task="${id}" aria-label="${esc(task.archived ? ui("取消归档") : ui("归档"))}" title="${esc(task.archived ? ui("取消归档") : ui("归档"))}">${icon("archive")}</button>`;
    return ui`<div data-view-key="row:${id}" class="conversation-row${task.archived ? " is-archived" : ""}">${disclosure}<button data-view-key="open:${id}" class="conversation-item ${current ? "active" : ""} ${isUnread(task.taskId) ? "is-unread" : ""}" data-task="${id}" data-status="${esc(task.status || "created")}" title="${esc(conversationTitle(task))}" aria-haspopup="menu" aria-keyshortcuts="Shift+F10" ${current ? 'aria-current="page"' : ""}>${taskLabel(task)}</button>${!task.pinned && !isUnread(task.taskId) && task.updatedAt ? `<time class="session-date" datetime="${esc(task.updatedAt)}">${esc(sessionDate(task.updatedAt))}</time>` : ""}${task.pinned ? `<span class="conversation-pin" role="img" aria-label="${esc(ui("已置顶"))}">${icon("pin")}</span>` : ""}<span class="conversation-quick">${quick}</span></div>${subagents}`;
  };
  // An archived conversation stays listed while it is open, so its row menu
  // can restore it; it leaves the list once another conversation is selected.
  const visibleTask = (task) => (!task.archived || task.taskId === state.selected) && isTaskVisible(task);
  const find = (id) => projects().find((project) => project.projectId === id);
  const projectForTask = (task) =>
    find(task?.projectId) ||
    projects().find((project) => project.tasks?.some((entry) => entry.taskId === task?.taskId));
  const current = () =>
    state.tasks.find((task) => task.taskId === state.selected)?.temporaryWorkspaceRoot ||
    (state.selectedProjectId === null && state.composingNew)
      ? undefined
      : find(state.selectedProjectId) ||
        projectForTask(state.tasks.find((task) => task.taskId === state.selected)) ||
        projects()[0];
  function select(id, { automatic = false } = {}) {
    const project = find(id);
    if (!project) return;
    state.selectedProjectId = project.projectId;
    try {
      storage?.setItem(selectedKey, project.projectId);
      // eslint-disable-next-line no-restricted-syntax -- remembering the selection is optional; blocked or full storage must not fail the selection itself
    } catch {
      /* navigation still works */
    }
    if (automatic) onSelectionChanged(project);
    return project;
  }
  /** The conversation rows on screen, by Task id. */
  const rowsById = (root) =>
    new Map(
      [...root.querySelectorAll(".conversation-row")]
        .map((row) => [row.querySelector(".conversation-item[data-task]")?.dataset.task, row])
        .filter(([id]) => id)
    );

  const foldAnimations = new Map();
  const closingFolds = new Set();
  let switchingCatalog = false;
  const directoryMotions = createMotionGroup();

  /** Read a live fold before canceling, including a reversal partway through. */
  function captureFold(key, element) {
    if (typeof element?.animate !== "function" || reducedMotion() || iconRail.matches) return null;
    const fromHeight = element.offsetHeight;
    const style = getComputedStyle(element);
    const start = fromHeight
      ? { transform: style.transform, opacity: Number(style.opacity) }
      : { transform: "translateY(-6px)", opacity: 0 };
    const section = element.closest(".pinned-section, .browser-section") || element.parentElement;
    const following = new Map();
    for (let next = section.nextElementSibling; next; next = next.nextElementSibling) {
      const box = next.getBoundingClientRect();
      // Include rows about to enter the viewport, but don't walk the rest of a long list.
      if (box.top > window.innerHeight + fromHeight) break;
      if (box.height) following.set(next, box.top);
    }
    foldAnimations.get(key)?.cancel();
    foldAnimations.delete(key);
    return { key, fromHeight, start, following };
  }

  /** Lay out the destination once. Let rows fade past the heading without stretching the text. */
  function playFold({ key, fromHeight, start, following, collapsed, findTarget, folder }) {
    if (reducedMotion() || iconRail.matches) {
      if (closingFolds.delete(key)) render({ skipRowAnimation: true });
      return;
    }
    const target = findTarget?.();
    if (!target || (collapsed ? !fromHeight : !target.offsetHeight)) {
      if (closingFolds.delete(key)) render({ skipRowAnimation: true });
      return;
    }
    if (collapsed) {
      // Keep the outgoing rows visible without reserving space for them.
      target.style.display = "flex";
      target.style.marginBottom = `-${fromHeight}px`;
      target.inert = true;
    }
    const shifts = [...following].map(([node, top]) => [node, top - node.getBoundingClientRect().top]);
    const motions = createMotionGroup();
    const end = collapsed ? { transform: "translateY(-6px)", opacity: 0 } : { transform: "none", opacity: 1 };
    // Clear the space before the next heading passes, in either direction.
    const frames = [start, end];
    if (shifts.length) {
      frames.splice(1, 0, collapsed ? { ...end, offset: 0.55 } : { ...start, offset: 0.75 });
    }
    const list = motions.play(target, "fold", { frames });
    if (folder) motions.play(folder, collapsed ? "folderClose" : "folderOpen");
    for (const [node, dy] of shifts) {
      if (Math.abs(dy) < 1) continue;
      const shift = { transform: `translateY(${dy}px)` };
      motions.play(node, "fold", {
        frames: [shift, { ...shift, offset: collapsed ? 0.45 : 0 }, { transform: "none" }]
      });
    }
    foldAnimations.set(key, motions);
    const clear = () => {
      if (foldAnimations.get(key) !== motions) return;
      foldAnimations.delete(key);
      if (!collapsed) return;
      target.style.removeProperty("display");
      target.style.removeProperty("margin-bottom");
      target.inert = false;
      if (closingFolds.delete(key)) render({ skipRowAnimation: true });
    };
    list.finished.then(clear, clear);
  }
  /**
   * A conversation that joins the list grows into place and one that leaves
   * (archived, deleted) shrinks away, as a still copy of its row, instead of
   * the rows below jumping. Only a change of one or two rows moves: switching
   * projects or filters swaps many rows at once and stays instant, and so do
   * the rows of a list in `folded`, which held none until it unfolded.
   */
  function animateRowChanges(root, before, folded) {
    // The first rendering lays the list out; nothing joins or leaves it.
    if (!before || reducedMotion()) return;
    const after = rowsById(root);
    const added = [...after].filter(([id, row]) => !before.has(id) && !folded.has(row.parentElement));
    const removed = [...before.keys()].filter((id) => !after.has(id));
    if (!added.length && !removed.length) return;
    if (added.length + removed.length > 2) return;
    const resize = (row, open) => {
      const height = `${row.getBoundingClientRect().height}px`;
      row.style.overflow = "hidden";
      const frames = [
        { height: "0px", opacity: 0 },
        { height, opacity: 1 }
      ];
      const animation = playMotion(row, "fold", { frames: open ? frames : frames.reverse() });
      return animation.finished.then(() => row.style.removeProperty("overflow"));
    };
    for (const [, row] of added) resize(row, true);
    for (const id of removed) {
      const { row: old, previousId, projectId } = before.get(id);
      const anchor = previousId ? after.get(previousId) : undefined;
      const list = anchor
        ? undefined
        : root.querySelector(`[data-project="${CSS.escape(projectId ?? "")}"] .project-rail-head`);
      if (!anchor && !list) continue;
      // The copy is inert and carries no Task id, so nothing can select it.
      const ghost = old.cloneNode(true);
      ghost.removeAttribute("data-view-key");
      ghost.setAttribute("aria-hidden", "true");
      ghost.inert = true;
      ghost.classList.add("is-leaving");
      for (const node of ghost.querySelectorAll("[data-task], .active")) {
        node.removeAttribute("data-task");
        node.classList.remove("active");
      }
      (anchor ?? list).after(ghost);
      resize(ghost, false).then(() => ghost.remove());
    }
  }

  const byRecent = (a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || "");

  // Running Subagents count their own time between renders.
  let clockTimer;
  function syncClocks(roots) {
    const tick = () => {
      const clocks = roots.flatMap((scope) =>
        scope ? [...scope.querySelectorAll("[data-live-since]")] : []
      );
      for (const clock of clocks)
        clock.textContent = formatRunDuration(Date.now() - Number(clock.dataset.liveSince));
      if (!clocks.length) {
        clearInterval(clockTimer);
        clockTimer = undefined;
      }
      return clocks.length > 0;
    };
    if (tick()) clockTimer ??= setInterval(tick, 1000);
  }

  const boundTrees = new WeakSet();
  function bindTree(scope, root, pinnedRoot) {
    if (!scope || boundTrees.has(scope)) return;
    boundTrees.add(scope);
    const on = (eventName, selector, handler) =>
      scope.addEventListener(eventName, (event) => {
        const node = event.target.closest?.(selector);
        if (node && scope.contains(node)) handler(node, event);
      });
    on("click", "[data-session-toggle]", (node) => {
      const id = node.dataset.sessionToggle;
      if (state.collapsedSessions?.has(id)) state.collapsedSessions.delete(id);
      else state.collapsedSessions?.add(id);
      render();
    });
    on("click", "[data-dispatch-task]", (node) => {
      if (iconRail.matches) node.closest(".project-group")?.classList.add("rail-dismissed");
      openDispatch?.(node);
    });
    on("click", ".conversation-item[data-task]", (node) => {
      const task = state.tasks.find((entry) => entry.taskId === node.dataset.task);
      const project = projectForTask(task);
      if (project) select(project.projectId);
      selectConversation(node.dataset.task);
      if (iconRail.matches) {
        node.closest(".project-group")?.classList.add("rail-dismissed");
        $("#composer-input").focus({ preventScroll: true });
      }
    });
    on("contextmenu", ".conversation-item[data-task]", (node, event) => {
      event.preventDefault();
      openTaskMenu(node, node.dataset.task, { at: { x: event.clientX, y: event.clientY } });
    });
    on("keydown", ".conversation-item[data-task]", (node, event) => {
      if ((event.key === "F10" && event.shiftKey) || event.key === "ContextMenu") {
        event.preventDefault();
        openTaskMenu(node, node.dataset.task);
      }
    });
    on("click", "[data-quick-action]", (node, event) => {
      event.stopPropagation();
      if (node.dataset.quickAction === "menu")
        return openTaskMenu(
          node.closest(".conversation-row").querySelector(".conversation-item"),
          node.dataset.quickTask
        );
      quickTaskAction(node.dataset.quickAction, node.dataset.quickTask);
    });
    if (scope === pinnedRoot) {
      on("click", "[data-pinned-toggle]", () => {
        const snapshot = captureFold("pinned", pinnedRoot.querySelector(".pinned-list"));
        pinnedCollapsed = !pinnedCollapsed;
        rememberPinnedCollapsed();
        if (pinnedCollapsed && snapshot) closingFolds.add("pinned");
        else closingFolds.delete("pinned");
        render({
          fold: snapshot && {
            ...snapshot,
            collapsed: pinnedCollapsed,
            findTarget: () => pinnedRoot.querySelector(".pinned-list")
          }
        });
      });
      return;
    }
    const browserList = () => scope.querySelector(".browser-group > .conversation-list");
    on("click", "[data-browser-toggle]", () => {
      if (iconRail.matches) return;
      const snapshot = captureFold("browser", browserList());
      setBrowserCollapsed(!browserCollapsed);
      if (browserCollapsed && snapshot) closingFolds.add("browser");
      else closingFolds.delete("browser");
      render({ fold: snapshot && { ...snapshot, collapsed: browserCollapsed, findTarget: browserList } });
    });
    on("click", "[data-browser-more]", () => {
      const snapshot = captureFold("browser", browserList());
      browserLimit += PROJECT_PAGE_SIZE;
      render({ fold: snapshot && { ...snapshot, collapsed: false, findTarget: browserList } });
    });
    on("click", "[data-browser-new]", () => {
      const task = state.tasks.find(
        (item) => item.browserSession && item.temporaryWorkspaceRoot && !item.archived
      );
      if (task) beginBrowserConversation?.(task);
    });
    const listFor = (id) => () =>
      root.querySelector(`[data-project="${CSS.escape(id)}"] > .conversation-list`);
    on("click", "[data-project-more]", (node) => {
      const id = node.dataset.projectMore;
      const findTarget = listFor(id);
      const snapshot = captureFold(`project:${id}`, findTarget());
      projectLimits.set(id, (projectLimits.get(id) ?? PROJECT_PAGE_SIZE) + PROJECT_PAGE_SIZE);
      render({ fold: snapshot && { ...snapshot, collapsed: false, findTarget } });
    });
    on("click", "[data-project-create], [data-rail-create]", (node) =>
      beginConversation(node.dataset.projectCreate ?? node.dataset.railCreate)
    );
    on("click", "[data-project-settings], [data-rail-settings]", (node) =>
      openProjectMenu(node, node.dataset.projectSettings ?? node.dataset.railSettings)
    );
    const showProjectMenu = (node, event) => {
      event.preventDefault();
      const group = node.closest(".project-group");
      const trigger =
        node.closest(".project-rail-head")?.querySelector("[data-rail-settings]") ??
        group.querySelector("[data-project-settings]");
      openProjectMenu(trigger, group.dataset.project, node);
    };
    on(
      "contextmenu",
      "[data-project] > .project-heading, [data-project] .project-rail-head",
      showProjectMenu
    );
    on("keydown", "[data-project-id], [data-rail-settings]", (node, event) => {
      if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))
        showProjectMenu(node, event);
    });
    on("click", "[data-project-id]", (node) => {
      const id = node.dataset.projectId;
      select(id);
      if (!state.selected) beginConversation(id);
      const key = `project:${id}`;
      const findTarget = listFor(id);
      const snapshot = captureFold(key, findTarget());
      if (state.collapsedProjects.has(id)) state.collapsedProjects.delete(id);
      else state.collapsedProjects.add(id);
      rememberCollapsed();
      const collapsed = state.collapsedProjects.has(id);
      if (collapsed && snapshot) closingFolds.add(key);
      else closingFolds.delete(key);
      render({
        fold: snapshot && {
          ...snapshot,
          collapsed,
          findTarget,
          folder: node.querySelector(".project-folder")
        }
      });
    });
  }

  function render({ fold, skipRowAnimation = false } = {}) {
    const root = $("#project-list");
    const pinnedRoot = $("#pinned-section");
    const browserRoot = $("#browser-section");
    const scrollHost = $("[data-sidebar-scroll]") || root;
    const focused = scrollHost.contains(document.activeElement) ? document.activeElement : null;
    const focusTask = focused?.dataset.task,
      focusQuick = focused?.dataset.quickTask
        ? [focused.dataset.quickTask, focused.dataset.quickAction]
        : null,
      focusToggle = focused?.dataset.sessionToggle,
      focusMore = focused?.dataset.projectMore,
      focusPinnedToggle = focused?.hasAttribute?.("data-pinned-toggle") ?? false;
    const focusProject = focused?.closest?.("[data-project]")?.dataset.project;
    const focusAction = focused?.hasAttribute?.("data-project-create")
      ? "[data-project-create]"
      : focused?.hasAttribute?.("data-project-settings")
        ? "[data-project-settings]"
        : ".project-row";
    const scrollTop = scrollHost.scrollTop;
    $("#conversation-count").textContent = state.tasks.filter(visibleTask).length;
    const selected = current();
    if (selected && !find(state.selectedProjectId)) select(selected.projectId, { automatic: true });

    const separatePinned = !iconRail.matches;
    const pinned = separatePinned
      ? state.tasks.filter((task) => task.pinned && visibleTask(task)).sort(byRecent)
      : [];
    const unseenMark = (unseen) =>
      `role="img" aria-label="${esc(unseen === 1 ? ui("1 个会话有新结果") : ui`${unseen} 个会话有新结果`)}">${countText(unseen, 99)}`;
    // Folded, 置顶 counts its unseen sessions the way a folded project does.
    const pinnedUnseen = pinnedCollapsed ? pinned.filter((task) => isUnread(task.taskId)).length : 0;
    const pinnedMarkup = pinned.length
      ? `<button class="pinned-heading" type="button" data-pinned-toggle aria-expanded="${!pinnedCollapsed}"><span>${esc(ui("置顶"))}</span><span class="pinned-chevron" aria-hidden="true">${icon(pinnedCollapsed ? "chevron-right" : "chevron-down")}</span>${pinnedUnseen ? `<span class="pinned-unseen" ${unseenMark(pinnedUnseen)}</span>` : ""}</button><div class="pinned-list">${!pinnedCollapsed || closingFolds.has("pinned") ? pinned.map(taskRow).join("") : ""}</div>`
      : "";

    const temporary = state.tasks
      .filter((task) => task.temporaryWorkspaceRoot && (!separatePinned || !task.pinned) && visibleTask(task))
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || byRecent(a, b));
    const browsers = temporary.filter((task) => task.browserSession);
    const selectedBrowser = browsers.findIndex((task) => task.taskId === state.selected);
    browserLimit = Math.max(browserLimit, selectedBrowser + 1);
    const unread = browsers.filter((task) => isUnread(task.taskId)).length;
    const group = browserGroup({
      tasks: browsers,
      collapsed: browserCollapsed,
      limit: browserLimit,
      row: taskRow,
      unseen: unread ? unseenMark(unread) : "",
      rail: iconRail.matches,
      keepRows: closingFolds.has("browser")
    });
    const browserMarkup = iconRail.matches ? "" : group;
    const loose = temporary.filter((task) => !task.browserSession);
    const temporaryRows = loose.map(taskRow).join("");
    const hasQuestion = loose.some((task) => task.pendingQuestion);
    const temporaryMarkup = !loose.length
      ? ""
      : iconRail.matches
        ? ui`<section class="temporary-conversations project-group">
          <div class="project-heading"><button type="button" class="project-row" aria-label="临时会话" title="临时会话">
            ${icon("history")}${hasQuestion ? ui('<span class="project-question" role="img" aria-label="有待回答的问题"></span>') : ""}
          </button></div>
          <div class="conversation-list"><div class="editor-empty-label">临时会话</div>${temporaryRows}</div>
        </section>`
        : ui`<section class="temporary-conversations"><div class="editor-empty-label">临时会话</div>${temporaryRows}</section>`;
    const cloneMarkup = clones.markup();
    const markup =
      (iconRail.matches || !browserRoot ? group : "") +
      temporaryMarkup +
      (projects()
        .map((project) => {
          const id = project.projectId,
            allVisible = (project.tasks || []).filter(visibleTask),
            projectTasks = (
              separatePinned ? allVisible.filter((task) => !task.pinned) : [...allVisible]
            ).sort(
              (a, b) =>
                (separatePinned ? 0 : Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))) || byRecent(a, b)
            ),
            collapsed = state.collapsedProjects.has(id);
          let limit = projectLimits.get(id) ?? PROJECT_PAGE_SIZE;
          const selectedIndex = state.selected
            ? projectTasks.findIndex((task) => task.taskId === state.selected)
            : -1;
          if (selectedIndex >= limit) {
            limit = Math.ceil((selectedIndex + 1) / PROJECT_PAGE_SIZE) * PROJECT_PAGE_SIZE;
            projectLimits.set(id, limit);
          }
          const showRows = !collapsed || iconRail.matches || closingFolds.has(`project:${id}`);
          const shown = showRows ? projectTasks.slice(0, limit) : [];
          const remaining = showRows ? projectTasks.length - shown.length : 0;
          const moreButton =
            remaining > 0
              ? `<button class="project-more" type="button" data-project-more="${esc(id)}" aria-label="${esc(ui("展开剩余会话"))}" title="${esc(ui`还有 ${remaining} 个会话`)}">${esc(ui("展开剩余"))}</button>`
              : "";
          const listBody = showRows
            ? shown.map(taskRow).join("") + moreButton ||
              (allVisible.length ? "" : ui('<div class="project-empty" data-project-empty>还没有对话</div>'))
            : "";
          const question =
            (collapsed || railWindow.matches) && projectTasks.some((task) => task.pendingQuestion);
          // Shown on a folded project, a rail icon or a list beside the
          // collapsed rail (work-sidebar.css); it takes the place of the others.
          const unseen = projectTasks.filter((task) => !task.archived && isUnread(task.taskId)).length;
          const marks = unseen
            ? `<span class="project-unseen" ${unseenMark(unseen)}</span>`
            : `${question ? `<span class="project-question" role="img" aria-label="${esc(ui("有待回答的问题"))}"></span>` : ""}${collapsed && projectTasks.length ? `<span class="project-count">${projectTasks.length}</span>` : ""}`;
          return ui`<section data-view-key="project:${esc(id)}" class="project-group ${collapsed ? "collapsed" : ""} ${state.selectedProjectId === id ? "is-selected" : ""}" data-project="${esc(id)}">
        <div class="project-heading"><button class="project-row" type="button" data-project-id="${esc(id)}" aria-expanded="${!collapsed}" title="${esc(project.projectDirectory || project.workspaceRoot || "")}"><span class="project-disclosure" aria-hidden="true"><span class="project-folder">${icon(collapsed ? "folder" : "folder-open")}</span></span><span class="project-name">${esc(project.projectName)}</span>${marks}</button><button class="project-settings" type="button" data-project-settings="${esc(id)}" aria-haspopup="menu" aria-expanded="false" aria-label="项目操作：${esc(project.projectName)}" title="项目操作">${icon("more")}</button><button class="project-create" type="button" data-project-create="${esc(id)}" aria-label="在 ${esc(project.projectName)} 中新建会话" title="在此项目新建会话">${icon("plus")}</button></div>
        <div class="conversation-list" aria-label="${esc(project.projectName)}中的对话">${showRows ? `<div class="project-rail-head"><span class="project-rail-name">${esc(project.projectName)}</span><button class="project-rail-action" type="button" data-rail-settings="${esc(id)}" aria-haspopup="menu" aria-expanded="false" aria-label="${esc(ui("项目操作"))}" title="${esc(ui("项目操作"))}">${icon("more")}</button><button class="project-rail-action" type="button" data-rail-create="${esc(id)}" aria-label="${esc(ui("新建会话"))}" title="${esc(ui("在此项目新建会话"))}">${icon("plus")}</button></div>${listBody}` : ""}</div></section>`;
        })
        .join("") ||
        (temporary.length || cloneMarkup || !state.projectsLoaded
          ? ""
          : ui('<div class="sidebar-empty-state">还没有项目</div>'))) +
      cloneMarkup;

    const rootChanged = root.conversationMarkup !== markup;
    const pinnedChanged = Boolean(pinnedRoot && pinnedRoot.pinnedMarkup !== pinnedMarkup);
    const browserChanged = Boolean(browserRoot && browserRoot.browserMarkup !== browserMarkup);
    const showCatalog = switchingCatalog && state.projectsLoaded;
    if (!rootChanged && !pinnedChanged && !browserChanged && !showCatalog) {
      if (!clockTimer && state.subagent?.state === "running")
        syncClocks([root, pinnedRoot, browserRoot, $("#dispatch-title")]);
      return;
    }
    const rowsBefore =
      fold || skipRowAnimation || switchingCatalog || root.conversationMarkup === undefined
        ? undefined
        : new Map(
            [...rowsById(scrollHost)].map(([id, row]) => [
              id,
              {
                row,
                previousId: row.previousElementSibling?.querySelector(".conversation-item[data-task]")
                  ?.dataset.task,
                projectId: row.closest("[data-project]")?.dataset.project
              }
            ])
          );
    const foldedBefore = new Set(
      [...scrollHost.querySelectorAll(".conversation-list, .pinned-list")].filter(
        (list) => !list.childElementCount
      )
    );
    if (pinnedChanged) {
      pinnedRoot.pinnedMarkup = pinnedMarkup;
      pinnedRoot.hidden = !pinned.length;
      pinnedRoot.classList.toggle("collapsed", pinnedCollapsed);
      reconcileMarkup(pinnedRoot, pinnedMarkup);
    }
    if (browserChanged) {
      browserRoot.browserMarkup = browserMarkup;
      browserRoot.hidden = !browserMarkup;
      reconcileMarkup(browserRoot, browserMarkup);
    }
    if (rootChanged) {
      root.conversationMarkup = markup;
      reconcileMarkup(root, markup);
    }
    if (fold) playFold(fold);
    syncClocks([root, pinnedRoot, browserRoot, $("#dispatch-title")]);
    scrollHost.scrollTop = scrollTop;
    if (showCatalog) {
      switchingCatalog = false;
      for (const section of [pinnedRoot, browserRoot, root]) {
        if (!section || section.hidden) continue;
        directoryMotions.play(section, iconRail.matches ? "fade" : "directory");
      }
    } else if (!fold && !skipRowAnimation) animateRowChanges(scrollHost, rowsBefore, foldedBefore);

    bindTree(root, root, pinnedRoot);
    bindTree(pinnedRoot, root, pinnedRoot);
    bindTree(browserRoot, root, pinnedRoot);
    clones.bind(root);
    // The icon rail's fixed hover panel follows its project heading.
    if (!root.dataset.railPinned) {
      root.dataset.railPinned = "1";
      const pin = (event) => {
        if (!iconRail.matches) return;
        const group = event.target.closest?.(".project-group");
        if (event.type === "focusin") group?.classList.remove("rail-dismissed");
        const heading = group?.querySelector(".project-heading");
        if (heading)
          group.style.setProperty(
            "--rail-flyout-top",
            `${Math.round(Math.max(4, Math.min(heading.getBoundingClientRect().top, innerHeight - group.querySelector(".conversation-list").offsetHeight - 8)))}px`
          );
      };
      root.addEventListener("pointerout", (event) => {
        const group = event.target.closest?.(".project-group");
        if (group && !group.contains(event.relatedTarget)) group.classList.remove("rail-dismissed");
      });
      root.addEventListener("pointerover", pin);
      root.addEventListener("focusin", pin);
      // A question dot belongs to the folded project in the rail and to the
      // session in a wide tree, so crossing the breakpoint re-renders the rows.
      railWindow.addEventListener?.("change", () => render());
      iconRail.addEventListener?.("change", () => render());
    }
    onRendered();
    const focusSelector = focusPinnedToggle
      ? "[data-pinned-toggle]"
      : focusMore
        ? `[data-project-more="${CSS.escape(focusMore)}"]`
        : focusQuick
          ? `[data-quick-task="${CSS.escape(focusQuick[0])}"][data-quick-action="${focusQuick[1]}"]`
          : focusToggle
            ? `[data-session-toggle="${CSS.escape(focusToggle)}"]`
            : focusTask
              ? `[data-task="${CSS.escape(focusTask)}"]`
              : focusProject
                ? `[data-project="${CSS.escape(focusProject)}"] ${focusAction}`
                : null;
    if (focusSelector) scrollHost.querySelector(focusSelector)?.focus({ preventScroll: true });
  }
  function upsert(project) {
    const previous = find(project.projectId);
    const merged = { ...previous, ...project, tasks: previous?.tasks || [] };
    if (previous)
      state.projects = projects().map((entry) => (entry.projectId === project.projectId ? merged : entry));
    else state.projects = [...projects(), merged];
    localProjects.set(project.projectId, project);
  }
  function openSettings(id) {
    if (saving) return;
    const project = find(id);
    let panel = $("#project-modal");
    if (!panel) {
      panel = document.createElement("div");
      panel.id = "project-modal";
      panel.className = "modal-backdrop app-dialog-backdrop";
      panel.hidden = true;
      panel.innerHTML = ui`<section class="modal-card app-dialog project-dialog" role="dialog" aria-modal="true" aria-labelledby="project-dialog-title"><header class="dialog-head"><span class="dialog-mark">${icon("folder")}</span><h2 id="project-dialog-title"></h2></header><form id="project-form"><div class="project-dialog-fields"><label for="project-name">项目名称</label><input id="project-name" required maxlength="120" autocomplete="off"><label for="project-directory">工作文件夹</label><div class="project-directory-field"><input id="project-directory" required placeholder="选择已有文件夹或输入绝对路径" autocomplete="off"><button class="app-button is-secondary" data-local-only id="project-directory-choose" type="button" aria-label="选择文件夹">${icon("folder")}</button></div></div><p class="dialog-error project-dialog-error" id="project-error" role="alert" hidden></p><div class="modal-actions dialog-actions"><button class="app-button is-secondary" id="project-cancel" type="button">取消</button><button class="app-button is-primary" id="project-submit" type="submit"></button></div></form></section>`;
      document.body.appendChild(panel);
      dialog = createModal(panel, $("#project-cancel"), {
        onClose: () => {
          dialogEpoch++;
        }
      });
    }
    const epoch = ++dialogEpoch,
      identity = getNavigationIdentity();
    for (const node of panel.querySelectorAll("input,button")) node.disabled = false;
    $("#project-dialog-title").textContent = project ? ui("项目设置") : ui("新建项目");
    $("#project-name").value = project?.projectName || "";
    $("#project-directory").value = project?.projectDirectory || project?.workspaceRoot || "";
    $("#project-submit").textContent = project ? ui("保存") : ui("创建");
    $("#project-error").hidden = true;
    const error = (message) => {
      $("#project-error").textContent = message;
      $("#project-error").hidden = false;
    };
    $("#project-directory-choose").onclick = async () => {
      const button = $("#project-directory-choose");
      button.disabled = true;
      try {
        const selected = await window.formicandDesktop.chooseProject();
        if (epoch !== dialogEpoch || panel.hidden || !selected) return;
        $("#project-directory").value = selected;
      } catch (failure) {
        if (epoch === dialogEpoch) error(failure.message);
      } finally {
        if (epoch === dialogEpoch) button.disabled = false;
      }
    };
    $("#project-form").onsubmit = async (event) => {
      event.preventDefault();
      if (saving) return;
      const projectName = $("#project-name").value.trim(),
        projectDirectory = $("#project-directory").value.trim();
      if (!projectName || !projectDirectory) {
        error(ui("请填写项目名称并选择工作文件夹"));
        return;
      }
      saving = true;
      for (const node of panel.querySelectorAll("input,button")) node.disabled = true;
      try {
        const result = await command(
          project ? `/api/projects/${encodeURIComponent(project.projectId)}` : "/api/projects",
          {
            method: project ? "PATCH" : "POST",
            body: { projectName, projectDirectory }
          }
        );
        upsert(result.project);
        const foreground = epoch === dialogEpoch && getNavigationIdentity() === identity;
        if (epoch === dialogEpoch) dialog.close();
        if (foreground && !project) {
          select(result.project.projectId);
          state.collapsedProjects.delete(result.project.projectId);
          beginConversation(result.project.projectId);
        }
        render();
        onUpdated(result.project);
      } catch (failure) {
        if (epoch === dialogEpoch) error(failure.message);
        else showToast(failure.message);
      } finally {
        saving = false;
        for (const node of panel.querySelectorAll("input,button")) node.disabled = false;
      }
    };
    dialog.open();
    $("#project-name").focus();
  }
  // These entry points share one menu and never select or unfold a project.
  let projectMenu, menuPanel, menuProjectId;
  function openProjectMenu(trigger, id, anchor = trigger) {
    if (!menuPanel) {
      menuPanel = document.createElement("div");
      menuPanel.className = "session-menu conversation-context-menu project-menu";
      menuPanel.setAttribute("role", "menu");
      menuPanel.hidden = true;
      menuPanel.innerHTML = ui`<div class="session-menu-main"><div class="project-directory"></div><button type="button" role="menuitem" data-project-action="rename">${icon("pencil")}<span data-menu-label>重命名项目</span></button><button type="button" role="menuitem" data-project-action="archive">${icon("archive")}<span data-menu-label>归档项目</span></button><div class="session-menu-separator" role="separator"></div><button type="button" role="menuitem" data-project-action="delete" class="is-danger">${icon("trash")}<span data-menu-label>删除项目</span></button></div>`;
      document.body.append(menuPanel);
      projectMenu = createMenu(trigger, menuPanel, { toggleOnClick: false, closeOnSelect: false });
      document.addEventListener(
        "scroll",
        (event) => {
          if (
            !menuPanel.hidden &&
            event.target.contains?.(
              document.querySelector(
                '[data-project-settings][aria-expanded="true"], [data-rail-settings][aria-expanded="true"]'
              )
            )
          )
            projectMenu.close();
        },
        { capture: true, passive: true }
      );
      menuPanel.addEventListener("click", (event) => {
        const action = event.target.closest("[data-project-action]")?.dataset.projectAction;
        const project = find(menuProjectId);
        if (!action || !project) return;
        projectMenu.close(true);
        if (action === "rename") renameProject(project);
        else if (action === "archive") confirmArchive(project);
        else confirmDelete(project);
      });
    }
    if (!menuPanel.hidden && menuProjectId === id) return projectMenu.close(true);
    projectMenu.close();
    menuProjectId = id;
    const project = find(id);
    if (!project) return;
    menuPanel.setAttribute("aria-label", ui`项目操作：${project.projectName}`);
    projectMenu.setTrigger(trigger);
    const position = () => {
      const rect = anchor.getBoundingClientRect();
      const { width, height } = menuPanel.getBoundingClientRect();
      menuPanel.style.left = `${Math.max(8, Math.min(rect.right - width, innerWidth - width - 8))}px`;
      menuPanel.style.top = `${Math.max(8, Math.min(rect.bottom + 4, innerHeight - height - 8))}px`;
    };
    mountProjectDirectory(menuPanel, project, () => projectMenu.close(), position);
    projectMenu.open();
    position();
  }

  /**
   * A small dialog: title, body, then a cancel and a primary action. `ready`,
   * when given, keeps the action disabled until the form satisfies it.
   */
  function projectDialog({ title, body, action, danger = false, submit, ready }) {
    const panel = document.createElement("div");
    panel.className = "modal-backdrop app-dialog-backdrop";
    panel.hidden = true;
    panel.innerHTML = `<section class="modal-card app-dialog" role="dialog" aria-modal="true" aria-labelledby="project-action-title"><header class="dialog-head"><span class="dialog-mark">${icon(danger ? "trash" : "folder")}</span><h2 id="project-action-title">${esc(title)}</h2></header><form novalidate>${body}<p class="dialog-error" role="alert" hidden></p><div class="dialog-actions"><button class="app-button is-secondary" type="button" data-close>${esc(ui("取消"))}</button><button class="app-button ${danger ? "is-danger" : "is-primary"}" type="submit">${esc(action)}</button></div></form></section>`;
    document.body.append(panel);
    const modal = createModal(panel, panel.querySelector("[data-close]"), { onClose: () => panel.remove() });
    const error = panel.querySelector("[role=alert]");
    const button = panel.querySelector("[type=submit]");
    let busy = false;
    const settle = () => {
      if (ready && !busy) button.disabled = !ready(panel);
    };
    settle();
    panel.querySelector("form").addEventListener("input", settle);
    panel.querySelector("form").addEventListener("submit", async (event) => {
      event.preventDefault();
      if (button.disabled) return;
      busy = true;
      error.hidden = true;
      button.disabled = true;
      button.setAttribute("aria-busy", "true");
      try {
        if ((await submit(panel)) !== false) modal.close();
      } catch (failure) {
        if (panel.isConnected) {
          error.textContent = failure.message;
          error.hidden = false;
        } else showToast(failure.message);
      } finally {
        busy = false;
        button.disabled = false;
        button.removeAttribute("aria-busy");
        settle();
      }
    });
    modal.open();
    return panel;
  }

  function renameProject(project) {
    const panel = projectDialog({
      title: ui("重命名项目"),
      body: `<label class="dialog-field">${esc(ui("项目名称"))}<input name="projectName" maxlength="120" required autocomplete="off" value="${esc(project.projectName)}"></label>`,
      action: ui("保存"),
      async submit(dialogPanel) {
        const projectName = dialogPanel.querySelector("input").value.trim();
        if (!projectName) throw new Error(ui("请填写项目名称"));
        if (projectName === project.projectName) return;
        const result = await command(`/api/projects/${encodeURIComponent(project.projectId)}`, {
          method: "PATCH",
          body: { projectName }
        });
        upsert(result.project);
        render();
        onUpdated(result.project);
      }
    });
    panel.querySelector("input").select();
  }

  /** The project left this backend's list: forget it and its conversations here too. */
  function forgetProject(project) {
    const removedTasks = new Set((project.tasks || []).map((task) => task.taskId));
    state.projects = projects().filter((entry) => entry.projectId !== project.projectId);
    state.tasks = state.tasks.filter(
      (task) => task.projectId !== project.projectId && !removedTasks.has(task.taskId)
    );
    localProjects.delete(project.projectId);
    projectLimits.delete(project.projectId);
    state.collapsedProjects.delete(project.projectId);
    if (state.selectedProjectId === project.projectId) state.selectedProjectId = null;
    const current = state.selected;
    render();
    if (current && removedTasks.has(current)) beginConversation();
    onUpdated();
  }

  function confirmArchive(project) {
    projectDialog({
      title: ui("归档项目"),
      body: `<p class="dialog-description">${esc(ui`「${project.projectName}」和它的会话会从列表隐藏，文件和会话记录都保留；重新添加同一个文件夹即可恢复。`)}</p>`,
      action: ui("归档"),
      async submit() {
        await command(`/api/projects/${encodeURIComponent(project.projectId)}/archive`, { method: "POST" });
        forgetProject(project);
        showToast(ui("项目已归档"));
      }
    });
  }

  /** Conversations that may still be working; deleting the project stops them first. */
  const WORKING = new Set(["running", "waiting", "paused"]);

  function confirmDelete(project) {
    const working = (project.tasks || []).filter((task) => WORKING.has(task.status));
    const stopping = working.length
      ? `<p class="dialog-description">${esc(ui("以下会话会先被停止："))}</p><ul class="dialog-list">${working.map((task) => `<li>${esc(conversationTitle(task))}</li>`).join("")}</ul>`
      : "";
    projectDialog({
      title: ui("删除项目"),
      body: `<p class="dialog-description">${esc(ui`将永久删除「${project.projectName}」的全部会话、需求记录、开发现场和项目记忆，无法恢复。工作文件夹里的文件不会被删除。`)}</p>${stopping}<label class="dialog-field">${esc(ui`输入「${project.projectName}」以确认`)}<input name="confirmName" autocomplete="off" spellcheck="false"></label>`,
      action: ui("删除项目"),
      danger: true,
      ready: (panel) => panel.querySelector("[name=confirmName]").value.trim() === project.projectName,
      async submit() {
        if (
          !(await deleteWithDirect(
            (suffix) =>
              command(`/api/projects/${encodeURIComponent(project.projectId)}${suffix}`, {
                method: "DELETE"
              }),
            true
          ))
        )
          return false;
        forgetProject(project);
        showToast(ui("项目已删除"));
      }
    })
      .querySelector("[name=confirmName]")
      .focus();
  }

  const openCreateDialog = () => (openAddProject ? openAddProject() : openSettings());
  $("#new-project").addEventListener("click", () => openCreateDialog());
  return {
    render,
    /** The projects the tree actually shows; the work entry follows the same list. */
    visibleProjects: projects,
    currentProject: current,
    async ensureProject(projectDirectory, projectName) {
      const existing = projects().find((project) => project.projectDirectory === projectDirectory);
      if (existing) return existing;
      try {
        const { project } = await command("/api/projects", {
          method: "POST",
          body: { projectName, projectDirectory }
        });
        upsert(project);
        return project;
      } catch (error) {
        if (error.status !== 409) throw error;
        const { projects: latest } = await api("/api/tasks");
        const project = latest?.find((entry) => entry.projectDirectory === projectDirectory);
        if (!project) throw error;
        upsert(project);
        return project;
      }
    },
    /** Backend switching drops this backend's optimistic rows and project selection. */
    reset() {
      // A switch clears the old rows before the new computer answers. Animate
      // the incoming directory once, rather than each disappearing/arriving row.
      switchingCatalog ||= Boolean($("#project-list")?.conversationMarkup);
      directoryMotions.cancel();
      for (const motions of foldAnimations.values()) motions.cancel();
      closingFolds.clear();
      localProjects.clear();
      localTasks.clear();
      projectLimits.clear();
      browserLimit = 4;
      state.selectedProjectId = null;
      try {
        storage?.removeItem(selectedKey);
        // eslint-disable-next-line no-restricted-syntax -- clearing the remembered project is optional; a storage that refuses the removal must not fail the backend reset
      } catch {
        /* optional persistence */
      }
    },
    projectForWorkspace(root) {
      if (!root) return current();
      const selected = current();
      if (selected?.tasks?.some((task) => task.storageRoot === root)) return selected;
      return projects().find(
        (project) =>
          project.workspaceRoot === root ||
          project.projectDirectory === root ||
          project.tasks?.some((task) => task.storageRoot === root)
      );
    },
    select,
    /** `reveal` unfolds the project, for a conversation opened from outside the sidebar. */
    selectTask(task, { reveal = false } = {}) {
      const project = projectForTask(task);
      if (reveal && task?.pinned && pinnedCollapsed) {
        pinnedCollapsed = false;
        rememberPinnedCollapsed();
      }
      if (reveal && task?.browserSession && task.temporaryWorkspaceRoot && !task.pinned && browserCollapsed)
        setBrowserCollapsed(false);
      if (project) {
        select(project.projectId);
        if (reveal && state.collapsedProjects.delete(project.projectId)) rememberCollapsed();
      } else if (task?.temporaryWorkspaceRoot) state.selectedProjectId = null;
    },
    accept(data) {
      const incoming = data.projects || [];
      for (const project of incoming) {
        const local = localProjects.get(project.projectId);
        if (local && (!local.updatedAt || project.updatedAt >= local.updatedAt))
          localProjects.delete(project.projectId);
      }
      state.tasks = data.tasks || [];
      for (const task of state.tasks) localTasks.delete(task.taskId);
      state.tasks = [...state.tasks, ...localTasks.values()];
      const memberships = new Map();
      for (const project of incoming)
        for (const task of project.tasks ?? []) {
          const ids = memberships.get(task.taskId) ?? new Set();
          ids.add(project.projectId);
          memberships.set(task.taskId, ids);
        }
      const groups = new Map();
      for (const task of state.tasks) {
        const ids = new Set(memberships.get(task.taskId));
        if (task.projectId) ids.add(task.projectId);
        for (const id of ids) {
          const tasks = groups.get(id) ?? [];
          tasks.push(task);
          groups.set(id, tasks);
        }
      }
      state.projects = incoming.map((project) => ({
        ...project,
        ...localProjects.get(project.projectId),
        tasks: groups.get(project.projectId) ?? []
      }));
      for (const project of localProjects.values())
        if (!state.projects.some((entry) => entry.projectId === project.projectId))
          state.projects.push({
            ...project,
            tasks: groups.get(project.projectId) ?? []
          });
      state.projectsLoaded = true;
      $("#new-conversation").disabled = false;
      $("#titlebar-new-session").disabled = false;
    },
    openCreate: () => openCreateDialog(),
    addTask(task) {
      localTasks.set(task.taskId, task);
      let project = projectForTask(task);
      if (!project && task.projectId) {
        upsert({
          projectId: task.projectId,
          projectName: task.projectName || ui("项目"),
          projectDirectory: task.projectDirectory || task.workspaceRoot
        });
        project = find(task.projectId);
      }
      if (project && !project.tasks.some((entry) => entry.taskId === task.taskId))
        project.tasks.unshift(task);
    }
  };
}
