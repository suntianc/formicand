import { drawingBox, shapeButton, shapeMotion, svgAttribute, svgNode } from "./svg.js";

function draggable(shape, spec, box, { bound, watch, read, setLater }) {
  const axes = ["x", "y"].flatMap((key, i) => {
    if (!spec.drag[key]) return [];
    return [{ key, name: bound(spec.drag[key]), min: box[i], max: box[i] + box[i + 2] }];
  });
  if (!axes.length || !spec.label) throw new Error("拖动图形需要标签和绑定坐标");
  const first = axes[0];
  shape.setAttribute("role", "slider");
  shape.setAttribute("tabindex", "0");
  shape.setAttribute("aria-label", spec.label);
  shape.setAttribute("aria-valuemin", first.min);
  shape.setAttribute("aria-valuemax", first.max);
  shape.setAttribute("aria-orientation", first.key === "x" ? "horizontal" : "vertical");
  watch((view) => {
    shape.setAttribute("aria-valuenow", view.signal(first.name));
    if (axes.length > 1)
      shape.setAttribute(
        "aria-valuetext",
        axes.map(({ key, name }) => key + " " + view.signal(name)).join(", ")
      );
  });
  const move = ({ name, min, max }, value) => setLater(name, Math.max(min, Math.min(max, Math.round(value))));
  shape.addEventListener("keydown", (event) => {
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const axis =
      axes.find(({ key }) => key === (["ArrowLeft", "ArrowRight"].includes(event.key) ? "x" : "y")) ?? first;
    move(axis, Number(read(axis.name)) + step * (event.shiftKey ? 10 : 1));
  });
  // Cache the screen transform for the gesture. Writes are batched by the
  // graph, so there is no layout read on every pointer move.
  let inverse;
  shape.addEventListener("pointerdown", (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    const matrix = shape.ownerSVGElement.getScreenCTM();
    inverse = undefined;
    if (!matrix || matrix.a * matrix.d === matrix.b * matrix.c) return;
    inverse = matrix.inverse();
    shape.setPointerCapture(event.pointerId);
  });
  const drag = (event) => {
    if (!inverse || !shape.hasPointerCapture(event.pointerId)) return;
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(inverse);
    for (const axis of axes) move(axis, point[axis.key]);
  };
  shape.addEventListener("pointermove", drag, { passive: true });
  shape.addEventListener("pointerup", drag);
}

const meta = new Set(["type", "text", "label", "set", "drag", "motion"]);

export function buildDrawing(el, node, path, kit) {
  const { fail, watch, template, action } = kit;
  if (!Array.isArray(node.shapes) || node.shapes.length > 512) fail(path, "shapes 须为最多 512 个图形的数组");
  const svg = svgNode("svg");
  svg.setAttribute("role", "group");
  svg.setAttribute("aria-label", String(node.label || "绘图"));
  svg.setAttribute("fill", "currentColor");
  let at = path;
  try {
    const box = drawingBox(node.viewBox ?? [0, 0, 400, 200]);
    svg.setAttribute("viewBox", box.join(" "));
    node.shapes.forEach((spec, index) => {
      at = `${path}.shapes[${index}]`;
      const shape = svgNode(spec?.type);
      shapeMotion(shape, spec.motion);
      const dynamic = [];
      for (const [key, value] of Object.entries(spec)) {
        if (meta.has(key)) continue;
        if (typeof value === "string" && value.includes("{{")) {
          const read = template(value, at, String);
          dynamic.push((view) => shape.setAttribute(...svgAttribute(key, read(view))));
        } else shape.setAttribute(...svgAttribute(key, value));
      }
      if (spec.type === "text") {
        const text = template(spec.text, at);
        dynamic.push((view) => {
          shape.textContent = text(view);
        });
      }
      if (dynamic.length)
        watch((view) => {
          // A transient invalid result such as division by zero hides only this
          // shape. It is eligible to return on the very next input.
          try {
            for (const update of dynamic) update(view);
            shape.removeAttribute("visibility");
          } catch (error) {
            shape.setAttribute("visibility", "hidden");
            shape.dataset.error = error.message;
          }
        });
      if (spec.drag) draggable(shape, spec, box, kit);
      else if (spec.set) shapeButton(shape, spec.label, action(spec.set, at));
      else if (spec.label) shape.setAttribute("aria-label", spec.label);
      svg.append(shape);
    });
  } catch (error) {
    fail(at, error.message);
  }
  el.append(svg);
}
