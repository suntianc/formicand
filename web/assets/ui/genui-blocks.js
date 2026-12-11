import { fallback } from "../genui/fallback.js";
import { parseUiSource } from "../genui/spec.js";

/**
 * Draws the ```ui blocks a personal Agent reply carries (see genuiBlock in
 * rich-blocks.js) as soon as their fence closes, and again when the theme
 * changes, keeping what the reader set. A drawn block whose reply is
 * re-rendered elsewhere (the streamed answer becoming the settled reply)
 * moves its view into the new block rather than drawing it again. The renderer and the chart libraries
 * load on the first block. A block's send button asks its host to send the
 * text by dispatching `genui-send`; the host answers with a promise in
 * `event.detail.result` that resolves true once the text was sent.
 */

let rendererLoad;
function loadRenderer() {
  rendererLoad ??= import("../genui/render.js").catch((error) => {
    rendererLoad = undefined;
    throw error;
  });
  return rendererLoad;
}

const theme = () => (document.documentElement.dataset.theme === "light" ? "light" : "dark");

/** What each drawn block holds across redraws: its live view and the buttons already sent. */
const blocks = new WeakMap();

async function draw(figure) {
  const record = blocks.get(figure) ?? { sent: new Map() };
  blocks.set(figure, record);
  const wanted = theme();
  if (record.drawing || record.theme === wanted) return;
  record.drawing = true;
  const canvas = figure.querySelector("[data-genui-canvas]");
  const source = figure.querySelector("[data-genui-source]").textContent;
  try {
    let spec;
    try {
      spec = parseUiSource(source);
    } catch (error) {
      canvas.replaceChildren(fallback(`JSON 解析失败：${error.message}`, source));
      record.theme = wanted;
      return;
    }
    const { renderUi } = await loadRenderer();
    if (!figure.isConnected) return;
    const values = record.handle?.values();
    record.handle?.dispose();
    record.handle = undefined;
    const onSend = async (text) => {
      const detail = { text, result: undefined };
      figure.dispatchEvent(new CustomEvent("genui-send", { bubbles: true, detail }));
      return detail.result ? await detail.result : false;
    };
    try {
      record.handle = await renderUi(canvas, spec, { values, sent: record.sent, onSend });
    } catch (error) {
      canvas.replaceChildren(fallback(error.message, source));
    }
    record.theme = wanted;
  } catch (error) {
    // The renderer failed to load; the next mutation or theme change tries again.
    canvas.replaceChildren(fallback(error.message, source));
  } finally {
    record.drawing = false;
  }
  if (record.theme !== theme() && figure.isConnected) void draw(figure);
}

/** A block that left the page stops its charts' listeners. */
function release(figure) {
  const record = blocks.get(figure);
  if (!record?.handle || figure.isConnected) return;
  record.handle.dispose();
  record.handle = undefined;
  record.theme = undefined;
}

/** Moves a removed block's drawn view into a new block with the same source. */
function adopt(figure, removed) {
  if (!figure.isConnected || blocks.has(figure)) return;
  const owned = figure.getAttribute("data-ui-owned");
  for (const old of removed) {
    const record = blocks.get(old);
    if (old.isConnected || !record?.handle || record.drawing) continue;
    if (old.getAttribute("data-ui-owned") !== owned) continue;
    figure.querySelector("[data-genui-canvas]").replaceWith(old.querySelector("[data-genui-canvas]"));
    blocks.delete(old);
    blocks.set(figure, record);
    removed.delete(old);
    return;
  }
}

export function installGenuiBlocks(root) {
  const target = root.body || root;
  let scheduled = false;
  const removed = new Set();
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      for (const figure of removed) release(figure);
      removed.clear();
      const wanted = theme();
      for (const figure of target.querySelectorAll("[data-genui]"))
        if (blocks.get(figure)?.theme !== wanted) void draw(figure);
    });
  };
  const blocksIn = (nodes) =>
    [...nodes].flatMap((node) =>
      node.nodeType !== 1
        ? []
        : node.matches("[data-genui]")
          ? [node]
          : [...node.querySelectorAll("[data-genui]")]
    );
  new MutationObserver((records) => {
    const added = [];
    for (const record of records) {
      if (record.type === "attributes") {
        // A streaming placeholder becomes the block in place once its fence closes.
        if (record.target.matches("[data-genui]")) added.push(record.target);
        continue;
      }
      for (const figure of blocksIn(record.removedNodes)) removed.add(figure);
      added.push(...blocksIn(record.addedNodes));
    }
    for (const figure of added) adopt(figure, removed);
    if (added.length || removed.size) schedule();
  }).observe(target, { childList: true, subtree: true, attributeFilter: ["data-genui"] });
  new MutationObserver(schedule).observe(document.documentElement, { attributeFilter: ["data-theme"] });
  schedule();
}
