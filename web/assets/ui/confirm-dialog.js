import { icon } from "./icons.js";
import { ui } from "./language.js";
import { escapeHtml as esc } from "./html.js";
import { createModal } from "./modal.js";

/**
 * Ask before something that cannot be undone or that takes something away.
 * Each caller keeps one of these: it has at most one question open, and
 * `close` withdraws it, which answers no.
 */
export function createConfirm() {
  let current;
  return {
    /**
     * @param {{ title: string, copy: string, okLabel: string, warning?: string, cautious?: boolean, harmless?: boolean,
     *   subject?: { mark: string, icon: string, name: string, note: string } }} question
     *   `harmless` is for a question about something that takes nothing away.
     *   `warning` stands out below the copy. `cautious` starts on Cancel, so Enter
     *   does not lose work. `subject` shows what the question is about in a row of its own.
     * @returns {Promise<boolean>} true only for the confirming button.
     */
    ask({ title, copy, okLabel, warning, cautious = false, harmless = false, subject }) {
      current?.close();
      return new Promise((resolve) => {
        const panel = document.createElement("div");
        panel.className = "modal-backdrop app-dialog-backdrop";
        panel.hidden = true;
        const heading = `<h2 id="confirm-title">${esc(title)}</h2>`;
        const head = subject
          ? `<div class="dialog-head"><span class="dialog-mark">${icon(subject.mark)}</span>${heading}<button class="settings-icon-button" type="button" data-confirm-close aria-label="${esc(ui("关闭"))}">${icon("close")}</button></div>
            <div class="confirm-subject">${icon(subject.icon)}<strong>${esc(subject.name)}</strong><span>${esc(subject.note)}</span></div>`
          : heading;
        panel.innerHTML = `<section class="modal-card app-dialog confirm-dialog${subject ? " has-subject" : ""}" role="dialog" aria-modal="true" aria-labelledby="confirm-title">
            ${head}
            <p class="confirm-copy">${esc(copy)}</p>${
              warning
                ? `
            <p class="confirm-warning">${icon("triangle-alert")}<span>${esc(warning)}</span></p>`
                : ""
            }
            <div class="dialog-actions">
              <button class="app-button is-secondary" type="button" data-confirm-cancel${cautious ? " autofocus" : ""}>${esc(ui("取消"))}</button>
              <button class="app-button is-${harmless ? "primary" : "danger"}" type="button" data-confirm-ok>${esc(okLabel)}</button>
            </div>
          </section>`;
        document.body.append(panel);
        let confirmed = false;
        const modal = createModal(panel, panel.querySelector("[data-confirm-cancel]"), {
          onClose() {
            panel.remove();
            if (current === modal) current = undefined;
            resolve(confirmed);
          }
        });
        panel.querySelector("[data-confirm-close]")?.addEventListener("click", () => modal.close());
        panel.querySelector("[data-confirm-ok]").addEventListener("click", () => {
          confirmed = true;
          modal.close();
        });
        current = modal;
        modal.open();
      });
    },
    close() {
      current?.close();
    }
  };
}
