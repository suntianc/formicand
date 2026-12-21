import { ui } from "../ui/language.js";
import { createModal } from "../ui/modal.js";
import { icon } from "../ui/icons.js";
import { escapeHtml as esc } from "../ui/html.js";
import { uploadUrls } from "../uploaded-files.js";
import { sessionUploads } from "./session-files.js";

/** Local previews share the shell's keyboard and focus behavior. */
export function installAttachmentPreview({ state, openUpload, mediaUrl }) {
  const panel = document.createElement("div");
  panel.className = "modal-overlay attachment-preview";
  panel.hidden = true;
  panel.innerHTML = ui`<section class="attachment-preview-card" role="dialog" aria-modal="true" aria-labelledby="attachment-preview-title"><header><strong id="attachment-preview-title">附件预览</strong><a class="app-button is-secondary" data-preview-download download>下载原文件</a><button type="button" class="app-button is-icon" data-preview-close aria-label="关闭附件预览">${icon("close")}</button></header><div data-preview-content></div><div class="preview-tools" data-preview-tools role="toolbar" aria-label="图片查看"><button type="button" data-zoom="out" aria-label="缩小" title="缩小">${icon("zoom-out")}</button><button type="button" class="preview-zoom-level" data-zoom="fit" aria-label="适应窗口" title="适应窗口">100%</button><button type="button" data-zoom="in" aria-label="放大" title="放大">${icon("zoom-in")}</button><span class="preview-tools-divider" aria-hidden="true"></span><button type="button" data-preview-image-close aria-label="关闭图片预览" title="关闭">${icon("close")}</button></div></section>`;
  document.body.append(panel);
  const body = panel.querySelector("[data-preview-content]");
  let sequence = 0;
  const viewer = createImageViewer(panel);
  let gallery = [];
  let position = 0;
  const nav = document.createElement("div");
  nav.className = "att-nav";
  nav.hidden = true;
  nav.innerHTML = ui`<button type="button" data-step="-1" aria-label="上一张">${icon("chevron-left")}</button><span></span><button type="button" data-step="1" aria-label="下一张">${icon("chevron-right")}</button>`;
  panel.querySelector("[data-preview-tools]").prepend(nav);
  function step(delta) {
    position = (position + delta + gallery.length) % gallery.length;
    openImage(gallery[position], gallery);
    nav.querySelector("span").textContent = position + 1 + " / " + gallery.length;
  }
  nav.addEventListener("click", (event) => {
    const value = event.target.closest("[data-step]")?.dataset.step;
    if (value) step(Number(value));
  });
  document.addEventListener("keydown", (event) => {
    if (panel.hidden || !gallery.length || event.isComposing) return;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      step(event.key === "ArrowRight" ? 1 : -1);
    }
  });
  const coversCaption = (kind) => kind === "image" || kind === "loading";
  function setKind(kind) {
    const previous = panel.dataset.kind;
    if (kind) panel.dataset.kind = kind;
    else delete panel.dataset.kind;
    if (coversCaption(previous) !== coversCaption(kind))
      window.formicandDesktop
        ?.setImagePreview?.(coversCaption(kind))
        .catch((error) => console.warn("无法更新图片预览的窗口按钮", error));
  }
  // An image is looked at, not dismissed by a stray click: the backdrop does
  // not close it (capture runs before the dialog's own backdrop listener).
  panel.addEventListener(
    "click",
    (event) => {
      if (panel.dataset.kind === "image" && event.target === panel) event.stopImmediatePropagation();
    },
    true
  );
  panel.querySelector("[data-preview-image-close]").addEventListener("click", () => modal.close());
  const modal = createModal(panel, panel.querySelector("[data-preview-close]"), {
    // A transformed card would anchor the fixed image and toolbar to the card during opening.
    animateCard: false,
    onClose() {
      sequence++;
      gallery = [];
      body.replaceChildren();
      setKind();
    }
  });
  function showFailure(current, message) {
    if (current !== sequence) return;
    setKind("file");
    body.innerHTML = ui`<p class="attachment-preview-message" role="alert">${esc(message)} <span>可下载原文件查看。</span></p>`;
  }
  function watchImage(current) {
    body
      .querySelector("img")
      ?.addEventListener("error", () => showFailure(current, ui("图片预览失败")), { once: true });
  }
  /** Enlarge the current reader image with the native zoom and pan controls. */
  function openImage({ name, source, download }, group = []) {
    gallery = group;
    nav.hidden = !group.length;
    const current = ++sequence;
    panel.querySelector("#attachment-preview-title").textContent = name;
    const link = panel.querySelector("[data-preview-download]");
    link.href = download || source;
    link.download = name;
    setKind("image");
    const inline = /^(data:|blob:)/.test(source) || !mediaUrl;
    body.innerHTML = inline
      ? `<img src="${esc(source)}" alt="${esc(name)}" draggable="false" />`
      : `<img alt="${esc(name)}" draggable="false" />`;
    viewer.reset();
    modal.open();
    watchImage(current);
    if (inline) return;
    void mediaUrl(source)
      .then((href) => {
        if (current !== sequence) return;
        const image = body.querySelector("img");
        if (image) image.src = href;
      })
      .catch((error) => showFailure(current, error?.message || ui("图片预览失败")));
  }
  // The whole attachment chip opens it, not only its name; its remove key
  // stays a remove key. The name remains the button keyboards reach.
  document.addEventListener("click", (event) => {
    const toggle = event.target.closest?.(".att-toggle");
    if (toggle) {
      const expanded = toggle.getAttribute("aria-expanded") === "true";
      toggle.setAttribute("aria-expanded", String(!expanded));
      if (expanded) toggle.previousElementSibling.scrollTop = 0;
      return;
    }
    const chip = event.target.closest?.(".attachment-chip");
    const button =
      event.target.closest?.("[data-upload-preview]") ??
      (chip && !event.target.closest("[data-remove-attachment]")
        ? chip.querySelector("[data-upload-preview]")
        : null);
    if (!button || !/^upload-[a-f0-9-]{36}$/.test(button.dataset.uploadPreview)) return;
    // A draft only mounts its first cards. A message keeps all cards, even when folded.
    const group = button.closest(".att-message");
    let files = state.attachments;
    if (group) {
      const uploads = sessionUploads(state);
      files = [...group.querySelectorAll("[data-upload-preview]")].map((item) =>
        uploads.get(item.dataset.uploadPreview)
      );
    }
    const images = files.filter((file) => file?.kind === "image" && file.uploadId);
    const id = button.dataset.uploadPreview;
    position = images.findIndex((file) => file.uploadId === id);
    if (position < 0) return openUpload(id, button.title);
    gallery = images.map((file) => {
      // Reopen local originals from disk. The contents of a copied upload never change.
      const { rawUrl, downloadUrl } = uploadUrls(
        file.uploadId,
        file.name,
        file.reference ? crypto.randomUUID() : undefined
      );
      return { name: file.name, source: rawUrl, download: downloadUrl };
    });
    if (gallery.length === 1) openImage(gallery[0]);
    else step(0);
  });
  return { close: modal.close, openImage };
}

const MIN_SCALE = 0.25;
const MAX_SCALE = 8;
const STEP = 1.25;

/**
 * Zoom and pan for an image preview. Scale 1 is the image fitted to the
 * window; the wheel (or a pinch) zooms around the pointer, the toolbar and
 * + / - / 0 zoom around the centre, a double click toggles fit and 2x, and a
 * zoomed image is dragged to look around.
 */
function createImageViewer(panel) {
  const area = panel.querySelector("[data-preview-content]");
  const level = panel.querySelector(".preview-zoom-level");
  let scale = 1,
    x = 0,
    y = 0;
  const image = () => area.querySelector("img");
  const paint = ({ animate = false } = {}) => {
    const node = image();
    level.textContent = `${Math.round(scale * 100)}%`;
    panel.dataset.zoomed = String(scale > 1);
    if (!node) return;
    node.classList.toggle("is-easing", animate);
    node.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
  };
  /** Zoom to `next`, keeping the screen point (px, py) over the same spot of the image. */
  const zoomTo = (next, px, py, options) => {
    const box = area.getBoundingClientRect();
    const target = Math.min(MAX_SCALE, Math.max(MIN_SCALE, next));
    const cx = (px ?? box.left + box.width / 2) - (box.left + box.width / 2);
    const cy = (py ?? box.top + box.height / 2) - (box.top + box.height / 2);
    x = cx - (target / scale) * (cx - x);
    y = cy - (target / scale) * (cy - y);
    scale = target;
    if (scale <= 1) x = y = 0;
    paint(options);
  };
  const reset = () => {
    scale = 1;
    x = y = 0;
    paint();
  };
  const isImage = () => panel.dataset.kind === "image" && !panel.hidden;

  panel.querySelector("[data-preview-tools]").addEventListener("click", (event) => {
    const button = event.target.closest("[data-zoom]");
    if (!button) return;
    const action = button.dataset.zoom;
    if (action === "fit") {
      scale = 1;
      x = y = 0;
      paint({ animate: true });
    } else zoomTo(action === "in" ? scale * STEP : scale / STEP, undefined, undefined, { animate: true });
  });
  area.addEventListener(
    "wheel",
    (event) => {
      if (!isImage()) return;
      event.preventDefault();
      // A trackpad pinch arrives as a wheel with ctrlKey and small deltas.
      const factor = Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.002));
      zoomTo(scale * factor, event.clientX, event.clientY);
    },
    { passive: false }
  );
  area.addEventListener("dblclick", (event) => {
    if (!isImage() || !event.target.closest("img")) return;
    if (scale > 1) {
      scale = 1;
      x = y = 0;
      paint({ animate: true });
    } else zoomTo(2, event.clientX, event.clientY, { animate: true });
  });
  area.addEventListener("pointerdown", (event) => {
    if (!isImage() || scale <= 1 || event.button !== 0 || !event.target.closest("img")) return;
    event.preventDefault();
    const start = { px: event.clientX, py: event.clientY, x, y };
    area.setPointerCapture(event.pointerId);
    panel.dataset.panning = "true";
    const move = (next) => {
      x = start.x + next.clientX - start.px;
      y = start.y + next.clientY - start.py;
      paint();
    };
    const done = () => {
      area.removeEventListener("pointermove", move);
      delete panel.dataset.panning;
    };
    area.addEventListener("pointermove", move);
    area.addEventListener("lostpointercapture", done, { once: true });
  });
  // Keys work wherever focus is while the image is open: a click on the
  // picture does not move focus into the toolbar.
  panel.ownerDocument.addEventListener("keydown", (event) => {
    if (!isImage() || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
    const action = { "+": "in", "=": "in", "-": "out", _: "out", 0: "fit" }[event.key];
    if (!action) return;
    event.preventDefault();
    panel.querySelector(`[data-zoom="${action}"]`).click();
  });
  return { reset };
}
