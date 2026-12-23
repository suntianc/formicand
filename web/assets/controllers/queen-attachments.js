import { ui } from "../ui/language.js";
import { createAttachmentPicker } from "./attachment-picker.js";
import { createDraftCards } from "./attachment-drafts.js";
import { createFileUpload, MAX_FILES } from "./file-upload.js";
import { agentOffers, MAX_UPLOAD_BYTES } from "./personal-agent-client.js";
import { createQueenPathPicker } from "./queen-path-picker.js";
import { createQueenPreview } from "./queen-preview.js";

/** Only completed uploads and opaque handles belong to a device's saved draft. */
export function createQueenAttachments({
  form,
  input,
  pane,
  /** Beside the conversation, where files she made are opened from too. */
  side,
  client,
  strip,
  attach,
  picker,
  onChange,
  showToast
}) {
  let agent, features, key;
  let files = [];
  let pending = [];
  let waiting = [];
  const enabled = () => Boolean(key && agentOffers(features, "files"));
  const canRead = () => enabled() && agentOffers(features, "attachment-reader");
  const canReference = () =>
    Boolean(
      agent?.localReferences && client.reference && enabled() && agentOffers(features, "local-references")
    );
  const canDownload = () => enabled() && agentOffers(features, "archive-download");
  const preview = createQueenPreview({ panes: [pane, side], client, canRead, canDownload, showToast });
  const cards = createDraftCards({
    strip,
    input,
    queen: true,
    hydrate: preview.hydrate,
    remove: (index) => setFiles(files.filter((_, i) => i !== index)),
    retry: (key) => queue.retry(key),
    cancel: (key) => queue.cancel(key)
  });
  function paint() {
    cards.paint(files, pending, waiting);
    onChange();
  }
  function save() {
    if (!key) return;
    try {
      if (input.value || files.length)
        localStorage.setItem(key, JSON.stringify({ text: input.value, files }));
      else localStorage.removeItem(key);
      window.formicandDesktop?.saveComposerDrafts?.();
    } catch (error) {
      showToast(ui("Queen 草稿暂时无法保存，请保留当前窗口") + " · " + error.message);
    }
  }
  input.addEventListener("input", save);
  function restore() {
    input.value = "";
    files = [];
    if (!key) return;
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return;
      const draft = JSON.parse(raw);
      if (
        typeof draft?.text !== "string" ||
        !Array.isArray(draft.files) ||
        draft.files.some((file) => typeof file?.path !== "string" || typeof file.name !== "string")
      )
        throw new Error(ui("Queen 草稿格式不正确"));
      input.value = draft.text;
      files = draft.files;
    } catch (error) {
      showToast(error.message);
    }
  }
  function setFiles(next) {
    files = next;
    save();
    paint();
  }
  const queue = createFileUpload({
    maxBytes: MAX_UPLOAD_BYTES,
    maxTotal: Infinity,
    getDraftIdentity: () => key,
    getFiles: () => files,
    setFiles,
    onItems: (items) => {
      pending = items;
      paint();
    },
    onError: (message) => showToast(message),
    upload: (file, { signal, onProgress }) => {
      if (file.localPath) {
        if (!canReference()) throw new Error(ui("当前 Queen 无法引用本机文件"));
        return client.reference(file.localPath);
      }
      return client.upload(file, {
        signal,
        onProgress: (sent) => onProgress(Math.floor((sent * 100) / Math.max(1, file.size)))
      });
    }
  });
  async function add(list, options) {
    if (!enabled()) return;
    try {
      await queue.add(list, options ?? { reserved: waiting.length });
    } catch (error) {
      showToast(error.message);
    }
  }
  const choice = createAttachmentPicker({
    area: pane,
    composer: form,
    strip,
    button: attach,
    input: picker,
    enabled,
    canReference,
    count: () => files.length + pending.length + waiting.length,
    host: () => agent?.host || "Queen",
    add,
    changed: (items) => {
      waiting = items;
      paint();
    },
    showToast
  });
  const paths = createQueenPathPicker({
    form,
    input,
    client,
    enabled: canRead,
    add: (file) => {
      if (files.some((entry) => entry.path === file.path)) return true;
      if (files.length + pending.length + waiting.length >= MAX_FILES) {
        showToast(ui("每条消息最多添加10个文件"));
        return false;
      }
      setFiles([...files, file]);
      return true;
    }
  });
  input.addEventListener("paste", (event) => {
    const pasted = [...(event.clipboardData?.files ?? [])];
    if (!enabled() || !pasted.length) return;
    event.preventDefault();
    void add(pasted);
  });
  function close() {
    choice.close();
    cards.close();
    paths.close();
    preview.close();
  }
  return {
    select(next) {
      agent = next;
      const nextKey = agent?.fingerprint ? "formicand.queen.v1:" + agent.fingerprint : undefined;
      if (nextKey === key) return;
      close();
      queue.cancel();
      choice.reset();
      preview.reset();
      key = nextKey;
      features = null;
      restore();
      paint();
    },
    setAgent(status) {
      features = status;
      attach.hidden = !enabled();
      if (!canReference()) choice.close();
      paint();
    },
    hydrate: preview.hydrate,
    uploading: () => Boolean(pending.length || waiting.length || (files.length && !enabled())),
    hasFiles: () => Boolean(files.length || pending.length || waiting.length),
    files: () => files,
    sent: (kept) => setFiles(files.filter((file) => !kept.includes(file))),
    close
  };
}
