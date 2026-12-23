import { cachedSourceIcon, prefetchSourceIcon, sourceIcon } from "../link-previews.js";
import { fingerprint } from "./fingerprint.js";
import { escapeHtml as esc } from "./html.js";
import { icon } from "./icons.js";
import { letterMark } from "./letter-mark.js";
import { browserMark } from "./browser-session.js";
import { ui } from "./language.js";
import { createMenu } from "./menu.js";

const SOURCES_SHOWN = 3;
const SOURCES_FADING = 2;
const STACK_SIZE = SOURCES_SHOWN + SOURCES_FADING;

function showIcon(mark, src) {
  const image = new Image();
  image.alt = "";
  image.src = src;
  mark.replaceChildren(image);
}

// Both conversation views reuse settled markup. Observe only mounted marks so
// closed menus and offscreen history don't start extra preview requests.
if (globalThis.customElements && !customElements.get("formicand-source-mark")) {
  const viewport = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting || !target.isConnected) continue;
      const url = target.dataset.url;
      sourceIcon(url).then((icon) => {
        if (!icon || !target.isConnected || target.dataset.url !== url) return;
        // A menu row that retried a failed icon also updates its stack mark.
        const sources = target.closest(".reply-sources");
        for (const mark of sources.querySelectorAll(`.reply-source-mark[data-url="${CSS.escape(url)}"]`)) {
          viewport.unobserve(mark);
          showIcon(mark, icon);
        }
      });
    }
  });
  customElements.define(
    "formicand-source-mark",
    class extends HTMLElement {
      connectedCallback() {
        const icon = cachedSourceIcon(this.dataset.url);
        if (icon) showIcon(this, icon);
        else viewport.observe(this);
      }
      disconnectedCallback() {
        viewport.unobserve(this);
      }
    }
  );
}

function sourceMark({ url, host, page }, index = 0) {
  const fade = index >= SOURCES_SHOWN ? ` is-fading-${index - SOURCES_SHOWN + 1}` : "";
  if (page) return '<span class="reply-source-mark' + fade + '">' + browserMark(page) + "</span>";
  return `<formicand-source-mark class="reply-source-mark${fade}" data-url="${esc(url)}" aria-hidden="true">${letterMark(host)}</formicand-source-mark>`;
}

/** Main wraps Pi events in runtime records. Queen delivers each step directly. */
function turnSources(events, limit = Infinity) {
  const sources = new Map();
  for (const record of events) {
    const step = record.type === "runtime_event" ? record.payload : record;
    if (step?.type !== "tool_execution_end" || step.toolName !== "visit" || step.isError) continue;
    // Older hosts may still carry the final address in the tool result alone.
    const source = step.source ?? step.result?.details;
    const url = source?.url;
    if (typeof url !== "string" || sources.has(url) || !/^https?:\/\//i.test(url)) continue;
    const parsed = URL.parse(url);
    if (!parsed || parsed.username || parsed.password) continue;
    const host = parsed.hostname.replace(/^www\./, "");
    const title = typeof source.title === "string" ? source.title.trim() : "";
    sources.set(url, { url, host, title });
    if (sources.size === limit) break;
  }
  return [...sources.values()];
}

/** Warm only the marks the reply bar will display. Other rows stay lazy. */
export function prefetchSourceIcons(visits) {
  for (const { url, title } of turnSources(visits, STACK_SIZE)) prefetchSourceIcon(url, title);
}

/** List successful reads in visit order. Each page counts once, including long pages read in parts. */
export function replySources(events, key, pages = [], original) {
  const sources = turnSources(events);
  for (const page of pages) {
    if (sources.some((source) => source.url === page.url)) continue;
    sources.push({
      url: page.url,
      title: page.title,
      host: URL.parse(page.url).hostname,
      page: page.url === original?.url ? original : page
    });
  }
  if (!sources.length) return "";
  const marks = sources.slice(0, STACK_SIZE).map(sourceMark).reverse().join("");
  const rows = sources
    .map(
      (source) =>
        `<a class="reply-source" href="${esc(source.url)}" target="_blank" rel="noopener noreferrer" title="${esc(source.url)}">${sourceMark(source)}<span class="reply-source-text"><strong>${esc(source.title || source.host)}</strong><small aria-hidden="true">${esc(source.host)}</small></span>${icon("arrow-up-right")}</a>`
    )
    .join("");
  const label = sources.length === 1 ? ui("1 个来源") : ui`${sources.length} 个来源`;
  // Keep an open list across repaints, but replace it if a reply's sources change.
  const owned = esc(`${key}:sources:${fingerprint(sources)}`);
  return `<span class="reply-sources ui-menu-anchor" data-view-key="${owned}" data-ui-owned="sources"><button type="button" class="reply-action reply-sources-chip" data-reply-sources aria-expanded="false"><span class="reply-source-stack" aria-hidden="true">${marks}</span><span>${esc(label)}</span>${icon("more")}</button><span class="ui-menu reply-sources-menu" role="group" aria-label="${esc(label)}" hidden><strong class="reply-source-title">${esc(label)}</strong>${rows}</span></span>`;
}

function placeMenu(list, chip, menu) {
  menu.style.maxHeight = "";
  const bounds = list.getBoundingClientRect();
  const anchor = chip.getBoundingClientRect();
  const below = bounds.bottom - anchor.bottom - 12;
  const above = anchor.top - bounds.top - 12;
  const upwards = menu.offsetHeight > below && above > below;
  menu.classList.toggle("is-above", upwards);
  menu.style.maxHeight = Math.min(320, Math.max(0, upwards ? above : below)) + "px";
}

/** Only the open reply needs a menu controller, even in a long conversation. */
export function installReplySources(list) {
  let current;
  const dismiss = () => {
    const menu = current;
    current = undefined;
    menu?.dispose();
  };
  list?.addEventListener("click", (event) => {
    const chip = event.target.closest?.("[data-reply-sources]");
    if (!chip) return;
    const panel = chip.nextElementSibling;
    const wasOpen = !panel.hidden;
    dismiss();
    if (wasOpen) return;
    current = createMenu(chip, panel, {
      toggleOnClick: false,
      onOpen: () => placeMenu(list, chip, panel),
      onClose: dismiss
    });
    current.open();
  });
}
