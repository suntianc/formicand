import { ui } from "../ui/language.js";

export const ICON_CHECK =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4.5 8.2 2.3 2.3 4.7-4.9"/></svg>';

export function element(tag, className) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  return el;
}

/**
 * The row that replaces a part, or a whole block, that could not be shown;
 * the raw source opens below it. Kept apart from the renderer so a block whose
 * JSON is broken does not load the chart libraries just to say so.
 */
export function fallback(message, raw) {
  const box = element("div", "gu-fallback");
  box.dataset.error = message;
  const head = element("div", "gu-fallback-head");
  const text = element("span");
  text.textContent = ui("这部分界面没能显示");
  head.append(text);
  box.append(head);
  if (raw !== undefined) {
    const toggle = element("button");
    toggle.type = "button";
    toggle.textContent = ui("查看原始内容");
    toggle.setAttribute("aria-expanded", "false");
    const pre = element("pre");
    pre.hidden = true;
    pre.textContent = typeof raw === "string" ? raw : JSON.stringify(raw, null, 2);
    toggle.addEventListener("click", () => {
      pre.hidden = !pre.hidden;
      toggle.setAttribute("aria-expanded", String(!pre.hidden));
      toggle.textContent = pre.hidden ? ui("查看原始内容") : ui("收起原始内容");
    });
    head.append(toggle);
    box.append(pre);
  }
  return box;
}
