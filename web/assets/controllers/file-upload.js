import { ui } from "../ui/language.js";
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_FILES = 10;
export const uploadedFileIds = (files) =>
  files.filter((file) => typeof file.uploadId === "string").map((file) => file.uploadId);

/** The page's own backend and no header; the shared client supplies the real transport. */
export function defaultUpload(file, { name = file.name, signal, onProgress: progress = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    signal.addEventListener("abort", abort, { once: true });
    xhr.open("POST", `/api/uploads?name=${encodeURIComponent(name)}`);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) progress(Math.round((event.loaded / event.total) * 100));
    };
    xhr.onload = () => {
      signal.removeEventListener("abort", abort);
      let result;
      try {
        result = JSON.parse(xhr.responseText);
        // eslint-disable-next-line no-restricted-syntax -- an upload response can be a proxy error page instead of JSON; the upload is rejected with a visible message
      } catch {
        reject(new Error(ui("附件上传响应无效")));
        return;
      }
      xhr.status >= 200 && xhr.status < 300
        ? resolve(result)
        : reject(new Error(result.error || ui("附件上传失败")));
    };
    xhr.onerror = () => {
      signal.removeEventListener("abort", abort);
      reject(new Error(ui("附件上传连接中断，请重试")));
    };
    xhr.onabort = () => {
      signal.removeEventListener("abort", abort);
      reject(new Error(ui("附件上传已取消")));
    };
    xhr.send(file);
  });
}
/** One ordered queue per draft. Each failed or in-flight item owns its own retry and cancellation. */
export function createFileUpload({
  getDraftIdentity,
  getFiles,
  setFiles,
  onStatus = () => {},
  onItems = () => {},
  onBusy = () => {},
  onError,
  upload = defaultUpload,
  maxBytes = MAX_FILE_BYTES,
  maxTotal = 100 * 1024 * 1024
}) {
  let queue = [];
  let nextKey = 0;
  let active;
  let draft;
  let busy = false;
  const changed = () => {
    const running = queue.some((item) => !item.error);
    if (running !== busy) {
      busy = running;
      onBusy(running);
    }
    const failed = queue.filter((item) => item.error).length;
    if (!running) onStatus(failed ? { failed } : null);
    onItems(
      queue.map(({ key, file, error, progress }) => ({
        key,
        name: file.name,
        error,
        progress: error ? undefined : progress
      }))
    );
  };
  async function run() {
    if (active) return;
    const item = queue.find((entry) => !entry.error);
    if (!item) return;
    const { file } = item;
    const controller = new AbortController();
    active = { item, controller };
    const current = () =>
      active?.controller === controller && draft === getDraftIdentity() && queue.includes(item);
    const update = (progress) => {
      if (!current()) return;
      item.progress = progress;
      onStatus({ name: file.name, progress, index: 1, total: queue.length });
      changed();
    };
    update(0);
    try {
      const result = await upload(file, { name: file.name, signal: controller.signal, onProgress: update });
      if (!current()) return;
      if (
        !getFiles().some(
          (previous) =>
            result.uploadId &&
            previous.name === result.name &&
            (result.reference
              ? previous.reference === result.reference
              : result.sha256 && previous.sha256 === result.sha256)
        )
      ) {
        const next = [...getFiles(), result];
        if (next.reduce((total, f) => total + (f.size || 0), 0) > maxTotal)
          throw new Error(ui("附件合计不能超过100 MB"));
        setFiles(next);
      }
      queue = queue.filter((entry) => entry !== item);
    } catch (error) {
      if (!current()) return;
      item.error = error.message || ui("附件上传失败");
      onError(file.name + "：" + item.error);
    } finally {
      if (active?.controller === controller) {
        active = undefined;
        if (draft !== getDraftIdentity()) queue = [];
        changed();
      }
    }
    if (draft === getDraftIdentity()) await run();
  }
  async function add(files, { reserved = 0, onAccepted } = {}) {
    if (!files.length) return;
    if (queue.length && draft !== getDraftIdentity()) cancel();
    const all = [...getFiles(), ...queue.map((item) => item.file), ...files];
    if (all.length + reserved > MAX_FILES) throw new Error(ui("每条消息最多添加10个文件"));
    if (files.some((file) => file.size > maxBytes))
      throw new Error(ui`单个文件不能超过 ${maxBytes / 1024 / 1024} MB`);
    if (all.reduce((size, file) => size + (file.size || 0), 0) > maxTotal)
      throw new Error(ui("附件合计不能超过100 MB"));
    draft = getDraftIdentity();
    onAccepted?.();
    queue.push(...files.map((file) => ({ key: String(++nextKey), file, progress: 0 })));
    changed();
    await run();
  }
  function cancel(key) {
    if (!queue.length) return;
    if (active && (key === undefined || active.item.key === key)) {
      const { controller } = active;
      active = undefined;
      controller.abort();
    }
    queue = key === undefined ? [] : queue.filter((item) => item.key !== key);
    changed();
    if (queue.length) void run();
  }
  async function retry(key) {
    for (const item of queue) if (key === undefined || item.key === key) item.error = undefined;
    changed();
    await run();
  }
  function retireUnlessShownDraft() {
    if (draft !== undefined && getDraftIdentity() === draft) return false;
    const retired = Boolean(active);
    cancel();
    return retired;
  }
  return { add, cancel, retry, retireUnlessShownDraft };
}
