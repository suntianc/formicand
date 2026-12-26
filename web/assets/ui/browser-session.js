import { escapeHtml as esc } from "./html.js";
import { icon } from "./icons.js";
import { letterMark } from "./letter-mark.js";
import { ui } from "./language.js";
import { copyFromButton } from "./copy.js";
import { fingerprint } from "./fingerprint.js";
import { iconPixels } from "../link-previews.js";

const browserIcon = icon("browser-tabs", "browser-icon");

// A saved PNG can come from a browser with the opposite color scheme. Only use
// its alpha as a mask for a single near-black or near-white ink on transparency.
function isStencil(image) {
  const pixels = iconPixels(image);
  let transparent = false;
  let low = 255;
  let high = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < 32) {
      transparent = true;
      continue;
    }
    low = Math.min(low, pixels[i], pixels[i + 1], pixels[i + 2]);
    high = Math.max(high, pixels[i], pixels[i + 1], pixels[i + 2]);
    if (high - low > 24) return false;
  }
  return transparent && low <= high && (high <= 80 || low >= 192);
}

if (globalThis.customElements && !customElements.get("formicand-browser-mark")) {
  customElements.define(
    "formicand-browser-mark",
    class extends HTMLElement {
      connectedCallback() {
        const src = this.dataset.icon;
        if (!src) return;
        delete this.dataset.icon;
        const image = new Image();
        image.alt = "";
        image.onload = () => {
          if (isStencil(image)) {
            this.style.setProperty("--site-icon", `url("${src}")`);
            this.classList.add("is-mono");
            this.replaceChildren();
          } else this.replaceChildren(image);
        };
        // Keep the letter mark if the PNG cannot be decoded.
        image.src = src;
      }
    }
  );
}

export function browserMark(page) {
  if (!page) return browserIcon;
  const host = URL.parse(page.url)?.hostname;
  if (!host) return browserIcon;
  const fallback = letterMark(host.replace(/^www\./, ""));
  if (typeof page.icon !== "string" || !/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(page.icon))
    return `<span class="browser-site-mark" aria-hidden="true">${fallback}</span>`;
  const key = fingerprint([host, page.icon]);
  return `<formicand-browser-mark class="browser-site-mark" data-view-key="favicon:${key}" data-ui-owned="favicon" data-icon="${esc(page.icon)}" aria-hidden="true">${fallback}</formicand-browser-mark>`;
}

export function browserGroup({ tasks, collapsed, limit, row, unseen, rail, keepRows = false }) {
  if (!tasks.length) return "";
  const heading = esc(ui("浏览器"));
  const label = esc(ui("新建浏览器会话"));
  const expanded = !collapsed || rail;
  const renderRows = expanded || keepRows;
  const shown = renderRows ? tasks.slice(0, limit) : [];
  const more =
    renderRows && tasks.length > limit
      ? `<button type="button" class="project-more browser-more" data-browser-more>${esc(ui("展开更多"))}${icon("chevron-down")}</button>`
      : "";
  let badge = "";
  if (collapsed || rail) {
    if (unseen) badge = `<span class="project-unseen" ${unseen}</span>`;
    else if (tasks.some((task) => task.pendingQuestion))
      badge = `<span class="project-question" role="img" aria-label="${esc(ui("有待回答的问题"))}"></span>`;
  }
  return `<section data-view-key="browser" class="project-group browser-group${expanded ? "" : " collapsed"}">
    <div class="project-heading">
      <button class="project-row" type="button" data-browser-toggle aria-expanded="${expanded}" aria-label="${heading}">
        <span class="project-disclosure">${browserIcon}</span><span class="project-name">${heading}</span>
        ${icon(collapsed ? "chevron-right" : "chevron-down", "browser-chevron")}${badge}
      </button>
      <button class="project-create" type="button" data-browser-new aria-label="${label}" title="${label}">${icon("plus")}</button>
    </div>
    <div class="conversation-list" aria-label="${esc(ui("浏览器会话"))}">
      ${
        renderRows
          ? `<div class="project-rail-head">
        <span class="project-rail-name">${heading}</span>
        <button class="project-rail-action" data-browser-new type="button" aria-label="${label}">${icon("plus")}</button>
      </div>
      ${shown.map(row).join("")}${more}`
          : ""
      }
    </div>
  </section>`;
}

export function validPage(page) {
  const url = URL.parse(page?.url);
  return url && ["https:", "http:"].includes(url.protocol) && !url.username && !url.password;
}

export function browserReads(round) {
  return (round.exchanges ?? []).flatMap((exchange) =>
    exchange.messages.flatMap((message) =>
      message.role === "user" ? (message.browserSources ?? []).filter(validPage) : []
    )
  );
}

export function pageLinks(pages) {
  return pages
    .map((page) => {
      const url = esc(page.url);
      const title = esc(page.title || URL.parse(page.url).hostname);
      const coverage =
        page.incomplete === "loading"
          ? ui("页面仍在加载")
          : page.incomplete === "virtualized"
            ? ui("仅含已加载的行")
            : "";
      const action = esc(page.reused ? ui("已引用") : page.saved ? ui("已附上") : ui("已阅读"));
      return `<a class="browser-read" target="_blank" rel="noopener noreferrer" href="${url}" title="${coverage ? esc(coverage) + " · " : ""}${url}">
      ${icon("book-open")}<span>${coverage ? esc(coverage) + " · " : ""}${action}「${title}」${page.truncated ? "…" : ""}</span>${icon("chevron-right")}
    </a>`;
    })
    .join("");
}

export function browserQuotes(sources) {
  const open = esc(ui("打开原网页"));
  return (sources ?? [])
    .map((source, index) => {
      if (!source.quote || !validPage(source)) return "";
      const url = esc(source.url);
      const name = esc(source.title || URL.parse(source.url).hostname);
      return `<aside class="browser-excerpt" data-browser-quote="${index + 1}" data-browser-tab="${esc(source.tabId)}"${index ? " hidden" : ""}>
      <div>
        <span class="browser-note">${index + 1}</span>
        <a href="${url}" target="_blank" rel="noopener noreferrer" title="${open}">${name}</a>
        <button type="button" data-browser-locate>${icon("focus")}${esc(ui("在浏览器中定位"))}${icon("arrow-up-right")}</button>
      </div>
      <blockquote>${esc(source.quote)}</blockquote>
      <a class="browser-fallback" href="${url}" target="_blank" rel="noopener noreferrer" hidden>${open}${icon("arrow-up-right")}</a>
    </aside>`;
    })
    .join("");
}

// Like the extension's checklist, edits are local to the open conversation.
// Keep them across stream updates without changing the assistant's transcript.
function checklist(list, key, checks) {
  if (list.closest(".browser-checklist")) return;
  const rows = [...list.children];
  if (!rows.length || rows.some((row) => !row.classList.contains("task-item"))) return;
  const card = document.createElement("section");
  card.className = "browser-checklist";
  const head = document.createElement("div");
  head.className = "browser-checklist-head";
  const before = list.previousElementSibling;
  if (before?.matches("h1,h2,h3,h4,h5,h6")) head.append(before);
  else {
    const title = document.createElement("strong");
    title.textContent = ui("待办清单");
    head.append(title);
  }
  const count = document.createElement("span");
  const copy = document.createElement("button");
  copy.type = "button";
  copy.title = ui("复制清单");
  copy.setAttribute("aria-label", copy.title);
  copy.innerHTML = icon("copy");
  head.append(count, copy);
  list.before(card);
  card.append(head, list);
  const entries = rows.map((row, i) => {
    const input = row.querySelector("input");
    const label = row.querySelector("span").textContent.trim();
    const id = key + ":" + i + ":" + fingerprint(label);
    input.disabled = false;
    input.setAttribute("aria-label", label);
    input.checked = checks.get(id) ?? input.defaultChecked;
    row.classList.toggle("is-done", input.checked);
    input.addEventListener("change", () => {
      checks.set(id, input.checked);
      row.classList.toggle("is-done", input.checked);
      update();
    });
    return { input, label };
  });
  function update() {
    count.textContent = entries.filter(({ input }) => input.checked).length + " / " + entries.length;
  }
  update();
  copy.addEventListener(
    "click",
    () =>
      void copyFromButton(
        copy,
        entries.map(({ input, label }) => "- [" + (input.checked ? "x" : " ") + "] " + label).join("\n")
      )
  );
}

export function hydrateBrowserReply(article, checks) {
  const body = article.querySelector(".markdown-body");
  if (!body) return;
  body
    .querySelectorAll(":scope > ul.task-list")
    .forEach((list, i) => checklist(list, article.dataset.historyMessage + ":" + i, checks));
  hydrateBrowserCitations(article, body);
}

// Transform only text nodes. Never inject a button into a link, code example
// or attribute whose value happens to contain a citation number.
function hydrateBrowserCitations(article, body) {
  const quotes = article.querySelectorAll(".browser-excerpt");
  if (!quotes.length) return;
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.data.includes("〔") && !node.parentElement.closest("a,button,pre,code")) nodes.push(node);
  }
  for (const node of nodes) {
    const fragment = document.createDocumentFragment();
    let cursor = 0;
    for (const match of node.data.matchAll(/〔(\d{1,2})〕/g)) {
      const index = match[1];
      const quote = quotes[Number(index) - 1];
      if (!quote) continue;
      const mark = document.createElement("button");
      mark.type = "button";
      mark.className = "browser-note";
      mark.dataset.browserCitation = index;
      mark.setAttribute("aria-label", ui("查看原文") + " " + index);
      mark.setAttribute("aria-pressed", String(!quote.hidden));
      mark.textContent = index;
      fragment.append(node.data.slice(cursor, match.index), mark);
      cursor = match.index + match[0].length;
    }
    if (cursor) {
      fragment.append(node.data.slice(cursor));
      node.replaceWith(fragment);
    }
  }
}
