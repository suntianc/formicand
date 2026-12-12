import { ui } from "../ui/language.js";
import { createModal } from "../ui/modal.js";
import { escapeHtml as esc } from "../ui/html.js";

function choose(project) {
  return new Promise((resolve) => {
    const panel = document.createElement("div");
    panel.className = "modal-backdrop app-dialog-backdrop";
    panel.hidden = true;
    const warning = project
      ? ui("项目里有未交付的修改。放弃会永久删除这些会话的临时工作树和修改。")
      : ui("会话里有未交付的修改。放弃会永久删除临时工作树和修改。");
    panel.innerHTML = `<section class="modal-card app-dialog" role="dialog" aria-modal="true" aria-labelledby="direct-delete-title"><h2 id="direct-delete-title">${esc(ui("保留未交付的修改？"))}</h2><p>${esc(warning)}</p><div class="dialog-actions"><button type="button" class="app-button is-secondary" data-close autofocus>${esc(ui("取消"))}</button><button type="button" class="app-button is-danger" data-discard>${esc(ui("放弃修改并删除"))}</button><button type="button" class="app-button is-primary" data-save>${esc(ui("保留修改并删除"))}</button></div></section>`;
    document.body.append(panel);
    let choice;
    const modal = createModal(panel, panel.querySelector("[data-close]"), {
      onClose: () => {
        panel.remove();
        resolve(choice);
      }
    });
    for (const mode of ["discard", "save"])
      panel.querySelector("[data-" + mode + "]").addEventListener("click", () => {
        choice = mode;
        modal.close();
      });
    modal.open();
  });
}

function savedLocations(paths) {
  const panel = document.createElement("div");
  panel.className = "modal-backdrop app-dialog-backdrop";
  panel.hidden = true;
  panel.innerHTML = `<section class="modal-card app-dialog" role="dialog" aria-modal="true" aria-labelledby="direct-saved-title"><h2 id="direct-saved-title">${esc(ui("已保留工作树"))}</h2><ul class="dialog-list">${paths.map((path) => `<li><code>${esc(path)}</code></li>`).join("")}</ul><p class="dialog-help">${esc(ui("可在「设置 → 通用」查看或删除草稿。"))}</p><div class="dialog-actions"><button type="button" class="app-button is-primary" data-close autofocus>${esc(ui("关闭"))}</button></div></section>`;
  document.body.append(panel);
  createModal(panel, panel.querySelector("[data-close]"), { onClose: () => panel.remove() }).open();
}

/** Only a server-confirmed draft needs a second choice. Keep the original
 * checkout intact on cancellation, including the index and local commits. */
export async function deleteWithDirect(remove, project = false) {
  let result;
  try {
    result = await remove("");
  } catch (error) {
    if (error?.code !== "direct_changes") throw error;
    const choice = await choose(project);
    if (!choice) return false;
    result = await remove("?direct=" + choice);
  }
  if (result?.savedDirect?.length) savedLocations(result.savedDirect);
  return true;
}
