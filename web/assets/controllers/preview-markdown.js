import { renderMarkdown } from "../markdown.js";
import { decodeFilePath } from "../rich-blocks.js";

const HEADINGS = "h1,h2,h3,h4,h5,h6";

function headingSlug(heading) {
  // Site names shown on hover aren't part of a linked heading's title.
  if (heading.querySelector(".link-chip-host")) {
    heading = heading.cloneNode(true);
    for (const host of heading.querySelectorAll(".link-chip-host")) host.remove();
  }
  return heading.textContent
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}_\-\s]/gu, "")
    .replace(/\s/g, "-");
}

export function renderMarkdownDocument(text) {
  return `<article class="artifact-markdown markdown-body">${renderMarkdown(text, { linkify: "sites", documentAnchors: true, foldCode: false })}</article>`;
}

/** Keep fragment names local to this article, even when they match an application control. */
export function mountMarkdownAnchors(article, content) {
  const links = article.querySelectorAll('a[href^="#"]');
  if (!links.length) return;
  const targets = new Map([["", article]]);
  for (const marker of article.querySelectorAll("[data-markdown-anchor]")) {
    const name = marker.dataset.markdownAnchor;
    const next = marker.nextElementSibling;
    const section = marker.closest(HEADINGS) ?? (next?.matches(HEADINGS) ? next : marker);
    if (!targets.has(name)) targets.set(name, section);
  }

  const duplicates = new Map();
  for (const heading of article.querySelectorAll(HEADINGS)) {
    const slug = headingSlug(heading);
    if (!slug) continue;
    let count = duplicates.get(slug) ?? 0;
    let name = slug;
    while (targets.has(name) && targets.get(name) !== heading) name = `${slug}-${++count}`;
    duplicates.set(slug, count);
    targets.set(name, heading);
  }

  for (const link of links) {
    const fragment = link.getAttribute("href").slice(1);
    const target = targets.get(fragment) ?? targets.get(decodeFilePath(fragment));
    if (!target) {
      link.replaceWith(...link.childNodes);
      continue;
    }
    link.onauxclick = (event) => event.preventDefault();
    link.onclick = (event) => {
      event.preventDefault();
      // The article may be zoomed. Measure both rectangles in viewport pixels
      // and scroll just the reader, never the conversation or the page.
      content.scrollTop += target.getBoundingClientRect().top - content.getBoundingClientRect().top - 16;
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
    };
  }
}
