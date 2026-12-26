import { escapeHtml as esc } from "./html.js";
import { icon } from "./icons.js";
import { colourLines } from "./highlight.js";
import { fileIcon } from "./file-icons.js";
import { ui } from "./language.js";
import { renderMarkdown } from "../markdown.js";
import { diffBlock, terminalBlock } from "../rich-blocks.js";
import { countText, english, linesText, fields } from "../tool-content.js";
import { record } from "../tool-diagnostics.js";

export function webUrl(text) {
  if (typeof text !== "string" || !/^https?:\/\//i.test(text) || !URL.canParse(text)) return;
  const url = new URL(text);
  if (!url.username && !url.password) return url;
}

function valueMarkup(value, depth = 0) {
  if (value == null) return "";
  if (typeof value === "string") {
    const link = webUrl(value);
    if (link)
      return `<a href="${esc(link.href)}" target="_blank" rel="noopener noreferrer">${esc(link.host + link.pathname + link.search + link.hash)}</a>`;
    if (/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(value) && Number.isFinite(Date.parse(value)))
      return esc(
        new Date(value).toLocaleString(english ? "en-US" : "zh-CN", {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false
        })
      );
  }
  if (depth >= 4 && (record(value) || Array.isArray(value))) return "…";
  if (Array.isArray(value)) return value.map((v) => valueMarkup(v, depth + 1)).join(english ? ", " : "、");
  if (record(value)) return fieldMarkup(fields(value)?.entries ?? [], depth + 1);
  return esc(value);
}

function fieldMarkup(entries, depth = 0) {
  return `<dl class="tool-fields">${entries.map(([key, value]) => `<dt>${esc(key)}</dt><dd>${valueMarkup(value, depth)}</dd>`).join("")}</dl>`;
}

function rowMarkup(row) {
  const mark = row.file ? fileIcon(row.title, { directory: row.directory }) : icon(row.icon || "file");
  const description = row.description ? `<p>${esc(row.description)}</p>` : "";
  const note = row.note ? `<small>${esc(row.note)}</small>` : "";
  return `<li>${mark}<b title="${esc(row.title)}">${esc(row.title)}${note}</b><em class="${row.tone ? "is-" + esc(row.tone) : ""}">${esc(row.side)}</em>${description}</li>`;
}

function tableMarkup(headers, items) {
  const header = headers.map((title) => `<th scope="col">${esc(title)}</th>`).join("");
  const body = items
    .map(
      (item) =>
        `<tr>${headers.map((key, i) => `<td>${valueMarkup(Array.isArray(item) ? item[i] : Object.hasOwn(item, key) ? item[key] : null)}</td>`).join("")}</tr>`
    )
    .join("");
  return `<div class="tool-table"><table><thead><tr>${header}</tr></thead><tbody>${body}</tbody></table></div>`;
}

export function numberedLines(lines) {
  return `<pre class="tool-lines">${lines.map(([number, html]) => `<span class="tool-line"><i>${esc(number)}</i><code>${html || " "}</code></span>`).join("")}</pre>`;
}

function codeMarkup(section, expanded, more) {
  const lines = section.text.split("\n");
  const visible = expanded ? lines : lines.slice(0, 12);
  const language = section.path.split(".").pop();
  const paint = colourLines(language, visible.join("\n"));
  paint?.advance(visible.length);
  const html = numberedLines(visible.map((line, i) => [section.start + i, paint?.lines[i] ?? esc(line)]));
  return `<figure class="code-block tool-code">${html}${lines.length > 12 ? more(lines.length - 12) : ""}</figure>`;
}

function articleMarkup(text, expanded, more) {
  // Bound both a single uninterrupted paragraph and Markdown with many short lines.
  const preview = text.slice(0, 480).split("\n", 11).join("\n");
  const long = preview.length < text.length;
  const body = renderMarkdown(long && !expanded ? preview : text, { linkify: false });
  return `<div class="tool-article${long ? " is-long" : ""}">${body}</div>${long ? more() : ""}`;
}

function sectionMarkup(section, index, expanded) {
  const framed = ["terminal", "diff", "code"].includes(section.kind);
  const more = (n, unit = "行", noun = "line") => {
    let label = ui("展开全文");
    if (n) {
      const count = countText(n, unit, noun);
      label = section.tail
        ? english
          ? `Show ${linesText(n)} above`
          : `前面还有 ${count}`
        : english
          ? `Show ${n} more ${noun}${n === 1 ? "" : "s"}`
          : `展开其余 ${count}`;
    }
    return `<button type="button" class="${framed ? "terminal-more" : "tool-more"}" data-tool-more="${index}" aria-expanded="${expanded}">${icon("chevron-down")}<span>${esc(expanded ? ui("收起") : label)}</span></button>`;
  };
  const content = () => {
    switch (section.kind) {
      case "terminal":
        return terminalBlock(section.text, section.command, {
          expanded,
          more,
          tail: section.tail,
          exitCode: section.exitCode
        });
      case "diff":
        return diffBlock(section.text, section.path, { expanded, more });
      case "code":
        return codeMarkup(section, expanded, more);
      case "article":
        return articleMarkup(section.text, expanded, more);
      default: {
        const all = section.items ?? section.entries;
        const limit = section.limit ?? (section.kind === "table" ? 5 : 6);
        const rest = all.length > limit + 1 ? all.length - limit : 0;
        const items = rest && !expanded ? all.slice(0, limit) : all;
        const button = rest
          ? more(
              rest,
              section.kind === "table" ? "行" : (section.unit ?? "项"),
              section.kind === "table" ? "row" : (section.noun ?? "item")
            )
          : "";
        if (section.kind === "fields") return fieldMarkup(items) + button;
        if (section.kind === "table") return tableMarkup(section.headers, items) + button;
        if (section.kind === "list")
          return `<ul class="tool-list">${items.map((item) => `<li>${valueMarkup(item)}</li>`).join("")}</ul>${button}`;
        return `<ul class="tool-rows${section.compact ? " is-compact" : ""}">${items.map(rowMarkup).join("")}</ul>${button}`;
      }
    }
  };
  return `<div class="tool-block${expanded ? " is-expanded" : ""}" data-tool-part="${index}">${content()}</div>`;
}

export function toolDetailsBody(presentation, { state, detailKey }, preferences) {
  const body = (html, cls = "") => `<div class="tool-details-body ${cls}">${html}</div>`;
  if (state === "loading")
    return body(`<div class="tool-detail-state" role="status">${esc(ui("正在加载详情…"))}</div>`);
  if (state === "error")
    return body(
      `<div class="tool-detail-state is-error"><span>${esc(ui("无法加载完整记录"))}</span>${
        detailKey
          ? `<button type="button" class="tool-detail-retry" data-tool-detail-retry="${esc(detailKey)}">${esc(ui("重试"))}</button>`
          : ""
      }</div>`
    );
  if (preferences?.raw) {
    const raw = presentation.rawSections
      .map(
        (section) =>
          `<section><span class="activity-data-label">${esc(section.label)}</span><pre class="tool-copy" data-reading-key="${esc(section.label)}">${esc(section.text)}</pre></section>`
      )
      .join("");
    return body(raw || esc(ui("没有记录")), "is-raw");
  }
  const content = presentation.detailSections
    .map((section, i) => sectionMarkup(section, i, Boolean(preferences?.expanded.has(i))))
    .join("");
  return body(content || esc(ui("没有输出")), "markdown-body tool-view");
}
