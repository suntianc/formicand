import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { formatStamp } from "../ui/time-format.js";
import { conversationTitle } from "./work-title.js";

/**
 * Settings → Archived conversations.
 *
 * Archiving hides a conversation from the sidebar; this page lists every
 * archived one of the connected backend, most recently archived first (an
 * archive write is the conversation's last update). Opening one does not
 * unarchive it; unarchiving and deleting go through the sidebar's own actions,
 * so delete asks the same confirmation.
 */
export function createArchivedConversations({ panel, tasks, projects, onSection, openConversation, act }) {
  panel.innerHTML = ui`<h1 class="settings-page-title">已归档会话</h1>
    <div class="settings-panel-body"><div class="settings-rows archived-conversations" data-archived-list aria-label="已归档会话"></div><p class="skill-empty" data-archived-empty hidden>没有已归档的会话</p></div>`;
  const list = panel.querySelector("[data-archived-list]");
  const empty = panel.querySelector("[data-archived-empty]");

  function render() {
    if (panel.hidden) return;
    const names = new Map(projects().map((project) => [project.projectId, project.projectName]));
    const format = window.formicandPreferences?.format() ?? "relative";
    const archived = tasks()
      .filter((task) => task.archived)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    list.hidden = !archived.length;
    empty.hidden = Boolean(archived.length);
    list.innerHTML = archived
      .map((task) => {
        const title = conversationTitle(task);
        const meta = [names.get(task.projectId), formatStamp(task.updatedAt, format)]
          .filter(Boolean)
          .join(" · ");
        return `<div class="settings-row" data-archived-task="${esc(task.taskId)}"><button type="button" class="archived-conversation-open settings-row-text" data-archived-open title="${esc(title)}"><span class="settings-row-name">${esc(title)}</span><span class="settings-row-meta">${esc(meta)}</span></button><button type="button" class="settings-outline-button" data-archived-action="archive" data-quick-task="${esc(task.taskId)}" data-quick-action="archive" aria-label="${esc(ui`取消归档：${title}`)}">${esc(ui("取消归档"))}</button><button type="button" class="settings-outline-button is-danger" data-archived-action="delete" aria-label="${esc(ui`删除：${title}`)}">${esc(ui("删除"))}</button></div>`;
      })
      .join("");
  }

  list.addEventListener("click", (event) => {
    const row = event.target.closest("[data-archived-task]");
    if (!row) return;
    const taskId = row.dataset.archivedTask;
    const task = tasks().find((entry) => entry.taskId === taskId);
    if (!task) return;
    if (event.target.closest("[data-archived-open]")) return openConversation(taskId);
    const action = event.target.closest("[data-archived-action]")?.dataset.archivedAction;
    if (action) void act(action, taskId, task).then(render);
  });
  onSection("archived", render);
  return { render };
}
