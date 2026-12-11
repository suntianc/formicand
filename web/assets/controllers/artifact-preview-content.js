import { renderArtifactMedia } from "../artifacts.js";
import { renderMarkdown } from "../markdown.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
/** Types the preview endpoint renders in place; everything else downloads. */
const TEXTUAL_TYPES = [
  "application/json",
  "application/x-ndjson",
  "application/xml",
  "application/javascript"
];
const OFFICE_TYPES = [
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
];
function previewable(artifact) {
  const mime = String(artifact?.mimeType || "");
  return (
    mime === "application/pdf" ||
    mime.startsWith("image/") ||
    mime.startsWith("text/") ||
    TEXTUAL_TYPES.includes(mime) ||
    OFFICE_TYPES.includes(mime)
  );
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
/** Images open in the full-screen viewer, never as a drawer tab. */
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

export { fileBaseName, fileLanguage, isImagePath, previewable, downloadText, linesPerPage, drawerState };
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
    const rows = file.lines.flatMap((hunk) =>
      file.lines.length > 1 ? [hunk.header, ...hunk.lines] : hunk.lines
    );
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
    if (content?.kind === "deleted") return drawerState(ui("这个文件在这次改动里已删除"));
    if (content?.kind === "binary") return drawerState(ui("二进制文件，不能预览"));
    if (content?.kind === "large") return drawerState(ui("文件太大，不能预览"), ui("可以切到“改动”查看。"));
    if (content?.kind !== "text") return drawerState(ui("读不到这个文件"));
    // A final newline ends the last line; it does not start another.
    const lines = content.content.replace(/\n$/, "").split("\n");
    return `<div class="drawer-lines">${renderLinePage(
      lines,
      (line, index) =>
        `<div class="drawer-file-line" data-preview-line="${index + 1}"><span class="drawer-line-number">${index + 1}</span><code>${esc(line) || " "}</code></div>`
    )}</div>`;
  }

  /** One file of the change; a file the change deleted has only its diff. */
  function changeView(tab, entry) {
    if (entry?.content?.kind === "deleted") return "diff";
    return changeViews.get(projectKey(tab.path)) ?? "content";
  }

  function renderChangeTab(tab, entry) {
    const waiting = changeFileState(entry, fileBaseName(tab.path));
    if (waiting) return waiting;
    const view = changeView(tab, entry);
    const toggle =
      entry.content?.kind === "deleted"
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

  /** The whole change: its files on the left, the chosen file's diff beside them. */
  function renderWholeChange(files, entry) {
    const selected = selectedFile();
    const counts = (file) =>
      `<span class="rp-add">+${Number(file.additions)}</span><span class="rp-del">−${Number(file.deletions)}</span>`;
    const list = files
      .map((file) => {
        const name = fileBaseName(file.path);
        const folder = file.path.slice(0, -name.length).replace(/\/$/, "");
        return `<button type="button" class="drawer-change-file${
          file.path === selected ? " active" : ""
        }" data-change-select="${esc(file.path)}" aria-current="${file.path === selected}" title="${esc(
          file.path
        )}"><span class="drawer-change-name">${esc(name)}${
          folder ? `<small>${esc(folder)}</small>` : ""
        }</span>${counts(file)}</button>`;
      })
      .join("");
    const picker = `<select class="drawer-change-picker" data-change-pick aria-label="${ui("改动文件")}">${files
      .map(
        (file) =>
          `<option value="${esc(file.path)}"${file.path === selected ? " selected" : ""}>${esc(file.path)}</option>`
      )
      .join("")}</select>`;
    const main = isImagePath(selected)
      ? `<div class="drawer-state"><strong>${esc(fileBaseName(selected))}</strong><button type="button" class="drawer-action" data-change-image="${esc(
          selected
        )}">${ui("查看图片")}</button></div>`
      : (changeFileState(entry, fileBaseName(selected)) ?? renderFileDiff(entry));
    return `<div class="drawer-change"><nav class="drawer-change-files" aria-label="${ui(
      "改动文件"
    )}">${list}</nav><div class="drawer-change-main">${picker}${main}</div></div>`;
  }

  /**
   * `drawOffice`: a Word or Excel file is drawn into a slot from its bytes;
   * what the backend made of it (extracted text, or a download) is the fallback.
   */
  function renderArtifactDocument(preview, path, urls, { drawOffice = false } = {}) {
    const shown = renderDocumentBody(preview, path, urls);
    if (!drawOffice) return shown;
    return `<div class="office-view" data-office-view><div class="drawer-state"><formicand-spinner class="editor-spinner" aria-hidden="true"></formicand-spinner><strong>${ui`正在打开 ${esc(
      fileBaseName(path)
    )}`}</strong></div><template data-office-fallback>${shown}</template></div>`;
  }

  function renderDocumentBody(preview, path, urls) {
    const media = renderArtifactMedia(preview, {
      name: fileBaseName(path),
      typeLabel: fileLanguage(path),
      ...urls
    });
    if (media !== null) return media;
    const text = preview.content;
    if (preview.previewKind === "office")
      return `<div class="artifact-code-wrap">${renderCodeEditor(text, path)}</div>`;
    const language = fileLanguage(path);
    if (language === "Markdown")
      return `<article class="artifact-markdown markdown-body">${renderMarkdown(text)}</article>`;
    let normalized = text;
    if (language === "JSON") {
      try {
        normalized = JSON.stringify(JSON.parse(text), null, 2);
        // eslint-disable-next-line no-restricted-syntax -- artifact content is user data and may not be valid JSON; the raw text is rendered instead
      } catch {
        /* keep malformed JSON readable */
      }
    }
    return `<div class="artifact-code-wrap">${renderCodeEditor(normalized, path)}</div>`;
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
  return { changeView, renderWholeChange, renderChangeTab, renderArtifactDocument };
}
