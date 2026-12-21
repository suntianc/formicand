import { normalizeArtifactPreview } from "../artifacts.js";

// Individual text previews and rendered PDF pages can each be several MB.
// The tab list and saved reading positions outlive these short-lived caches.
const CACHE_LIMIT = 6;

export function createPreviewRequests({ api, render }) {
  const pages = new Map();
  let active;

  function cancel() {
    if (!active) return;
    const { cache, key, pending, controller } = active;
    active = undefined;
    if (cache.get(key) === pending) cache.delete(key);
    controller.abort();
  }

  function read(cache, key, url, signature, decode) {
    const kept = cache.get(key);
    if (active && active.pending !== kept) cancel();
    if (kept) {
      cache.delete(key);
      cache.set(key, kept);
      return kept;
    }
    const pending = { status: "loading", signature };
    cache.set(key, pending);
    if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
    const controller = new AbortController();
    active = { cache, key, pending, controller };
    function finish(entry) {
      if (active?.pending !== pending) return;
      active = undefined;
      if (cache.get(key) !== pending) return;
      cache.set(key, entry);
      render();
    }
    void api(url, { cache: "no-store", signal: controller.signal }).then(
      (result) => finish({ ...decode(result), signature: signature ?? result.version, status: "ready" }),
      (error) => finish({ status: "error", signature, error: error.message })
    );
    return pending;
  }

  return {
    preview(file) {
      if (!file) {
        cancel();
        return;
      }
      // When reading a page, keep the in-flight page request until page() sees the desired number.
      if (file.cached?.previewKind === "pdf") return file.cached;
      return read(file.cache, file.key, file.urls.previewUrl, file.signature, normalizeArtifactPreview);
    },
    page(file, page) {
      const base = file.urls.previewUrl;
      const url = `${base}${base.includes("?") ? "&" : "?"}page=${page}`;
      return read(pages, url, url, undefined, ({ image, pages, notice }) => ({ image, pages, notice }));
    },
    cancel,
    clear() {
      cancel();
      pages.clear();
    }
  };
}
