import { ui } from "../ui/language.js";
import { icon } from "../ui/icons.js";

/**
 * The conversation context menu.
 *
 * It opens from a sidebar row by right click, Shift+F10 or the Menu key, sits
 * at the pointer (or beside the row from the keyboard), and keeps the captured
 * conversation while the sidebar re-renders underneath it.
 */
export function createConversationMenu({
  panel,
  getTask,
  getProjects = () => [],
  getContext = () => "",
  isTaskActive = () => false,
  isTaskStopping = () => false,
  isUnread = () => false,
  onAction
}) {
  let currentTrigger = null,
    currentTaskId,
    currentTask,
    context,
    point = null;

  const row = (action, label, symbol) =>
    `<button type="button" role="menuitem" data-session-action="${action}" data-menu-key="${action}">${icon(symbol)}<span data-menu-label>${label}</span></button>`;
  panel.classList.add("conversation-context-menu");
  panel.setAttribute("role", "menu");
  panel.setAttribute("aria-label", ui("会话操作"));
  panel.tabIndex = -1;
  panel.innerHTML = ui`<div class="session-menu-main">
    ${row("rename", ui("重命名"), "pencil")}
    ${row("pin", ui("置顶"), "pin")}
    ${row("unread", ui("标记为未读"), "eye")}
    <button type="button" data-session-action="move" data-menu-key="move" role="menuitem" aria-haspopup="menu" aria-expanded="false" hidden>${icon("folder")}<span data-menu-label>移动到项目</span>${icon("chevron-right")}</button>
    <div class="session-menu-separator" role="separator"></div>
    ${row("stop", ui("关闭会话"), "stop")}
    ${row("archive", ui("归档"), "archive")}
    ${row("delete", ui("删除"), "trash")}
  </div><div class="browser-project-menu" role="menu" aria-label="移动到项目" hidden></div>`;

  const move = panel.querySelector('[data-session-action="move"]');
  const destinations = panel.querySelector(".browser-project-menu");
  function hideProjects() {
    move.setAttribute("aria-expanded", "false");
    destinations.hidden = true;
  }
  function positionProjects() {
    if (destinations.hidden) return;
    const anchor = move.getBoundingClientRect();
    const parent = panel.getBoundingClientRect();
    const width = destinations.offsetWidth;
    destinations.style.left =
      Math.max(
        8,
        Math.min(
          innerWidth - width - 8,
          parent.right + width + 8 <= innerWidth ? parent.right - 1 : parent.left - width + 1
        )
      ) -
      parent.left +
      "px";
    destinations.style.top =
      Math.max(8, Math.min(anchor.top - 6, innerHeight - destinations.offsetHeight - 8)) - parent.top + "px";
  }
  function showProjects(focus = false) {
    if (move.hidden) return;
    if (destinations.hidden) {
      const rows = getProjects().map((project) => {
        const row = document.createElement("button");
        row.type = "button";
        row.dataset.destination = project.projectId;
        row.setAttribute("role", "menuitem");
        row.innerHTML = icon("folder") + "<span data-menu-label></span>";
        row.lastElementChild.textContent = project.projectName;
        row.title = project.projectName;
        return row;
      });
      destinations.replaceChildren(...rows);
      if (!rows.length) destinations.textContent = ui("还没有项目");
      move.setAttribute("aria-expanded", "true");
      destinations.hidden = false;
      positionProjects();
    }
    if (focus) destinations.querySelector("button")?.focus();
  }

  const visible = (node) => !node.hidden && Boolean(node.getClientRects().length);
  const items = () =>
    [...(destinations.hidden ? panel : destinations).querySelectorAll("button:not(:disabled)")].filter(
      visible
    );
  const focusItem = (last = false) => {
    const options = items();
    (last ? options.at(-1) : options[0])?.focus({ preventScroll: true });
    if (!options.length) panel.focus({ preventScroll: true });
  };

  function setTrigger(next) {
    if (currentTrigger !== next) currentTrigger?.setAttribute("aria-expanded", "false");
    currentTrigger = next;
    currentTrigger.setAttribute("aria-expanded", String(!panel.hidden));
  }

  function sync() {
    currentTask = getTask(currentTaskId);
    const task = currentTask;
    panel.querySelectorAll("[data-session-action]").forEach((button) => {
      button.disabled = !task;
    });
    const label = (action, value) => {
      panel.querySelector(`[data-session-action="${action}"] [data-menu-label]`).textContent = value;
    };
    label("pin", task?.pinned ? ui("取消置顶") : ui("置顶"));
    label("unread", isUnread(currentTaskId, task) ? ui("标记为已读") : ui("标记为未读"));
    label("archive", task?.archived ? ui("取消归档") : ui("归档"));
    move.hidden = !(task?.browserSession && task.temporaryWorkspaceRoot && !task.archived);
    if (move.hidden) hideProjects();
    // A running session can be stopped without opening it.
    const stop = panel.querySelector('[data-session-action="stop"]');
    stop.hidden = !task || !isTaskActive(currentTaskId, task);
    stop.disabled = !task || isTaskStopping(currentTaskId, task);
  }

  function position(anchor) {
    const { width, height } = panel.getBoundingClientRect();
    // From the pointer the menu opens where the click was; from the keyboard
    // it opens beside the row, inside the window either way.
    const left = point
      ? anchor.left + point.x
      : anchor.right + 8 + width <= innerWidth
        ? anchor.right + 8
        : anchor.left;
    const top = anchor.top + (point?.y ?? 0);
    return {
      left: Math.max(8, Math.min(left, innerWidth - width - 8)),
      top: Math.max(8, Math.min(top, innerHeight - height - 8))
    };
  }

  let frame;
  const scrollers = new Set();
  function reposition() {
    if (panel.hidden) return;
    if (getContext() !== context || !currentTrigger?.getClientRects().length) return close();
    const anchor = currentTrigger.getBoundingClientRect();
    for (const scroller of scrollers) {
      const bounds =
        scroller === document ? { top: 0, bottom: innerHeight } : scroller.getBoundingClientRect();
      if (anchor.bottom <= bounds.top || anchor.top >= bounds.bottom) return close();
    }
    const { left, top } = position(anchor);
    panel.style.right = "auto";
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    positionProjects();
  }

  function close(restoreFocus = false) {
    if (panel.hidden) return;
    panel.hidden = true;
    hideProjects();
    cancelAnimationFrame(frame);
    frame = undefined;
    scrollers.clear();
    currentTrigger?.closest(".conversation-row")?.classList.remove("has-menu");
    if (restoreFocus && currentTrigger?.isConnected) currentTrigger.focus();
    currentTrigger?.setAttribute("aria-expanded", "false");
  }

  /** `at` is the pointer position for a right click; omit it for the keyboard. */
  function open(nextTrigger, taskId, { at = null, last = false } = {}) {
    if (!nextTrigger?.getClientRects().length) return;
    close();
    setTrigger(nextTrigger);
    currentTrigger.closest(".conversation-row")?.classList.add("has-menu");
    currentTaskId = taskId;
    const anchor = nextTrigger.getBoundingClientRect();
    point = at && { x: at.x - anchor.left, y: at.y - anchor.top };
    context = getContext();
    sync();
    panel.hidden = false;
    currentTrigger.setAttribute("aria-expanded", "true");
    reposition();
    focusItem(last);
  }

  function rebind(nextTrigger) {
    if (panel.hidden) return;
    setTrigger(nextTrigger);
    currentTrigger.closest(".conversation-row")?.classList.add("has-menu");
    sync();
    reposition();
    if (panel.hidden) return;
    if (
      panel.contains(document.activeElement) &&
      (!visible(document.activeElement) || document.activeElement.disabled)
    )
      focusItem();
  }

  function keys(event) {
    if (panel.hidden || event.isComposing) return;
    if (event.key === "ArrowRight" && document.activeElement === move) {
      event.preventDefault();
      return showProjects(true);
    }
    if (!destinations.hidden && ["Escape", "ArrowLeft"].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      hideProjects();
      move.focus();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === "Tab") {
      close(true);
    } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const options = items(),
        current = options.indexOf(document.activeElement);
      const next =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? options.length - 1
            : (current + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
      options[next]?.focus();
    }
  }

  panel.addEventListener("keydown", keys);
  panel.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button || button.disabled) return;
    const action = button.dataset.sessionAction,
      taskId = currentTaskId,
      task = currentTask;
    if (button === move) return showProjects(true);
    if (button.dataset.destination && task) {
      close(true);
      onAction("move", taskId, task, button.dataset.destination);
      return;
    }
    if (!action || !task) return;
    close(true);
    onAction(action, taskId, task);
  });
  panel.addEventListener("pointermove", (event) => {
    if (event.pointerType === "touch") return;
    const button = event.target.closest("button");
    if (button === move) showProjects();
    else if (button?.dataset.sessionAction) hideProjects();
    if (button && !button.disabled && panel.contains(document.activeElement))
      button.focus({ preventScroll: true });
  });
  function schedulePosition(event) {
    if (panel.hidden) return;
    if (event.type === "scroll") {
      if (!event.target.contains?.(currentTrigger)) return;
      scrollers.add(event.target);
    }
    if (frame !== undefined) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      reposition();
      scrollers.clear();
    });
  }
  document.addEventListener("scroll", schedulePosition, { capture: true, passive: true });
  window.addEventListener("resize", schedulePosition, { passive: true });
  document.addEventListener("pointerdown", (event) => {
    if (!panel.hidden && !panel.contains(event.target)) close();
  });

  return {
    open,
    close,
    rebind,
    get taskId() {
      return currentTaskId;
    },
    get trigger() {
      return currentTrigger;
    },
    get context() {
      return context;
    },
    get isOpen() {
      return !panel.hidden;
    }
  };
}
