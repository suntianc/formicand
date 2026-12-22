import type { CatalogEvents } from "./catalog-events.js";
import type { DashboardRoutePorts } from "./routes.js";

/** Publish the committed catalog entry. Reconciliation covers a failed append. */
export async function publishProject<T extends { projectId: string }>(
  events: CatalogEvents | undefined,
  project: T
): Promise<T> {
  await events?.project(project);
  return project;
}

export async function publishTask<T extends { taskId: string }>(
  events: CatalogEvents | undefined,
  task: T
): Promise<T> {
  await events?.task(task);
  return task;
}

/**
 * A person who writes in an archived conversation wants it back, so an
 * accepted message takes it out of the archive. Agent wakeups and queued
 * starts do not pass here and leave the archive as it is.
 */
export async function unarchiveOnMessage(
  ports: Pick<DashboardRoutePorts, "locateTask" | "taskLifecycle" | "taskListItem" | "events">,
  taskId: string
): Promise<void> {
  try {
    if (!(await ports.locateTask(taskId)).task.archived) return;
    await publishTask(
      ports.events,
      await ports.taskListItem(await ports.taskLifecycle.updateTask(taskId, { archived: false }))
    );
  } catch (error) {
    // The message is already accepted; failing the request would make the page send it again.
    console.error(
      `[formicand] unarchiving ${taskId} after a message failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}
