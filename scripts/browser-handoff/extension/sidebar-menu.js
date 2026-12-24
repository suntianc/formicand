import { $, button, icon, node } from "./sidebar-ui.js";

let anchor;
let menu;
export function dismiss() {
  if (!menu) return;
  anchor.setAttribute("aria-expanded", "false");
  menu.hidden = true;
  anchor = undefined;
  menu = undefined;
}
export function toggle(anchorButton, panel) {
  const closing = anchor === anchorButton;
  dismiss();
  if (closing) return false;
  anchor = anchorButton;
  menu = panel;
  anchor.setAttribute("aria-expanded", "true");
  menu.hidden = false;
  return true;
}
document.addEventListener("pointerdown", (e) => {
  if (menu && !menu.contains(e.target) && !anchor.contains(e.target)) dismiss();
});
document.addEventListener("keydown", (e) => {
  if (!menu || e.defaultPrevented || e.isComposing) return;
  if (e.key === "Escape") {
    e.preventDefault();
    anchor.focus();
    dismiss();
  } else if (e.key === "Tab" && menu.dataset.page === "effort") {
    const items = [...menu.querySelectorAll('button:not([hidden]), [role="slider"]')];
    const current = items.indexOf(document.activeElement);
    if (current < 0) return;
    e.preventDefault();
    items[(current + (e.shiftKey ? -1 : 1) + items.length) % items.length].focus();
  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const items = [
      ...menu.querySelectorAll(menu.dataset.page === "models" ? ".model-option" : "button:not([hidden])")
    ];
    if (!items.length) return;
    const index = items.indexOf(document.activeElement);
    items[(index + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
  }
});
window.addEventListener("resize", dismiss);
export function show(anchorButton, items) {
  if (!toggle(anchorButton, $("menu"))) return;
  menu.replaceChildren(
    ...items.map((item) => {
      if (typeof item === "string") return node("div", "menu-heading", item);
      const [title, fn, checked] = item;
      const row = button(title, () => {
        dismiss();
        fn();
      });
      row.replaceChildren(node("span", "truncate", title));
      if (checked !== undefined) row.setAttribute("aria-pressed", String(checked));
      if (checked) row.append(icon("check"));
      return row;
    })
  );
  const rect = anchor.getBoundingClientRect();
  menu.style.left = Math.max(8, Math.min(innerWidth - menu.offsetWidth - 8, rect.left)) + "px";
  menu.style.top =
    Math.max(
      8,
      Math.min(
        innerHeight - menu.offsetHeight - 8,
        rect.top > innerHeight / 2 ? rect.top - menu.offsetHeight - 7 : rect.bottom + 6
      )
    ) + "px";
  menu.querySelector('[aria-pressed="true"],button')?.focus({ preventScroll: true });
}
