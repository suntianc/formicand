// Draws a Word document as pages with docx-preview. The pages live in a shadow
// root, so the document's styles and the app's never meet. Loaded only when a
// .docx opens in the preview.
import { renderAsync } from "docx-preview";

/** Symbol and Wingdings bullets sit in the private-use area; without those fonts they show as boxes. */
const BULLETS = {
  "": "▪",
  "": "◦",
  "": "•",
  "": "➢",
  "": "■",
  "": "❖",
  "": "✓"
};
const BULLET_CHARS = new RegExp(`[${Object.keys(BULLETS).join("")}]`, "g");
const GAP = 16;
const FRAME = `
:host { display: block; }
.docx-wrapper { background: transparent; padding: ${GAP}px; display: flex; flex-flow: column; align-items: center; gap: ${GAP}px; }
.docx-wrapper > section.docx { margin: 0; box-shadow: 0 1px 3px rgb(0 0 0 / 0.18), 0 0 0 1px rgb(0 0 0 / 0.06); }
`;

/**
 * Renders `bytes` into `host`. Links to the web open outside the app; links
 * inside the document scroll to their target; anything else loses its link.
 * The pages shrink to the host's width and follow it when the drawer resizes.
 */
export async function renderDocx(bytes, host) {
  const root = host.attachShadow({ mode: "open" });
  const styles = document.createElement("div");
  const body = document.createElement("div");
  const frame = document.createElement("style");
  frame.textContent = FRAME;
  root.append(styles, frame, body);
  await renderAsync(bytes, body, styles, {
    className: "docx",
    inWrapper: true,
    breakPages: true,
    ignoreLastRenderedPageBreak: true,
    // Embedded fonts would load from object URLs the page's font policy refuses.
    ignoreFonts: true,
    renderHeaders: true,
    renderFooters: true,
    renderFootnotes: true,
    renderEndnotes: true,
    // An embedded HTML chunk would become a same-origin frame.
    renderAltChunks: false,
    renderComments: false,
    renderChanges: false,
    experimental: false
  });
  for (const style of styles.querySelectorAll("style"))
    style.textContent = (style.textContent ?? "").replace(BULLET_CHARS, (char) => BULLETS[char]);
  for (const link of root.querySelectorAll("a[href]")) {
    const href = link.getAttribute("href") ?? "";
    if (href.startsWith("#")) continue;
    if (/^(https?:|mailto:)/i.test(href)) {
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    } else link.removeAttribute("href");
  }
  root.addEventListener("click", (event) => {
    const link = event.target instanceof Element ? event.target.closest("a[href^='#']") : null;
    if (!link) return;
    event.preventDefault();
    root.getElementById(decodeURIComponent(link.getAttribute("href")?.slice(1) ?? ""))?.scrollIntoView();
  });
  fitWidth(host, body.querySelector(".docx-wrapper"));
}

/** Zooms the pages down to the host's width; never above their real size. */
function fitWidth(host, wrapper) {
  if (!(wrapper instanceof HTMLElement)) return;
  let widest = 0;
  let frame = 0;
  const fit = () => {
    frame = 0;
    const width = host.clientWidth;
    // A host moved out of the drawer has no width; it is measured once it is shown again.
    if (!width) return;
    if (!widest) {
      wrapper.style.zoom = "";
      widest = Math.max(
        ...[...wrapper.children].map((page) => (page instanceof HTMLElement ? page.offsetWidth : 0))
      );
    }
    if (widest) wrapper.style.zoom = String(Math.min(1, (width - GAP * 2) / widest));
  };
  new ResizeObserver(() => {
    frame ||= requestAnimationFrame(fit);
  }).observe(host);
  fit();
}
