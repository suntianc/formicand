/**
 * Apply one live event to a backend's lists of projects and sessions, and say
 * whether it changed them. The payload is the whole catalog entry, and a flag
 * that turned off is left out of it, so it replaces the old entry instead of
 * merging over it.
 */
export function applyCatalogRecord(lists, record) {
  const { payload } = record;
  if (record.scope === "task") {
    const index = lists.tasks.findIndex((task) => task.taskId === record.objectId);
    if (record.type === "task.deleted") {
      if (index >= 0) lists.tasks.splice(index, 1);
    } else {
      if (typeof payload?.taskId !== "string") return false;
      if (index >= 0) lists.tasks[index] = payload;
      else lists.tasks.unshift(payload);
    }
  } else if (record.scope === "project") {
    const index = lists.projects.findIndex((project) => project.projectId === record.objectId);
    if (record.type === "project.deleted") {
      // Archived or deleted elsewhere; its conversations leave with their own events.
      if (index < 0) return false;
      lists.projects.splice(index, 1);
    } else if (record.type === "project.changed") {
      if (typeof payload?.projectId !== "string") return false;
      if (index >= 0) lists.projects[index] = { ...lists.projects[index], ...payload };
      else lists.projects.push({ ...payload, tasks: [] });
    } else return false;
  } else return false;
  for (const project of lists.projects) {
    const members = new Set(project.tasks?.map((task) => task.taskId));
    project.tasks = lists.tasks.filter(
      (task) => task.projectId === project.projectId || members.has(task.taskId)
    );
  }
  return true;
}
