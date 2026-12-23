/**
 * A process-owned receipt prevents a rebuilt renderer from repeating a notice.
 * A notice opens the conversation or project it names when clicked; one that
 * names neither, such as a failed clone, only brings the window forward.
 * `computer` is set when it is about another computer the page works in, by
 * that computer's fingerprint: its backend is not the one this window selected.
 */
const COMPUTER = /^[0-9a-f]{4}(?:-[0-9a-f]{4}){3}$/;
function createDesktopNotifications({ getBackendId, supported, show }) {
  const delivered = new Set();
  const text = (field) => typeof field === "string" && field.length > 0 && field.length <= 4096;
  return {
    notify(value) {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      const { backendId, computer, taskId, projectId, completionId, title, body } = value;
      if (
        ![backendId, completionId, title, body].every(text) ||
        ![taskId, projectId].every((field) => field === undefined || text(field)) ||
        (taskId !== undefined && projectId !== undefined) ||
        (computer === undefined ? backendId !== getBackendId() : !COMPUTER.test(computer)) ||
        !supported()
      )
        return false;
      const key = JSON.stringify([backendId, taskId ?? null, projectId ?? null, completionId]);
      if (delivered.has(key)) return false;
      show({ title, body, backendId, computer, taskId, projectId });
      delivered.add(key);
      return true;
    }
  };
}
module.exports = { createDesktopNotifications };
