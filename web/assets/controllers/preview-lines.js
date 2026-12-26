import { colourLines } from "../ui/highlight.js";

/**
 * A long preview (code, a diff, a table) shown as one scroll instead of pages.
 * Only the first chunk is drawn with the drawer; the others are drawn as they
 * near the view, and syntax colours follow while the page is idle, so a 1 MB
 * file opens as fast as a short one. Searching and jumping to a line work on
 * the rows themselves, not on what happens to be drawn.
 */

const CHUNK = 100;
// Colours of the last few files, so switching between source and preview
// or between tabs does not colour the same file again.
const KEPT = 4;
const colourings = new Map();
// Markup waiting for its element to connect: the drawer is drawn from a string.
const KEPT_SOURCES = 16;
const sources = new Map();
let nextId = 0;

function colouring(language, code) {
  const key = `${language}\n${code}`;
  let entry = colourings.get(key);
  if (entry === undefined) entry = colourLines(language, code) ?? null;
  colourings.delete(key);
  colourings.set(key, entry);
  if (colourings.size > KEPT) colourings.delete(colourings.keys().next().value);
  return entry ?? undefined;
}

/** Lines of the coloured code a chunk needs before it can be drawn in colour. */
function needed(source, start, end) {
  if (!source.lineOf) return end;
  for (let i = end - 1; i >= start; i--) if (source.lineOf[i] >= 0) return source.lineOf[i] + 1;
  return 0;
}

function rows(source, start, end) {
  const coloured = source.colours?.lines;
  let html = "";
  for (let i = start; i < end; i++) {
    const line = source.lineOf ? source.lineOf[i] : i;
    html += source.row(i, line >= 0 ? coloured?.[line] : undefined);
  }
  return html;
}

function chunk(source, start, filled) {
  const end = Math.min(source.count, start + source.size);
  const tag = source.tag;
  if (!filled)
    return `<${tag} data-chunk="${start}" data-pending style="--rows:${end - start}">${source.gap(end - start)}</${tag}>`;
  const plain = source.colours && source.colours.lines.length < needed(source, start, end);
  return `<${tag} data-chunk="${start}"${plain ? " data-plain" : ""}>${rows(source, start, end)}</${tag}>`;
}

/**
 * Markup for `count` rows; `row(i, coloured)` draws row i, given its coloured
 * code once ready. `texts(i)` lists the searchable text of row i (row −1 is a
 * table's header when `head` is set) and `cells(rowElement)` the elements that
 * show those texts, in the same order. `colour` colours `code` in `language`;
 * `lineOf[i]` is the line of `code` row i shows (−1: none), all rows by default.
 * `open`/`close` wrap the chunks; `tag` and `gap(n)` make a pending chunk.
 * A `viewport` keeps a long tool result bounded even as the user scrolls
 * through it. The file reader keeps rendered chunks for search and selection.
 */
export function lineList({ count, row, texts, cells, attrs = "", open = "", close = "", colour, ...rest }) {
  const source = {
    count,
    row,
    texts,
    cells,
    size: CHUNK,
    tag: "div",
    gap: () => "",
    head: false,
    lineOf: colour?.lineOf,
    ...rest
  };
  if (colour) {
    // Conversation results live only with the expanded tool. They do not
    // enter the file reader's cross-tab colouring cache.
    source.colours = source.viewport
      ? colourLines(colour.language, colour.code)
      : colouring(colour.language, colour.code);
    // Colour the first chunk with the drawer unless that takes too long (a minified file).
    const until = performance.now() + 12;
    source.colours?.advance(needed(source, 0, Math.min(count, source.size)), () => performance.now() > until);
  }
  const id = String(++nextId);
  sources.set(id, source);
  if (sources.size > KEPT_SOURCES) sources.delete(sources.keys().next().value);
  let chunks = "";
  for (let start = 0; start < count; start += source.size) chunks += chunk(source, start, start === 0);
  return `<formicand-lines data-lines="${id}" ${attrs}>${open}${chunks}${close}</formicand-lines>`;
}

function scroller(node) {
  for (let parent = node.parentElement; parent; parent = parent.parentElement) {
    const { overflowY } = getComputedStyle(parent);
    if (overflowY === "auto" || overflowY === "scroll") return parent;
  }
  return null;
}

function idle(callback) {
  if (window.requestIdleCallback) {
    const id = requestIdleCallback(callback, { timeout: 400 });
    return () => cancelIdleCallback(id);
  }
  const id = setTimeout(() => callback({ timeRemaining: () => 8 }), 16);
  return () => clearTimeout(id);
}

// Node tests import the markup builders without a DOM.
class PreviewLines extends (globalThis.HTMLElement ?? Object) {
  connectedCallback() {
    this.source ??= sources.get(this.dataset.lines);
    sources.delete(this.dataset.lines);
    if (!this.source) return;
    const { viewport } = this.source;
    this.observer = new IntersectionObserver(
      (entries) => {
        // Read selection once, before changing any chunks. Never discard a
        // selection in progress, including when dragging beyond the viewport.
        const keep = viewport && !window.getSelection()?.isCollapsed;
        const active = viewport && this.ownerDocument.activeElement;
        for (const { target, isIntersecting, boundingClientRect } of entries) {
          if (isIntersecting) {
            if (target.hasAttribute("data-pending")) this.fill(target);
          } else if (viewport && target.hasChildNodes() && boundingClientRect.height > 0) {
            // Keep the measured height without forcing layout during a scroll.
            if (keep || target.contains(active)) continue;
            target.style.height = `${boundingClientRect.height}px`;
            target.setAttribute("data-pending", "");
            target.removeAttribute("data-plain");
            target.replaceChildren();
          }
        }
      },
      { root: viewport || scroller(this), rootMargin: viewport ? "160px 0px" : "100% 0px" }
    );
    for (const node of this.querySelectorAll(viewport ? "[data-chunk]" : "[data-chunk][data-pending]"))
      this.observer.observe(node);
    this.schedule();
  }

  disconnectedCallback() {
    this.observer?.disconnect();
    this.cancel?.();
    this.cancel = undefined;
  }

  /** Rows (−1 for a table header) that can be searched. */
  get first() {
    return this.source?.head ? -1 : 0;
  }
  get count() {
    return this.source?.count ?? 0;
  }
  texts(index) {
    return this.source.texts(index);
  }

  fill(node) {
    const { source } = this;
    const start = Number(node.dataset.chunk);
    const end = Math.min(source.count, start + source.size);
    if (!source.viewport) this.observer.unobserve(node);
    node.removeAttribute("data-pending");
    node.removeAttribute("style");
    node.innerHTML = rows(source, start, end);
    node.toggleAttribute(
      "data-plain",
      Boolean(source.colours) && source.colours.lines.length < needed(source, start, end)
    );
    if (this.marked >= start && this.marked < end)
      node.children[this.marked - start].classList.add("is-target");
    this.schedule();
  }

  /** Colours drawn chunks while the page is idle, in order, a few milliseconds at a time. */
  schedule() {
    const { colours } = this.source;
    if (!colours || this.cancel || !this.querySelector("[data-chunk][data-plain]")) return;
    this.cancel = idle((deadline) => {
      this.cancel = undefined;
      if (!this.isConnected) return;
      const plain = [...this.querySelectorAll("[data-chunk][data-plain]")];
      const ends = plain.map((node) => {
        const start = Number(node.dataset.chunk);
        return needed(this.source, start, Math.min(this.source.count, start + this.source.size));
      });
      const until = performance.now() + 10;
      colours.advance(Math.max(...ends), () => performance.now() > until || deadline.timeRemaining() < 1);
      plain.forEach((node, i) => {
        if (colours.lines.length < ends[i]) return;
        const start = Number(node.dataset.chunk);
        this.fill(node);
        this.onpaint?.(start, start + this.source.size);
      });
      this.schedule();
    });
  }

  /** The element of row `index`, drawing its chunk first if needed. */
  reveal(index) {
    if (index < 0) return this.querySelector("thead tr");
    const { source } = this;
    if (!source || index >= source.count) return undefined;
    const start = index - (index % source.size);
    const node = this.querySelector(`[data-chunk="${start}"]`);
    if (node.hasAttribute("data-pending")) this.fill(node);
    return node.children[index - start];
  }

  /** The row at viewport height `y`, and how far `y` is below its top, to come back to later. */
  at(y) {
    const chunks = this.querySelectorAll("[data-chunk]");
    const last = (list, top) => {
      let low = 0;
      let high = list.length - 1;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (top(list[middle]) <= y) low = middle;
        else high = middle - 1;
      }
      return low;
    };
    const box = (node) => node.getBoundingClientRect().top;
    const node = chunks[last(chunks, box)];
    const start = Number(node.dataset.chunk);
    if (node.hasAttribute("data-pending")) {
      const { top, height } = node.getBoundingClientRect();
      const rows = Number(node.style.getPropertyValue("--rows"));
      const index = Math.min(rows - 1, Math.max(0, Math.floor(((y - top) / height) * rows)));
      return { index: start + index, shift: 0 };
    }
    const row = last(node.children, box);
    return { index: start + row, shift: y - box(node.children[row]) };
  }

  /** Marks row `index` as the one a link pointed at. */
  mark(index) {
    const row = this.reveal(index);
    if (!row) return undefined;
    for (const previous of this.querySelectorAll(".is-target")) previous.classList.remove("is-target");
    this.marked = index;
    row.classList.add("is-target");
    return row;
  }

  /** A range over `length` characters at `start` of text `cell` in row `index`. */
  range(index, cell, start, length) {
    const target = this.source.cells(this.reveal(index))[cell];
    if (!target) return undefined;
    const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let offset = 0;
    let begun = false;
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const end = offset + node.length;
      if (!begun && start < end) {
        range.setStart(node, start - offset);
        begun = true;
      }
      if (begun && start + length <= end) {
        range.setEnd(node, start + length - offset);
        return range;
      }
      offset = end;
    }
    return undefined;
  }
}

if (globalThis.customElements && !customElements.get("formicand-lines"))
  customElements.define("formicand-lines", PreviewLines);
