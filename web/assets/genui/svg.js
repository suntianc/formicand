// The same small SVG vocabulary is used for drawings and local JSX. No
// markup, links, resources, selectors or arbitrary style reach the document.
const geometry = new Set([
  "x",
  "y",
  "x1",
  "x2",
  "y1",
  "y2",
  "width",
  "height",
  "rx",
  "ry",
  "r",
  "cx",
  "cy",
  "dx",
  "dy",
  "stroke-width",
  "font-size",
  "opacity",
  "stroke-opacity",
  "fill-opacity"
]);
const aliases = new Map([
  ["strokeWidth", "stroke-width"],
  ["strokeLinecap", "stroke-linecap"],
  ["strokeLinejoin", "stroke-linejoin"],
  ["strokeDasharray", "stroke-dasharray"],
  ["textAnchor", "text-anchor"],
  ["fontSize", "font-size"],
  ["fillOpacity", "fill-opacity"],
  ["strokeOpacity", "stroke-opacity"],
  ["fontWeight", "font-weight"]
]);
const options = new Map([
  ["text-anchor", ["start", "middle", "end"]],
  ["font-weight", ["400", "500", "600", "700", "normal", "bold"]],
  ["stroke-linecap", ["butt", "round", "square"]],
  ["stroke-linejoin", ["round", "miter", "bevel"]]
]);
const colours = new Set(["ok", "warn", "danger", "info", "muted"]);
const shapes = new Set(["g", "circle", "ellipse", "path", "rect", "line", "polyline", "polygon", "text"]);
const validNumber = (value) => value !== "" && Math.abs(Number(value)) <= 1_000_000;

export function svgNode(tag) {
  if (tag !== "svg" && !shapes.has(tag)) throw new Error("不支持的 SVG 图形");
  return document.createElementNS("http://www.w3.org/2000/svg", tag);
}

export function drawingBox(value) {
  const box = (
    Array.isArray(value)
      ? value
      : String(value)
          .trim()
          .split(/[\s,]+/)
  ).map(Number);
  if (box.length !== 4 || !box.every(validNumber) || box[2] <= 0 || box[3] <= 0)
    throw new Error("viewBox 须包含起点、宽度和高度");
  return box;
}

export function svgColour(value) {
  if (colours.has(value)) return "var(--genui-" + value + ")";
  if (/^(?:#[a-f\d]{3,4}|#[a-f\d]{6}|#[a-f\d]{8}|none|transparent|currentColor|black|white)$/i.test(value))
    return value;
  throw new Error("颜色须为主题色或十六进制颜色");
}

/** Return only an explicitly allowed name and a validated, inert value. */
export function svgAttribute(key, raw) {
  const name = aliases.get(key) ?? key;
  const value = String(raw).trim();
  if (name === "viewBox") return [name, drawingBox(raw).join(" ")];
  if (name === "fill" || name === "stroke") return [name, svgColour(value)];
  if (geometry.has(name) && validNumber(value)) return [name, String(Number(value))];
  if (options.get(name)?.includes(value)) return [name, value];
  if (value.length <= 16384) {
    if (name === "d" && /^[aAcChHlLmMqQsStTvVzZeE0-9+.,\s-]+$/.test(value)) return [name, value];
    if ((name === "points" || name === "stroke-dasharray") && /^[eE0-9+.,\s-]+$/.test(value))
      return [name, value];
    if (
      name === "transform" &&
      value.length <= 256 &&
      /^(?:(?:translate|scale|rotate|matrix|skewX|skewY)\([eE0-9+.,\s-]+\)\s*)+$/.test(value)
    )
      return [name, value];
  }
  throw new Error("不支持的 SVG 属性或值 " + name.slice(0, 64));
}

export function shapeMotion(node, motion) {
  if (motion === "spin" || motion === "pulse") node.dataset.guMotion = motion;
  else node.removeAttribute("data-gu-motion");
}

export function shapeButton(node, label, action) {
  if (!label) throw new Error("可操作的图形需要标签");
  node.setAttribute("role", "button");
  node.setAttribute("tabindex", "0");
  node.setAttribute("aria-label", label);
  node.addEventListener("click", action);
  node.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    if (!event.repeat) action();
  });
}
