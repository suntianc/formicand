// Renders a ```ui block: a small set of parts whose values come from one Vega
// signal graph, so sliders, numbers and charts share the same expression
// language. Expressions are interpreted, never compiled to code, so the page's
// script policy stays closed. Loaded only when a reply carries such a block.
import { View, expressionFunction, parse } from "vega";
import { compile } from "vega-lite";
import { expressionInterpreter } from "vega-interpreter";
import { Handler } from "vega-tooltip";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { reducedMotion } from "../ui/motion.js";
import { turnPopover } from "../ui/popover-place.js";
import { element, fallback } from "./fallback.js";
import { buildFlow } from "./flow.js";
import { buildDrawing } from "./drawing.js";
import {
  COLOR_NAMES,
  FORBIDDEN,
  NAME,
  RENAMED,
  sliderRatio,
  submittedValues,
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

// Read the rendered marks rather than raw data.values. A transform may
// filter, aggregate or synthesize the field that the user wants to pick.
function enableChartSelection(chart, view, graph, setNow) {
  const { el, field, bind } = chart;
  el.classList.add("gu-selectable");
  el.tabIndex = 0;
  el.setAttribute("role", "group");
  el.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight ArrowUp ArrowDown Home End");
  const valueOf = (item) => {
    if (item?.mark?.role !== "mark" || !item.datum || !Object.hasOwn(item.datum, field)) return;
    const value = item.datum[field];
    if (Number.isFinite(value) || typeof value === "string" || typeof value === "boolean") return value;
  };
  view.addEventListener("click", (_event, item) => {
    const value = valueOf(item);
    if (value !== undefined) void setNow(bind, value);
  });
  el.addEventListener("keydown", (event) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
    if (!step && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const choices = new Set();
    const visit = (item) => {
      const value = valueOf(item);
      if (value !== undefined) choices.add(value);
      if (Array.isArray(item.items)) item.items.forEach(visit);
    };
    visit(view.scenegraph().root);
    if (!choices.size) return;
    const values = [...choices];
    const current = values.indexOf(graph.signal(bind));
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? values.length - 1
          : current < 0
            ? step > 0
              ? 0
              : values.length - 1
            : (current + step + values.length) % values.length;
    void setNow(bind, values[next]);
  });
}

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

const ICON_CHECK = icon("check");
const ICON_SEND = icon("arrow-up");
// What a notice shows beside its text, by tone.
const NOTICE_ICONS = {
  info: "info",
  ok: "circle-check",
  warn: "triangle-alert",
  danger: "circle-alert",
  muted: "info"
};
const STEP_STATES = ["done", "current", "todo", "error"];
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
    ramp: [1, 2, 3].map((n) => token(`--genui-ramp-${n}`)),
    named: Object.fromEntries(
      ["ok", "warn", "danger", "info", "muted"].map((name) => [name, token(`--genui-${name}`)])
    )
  };
}

/** The chip a sent button group turns into, so the choice is not sent twice. */
function sentChip({ caption, pending }) {
  const chip = element("div", "gu-sent");
  if (!pending) chip.innerHTML = ICON_CHECK;
  chip.append(pending ? ui("排队中：") : ui("已选："), caption);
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
    turnPopover(menu, trigger, 320);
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
 * receipts, and those render as their chip. onSend resolves to true, "queued" or false.
 */
export async function renderUi(
  root,
  spec,
  {
    onSend = async () => false,
    values = {},
    draftEdits = new Map(),
    saved = new Map(),
    sent = new Map(),
    sending = new Set(),
    draft = false,
    channels = new Map()
  } = {}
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

  // A reply owns its channels. Each graph subscribes only to explicitly
  // listed state, using the author's name even when Vega renames a signal.
  const linked = new Map();
  const publishValue = (channel, value, sender) => {
    if (Object.is(channel.value, value)) return;
    channel.value = value;
    channel.version++;
    for (const listener of channel.listeners) listener(value, sender);
  };
  const share = spec.share ?? [];
  if (!Array.isArray(share)) fail("share", "必须是 state 变量名数组");
  for (const name of share) {
    if (typeof name !== "string" || !Object.hasOwn(state, name)) fail("share", `state 里没有变量 ${name}`);
    if (!channels.has(name)) {
      const value = Object.hasOwn(values, name) ? values[name] : state[name];
      channels.set(name, { value, version: 0, listeners: new Set() });
    }
    const channel = channels.get(name);
    // The user's most recent choice wins even if its block renders first.
    const receipt = saved.get(name);
    if (receipt && receipt.order > (channel.order ?? -1)) {
      channel.order = receipt.order;
      publishValue(channel, receipt.value);
    } else if (!receipt && draftEdits.get(name) === channel.version && Object.hasOwn(values, name)) {
      // A share declaration can arrive after the user edited an unlinked
      // draft. A newer edit from an already-linked control still wins.
      publishValue(channel, values[name]);
    }
    draftEdits.delete(name);
    linked.set(inner(name), channel);
  }
  const initial = (name, value) => {
    const channel = linked.get(inner(name));
    if (channel) return channel.value;
    if (saved.has(name)) return saved.get(name).value;
    return Object.hasOwn(values, name) ? values[name] : value;
  };

  // state and computed form the base of one signal graph; every expression a
  // part shows becomes a signal owned by that part.
  const base = [
    ...Object.entries(state).map(([name, value]) => ({
      name: inner(name),
      value: initial(name, value)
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
  // A value only the view itself holds (which tab is open). It is kept across
  // redraws under its part's path, beside the state the model declared.
  const local = new Map();
  const localSignal = (path, initial) => {
    const name = `__l${counter++}`;
    const key = `@${path}`;
    owned.push({ def: { name, value: Object.hasOwn(values, key) ? values[key] : initial }, rec: current });
    local.set(key, { name, rec: current });
    return name;
  };
  // A bare tone name is a constant; anything else is an expression giving one.
  const toneSignal = (tone, path) =>
    tone === undefined
      ? undefined
      : exprSignal(COLOR_NAMES.includes(tone) ? JSON.stringify(tone) : tone, path);
  const watch = (fn) => watchers.push({ fn, rec: current });
  const template = (text, path, format = display) => {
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
      parts.map((part) => (typeof part === "string" ? part : format(view.signal(part.signal)))).join("");
  };

  let view;
  let page;
  let disposed = false;
  const chartViews = [];
  // Dragging and typing: values and charts follow at most once a frame, no transition.
  const pending = new Map();
  const read = (name) => (pending.has(name) ? pending.get(name) : view.signal(name));
  let frame = 0;
  const apply = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    for (const [n, v] of pending) view.signal(n, v);
    pending.clear();
    return refresh(false);
  };
  const enqueue = (name, value) => {
    pending.set(name, value);
    frame ||= requestAnimationFrame(() => void apply());
  };
  const publish = (name, value) => {
    const channel = linked.get(name);
    if (channel) publishValue(channel, value, view);
    else if (draft) {
      const field = names.find((key) => inner(key) === name);
      if (field) draftEdits.set(field, channels.get(field)?.version ?? 0);
    }
  };
  const setLater = (name, value) => {
    enqueue(name, value);
    publish(name, value);
  };
  cleanup.push(() => cancelAnimationFrame(frame));
  const change = (name, value) => {
    publish(name, value);
    pending.delete(name);
    view.signal(name, value);
  };
  // Clicks: charts cross-fade from the old frame.
  const setNow = async (name, value) => {
    change(name, value);
    await refresh(true);
  };

  // After a send the button group fades out and its "已选" chip fades in.
  const collapse = (group, receipt, keepGroup) => {
    const chip = sentChip(receipt);
    const replace = () => {
      if (keepGroup) {
        group.replaceChildren(chip);
        group.inert = false;
      } else group.replaceWith(chip);
    };
    if (reducedMotion()) return replace();
    group.inert = true;
    group.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, easing: EASE_EXIT }).finished.then(
      replace,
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
          build(child, path, {
            primary: i === firstSend,
            group: buttons && into !== page ? into : undefined,
            at
          })
        );
    });
  };

  const buildPart = (node, path, { primary = false, group, at }) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) fail(path, "组件必须是对象");
    const el = element("div", `gu-${node.type}`);
    el.dataset.guPart = path + ":" + (node.bind ?? "");
    if (node.visible !== undefined) {
      const signal = exprSignal(node.visible, `${path}.visible`);
      watch((v) => (el.hidden = !v.signal(signal)));
    }
    const children = () => {
      if (!Array.isArray(node.children)) fail(`${path}.children`, "必须是数组");
      buildList(node.children, `${path}.children`, el);
    };
    const bound = (name = node.bind) => {
      if (!Object.hasOwn(state, name)) fail(`${path}.bind`, `state 里没有变量 ${name}`);
      return inner(name);
    };
    const action = (set, at) => {
      const sets = Object.entries(set).map(([name, expr]) => [
        bound(name),
        exprSignal(expr, `${at}.set.${name}`)
      ]);
      return async () => {
        if (pending.size) await apply();
        if (disposed) return;
        for (const [name, signal] of sets) change(name, view.signal(signal));
        if (sets.length) await refresh(true);
      };
    };
    // Every visible text field may embed {{expressions}}.
    const label = (text, at = `${path}.label`) => {
      const span = element("span", "gu-label");
      const render = template(text, at);
      watch((v) => (span.textContent = render(v)));
      return span;
    };
    // Items of a list-like part may each be hidden by their own `visible`.
    const itemVisible = (item, at, row) => {
      if (item?.visible === undefined) return;
      const signal = exprSignal(item.visible, `${at}.visible`);
      watch((v) => (row.hidden = !v.signal(signal)));
    };
    const items = () => {
      if (!Array.isArray(node.items)) fail(`${path}.items`, "必须是数组");
      return node.items;
    };
    const toned = (target, tone) => watch((v) => (target.dataset.tone = tone ? String(v.signal(tone)) : ""));
    const textOf = (text, at, className, tag = "span") => {
      const span = element(tag, className);
      const render = template(text, at);
      watch((v) => (span.textContent = render(v)));
      return span;
    };
    switch (node.type) {
      case "stack":
      case "row":
        children();
        break;
      case "grid": {
        const columns = Math.max(1, Math.min(4, Math.round(Number(node.columns ?? 2)) || 2));
        el.dataset.columns = String(columns);
        children();
        break;
      }
      case "tabs": {
        if (!Array.isArray(node.tabs) || node.tabs.length === 0) fail(`${path}.tabs`, "必须是非空数组");
        // Bound to state, a tab is chosen by its value; otherwise the view keeps the index.
        const name = node.bind === undefined ? localSignal(path, 0) : bound();
        const valueOf = (tab, i) => (node.bind === undefined ? i : (tab?.value ?? i));
        const bar = element("div", "gu-tabs-bar");
        bar.setAttribute("role", "tablist");
        const panels = element("div", "gu-tabs-panels");
        const tabs = node.tabs.map((tab, i) => {
          const at = `${path}.tabs[${i}]`;
          if (!tab || typeof tab !== "object" || !Array.isArray(tab.children))
            fail(`${at}.children`, "必须是数组");
          const button = element("button", "gu-tab");
          button.type = "button";
          button.setAttribute("role", "tab");
          button.append(textOf(tab.label, `${at}.label`));
          button.addEventListener("click", () => void setNow(name, valueOf(tab, i)));
          const panel = element("div", "gu-tab-panel");
          panel.setAttribute("role", "tabpanel");
          buildList(tab.children, `${at}.children`, panel);
          bar.append(button);
          panels.append(panel);
          return { button, panel };
        });
        bar.addEventListener("keydown", (event) => {
          const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
          const at = tabs.findIndex((t) => t.button === document.activeElement);
          if (!step || at < 0) return;
          event.preventDefault();
          const next = (at + step + tabs.length) % tabs.length;
          tabs[next].button.focus();
          void setNow(name, valueOf(node.tabs[next], next));
        });
        el.append(bar, panels);
        watch((v) => {
          const chosen = v.signal(name);
          const open = Math.max(
            0,
            node.tabs.findIndex((tab, i) => valueOf(tab, i) === chosen)
          );
          tabs.forEach(({ button, panel }, i) => {
            button.setAttribute("aria-selected", String(i === open));
            button.tabIndex = i === open ? 0 : -1;
            panel.hidden = i !== open;
          });
        });
        break;
      }
      case "card": {
        const title = node.title ? textOf(node.title, `${path}.title`, "gu-card-title", "div") : undefined;
        if (title) el.append(title);
        children();
        // A short segmented choice first in the card sits beside its title.
        const first = title?.nextElementSibling;
        const options = node.children[0]?.options;
        if (first?.matches(".gu-select:has(> .gu-segmented)") && options.length <= 4) {
          const head = element("div", "gu-card-head");
          title.replaceWith(head);
          head.append(title, first);
        }
        break;
      }
      case "text": {
        el.classList.add(`gu-text-${["title", "muted"].includes(node.style) ? node.style : "body"}`);
        const text = template(node.text, `${path}.text`);
        watch((v) => (el.textContent = text(v)));
        break;
      }
      case "badge": {
        el.append(element("span", "gu-badge-dot"), textOf(node.text ?? node.label, `${path}.text`));
        toned(el, toneSignal(node.tone, `${path}.tone`));
        break;
      }
      case "notice": {
        const tone = toneSignal(node.tone, `${path}.tone`);
        el.setAttribute("role", "note");
        const mark = element("span", "gu-notice-mark");
        const copy = element("div", "gu-notice-copy");
        if (node.title !== undefined)
          copy.append(textOf(node.title, `${path}.title`, "gu-notice-title", "div"));
        if (node.text !== undefined) copy.append(textOf(node.text, `${path}.text`, "gu-notice-text", "div"));
        el.append(mark, copy);
        let shown;
        watch((v) => {
          const name = tone ? String(v.signal(tone)) : "";
          el.dataset.tone = name;
          const glyph = NOTICE_ICONS[name] ?? "info";
          if (glyph !== shown) mark.innerHTML = icon((shown = glyph));
        });
        break;
      }
      case "fields": {
        const list = element("dl");
        items().forEach((item, i) => {
          const at = `${path}.items[${i}]`;
          const row = element("div", "gu-field");
          const value = textOf(item?.value, `${at}.value`, "", "dd");
          row.append(textOf(item?.label, `${at}.label`, "", "dt"), value);
          watch(() => value.classList.toggle("num", isNumericCell(value.textContent)));
          itemVisible(item, at, row);
          list.append(row);
        });
        el.append(list);
        break;
      }
      case "list": {
        el.setAttribute("role", "list");
        items().forEach((item, i) => {
          const at = `${path}.items[${i}]`;
          const row = element("div", "gu-list-item");
          row.setAttribute("role", "listitem");
          const main = element("div", "gu-list-main");
          main.append(textOf(item?.title ?? item?.label, `${at}.title`, "gu-list-title"));
          if (item?.detail !== undefined) main.append(textOf(item.detail, `${at}.detail`, "gu-list-detail"));
          row.append(main);
          if (item?.meta !== undefined || item?.badge !== undefined) {
            const side = element("div", "gu-list-side");
            if (item.meta !== undefined) side.append(textOf(item.meta, `${at}.meta`, "gu-list-meta"));
            if (item.badge !== undefined) {
              const badge = element("span", "gu-badge");
              badge.append(element("span", "gu-badge-dot"), textOf(item.badge, `${at}.badge`));
              toned(badge, toneSignal(item.tone, `${at}.tone`));
              side.append(badge);
            }
            row.append(side);
          }
          itemVisible(item, at, row);
          el.append(row);
        });
        break;
      }
      case "steps": {
        el.dataset.style = node.style === "horizontal" ? "horizontal" : "vertical";
        el.setAttribute("role", "list");
        const current = node.current === undefined ? undefined : exprSignal(node.current, `${path}.current`);
        const steps = items().map((item, i) => {
          const at = `${path}.items[${i}]`;
          const row = element("div", "gu-step");
          row.setAttribute("role", "listitem");
          const mark = element("span", "gu-step-mark");
          mark.innerHTML = ICON_CHECK;
          const copy = element("div", "gu-step-copy");
          copy.append(textOf(item?.label, `${at}.label`, "gu-step-label"));
          if (item?.detail !== undefined) copy.append(textOf(item.detail, `${at}.detail`, "gu-step-detail"));
          row.append(mark, copy);
          el.append(row);
          const own =
            item?.state === undefined
              ? undefined
              : exprSignal(
                  STEP_STATES.includes(item.state) ? JSON.stringify(item.state) : item.state,
                  `${at}.state`
                );
          return { row, own };
        });
        watch((v) => {
          const at = current === undefined ? -1 : Number(v.signal(current));
          steps.forEach(({ row, own }, i) => {
            const named = own ? String(v.signal(own)) : "";
            const state = STEP_STATES.includes(named)
              ? named
              : i < at
                ? "done"
                : i === at
                  ? "current"
                  : "todo";
            row.dataset.state = state;
            if (state === "current") row.setAttribute("aria-current", "step");
            else row.removeAttribute("aria-current");
          });
        });
        break;
      }
      case "metric": {
        const value = exprSignal(
          node.format ? `format(${node.value}, ${JSON.stringify(node.format)})` : node.value,
          `${path}.value`
        );
        const tone = toneSignal(node.tone, `${path}.tone`);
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
        if (node.delta !== undefined) {
          // A change written with its sign (+12%, -3 ms) reads as an arrow and the amount.
          const delta = element("span", "gu-metric-delta");
          const arrow = element("span", "gu-metric-arrow");
          arrow.innerHTML = icon("arrow-up");
          const amount = element("span");
          delta.append(arrow, amount);
          el.append(delta);
          const text = template(node.delta, `${path}.delta`);
          const deltaTone = toneSignal(node.deltaTone, `${path}.deltaTone`);
          watch((v) => {
            const written = text(v).trim();
            const sign = /^[+↑]/.test(written) ? "up" : /^[-−↓]/.test(written) ? "down" : "";
            delta.dataset.direction = sign;
            amount.textContent = sign ? written.slice(1).trim() : written;
            delta.dataset.tone = deltaTone ? String(v.signal(deltaTone)) : "";
          });
        }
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
        toned(el, toneSignal(node.tone, `${path}.tone`));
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
        if (node.type === "slider") el.append(head, input);
        else {
          // The field steps by its own step, held inside min and max.
          const field = element("div", "gu-number-field");
          const stepper = (glyph, sign, caption) => {
            const button = element("button", "gu-number-step");
            button.type = "button";
            button.tabIndex = -1;
            button.setAttribute("aria-label", caption);
            button.innerHTML = icon(glyph);
            button.addEventListener("click", () => {
              const step = Number(node.step ?? 1) || 1;
              const decimals = (String(step).split(".")[1] ?? "").length;
              let next = Number((Number(view.signal(name)) + sign * step).toFixed(decimals));
              if (node.min !== undefined) next = Math.max(Number(node.min), next);
              if (node.max !== undefined) next = Math.min(Number(node.max), next);
              void setNow(name, next);
            });
            return button;
          };
          field.append(stepper("minus", -1, ui("减少")), input, stepper("plus", 1, ui("增加")));
          el.append(head, field);
        }
        const formatted = node.format
          ? exprSignal(`format(${name}, ${JSON.stringify(node.format)})`, `${path}.format`)
          : undefined;
        watch((v) => {
          const value = v.signal(name);
          if (document.activeElement !== input || node.type === "slider") input.value = value;
          if (node.type !== "slider") return;
          shown.textContent = display(formatted ? v.signal(formatted) : value);
          input.style.setProperty("--ratio", sliderRatio(input.value, input.min, input.max));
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
          choices.style.setProperty("--count", String(Math.max(1, node.options.length)));
          const thumb = element("span", "gu-segmented-thumb");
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
        } else if (node.style === "cards") {
          // One choice among options that each need a line of detail.
          const choices = element("div", "gu-choices");
          choices.setAttribute("role", "radiogroup");
          choices.setAttribute("aria-label", accessible);
          const cards = node.options.map((option, i) => {
            const at = `${path}.options[${i}]`;
            const card = element("button", "gu-choice");
            card.type = "button";
            card.setAttribute("role", "radio");
            const head = element("span", "gu-choice-head");
            head.append(
              element("span", "gu-choice-mark"),
              textOf(option?.label, `${at}.label`, "gu-choice-label")
            );
            if (option?.meta !== undefined) head.append(textOf(option.meta, `${at}.meta`, "gu-choice-meta"));
            card.append(head);
            if (option?.detail !== undefined)
              card.append(textOf(option.detail, `${at}.detail`, "gu-choice-detail"));
            card.addEventListener("click", () => void setNow(name, option?.value));
            choices.append(card);
            return card;
          });
          choices.addEventListener("keydown", (event) => {
            const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
            const at = cards.indexOf(document.activeElement);
            if (!step || at < 0) return;
            event.preventDefault();
            const next = (at + step + cards.length) % cards.length;
            cards[next].focus();
            void setNow(name, node.options[next]?.value);
          });
          el.append(choices);
          watch((v) => {
            const index = node.options.findIndex((o) => o?.value === v.signal(name));
            cards.forEach((card, i) => {
              card.setAttribute("aria-checked", String(i === index));
              card.tabIndex = i === index || (index < 0 && i === 0) ? 0 : -1;
            });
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
      case "input": {
        const name = bound();
        const field = element(node.multiline ? "textarea" : "input", "gu-input-field");
        if (node.multiline) field.rows = Math.max(2, Math.min(8, Number(node.rows) || 3));
        else field.type = "text";
        if (node.placeholder !== undefined) field.placeholder = String(node.placeholder);
        field.setAttribute("aria-label", typeof node.label === "string" ? node.label : node.bind);
        field.addEventListener("input", () => setLater(name, field.value));
        if (node.label !== undefined) el.append(label(node.label));
        el.append(field);
        watch((v) => {
          if (document.activeElement !== field) field.value = display(v.signal(name));
        });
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
      case "flow":
        buildFlow(el, node, path, { fail, exprSignal, template, watch, build, buildList, cleanup });
        break;
      case "drawing":
        buildDrawing(el, node, path, { fail, watch, template, action, bound, read, setLater });
        break;
      case "chart": {
        if (!node.spec || typeof node.spec !== "object" || Array.isArray(node.spec))
          fail(`${path}.spec`, "必须是 Vega-Lite 对象");
        if (loadsUrl(node.spec)) fail(`${path}.spec`, "图表不能加载外部数据");
        const host = element("div", "gu-chart-host");
        el.append(host);
        const bind = node.bind === undefined ? undefined : bound();
        if (bind && (typeof node.field !== "string" || !node.field))
          fail(`${path}.field`, "须指定要选取的字段");
        if (bind)
          watch((v) =>
            el.setAttribute("aria-label", `${node.label ?? node.field} ${display(v.signal(bind))}`)
          );
        charts.push({
          el,
          host,
          spec: node.spec,
          height: node.height,
          path,
          rec: current,
          bind,
          field: node.field
        });
        break;
      }
      case "button": {
        const style = ["primary", "secondary", "danger"].includes(node.style)
          ? node.style
          : primary
            ? "primary"
            : "secondary";
        el.dataset.style = style;
        const button = element("button");
        button.type = "button";
        const caption = element("span");
        button.append(caption);
        const text = template(node.label, `${path}.label`);
        const send = node.send === undefined ? undefined : template(node.send, `${path}.send`);
        if (send && style === "primary") button.insertAdjacentHTML("beforeend", ICON_SEND);
        const activate = action(node.set ?? {}, path);
        const key = group ? at : path;
        const target = group ?? el;
        button.disabled = draft && Boolean(send);
        button.addEventListener("click", async () => {
          if (disposed || button.disabled || target.inert || sending.has(key)) return;
          if (send) {
            sending.add(key);
            target.inert = true;
          }
          try {
            // What was typed or dragged this frame goes out with the click.
            await activate();
            if (!send || disposed) return;
            const message = send(view);
            const values = submittedValues(node.send, state, (name) => view.signal(inner(name)));
            // A dynamic caption may itself show a draft that is not in the
            // message. Persist it only when all substitutions are being sent.
            const included = [...String(node.label).matchAll(/\{\{([\s\S]+?)\}\}/g)].every((match) =>
              Object.hasOwn(values, match[1].trim())
            );
            const chosen = (included ? caption.textContent : message).slice(0, 512);
            const result = await onSend(message, { path, group: key, caption: chosen, values });
            if (!result) return;
            const receipt = { caption: chosen, pending: result === "queued" };
            sent.set(path, receipt);
            if (!disposed) collapse(target, receipt, Boolean(group));
          } finally {
            if (send) {
              sending.delete(key);
              if (!sent.has(path)) target.inert = false;
            }
          }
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
  for (const [name, channel] of linked) {
    const receive = (value, sender) => {
      if (sender === view) return;
      if (!Object.is(view.signal(name), value) || pending.has(name)) enqueue(name, value);
    };
    channel.listeners.add(receive);
    cleanup.push(() => channel.listeners.delete(receive));
    receive(channel.value);
  }
  root.replaceChildren(page);

  const palette = paletteOf(root);
  const config = chartConfig(palette);
  const tooltip = new Handler({ disableDefaultStyle: true });
  const shared = names.map(inner);
  const syncChart = ({ view: chartView, names }) => {
    for (const name of names) chartView.signal(name, view.signal(name));
    return chartView.runAsync();
  };
  for (const chart of charts) {
    if (dead(chart.rec)) continue;
    const spec = fitChart(renameInSpec(chart.spec, rename), palette);
    spec.width = "container";
    spec.height = chart.height ?? spec.height ?? 220;
    const declared = new Set((Array.isArray(spec.params) ? spec.params : []).map((p) => p?.name));
    const params = shared.filter((name) => !declared.has(name));
    const initialParams = params.map((name) => ({ name, value: view.signal(name) }));
    spec.params = [...(Array.isArray(spec.params) ? spec.params : []), ...initialParams];
    let chartView;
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
      // Vega-Lite also emits a window resize fallback for older Vega versions.
      // It measures a hidden Queen pane as zero. Vega's container observer skips
      // hidden panes, so it won't report the old size again when Queen reopens.
      for (const signal of compiled.signals ?? []) {
        const resize = signal.on?.find((rule) => rule.events === "container:resize");
        if (resize)
          signal.on = signal.on.filter(
            (rule) => rule.events !== "window:resize" || rule.update !== resize.update
          );
      }
      chartView = new View(parse(compiled, null, { ast: true }), {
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
      if (chart.bind) enableChartSelection(chart, chartView, view, setNow);
      await chartView.runAsync();
      const entry = { el: chart.el, host: chart.host, view: chartView, names: params };
      chartViews.push(entry);
      // Shared signals can change while Vega is drawing its first frame.
      if (initialParams.some(({ name, value }) => !Object.is(value, view.signal(name))))
        await syncChart(entry);
    } catch (error) {
      if (chartView) {
        if (chartViews.at(-1)?.view === chartView) chartViews.pop();
        chartView.finalize();
      }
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
      await Promise.all(chartViews.map(syncChart));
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
    draftEdits: draft ? draftEdits : undefined,
    /** The reader's current state values, under the names the model wrote. */
    values: () =>
      Object.fromEntries([
        ...Object.keys(state).map((name) => [name, read(inner(name))]),
        ...[...local].filter(([, l]) => !dead(l.rec)).map(([key, l]) => [key, view.signal(l.name)])
      ]),
    dispose() {
      disposed = true;
      for (const fn of cleanup) fn();
      for (const { view: chartView } of chartViews) chartView.finalize();
      view.finalize();
    }
  };
}
