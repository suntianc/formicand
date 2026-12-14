import { escapeHtml as esc } from "../ui/html.js";
import { ui } from "../ui/language.js";
import { lineList } from "./preview-lines.js";

// The endpoint already caps text bytes. Bound the number of cells as well:
// a small file consisting entirely of separators can otherwise exhaust the DOM.
const MAX_ROWS = 10000;
const MAX_COLUMNS = 128;
const MAX_CELLS = 150000;

export function parseTable(source, separator) {
  const text = source.replace(/^\uFEFF/, "");
  const rows = [];
  let row = [],
    cell = "",
    quoted = false,
    ended = false,
    columns = 0,
    cells = 0;
  const finish = () => {
    row.push(cell);
    columns = Math.max(columns, row.length);
    rows.push(row);
    row = [];
    cell = "";
    ended = false;
  };
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (rows.length >= MAX_ROWS || cells >= MAX_CELLS || row.length >= MAX_COLUMNS)
      return { rows, columns, limited: true };
    if (quoted) {
      if (char !== '"') cell += char;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else {
        quoted = false;
        ended = true;
      }
    } else if (char === separator) {
      row.push(cell);
      cells++;
      cell = "";
      ended = false;
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") i++;
      cells++;
      finish();
    } else if (char === '"' && !cell && !ended) quoted = true;
    else if (ended || char === '"') return { invalid: true };
    else cell += char;
  }
  if (quoted) return { invalid: true };
  if (row.length >= MAX_COLUMNS) return { rows, columns, limited: true };
  if (row.length || cell || ended) finish();
  return { rows, columns, limited: false };
}

const parsed = new WeakMap();
export function previewTable(preview, language) {
  if (!parsed.has(preview)) {
    const data = parseTable(preview.content, language === "CSV" ? "," : "\t");
    if (data.rows) data.pageSize = Math.min(100, Math.floor(3000 / Math.max(1, data.columns)));
    parsed.set(preview, data);
  }
  return parsed.get(preview);
}

/** The whole table as one scroll; rows are drawn a chunk at a time as they near the view. */
export function renderTable({ rows, columns, limited, pageSize }) {
  if (!rows.length)
    return `<div class="drawer-state">${limited ? ui("表格过宽，请查看源码") : ui("文件为空")}</div>`;
  const row = (values, index) => {
    const tag = index ? "td" : 'th scope="col"';
    const cells = Array.from(
      { length: columns },
      (_, i) => `<${tag}>${esc(values[i] ?? "")}</${index ? "td" : "th"}>`
    );
    return `<tr><th scope="row">${index || ""}</th>${cells.join("")}</tr>`;
  };
  const list = lineList({
    count: rows.length - 1,
    size: pageSize,
    tag: "tbody",
    gap: () => `<tr><td colspan="${columns + 1}"></td></tr>`,
    open: `<table class="reader-table"><thead>${row(rows[0], 0)}</thead>`,
    close: "</table>",
    head: true,
    row: (index) => row(rows[index + 1], index + 1),
    texts: (index) => rows[index + 1],
    cells: (tr) => tr.querySelectorAll(tr.parentElement.tagName === "THEAD" ? 'th[scope="col"]' : "td")
  });
  return `${limited ? `<div class="artifact-preview-note">${ui("仅显示部分表格，可切换源码查看。")}</div>` : ""}${list}`;
}
