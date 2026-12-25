import { attachmentPatch } from "./attachment-patch.js";
import { renderArtifactMedia } from "../artifacts.js";
import { icon } from "../ui/icons.js";
import { renderMarkdownDocument } from "./preview-markdown.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { mermaidBlock } from "../rich-blocks.js";
import { staticPage } from "./preview-html.js";
import { previewTable, renderTable } from "./preview-table.js";
import { lineList } from "./preview-lines.js";

export function previewSwitcher(name, options, pressed) {
  return `<div class="drawer-view-toggle" role="group" aria-label="${ui("查看方式")}">${options
    .map(
      ([id, label]) =>
        `<button type="button" data-${name}="${id}" aria-pressed="${id === pressed}">${label}</button>`
    )
    .join("")}</div>`;
}

export function previewLabel(preview, path) {
  if (preview?.previewKind !== "text") return "";
  switch (fileLanguage(path)) {
    case "HTML":
      return ui("网页");
    case "CSV":
    case "TSV":
      return ui("表格");
    case "Diff":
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
/** What a file's syntax colours go by: its extension, or the name of an extensionless file (Makefile). */
function codeLanguage(path) {
  return fileBaseName(path).split(".").at(-1)?.toLowerCase() ?? "";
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

export { fileBaseName, fileLanguage, isImagePath, downloadText, drawerState };

/** Numbered source lines; `className` names a row, `numberClass` its number. */
function sourceLines(text, path, className, numberClass, attrs) {
  const lines = text.split("\n");
  return lineList({
    count: lines.length,
    attrs,
    row: (index, coloured) =>
      `<div class="${className}" data-preview-line="${index + 1}"><span class="${numberClass}">${index + 1}</span><code>${(coloured ?? esc(lines[index])) || " "}</code></div>`,
    texts: (index) => [lines[index]],
    cells: (row) => [row.querySelector("code")],
    colour: { language: codeLanguage(path), code: text }
  });
}

export function createArtifactPreviewContent({ projectKey, selectedFile, changeViews }) {
  function renderDiffLines(file) {
    const rows = file.lines.flatMap((hunk) => (hunk.header ? [hunk.header, ...hunk.lines] : hunk.lines));
    // Colour the changed lines as one piece of code; hunk headers are not code.
    const lineOf = [];
    const code = [];
    for (const row of rows) lineOf.push(typeof row === "string" ? -1 : code.push(row.text) - 1);
    return lineList({
      count: rows.length,
      row: (index, coloured) => {
        const row = rows[index];
        return typeof row === "string"
          ? `<div class="drawer-hunk">${esc(row)}</div>`
          : `<div class="drawer-line" data-kind="${row.kind}"><span class="drawer-line-number">${row.number}</span><span class="drawer-line-sign">${row.kind === "add" ? "+" : row.kind === "delete" ? "−" : ""}</span><code>${(coloured ?? esc(row.text)) || " "}</code></div>`;
      },
      texts: (index) => [typeof rows[index] === "string" ? rows[index] : rows[index].text],
      cells: (row) => [row.querySelector("code") ?? row],
      colour: { language: codeLanguage(file.path), code: code.join("\n"), lineOf }
    });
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
    return sourceLines(
      content.content.replace(/\n$/, ""),
      content.path,
      "drawer-file-line",
      "drawer-line-number",
      `class="drawer-lines${fileLanguage(content.path) === "Plain text" ? " is-prose" : ""}"`
    );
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
    return changeView(tab, entry) === "diff" ? renderFileDiff(entry) : renderFileContent(entry);
  }

  function renderSelectedDiff(entry, path) {
    return changeFileState(entry, fileBaseName(path)) ?? renderFileDiff(entry);
  }

  /** The whole change: its files on the left, the chosen file's diff beside them. */
  function renderWholeChange(files, entry) {
    const selected = selectedFile();
    const total = (side) => files.reduce((sum, file) => sum + Number(file[side] || 0), 0);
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
    return `<div class="drawer-change"><div class="drawer-change-summary"><strong>${ui`${files.length} 个文件`}</strong>${counts(total("additions"), total("deletions"))}</div><div class="drawer-change-files" role="group" aria-label="${ui("改动文件")}">${list}</div></div>`;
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
    if (language === "Diff") {
      const changes = attachmentPatch(text, renderDiffLines);
      if (changes) return changes;
    }
    if (language === "HTML") return staticPage();
    if (language === "Mermaid") return mermaidBlock(text);
    if (language === "CSV" || language === "TSV") {
      const table = previewTable(preview, language);
      if (!table.invalid) return renderTable(table);
      return `<div class="artifact-preview-note">${ui("表格格式有误，已显示源码")}</div><div class="artifact-code-wrap">${renderCodeEditor(text, path)}</div>`;
    }
    if (language === "Markdown") return renderMarkdownDocument(text);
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
    return sourceLines(
      String(content ?? ""),
      path,
      "code-line",
      "line-number",
      `class="code-editor" data-language="${esc(fileLanguage(path))}"`
    );
  }
  return { changeView, renderWholeChange, renderSelectedDiff, renderChangeTab, renderArtifactDocument };
}
