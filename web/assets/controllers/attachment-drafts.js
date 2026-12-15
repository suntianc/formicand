import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { reconcileMarkup } from "../ui/reconcile.js";
import { draftCard } from "../ui/attachment-cards.js";
import { createMenu } from "../ui/menu.js";

function action(attr, label, symbol) {
  return `<button type="button" class="att-action" ${attr} title="${esc(label)}" aria-label="${esc(label)}">${icon(symbol)}</button>`;
}

/** The compact strip and its complete, scrollable list share the same row actions. */
export function createDraftCards({ strip, input, queen = false, remove, retry, cancel, hydrate = () => {} }) {
  strip.classList.add("att-drafts");
  strip.innerHTML = `<div class="att-visible"></div><button class="att-more" type="button" aria-expanded="false" aria-haspopup="dialog" hidden></button>
    <div class="att-manager" role="dialog" aria-label="${ui("附件")}" hidden><div class="att-title"></div><div class="att-all"></div></div>`;
  const visible = strip.querySelector(".att-visible");
  const more = strip.querySelector(".att-more");
  const panel = strip.querySelector(".att-manager");
  const all = strip.querySelector(".att-all");
  const title = panel.querySelector(".att-title");
  let rows = [];
  let ready = [];
  let pendingRows = [];
  let resolving = false;
  let room = Infinity;
  function slots() {
    // Reserve the 48px overflow button and its gap only if it will actually be present.
    return resolving || room < (ready.length + pendingRows.length > 2 ? 55 : 0) ? 1 : 2;
  }
  const paintList = () => {
    title.textContent = ui`${rows.length} 个附件`;
    reconcileMarkup(all, rows.join(""));
    hydrate(all);
  };
  const menu = createMenu(more, panel, {
    tabWithin: true,
    closeOnSelect: false,
    onOpen: paintList,
    onClose: () => all.replaceChildren()
  });
  function render() {
    const inlineCount = slots();
    // Keep unfinished uploads accessible when a preview or a smaller window hides the second card.
    rows =
      ready.length + pendingRows.length <= inlineCount
        ? [...ready, ...pendingRows]
        : [...pendingRows, ...ready];
    strip.hidden = !rows.length;
    const extra = rows.length - inlineCount;
    more.hidden = extra <= 0;
    if (more.hidden) menu.close();
    else {
      more.textContent = "+" + extra;
      more.setAttribute("aria-label", ui`查看全部 ${rows.length} 个附件`);
    }
    reconcileMarkup(visible, rows.slice(0, inlineCount).join(""));
    hydrate(visible);
    if (!panel.hidden) paintList();
  }
  const resize = new ResizeObserver(([entry]) => {
    const scale = Number(getComputedStyle(strip).getPropertyValue("--text-scale")) || 1;
    if (!entry.contentRect.width) return;
    const previous = slots();
    // Each card uses 87px for its icon, actions and padding, plus a readable caption.
    room = entry.contentRect.width - 2 * (87 + 98 * scale) - 7;
    if (slots() !== previous) render();
  });
  resize.observe(strip);
  strip.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    const { uploadRetry, uploadCancel, removeAttachment, paFileRemove } = button.dataset;
    const removed = removeAttachment ?? paFileRemove;
    const source = button.closest(".att-all,.att-visible");
    const position = source ? [...source.children].indexOf(button.closest(".att-row")) : 0;
    if (uploadRetry !== undefined) retry(uploadRetry);
    else if (uploadCancel !== undefined) cancel(uploadCancel);
    else if (removed !== undefined) remove(Number(removed));
    else return;
    const current = panel.hidden ? visible : all;
    (
      current.children[Math.min(position, current.children.length - 1)]?.querySelector(".att-action") ?? input
    ).focus({ preventScroll: true });
  });
  return {
    close: () => menu.close(),
    paint(files, pending = [], blocked = []) {
      resolving = blocked.length > 0;
      ready = files.map((file, index) =>
        draftCard(
          file,
          queen,
          file.uploadId || file.path || "text-" + index,
          action(
            `${queen ? "data-pa-file-remove" : "data-remove-attachment"}="${index}"`,
            ui`移除 ${file.name}`,
            "close"
          )
        )
      );
      const uploading = pending.map((file) =>
        draftCard(
          file,
          queen,
          "pending-" + file.key,
          (file.error ? action(`data-upload-retry="${file.key}"`, ui("重试"), "refresh") : "") +
            action(
              `data-upload-cancel="${file.key}"`,
              file.error ? ui`移除 ${file.name}` : ui`取消上传 ${file.name}`,
              "close"
            )
        )
      );
      const waiting = blocked.map((file, index) =>
        draftCard(
          file,
          queen,
          "waiting-" + file.key,
          `<button class="att-resolve" type="button" data-resolve-file="${index}">${file.kind === "directory" ? ui("选择文件") : ui("上传副本")}</button>` +
            action(`data-dismiss-file="${index}"`, ui`移除 ${file.name}`, "close")
        )
      );
      pendingRows = [...waiting, ...uploading];
      render();
    }
  };
}
