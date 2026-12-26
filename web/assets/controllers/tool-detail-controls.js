import { setToolBlockSource } from "../ui/code-blocks.js";
import { sourceKey, stripAnsi } from "../rich-blocks.js";
import { reconcileMarkup } from "../ui/reconcile.js";
import { lineList } from "./preview-lines.js";

const scrollBox =
  ":is(.tool-block.is-expanded) :is(.tool-article,.tool-rows,.tool-lines,.tool-table,.tool-fields,.tool-list,.terminal-output,.diff-body,.tool-hits,.tool-pictures)";

/** One controller per transcript. Store selections by activity key, never tool output. */
export function createToolDetailControls(root, redraw) {
  const choices = new Map();
  const sources = new Map();
  const lists = new Map();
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
  // The browser learns the dimensions of the pictures after the first layout.
  root?.addEventListener(
    "load",
    (event) => {
      const gallery = event.target.closest?.(".tool-block.is-expanded > .tool-pictures");
      if (gallery) schedule(gallery);
    },
    true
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
      lists.clear();
    },
    prepare(key, sections) {
      if (sections.some((part) => part.kind === "terminal" || part.kind === "diff" || part.kind === "code"))
        sources.set(key, sections);
      // Keep the markup stable through streaming. Only a newly mounted list
      // needs a source and an observer, just like the file reader.
      return (index, identity, options) => {
        lists.set(`${key}:${index}`, options);
        const stamp = sourceKey(identity);
        return `<span data-tool-lines data-view-key="lines:${stamp}" data-ui-owned="lines:${stamp}"></span>`;
      };
    },
    bind() {
      if (!root) return;
      if (sources.size) {
        for (const block of root.querySelectorAll(
          ".tool-block > :is(.terminal-block, .diff-block, .tool-code)"
        )) {
          const sections = sources.get(block.closest(".tool-step").dataset.viewKey);
          const part = sections?.[block.parentElement.dataset.toolPart];
          if (part) setToolBlockSource(block, part.kind === "terminal" ? stripAnsi(part.text) : part.text);
        }
        sources.clear();
      }
      if (lists.size) {
        for (const host of root.querySelectorAll("[data-tool-lines]:empty")) {
          const key = host.closest(".tool-step").dataset.viewKey;
          const index = host.closest(".tool-block").dataset.toolPart;
          const options = lists.get(`${key}:${index}`);
          if (!options) continue;
          reconcileMarkup(host, lineList({ ...options, viewport: host.closest(scrollBox) }));
          if (host.closest(".is-tail")) host.firstElementChild.reveal(options.count - 1);
        }
        lists.clear();
      }
      if (choices.size) updateFades();
    }
  };
}
