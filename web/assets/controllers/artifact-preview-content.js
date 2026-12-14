import { renderArtifactMedia } from "../artifacts.js";
import { icon } from "../ui/icons.js";
import { renderMarkdown } from "../markdown.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { mermaidBlock } from "../rich-blocks.js";
import { staticPage } from "./preview-html.js";
import { previewTable, renderTable } from "./preview-table.js";

export function previewLabel(preview, path) {
  if (preview?.previewKind !== "text") return "";
  switch (fileLanguage(path)) {
    case "HTML":
      return ui("网页");
    case "CSV":
    case "TSV":
      return ui("表格");
    case "Markdown":
      return ui("预览");
    case "Mermaid":
      return ui("图表");
    case "JSON":
      return ui("格式化");
    default:
      return "";
  }
}

function fileBaseName(path) {
  const parts = String(path || "")
    .split(/[\\/]/)
    .filter(Boolean);
  return parts.at(-1) || String(path || ui("未命名文件"));
}

function fileLanguage(path) {
  const extension = fileBaseName(path).split(".").at(-1)?.toLowerCase() || "text";
  return (
    {
      md: "Markdown",
      markdown: "Markdown",
      json: "JSON",
      js: "JavaScript",
      mjs: "JavaScript",
      cjs: "JavaScript",
      ts: "TypeScript",
      css: "CSS",
      html: "HTML",
      htm: "HTML",
      mmd: "Mermaid",
      mermaid: "Mermaid",
      py: "Python",
      sh: "Shell",
      yaml: "YAML",
      yml: "YAML",
      diff: "Diff",
      patch: "Diff",
      txt: "Plain text",
      log: "Log"
    }[extension] || extension.toUpperCase()
  );
}
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "svg"]);
function isImagePath(path) {
  return IMAGE_EXTENSIONS.has(fileBaseName(path).split(".").at(-1)?.toLowerCase() ?? "");
}
function downloadText(text, name) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.dataset.managedDownload = "local";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

const drawerState = (title, detail = "") =>
  `<div class="drawer-state"><strong>${title}</strong>${detail ? `<p>${detail}</p>` : ""}</div>`;

/** A changed file still being read, or the reason it could not be. */
const linesPerPage = 250;

export { fileBaseName, fileLanguage, isImagePath, downloadText, linesPerPage, drawerState };
export function createArtifactPreviewContent({ getLinePage, projectKey, selectedFile, changeViews }) {
  function renderLinePage(rows, renderRow) {
    const pages = Math.ceil(rows.length / linesPerPage);
    const page = Math.max(0, Math.min(getLinePage(), pages - 1));
    const offset = page * linesPerPage;
    const controls =
      pages > 1
        ? `<nav class="drawer-pdf-pager" aria-label="${ui("预览分页")}"><button class="drawer-action" data-line-page="${page - 1}" ${page === 0 ? "disabled" : ""}>${ui("上一页")}</button><span>${page + 1} / ${pages}</span><button class="drawer-action" data-line-page="${page + 1}" ${page + 1 === pages ? "disabled" : ""}>${ui("下一页")}</button></nav>`
        : "";
    return (
      controls +
      rows
        .slice(offset, offset + linesPerPage)
        .map((row, index) => renderRow(row, offset + index))
        .join("")
    );
  }

  function renderDiffLines(file) {
    const rows = file.lines.flatMap((hunk) => (hunk.header ? [hunk.header, ...hunk.lines] : hunk.lines));
    return renderLinePage(rows, (row) =>
      typeof row === "string"
        ? `<div class="drawer-hunk">${esc(row)}</div>`
        : `<div class="drawer-line" data-kind="${row.kind}"><span class="drawer-line-number">${row.number}</span><span class="drawer-line-sign">${row.kind === "add" ? "+" : row.kind === "delete" ? "−" : ""}</span><code>${esc(row.text) || " "}</code></div>`
    );
  }

  function changeFileState(entry, name) {
    if (!entry || entry.status === "loading")
      return `<div class="drawer-state"><formicand-spinner class="editor-spinner" aria-hidden="true"></formicand-spinner><strong>${ui`正在打开 ${esc(
        name
      )}`}</strong></div>`;
    if (entry.status === "error")
      return `<div class="drawer-state is-error"><strong>${ui("无法显示改动")}</strong><p>${esc(
        entry.error
      )}</p><button class="drawer-action" data-retry-change>${ui("重新加载")}</button></div>`;
    return undefined;
  }

  function renderFileDiff(entry) {
    if (entry.file?.lines.length) return `<div class="drawer-lines">${renderDiffLines(entry.file)}</div>`;
    return ["binary", "image", "large"].includes(entry.content?.kind)
      ? drawerState(ui("二进制文件，没有文字改动"))
      : drawerState(ui("没有文字改动"), ui("可能只改了文件名或权限。"));
  }

  function renderFileContent(entry) {
    const content = entry.content;
    if (content?.kind === "image" && content.data)
      return `<div class="artifact-image"><img src="data:${esc(content.mimeType)};base64,${esc(content.data)}" alt="${esc(fileBaseName(content.path))}" /></div>`;
    if (content?.kind === "deleted") return drawerState(ui("这个文件在这次改动里已删除"));
    if (content?.kind === "binary") return drawerState(ui("二进制文件，不能预览"));
    if (content?.kind === "large") return drawerState(ui("文件太大，不能预览"), ui("可以切到“改动”查看。"));
    if (content?.kind !== "text") return drawerState(ui("读不到这个文件"));
    // A final newline ends the last line; it does not start another.
    const lines = content.content.replace(/\n$/, "").split("\n");
    return `<div class="drawer-lines${fileLanguage(content.path) === "Plain text" ? " is-prose" : ""}">${renderLinePage(
      lines,
      (line, index) =>
        `<div class="drawer-file-line" data-preview-line="${index + 1}"><span class="drawer-line-number">${index + 1}</span><code>${esc(line) || " "}</code></div>`
    )}</div>`;
  }

  /** One file of the change; a file the change deleted has only its diff. */
  function changeView(tab, entry) {
    if (entry?.content?.kind === "deleted") return "diff";
    if (entry?.content?.kind === "image") return "content";
    return changeViews.get(projectKey(tab.path)) ?? "content";
  }

  function renderChangeTab(tab, entry) {
    const waiting = changeFileState(entry, fileBaseName(tab.path));
    if (waiting) return waiting;
    const view = changeView(tab, entry);
    const toggle = ["deleted", "image"].includes(entry.content?.kind)
      ? ""
      : `<div class="drawer-view-toggle" role="group" aria-label="${ui("查看方式")}">${[
          ["content", ui("内容")],
          ["diff", ui("改动")]
        ]
          .map(
            ([id, label]) =>
              `<button type="button" data-change-view="${id}" aria-pressed="${view === id}">${label}</button>`
          )
          .join("")}</div>`;
    return `${toggle}${view === "diff" ? renderFileDiff(entry) : renderFileContent(entry)}`;
  }

  function renderSelectedDiff(entry, path) {
    return changeFileState(entry, fileBaseName(path)) ?? renderFileDiff(entry);
  }

  /** The whole change: its files on the left, the chosen file's diff beside them. */
  function renderWholeChange(files, entry, additions, deletions) {
    const selected = selectedFile();
    const counts = (added, removed) =>
      `<span class="rp-add">+${Number(added) || 0}</span><span class="rp-del${Number(removed) ? " has-lines" : ""}">−${Number(removed) || 0}</span>`;
    const list = files
      .map((file) => {
        const active = file.path === selected;
        const main = active ? renderSelectedDiff(entry, selected) : "";
        const expanded = isImagePath(file.path) ? "" : ` aria-expanded="${active}"`;
        return `<section class="drawer-change-row"><button type="button" class="drawer-change-file" data-change-select="${esc(file.path)}" aria-current="${active}"${expanded} title="${esc(file.path)}">${icon(active ? "chevron-down" : "chevron-right")}<span class="drawer-change-name">${esc(file.path)}</span>${counts(file.additions, file.deletions)}</button>${active ? `<div class="drawer-change-main">${main}</div>` : ""}</section>`;
      })
      .join("");
    return `<div class="drawer-change"><div class="drawer-change-summary"><strong>${ui`${files.length} 个文件`}</strong>${counts(additions, deletions)}</div><div class="drawer-change-files" role="group" aria-label="${ui("改动文件")}">${list}</div></div>`;
  }

  /**
   * `drawOffice`: a Word or Excel file is drawn into a slot from its bytes;
   * what the backend made of it (extracted text, or a download) is the fallback.
   */
  function renderArtifactDocument(preview, path, urls, { drawOffice = false, source = false } = {}) {
    const shown = renderDocumentBody(preview, path, urls, source);
    if (!drawOffice) return shown;
    return `<div class="office-view" data-office-view><div class="drawer-state"><formicand-spinner class="editor-spinner" aria-hidden="true"></formicand-spinner><strong>${ui`正在打开 ${esc(
      fileBaseName(path)
    )}`}</strong></div><template data-office-fallback>${shown}</template></div>`;
  }

  function renderDocumentBody(preview, path, urls, source) {
    const media = renderArtifactMedia(preview, {
      name: fileBaseName(path),
      typeLabel: fileLanguage(path),
      ...urls
    });
    if (media !== null) return media;
    const text = preview.content;
    if (source || preview.previewKind === "office")
      return `<div class="artifact-code-wrap">${renderCodeEditor(text, path)}</div>`;
    const language = fileLanguage(path);
    if (language === "HTML") return staticPage();
    if (language === "Mermaid") return mermaidBlock(text);
    if (language === "CSV" || language === "TSV") {
      const table = previewTable(preview, language);
      if (!table.invalid) return renderTable(table, getLinePage());
      return `<div class="artifact-preview-note">${ui("表格格式有误，已显示源码")}</div><div class="artifact-code-wrap">${renderCodeEditor(text, path)}</div>`;
    }
    if (language === "Markdown")
      return `<article class="artifact-markdown markdown-body">${renderMarkdown(text, { linkify: "sites" })}</article>`;
    let normalized = text;
    if (language === "JSON") {
      try {
        normalized = JSON.stringify(JSON.parse(text), null, 2);
        // eslint-disable-next-line no-restricted-syntax -- artifact content is user data and may not be valid JSON; the raw text is rendered instead
      } catch {
        /* keep malformed JSON readable */
      }
    }
    return `<div class="artifact-code-wrap${language === "Plain text" ? " is-prose" : ""}">${renderCodeEditor(normalized, path)}</div>`;
  }

  function renderCodeEditor(content, path) {
    const text = String(content ?? "");
    const lines = text.split("\n");
    const lineMarkup = renderLinePage(
      lines,
      (line, index) =>
        `<div class="code-line" data-preview-line="${index + 1}"><span class="line-number">${index + 1}</span><code>${esc(line) || " "}</code></div>`
    );
    return `<div class="code-editor" data-language="${esc(fileLanguage(path))}">${lineMarkup}</div>`;
  }
  return { changeView, renderWholeChange, renderSelectedDiff, renderChangeTab, renderArtifactDocument };
}
