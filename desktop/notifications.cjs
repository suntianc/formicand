/**
 * A process-owned receipt prevents a rebuilt renderer from repeating a notice.
 * A notice opens the conversation or project it names when clicked; one that
 * names neither, such as a failed clone, only brings the window forward.
 */
function createDesktopNotifications({ getBackendId, supported, show }) {
  const delivered = new Set();
  const text = (field) => typeof field === "string" && field.length > 0 && field.length <= 4096;
  return {
    notify(value) {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      const { backendId, taskId, projectId, completionId, title, body } = value;
      if (
        ![backendId, completionId, title, body].every(text) ||
        ![taskId, projectId].every((field) => field === undefined || text(field)) ||
        (taskId !== undefined && projectId !== undefined) ||
        backendId !== getBackendId() ||
        !supported()
      )
        return false;
      const key = JSON.stringify([backendId, taskId ?? null, projectId ?? null, completionId]);
      if (delivered.has(key)) return false;
      show({ title, body, backendId, taskId, projectId });
      delivered.add(key);
      return true;
    }
  };
}
module.exports = { createDesktopNotifications };
