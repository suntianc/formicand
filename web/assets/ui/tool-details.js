import { escapeHtml as esc } from "./html.js";
import { icon } from "./icons.js";
import { colourLines } from "./highlight.js";
import { letterMark } from "./letter-mark.js";
import { agentAvatar } from "../agent-names.js";
import { fileIcon } from "./file-icons.js";
import { ui } from "./language.js";
import { renderMarkdown } from "../markdown.js";
import { copyAction, diffBlock, terminalBlock } from "../rich-blocks.js";
import { countText, english, linesText, fields, shortDate, plural } from "../tool-content.js";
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
      return esc(shortDate(value, true));
  }
  if (depth >= 4 && (record(value) || Array.isArray(value))) return "…";
  if (Array.isArray(value)) return value.map((v) => valueMarkup(v, depth + 1)).join(english ? ", " : "、");
  if (record(value)) return fieldMarkup(fields(value)?.entries ?? [], depth + 1);
  return esc(value);
}

function fieldMarkup(entries, depth = 0) {
  return `<dl class="tool-fields">${entries.map(([key, value]) => `<dt>${esc(key)}</dt><dd>${valueMarkup(value, depth)}</dd>`).join("")}</dl>`;
}

function linkMarkup(url, body) {
  return `<a href="${esc(url.href)}" title="${esc(url.href)}" target="_blank" rel="noopener noreferrer">${body}</a>`;
}

function rowMarkup(row) {
  const url = webUrl(row.url);
  const host = url?.hostname.replace(/^www\./, "");
  let mark = icon(row.icon || "file");
  if (row.file) mark = fileIcon(row.title, { directory: row.directory });
  else if (host) mark = letterMark(host);
  else if (row.agentId) mark = agentAvatar(row.agentId, row.taskId);
  else if (row.online !== undefined)
    mark = `<span class="tool-online${row.online ? "" : " is-offline"}"></span>`;
  const description = row.description
    ? `<p${row.full ? ' class="is-full"' : ""}>${esc(row.description)}</p>`
    : "";
  const label = row.note || host;
  const note = label ? `<small>${esc(label)}</small>` : "";
  const title = url ? linkMarkup(url, esc(row.title)) : esc(row.title);
  const location = row.location ? `<small class="tool-location">${esc(row.location)}</small>` : "";
  return `<li>${mark}<b title="${esc(row.title)}">${title}${note}</b><em class="${row.tone ? "is-" + esc(row.tone) : ""}">${esc(row.side)}</em>${description}${location}</li>`;
}

function hitsMarkup({ query, total, groups }, expanded, more) {
  const files = [...groups];
  const remaining =
    total - files.slice(0, 2).reduce((count, [, matches]) => count + Math.min(3, matches.length), 0);
  const highlight = (text) =>
    query
      ? text
          .split(query)
          .map(esc)
          .join(`<mark>${esc(query)}</mark>`)
      : esc(text);
  const html = (expanded ? files : files.slice(0, 2))
    .map(([file, matches]) => {
      const lines = (expanded ? matches : matches.slice(0, 3)).map(([line, text]) => [line, highlight(text)]);
      return `<div class="tool-hit"><p>${fileIcon(file)}<span>${esc(file)}</span><em>${countText(matches.length, "处", "match")}</em></p><figure class="code-block">${numberedLines(lines)}</figure></div>`;
    })
    .join("");
  return `<div class="tool-hits">${html}</div>${remaining ? more(remaining, "处", "match") : ""}`;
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

function numberedLine(number, html) {
  return `<span class="tool-line"><i>${esc(number)}</i><code>${html || " "}</code></span>`;
}
export function numberedLines(lines) {
  return `<pre class="tool-lines">${lines.map(([number, html]) => numberedLine(number, html)).join("")}</pre>`;
}

function codeMarkup(section, expanded, more, pages) {
  const lines = section.text.split("\n");
  const visible = expanded ? lines : lines.slice(0, 12);
  const language = section.path.split(".").pop();
  const copy = copyAction(ui("复制代码"));
  if (pages && lines.length > 48) {
    const rows = pages(`code:${section.start}:${language}\n${section.text}`, {
      count: lines.length,
      size: 24,
      tag: "span",
      colour: { language, code: section.text },
      row: (i, coloured) => numberedLine(section.start + i, coloured ?? esc(lines[i]))
    });
    return `<figure class="code-block tool-code">${copy}<pre class="tool-lines">${rows}</pre>${more()}</figure>`;
  }
  const paint = colourLines(language, visible.join("\n"));
  paint?.advance(visible.length);
  const html = numberedLines(visible.map((line, i) => [section.start + i, paint?.lines[i] ?? esc(line)]));
  return `<figure class="code-block tool-code">${copy}${html}${lines.length > 12 ? more(lines.length - 12) : ""}</figure>`;
}

function articleMarkup(text, expanded, more, pages) {
  // Bound both a single uninterrupted paragraph and Markdown with many short lines.
  const preview = text.slice(0, 480).split("\n", 11).join("\n");
  const long = preview.length < text.length;
  // Only split at paragraph boundaries. Fenced examples and display math
  // can contain blank lines, so give those documents to Markdown as a whole.
  const paragraphs =
    pages && text.length > 4000 && !/(^|\n)\s*(?:`{3}|~{3})|\$\$|\\\[/.test(text)
      ? text.split(/\n[ \t]*\n+/)
      : [];
  const body =
    paragraphs.length > 24
      ? pages(`article:\n${text}`, {
          count: paragraphs.length,
          size: 10,
          row: (i) => renderMarkdown(paragraphs[i], { linkify: false })
        })
      : renderMarkdown(long && !expanded ? preview : text, { linkify: false });
  return `<div class="tool-article${long ? " is-long" : ""}">${body}</div>${long ? more() : ""}`;
}

function pictureMarkup({ taskId, runId, callId, url }, captions) {
  const link = webUrl(url);
  return `<div class="tool-pictures${captions.length === 1 ? " is-one" : ""}">${captions
    .map((caption, index) => {
      const query = runId && callId ? new URLSearchParams({ runId, callId, index }).toString() : "";
      // Keep the object URL (or missing-image state) when the rest of a turn streams.
      const image = query
        ? `<img data-tool-image="${esc(query)}" data-tool-task="${esc(taskId || "")}" alt="${esc(caption)}" draggable="false" decoding="async">`
        : `<span>${ui("无法显示这张图片")}</span>`;
      return `<figure><div data-ui-owned="picture:${esc(taskId || "")}:${esc(query)}:${esc(caption)}">${image}</div><figcaption>${link ? linkMarkup(link, esc(caption)) : esc(caption)}</figcaption></figure>`;
    })
    .join("")}</div>`;
}

function sectionMarkup(section, index, expanded, renderPages) {
  let paged = false;
  const pages =
    expanded && renderPages
      ? (identity, options) => {
          paged = true;
          return renderPages(index, identity, options);
        }
      : undefined;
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
          ? `Show ${n} more ${plural(noun, n)}`
          : `展开其余 ${count}`;
    }
    return `<button type="button" class="${framed ? "terminal-more" : "tool-more"}" data-tool-more="${index}" aria-expanded="${expanded}">${icon("chevron-down")}<span>${esc(expanded ? ui("收起") : label)}</span></button>`;
  };
  const content = () => {
    switch (section.kind) {
      case "hits":
        return hitsMarkup(section, expanded, more);
      case "note":
        return `<p class="tool-note">${esc(section.text)}</p>`;
      case "link": {
        const url = webUrl(section.url);
        if (!url) return esc(section.url);
        const host = url.hostname.replace(/^www\./, "");
        return `<div class="tool-link">${linkMarkup(url, letterMark(host) + `<span>${esc(host + url.pathname)}</span>` + icon("arrow-up-right"))}</div>`;
      }
      case "terminal":
        return terminalBlock(section.text, section.command, {
          pages,
          expanded,
          more,
          tail: section.tail,
          exitCode: section.exitCode
        });
      case "diff":
        return diffBlock(section.text, section.path, { expanded, more });
      case "code":
        return codeMarkup(section, expanded, more, pages);
      case "article":
        return articleMarkup(section.text, expanded, more, pages);
      default: {
        const all = section.items ?? section.entries;
        const limit = section.limit ?? (section.kind === "table" ? 5 : 6);
        const rest = all.length > limit + 1 ? all.length - limit : 0;
        const items = rest && !expanded ? all.slice(0, limit) : all;
        const button = rest
          ? more(
              rest,
              section.kind === "table" ? "行" : section.kind === "pictures" ? "张" : (section.unit ?? "项"),
              section.kind === "table"
                ? "row"
                : section.kind === "pictures"
                  ? "image"
                  : (section.noun ?? "item")
            )
          : "";
        if (section.kind === "pictures") return pictureMarkup(section, items) + button;
        if (section.kind === "fields") return fieldMarkup(items) + button;
        if (section.kind === "table") return tableMarkup(section.headers, items) + button;
        if (section.kind === "list")
          return `<ul class="tool-list">${items.map((item) => `<li>${valueMarkup(item)}</li>`).join("")}</ul>${button}`;
        if (pages && section.compact && items.length > 48 && items.every((item) => item.file)) {
          const list = pages(`files:${JSON.stringify(items)}`, {
            count: items.length,
            size: 14,
            tag: "ul",
            row: (i) => rowMarkup(items[i])
          });
          return `<div class="tool-rows is-compact">${list}</div>${button}`;
        }
        return `<ul class="tool-rows${section.compact ? " is-compact" : ""}${section.sources ? " is-sources" : ""}">${items.map(rowMarkup).join("")}</ul>${button}`;
      }
    }
  };
  const html = content();
  return `<div class="tool-block${expanded ? " is-expanded" : ""}${paged ? " is-paged" : ""}" data-tool-part="${index}">${html}</div>`;
}

export function toolDetailsBody(presentation, { state, detailKey }, preferences, renderPages) {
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
    .map((section, i) => sectionMarkup(section, i, Boolean(preferences?.expanded.has(i)), renderPages))
    .join("");
  return body(content || esc(ui("没有输出")), "markdown-body tool-view");
}
