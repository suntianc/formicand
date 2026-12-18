import { onMotionPreferenceChange, playMotion, reducedMotion } from "../ui/motion.js";

/** How long a command that fits its slot stays before the next one. */
const DWELL_MS = 4000;
/** How long a long command rests at its start and at its end. */
const REST_MS = 1500;
/** How fast a long command travels through its slot. */
const PIXELS_PER_SECOND = 40;

/**
 * The line under the composer that names the selected conversation's running
 * background jobs: 后台任务, then one command in a fixed slot. Several jobs
 * take turns; a command wider than the slot rests, travels to its end, rests
 * again, and then gives way to the next. With reduced motion nothing moves:
 * a long command ends in an ellipsis and the hover title lists every command.
 * The cycle runs only while the page is visible.
 */
export function createBackgroundJobs({ $, state }) {
  const root = $("#composer-jobs");
  const slot = root.querySelector(".composer-jobs-window");
  const text = root.querySelector("[data-jobs-command]");
  const all = root.querySelector("[data-jobs-all]");
  let jobs = [];
  let index = 0;
  let timer;
  let motion;
  // Bumped on every stop, so a timer or animation of a replaced cycle cannot
  // advance the one that replaced it.
  let generation = 0;

  function stop() {
    generation += 1;
    clearTimeout(timer);
    timer = undefined;
    motion?.cancel();
    motion = undefined;
  }

  function later(ms, next) {
    const current = generation;
    timer = setTimeout(() => {
      timer = undefined;
      if (current === generation) next();
    }, ms);
  }

  function show(position, { enter }) {
    stop();
    index = position % jobs.length;
    text.textContent = jobs[index].command;
    slot.removeAttribute("data-scroll");
    if (document.hidden) return;
    const still = reducedMotion();
    if (enter && !still) playMotion(text, "ticker");
    // Measured while the command is still clipped to the slot.
    const overflow = still ? 0 : text.scrollWidth - text.clientWidth;
    if (overflow > 0) {
      slot.dataset.scroll = "start";
      later(REST_MS, () => travel(overflow));
    } else if (jobs.length > 1) later(DWELL_MS, () => show(index + 1, { enter: true }));
  }

  function travel(overflow) {
    const current = generation;
    slot.dataset.scroll = "moving";
    motion = playMotion(text, "marquee", {
      frames: [{ transform: "none" }, { transform: `translateX(${-overflow}px)` }],
      duration: (overflow / PIXELS_PER_SECOND) * 1000
    });
    motion.finished.then(
      () => {
        if (current !== generation) return;
        slot.dataset.scroll = "end";
        later(REST_MS, () => show(index + 1, { enter: jobs.length > 1 }));
      },
      // A cancelled run belongs to a cycle that stop() already replaced.
      () => undefined
    );
  }

  /** Follow the selected conversation's running jobs; an unchanged list keeps its cycle. */
  function render() {
    const detail = state.detail?.task?.taskId === state.selected ? state.detail : undefined;
    const running = (detail?.jobs || []).filter((job) => job.state === "running");
    const same =
      running.length === jobs.length && running.every((job, position) => job.jobId === jobs[position].jobId);
    if (same) return;
    const shown = jobs[index]?.jobId;
    jobs = running;
    root.hidden = !jobs.length;
    root.title = jobs.map((job) => job.command).join("\n");
    all.textContent = jobs.map((job) => job.command).join("; ");
    if (!jobs.length) {
      stop();
      text.textContent = "";
      slot.removeAttribute("data-scroll");
      return;
    }
    const kept = jobs.findIndex((job) => job.jobId === shown);
    if (kept < 0) {
      show(0, { enter: shown !== undefined });
      return;
    }
    // The command on screen keeps its place. A lone command that fit had no
    // cycle running; with company it starts taking turns now.
    index = kept;
    if (timer === undefined && motion === undefined) show(index, { enter: false });
  }

  /** Start again from the current command, for a page that shows again or a changed motion setting. */
  function restart() {
    if (!jobs.length) return;
    if (document.hidden) stop();
    else show(index, { enter: false });
  }

  document.addEventListener("visibilitychange", restart);
  onMotionPreferenceChange(restart);
  return { render };
}
