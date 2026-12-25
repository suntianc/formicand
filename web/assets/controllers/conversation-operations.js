import { deleteWithDirect } from "./direct-deletion.js";
import { ui } from "../ui/language.js";
import { createConfirm } from "../ui/confirm-dialog.js";
import { openRenameDialog } from "../ui/rename-dialog.js";

/** The context menu and row quick actions; each keeps the conversation it was opened for. */
export function createConversationOperations({
  readState,
  onReadChange,
  titleFor,
  api,
  refresh,
  getNavigation,
  onMoved,
  openNewConversation,
  stop,
  showToast,
  confirmDelete
}) {
  const pending = new Set();
  const confirm = createConfirm();
  const askDelete = (task) =>
    confirm.ask({
      title: ui("删除会话"),
      copy: ui`确定删除“${titleFor(task)}”吗？删除后无法恢复。`,
      okLabel: ui("删除"),
      cautious: true
    });
  async function mutateConversation(taskId, options, leaveConversation = false, suffix = "") {
    const { token } = getNavigation();
    const result = await api(`/api/tasks/${encodeURIComponent(taskId)}${suffix}`, options);
    if (leaveConversation) {
      const current = getNavigation();
      if (current.taskId === taskId && current.token === token) openNewConversation();
    }
    await refresh({ poll: options.method === "PATCH", afterMutation: true });
    return result;
  }

  function updateConversation(patch, taskId) {
    return mutateConversation(
      taskId,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch)
      },
      patch.archived
    );
  }

  const renameConversation = (task) =>
    openRenameDialog({
      title: ui("重命名会话"),
      label: ui("会话名称"),
      value: titleFor(task),
      maxLength: 100,
      missing: ui("请输入会话名称"),
      save: (title) => updateConversation({ title }, task.taskId)
    });

  return async (action, taskId, task, projectId) => {
    if (!task || task.taskId !== taskId) return;
    try {
      if (action === "rename") return renameConversation(task);
      if (action === "move" && task.browserSession && task.temporaryWorkspaceRoot && projectId) {
        const { token } = getNavigation();
        const moved = await (api.command ?? api)(
          "/api/tasks/" + encodeURIComponent(taskId) + "/browser-project",
          {
            method: "POST",
            body: { projectId }
          }
        );
        await refresh({ afterMutation: true });
        const current = getNavigation();
        if (current.taskId === taskId && current.token === token) onMoved?.(moved);
        showToast(ui("已移入项目"), { tone: "success" });
        return;
      }
      if (action === "stop") return await stop(taskId);
      if (action === "delete") {
        if (!(await (confirmDelete ?? askDelete)(task))) return;
        if (
          !(await deleteWithDirect((suffix) =>
            mutateConversation(taskId, { method: "DELETE" }, true, suffix)
          ))
        )
          return;
        showToast(ui("会话已删除"));
        return;
      }
      if (action === "pin" || action === "archive") {
        const key = taskId + ":" + action;
        if (pending.has(key)) return;
        pending.add(key);
        const controls = [...document.querySelectorAll("[data-quick-task]")].filter(
          (node) => node.dataset.quickTask === taskId && node.dataset.quickAction === action
        );
        for (const control of controls) {
          control.disabled = true;
          control.setAttribute("aria-busy", "true");
        }
        try {
          await updateConversation(
            action === "pin" ? { pinned: !task.pinned } : { archived: !task.archived },
            taskId
          );
        } finally {
          pending.delete(key);
          for (const control of controls) {
            control.disabled = false;
            control.removeAttribute("aria-busy");
          }
        }
        return;
      }
      if (action === "unread") {
        const unread = !readState.isUnread(taskId);
        readState.setUnread(taskId, unread);
        onReadChange(taskId);
        showToast(unread ? ui("已标记为未读") : ui("已标记为已读"));
        return;
      }
    } catch (error) {
      showToast(error.message || ui("操作未完成，请重试"));
    }
  };
}
