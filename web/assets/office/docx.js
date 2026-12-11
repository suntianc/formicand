// Draws a Word document for reading in the drawer with docx-preview: the
// document's own text, colors and tables in one column, without the page
// sheets and margins a printer needs. It lives in a shadow root, so the
// document's styles and the app's never meet. Loaded only when a .docx opens.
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
const FRAME = `
:host { display: block; }
section.docx { width: auto !important; min-height: 0 !important; max-width: 760px; margin: 0 auto; padding: 28px 32px !important; overflow-x: auto; background: #fff; }
section.docx + section.docx { padding-top: 0 !important; }
.docx img { max-width: 100%; height: auto !important; }
.docx p[style*="border-left"] { padding-left: 0.6em; }
.docx p[style*="border-right"] { padding-right: 0.6em; }
`;
/** Families a Mac or a phone may lack, and what stands in for each kind. */
const MONO = /consolas|courier|menlo|monaco|mono|code|lucida console|fixedsys/i;
const SERIF =
  /times|georgia|cambria|garamond|palatino|serif|宋|仿宋|楷|song|simsun|fangsong|kai|mincho|batang|ming/i;
const STAND_IN = {
  mono: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
  serif: '"Times New Roman", Times, "Songti SC"',
  sans: '"Helvetica Neue", Arial'
};

/**
 * Renders `bytes` into `host`. Links to the web open outside the app; links
 * inside the document scroll to their target; anything else loses its link.
 */
export async function renderDocx(bytes, host) {
  host.classList.add("office-doc");
  const root = host.attachShadow({ mode: "open" });
  const styles = document.createElement("div");
  const body = document.createElement("div");
  const frame = document.createElement("style");
  frame.textContent = FRAME;
  root.append(styles, frame, body);
  await renderAsync(bytes, body, styles, {
    className: "docx",
    // One column to read: no page sheets, page sizes, page breaks, or the headers and footers printed on each page.
    inWrapper: false,
    ignoreWidth: true,
    ignoreHeight: true,
    breakPages: false,
    // Embedded fonts would load from object URLs the page's font policy refuses.
    ignoreFonts: true,
    renderHeaders: false,
    renderFooters: false,
    renderFootnotes: true,
    renderEndnotes: true,
    // An embedded HTML chunk would become a same-origin frame.
    renderAltChunks: false,
    renderComments: false,
    renderChanges: false,
    experimental: false
  });
  for (const style of styles.querySelectorAll("style"))
    style.textContent = (style.textContent ?? "")
      .replace(BULLET_CHARS, (char) => BULLETS[char])
      .replace(/font-family:\s*([^;}]+)/g, (_, families) => `font-family: ${withStandIn(families)}`);
  for (const node of body.querySelectorAll("[style*='font-family']"))
    if (node instanceof HTMLElement) node.style.fontFamily = withStandIn(node.style.fontFamily);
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
}

/**
 * Puts system families of the same kind right after the document's first
 * family, so a Calibri or Consolas the machine lacks reads as a sans or a
 * monospace and not as the Chinese font named after it.
 */
function withStandIn(families) {
  const list = families.trim();
  const first = list.split(",")[0] ?? "";
  const kind = MONO.test(first) ? "mono" : SERIF.test(first) ? "serif" : "sans";
  const comma = list.indexOf(",");
  return comma < 0
    ? `${list}, ${STAND_IN[kind]}`
    : `${list.slice(0, comma)}, ${STAND_IN[kind]}${list.slice(comma)}`;
}
