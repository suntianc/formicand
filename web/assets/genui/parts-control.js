// The parts of a ```ui block the reader sets a value with. Each writes to the
// state variable it is bound to; `kit` holds what render.js gives every part.
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { reducedMotion } from "../ui/motion.js";
import { turnPopover } from "../ui/popover-place.js";
import { element } from "./fallback.js";
import { EASE_EXIT, EASE_STANDARD, ICON_CHECK } from "./shared.js";
import { display, sliderRatio } from "./spec.js";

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

/** A slider, or a number field with steppers. */
function number({ node, path, el, bound, label, fail, watch, exprSignal, setNow, setLater, signal }) {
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
        let next = Number((Number(signal(name)) + sign * step).toFixed(decimals));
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
}

/** One of several options: segments, cards with a line of detail, or a dropdown. */
function select({ node, path, el, bound, label, textOf, fail, watch, setNow, cleanup }) {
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
      head.append(element("span", "gu-choice-mark"), textOf(option?.label, `${at}.label`, "gu-choice-label"));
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
}

function toggle({ node, el, bound, label, watch, setNow }) {
  const name = bound();
  const box = element("label");
  const input = element("input");
  input.type = "checkbox";
  input.setAttribute("role", "switch");
  input.addEventListener("change", () => void setNow(name, input.checked));
  box.append(input, element("span", "gu-switch"), label(node.label));
  el.append(box);
  watch((v) => (input.checked = Boolean(v.signal(name))));
}

function input({ node, el, bound, label, watch, setLater }) {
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
}

function checklist({ node, path, el, bound, label, fail, watch, setNow, signal }) {
  const name = bound();
  if (!Array.isArray(node.items)) fail(`${path}.items`, "必须是数组");
  const inputs = node.items.map((item) => {
    const row = element("label");
    const input = element("input");
    input.type = "checkbox";
    input.addEventListener("change", () => {
      const done = new Set(signal(name) ?? []);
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
}

export const CONTROL_PARTS = {
  slider: number,
  number,
  select,
  toggle,
  input,
  checklist
};
