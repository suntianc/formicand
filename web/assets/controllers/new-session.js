import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { createMenu } from "../ui/menu.js";
import { playMotion } from "../ui/motion.js";
import { conversationTitle } from "./work-title.js";
import { sessionDate } from "../ui/time-format.js";

export function welcomeMarkup(className) {
  return `<div class="${esc(className)}">
      <img class="welcome-art" src="/assets/brand/overview.webp" alt="" width="350" height="350" draggable="false" />
      <h2 class="new-session-title">${esc(ui("从一个想法开始。"))}</h2></div>`;
}

export function createNewSessionView({ state, $, onSelectProject, onAddProject, onSelectTask }) {
  let rendered = "";
  const trigger = $("#composer-project");
  const panel = $("#composer-project-menu");
  const menu = createMenu(trigger, panel, { toggleOnClick: false, closeOnSelect: false });
  let placed = false;
  const recent = $("#recent-conversations");
  recent.addEventListener("click", (event) => {
    const id = event.target.closest("[data-recent-task]")?.dataset.recentTask;
    const task = id && state.tasks.find((item) => item.taskId === id && !item.archived);
    if (task) onSelectTask(task.taskId);
  });
  function renderRecent() {
    const tasks = [];
    for (const task of state.tasks) {
      if (task.archived) continue;
      const index = tasks.findIndex((other) => (task.updatedAt || "") > (other.updatedAt || ""));
      if (index >= 0) tasks.splice(index, 0, task);
      else if (tasks.length < 2) tasks.push(task);
      if (tasks.length > 2) tasks.pop();
    }
    const markup = tasks.length
      ? `<h3>${esc(ui("最近使用"))}</h3>${tasks
          .map((task) => {
            const title = esc(conversationTitle(task));
            return `<button type="button" data-recent-task="${esc(task.taskId)}" title="${title}">
        <span>${title}</span><time>${esc(sessionDate(task.updatedAt))}</time>${icon("chevron-right")}</button>`;
          })
          .join("")}`
      : "";
    if (markup !== rendered) {
      recent.innerHTML = markup;
      rendered = markup;
    }
    recent.hidden = !tasks.length;
  }
  const currentProject = () =>
    (state.projects || []).find((project) => project.projectId === state.selectedProjectId);
  function render() {
    if (state.selected) return;
    const conversation = $("#conversation");
    renderRecent();
    if (conversation.querySelector(".new-session-start")) return;
    conversation.innerHTML = welcomeMarkup("new-session-start");
  }
  function renderMenu() {
    const projects = state.projects || [];
    const selected = state.selectedProjectId;
    $("#composer-project-menu").innerHTML = ui`${projects
      .map(
        (project) =>
          `<button class="composer-project-option" type="button" role="option" data-project-choice="${esc(project.projectId)}" aria-selected="${project.projectId === selected}">${icon("folder")}<span>${esc(project.projectName)}</span>${project.projectId === selected ? `<span class="composer-project-check">${icon("check")}</span>` : ""}</button>`
      )
      .join(
        ""
      )}<div class="composer-project-divider" role="separator"></div><button class="composer-project-option is-add" type="button" data-add-project>${icon("plus")}<span>添加项目…</span></button>`;
  }
  function closeMenu({ focus = false } = {}) {
    menu.close(focus);
  }
  function openMenu() {
    if (state.selected) return;
    renderMenu();
    menu.open();
    $("#composer-project-menu").querySelector('[role="option"][aria-selected="true"]')?.focus();
  }
  /**
   * A new session centres the composer; the first message sends it to the
   * pane's foot. The composer glides between the two places instead of jumping.
   */
  function placeComposer(composing) {
    const pane = $("#conversation-pane");
    const first = !placed;
    placed = true;
    if (pane.classList.contains("is-new-session") === composing) return;
    if (first) {
      pane.classList.toggle("is-new-session", composing);
      return;
    }
    const composer = pane.querySelector(".composer-wrap");
    const before = composer?.getBoundingClientRect();
    pane.classList.toggle("is-new-session", composing);
    if (!composer || !before?.height) return;
    // The conversation above the composer is swapped later in this same turn
    // (old messages out, the question in), so its landing place is only known
    // on the next frame, which still comes before anything is painted.
    requestAnimationFrame(() => {
      const shift = before.top - composer.getBoundingClientRect().top;
      if (Math.abs(shift) < 2) return;
      playMotion(composer, "move", {
        frames: [{ transform: `translateY(${shift}px)` }, { transform: "none" }]
      });
    });
  }
  function sync() {
    const composing = !state.selected && !state.localMessages.length;
    placeComposer(composing);
    const newSession = $("#new-conversation");
    if (composing) newSession.setAttribute("aria-current", "page");
    else newSession.removeAttribute("aria-current");
    if (!composing) recent.hidden = true;
    const chip = $("#composer-project");
    chip.hidden = !composing;
    if (!composing) return closeMenu();
    const project = currentProject();
    chip.querySelector(".composer-project-name").textContent = project?.projectName || ui("选择项目");
    chip.title = project ? ui`会话项目：${project.projectName}` : ui("选择项目");
  }
  $("#composer-project").addEventListener("click", () => {
    if (!panel.hidden) return closeMenu();
    openMenu();
  });
  $("#composer-project-menu").addEventListener("click", (event) => {
    const option = event.target.closest("[data-project-choice]");
    if (option) {
      closeMenu();
      onSelectProject(option.dataset.projectChoice);
      if (option.getAttribute("aria-selected") !== "true") {
        playMotion(trigger.querySelector(".composer-project-name"), "directory");
      }
      return;
    }
    if (event.target.closest("[data-add-project]")) {
      closeMenu();
      onAddProject();
    }
  });
  return {
    render,
    sync,
    closeMenu,
    isMenuOpen: () => !panel.hidden
  };
}
