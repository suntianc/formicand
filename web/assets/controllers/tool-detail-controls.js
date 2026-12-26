import { setToolBlockSource } from "../ui/code-blocks.js";
import { stripAnsi } from "../rich-blocks.js";

const scrollBox =
  ":is(.tool-block.is-expanded) :is(.tool-article,.tool-rows,.tool-lines,.tool-table,.tool-fields,.tool-list,.terminal-output,.diff-body,.tool-hits)";

/** One controller per transcript. Store selections by activity key, never tool output. */
export function createToolDetailControls(root, redraw) {
  const choices = new Map();
  const sources = new Map();
  const view = root?.ownerDocument?.defaultView;
  const pending = new Set();
  let frame;
  function schedule(node) {
    if (!view?.requestAnimationFrame) return;
    pending.add(node);
    frame ??= view.requestAnimationFrame(() => {
      frame = undefined;
      const measurements = [...pending]
        .filter((el) => el.isConnected)
        .map((el) => [el, el.scrollHeight - el.scrollTop - el.clientHeight > 4]);
      pending.clear();
      for (const [el, below] of measurements) el.classList.toggle("has-below", below);
    });
  }
  function updateFades() {
    for (const box of root.querySelectorAll(scrollBox)) schedule(box);
  }
  root?.addEventListener(
    "scroll",
    (event) => {
      if (event.target?.matches?.(scrollBox)) schedule(event.target);
    },
    { capture: true, passive: true }
  );
  view?.addEventListener?.("resize", updateFades, { passive: true });

  root?.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-tool-raw],[data-tool-more]");
    const step = button?.closest(".tool-step");
    if (!step) return;
    const key = step.dataset.viewKey;
    const choice = choices.get(key) ?? { raw: false, expanded: new Set() };
    const details = step.querySelector(".tool-details");
    const index = button.dataset.toolMore;
    if (index === undefined) {
      choice.raw = button.getAttribute("aria-pressed") !== "true";
      if (details && choice.raw) details.open = true;
    } else {
      if (choice.expanded.has(Number(index))) choice.expanded.delete(Number(index));
      else choice.expanded.add(Number(index));
    }
    choices.delete(key);
    if (choices.size >= 1024) choices.delete(choices.keys().next().value);
    choices.set(key, choice);
    const split = button.closest(".diff-block")?.dataset.diffView === "split";
    const focused = root.ownerDocument.activeElement === button;
    redraw(key, details?.open);
    if (index !== undefined) {
      const next = step.querySelector(`[data-tool-more="${Number(index)}"]`);
      const block = next?.closest(".tool-block");
      if (!block) return;
      if (split) block.querySelector('button[data-diff-view="split"]')?.click();
      if (focused && next !== button) next.focus({ preventScroll: true });
      const box = block.querySelector(scrollBox);
      if (box && block.querySelector(".is-tail")) box.scrollTop = box.scrollHeight;
      if (box) schedule(box);
    }
  });

  return {
    get: (key) => choices.get(key),
    clear: () => {
      choices.clear();
      sources.clear();
    },
    prepare(key, sections) {
      if (sections.some((part) => part.kind === "terminal" || part.kind === "diff"))
        sources.set(key, sections);
    },
    bind() {
      if (!root) return;
      if (sources.size) {
        for (const block of root.querySelectorAll(
          ".tool-block > .terminal-block,.tool-block > .diff-block"
        )) {
          const sections = sources.get(block.closest(".tool-step").dataset.viewKey);
          const part = sections?.[block.parentElement.dataset.toolPart];
          if (part) setToolBlockSource(block, part.kind === "terminal" ? stripAnsi(part.text) : part.text);
        }
        sources.clear();
      }
      if (choices.size) updateFades();
    }
  };
}
