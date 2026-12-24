/**
 * The pure half of the ```ui block renderer: rewriting expressions, fitting a
 * model-written Vega-Lite chart to the client's palette, and formatting values.
 * Nothing here touches the DOM or loads Vega, so it is cheap to import and test.
 */

/**
 * Read a ```ui block's JSON. A model's slips with brackets (one closed twice,
 * one left open at the end, a comma before a closing bracket) would void the
 * whole view, so when the text does not parse its brackets are balanced
 * outside strings and it is read again; the first error stands if that fails.
 */
export function parseUiSource(source) {
  try {
    return JSON.parse(source);
  } catch (error) {
    try {
      return JSON.parse(balanceBrackets(source));
    } catch {
      // The repair was only a second try; the original error explains the block.
      throw error;
    }
  }
}

const CLOSERS = { "{": "}", "[": "]" };

/**
 * The prefix of a streaming block ending at a complete body/children item.
 * Only close its surrounding containers. A partial string, chart datum or
 * button is never made into a part by guessing what the model will write.
 */
export function previewUiSource(source) {
  const stack = [];
  const ends = [];
  let key;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '"') {
      const start = ++i;
      for (; i < source.length && source[i] !== '"'; i++) if (source[i] === "\\") i++;
      key = source.slice(start, i);
    } else if (ch === "{" || ch === "[") {
      const parent = stack.at(-1);
      const list = ch === "[" && ((parent?.root && key === "body") || (parent?.part && key === "children"));
      stack.push({
        close: CLOSERS[ch],
        root: stack.length === 0 && ch === "{",
        list,
        part: parent?.list && ch === "{"
      });
      key = undefined;
    } else if (ch === "}" || ch === "]") {
      const frame = stack.pop();
      if (frame?.close !== ch) break;
      if (frame.part) ends.push({ end: i + 1, depth: stack.length / 2 });
      key = undefined;
    }
  }
  // Each nested children list has one surrounding part, just as the body
  // has the root object. Usually one parse suffices. If the tail is broken,
  // find the last valid prefix without parsing every sibling again.
  let low = 0;
  let high = ends.length - 1;
  let preview;
  let index = high;
  while (low <= high) {
    const { end, depth } = ends[index];
    const candidate = source.slice(0, end) + "]}".repeat(depth);
    try {
      JSON.parse(candidate);
      preview = candidate;
      low = index + 1;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      high = index - 1;
    }
    index = Math.floor((low + high) / 2);
  }
  return preview;
}

/** Drop closing brackets that close nothing open, commas before a closer, and close what is left open. */
export function balanceBrackets(source) {
  const open = [];
  let out = "";
  let inString = false;
  let escaped = false;
  for (const char of source) {
    if (inString) {
      out += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char in CLOSERS) open.push(CLOSERS[char]);
    else if (char === "}" || char === "]") {
      if (open.at(-1) !== char) continue;
      open.pop();
      out = out.replace(/,\s*$/, "");
    }
    out += char;
  }
  if (inString) out += '"';
  return out.replace(/,\s*$/, "") + open.reverse().join("");
}

export const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function sliderRatio(value, min, max) {
  const start = Number(min || 0);
  const span = Number(max === "" ? 100 : max) - start;
  return String(span > 0 ? Math.max(0, Math.min(1, (Number(value) - start) / span)) : 0);
}

// Save only direct substitutions in the outgoing message. In particular, a
// private draft in another field must never hitch a ride on a button click.
export function submittedValues(send, state, read) {
  const values = {};
  const scalar = (value) =>
    Number.isFinite(value) ||
    typeof value === "boolean" ||
    (typeof value === "string" && value.length <= 2048);
  for (const [, name] of String(send).matchAll(/\{\{\s*([A-Za-z_]\w{0,127})\s*\}\}/g)) {
    if (!Object.hasOwn(state, name) || Object.hasOwn(Object.prototype, name) || name === "prototype")
      continue;
    const value = read(name);
    if (scalar(value) || (Array.isArray(value) && value.length <= 128 && value.every(scalar))) {
      values[name] = value;
      if (new TextEncoder().encode(JSON.stringify(values)).length > 8192) {
        delete values[name];
        break;
      }
    }
  }
  return values;
}
// Names expressions themselves use; a variable can never take them.
export const FORBIDDEN = new Set(["datum", "event", "item", "parent"]);
// Names Vega keeps for its own signals. A variable may use them: it is renamed
// inside the signal graph and every expression is rewritten to match.
export const RENAMED = new Set(["width", "height", "padding", "autosize", "cursor", "background"]);
const EXPRESSION_KEYS = new Set(["filter", "calculate", "expr", "test", "signal", "labelExpr"]);

/** Rewrite free identifiers in a Vega expression; strings and `a.b` members are left alone. */
export function renameIdentifiers(expr, rename) {
  let out = "";
  for (let i = 0; i < expr.length;) {
    const c = expr[i];
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < expr.length && expr[j] !== c) j += expr[j] === "\\" ? 2 : 1;
      out += expr.slice(i, j + 1);
      i = j + 1;
    } else if (/[0-9]/.test(c)) {
      const number = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(expr.slice(i))[0];
      out += number;
      i += number.length;
    } else if (/[A-Za-z_$]/.test(c)) {
      const id = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(expr.slice(i))[0];
      const member = /\.\s*$/.test(out);
      out += !member && rename.has(id) ? rename.get(id) : id;
      i += id.length;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Rewrite the expressions inside a chart spec (filter, calculate, test…). */
export function renameInSpec(value, rename, key) {
  if (!rename.size) return value;
  if (typeof value === "string") return EXPRESSION_KEYS.has(key) ? renameIdentifiers(value, rename) : value;
  if (Array.isArray(value)) return value.map((item) => renameInSpec(item, rename, key));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, renameInSpec(v, rename, k)]));
  return value;
}

const COLOR_KEYS = new Set(["color", "fill", "stroke"]);
// d3 time directives (%m, %-d, %Y…); d3 number formats only end in a bare "%".
const TIME_FORMAT = /%[-_0]?[a-zA-Z]/;
const LEGEND_CHANNELS = ["color", "fill", "stroke", "shape", "size", "opacity", "strokeDash"];
export const COLOR_NAMES = ["ok", "warn", "danger", "info", "muted"];

/**
 * Fit a model-written chart to the client: colour names (danger, warn, ok,
 * info, muted) become the palette's colours, legends carry no title, a date
 * pattern on an untyped field formats as a date, a position at an expression
 * is a number, and the client decides size, background and config.
 */
export function fitChart(spec, palette) {
  const paint = (v) => (typeof v === "string" && Object.hasOwn(palette.named, v) ? palette.named[v] : v);
  const walk = (value, key, inColor) => {
    if (Array.isArray(value)) return value.map((v) => walk(v, key, inColor));
    if (typeof value === "string")
      return COLOR_KEYS.has(key) || (inColor && (key === "value" || key === "range")) ? paint(value) : value;
    if (!value || typeof value !== "object") return value;
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = walk(v, k, inColor || COLOR_KEYS.has(k));
    if (
      typeof out.format === "string" &&
      TIME_FORMAT.test(out.format) &&
      !out.formatType &&
      out.type !== "temporal"
    )
      out.formatType = "time";
    if (key === "encoding") {
      // A position at an expression needs a type Vega-Lite cannot guess; it is a number.
      for (const [channel, def] of Object.entries(out))
        if (
          def &&
          typeof def === "object" &&
          !Array.isArray(def) &&
          def.datum?.expr !== undefined &&
          !def.type
        )
          out[channel] = { ...def, type: "quantitative" };
      for (const channel of LEGEND_CHANNELS) {
        const def = out[channel];
        if (
          def &&
          typeof def === "object" &&
          !Array.isArray(def) &&
          def.legend !== null &&
          (def.field || def.aggregate)
        )
          out[channel] = { ...def, legend: { ...(def.legend ?? {}), title: null } };
      }
    }
    return out;
  };
  const fitted = walk(spec, undefined, false);
  delete fitted.$schema;
  delete fitted.background;
  delete fitted.config;
  return fitted;
}

/** Vega-Lite config built from the palette the page's theme provides. */
export function chartConfig(palette) {
  return {
    background: null,
    font: palette.font,
    padding: { top: 6, right: 4, bottom: 2, left: 2 },
    view: { stroke: null },
    axis: {
      domain: false,
      ticks: false,
      gridColor: palette.grid,
      labelColor: palette.muted,
      titleColor: palette.muted,
      labelFontSize: 12,
      titleFontSize: 12,
      titleFontWeight: 400,
      labelPadding: 6,
      titlePadding: 8,
      labelFlush: true
    },
    axisX: { grid: false, domain: true, domainColor: palette.domain, labelAngle: 0 },
    axisY: { tickCount: 5 },
    axisQuantitative: { labelExpr: "abs(datum.value) >= 10000 ? cnum(datum.value) : datum.label" },
    axisTemporal: { format: "%-m/%-d", formatType: "time" },
    axisBand: { grid: false },
    legend: {
      orient: "top",
      direction: "horizontal",
      title: null,
      labelColor: palette.muted,
      labelFontSize: 12,
      symbolType: "circle",
      symbolSize: 60,
      columnPadding: 14,
      padding: 0,
      offset: 10
    },
    header: { labelColor: palette.muted, titleColor: palette.muted },
    title: { color: palette.text, fontSize: 14, fontWeight: 600, anchor: "start", offset: 10 },
    range: { category: palette.series, ramp: palette.ramp, heatmap: palette.ramp },
    mark: { color: palette.series[0], tooltip: { content: "data" } },
    line: { strokeWidth: 2, strokeCap: "round", strokeJoin: "round", interpolate: "monotone" },
    area: { opacity: 0.25, line: { strokeWidth: 2 }, interpolate: "monotone" },
    point: { filled: true, size: 36 },
    bar: { cornerRadiusEnd: 4, discreteBandSize: { band: 0.6 } },
    arc: { stroke: palette.block, strokeWidth: 2 },
    rect: { cornerRadius: 3 },
    text: { color: palette.text, fontSize: 12 },
    rule: { color: palette.rule, strokeDash: [4, 4] }
  };
}

/** 12345 -> "1.23万", 1.2e8 -> "1.2亿"; small numbers keep up to two decimals. */
export function cnum(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return String(value ?? "");
  const abs = Math.abs(value);
  const short = (n) => Number(n.toFixed(n >= 100 ? 0 : n >= 10 ? 1 : 2)).toString();
  if (abs >= 1e8) return `${value < 0 ? "-" : ""}${short(abs / 1e8)}亿`;
  if (abs >= 1e4) return `${value < 0 ? "-" : ""}${short(abs / 1e4)}万`;
  return Number(value.toFixed(abs >= 100 ? 0 : 2)).toLocaleString("zh-CN");
}

/** How a value reads in text: numbers with grouping and at most two decimals. */
export function display(value) {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return String(value);
    return value.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
  }
  if (Array.isArray(value)) return value.map(display).join("、");
  return value === undefined || value === null ? "" : String(value);
}

// A cell reads as a number: digits with an optional sign, currency or short unit.
const NUMERIC =
  /^[-+−]?[¥$€]?\d[\d,]*(\.\d+)?\s?(%|‰|万|亿|元|万元|亿元|倍|年|个月|月|天|次|个|小时|分钟|秒|ms|s|GB|MB|KB|kg|km)?$/;
export const isNumericCell = (text) => NUMERIC.test(text.trim());

/** Data must be inline; a `url` anywhere under `data` would only fail later, quietly. */
export function loadsUrl(value, underData = false) {
  if (Array.isArray(value)) return value.some((v) => loadsUrl(v, underData));
  if (!value || typeof value !== "object") return false;
  if (underData && "url" in value) return true;
  return Object.entries(value).some(([k, v]) => loadsUrl(v, underData || k === "data"));
}

/** Chinese month and weekday names for chart axes and tooltips. */
export const ZH_TIME = {
  dateTime: "%x %A %X",
  date: "%Y/%-m/%-d",
  time: "%H:%M:%S",
  periods: ["上午", "下午"],
  days: ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"],
  shortDays: ["周日", "周一", "周二", "周三", "周四", "周五", "周六"],
  months: [
    "一月",
    "二月",
    "三月",
    "四月",
    "五月",
    "六月",
    "七月",
    "八月",
    "九月",
    "十月",
    "十一月",
    "十二月"
  ],
  shortMonths: ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"]
};
