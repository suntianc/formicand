// The parts of a ```ui block that show something: each builds its element and
// watches the signals it reads. `kit` holds what render.js gives every part.
import { icon } from "../ui/icons.js";
import { element } from "./fallback.js";
import { ICON_CHECK } from "./shared.js";
import { display, isNumericCell } from "./spec.js";

// What a notice shows beside its text, by tone.
const NOTICE_ICONS = {
  info: "info",
  ok: "circle-check",
  warn: "triangle-alert",
  danger: "circle-alert",
  muted: "info"
};
const STEP_STATES = ["done", "current", "todo", "error"];

function grid({ node, el, children }) {
  const columns = Math.max(1, Math.min(4, Math.round(Number(node.columns ?? 2)) || 2));
  el.dataset.columns = String(columns);
  children();
}

function tabs({ node, path, el, buildList, bound, textOf, fail, watch, localSignal, setNow }) {
  if (!Array.isArray(node.tabs) || node.tabs.length === 0) fail(`${path}.tabs`, "必须是非空数组");
  // Bound to state, a tab is chosen by its value; otherwise the view keeps the index.
  const name = node.bind === undefined ? localSignal(path, 0) : bound();
  const valueOf = (tab, i) => (node.bind === undefined ? i : (tab?.value ?? i));
  const bar = element("div", "gu-tabs-bar");
  bar.setAttribute("role", "tablist");
  const panels = element("div", "gu-tabs-panels");
  const tabs = node.tabs.map((tab, i) => {
    const at = `${path}.tabs[${i}]`;
    if (!tab || typeof tab !== "object" || !Array.isArray(tab.children)) fail(`${at}.children`, "必须是数组");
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
}

function card({ node, path, el, children, textOf }) {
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
}

function text({ node, path, el, watch, template }) {
  el.classList.add(`gu-text-${["title", "muted"].includes(node.style) ? node.style : "body"}`);
  const text = template(node.text, `${path}.text`);
  watch((v) => (el.textContent = text(v)));
}

function badge({ node, path, el, textOf, toned, toneSignal }) {
  el.append(element("span", "gu-badge-dot"), textOf(node.text ?? node.label, `${path}.text`));
  toned(el, toneSignal(node.tone, `${path}.tone`));
}

function notice({ node, path, el, textOf, watch, toneSignal }) {
  const tone = toneSignal(node.tone, `${path}.tone`);
  el.setAttribute("role", "note");
  const mark = element("span", "gu-notice-mark");
  const copy = element("div", "gu-notice-copy");
  if (node.title !== undefined) copy.append(textOf(node.title, `${path}.title`, "gu-notice-title", "div"));
  if (node.text !== undefined) copy.append(textOf(node.text, `${path}.text`, "gu-notice-text", "div"));
  el.append(mark, copy);
  let shown;
  watch((v) => {
    const name = tone ? String(v.signal(tone)) : "";
    el.dataset.tone = name;
    const glyph = NOTICE_ICONS[name] ?? "info";
    if (glyph !== shown) mark.innerHTML = icon((shown = glyph));
  });
}

function fields({ path, el, textOf, itemVisible, items, watch }) {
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
}

function list({ path, el, textOf, itemVisible, items, toned, toneSignal }) {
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
}

function steps({ node, path, el, textOf, items, watch, exprSignal }) {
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
      const state = STEP_STATES.includes(named) ? named : i < at ? "done" : i === at ? "current" : "todo";
      row.dataset.state = state;
      if (state === "current") row.setAttribute("aria-current", "step");
      else row.removeAttribute("aria-current");
    });
  });
}

function metric({ node, path, el, label, watch, exprSignal, toneSignal, template }) {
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
}

function progress({ node, path, el, label, toned, watch, exprSignal, toneSignal, template }) {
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
}

function table({ node, path, el, fail, watch, template }) {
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
      cell.classList.toggle("num", cells.length > 0 && cells.every((row) => row[i].classList.contains("num")))
    )
  );
  scroll.append(table);
  el.append(scroll);
}

export const DISPLAY_PARTS = {
  stack: ({ children }) => children(),
  row: ({ children }) => children(),
  grid,
  tabs,
  card,
  text,
  badge,
  notice,
  fields,
  list,
  steps,
  metric,
  progress,
  table
};
