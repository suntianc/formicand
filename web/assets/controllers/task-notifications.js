import { ui } from "../ui/language.js";
import { taskGoalText } from "./work-title.js";

/** What changed between two catalog states that a person away from the window should hear about. */
function noticeFor(previous, task) {
  const active = ["running", "waiting"].includes(previous.status);
  if (active && task.status === "completed")
    return { id: task.completedAt || previous.activeRunId, title: "任务已完成" };
  if (active && task.status === "failed") return { id: `failed:${task.updatedAt}`, title: "任务失败" };
  if (task.pendingQuestion && !previous.pendingQuestion)
    return { id: `question:${task.updatedAt}`, title: "Maestro 有问题等你回答" };
  return undefined;
}

/**
 * Observe the existing catalog subscription; snapshots establish and repair the baseline.
 * A result in a session the person is looking at needs no notice; any other
 * one marks the session unseen and asks the host for a system notification.
 */
export function createTaskNotifications({ notify, isViewing = () => false, markUnseen }) {
  let backendId;
  let tasks = new Map();
  function observe(task) {
    if (!task || typeof task.taskId !== "string") return;
    const previous = tasks.get(task.taskId);
    tasks.set(task.taskId, task);
    const notice = previous && noticeFor(previous, task);
    if (!notice?.id || isViewing(task.taskId)) return;
    markUnseen?.(task.taskId);
    if (!notify) return;
    try {
      const pending = notify({
        backendId,
        taskId: task.taskId,
        completionId: notice.id,
        title: ui(notice.title),
        body: task.title || taskGoalText(task.goal) || task.taskId
      });
      // eslint-disable-next-line no-restricted-syntax -- the desktop host may refuse the notification (permission or focus rules); task state updates continue regardless
      pending?.catch?.(() => {});
      // eslint-disable-next-line no-restricted-syntax -- a synchronous host notify failure must not interrupt catalog adoption or the unread state
    } catch {
      // Notification failures must not interrupt application state updates.
    }
  }
  return {
    snapshot(snapshot) {
      if (!snapshot?.backendId || !Array.isArray(snapshot.tasks)) return;
      if (snapshot.backendId !== backendId) {
        backendId = snapshot.backendId;
        tasks = new Map(snapshot.tasks.map((task) => [task.taskId, task]));
        return;
      }
      const present = new Set(snapshot.tasks.map((task) => task.taskId));
      for (const task of snapshot.tasks) observe(task);
      for (const key of tasks.keys()) if (!present.has(key)) tasks.delete(key);
    },
    event(record) {
      if (record?.backendId !== backendId || record.scope !== "task") return;
      if (record.type === "task.deleted") tasks.delete(record.objectId);
      else if (record.type === "task.changed" && record.payload?.taskId === record.objectId)
        observe(record.payload);
    }
  };
}
