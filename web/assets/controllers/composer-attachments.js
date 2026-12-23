import { ui } from "../ui/language.js";
import { createComposerClipboard } from "./composer-clipboard.js";
import { createFileUpload } from "./file-upload.js";
import { installAttachmentPreview } from "./attachment-preview.js";
import { createDraftCards } from "./attachment-drafts.js";
import { createAttachmentPicker } from "./attachment-picker.js";
import { remoteComputer } from "../ui/remote-computer.js";

export function createComposerAttachments({
  $,
  state,
  openUpload,
  onFilesChanged,
  upload,
  mediaUrl,
  hydrate,
  getBackendId,
  session,
  beginNextDraft,
  updateSendButton,
  showToast
}) {
  const desktop = window.formicandDesktop;
  const input = $("#composer-input");
  const strip = $("#attachment-strip");
  const area = $(".composer");
  const fileInput = $("#file-input");
  const preview = installAttachmentPreview({ state, openUpload, mediaUrl });
  let pending = [];
  let waiting = [];
  let reading = false;
  let shown = session().shownDraftIdentity;
  const cards = createDraftCards({
    strip,
    input,
    hydrate,
    remove: (index) => setFiles(state.attachments.filter((_, i) => i !== index)),
    retry: (key) => fileUpload.retry(key),
    cancel: (key) => fileUpload.cancel(key)
  });
  function paint() {
    cards.paint(state.attachments, pending, waiting);
  }
  function setFiles(files) {
    state.attachments = files;
    onFilesChanged();
    paint();
    session().save();
    updateSendButton();
  }
  const fileUpload = createFileUpload({
    upload: (file, options) =>
      file.localPath ? desktop.referenceAttachment(getBackendId(), file.localPath) : upload(file, options),
    getDraftIdentity: () => session().shownDraftIdentity,
    getFiles: () => state.attachments,
    setFiles,
    onBusy: (value) => {
      reading = value;
    },
    onItems: (items) => {
      pending = items;
      paint();
      updateSendButton();
    },
    onError: showToast
  });
  async function addFiles(files, options) {
    if (!files.length) return;
    beginNextDraft();
    try {
      await fileUpload.add(Array.from(files), options ?? { reserved: waiting.length });
    } catch (error) {
      showToast(error.message);
    }
  }
  const picker = createAttachmentPicker({
    area,
    composer: area,
    strip,
    button: $(".attach-button"),
    input: fileInput,
    count: () => state.attachments.length + pending.length + waiting.length,
    canReference: () => Boolean(desktop?.referenceAttachment && getBackendId()),
    host: () => remoteComputer()?.name ?? "",
    add: addFiles,
    changed: (items) => {
      waiting = items;
      paint();
      updateSendButton();
    },
    showToast
  });
  createComposerClipboard({
    input,
    addFiles,
    attachedNames: () => state.attachments.map((file) => file.name)
  });
  window.addEventListener("dragover", (event) => {
    if (Array.from(event.dataTransfer?.types || []).includes("Files")) event.preventDefault();
  });
  window.addEventListener("drop", (event) => {
    if (event.dataTransfer?.files?.length) {
      event.preventDefault();
      showToast(ui("请将文件拖入对话输入区；当前内容已保留。"));
    }
  });
  function setDraft(files) {
    if (shown !== session().shownDraftIdentity) {
      shown = session().shownDraftIdentity;
      fileUpload.retireUnlessShownDraft();
      picker.reset();
      cards.close();
    }
    preview.close({ restoreFocus: false });
    state.attachments = files;
    paint();
  }
  return {
    setDraft,
    previewImage: preview.openImage,
    clear() {
      fileUpload.cancel();
      picker.reset();
      state.attachments = [];
      onFilesChanged();
      fileInput.value = "";
      paint();
    },
    get busy() {
      return Boolean(pending.length || waiting.length);
    },
    get reading() {
      return reading;
    }
  };
}
