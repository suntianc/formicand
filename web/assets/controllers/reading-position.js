// Only view coordinates are saved. A rewritten file starts at the beginning.
// Limit storage to this tab and the 60 most recently read files.
const KEY = "formicand.reader";
const LIMIT = 60;
const number = (value, max = 1e8) => (Number.isFinite(value) ? Math.max(0, Math.min(value, max)) : 0);

function restore(value) {
  return {
    top: number(value?.top),
    left: number(value?.left),
    sheet: number(value?.sheet),
    x: number(value?.x),
    y: number(value?.y),
    page: Math.trunc(number(value?.page, 10000)),
    // A long preview is drawn as it scrolls, so its place is kept as a row, not a height.
    line: Number.isInteger(value?.line) && value.line >= 0 ? value.line : undefined,
    shift: Number.isFinite(value?.shift) ? Math.max(-1e5, Math.min(value.shift, 1e5)) : 0,
    zoom: Math.min(300, Math.max(50, number(value?.zoom) || 100))
  };
}

export function createReadingPositions() {
  const files = new Map();
  let current;
  try {
    const entries = JSON.parse(sessionStorage.getItem(KEY) || "[]");
    if (Array.isArray(entries))
      for (const entry of entries.slice(-LIMIT)) {
        if (typeof entry?.key !== "string" || typeof entry.version !== "string") continue;
        files.set(entry.key, {
          key: entry.key,
          version: entry.version,
          source: entry.source === true,
          rendered: restore(entry.rendered),
          raw: restore(entry.raw)
        });
      }
    // eslint-disable-next-line no-restricted-syntax -- unreadable preferences never block opening a file
  } catch {
    /* Start with a fresh in-memory store. */
  }

  function file(key, version) {
    const previous = files.get(key);
    if (previous?.version === version) return previous;
    return { key, version, source: false, rendered: restore(), raw: restore() };
  }

  function track(entry) {
    files.delete(entry.key);
    files.set(entry.key, entry);
    if (files.size > LIMIT) files.delete(files.keys().next().value);
  }

  const inner = (content) =>
    content.querySelector(".reader-html")?.contentDocument?.scrollingElement ??
    content.querySelector(".office-sheet-grid");

  function save() {
    if (!current) return;
    const { content, position, entry, ready } = current;
    if (ready) {
      position.top = content.scrollTop;
      position.left = content.scrollLeft;
      const list = content.querySelector("formicand-lines");
      const spot = list?.count ? list.at(content.getBoundingClientRect().top) : undefined;
      position.line = spot?.index;
      position.shift = spot?.shift ?? 0;
      const child = inner(content);
      if (child) {
        position.x = child.scrollLeft;
        position.y = child.scrollTop;
        position.sheet = Number(
          content.querySelector('[data-sheet][aria-selected="true"]')?.dataset.sheet ?? 0
        );
      }
    }
    track(entry);
    try {
      sessionStorage.setItem(KEY, JSON.stringify([...files.values()]));
      // eslint-disable-next-line no-restricted-syntax -- in private windows the in-memory copy still works
    } catch {
      /* Storage is optional. */
    }
  }
  window.addEventListener("pagehide", save);

  function leave() {
    save();
    current = null;
  }

  function mount(content, entry, position) {
    track(entry);
    const visit = { content, entry, position, ready: false };
    current = visit;
    return () => {
      if (current !== visit || !content.isConnected || visit.ready) return;
      visit.ready = true;
      const tab = content.querySelector(`[data-sheet="${position.sheet}"]`);
      if (tab && tab.getAttribute("aria-selected") !== "true") tab.click();
      const child = inner(content);
      if (child) child.scrollTo(position.x, position.y);
      content.scrollTo(position.left, position.top);
      if (position.line === undefined) return;
      const row = content.querySelector("formicand-lines")?.reveal(position.line);
      if (row)
        content.scrollTop +=
          row.getBoundingClientRect().top - content.getBoundingClientRect().top + position.shift;
    };
  }
  return { file, mount, leave, track };
}
