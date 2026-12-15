import { formatRunDuration, runElapsed } from "../run-overview.js";
import { requestErrorMessage } from "../request-error.js";
import { runPhase } from "../run-phase.js";
import { selectedWindowProgress } from "../context-window-progress.js";
import { ui } from "../ui/language.js";

/**
 * The status line above the composer.
 *
 * It names only the round's coarse state and how long it has run: Main 工作中,
 * Main 在等子助手 · N 个在工作, Main 在问你, 模型重连中, 已暂停, 正在换窗口
 * (timed from the change's start; a change waiting for the step in flight
 * adds 这一步做完就换窗口 to the working line). What exactly
 * is happening is the transcript's to say. It disappears when nothing runs.
 * With a question or queued messages it is the first row of the tray they
 * share on the composer's top edge.
 *
 * While Main works its one action is stop (Esc); while it waits for its
 * Subagents the composer stays a send box, so pause and stop sit here. Pause
 * asks the backend to stop at the next step boundary; the button stays
 * disabled until that boundary is recorded. A paused round offers 继续.
 * Stop acts at once: finished steps and results stay, so there is nothing to
 * confirm.
 */
export function createRunControl({
  state,
  $,
  api,
  showToast,
  onChanged,
  interruptRun,
  continueRun,
  isContinuing,
  isStopping
}) {
  const root = $("#run-control");
  const pauseButton = root?.querySelector("[data-run-pause]");
  const stopButton = root?.querySelector("[data-run-stop]");
  const continueButton = root?.querySelector("[data-run-continue]");
  const label = root?.querySelector("[data-run-label]");
  const detail = root?.querySelector("[data-run-detail]");
  const time = root?.querySelector("[data-run-time]");
  let ticker;
  const pausingTasks = new Set();

  const selectedTask = () =>
    state.detail?.task?.taskId === state.selected
      ? state.detail.task
      : state.tasks.find((task) => task.taskId === state.selected);
  /** The selected conversation's coarse state; Subagent progress is part of the catalog row. */
  const phase = () =>
    runPhase({
      task: selectedTask(),
      detail: state.detail,
      agents: state.tasks.find((task) => task.taskId === state.selected)?.activity?.agents || [],
      windowChange: selectedWindowProgress(state)
    });

  const stopTicker = () => {
    if (ticker === undefined) return;
    clearInterval(ticker);
    ticker = undefined;
  };
  const startTicker = () => {
    if (ticker !== undefined) return;
    ticker = setInterval(renderTime, 1000);
  };
  let compactingSince;
  function renderTime() {
    if (!root || root.hidden) return;
    const elapsed =
      compactingSince === undefined ? runElapsed(state.detail?.statistics) : Date.now() - compactingSince;
    time.textContent = Number.isFinite(elapsed) ? `· ${formatRunDuration(elapsed)}` : "";
  }

  async function pause() {
    const task = selectedTask();
    if (!task || pausingTasks.has(task.taskId) || task.taskId !== state.selected || task.pause) return;
    pausingTasks.add(task.taskId);
    render();
    pauseButton.disabled = true;
    pauseButton.setAttribute("aria-busy", "true");
    try {
      await api(`/api/tasks/${encodeURIComponent(task.taskId)}/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "pause" })
      });
      await onChanged?.(task.taskId);
    } catch (error) {
      showToast(requestErrorMessage(error));
    } finally {
      pausingTasks.delete(task.taskId);
      render();
    }
  }

  async function interrupt() {
    const task = selectedTask();
    if (!task || task.taskId !== state.selected) return;
    const pending = interruptRun?.(task.taskId);
    render();
    try {
      await pending;
    } finally {
      render();
    }
  }

  const LABELS = {
    working: () => ui("Maestro 工作中"),
    pausing: () => ui("正在暂停"),
    waiting: (current) =>
      current.agents
        ? ui`Maestro 在等子助手 · ${current.agents} 个在工作`
        : current.parked
          ? ui("等待唤醒")
          : ui("Maestro 在等子助手"),
    asking: () => ui("Maestro 等你回答"),
    retrying: () => ui("模型重连中"),
    compacting: () => ui("正在换窗口"),
    // Main paused its Subagents before itself; the line says so by name.
    paused: (current) =>
      current.names?.length ? ui`已暂停 · ${current.names.join(ui("、"))} 也已暂停` : ui("已暂停")
  };

  function render() {
    if (!root) return;
    const task = selectedTask();
    const current = phase();
    if (!current) {
      root.hidden = true;
      delete root.dataset.state;
      root.removeAttribute("data-run-paused");
      compactingSince = undefined;
      stopTicker();
      return;
    }
    compactingSince = current.kind === "compacting" ? current.startedAt : undefined;
    const paused = current.kind === "paused";
    root.hidden = false;
    root.dataset.state = current.kind;
    root.toggleAttribute("data-run-paused", paused);
    const stopping = Boolean(isStopping?.(task.taskId));
    const name = stopping
      ? ui("正在停止")
      : pausingTasks.has(task.taskId)
        ? ui("正在暂停")
        : LABELS[current.kind](current);
    stopButton.disabled = stopping;
    stopButton.setAttribute("aria-busy", String(stopping));
    label.textContent = name;
    const queued = current.windowQueued && !stopping ? ui("这一步做完就换窗口") : "";
    detail.textContent = queued ? `· ${queued}` : "";
    detail.hidden = !queued;
    root.setAttribute("aria-label", queued ? `${name} · ${queued}` : name);
    renderTime();
    if (paused) stopTicker();
    else startTicker();
    continueButton.hidden = !paused;
    if (paused) {
      pauseButton.hidden = true;
      stopButton.hidden = true;
      continueButton.disabled = Boolean(isContinuing?.(task.taskId));
      return;
    }
    // Waiting for Subagents leaves the composer a send box, so stop is a
    // button here; while Main works the composer's own key stops it (Esc).
    const waiting = current.kind === "waiting";
    const resting = current.parked && !state.detail.runtime.active && !current.agents;
    const question = state.detail?.humanRequests?.some((item) => item.status === "pending");
    const stopLabel = question ? ui("停止本轮") : ui("停止");
    // A change made between turns has no turn to stop or pause.
    const between = current.kind === "compacting" && !current.active;
    stopButton.hidden = Boolean((resting && !question) || between);
    stopButton.classList.toggle("is-hint", !waiting && !question);
    stopButton.querySelector("[data-run-stop-key]").hidden = waiting || question;
    stopButton.querySelector("span").textContent = stopLabel;
    stopButton.setAttribute("aria-label", stopLabel);
    stopButton.title = stopLabel;
    pauseButton.hidden =
      current.kind === "asking" || between || (resting && !state.detail.runtime.mainRunning);
    const pausing = current.kind === "pausing";
    const busy = pausingTasks.has(state.selected);
    pauseButton.setAttribute("aria-busy", String(busy));
    pauseButton.disabled = busy || pausing;
    pauseButton.title = pausing ? ui("当前步骤结束后暂停") : ui("暂停，当前步骤结束后生效");
    pauseButton.setAttribute("aria-label", pausing ? ui("暂停中") : ui("暂停"));
  }

  pauseButton?.addEventListener("click", () => void pause());
  stopButton?.addEventListener("click", () => void interrupt());
  continueButton?.addEventListener("click", async () => {
    const task = selectedTask();
    if (!task) return;
    continueButton.disabled = true;
    await continueRun?.(task.taskId);
    render();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
    // Esc stops a working Main from the composer or the page itself, never
    // from inside a menu, dialog or field that has its own Escape.
    const focus = document.activeElement;
    const fromComposer =
      !focus ||
      focus === document.body ||
      focus.id === "composer-input" ||
      focus.classList?.contains("composer-rich");
    const kind = phase()?.kind;
    if (
      document.querySelector("#human-questions.is-expanded") ||
      !fromComposer ||
      !root ||
      !root.closest('[data-entry="work"]') ||
      !root.getClientRects().length ||
      stopButton.disabled ||
      stopButton.hidden ||
      !["working", "retrying", "waiting", "pausing", "compacting"].includes(kind)
    )
      return;
    if (
      [
        ...document.querySelectorAll(
          'dialog[open], [role="dialog"], [role="menu"], #settings-entry, #artifact-drawer, .rp-usage-card'
        )
      ].some((node) => node.getClientRects().length)
    )
      return;
    if (
      window.matchMedia("(max-width: 1279px)").matches &&
      !document.body.classList.contains("output-collapsed")
    )
      return;
    event.preventDefault();
    void interrupt();
  });

  return {
    render,
    interrupt,
    /** Whether Main is waiting on its Subagents rather than working itself. */
    waiting: () => phase()?.kind === "waiting",
    reset() {
      stopTicker();
    }
  };
}
