import { escapeHtml as esc } from "../ui/html.js";
import { ui } from "../ui/language.js";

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

export function renderTable({ rows, columns, limited, pageSize }, current) {
  if (!rows.length)
    return `<div class="drawer-state">${limited ? ui("表格过宽，请查看源码") : ui("文件为空")}</div>`;
  const pages = Math.max(1, Math.ceil((rows.length - 1) / pageSize));
  const page = Math.min(pages - 1, current);
  const offset = page * pageSize + 1;
  const row = (values, index) => {
    const tag = index ? "td" : 'th scope="col"';
    const cells = Array.from(
      { length: columns },
      (_, i) => `<${tag}>${esc(values[i] ?? "")}</${index ? "td" : "th"}>`
    );
    return `<tr><th scope="row">${index || ""}</th>${cells.join("")}</tr>`;
  };
  const body = rows
    .slice(offset, offset + pageSize)
    .map((values, i) => row(values, offset + i))
    .join("");
  const pager =
    pages > 1
      ? `<nav class="drawer-pdf-pager" aria-label="${ui("预览分页")}"><button class="drawer-action" data-line-page="${page - 1}" ${!page ? "disabled" : ""}>${ui("上一页")}</button><span>${page + 1} / ${pages}</span><button class="drawer-action" data-line-page="${page + 1}" ${page + 1 === pages ? "disabled" : ""}>${ui("下一页")}</button></nav>`
      : "";
  return `${limited ? `<div class="artifact-preview-note">${ui("仅显示部分表格，可切换源码查看。")}</div>` : ""}${pager}<table class="reader-table"><thead>${row(rows[0], 0)}</thead><tbody>${body}</tbody></table>`;
}
