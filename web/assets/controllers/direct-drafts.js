import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { createModal } from "../ui/modal.js";
import { copyFromButton } from "../ui/copy.js";
import { createSettingsBackend } from "./settings-backend.js";

const endpoint = "/api/direct-drafts";
const label = (text) => esc(ui(text));

function draftRow(draft, backend, removed) {
  const row = document.createElement("details");
  const path = endpoint + "/" + encodeURIComponent(draft.id);
  row.innerHTML = `<summary><strong>${esc(draft.name)}</strong><time>${esc(new Date(draft.modifiedAt).toLocaleString())}</time></summary>
    <code class="dialog-help">${esc(draft.directory)}</code>
    <pre aria-live="polite">${label("加载中…")}</pre>
    <div class="dialog-actions" data-actions>
      <button type="button" data-copy>${icon("copy")}<span data-copy-label>${label("复制路径")}</span></button>
      <button type="button" data-delete>${label("删除草稿")}</button>
    </div>
    <div hidden data-confirm>
      <p class="dialog-help">${label("此操作将永久删除这份工作树、其中的文件和专用分支。")}</p>
      <div class="dialog-actions">
        <button type="button" data-cancel>${label("取消")}</button>
        <button type="button" data-discard class="app-button is-danger">${label("永久删除")}</button>
      </div>
    </div>
    <div class="dialog-error" role="alert"></div>`;
  const find = (selector) => row.querySelector(selector);
  const error = find(".dialog-error");
  const preview = find("pre");
  let loading = false;
  row.addEventListener("toggle", async () => {
    if (!row.open || loading) return;
    loading = true;
    try {
      const { files, patch, truncated } = await backend.request(path);
      const title = patch === undefined ? ui("保留目录中的文件") : ui("改动预览");
      preview.textContent = [title, files.join("\n"), patch, truncated && ui("仅显示部分内容")]
        .filter(Boolean)
        .join("\n\n");
    } catch (failure) {
      preview.textContent = failure.message;
      loading = false;
    }
  });
  const copy = find("[data-copy]");
  copy.onclick = () => copyFromButton(copy, draft.directory);
  const confirm = (visible) => {
    find("[data-actions]").hidden = visible;
    find("[data-confirm]").hidden = !visible;
    find(visible ? "[data-cancel]" : "[data-delete]").focus();
  };
  find("[data-delete]").onclick = () => confirm(true);
  find("[data-cancel]").onclick = () => confirm(false);
  find("[data-discard]").onclick = async () => {
    error.textContent = "";
    const buttons = find("[data-confirm]").querySelectorAll("button");
    for (const button of buttons) button.disabled = true;
    try {
      await backend.request(path, { method: "DELETE" });
      if (row.isConnected) {
        row.remove();
        removed();
      }
    } catch (failure) {
      error.textContent = failure.message;
      for (const button of buttons) button.disabled = false;
    }
  };
  return row;
}

/** Opening general settings alone never scans the worktrees. */
export function installDirectDrafts({ identity, api }) {
  document.querySelector("#manage-direct-drafts")?.addEventListener("click", async () => {
    const backend = createSettingsBackend({ identity, api });
    const panel = document.createElement("div");
    panel.hidden = true;
    panel.className = "modal-backdrop app-dialog-backdrop";
    panel.innerHTML = `<section class="modal-card app-dialog direct-drafts" role="dialog" aria-modal="true" aria-labelledby="draft-list-title">
      <h2 id="draft-list-title">${label("已保留的 Direct 草稿")}</h2>
      <div data-list></div>
      <p class="dialog-help" role="status">${label("加载中…")}</p>
      <div class="dialog-actions"><button type="button" class="app-button is-primary" autofocus>${label("关闭")}</button></div>
    </section>`;
    document.body.append(panel);
    const close = panel.querySelector("button");
    createModal(panel, close, { onClose: () => panel.remove() }).open();
    const list = panel.querySelector("[data-list]");
    const status = panel.querySelector('[role="status"]');
    const update = () => {
      status.textContent = list.childElementCount ? "" : ui("没有已保留的草稿");
    };
    try {
      backend.bind();
      const { drafts } = await backend.request(endpoint);
      if (!panel.isConnected) return;
      for (const draft of drafts)
        list.append(
          draftRow(draft, backend, () => {
            update();
            close.focus();
          })
        );
      update();
    } catch (failure) {
      status.textContent = failure.message;
    }
  });
}
