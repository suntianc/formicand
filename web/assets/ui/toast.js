import { ui } from "./language.js";
import { icon } from "./icons.js";
import { escapeHtml as esc } from "./html.js";

/**
 * One transient notice card.
 *
 * Every caller gets the same stack: a title, an optional second line, a
 * tone and, if the tone's icon does not fit, another icon. The stack keeps at most three cards so notices about another session,
 * a question or a connection never cover the whole conversation.
 */
export function showToast(message, options = {}) {
  const toast = document.querySelector("#toast");
  if (!toast) return;
  const tone = ["success", "warn", "info", "danger"].includes(options.tone) ? options.tone : "info";
  // The tone's icon fits most notices; a caller may name a closer one.
  const iconName =
    options.icon ||
    {
      success: "circle-check",
      warn: "message-circle-question",
      danger: "wifi-off",
      info: "info"
    }[tone];
  const card = document.createElement("div");
  card.className = `toast-card is-${tone}`;
  card.innerHTML = ui`${icon(iconName)}<span class="toast-copy"><span class="toast-title">${esc(message)}</span>${options.detail ? ui`<span class="toast-detail">${esc(options.detail)}</span>` : ""}</span><button type="button" class="notice-close" aria-label="${esc(ui("关闭"))}">${icon("close")}</button>`;
  toast.append(card);
  while (toast.children.length > 3) toast.firstElementChild.remove();
  requestAnimationFrame(() => card.classList.add("visible"));
  function dismiss() {
    clearTimeout(timer);
    card.classList.remove("visible");
    setTimeout(() => card.remove(), 200);
  }
  const timer = setTimeout(dismiss, options.duration ?? 3200);
  card.querySelector(".notice-close").addEventListener("click", dismiss, { once: true });
}
