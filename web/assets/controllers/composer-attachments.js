import { ui } from "../ui/language.js";
import { icon } from "../ui/icons.js";
import { escapeHtml as esc } from "../ui/html.js";
import { formatArtifactSize } from "../artifacts.js";
import { createComposerClipboard } from "./composer-clipboard.js";
import { createFileUpload } from "./file-upload.js";
import { installAttachmentPreview } from "./attachment-preview.js";

export function createComposerAttachments({
  $,
  state,
  openUpload,
  onFilesChanged,
  upload,
  mediaUrl,
  session,
  beginNextDraft,
  updateSendButton,
  showToast
}) {
  let readingAttachments = false;

  function renderAttachments() {
    const strip = $("#attachment-strip");
    if (!strip) return;
    strip.innerHTML = state.attachments
      .map(
        (file, index) =>
          ui`<span class="attachment-chip"><span class="attachment-chip-icon">${icon(file.kind === "image" ? "image" : "paperclip")}</span>${file.uploadId ? ui`<button type="button" class="attachment-name" data-upload-preview="${esc(file.uploadId)}" title="预览 ${esc(file.name)}">${esc(file.name)}</button>` : `<span class="attachment-name">${esc(file.name)}</span>`}<small>${esc(formatArtifactSize(file.size ?? new TextEncoder().encode(file.text || "").length))}</small><button data-remove-attachment="${index}" aria-label="移除 ${esc(file.name)}">${icon("close")}</button></span>`
      )
      .join("");
    strip.hidden = state.attachments.length === 0;
    strip.querySelectorAll("[data-remove-attachment]").forEach((node) =>
      node.addEventListener("click", () => {
        state.attachments.splice(Number(node.dataset.removeAttachment), 1);
        onFilesChanged();
        renderAttachments();
        const remaining = strip.querySelectorAll("[data-remove-attachment]");
        (
          remaining[Math.min(Number(node.dataset.removeAttachment), remaining.length - 1)] ??
          $("#composer-input")
        ).focus({ preventScroll: true });
        session().save();
        updateSendButton();
      })
    );
  }

  function clearAttachments() {
    state.attachments = [];
    onFilesChanged();
    const input = $("#file-input");
    if (input) input.value = "";
    renderAttachments();
  }

  const attachmentPreview = installAttachmentPreview({ openUpload, mediaUrl });
  const fileUpload = createFileUpload({
    upload: (file, options) => upload(file, options),
    getDraftIdentity: () => session().shownDraftIdentity,
    getFiles: () => state.attachments,
    setFiles: (files) => {
      state.attachments = files;
      onFilesChanged();
      renderAttachments();
      session().save();
      updateSendButton();
    },
    onBusy: (busy) => {
      readingAttachments = busy;
      updateSendButton();
    },
    onError: showToast,
    onStatus: (status) => {
      const panel = $("#upload-status");
      panel.hidden = !status;
      if (status && !status.failed && panel.querySelector("[data-upload-progress]")) {
        panel.querySelector("[data-upload-progress]").textContent =
          ui`${status.name} · ${status.progress}% (${status.index}/${status.total})`;
        return;
      }
      panel.innerHTML = !status
        ? ""
        : status.failed
          ? ui`<span>${status.failed} 个文件未添加</span><button type="button" data-upload-retry>重试</button><button type="button" data-upload-cancel>关闭</button>`
          : ui`<span data-upload-progress>${esc(status.name)} · ${status.progress}% (${status.index}/${status.total})</span><button type="button" data-upload-cancel>取消</button>`;
      panel
        .querySelector("[data-upload-retry]")
        ?.addEventListener("click", () => fileUpload.retry().catch((error) => showToast(error.message)));
      panel.querySelector("[data-upload-cancel]")?.addEventListener("click", () => fileUpload.cancel());
    }
  });
  async function addFiles(files) {
    if (!files.length) return;
    beginNextDraft();
    try {
      await fileUpload.add(Array.from(files));
    } catch (error) {
      showToast(error.message);
    }
  }
  $(".attach-button").addEventListener("click", () => $("#file-input").click());
  $("#file-input").addEventListener("change", (event) => {
    const files = Array.from(event.target.files || []);
    event.target.value = "";
    void addFiles(files);
  });
  createComposerClipboard({
    input: $("#composer-input"),
    addFiles,
    attachedNames: () => state.attachments.map((file) => file.name)
  });
  window.addEventListener("dragover", (event) => {
    if (Array.from(event.dataTransfer?.types || []).includes("Files")) event.preventDefault();
  });
  const dropArea = $(".composer");
  let dropTimer;
  function clearDropHighlight() {
    clearTimeout(dropTimer);
    dropArea.classList.remove("is-file-drop");
  }
  dropArea.addEventListener("dragover", (event) => {
    if (Array.from(event.dataTransfer?.types || []).includes("Files")) {
      event.preventDefault();
      dropArea.classList.add("is-file-drop");
      // External drags repeat dragover while held, but cancellation can arrive
      // without a final dragleave or dragend in the renderer.
      clearTimeout(dropTimer);
      dropTimer = setTimeout(clearDropHighlight, 1500);
    }
  });
  dropArea.addEventListener("dragleave", (event) => {
    if (!dropArea.contains(event.relatedTarget)) clearDropHighlight();
  });
  dropArea.addEventListener("drop", (event) => {
    clearDropHighlight();
    const files = event.dataTransfer?.files;
    if (files?.length) {
      event.preventDefault();
      event.stopPropagation();
      void addFiles(files);
    }
  });

  window.addEventListener("dragend", clearDropHighlight);
  window.addEventListener("drop", (event) => {
    clearDropHighlight();
    if (event.dataTransfer?.files?.length) {
      event.preventDefault();
      showToast(ui("请将文件拖入对话输入区；当前内容已保留。"));
    }
  });

  function setDraft(files) {
    // A kept upload still owns the busy state: sending and closing stay blocked
    // until it ends, so only a navigation that retires it releases them here.
    if (fileUpload.retireUnlessShownDraft()) readingAttachments = false;
    attachmentPreview.close({ restoreFocus: false });
    state.attachments = files;
    renderAttachments();
  }
  return {
    setDraft,
    previewImage: attachmentPreview.openImage,
    clear: clearAttachments,
    get busy() {
      return readingAttachments;
    }
  };
}
