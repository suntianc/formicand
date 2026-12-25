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
import { element, fallback } from "./fallback.js";
import { buildFlow } from "./flow.js";
import { buildDrawing } from "./drawing.js";
import { CONTROL_PARTS } from "./parts-control.js";
import { DISPLAY_PARTS } from "./parts-display.js";
import { EASE_EXIT, ICON_CHECK } from "./shared.js";
import {
  COLOR_NAMES,
  FORBIDDEN,
  NAME,
  RENAMED,
  submittedValues,
  ZH_TIME,
  chartConfig,
  cnum,
  display,
  fitChart,
  loadsUrl,
  renameIdentifiers,
  renameInSpec
} from "./spec.js";

expressionFunction("cnum", cnum);

const PARTS = { ...DISPLAY_PARTS, ...CONTROL_PARTS };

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

const ICON_SEND = icon("arrow-up");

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

  /** A chart joins the graph once every part is built. */
  const addChart = ({ node, path, el, bound }) => {
    if (!node.spec || typeof node.spec !== "object" || Array.isArray(node.spec))
      fail(`${path}.spec`, "必须是 Vega-Lite 对象");
    if (loadsUrl(node.spec)) fail(`${path}.spec`, "图表不能加载外部数据");
    const host = element("div", "gu-chart-host");
    el.append(host);
    const bind = node.bind === undefined ? undefined : bound();
    if (bind && (typeof node.field !== "string" || !node.field)) fail(`${path}.field`, "须指定要选取的字段");
    if (bind)
      watch((v) => el.setAttribute("aria-label", `${node.label ?? node.field} ${display(v.signal(bind))}`));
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
  };

  const addButton = ({ node, path, el }, action, { primary, group, at }) => {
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
    const kit = {
      node,
      path,
      el,
      children,
      buildList,
      bound,
      label,
      textOf,
      itemVisible,
      items,
      toned,
      fail,
      watch,
      exprSignal,
      toneSignal,
      localSignal,
      template,
      setNow,
      setLater,
      signal: (name) => view.signal(name),
      cleanup
    };
    // A list with one name in it would be read as that name.
    if (typeof node.type === "string" && Object.hasOwn(PARTS, node.type)) PARTS[node.type](kit);
    else if (node.type === "flow")
      buildFlow(el, node, path, { fail, exprSignal, template, watch, build, buildList, cleanup });
    else if (node.type === "drawing")
      buildDrawing(el, node, path, { fail, watch, template, action, bound, read, setLater });
    else if (node.type === "chart") addChart(kit);
    else if (node.type === "button") addButton(kit, action, { primary, group, at });
    else if (node.type !== "divider") fail(`${path}.type`, `未知组件 ${JSON.stringify(node.type)}`);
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
