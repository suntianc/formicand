import { ui } from "./language.js";
import { playMotion } from "./motion.js";

// The button owns its feedback. Repeated clicks extend it without replacing
// the original label or leaving timers that can clear a newer check.
const feedback = new WeakMap();

function showResult(button, copied, message) {
  const glyph = button.querySelector("svg.ui-icon use");
  const label = button.querySelector("[data-code-copy-label], [data-copy-label]");
  const original = feedback.get(button) ?? {
    title: button.getAttribute("title"),
    description: button.getAttribute("aria-description"),
    label: label?.textContent,
    icon: glyph.getAttribute("href")
  };
  clearTimeout(original.timer);
  button.classList.toggle("is-copied", copied);
  button.classList.toggle("is-copy-error", !copied);
  button.setAttribute("aria-description", message);
  button.title = message;
  if (label) label.textContent = copied ? ui("已复制") : original.label;
  glyph.setAttribute("href", copied ? "#i-check" : "#i-triangle-alert");
  if (copied) playMotion(glyph.parentElement, "copied");
  original.timer = setTimeout(() => {
    button.classList.remove("is-copied", "is-copy-error");
    if (original.description === null) button.removeAttribute("aria-description");
    else button.setAttribute("aria-description", original.description);
    if (original.title === null) button.removeAttribute("title");
    else button.title = original.title;
    if (label) label.textContent = original.label;
    glyph.setAttribute("href", original.icon);
    feedback.delete(button);
  }, 1500);
  feedback.set(button, original);
}

export function showCopyError(button, message) {
  showResult(button, false, message);
}

/** Keep clipboard success and errors on the triggering control, including in dialogs. */
export async function copyFromButton(button, text, truncated = false) {
  if (!navigator.clipboard?.writeText) return showCopyError(button, ui("当前环境不支持复制"));
  try {
    await navigator.clipboard.writeText(text);
  } catch (error) {
    return showCopyError(
      button,
      error.name === "NotAllowedError" ? ui("复制失败，请检查浏览器的剪贴板权限") : error.message
    );
  }
  showResult(button, true, truncated ? ui("已复制当前预览内容") : ui("已复制"));
}
