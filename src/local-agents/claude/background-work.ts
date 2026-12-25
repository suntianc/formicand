// Adapted from Paseo 41b6cfdc providers/claude/background-work.ts (Apache-2.0,
// Copyright (c) 2025-present Mohamed Boudra) and T3 Code 450315e7 ClaudeAdapter.ts
// (MIT). Keep one CLI's roster here, without the upstream UI tracks or Effect state.
import { isRecord } from "../../kit/is-record.js";

function ambient(task: Record<string, unknown>) {
  return task.ambient === true || task.skip_transcript === true;
}

export class ClaudeBackgroundWork {
  private readonly tasks = new Set<string>();
  private readonly watchers = new Set<string>();
  // A later inventory may mark one task ambient without settling the other tasks' wake-ups.
  private readonly awaitingIdle = new Set<string>();
  private reportsState = false;

  get pending() {
    return this.tasks.size > 0 || (this.reportsState && this.awaitingIdle.size > 0);
  }

  get needsLegacyTimeout() {
    return !this.reportsState && this.awaitingIdle.size > 0 && !this.tasks.size;
  }

  // Only a background turn needs an idle boundary. On older CLIs a new result
  // after the last task ended is itself the best available completion signal.
  observeResult() {
    if (!this.pending) this.awaitingIdle.clear();
  }

  private track(id: string, task: Record<string, unknown>) {
    if (ambient(task)) {
      this.watchers.add(id);
      this.tasks.delete(id);
      this.awaitingIdle.delete(id);
    } else {
      this.watchers.delete(id);
      this.tasks.add(id);
      this.awaitingIdle.add(id);
    }
  }

  observe(message: Record<string, unknown>) {
    if (message.subtype === "session_state_changed") {
      this.reportsState = true;
      if (message.state === "idle" && !this.tasks.size) this.awaitingIdle.clear();
      return;
    }
    // The inventory is a complete replacement. A process moved to the background
    // need not have had is_backgrounded set when task_started was sent.
    if (message.subtype === "background_tasks_changed" && Array.isArray(message.tasks)) {
      this.tasks.clear();
      this.watchers.clear();
      for (const task of message.tasks)
        if (isRecord(task) && typeof task.task_id === "string") this.track(task.task_id, task);
      return;
    }
    const id = message.task_id;
    if (typeof id !== "string") return;
    if (message.subtype === "task_notification") {
      this.tasks.delete(id);
      const watcher = this.watchers.delete(id);
      if (
        watcher ||
        ambient(message) ||
        message.reason === "worker_restart" ||
        message.reason === "unfinished_at_resume"
      )
        this.awaitingIdle.delete(id);
      else this.awaitingIdle.add(id);
    }
    if (message.subtype === "task_started" && (message.is_backgrounded !== false || ambient(message)))
      this.track(id, message);
    if (message.subtype === "task_updated" && isRecord(message.patch)) {
      const patch = message.patch;
      if (
        patch.status === "completed" ||
        patch.status === "failed" ||
        patch.status === "killed" ||
        patch.is_backgrounded === false
      )
        this.tasks.delete(id);
      else if (patch.is_backgrounded === true && !this.watchers.has(id)) this.track(id, patch);
    }
  }
}
