// Files the Agent asks a working tab to download. Chrome saves each one as usual; Formicand copies
// it into the Task and then removes it from the user's Downloads folder and download list.
const maxBytes = 20 * 1024 * 1024;
const startMs = 10000;
const finishMs = 35000;
// Only downloads this extension reported to Formicand can be removed on its word.
const reported = new Set();

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function discard(id) {
  void chrome.downloads
    .cancel(id)
    .then(() => chrome.downloads.erase({ id }))
    .catch(() => {
      /* The download already ended or the user removed it. */
    });
}

/**
 * Waits for the download a command starts in a page of `origin`. A click claims the first new
 * download from that site; a download the extension starts itself is claimed by its ID.
 */
export function watchDownload(origin) {
  const started = Date.now();
  const { promise, resolve, reject } = Promise.withResolvers();
  // A command that fails or navigates instead stops the watch without waiting on it.
  promise.catch(() => {});
  let id,
    finished = false;
  const finish = (error, file) => {
    if (finished) return;
    finished = true;
    clearTimeout(startTimer);
    clearTimeout(finishTimer);
    chrome.downloads.onCreated.removeListener(created);
    chrome.downloads.onChanged.removeListener(changed);
    if (error) {
      if (id !== undefined) discard(id);
      reject(error);
    } else resolve(file);
  };
  const check = (item) => {
    if (!item) return finish(Error("下载已被移除"));
    if (item.state === "complete") {
      reported.add(item.id);
      return finish(null, {
        downloadId: item.id,
        path: item.filename,
        filename: item.filename.split(/[\\/]/).pop() || "download"
      });
    }
    if (item.state === "interrupted") return finish(Error("下载失败（" + item.error + "）"));
    if (Math.max(item.totalBytes, item.fileSize) > maxBytes) finish(Error("文件超过 20MB，已取消下载"));
  };
  const refresh = () =>
    chrome.downloads.search({ id }).then(
      ([item]) => check(item),
      (error) => finish(error)
    );
  const claim = (downloadId) => {
    if (finished || id !== undefined) return;
    id = downloadId;
    clearTimeout(startTimer);
    void refresh();
  };
  const created = (item) => {
    if (id !== undefined || Date.parse(item.startTime) < started - 1000) return;
    if ([item.referrer, item.url, item.finalUrl].some((url) => originOf(url) === origin)) claim(item.id);
  };
  const changed = (delta) => {
    if (delta.id === id && (delta.state || delta.filename || delta.totalBytes)) void refresh();
  };
  chrome.downloads.onCreated.addListener(created);
  chrome.downloads.onChanged.addListener(changed);
  const startTimer = setTimeout(() => finish(Error("操作后没有开始下载")), startMs);
  const finishTimer = setTimeout(
    () => finish(Error("下载没有在 " + finishMs / 1000 + " 秒内完成，已取消")),
    finishMs
  );
  return {
    done: promise,
    // A link that opens another window is downloaded directly instead of clicked.
    async fetch(url) {
      claim(await chrome.downloads.download({ url, saveAs: false, conflictAction: "uniquify" }));
    },
    stop: () => finish(Error("操作已结束"))
  };
}

/** Formicand copied the file into the Task; the user's Downloads folder does not keep it. */
export async function removeSavedDownload(id) {
  if (!reported.delete(id)) return;
  await chrome.downloads.removeFile(id).catch(() => {
    /* The user already moved or deleted the file. */
  });
  await chrome.downloads.erase({ id });
}
