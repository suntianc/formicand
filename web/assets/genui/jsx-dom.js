import { shapeMotion, svgAttribute, svgColour, svgNode } from "./svg.js";
import { sliderRatio } from "./spec.js";

// Guest data is never HTML. Build only the small vocabulary below, in place
// so sliders, keyboard focus and animations survive a calculation.
const html = new Set([
  "div",
  "section",
  "p",
  "span",
  "strong",
  "em",
  "small",
  "h3",
  "h4",
  "ul",
  "ol",
  "li",
  "label",
  "output",
  "button",
  "input"
]);
const layout = new Map([
  ["display", ["flex", "block", "inline-flex", "inline-block", "grid"]],
  ["flexDirection", ["row", "column"]],
  ["flexWrap", ["wrap", "nowrap"]],
  ["alignItems", ["flex-start", "center", "flex-end", "stretch", "baseline"]],
  ["justifyContent", ["flex-start", "center", "flex-end", "space-between", "space-around"]],
  ["textAlign", ["left", "right", "center", "start", "end"]],
  ["fontWeight", ["400", "500", "600", "700", "bold", "normal"]]
]);
const spacing = new Set(["gap", "padding", "marginTop", "marginBottom", "fontSize", "borderRadius"]);

function setStyle(element, style) {
  if (style == null) {
    element.removeAttribute("style");
    return;
  }
  const rules = [];
  for (const [key, value] of Object.entries(style)) {
    let safe;
    if (layout.get(key)?.includes(String(value))) safe = String(value);
    else if (spacing.has(key) && /^\d{1,2}(?:px)?$/.test(value)) safe = parseInt(value, 10) + "px";
    else if (key === "color" || key === "backgroundColor") safe = svgColour(String(value));
    else throw new Error("不支持的样式");
    rules.push(key.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()) + ":" + safe);
  }
  element.style.cssText = rules.join(";");
}

const common = new Set(["key", "style", "aria-label", "onClick", "onChange", "onInput"]);
const inputKeys = new Set(["type", "value", "checked", "min", "max", "step", "disabled"]);

function attributes(node, props, svg) {
  const tag = node.localName;
  const attrs = new Map();
  const click = props.onClick;
  const input = props.onInput ?? props.onChange;
  for (const id of [click, input]) {
    if (id != null && (!Number.isSafeInteger(id) || id < 0)) throw new Error("无效的控件事件");
  }
  if (click != null && tag !== "button" && !svg) throw new Error("点击仅支持按钮和图形");
  if (input != null && tag !== "input") throw new Error("输入事件需要控件");
  if (tag === "button") attrs.set("type", "button");
  if (tag === "input") {
    if (!["range", "checkbox"].includes(props.type)) throw new Error("仅支持滑块和勾选框");
    attrs.set("type", props.type);
  }
  const label = props["aria-label"] ?? (svg ? props.label : undefined);
  if (label) attrs.set("aria-label", String(label).slice(0, 256));
  if (svg) {
    if (tag === "svg") {
      attrs.set("role", "img");
      attrs.set("fill", "currentColor");
    }
    if (click != null) {
      if (!attrs.has("aria-label")) throw new Error("可操作的图形需要标签");
      attrs.set("role", "button");
      attrs.set("tabindex", "0");
    }
  }
  for (const [key, value] of Object.entries(props)) {
    if (common.has(key) || value == null) continue;
    if (svg) {
      if (key !== "motion" && key !== "label") attrs.set(...svgAttribute(key, value));
    } else if (tag === "input" && inputKeys.has(key)) {
      if (["min", "max", "step"].includes(key) && Number.isFinite(Number(value)))
        attrs.set(key, String(value));
    } else if (!(tag === "button" && (key === "disabled" || key === "type")))
      throw new Error("不支持的控件属性");
  }
  for (const attr of [...node.attributes]) {
    if (!attrs.has(attr.name) && attr.name !== "style" && attr.name !== "data-gu-motion")
      node.removeAttribute(attr.name);
  }
  for (const [key, value] of attrs) if (node.getAttribute(key) !== value) node.setAttribute(key, value);
  if (svg) shapeMotion(node, props.motion);
  setStyle(node, props.style);
  if (tag === "input" || tag === "button") node.disabled = Boolean(props.disabled);
  if (tag === "input") {
    if (props.type === "checkbox") node.checked = Boolean(props.checked);
    else {
      if (props.value != null && node.value !== String(props.value)) node.value = String(props.value);
      node.style.setProperty("--ratio", sliderRatio(node.value, node.min, node.max));
    }
  }
  return { click, input };
}

export function localDom(root, emit) {
  const bindings = new WeakMap();
  const click = (event) => {
    const node = event.target.closest("button,[role=button]");
    const id = bindings.get(node)?.click;
    if (id == null) return;
    if (event.type === "keydown") {
      if (node.localName === "button" || !["Enter", " "].includes(event.key) || event.repeat) return;
      event.preventDefault();
    }
    event.stopPropagation();
    emit({ id, target: {} });
  };
  root.addEventListener("click", click);
  root.addEventListener("keydown", click);
  root.addEventListener("input", (event) => {
    const node = event.target;
    if (node.type === "range") node.style.setProperty("--ratio", sliderRatio(node.value, node.min, node.max));
    const id = bindings.get(node)?.input;
    if (id != null) emit({ id, target: { value: node.value, checked: node.checked } });
  });

  let count;
  function patch(parent, children, insideSvg, depth) {
    let index = 0;
    function part(child, level) {
      if (level > 32 || ++count > 2048) throw new Error("显示内容过多");
      if (child == null || typeof child === "boolean") return;
      if (Array.isArray(child)) {
        for (const item of child) part(item, level + 1);
        return;
      }
      const old = parent.childNodes[index++];
      if (typeof child === "string" || typeof child === "number") {
        const text = String(child);
        if (old?.nodeType === Node.TEXT_NODE) {
          if (old.data !== text) old.data = text;
        } else if (old) old.replaceWith(document.createTextNode(text));
        else parent.append(document.createTextNode(text));
        return;
      }
      const { tag, props, children: nested } = child;
      const svg = insideSvg || tag === "svg";
      if ((!svg && !html.has(tag)) || !Array.isArray(nested) || !props || typeof props !== "object")
        throw new Error("不支持的显示元素");
      let node = old;
      if (old?.localName !== tag) {
        node = svg ? svgNode(tag) : document.createElement(tag);
        if (old) old.replaceWith(node);
        else parent.append(node);
      }
      bindings.set(node, attributes(node, props, svg));
      patch(node, nested, svg, level + 1);
      if (tag === "svg" && props.onClick == null && node.querySelector('[role="button"]'))
        node.setAttribute("role", "group");
    }
    part(children, depth);
    while (parent.childNodes.length > index) parent.lastChild.remove();
  }
  return (tree) => {
    count = 0;
    patch(root, tree, false, 0);
  };
}
