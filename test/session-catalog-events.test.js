import assert from "node:assert/strict";
import { test } from "node:test";
import { createSessionCatalog } from "../web/assets/controllers/session-catalog.js";

function catalog(projects = []) {
  const state = { tasks: [], projects, selected: null, selectedProjectId: null };
  const toasts = [];
  const calls = { empty: 0, online: [] };
  const noop = () => {};
  const sessions = createSessionCatalog({
    state,
    composerSession: { setBackend: noop, activate: noop },
    connection: { connect: noop },
    taskNotifications: { event: noop },
    onBackendChanged: noop,
    onCatalogChanged: noop,
    renderConversationList: noop,
    renderEmpty: () => calls.empty++,
    onOnline: (online) => calls.online.push(online),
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
  const projectDeleted = (projectId) =>
    sessions.applyCatalogEvent({
      backendId: "backend-a",
      scope: "project",
      type: "project.deleted",
      objectId: projectId
    });
  return { state, toasts, calls, sessions, changed, projectDeleted };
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

test("an archived or deleted project leaves the sidebar, and the last one brings back the first-use page", () => {
  const { state, calls, projectDeleted } = catalog([
    { projectId: "p1", tasks: [] },
    { projectId: "p2", tasks: [] }
  ]);
  state.selectedProjectId = "p1";
  projectDeleted("p1");
  assert.deepEqual(
    state.projects.map((project) => project.projectId),
    ["p2"]
  );
  assert.equal(state.selectedProjectId, null);
  assert.equal(calls.empty, 0);

  projectDeleted("missing");
  assert.equal(state.projects.length, 1);

  projectDeleted("p2");
  assert.equal(state.projects.length, 0);
  assert.equal(calls.empty, 1);
});

test("a reconnected catalog stream clears the connection-lost state once", () => {
  const { state, toasts, calls, sessions } = catalog();
  state.online = false;
  sessions.streamConnected();
  assert.equal(state.online, true);
  assert.deepEqual(calls.online, [true]);
  assert.equal(toasts.length, 1);
  sessions.streamConnected();
  assert.equal(toasts.length, 1);
});
