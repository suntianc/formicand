// The flow part of a ```ui block: steps, decisions and their edges, each step
// marked with how far it got. Boxes are measured in the page and placed by
// flow-layout.js; a narrow reply gets the compact form. A step with fields or
// actions opens them in a popover beside it.
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { reducedMotion } from "../ui/motion.js";
import { element } from "./fallback.js";
import {
  COMPACT_HEAD,
  COMPACT_PAD,
  analyseFlow,
  compactPlace,
  compactPlan,
  edgeKind,
  edgePaths,
  layoutFlow
} from "./flow-layout.js";

export const FLOW_STATES = ["done", "current", "wait", "error", "todo", "skip"];
const STATE_NAMES = {
  done: "已完成",
  current: "进行中",
  wait: "等你处理",
  error: "失败",
  todo: "未开始",
  skip: "没走到"
};
const MARKS = { done: "check", error: "close", skip: "minus", wait: "pause" };
const SHAPES = ["step", "decision", "terminal"];
const MAX_NODES = 60;
const SVG = "http://www.w3.org/2000/svg";
const EASE_STANDARD = "cubic-bezier(0.2, 0, 0, 1)";
const EASE_EXIT = "cubic-bezier(0.4, 0, 1, 1)";
let popovers = 0;

const svgElement = (tag, className) => {
  const el = document.createElementNS(SVG, tag);
  if (className) el.setAttribute("class", className);
  return el;
};

/**
 * Check a flow part and resolve its ids, lanes and edges. Edges left out join
 * the nodes in the order written.
 */
function readFlow(node, path, fail) {
  if (!Array.isArray(node.nodes) || node.nodes.length === 0) fail(`${path}.nodes`, "必须是非空数组");
  if (node.nodes.length > MAX_NODES) fail(`${path}.nodes`, `最多 ${MAX_NODES} 个节点`);
  const ids = new Map();
  node.nodes.forEach((item, i) => {
    const at = `${path}.nodes[${i}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) fail(at, "必须是对象");
    if (item.label === undefined && item.id === undefined) fail(`${at}.label`, "需要 label");
    const id = String(item.id ?? i);
    if (ids.has(id)) fail(`${at}.id`, `id ${JSON.stringify(id)} 重复`);
    ids.set(id, i);
  });
  const written = node.edges ?? node.nodes.slice(1).map((_, i) => ({ from: i, to: i + 1, implied: true }));
  if (!Array.isArray(written)) fail(`${path}.edges`, "必须是数组");
  const edges = written.map((edge, i) => {
    const at = `${path}.edges[${i}]`;
    if (!edge || typeof edge !== "object" || Array.isArray(edge)) fail(at, "必须是对象");
    const end = (key) => {
      if (edge.implied) return edge[key];
      const index = ids.get(String(edge[key]));
      if (index === undefined) fail(`${at}.${key}`, `没有 id 为 ${JSON.stringify(edge[key])} 的节点`);
      return index;
    };
    const from = end("from");
    const to = end("to");
    if (from === to) fail(at, "不能连回自己");
    return { from, to, label: edge.label };
  });
  if (node.lanes !== undefined && !Array.isArray(node.lanes)) fail(`${path}.lanes`, "必须是数组");
  // A lane a node names but the list leaves out is added after the others.
  const lanes = (node.lanes ?? []).map(String);
  const laneOf = node.nodes.map((item) => {
    if (item.lane === undefined) return lanes.length ? 0 : undefined;
    const name = String(item.lane);
    if (!lanes.includes(name)) lanes.push(name);
    return lanes.indexOf(name);
  });
  return { edges, lanes, laneOf, direction: node.direction === "right" ? "right" : "down" };
}

/**
 * Build a flow part into `el`. The kit is the renderer's: fail, exprSignal,
 * template, watch, build (one part), buildList (parts, buttons grouped) and
 * cleanup.
 */
export function buildFlow(el, node, path, kit) {
  const { fail, exprSignal, template, watch, build, buildList, cleanup } = kit;
  const { edges, lanes, laneOf, direction } = readFlow(node, path, fail);
  const count = node.nodes.length;
  const shapes = node.nodes.map((n) => (SHAPES.includes(n.shape) ? n.shape : "step"));
  const decisions = shapes.map((s) => s === "decision");
  el.dataset.direction = direction;

  const ruler = element("div", "gu-flow-ruler");
  const canvas = element("div", "gu-flow-canvas");
  canvas.setAttribute("role", "list");
  const svg = svgElement("svg", "gu-flow-edges");
  svg.setAttribute("aria-hidden", "true");
  const arrowLayer = svgElement("g");
  svg.append(arrowLayer);
  canvas.append(svg);
  el.append(ruler, canvas);

  // Lanes: a name and a divider each, and a rule under (or beside) the names.
  const laneEls = lanes.map((name) => {
    const lane = element("div", "gu-flow-lane");
    lane.setAttribute("aria-hidden", "true");
    const caption = element("span");
    caption.textContent = name;
    lane.append(caption);
    canvas.append(lane);
    return lane;
  });
  const laneRule = lanes.length ? element("div", "gu-flow-lane-rule") : undefined;
  if (laneRule) {
    laneRule.setAttribute("aria-hidden", "true");
    canvas.append(laneRule);
  }

  // Text that changes after drawing may change a box's size.
  let stale = true;
  const live = (text, at, target, sized = true) => {
    const render = template(text, at);
    watch((v) => {
      const next = render(v);
      if (target.textContent === next) return;
      target.textContent = next;
      if (sized) stale = true;
    });
  };

  const states = new Array(count).fill("");
  const items = node.nodes.map((n, i) => {
    const at = `${path}.nodes[${i}]`;
    const item = element("div", "gu-flow-item");
    item.setAttribute("role", "listitem");
    const clickable = Array.isArray(n.fields) || Array.isArray(n.actions);
    const box = element(clickable ? "button" : "div", "gu-flow-node");
    if (clickable) {
      box.type = "button";
      box.setAttribute("aria-haspopup", "dialog");
      box.setAttribute("aria-expanded", "false");
    }
    box.dataset.shape = shapes[i];
    if (decisions[i])
      box.insertAdjacentHTML(
        "afterbegin",
        '<svg class="gu-flow-diamond" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><polygon points="50,1 99,50 50,99 1,50" vector-effect="non-scaling-stroke"/></svg>'
      );
    const mark = element("span", "gu-flow-mark");
    const copy = element("span", "gu-flow-copy");
    const label = element("span", "gu-flow-label");
    live(n.label ?? n.id, `${at}.label`, label);
    copy.append(label);
    if (n.detail !== undefined) {
      const detail = element("span", "gu-flow-detail");
      live(n.detail, `${at}.detail`, detail);
      copy.append(detail);
    }
    // Shown only in the compact form, where edges and lanes are not drawn.
    const via = edges.find((e) => e.to === i && e.label !== undefined);
    if (via) {
      const tag = element("span", "gu-flow-via");
      live(via.label, `${path}.edges[${edges.indexOf(via)}].label`, tag);
      copy.prepend(tag);
    }
    const sr = element("span", "gu-flow-sr");
    box.append(mark, copy);
    if (laneOf[i] !== undefined) {
      const tag = element("span", "gu-flow-lane-tag");
      tag.textContent = lanes[laneOf[i]];
      box.append(tag);
    }
    box.append(sr);
    item.append(box);
    const own =
      n.state === undefined
        ? undefined
        : exprSignal(FLOW_STATES.includes(n.state) ? JSON.stringify(n.state) : n.state, `${at}.state`);
    let shown;
    watch((v) => {
      const state = own ? String(v.signal(own)) : "";
      states[i] = FLOW_STATES.includes(state) ? state : "";
      if (states[i]) box.dataset.state = states[i];
      else delete box.dataset.state;
      sr.textContent = states[i] ? ` ${ui(STATE_NAMES[states[i]])}` : "";
      const glyph = MARKS[states[i]] ?? "";
      if (glyph === shown) return;
      shown = glyph;
      mark.innerHTML = glyph ? icon(glyph) : "";
    });
    return { item, box, label, copy, clickable, at };
  });

  // Loops back are noted on the step they leave, in the compact form.
  const loops = analyseFlow(count, edges).back;
  edges.forEach((edge, i) => {
    if (!loops.has(i)) return;
    const notes = items[edge.from].copy;
    const back = element("span", "gu-flow-back");
    back.innerHTML = icon("undo");
    const target = element("span");
    live(node.nodes[edge.to].label ?? node.nodes[edge.to].id, `${path}.edges[${i}]`, target);
    back.append(target);
    notes.append(back);
  });

  const edgeEls = edges.map((edge, i) => {
    const g = svgElement("g", "gu-flow-edge");
    g.append(svgElement("path"), svgElement("path"));
    svg.insertBefore(g, arrowLayer);
    let tag;
    if (edge.label !== undefined) {
      tag = element("span", "gu-flow-tag");
      tag.setAttribute("aria-hidden", "true");
      live(edge.label, `${path}.edges[${i}].label`, tag);
      canvas.append(tag);
    }
    return { g, tag };
  });
  for (const { item } of items) canvas.append(item);

  // A state left out reads from its neighbours: reached when something after
  // it was, so a start or end marker colours its edge like the steps do.
  const stateful = () => states.some(Boolean);
  const implied = (i) => {
    if (states[i]) return states[i];
    const reached = edges.some(
      (e) => e.from === i && ["done", "current", "wait", "error"].includes(states[e.to])
    );
    return reached ? "done" : "todo";
  };
  let arrows = [];
  const paint = () => {
    const any = stateful();
    const kindOf = (e) => (any ? edgeKind(implied(e.from), implied(e.to)) : "plain");
    edges.forEach((edge, i) => {
      const kind = kindOf(edge);
      edgeEls[i].g.dataset.kind = kind;
      if (edgeEls[i].tag) edgeEls[i].tag.dataset.kind = kind;
    });
    for (const arrow of arrows) {
      const kinds = arrow.edges.map((e) => kindOf(edges[e]));
      arrow.g.dataset.kind = ["lead", "walked", "todo", "plain"].find((k) => kinds.includes(k)) ?? "skip";
    }
  };
  watch(() => {
    paint();
    if (stale && measured) schedule();
  });

  // Hovering a step brings its own edges forward.
  const focus = (i) => {
    if (i === undefined) delete el.dataset.focus;
    else el.dataset.focus = String(i);
    edges.forEach((edge, k) => {
      const nearby = i !== undefined && (edge.from === i || edge.to === i);
      edgeEls[k].g.classList.toggle("is-near", nearby);
      edgeEls[k].tag?.classList.toggle("is-near", nearby);
    });
  };
  items.forEach(({ item }, i) => {
    item.addEventListener("pointerenter", () => focus(i));
    item.addEventListener("pointerleave", () => focus(undefined));
    item.addEventListener("focusin", () => focus(i));
    item.addEventListener("focusout", () => focus(undefined));
  });

  // The popover: one per flow, holding a panel per step that has one.
  const pop = element("div", "gu-flow-pop");
  pop.id = `gu-flow-pop-${++popovers}`;
  pop.setAttribute("role", "dialog");
  pop.hidden = true;
  el.append(pop);
  const panels = items.map(({ box, clickable }, i) => {
    if (!clickable) return undefined;
    const n = node.nodes[i];
    const at = `${path}.nodes[${i}]`;
    box.setAttribute("aria-controls", pop.id);
    const panel = element("div", "gu-flow-panel");
    panel.hidden = true;
    const head = element("div", "gu-flow-panel-head");
    const title = element("span", "gu-flow-panel-title");
    live(n.label ?? n.id, `${at}.label`, title, false);
    const chip = element("span", "gu-flow-chip");
    head.append(title, chip);
    panel.append(head);
    watch(() => {
      chip.textContent = states[i] ? ui(STATE_NAMES[states[i]]) : "";
      chip.dataset.state = states[i];
    });
    if (Array.isArray(n.fields)) panel.append(build({ type: "fields", items: n.fields }, `${at}.fields`));
    if (Array.isArray(n.actions) && n.actions.length) {
      const row = element("div", "gu-flow-actions");
      buildList(
        n.actions.map((action) => ({ ...action, type: "button" })),
        `${at}.actions`,
        row
      );
      panel.append(row);
    }
    pop.append(panel);
    return panel;
  });

  let open = -1;
  let geometry;
  const outside = (event) => {
    if (!pop.contains(event.target) && !items[open]?.box.contains(event.target)) close(false);
  };
  // Listened on the page: a sent action's buttons leave, taking the focus with them.
  const escape = (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    close(true);
  };
  cleanup.push(() => {
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("keydown", escape);
  });
  const place = () => {
    if (open < 0 || !geometry) return;
    const box = geometry.nodes[open];
    const left = canvas.offsetLeft;
    const top = canvas.offsetTop;
    const width = el.clientWidth;
    const popWidth = pop.offsetWidth;
    let x;
    let y;
    if (el.dataset.mode === "graph" && left + box.x + box.w + 12 + popWidth <= width) {
      x = left + box.x + box.w + 12;
      y = top + box.y;
    } else if (el.dataset.mode === "graph" && left + box.x - 12 - popWidth >= 0) {
      x = left + box.x - 12 - popWidth;
      y = top + box.y;
    } else {
      x = Math.max(0, Math.min(width - popWidth, left + box.x + box.w / 2 - popWidth / 2));
      y = top + box.y + box.h + 8;
    }
    pop.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  };
  const show = (i) => {
    if (open >= 0) items[open].box.setAttribute("aria-expanded", "false");
    panels.forEach((panel, k) => panel && (panel.hidden = k !== i));
    open = i;
    items[i].box.setAttribute("aria-expanded", "true");
    pop.setAttribute("aria-label", items[i].label.textContent);
    const opening = pop.hidden;
    pop.hidden = false;
    place();
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape);
    if (!opening) return;
    pop.getAnimations().forEach((a) => a.cancel());
    const from = reducedMotion() ? { opacity: 0 } : { opacity: 0, translate: "0 4px", scale: "0.98" };
    pop.animate([from, { opacity: 1, translate: "0 0", scale: "1" }], {
      duration: 160,
      easing: EASE_STANDARD
    });
  };
  const close = (refocus) => {
    if (open < 0) return;
    const was = items[open].box;
    was.setAttribute("aria-expanded", "false");
    open = -1;
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("keydown", escape);
    if (refocus) was.focus();
    const fade = pop.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: reducedMotion() ? 0 : 120,
      easing: EASE_EXIT
    });
    fade.finished.then(
      () => (pop.hidden = open < 0),
      // Cancelled because another step opened before it finished fading.
      () => {}
    );
  };
  items.forEach(({ box, clickable }, i) => {
    if (clickable) box.addEventListener("click", () => (open === i ? close(true) : show(i)));
  });

  // Layout: the graph in the written direction if it fits, else downwards,
  // else the compact form. Sizes are read in one pass and written in another.
  let measured = false;
  let natural = [];
  let width = 0;
  const graph = (dir) => {
    const laneHead = !lanes.length
      ? 0
      : dir === "down"
        ? 48
        : Math.max(...laneEls.map((lane) => lane.firstChild.offsetWidth)) + 28;
    const geo = layoutFlow({
      nodes: natural.map((size, i) => ({ ...size, decision: decisions[i], lane: laneOf[i] })),
      edges: edges.map((e) => ({ from: e.from, to: e.to, label: e.label !== undefined })),
      direction: dir,
      lanes: lanes.length,
      laneHead,
      fill: dir === "down" ? width : 0
    });
    return { ...geo, direction: dir, laneHead };
  };
  const measureNatural = () => {
    el.dataset.mode = "graph";
    for (const { item, box } of items) {
      delete item.dataset.role;
      box.style.width = box.style.height = "";
    }
    natural = items.map(({ box, copy }, i) => {
      if (!decisions[i]) return { w: box.offsetWidth, h: box.offsetHeight };
      // The diamond is half again as wide as its text and twice as tall, so the text stays inside.
      return {
        w: Math.round(copy.offsetWidth * 1.5 + 44),
        h: Math.round(Math.max(60, copy.offsetHeight * 2 + 24))
      };
    });
  };
  const compact = () => {
    const plan = compactPlan(count, edges, decisions);
    el.dataset.mode = "compact";
    const roles = new Array(count);
    for (const group of plan.groups)
      for (const v of group.members) roles[v] = group.kind === "single" ? "single" : "row";
    const fitted = (i) => shapes[i] === "terminal" && roles[i] === "single";
    items.forEach(({ item, box }, i) => {
      item.dataset.role = roles[i];
      box.style.height = "";
      box.style.width = fitted(i) ? "" : `${roles[i] === "row" ? width - 2 * COMPACT_PAD : width}px`;
    });
    const sizes = items.map(({ box }, i) => ({
      h: box.offsetHeight,
      w: fitted(i) ? box.offsetWidth : undefined
    }));
    const geo = compactPlace(plan, sizes, width, edges);
    for (const group of geo.groups) {
      const frame = element("div", "gu-flow-group");
      frame.setAttribute("aria-hidden", "true");
      frame.dataset.kind = group.kind;
      frame.style.cssText = `transform:translate(${group.x}px,${group.y}px);width:${group.w}px;height:${group.h}px`;
      if (group.kind === "parallel") {
        const head = element("div", "gu-flow-group-head");
        head.style.height = `${COMPACT_HEAD}px`;
        head.innerHTML = icon("git-branch");
        head.append(ui("同时进行"));
        frame.append(head);
      }
      canvas.insertBefore(frame, items[0].item);
    }
    arrows = geo.arrows.map((arrow) => {
      const g = svgElement("g", "gu-flow-link");
      const { line, head } = edgePaths([
        [arrow.x, arrow.y0],
        [arrow.x, arrow.y1]
      ]);
      g.append(svgElement("path"), svgElement("path"));
      g.firstChild.setAttribute("d", line);
      g.lastChild.setAttribute("d", head);
      return { g, edges: arrow.edges };
    });
    arrowLayer.replaceChildren(...arrows.map((a) => a.g));
    return geo;
  };
  const drawGraph = (geo) => {
    el.dataset.direction = geo.direction;
    geo.edges.forEach((edge, i) => {
      const { line, head } = edgePaths(edge.points);
      const [stroke, tip] = edgeEls[i].g.children;
      stroke.setAttribute("d", line);
      tip.setAttribute("d", head);
      const tag = edgeEls[i].tag;
      if (tag && edge.label)
        tag.style.transform = `translate(${edge.label[0]}px, ${edge.label[1]}px) translate(-50%, -50%)`;
    });
    const down = geo.direction === "down";
    laneEls.forEach((lane, l) => {
      const [a, b] = geo.lanes[l];
      lane.style.transform = down ? `translate(${a}px, 0)` : `translate(0, ${a}px)`;
      lane.style.width = `${down ? b - a : geo.width}px`;
      lane.style.height = `${down ? geo.height : b - a}px`;
    });
    if (laneRule) {
      laneRule.style.transform = down ? "translate(0, 32px)" : `translate(${geo.laneHead - 14}px, 0)`;
      laneRule.style.width = down ? `${geo.width}px` : "1px";
      laneRule.style.height = down ? "1px" : `${geo.height}px`;
    }
  };
  const layout = () => {
    width = ruler.offsetWidth;
    if (!width) return;
    if (stale || !natural.length) measureNatural();
    stale = false;
    measured = true;
    canvas.querySelectorAll(".gu-flow-group").forEach((g) => g.remove());
    arrows = [];
    arrowLayer.replaceChildren();
    el.dataset.mode = "graph";
    let geo = graph(direction);
    if (geo.width > width + 0.5 && direction === "right") geo = graph("down");
    if (geo.width > width + 0.5) geo = compact();
    else {
      for (const { item } of items) delete item.dataset.role;
      drawGraph(geo);
    }
    geometry = geo;
    const w = Math.ceil(geo.width);
    const h = Math.ceil(geo.height);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    svg.setAttribute("width", String(w));
    svg.setAttribute("height", String(h));
    geo.nodes.forEach((box, i) => {
      items[i].item.style.transform = `translate(${Math.round(box.x)}px, ${Math.round(box.y)}px)`;
      items[i].box.style.width = `${Math.round(box.w)}px`;
      items[i].box.style.height = `${Math.round(box.h)}px`;
    });
    paint();
    place();
  };
  let frame = 0;
  const schedule = () => {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      layout();
    });
  };
  // The ruler is as wide as the part and never changes height, so laying out
  // inside the observer does not notify it again.
  let lastWidth = -1;
  const observer = new ResizeObserver(() => {
    if (ruler.offsetWidth === lastWidth) return;
    lastWidth = ruler.offsetWidth;
    layout();
  });
  observer.observe(ruler);
  cleanup.push(() => {
    observer.disconnect();
    cancelAnimationFrame(frame);
  });
}
