// Draws an Excel workbook as a read-only grid: ExcelJS reads the cells and
// their styles, SSF applies each cell's number format, and the grid is plain
// HTML so text stays selectable. Loaded only when a .xlsx opens in the preview.
import ExcelJS from "exceljs";
import SSF from "ssf";
import { escapeHtml as esc } from "../ui/html.js";
import { ui } from "../ui/language.js";

/** The grid shows this much of a sheet; the download has the rest. */
const MAX_ROWS = 1000;
const MAX_COLUMNS = 100;
const HEADER_WIDTH = 40;
const HEADER_HEIGHT = 22;
/** Office 2013+ colours, by the index cells use: light 1, dark 1, light 2, dark 2, accents 1-6, links. */
const DEFAULT_THEME = [
  "FFFFFF",
  "000000",
  "E7E6E6",
  "44546A",
  "4472C4",
  "ED7D31",
  "A5A5A5",
  "FFC000",
  "5B9BD5",
  "70AD47",
  "0563C1",
  "954F72"
];
/** The legacy indexed palette; 64 and 65 are the system text and background. */
const INDEXED = (
  "000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF 000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF " +
  "800000 008000 000080 808000 800080 008080 C0C0C0 808080 9999FF 993366 FFFFCC CCFFFF 660066 FF8080 0066CC CCCCFF " +
  "000080 FF00FF FFFF00 00FFFF 800080 800000 008080 0000FF 00CCFF CCFFFF CCFFCC FFFF99 99CCFF FF99CC CC99FF FFCC99 " +
  "3366FF 33CCCC 99CC00 FFCC00 FF9900 FF6600 666699 969696 003366 339966 003300 333300 993300 993366 333399 333333 " +
  "000000 FFFFFF"
).split(" ");
const HEX = /^[0-9a-f]{6}$/i;
const BORDER_STYLES = {
  hair: "1px dotted",
  dotted: "1px dotted",
  dashDot: "1px dashed",
  dashDotDot: "1px dashed",
  dashed: "1px dashed",
  mediumDashed: "2px dashed",
  mediumDashDot: "2px dashed",
  mediumDashDotDot: "2px dashed",
  slantDashDot: "2px dashed",
  thin: "1px solid",
  medium: "2px solid",
  thick: "3px solid",
  double: "3px double"
};

/** Renders the workbook in `bytes` into `host`, one sheet at a time with tabs below. */
export async function renderXlsx(bytes, host) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes);
  // ExcelJS keeps the theme only as XML on this private field.
  const theme = themeColors(workbook._themes?.theme1);
  const sheets = workbook.worksheets.filter((sheet) => !sheet.state || sheet.state === "visible");
  host.classList.add("office-sheet");
  host.innerHTML = `<div class="office-sheet-grid" tabindex="0" role="region" aria-label="${esc(
    ui("表格内容")
  )}"></div>${
    sheets.length > 1
      ? `<nav class="office-sheet-tabs" role="tablist" aria-label="${esc(ui("工作表"))}">${sheets
          .map(
            (sheet, index) =>
              `<button type="button" role="tab" data-sheet="${index}" title="${esc(sheet.name)}">${esc(sheet.name)}</button>`
          )
          .join("")}</nav>`
      : ""
  }`;
  const grid = host.querySelector(".office-sheet-grid");
  const show = (index) => {
    grid.innerHTML = sheets[index] ? sheetMarkup(sheets[index], theme) : "";
    grid.scrollTo(0, 0);
    fill(grid);
    for (const tab of host.querySelectorAll("[data-sheet]"))
      tab.setAttribute("aria-selected", String(Number(tab.dataset.sheet) === index));
  };
  host.querySelector(".office-sheet-tabs")?.addEventListener("click", (event) => {
    const tab = event.target instanceof Element ? event.target.closest("[data-sheet]") : null;
    if (tab) show(Number(tab.dataset.sheet));
  });
  const active = sheets.findIndex((sheet) => sheet.views?.[0]?.tabSelected);
  show(Math.max(0, active));
  new ResizeObserver(() => fill(grid)).observe(grid);
}

/**
 * Adds empty columns and rows past the used range until the sheet fills the
 * grid's box, as a spreadsheet does. It only adds; a narrower drawer scrolls.
 */
function fill(grid) {
  const table = grid.querySelector("table[data-pad-column]");
  if (!(table instanceof HTMLTableElement) || !grid.clientWidth) return;
  const { padColumn, padRow, padWidth, padHeight, frozenLeft } = table.dataset;
  const width = Number(padWidth);
  const height = Number(padHeight);
  const lefts = frozenLeft ? frozenLeft.split(",").map(Number) : [];
  // A new row's cells under frozen columns stay with them.
  const padRowCells = (count) =>
    Array.from({ length: count }, (_, index) =>
      lefts[index] === undefined
        ? '<td class="office-sheet-pad"></td>'
        : `<td class="office-sheet-pad" style="position:sticky;z-index:2;background:#fff;left:${lefts[index]}px"></td>`
    ).join("");

  const tableWidth = parseFloat(table.style.width);
  const spare = grid.clientWidth - tableWidth;
  const columns = Math.floor(spare / width);
  if (columns > 0) {
    const first = Number(padColumn);
    // The last new column takes what is left, so nothing scrolls sideways.
    const widths = Array.from({ length: columns }, (_, index) =>
      index === columns - 1 ? width + spare - columns * width : width
    );
    table
      .querySelector("colgroup")
      ?.insertAdjacentHTML("beforeend", widths.map((value) => `<col style="width:${value}px">`).join(""));
    table.tHead?.rows[0]?.insertAdjacentHTML(
      "beforeend",
      widths.map((_, index) => `<th scope="col">${columnName(first + index)}</th>`).join("")
    );
    for (const row of table.tBodies[0]?.rows ?? []) {
      const number = row.cells[0];
      const top = number?.classList.contains("is-frozen") ? number.style.top : undefined;
      row.insertAdjacentHTML(
        "beforeend",
        `<td class="office-sheet-pad"${
          top ? ` style="position:sticky;z-index:2;background:#fff;top:${top}"` : ""
        }></td>`.repeat(columns)
      );
    }
    table.style.width = `${tableWidth + spare}px`;
    table.dataset.padColumn = String(first + columns);
  }

  const rows = Math.floor((grid.clientHeight - table.offsetHeight) / height);
  if (rows > 0) {
    const first = Number(padRow);
    const cells = (table.querySelector("colgroup")?.children.length ?? 1) - 1;
    const body = table.tBodies[0];
    for (let index = 0; index < rows; index += 1) {
      const row = body.insertRow();
      row.style.height = `${height}px`;
      row.innerHTML = `<th scope="row">${first + index}</th>${padRowCells(cells)}`;
    }
    table.dataset.padRow = String(first + rows);
  }
}

/** One sheet as a table with column letters, row numbers, merges and the cells' own look. */
function sheetMarkup(sheet, theme) {
  let lastRow = 0;
  let lastColumn = 0;
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    row.eachCell({ includeEmpty: false }, (cell, columnNumber) => {
      if (cell.value === null && !cell.fill) return;
      lastRow = Math.max(lastRow, rowNumber);
      lastColumn = Math.max(lastColumn, columnNumber);
    });
  });
  const merges = new Map();
  const covered = new Set();
  for (const range of sheet.model.merges ?? []) {
    const [start, end] = range.split(":").map((address) => sheet.getCell(address));
    if (!start || !end) continue;
    merges.set(start.address, { rows: end.row - start.row + 1, columns: end.col - start.col + 1 });
    lastRow = Math.max(lastRow, end.row);
    lastColumn = Math.max(lastColumn, end.col);
    for (let row = start.row; row <= end.row; row += 1)
      for (let column = start.col; column <= end.col; column += 1)
        if (row !== start.row || column !== start.col) covered.add(`${row}:${column}`);
  }
  if (!lastRow) return `<div class="office-sheet-empty">${esc(ui("空白工作表"))}</div>`;
  const rowLimit = Math.min(lastRow, MAX_ROWS);
  const columnLimit = Math.min(lastColumn, MAX_COLUMNS);
  const view = sheet.views?.[0];
  const gridlines = view?.showGridLines !== false;
  const frozenRows = view?.state === "frozen" ? Math.min(view.ySplit ?? 0, rowLimit) : 0;
  const frozenColumns = view?.state === "frozen" ? Math.min(view.xSplit ?? 0, columnLimit) : 0;
  const defaultWidth = sheet.properties?.defaultColWidth ?? 8.43;
  const defaultHeight = sheet.properties?.defaultRowHeight ?? 15;

  const columns = [];
  for (let column = 1; column <= columnLimit; column += 1) {
    const definition = sheet.getColumn(column);
    if (definition.hidden) continue;
    columns.push({ index: column, width: Math.round((definition.width ?? defaultWidth) * 7 + 5) });
  }
  const rows = [];
  for (let row = 1; row <= rowLimit; row += 1) {
    const definition = sheet.getRow(row);
    if (!definition.hidden)
      rows.push({ index: row, height: Math.round((definition.height ?? defaultHeight) * (4 / 3)) });
  }
  const left = new Map();
  let offset = HEADER_WIDTH;
  for (const column of columns) {
    left.set(column.index, offset);
    offset += column.width;
  }
  let top = HEADER_HEIGHT;
  const tops = new Map();
  for (const row of rows) {
    tops.set(row.index, top);
    top += row.height;
  }

  const head = columns
    .map(
      (column) =>
        `<th scope="col"${
          column.index <= frozenColumns ? ` class="is-frozen" style="left:${left.get(column.index)}px"` : ""
        }>${columnName(column.index)}</th>`
    )
    .join("");
  const body = rows
    .map((row) => {
      const frozenRow = row.index <= frozenRows;
      const cells = columns
        .map((column) => {
          if (covered.has(`${row.index}:${column.index}`)) return "";
          const cell = sheet.getCell(row.index, column.index);
          const merge = merges.get(cell.address);
          const text = cellText(cell);
          const style = cellStyle(sheet, cell, merge, theme, gridlines);
          if (!merge && text && !cell.alignment?.wrapText && isEmpty(sheet, row.index, column.index + 1))
            style.push("overflow:visible");
          const frozenColumn = column.index <= frozenColumns;
          if (frozenColumn || frozenRow) {
            // Frozen cells cover the ones scrolling under them.
            if (!style.some((rule) => rule.startsWith("background:"))) style.push("background:#fff");
            style.push("position:sticky", `z-index:${frozenColumn && frozenRow ? 3 : 2}`);
            if (frozenColumn) style.push(`left:${left.get(column.index)}px`);
            if (frozenRow) style.push(`top:${tops.get(row.index)}px`);
          }
          const span = merge
            ? `${merge.rows > 1 ? ` rowspan="${merge.rows}"` : ""}${merge.columns > 1 ? ` colspan="${merge.columns}"` : ""}`
            : "";
          return `<td${span} style="${esc(style.join(";"))}">${esc(text)}</td>`;
        })
        .join("");
      return `<tr style="height:${row.height}px"><th scope="row"${
        frozenRow ? ` class="is-frozen" style="top:${tops.get(row.index)}px"` : ""
      }>${row.index}</th>${cells}</tr>`;
    })
    .join("");
  const more =
    lastRow > rowLimit || lastColumn > columnLimit
      ? `<p class="office-sheet-more">${esc(ui("文件较大，仅显示前部分内容。下载可查看完整文件。"))}</p>`
      : "";
  const width = offset;
  // A cut-off sheet ends at the note below it; a whole one grows to the drawer (fill).
  const padding = more
    ? ""
    : ` data-pad-column="${columnLimit + 1}" data-pad-row="${rowLimit + 1}" data-pad-width="${Math.round(
        defaultWidth * 7 + 5
      )}" data-pad-height="${Math.round(defaultHeight * (4 / 3))}" data-frozen-left="${columns
        .filter((column) => column.index <= frozenColumns)
        .map((column) => left.get(column.index))
        .join(",")}"`;
  return `<table style="width:${width}px"${padding}${gridlines ? "" : ' class="no-gridlines"'}><colgroup><col style="width:${HEADER_WIDTH}px">${columns
    .map((column) => `<col style="width:${column.width}px">`)
    .join(
      ""
    )}</colgroup><thead><tr><th class="office-sheet-corner"></th>${head}</tr></thead><tbody>${body}</tbody></table>${more}`;
}

function columnName(index) {
  let name = "";
  for (let rest = index; rest > 0; rest = Math.floor((rest - 1) / 26))
    name = String.fromCharCode(65 + ((rest - 1) % 26)) + name;
  return name;
}

function isEmpty(sheet, row, column) {
  if (column > MAX_COLUMNS) return true;
  const value = sheet.getCell(row, column).value;
  return value === null || value === undefined || value === "";
}

/** What Excel shows in the cell: the formula's result, formatted by the cell's number format. */
function cellText(cell) {
  let value = cell.value;
  if (value && typeof value === "object" && !(value instanceof Date)) {
    if ("result" in value) value = value.result;
    else if ("richText" in value) return value.richText.map((run) => run.text).join("");
    else if ("text" in value) {
      const text = value.text;
      return typeof text === "object" && text && "richText" in text
        ? text.richText.map((run) => run.text).join("")
        : String(text ?? "");
    } else if ("error" in value) return String(value.error);
  }
  if (value && typeof value === "object" && "error" in value) return String(value.error);
  // ExcelJS turns date serials into UTC dates; SSF wants the serial back.
  if (value instanceof Date) value = value.getTime() / 86_400_000 + 25_569;
  if (typeof value === "number") return formatNumber(cell.numFmt, value);
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  return value === null || value === undefined ? "" : String(value);
}

function formatNumber(format, value) {
  const code = format || "General";
  for (const candidate of [code, quoteCurrency(code)]) {
    try {
      return SSF.format(candidate, value);
      // eslint-disable-next-line no-restricted-syntax -- a format code SSF cannot read is the file's own data; the next candidate, and finally General, still shows the value
    } catch {
      /* try the next candidate */
    }
  }
  return SSF.format("General", value);
}

/** Bare currency signs are valid in Excel but not in SSF until quoted. */
function quoteCurrency(code) {
  return code.replace(/(^|[^"\\])([¥$€£₩₹])/g, '$1"$2"');
}

function cellStyle(sheet, cell, merge, theme, gridlines) {
  const style = [];
  const fill = cell.fill;
  const background =
    fill?.type === "pattern" && fill.pattern !== "none"
      ? color(fill.fgColor ?? fill.bgColor, theme)
      : fill?.type === "gradient"
        ? color(fill.stops?.[0]?.color, theme)
        : "";
  if (background) style.push(`background:${background}`);
  const font = cell.font;
  if (font?.bold) style.push("font-weight:600");
  if (font?.italic) style.push("font-style:italic");
  const lines = [font?.underline ? "underline" : "", font?.strike ? "line-through" : ""].filter(Boolean);
  if (lines.length) style.push(`text-decoration:${lines.join(" ")}`);
  const ink = color(font?.color, theme);
  if (ink) style.push(`color:${ink}`);
  const size = Number(font?.size);
  if (size > 0 && size !== 11) style.push(`font-size:${Math.round(size * (4 / 3) * 10) / 10}px`);
  const alignment = cell.alignment;
  const value = cell.value;
  const result = value && typeof value === "object" && "result" in value ? value.result : value;
  const horizontal =
    {
      left: "left",
      center: "center",
      centerContinuous: "center",
      right: "right",
      justify: "justify",
      distributed: "justify",
      fill: "left"
    }[alignment?.horizontal ?? ""] ??
    (typeof result === "number" || result instanceof Date
      ? "right"
      : typeof result === "boolean"
        ? "center"
        : "left");
  if (horizontal !== "left") style.push(`text-align:${horizontal}`);
  const vertical = { top: "top", middle: "middle", distributed: "middle", justify: "middle" }[
    alignment?.vertical ?? ""
  ];
  if (vertical) style.push(`vertical-align:${vertical}`);
  if (alignment?.wrapText) style.push("white-space:pre-wrap");
  const indent = Number(alignment?.indent);
  if (indent > 0) style.push(`padding-left:${4 + indent * 9}px`);
  // Each line between two cells belongs to the cell above or to the left of it.
  const below = sheet.getCell(cell.row + (merge?.rows ?? 1), cell.col);
  const after = sheet.getCell(cell.row, cell.col + (merge?.columns ?? 1));
  const grid = gridlines ? "1px solid var(--office-gridline)" : "0";
  style.push(`border-right:${line(cell.border?.right, theme) || line(after.border?.left, theme) || grid}`);
  style.push(`border-bottom:${line(cell.border?.bottom, theme) || line(below.border?.top, theme) || grid}`);
  if (cell.row === 1 && cell.border?.top) style.push(`border-top:${line(cell.border.top, theme)}`);
  if (cell.col === 1 && cell.border?.left) style.push(`border-left:${line(cell.border.left, theme)}`);
  return style;
}

function line(edge, theme) {
  const kind = edge?.style ? BORDER_STYLES[edge.style] : undefined;
  return kind ? `${kind} ${color(edge.color, theme) || "#000"}` : "";
}

/** A colour given as ARGB, as a theme slot with a tint, or as a legacy palette index. */
function color(value, theme) {
  if (!value) return "";
  // Colours come from the file and end up in a style attribute, so only six hex digits pass.
  if (typeof value.argb === "string" && HEX.test(value.argb.slice(-6))) return `#${value.argb.slice(-6)}`;
  if (typeof value.theme === "number" && theme[value.theme]) return tint(theme[value.theme], value.tint ?? 0);
  if (typeof value.indexed === "number" && INDEXED[value.indexed]) return `#${INDEXED[value.indexed]}`;
  return "";
}

/** Excel's tint: lighten toward white or darken toward black in HSL lightness. */
function tint(hex, amount) {
  if (!amount) return `#${hex}`;
  const [r, g, b] = [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let lightness = (max + min) / 2;
  const delta = max - min;
  const saturation = delta ? delta / (1 - Math.abs(2 * lightness - 1)) : 0;
  let hue = 0;
  if (delta) hue = max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  lightness = amount < 0 ? lightness * (1 + amount) : lightness * (1 - amount) + amount;
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const x = chroma * (1 - Math.abs((hue % 2) - 1));
  const m = lightness - chroma / 2;
  const sector = Math.floor(((hue % 6) + 6) % 6);
  const [rr, gg, bb] = [
    [chroma, x, 0],
    [x, chroma, 0],
    [0, chroma, x],
    [0, x, chroma],
    [x, 0, chroma],
    [chroma, 0, x]
  ][sector];
  return `#${[rr, gg, bb]
    .map((channel) =>
      Math.round((channel + m) * 255)
        .toString(16)
        .padStart(2, "0")
    )
    .join("")}`;
}

/** The workbook theme's colour scheme in cell-index order, or Office's defaults. */
function themeColors(xml) {
  if (typeof xml !== "string") return DEFAULT_THEME;
  const scheme = new DOMParser().parseFromString(xml, "application/xml");
  const slot = (name) => {
    const node = scheme.getElementsByTagNameNS("*", name)[0];
    const value = node?.getElementsByTagNameNS("*", "srgbClr")[0]?.getAttribute("val");
    const system = node?.getElementsByTagNameNS("*", "sysClr")[0]?.getAttribute("lastClr");
    const hex = value || system;
    return hex && HEX.test(hex) ? hex : undefined;
  };
  const names = [
    "lt1",
    "dk1",
    "lt2",
    "dk2",
    "accent1",
    "accent2",
    "accent3",
    "accent4",
    "accent5",
    "accent6",
    "hlink",
    "folHlink"
  ];
  return names.map((name, index) => slot(name) ?? DEFAULT_THEME[index]);
}
