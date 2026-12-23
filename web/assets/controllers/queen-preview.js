import { ui } from "../ui/language.js";
import { icon } from "../ui/icons.js";
import { createModal } from "../ui/modal.js";
import { imageSource, mountInspector } from "./attachment-inspector.js";
import { attachmentType, fileSymbol } from "../ui/attachment-cards.js";

/** Previews and downloads of files Queen keeps, for the cards in `panes`. */
export function createQueenPreview({ panes, client, canRead, canDownload, showToast }) {
  const panel = document.createElement("div");
  panel.className = "modal-backdrop att-modal";
  panel.hidden = true;
  panel.innerHTML = ui`<section role="dialog" aria-modal="true" aria-labelledby="queen-preview-title">
    <header><strong id="queen-preview-title"></strong><div class="att-nav" hidden>
    <button class="app-button is-icon" type="button" data-step="-1" aria-label="上一张">${icon("chevron-left")}</button>
    <span></span><button class="app-button is-icon" type="button" data-step="1" aria-label="下一张">${icon("chevron-right")}</button></div>
    <button class="app-button is-icon" type="button" data-close aria-label="关闭附件预览">${icon("close")}</button>
    </header><div class="att-queen-content"></div></section>`;
  document.body.append(panel);
  const title = panel.querySelector("strong");
  const area = panel.querySelector(".att-queen-content");
  const nav = panel.querySelector(".att-nav");
  let current, unmount, source;
  let group = [];
  let index = 0;
  function release() {
    current?.abort();
    unmount?.();
    unmount = undefined;
    area.replaceChildren();
    if (source) URL.revokeObjectURL(source);
    source = undefined;
  }
  const modal = createModal(panel, panel.querySelector("[data-close]"), {
    onClose() {
      release();
      group = [];
    }
  });
  const read = (path, params, signal) =>
    client.request("/brain/preview?" + new URLSearchParams({ path, ...params }), { signal });
  async function open(delta) {
    release();
    index = (index + delta + group.length) % group.length;
    const { path, name } = group[index];
    const controller = new AbortController();
    current = controller;
    const { signal } = controller;
    title.textContent = name;
    nav.hidden = group.length < 2;
    nav.querySelector("span").textContent = index + 1 + " / " + group.length;
    area.textContent = ui("正在读取文件…");
    modal.open();
    const query = /\.pdf$/i.test(name) ? { page: 1, render: 1 } : /\.pptx?$/i.test(name) ? { page: 1 } : {};
    const kind = attachmentType({ name }).kind;
    try {
      let initial;
      if (kind === "video" || kind === "audio") {
        const blob = await client.media(path, signal);
        if (signal.aborted) return;
        source = URL.createObjectURL(blob);
        initial = {};
      } else initial = await read(path, query, signal);
      if (signal.aborted) return;
      const node = document.createElement("div");
      area.replaceChildren(node);
      unmount = mountInspector(node, {
        initial,
        kind,
        source,
        query,
        read: (options, signal) => read(path, options, signal)
      });
    } catch (error) {
      if (!signal.aborted) area.textContent = ui(error.message);
    }
  }
  async function downloadArchive(button, signal) {
    const blob = await client.media(button.dataset.queenDownload, signal);
    if (signal.aborted) return;
    // Older Queen versions send the listing as JSON even for a raw request.
    if (!["application/zip", "application/gzip"].includes(blob.type))
      throw new Error(ui("当前 Queen 不支持下载压缩包，请升级后重试"));
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = button.title;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 2000);
  }
  const onClick = (event) => {
    const download = event.target.closest("[data-queen-download]");
    if (download) {
      if (!canDownload()) return;
      const { signal } = generation;
      void downloadArchive(download, signal).catch((error) => {
        if (!signal.aborted) showToast(ui(error.message));
      });
      return;
    }
    const button = event.target.closest("[data-queen-preview]");
    if (!button) return;
    if (!canRead()) {
      showToast(ui("当前 Queen 不支持附件预览，请升级后重试"));
      return;
    }
    const pictures = button.closest(".att-pictures");
    const buttons = pictures ? [...pictures.querySelectorAll("[data-queen-preview]")] : [button];
    group = buttons.map((item) => ({ name: item.title, path: item.dataset.queenPreview }));
    index = buttons.indexOf(button);
    void open(0);
  };
  for (const pane of panes) pane.addEventListener("click", onClick);
  nav.addEventListener("click", (event) => {
    const delta = event.target.closest("[data-step]")?.dataset.step;
    if (delta) void open(Number(delta));
  });
  panel.addEventListener("keydown", (event) => {
    if (nav.hidden || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    void open(event.key === "ArrowLeft" ? -1 : 1);
  });

  // Reading old images over a device link is lazy and bounded. A thumbnail never includes a local path.
  let generation = new AbortController();
  let active = 0;
  const pending = new Set();
  async function drain() {
    while (active < 2 && pending.size) {
      const [image] = pending;
      pending.delete(image);
      if (!image.isConnected) continue;
      const path = image.dataset.queenThumb;
      const { signal } = generation;
      active++;
      try {
        const result = await read(path, { thumbnail: 1 }, signal);
        if (!signal.aborted && image.dataset.queenThumb === path) image.src = imageSource(result);
      } catch (error) {
        if (!signal.aborted) {
          console.warn("Queen 附件缩略图读取失败", error);
          image.outerHTML = fileSymbol({ name: "image.png" });
        }
      } finally {
        active--;
      }
    }
  }
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer.unobserve(entry.target);
      pending.add(entry.target);
    }
    void drain();
  });
  const seen = new WeakSet();
  function hydrate(root) {
    for (const button of root.querySelectorAll("button[data-queen-download]")) {
      button.disabled = !canDownload();
      button.setAttribute("aria-label", button.disabled ? button.title : ui`下载 ${button.title}`);
    }
    if (!canRead()) return;
    for (const image of root.querySelectorAll("img[data-queen-thumb]")) {
      if (seen.has(image)) continue;
      seen.add(image);
      observer.observe(image);
    }
  }
  return {
    close: () => modal.close({ restoreFocus: false }),
    hydrate,
    reset() {
      generation.abort();
      generation = new AbortController();
      pending.clear();
      observer.disconnect();
    }
  };
}
