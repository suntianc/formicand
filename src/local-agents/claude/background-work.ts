// Adapted from Paseo 41b6cfdc providers/claude/background-work.ts (Apache-2.0,
// Copyright (c) 2025-present Mohamed Boudra) and T3 Code 450315e7 ClaudeAdapter.ts
// (MIT). Keep one CLI's roster here, without the upstream UI tracks or Effect state.
import { isRecord } from "../../kit/is-record.js";

export class ClaudeBackgroundWork {
  private tasks = new Set<string>();
  get pending() {
    return this.tasks.size > 0;
  }
  observe(message: Record<string, unknown>) {
    // The inventory is a complete replacement. A process moved to the background
    // need not have had is_backgrounded set when task_started was sent.
    if (message.subtype === "background_tasks_changed" && Array.isArray(message.tasks)) {
      this.tasks = new Set(
        message.tasks.flatMap((task) =>
          isRecord(task) && typeof task.task_id === "string" ? [task.task_id] : []
        )
      );
      return;
    }
    const id = message.task_id;
    if (typeof id !== "string") return;
    if (message.subtype === "task_notification") this.tasks.delete(id);
    if (message.subtype === "task_started" && message.is_backgrounded !== false) this.tasks.add(id);
    if (message.subtype === "task_updated" && isRecord(message.patch)) {
      const patch = message.patch;
      if (
        patch.status === "completed" ||
        patch.status === "failed" ||
        patch.status === "killed" ||
        patch.is_backgrounded === false
      )
        this.tasks.delete(id);
      else if (patch.is_backgrounded === true) this.tasks.add(id);
    }
  }
}
