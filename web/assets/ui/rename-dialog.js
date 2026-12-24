import { icon } from "./icons.js";
import { ui } from "./language.js";
import { escapeHtml as esc } from "./html.js";
import { createModal } from "./modal.js";

/**
 * Ask for another name, starting from the present one. It stays open with what
 * went wrong when `save` fails.
 * @param {{ title: string, label: string, value: string, maxLength: number, missing?: string,
 *   placeholder?: string, save: (name: string) => Promise<unknown> }} options
 *   `missing` is said of an empty name; without it one may be saved, and `placeholder` shows what that gives.
 */
export function openRenameDialog({ title, label, value, maxLength, missing, placeholder = "", save }) {
  const panel = document.createElement("div");
  panel.className = "modal-backdrop app-dialog-backdrop";
  panel.hidden = true;
  panel.innerHTML = `<section class="modal-card app-dialog" role="dialog" aria-modal="true" aria-labelledby="rename-title"><header class="dialog-head"><span class="dialog-mark">${icon("pencil")}</span><h2 id="rename-title">${esc(title)}</h2></header><form novalidate><label class="dialog-field">${esc(label)}<input name="title" maxlength="${maxLength}"${missing ? " required" : ""} autocomplete="off" aria-describedby="rename-error" placeholder="${esc(placeholder)}" value="${esc(value)}"></label><p class="dialog-error" role="alert" id="rename-error" hidden></p><div class="dialog-actions"><button class="app-button is-secondary" type="button" data-close>${esc(ui("取消"))}</button><button class="app-button is-primary" type="submit">${esc(ui("保存"))}</button></div></form></section>`;
  document.body.append(panel);
  const dialog = createModal(panel, panel.querySelector("[data-close]"), { onClose: () => panel.remove() });
  panel.querySelector("form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = panel.querySelector("[type=submit]");
    const input = panel.querySelector("input");
    const errorMessage = panel.querySelector("[role=alert]");
    input.removeAttribute("aria-invalid");
    errorMessage.hidden = true;
    errorMessage.textContent = "";
    if (missing && !input.value.trim()) {
      errorMessage.textContent = missing;
      errorMessage.hidden = false;
      input.setAttribute("aria-invalid", "true");
      input.focus();
      return;
    }
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    try {
      await save(input.value.trim());
      dialog.close();
    } catch (error) {
      errorMessage.textContent = error.message;
      errorMessage.hidden = false;
    } finally {
      button.disabled = false;
      button.removeAttribute("aria-busy");
    }
  });
  dialog.open();
  panel.querySelector("input").select();
}
