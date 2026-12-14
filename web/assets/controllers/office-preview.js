/** Word and Excel files the preview draws from their bytes; other Office files keep their extracted text. */
const DRAWN = /\.(docx|xlsx)$/i;
/** Larger files keep the extracted text: parsing them on the page would stall it. */
const MAX_BYTES = 20 * 1024 * 1024;
/** Drawn files kept for switching back between tabs. */
const KEPT = 6;

export function drawsOffice(path, size) {
  return DRAWN.test(String(path)) && !(Number(size) > MAX_BYTES);
}

/**
 * Draws a Word or Excel file into the preview's slot. The renderer loads on
 * first use; the drawn view is kept per file version, so a repaint of the
 * drawer moves it back in instead of parsing the file again. A file that
 * cannot be drawn falls back to the extracted text the slot carries.
 */
export function createOfficePreview({ read }) {
  /** @type {Map<string, { host: HTMLElement, done: Promise<void> }>} */
  const views = new Map();

  function view(key, path) {
    const kept = views.get(key);
    if (kept) {
      // Most recently shown last, so the oldest is dropped first.
      views.delete(key);
      views.set(key, kept);
      return kept;
    }
    const host = document.createElement("div");
    host.className = "office-view-body";
    const entry = { host, done: Promise.resolve() };
    // A failed draw is not kept, so the next opening tries again.
    entry.done = draw(host, path, key).catch((error) => {
      if (views.get(key) === entry) views.delete(key);
      throw error;
    });
    views.set(key, entry);
    while (views.size > KEPT) views.delete(views.keys().next().value);
    return entry;
  }

  async function draw(host, path, key) {
    const blob = await read(key);
    const bytes = await blob.arrayBuffer();
    if (/\.docx$/i.test(path)) {
      const { renderDocx } = await import("../office/docx.js");
      await renderDocx(bytes, host);
    } else {
      const { renderXlsx } = await import("../office/xlsx.js");
      await renderXlsx(bytes, host);
    }
  }

  /** Fills `slot` (rendered with `data-office-view`) with the file read from `key`, its raw URL. */
  function mount(slot, { key, path }) {
    const entry = view(key, path);
    // A sheet fills the drawer by measuring it, so the host is in the drawer while it draws.
    slot.append(entry.host);
    return entry.done.then(
      () => {
        if (entry.host.parentElement === slot) slot.dataset.state = "ready";
      },
      (error) => {
        if (entry.host.parentElement !== slot) return;
        console.warn("Office preview shows the extracted text instead", error);
        const fallback = slot.querySelector("template[data-office-fallback]");
        slot.replaceWith(fallback instanceof HTMLTemplateElement ? fallback.content : "");
      }
    );
  }

  return {
    mount,
    clear() {
      views.clear();
    }
  };
}
