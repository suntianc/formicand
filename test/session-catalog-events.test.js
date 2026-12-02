import assert from "node:assert/strict";
import { test } from "node:test";
import { createSessionCatalog } from "../web/assets/controllers/session-catalog.js";

function catalog() {
  const state = { tasks: [], projects: [], selected: null };
  const toasts = [];
  const noop = () => {};
  const sessions = createSessionCatalog({
    state,
    composerSession: { setBackend: noop, activate: noop },
    connection: { connect: noop },
    taskNotifications: { event: noop },
    onBackendChanged: noop,
    onCatalogChanged: noop,
    renderConversationList: noop,
    updateSendButton: noop,
    showToast: (message) => toasts.push(message)
  });
  sessions.adoptBackendIdentity("backend-a");
  const changed = (task) =>
    sessions.applyCatalogEvent({
      backendId: "backend-a",
      scope: "task",
      type: "task.changed",
      objectId: task.taskId,
      payload: task
    });
  return { state, toasts, changed };
}

test("an answered question clears its dot and the next question is announced again", () => {
  const { state, toasts, changed } = catalog();
  const task = { taskId: "task-a", title: "评估", status: "running", updatedAt: "t0" };
  changed(task);
  changed({ ...task, pendingQuestion: true, updatedAt: "t1" });
  assert.equal(state.tasks[0].pendingQuestion, true);
  assert.equal(toasts.length, 1);

  // The catalog leaves an off flag out of the entry instead of writing false.
  changed({ ...task, updatedAt: "t2" });
  assert.equal("pendingQuestion" in state.tasks[0], false);

  changed({ ...task, pendingQuestion: true, updatedAt: "t3" });
  assert.equal(toasts.length, 2);
});
