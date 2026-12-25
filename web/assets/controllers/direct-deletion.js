import { ui } from "../ui/language.js";
import { createModal } from "../ui/modal.js";
import { escapeHtml as esc } from "../ui/html.js";

function confirmDiscard(project) {
  return new Promise((resolve) => {
    const panel = document.createElement("div");
    panel.className = "modal-backdrop app-dialog-backdrop";
    panel.hidden = true;
    const warning = project
      ? ui("项目里有未交付的修改。删除后，这些会话的临时工作树和修改无法恢复。")
      : ui("会话里有未交付的修改。删除后，临时工作树和修改无法恢复。");
    panel.innerHTML = `<section class="modal-card app-dialog" role="dialog" aria-modal="true" aria-labelledby="direct-delete-title"><h2 id="direct-delete-title">${esc(ui("放弃未交付的修改？"))}</h2><p>${esc(warning)}</p><div class="dialog-actions"><button type="button" class="app-button is-secondary" data-close autofocus>${esc(ui("取消"))}</button><button type="button" class="app-button is-danger" data-discard>${esc(ui("放弃修改并删除"))}</button></div></section>`;
    document.body.append(panel);
    let discard = false;
    const modal = createModal(panel, panel.querySelector("[data-close]"), {
      onClose: () => {
        panel.remove();
        resolve(discard);
      }
    });
    panel.querySelector("[data-discard]").addEventListener("click", () => {
      discard = true;
      modal.close();
    });
    modal.open();
  });
}

/** Only a server-confirmed draft needs a second confirmation. Keep the original
 * checkout intact on cancellation, including the index and local commits. */
export async function deleteWithDirect(remove, project = false) {
  try {
    await remove("");
  } catch (error) {
    if (error?.code !== "direct_changes") throw error;
    if (!(await confirmDiscard(project))) return false;
    await remove("?direct=discard");
  }
  return true;
}
