// Renders a ```ui block: a small set of parts whose values come from one Vega
// signal graph, so sliders, numbers and charts share the same expression
// language. Expressions are interpreted, never compiled to code, so the page's
// script policy stays closed. Loaded only when a reply carries such a block.
import { View, expressionFunction, parse } from "vega";
import { compile } from "vega-lite";
import { expressionInterpreter } from "vega-interpreter";
import { Handler } from "vega-tooltip";
import { ui } from "../ui/language.js";
import { reducedMotion } from "../ui/motion.js";
import { ICON_CHECK, element, fallback } from "./fallback.js";
import {
  COLOR_NAMES,
  FORBIDDEN,
  NAME,
  RENAMED,
  ZH_TIME,
  chartConfig,
  cnum,
  display,
  fitChart,
  isNumericCell,
  loadsUrl,
  renameIdentifiers,
  renameInSpec
} from "./spec.js";

expressionFunction("cnum", cnum);

class SpecError extends Error {}

/**
 * An expression written as a text template: "{{x}}" means x, and "{{x}} 月"
 * means the text it reads as.
 */
function templateExpression(expr) {
  if (typeof expr !== "string" || !expr.includes("{{")) return expr;
  const whole = /^\s*\{\{([\s\S]+?)\}\}\s*$/.exec(expr);
  if (whole) return whole[1];
  const parts = ['""'];
  let last = 0;
  for (const match of expr.matchAll(/\{\{([\s\S]+?)\}\}/g)) {
    if (match.index > last) parts.push(JSON.stringify(expr.slice(last, match.index)));
    parts.push(`(${match[1]})`);
    last = match.index + match[0].length;
  }
  if (last < expr.length) parts.push(JSON.stringify(expr.slice(last)));
  return parts.join(" + ");
}

/** Tooltip rows without the stack bounds Vega-Lite adds (金额_start, 金额_end) beside a field it shows. */
function readable(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => {
      const base = /^(.+)_(?:start|end)$/.exec(key)?.[1];
      return base === undefined || !Object.hasOwn(value, base);
    })
  );
}

const ICON_SEND =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 13V3.5M3.75 7.5 8 3.25l4.25 4.25"/></svg>';
const EASE_STANDARD = "cubic-bezier(0.2, 0, 0, 1)";
const EASE_EXIT = "cubic-bezier(0.4, 0, 1, 1)";

/** The chart colours and fonts the block's theme gives, read from its CSS tokens. */
function paletteOf(block) {
  const style = getComputedStyle(block);
  const token = (name) => style.getPropertyValue(name).trim();
  return {
    font: style.fontFamily,
    text: token("--color-text"),
    muted: token("--color-text-2"),
    grid: token("--genui-grid"),
    domain: token("--genui-domain"),
    rule: token("--genui-rule"),
    block: token("--genui-block"),
    series: [1, 2, 3, 4, 5, 6, 7].map((n) => token(`--genui-series-${n}`)),
    named: Object.fromEntries(
      ["ok", "warn", "danger", "info", "muted"].map((name) => [name, token(`--genui-${name}`)])
    )
  };
}

/** The chip a sent button group turns into, so the choice is not sent twice. */
function sentChip(caption) {
  const chip = element("div", "gu-sent");
  chip.innerHTML = ICON_CHECK;
  chip.append(`${ui("已选：")}${caption}`);
  return chip;
}

/**
 * A dropdown whose menu fades in, rises 4px and scales from 0.98; closing only
 * fades. Arrow keys move, Enter picks, Escape closes.
 */
function dropdown(options, name, choose, follow, cleanup) {
  const box = element("div", "gu-dropdown");
  const trigger = element("button", "gu-dropdown-trigger");
  trigger.type = "button";
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-expanded", "false");
  trigger.setAttribute("aria-label", name);
  const shown = element("span");
  trigger.append(shown);
  const menu = element("div", "gu-menu");
  menu.setAttribute("role", "listbox");
  menu.hidden = true;
  let selected = -1;
  const items = options.map((option, i) => {
    const item = element("div", "gu-menu-item");
    item.setAttribute("role", "option");
    item.tabIndex = -1;
    const text = element("span");
    text.textContent = option.label;
    item.append(text);
    item.insertAdjacentHTML("beforeend", ICON_CHECK);
    item.addEventListener("click", () => pick(i));
    menu.append(item);
    return item;
  });
  box.append(trigger, menu);
  follow((value) => {
    selected = options.findIndex((o) => o.value === value);
    shown.textContent = options[selected]?.label ?? "";
    items.forEach((item, i) => item.setAttribute("aria-selected", String(i === selected)));
  });
  const outside = (event) => {
    if (!box.contains(event.target)) close(false);
  };
  cleanup.push(() => document.removeEventListener("pointerdown", outside, true));
  const expanded = () => trigger.getAttribute("aria-expanded") === "true";
  const open = () => {
    if (expanded()) return;
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    (items[selected] ?? items[0])?.focus();
    document.addEventListener("pointerdown", outside, true);
    menu.getAnimations().forEach((a) => a.cancel());
    const from = reducedMotion() ? { opacity: 0 } : { opacity: 0, transform: "translateY(4px) scale(0.98)" };
    menu.animate([from, { opacity: 1, transform: "none" }], { duration: 160, easing: EASE_STANDARD });
  };
  const close = (refocus) => {
    if (!expanded()) return;
    trigger.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", outside, true);
    if (refocus) trigger.focus();
    const fade = menu.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: reducedMotion() ? 0 : 120,
      easing: EASE_EXIT
    });
    fade.finished.then(
      () => (menu.hidden = !expanded()),
      // Cancelled because the menu opened again before it finished fading.
      () => {}
    );
  };
  const pick = (i) => {
    close(true);
    if (i !== selected) choose(options[i].value);
  };
  trigger.addEventListener("click", () => (expanded() ? close(true) : open()));
  trigger.addEventListener("keydown", (event) => {
    if (["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      open();
    }
  });
  menu.addEventListener("keydown", (event) => {
    const at = items.indexOf(document.activeElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      items[(at + step + items.length) % items.length].focus();
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (at >= 0) pick(at);
    } else if (event.key === "Escape") {
      event.preventDefault();
      close(true);
    } else if (event.key === "Tab") {
      close(false);
    }
  });
  return box;
}

/**
 * Render a parsed ```ui spec into `root`. A part that fails is replaced by a
 * fallback row; only a broken state/computed fails the whole block (thrown).
 *
 * `values` overrides the starting state (a re-render after a theme change keeps
 * what the reader set); `sent` maps the paths of buttons already sent to their
 * captions, and those render as their chip. `onSend(text)` resolves true once the text was sent.
 */
export async function renderUi(
  root,
  spec,
  { onSend = async () => false, values = {}, sent = new Map() } = {}
) {
  const errors = [];
  const cleanup = [];
  const fail = (path, message) => {
    throw new SpecError(`${path}: ${message}`);
  };
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) fail("$", "界面块必须是 JSON 对象");
  // A Vega-Lite spec written as the whole block is one chart.
  if (
    spec.body === undefined &&
    ["mark", "layer", "hconcat", "vconcat", "concat", "facet", "repeat"].some((k) => k in spec)
  ) {
    const { height, ...chart } = spec;
    spec = {
      body: [{ type: "chart", spec: chart, height: typeof height === "number" ? height : undefined }]
    };
  }
  const state = spec.state ?? {};
  const computed = spec.computed ?? {};
  if (typeof state !== "object" || Array.isArray(state)) fail("state", "必须是对象");
  if (typeof computed !== "object" || Array.isArray(computed)) fail("computed", "必须是对象");
  const names = [...Object.keys(state), ...Object.keys(computed)];
  for (const name of names) {
    if (!NAME.test(name) || FORBIDDEN.has(name)) fail(name, "变量名不合法");
  }
  if (new Set(names).size !== names.length) fail("$", "state 和 computed 里有重名变量");
  const rename = new Map();
  for (const name of names) {
    if (!RENAMED.has(name)) continue;
    let inner = `v_${name}`;
    while (names.includes(inner)) inner = `v_${inner}`;
    rename.set(name, inner);
  }
  const inner = (name) => rename.get(name) ?? name;
  const rw = (expr) => (rename.size ? renameIdentifiers(String(expr), rename) : String(expr));

  // state and computed form the base of one signal graph; every expression a
  // part shows becomes a signal owned by that part.
  const base = [
    ...Object.entries(state).map(([name, value]) => ({
      name: inner(name),
      value: Object.hasOwn(values, name) ? values[name] : value
    })),
    ...Object.entries(computed).map(([name, expr]) => {
      if (typeof expr !== "string" && typeof expr !== "number")
        fail(`computed.${name}`, "必须是表达式字符串");
      return { name: inner(name), update: rw(expr) };
    })
  ];
  const owned = [];
  const watchers = [];
  const charts = [];
  const records = [];
  let current;
  let counter = 0;
  const dead = (rec) => {
    for (let r = rec; r; r = r.parent) if (r.failed) return true;
    return false;
  };
  const exprSignal = (expr, path) => {
    if (typeof expr !== "string" && typeof expr !== "number") fail(path, "必须是表达式");
    const name = `__e${counter++}`;
    owned.push({ def: { name, update: rw(templateExpression(expr)) }, rec: current });
    return name;
  };
  const watch = (fn) => watchers.push({ fn, rec: current });
  const template = (text, path) => {
    if (text === undefined) return () => "";
    if (typeof text !== "string") return () => String(text);
    const parts = [];
    let last = 0;
    for (const match of text.matchAll(/\{\{([\s\S]+?)\}\}/g)) {
      parts.push(text.slice(last, match.index));
      parts.push({ signal: exprSignal(match[1], path) });
      last = match.index + match[0].length;
    }
    parts.push(text.slice(last));
    return (view) =>
      parts.map((part) => (typeof part === "string" ? part : display(view.signal(part.signal)))).join("");
  };

  let view;
  let page;
  let disposed = false;
  const chartViews = [];
  // Dragging and typing: values and charts follow at most once a frame, no transition.
  const pending = new Map();
  let frame = 0;
  const setLater = (name, value) => {
    pending.set(name, value);
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      for (const [n, v] of pending) view.signal(n, v);
      pending.clear();
      void refresh(false);
    });
  };
  cleanup.push(() => cancelAnimationFrame(frame));
  // Clicks: charts cross-fade from the old frame.
  const setNow = async (name, value) => {
    view.signal(name, value);
    await refresh(true);
  };

  // After a send the button group fades out and its "已选" chip fades in.
  const collapse = (group, caption) => {
    const chip = sentChip(caption);
    if (reducedMotion()) return void group.replaceWith(chip);
    group.inert = true;
    group
      .animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, easing: EASE_EXIT, fill: "forwards" })
      .finished.then(
        () => group.replaceWith(chip),
        // Cancelled because the block was drawn again; the new drawing shows the chip.
        () => {}
      );
  };

  const build = (node, path, options = {}) => {
    const rec = { parent: current, path, node, el: undefined, failed: false };
    current = rec;
    try {
      rec.el = buildPart(node, path, options);
    } catch (error) {
      if (!(error instanceof SpecError)) throw error;
      rec.failed = true;
      rec.el = fallback(error.message, node);
      errors.push(error.message);
    } finally {
      current = rec.parent;
    }
    records.push(rec);
    return rec.el;
  };
  const buildList = (list, at, into) => {
    // A row or stack of buttons collapses as one group once any of them was sent.
    const buttons = list.length > 0 && list.every((c) => c?.type === "button");
    const sentHere = buttons ? list.findIndex((_, i) => sent.has(`${at}[${i}]`)) : -1;
    if (sentHere >= 0 && into !== page) {
      into.replaceChildren(sentChip(sent.get(`${at}[${sentHere}]`)));
      return;
    }
    // The first button that sends a message is the primary one; preset buttons stay secondary.
    const firstSend = list.findIndex((c) => c?.type === "button" && c.send !== undefined);
    list.forEach((child, i) => {
      const path = `${at}[${i}]`;
      if (sent.has(path)) into.append(sentChip(sent.get(path)));
      else
        into.append(
          build(child, path, { primary: i === firstSend, group: buttons && into !== page ? into : undefined })
        );
    });
  };

  const buildPart = (node, path, { primary = false, group }) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) fail(path, "组件必须是对象");
    const el = element("div", `gu-${node.type}`);
    if (node.visible !== undefined) {
      const signal = exprSignal(node.visible, `${path}.visible`);
      watch((v) => (el.hidden = !v.signal(signal)));
    }
    const children = () => {
      if (!Array.isArray(node.children)) fail(`${path}.children`, "必须是数组");
      buildList(node.children, `${path}.children`, el);
    };
    const bound = () => {
      if (!Object.hasOwn(state, node.bind)) fail(`${path}.bind`, `state 里没有变量 ${node.bind}`);
      return inner(node.bind);
    };
    // Every visible text field may embed {{expressions}}.
    const label = (text, at = `${path}.label`) => {
      const span = element("span", "gu-label");
      const render = template(text, at);
      watch((v) => (span.textContent = render(v)));
      return span;
    };
    switch (node.type) {
      case "stack":
      case "row":
        children();
        break;
      case "card": {
        if (node.title) {
          const title = element("div", "gu-card-title");
          const text = template(node.title, `${path}.title`);
          watch((v) => (title.textContent = text(v)));
          el.append(title);
        }
        children();
        break;
      }
      case "text": {
        el.classList.add(`gu-text-${["title", "muted"].includes(node.style) ? node.style : "body"}`);
        const text = template(node.text, `${path}.text`);
        watch((v) => (el.textContent = text(v)));
        break;
      }
      case "metric": {
        const value = exprSignal(
          node.format ? `format(${node.value}, ${JSON.stringify(node.format)})` : node.value,
          `${path}.value`
        );
        // A bare tone name is accepted as a constant; anything else is an expression.
        const tone =
          node.tone === undefined
            ? undefined
            : COLOR_NAMES.includes(node.tone)
              ? exprSignal(JSON.stringify(node.tone), `${path}.tone`)
              : exprSignal(node.tone, `${path}.tone`);
        const unitText = template(node.unit, `${path}.unit`);
        const number = element("div", "gu-metric-value");
        const digits = element("span");
        const unit = element("span", "gu-metric-unit");
        number.append(digits, unit);
        el.append(label(node.label), number);
        watch((v) => {
          digits.textContent = display(v.signal(value));
          unit.textContent = node.unit ? unitText(v) : "";
          el.dataset.tone = tone ? String(v.signal(tone)) : "";
        });
        break;
      }
      case "progress": {
        const value = exprSignal(node.value, `${path}.value`);
        const track = element("div", "gu-progress-track");
        const fill = element("div");
        track.append(fill);
        // Keep the live reading at the end of the bar when the label is a
        // name followed by a template. Plain descriptive labels stay intact.
        const split = typeof node.label === "string" ? node.label.indexOf("{{") : -1;
        const prefix = split > 0 ? node.label.slice(0, split).trimEnd() : "";
        if (prefix && split > prefix.length) {
          const reading = label(node.label.slice(split));
          reading.classList.add("gu-progress-value");
          el.append(label(node.label.slice(0, split)), track, reading);
        } else {
          el.append(label(node.label), track);
        }
        watch((v) => {
          fill.style.transform = `scaleX(${Math.max(0, Math.min(1, Number(v.signal(value)) || 0))})`;
        });
        break;
      }
      case "slider":
      case "number": {
        const name = bound();
        const head = element("div", "gu-control-head");
        const shown = element("span", "gu-control-value");
        head.append(label(node.label), shown);
        const input = element("input");
        input.type = node.type === "slider" ? "range" : "number";
        for (const key of ["min", "max", "step"]) if (node[key] !== undefined) input[key] = node[key];
        if (node.type === "slider" && (node.min === undefined || node.max === undefined))
          fail(path, "slider 需要 min 和 max");
        input.setAttribute("aria-label", typeof node.label === "string" ? node.label : node.bind);
        input.addEventListener("input", () => {
          if (input.value !== "") setLater(name, Number(input.value));
        });
        el.append(head, input);
        const formatted = node.format
          ? exprSignal(`format(${name}, ${JSON.stringify(node.format)})`, `${path}.format`)
          : undefined;
        watch((v) => {
          const value = v.signal(name);
          if (document.activeElement !== input || node.type === "slider") input.value = value;
          if (node.type !== "slider") return;
          shown.textContent = display(formatted ? v.signal(formatted) : value);
          const span = Number(node.max) - Number(node.min);
          const ratio = span > 0 ? (Number(input.value) - Number(node.min)) / span : 0;
          input.style.setProperty("--fill", `${Math.max(0, Math.min(1, ratio)) * 100}%`);
        });
        break;
      }
      case "select": {
        const name = bound();
        if (!Array.isArray(node.options)) fail(`${path}.options`, "必须是数组");
        const accessible = typeof node.label === "string" ? node.label : node.bind;
        el.append(label(node.label));
        if (node.style === "segmented") {
          const choices = element("div", "gu-segmented");
          choices.setAttribute("role", "radiogroup");
          choices.setAttribute("aria-label", accessible);
          const thumb = element("span", "gu-segmented-thumb");
          thumb.style.width = `calc((100% - 4px) / ${node.options.length})`;
          choices.append(thumb);
          const buttons = node.options.map((option) => {
            const button = element("button");
            button.type = "button";
            button.setAttribute("role", "radio");
            button.textContent = option.label;
            button.addEventListener("click", () => void setNow(name, option.value));
            choices.append(button);
            return button;
          });
          el.append(choices);
          watch((v) => {
            const index = node.options.findIndex((o) => o.value === v.signal(name));
            buttons.forEach((b, i) => b.setAttribute("aria-checked", String(i === index)));
            thumb.style.opacity = index < 0 ? "0" : "1";
            thumb.style.transform = `translateX(${Math.max(0, index) * 100}%)`;
          });
        } else {
          el.append(
            dropdown(
              node.options,
              accessible,
              (value) => void setNow(name, value),
              (update) => watch((v) => update(v.signal(name))),
              cleanup
            )
          );
        }
        break;
      }
      case "toggle": {
        const name = bound();
        const box = element("label");
        const input = element("input");
        input.type = "checkbox";
        input.setAttribute("role", "switch");
        input.addEventListener("change", () => void setNow(name, input.checked));
        box.append(input, element("span", "gu-switch"), label(node.label));
        el.append(box);
        watch((v) => (input.checked = Boolean(v.signal(name))));
        break;
      }
      case "checklist": {
        const name = bound();
        if (!Array.isArray(node.items)) fail(`${path}.items`, "必须是数组");
        const inputs = node.items.map((item) => {
          const row = element("label");
          const input = element("input");
          input.type = "checkbox";
          input.addEventListener("change", () => {
            const done = new Set(view.signal(name) ?? []);
            if (input.checked) done.add(item.value);
            else done.delete(item.value);
            void setNow(
              name,
              node.items.map((i) => i.value).filter((value) => done.has(value))
            );
          });
          const box = element("span", "gu-check");
          box.innerHTML = ICON_CHECK;
          row.append(input, box, label(item.label, `${path}.items.label`));
          el.append(row);
          return input;
        });
        watch((v) => {
          const done = new Set(v.signal(name) ?? []);
          inputs.forEach((input, i) => (input.checked = done.has(node.items[i].value)));
        });
        break;
      }
      case "table": {
        if (!Array.isArray(node.columns) || !Array.isArray(node.rows))
          fail(path, "table 需要 columns 和 rows 数组");
        const scroll = element("div", "gu-table-scroll");
        const table = element("table");
        const head = table.createTHead().insertRow();
        const heads = node.columns.map((c) => {
          const cell = head.insertCell();
          cell.textContent = c.label ?? c.key;
          return cell;
        });
        const body = table.createTBody();
        const cells = node.rows.map((row, r) => {
          const tr = body.insertRow();
          return node.columns.map((c) => {
            const cell = tr.insertCell();
            const text = template(row?.[c.key] ?? "", `${path}.rows[${r}].${c.key}`);
            watch((v) => {
              cell.textContent = text(v);
              cell.classList.toggle("num", c !== node.columns[0] && isNumericCell(cell.textContent));
            });
            return cell;
          });
        });
        // A column of numbers aligns right, header included.
        watch(() =>
          heads.forEach((cell, i) =>
            cell.classList.toggle(
              "num",
              cells.length > 0 && cells.every((row) => row[i].classList.contains("num"))
            )
          )
        );
        scroll.append(table);
        el.append(scroll);
        break;
      }
      case "chart": {
        if (!node.spec || typeof node.spec !== "object" || Array.isArray(node.spec))
          fail(`${path}.spec`, "必须是 Vega-Lite 对象");
        if (loadsUrl(node.spec)) fail(`${path}.spec`, "图表不能加载外部数据");
        const host = element("div", "gu-chart-host");
        el.append(host);
        charts.push({ el, host, spec: node.spec, height: node.height, path, rec: current });
        break;
      }
      case "button": {
        const style = node.style ?? (primary ? "primary" : "secondary");
        el.dataset.style = style;
        const button = element("button");
        button.type = "button";
        const caption = element("span");
        button.append(caption);
        const text = template(node.label, `${path}.label`);
        const send = node.send === undefined ? undefined : template(node.send, `${path}.send`);
        if (send && style === "primary") button.insertAdjacentHTML("beforeend", ICON_SEND);
        const sets = Object.entries(node.set ?? {}).map(([name, expr]) => {
          if (!Object.hasOwn(state, name)) fail(`${path}.set`, `state 里没有变量 ${name}`);
          return [inner(name), exprSignal(expr, `${path}.set.${name}`)];
        });
        button.addEventListener("click", async () => {
          for (const [name, signal] of sets) view.signal(name, view.signal(signal));
          if (sets.length) await refresh(true);
          if (!send || button.disabled) return;
          button.disabled = true;
          const chosen = caption.textContent;
          if (!(await onSend(send(view)))) {
            button.disabled = false;
            return;
          }
          sent.set(path, chosen);
          collapse(group ?? el, chosen);
        });
        watch((v) => (caption.textContent = text(v)));
        el.append(button);
        break;
      }
      case "divider":
        break;
      default:
        fail(`${path}.type`, `未知组件 ${JSON.stringify(node.type)}`);
    }
    return el;
  };

  page = element("div", "gu-root");
  buildList(Array.isArray(spec.body) ? spec.body : [spec.body], "body", page);

  const graph = async (signals) => {
    const v = new View(parse({ signals }, null, { ast: true }), {
      expr: expressionInterpreter,
      renderer: "none"
    });
    await v.runAsync();
    return v;
  };
  const live = () => [...base, ...owned.filter((s) => !dead(s.rec)).map((s) => s.def)];
  try {
    view = await graph(live());
  } catch {
    try {
      await graph(base);
    } catch (error) {
      throw new SpecError(`表达式错误：${error.message}`);
    }
    // The shared values are fine: find the parts whose own expressions break.
    for (const rec of records) {
      if (dead(rec)) continue;
      const own = owned.filter((s) => s.rec === rec).map((s) => s.def);
      if (!own.length) continue;
      try {
        await graph([...base, ...own]);
      } catch (error) {
        const message = `${rec.path}: 表达式错误：${error.message}`;
        rec.failed = true;
        const row = fallback(message, rec.node);
        rec.el.replaceWith(row);
        rec.el = row;
        errors.push(message);
      }
    }
    try {
      view = await graph(live());
    } catch (error) {
      throw new SpecError(`表达式错误：${error.message}`);
    }
  }
  const active = watchers.filter((w) => !dead(w.rec)).map((w) => w.fn);
  root.replaceChildren(page);

  const palette = paletteOf(root);
  const config = chartConfig(palette);
  const tooltip = new Handler({ disableDefaultStyle: true });
  const shared = names.map(inner);
  for (const chart of charts) {
    if (dead(chart.rec)) continue;
    const spec = fitChart(renameInSpec(chart.spec, rename), palette);
    spec.width = "container";
    spec.height = chart.height ?? spec.height ?? 220;
    const declared = new Set((Array.isArray(spec.params) ? spec.params : []).map((p) => p?.name));
    const params = shared.filter((name) => !declared.has(name));
    spec.params = [
      ...(Array.isArray(spec.params) ? spec.params : []),
      ...params.map((name) => ({ name, value: view.signal(name) }))
    ];
    try {
      // A circular chart has room for a vertical key beside it on a wide
      // card. A compact card keeps the legend above the plot.
      const marks = Array.isArray(spec.layer) ? spec.layer : [spec];
      const circular = marks.some((layer) => (layer?.mark?.type ?? layer?.mark) === "arc");
      const chartTheme =
        circular && chart.host.clientWidth >= 490
          ? {
              ...config,
              legend: {
                ...config.legend,
                orient: "right",
                direction: "vertical",
                labelFontSize: 14,
                symbolSize: 76,
                labelOffset: 14,
                rowPadding: 26,
                offset: 18
              }
            }
          : config;
      const compiled = compile(spec, { config: chartTheme }).spec;
      const chartView = new View(parse(compiled, null, { ast: true }), {
        expr: expressionInterpreter,
        renderer: "svg",
        container: chart.host,
        locale: { time: ZH_TIME },
        loader: {
          load: () => Promise.reject(new Error("图表不能加载外部数据")),
          sanitize: () => Promise.reject(new Error("图表不能加载外部数据"))
        },
        tooltip: (handler, event, item, value) => tooltip.call(handler, event, item, readable(value))
      });
      chartView.addEventListener("error", (event) => errors.push(`${chart.path}: ${event}`));
      await chartView.runAsync();
      chartViews.push({ el: chart.el, host: chart.host, view: chartView, names: params });
    } catch (error) {
      const message = `${chart.path}: ${error.message}`;
      errors.push(message);
      chart.rec.failed = true;
      const row = fallback(message, chart.rec.node);
      chart.rec.el.replaceWith(row);
      chart.rec.el = row;
    }
  }

  // Keep the current frame on top and fade it out once the new one is drawn.
  const ghost = ({ el, host }) => {
    const svg = host.querySelector("svg");
    if (!svg) return undefined;
    const copy = svg.cloneNode(true);
    copy.classList.add("gu-chart-ghost");
    const a = svg.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    copy.style.left = `${a.left - b.left}px`;
    copy.style.top = `${a.top - b.top}px`;
    el.append(copy);
    return copy;
  };
  async function refresh(discrete) {
    if (disposed) return;
    const ghosts = discrete && !reducedMotion() ? chartViews.map(ghost) : [];
    try {
      await view.runAsync();
      for (const fn of active) fn(view);
      await Promise.all(
        chartViews.map(({ view: chartView, names }) => {
          for (const name of names) chartView.signal(name, view.signal(name));
          return chartView.runAsync();
        })
      );
    } catch (error) {
      errors.push(`更新失败：${error.message}`);
    }
    for (const copy of ghosts) {
      copy?.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, easing: EASE_EXIT }).finished.then(
        () => copy.remove(),
        () => copy.remove()
      );
    }
  }
  for (const fn of active) fn(view);
  // Transitions start after the first frame, so the initial state does not animate in.
  requestAnimationFrame(() => requestAnimationFrame(() => page.classList.add("gu-live")));
  return {
    errors,
    /** The reader's current state values, under the names the model wrote. */
    values: () => Object.fromEntries(Object.keys(state).map((name) => [name, view.signal(inner(name))])),
    dispose() {
      disposed = true;
      for (const fn of cleanup) fn();
      for (const { view: chartView } of chartViews) chartView.finalize();
      view.finalize();
    }
  };
}
