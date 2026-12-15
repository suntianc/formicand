import { parseUnifiedDiff } from "../diff-view.js";
import { escapeHtml as esc } from "../ui/html.js";

/** Mail patches, git patches and traditional two-file diffs use the same line numbering. */
export function attachmentPatch(text, renderLines) {
  if (!text) return "";
  const cleaned = text.replaceAll("\r\n", "\n");
  const patch = cleaned.includes("diff --git ")
    ? cleaned
    : cleaned.replace(
        /^--- (.+)\n\+\+\+ (.+)(?=\n@@ )/gm,
        (_, from, to) =>
          `diff --git a/${from.split("\t")[0]} b/${to.split("\t")[0]}\n--- ${from.split("\t")[0]}\n+++ ${to.split("\t")[0]}`
      );
  const files = parseUnifiedDiff(patch).filter((file) => file.lines.length);
  if (!files.length || files.length > 200) return "";
  return `<div class="att-patch">${files.map((file) => `<section><strong>${esc(file.path)}</strong>${renderLines ? renderLines(file) : plainLines(file)}</section>`).join("")}</div>`;
}

function plainLines(file) {
  return file.lines
    .map(
      (hunk) =>
        `<div class="drawer-hunk">${esc(hunk.header)}</div>` +
        hunk.lines
          .map(
            (line) =>
              `<div class="drawer-line" data-kind="${line.kind}"><span class="drawer-line-number">${line.number}</span><span class="drawer-line-sign">${line.kind === "add" ? "+" : line.kind === "delete" ? "−" : ""}</span><code>${esc(line.text)}</code></div>`
          )
          .join("")
    )
    .join("");
}
