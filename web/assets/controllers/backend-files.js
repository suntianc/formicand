import { hydrateToolImage } from "./tool-images.js";
import { fileSymbol } from "../ui/attachment-cards.js";
import { createManagedMedia } from "./managed-media.js";

export function createBackendFiles(management, showToast) {
  /**
   * Backend files shown as images or iframes.
   *
   * A page may be managing another local backend, where a bare `<img src="/api/…">`
   * would reach the wrong origin without the session. Fetch the bytes through the
   * shared client and hand the DOM one object URL per path.
   */
  const managedMedia = createManagedMedia({
    read: (path) => management.blob(path),
    createObjectURL: (blob) => URL.createObjectURL(blob),
    revokeObjectURL: (url) => URL.revokeObjectURL(url)
  });
  function mediaObjectUrl(path) {
    return managedMedia.get(path);
  }
  function clear() {
    managedMedia.clear();
  }

  function taskToolImagePath(image) {
    const { toolTask, toolImage } = image.dataset;
    if (toolTask) return `/api/tasks/${encodeURIComponent(toolTask)}/tool-call/image?${toolImage}`;
  }

  function hydrateImages(root, toolImagePath = taskToolImagePath) {
    const roots = Array.isArray(root) ? root : [root];
    for (const scope of roots) {
      if (!scope || scope.nodeType !== 1) continue;
      const selector = "img[data-upload-src],img[data-tool-image]";
      const images = scope.matches?.(selector) ? [scope] : scope.querySelectorAll(selector);
      for (const image of images) {
        if (image.dataset.toolImage) {
          const path = toolImagePath(image);
          hydrateToolImage(image, path ? () => mediaObjectUrl(path) : null);
          continue;
        }
        const id = image.dataset.uploadSrc;
        if (!id || image.dataset.uploadLoaded === id) continue;
        image.dataset.uploadLoaded = id;
        void mediaObjectUrl(
          `/api/uploads/${encodeURIComponent(id)}${image.hasAttribute("data-convert") ? "?display=1" : ""}`
        )
          .then((href) => {
            if (image.dataset.uploadSrc === id) image.src = href;
          })
          .catch((error) => {
            if (image.dataset.uploadSrc !== id || !image.isConnected) return;
            const button = image.closest("[data-upload-preview]");
            if (button) {
              image.outerHTML = fileSymbol({ name: button.title });
              button.setAttribute("aria-description", error.message);
            }
          });
      }
    }
  }

  /**
   * A download that needs the management client addresses one backend file.
   *
   * Only root-relative `/api/` paths are backend files. A `blob:`/`data:` URL or
   * any other link was produced locally (the Markdown export builds a blob) or
   * belongs to someone else; rerouting it would ask the backend for a path it
   * never served. The client marks its own synthetic anchor so this listener
   * never intercepts the click it just created.
   */
  function isBackendDownload(href) {
    return typeof href === "string" && href.startsWith("/api/");
  }

  document.addEventListener(
    "click",
    (event) => {
      const link = event.target.closest?.("a[download]");
      if (!link || link.dataset.managedDownload) return;
      const href = link.getAttribute("href");
      if (!isBackendDownload(href)) return;
      // The bytes belong to the bound backend; a plain navigation would carry
      // neither the session nor the right origin.
      event.preventDefault();
      void management.download(href, link.getAttribute("download") || undefined).catch((error) => {
        showToast(error.message);
      });
    },
    true
  );

  /*
   * A backend link the browser opens itself (a ⌘, Ctrl or Shift click, or the
   * middle button, opens a new window) would ask the backend without the
   * session and show its refusal. The page's own handler still gets a left
   * click: a file link opens as on a plain click.
   */
  const keepInPage = (event) => {
    const newWindow = event.type === "auxclick" || event.metaKey || event.ctrlKey || event.shiftKey;
    if (!newWindow || event.button > 1) return;
    const link = event.target.closest?.("a[href]:not([download])");
    if (link && isBackendDownload(link.getAttribute("href"))) event.preventDefault();
  };
  document.addEventListener("click", keepInPage, true);
  document.addEventListener("auxclick", keepInPage, true);

  return { mediaUrl: mediaObjectUrl, hasMedia: managedMedia.has, clear, hydrateImages };
}
