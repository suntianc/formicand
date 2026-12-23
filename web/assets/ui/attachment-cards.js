import { ui } from "./language.js";
import { icon } from "./icons.js";
import { escapeHtml as esc } from "./html.js";
import { formatArtifactSize } from "../artifacts.js";

const groups = [
  ["md markdown", "Markdown", "md", "M↓"],
  ["pdf", "PDF", "pdf", "PDF"],
  ["doc docx odt rtf", "Word", "doc", "W"],
  ["xls xlsx ods csv tsv", "Excel", "sheet", "X"],
  ["ppt pptx", "PowerPoint", "slide", "P"],
  ["zip tgz gz", "ZIP", "archive", "zip"],
  ["mp3 m4a wav", "Audio", "audio", "♪"],
  ["mov mp4 webm", "Video", "video", "▶"],
  ["json jsonl yaml yml toml xml ipynb", "JSON", "data", "{}"],
  ["diff patch", "Diff", "diff", "±"],
  ["txt log tex", "Text", "text", ""],
  ["png jpeg jpg webp gif avif heic heif", "Image", "image", ""]
];
const labels = {
  js: "JavaScript",
  ts: "TypeScript",
  py: "Python",
  jsonl: "JSON Lines",
  go: "Go",
  rs: "Rust",
  kt: "Kotlin",
  kts: "Kotlin",
  swift: "Swift",
  java: "Java",
  cpp: "C++",
  cxx: "C++",
  cc: "C++",
  cs: "C#",
  ipynb: "Jupyter",
  webp: "WebP",
  webm: "WebM",
  vue: "Vue",
  log: ui("日志")
};
const formats = new Map(
  groups.flatMap(([extensions, label, kind, glyph]) =>
    extensions.split(" ").map((ext) => [ext, { label, kind, glyph }])
  )
);
export function attachmentType(file) {
  if (file.kind === "directory") return { kind: "folder", label: ui("文件夹") };
  const ext = file.name.split(".").pop().toLowerCase();
  const found = formats.get(ext);
  const kind = found?.kind || "code";
  const label = Object.hasOwn(labels, ext)
    ? labels[ext]
    : /^(md|markdown|docx?|xlsx?|pptx?)$/.test(ext)
      ? found.label
      : /\.tar\.gz$/i.test(file.name)
        ? "TAR.GZ"
        : file.name.includes(".") && ext.length <= 10
          ? ext.toUpperCase()
          : ui("源码");
  return { kind, label, glyph: found?.glyph ?? "</>" };
}

export function fileSymbol(file) {
  const { kind, glyph } = attachmentType(file);
  if (kind === "folder") return icon("folder", "att-folder");
  const inside =
    kind === "md"
      ? '<svg viewBox="0 0 24 14" fill="none" stroke="currentColor" stroke-width="2.15" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12V2l5 6 5-6v10m6-10v10m-3.5-4 3.5 4 4-4"/></svg>'
      : glyph
        ? `<b>${esc(glyph)}</b>`
        : icon(kind === "image" ? "image" : "file-text");
  return `<span class="att-mark is-${kind}" aria-hidden="true">${inside}</span>`;
}

function nameParts(name) {
  const chars = Array.from(name);
  // Keep the final word, revision and extension together when the middle is elided.
  const cap = Math.min(16, Math.ceil(chars.length * 0.42));
  const boundary = chars.slice(-cap).findIndex((c) => /[-_ ]/.test(c));
  const tail = boundary >= 0 && cap - boundary > 9 ? cap - boundary - 1 : Math.min(cap, 11);
  return `<span class="att-stem">${esc(chars.slice(0, -tail).join(""))}</span><span class="att-tail">${esc(chars.slice(-tail).join(""))}</span>`;
}

function meta(file, queen, draft) {
  if (file.waiting) return esc(file.waiting);
  if (file.error) return esc(file.error);
  if (file.progress !== undefined) return ui`正在上传 · ${file.progress}%`;
  const format = attachmentType(file).label;
  const size = formatArtifactSize(file.size ?? new TextEncoder().encode(file.text || "").length);
  if (file.reference)
    return `${icon("link")}${file.path?.startsWith("work/") ? ui("Queen 引用") : ui("本机引用")} · ${esc(format)}`;
  if (queen) return `${icon("copy")}${draft ? ui("已上传副本") : ui("文件副本")} · ${esc(size)}`;
  return `${esc(format)} · ${esc(size)}`;
}

function picture(file, queen) {
  if (file.reference) return fileSymbol(file);
  if (queen && file.path)
    return `<img class="attachment-chip-icon" data-queen-thumb="${esc(file.path)}" data-ui-owned="thumb:${esc(file.path)}" alt="" draggable="false">`;
  if (!file.uploadId) return fileSymbol(file);
  return `<img class="attachment-chip-icon" data-upload-src="${esc(file.uploadId)}" ${/\.(heic|heif|avif)$/i.test(file.name) ? "data-convert" : ""} alt="" draggable="false" />`;
}
/** What a card opens: a preview, or a download for an archive. */
export function cardAction(file, queen) {
  const path = queen ? file.path : file.uploadId;
  if (!path) return { tag: "span", attrs: "", action: "" };
  if (attachmentType(file).kind === "archive") {
    const label = esc(ui`下载 ${file.name}`);
    return {
      tag: queen ? "button" : "a",
      attrs: queen
        ? `type="button" data-queen-download="${esc(path)}" aria-label="${label}"`
        : `href="/api/uploads/${encodeURIComponent(path)}" download="${esc(file.name)}" aria-label="${label}"`,
      action: "download"
    };
  }
  const attribute = queen ? "data-queen-preview" : "data-upload-preview";
  return {
    tag: "button",
    attrs: `type="button" ${attribute}="${esc(path)}" aria-label="${esc(ui`预览 ${file.name}`)}"`,
    action: "arrow-up-right"
  };
}
function details(file, queen, draft) {
  const image = attachmentType(file).kind === "image";
  const label = meta(file, queen, draft);
  return `${image ? picture(file, queen) : fileSymbol(file)}<span class="att-caption"><span class="attachment-name">${nameParts(file.name)}</span><small>${label}</small>${file.progress !== undefined ? `<progress data-upload-progress max="100" value="${file.progress}"></progress>` : ""}</span>`;
}
export function draftCard(file, queen, key, actions) {
  const { tag, attrs } = cardAction(file, queen);
  return `<div data-view-key="${esc(key)}" class="attachment-chip att-row${file.error ? " att-failed" : ""}${file.waiting ? " att-waiting" : ""}">
    <${tag} ${attrs} class="att-open" title="${esc(file.error || file.name)}">${details(file, queen, true)}</${tag}>${actions}
  </div>`;
}
function sentCard(file, queen, images, extra = 0) {
  const { tag, attrs, action } = cardAction(file, queen);
  const content = images
    ? `${picture(file, queen)}<span class="att-alt">${esc(file.name)}</span>${extra ? `<b class="att-count">+${extra}</b>` : ""}`
    : `${details(file, queen, false)}${action ? icon(action, "att-open-icon") : ""}`;
  return `<${tag} class="upload-card att-row${images ? " is-image" : ""}" title="${esc(file.name)}" ${attrs}>${content}</${tag}>`;
}
export function sentAttachments(files, queen = false) {
  if (!files?.length) return "";
  const images = files.every(
    (f) => (queen ? attachmentType(f).kind === "image" : f.kind === "image") && !f.reference
  );
  const fold = files.length > (images ? 3 : 2);
  const rows = files
    .map((file, i) => sentCard(file, queen, images, images && i === 2 ? files.length - 3 : 0))
    .join("");
  const toggle =
    fold && !images
      ? `<button class="att-toggle" type="button" aria-expanded="false"><span class="att-expand">${ui("还有 {n} 个文件").replace("{n}", String(files.length - 2))}</span><span class="att-collapse">${ui("共 {n} 个文件").replace("{n}", String(files.length))} · ${ui("收起")}</span>${icon("chevron-down")}</button>`
      : "";
  const owned = esc(JSON.stringify(files.map((f) => [f.uploadId ?? f.path, f.name, f.size, f.kind])));
  return `<div data-ui-owned="attachments:${owned}" class="message-attachments message-uploads att-message${queen ? " pa-files" : ""}${images ? " att-pictures" : files.length > 1 ? " att-list" : ""}"><div class="att-rows">${rows}</div>${toggle}</div>`;
}
