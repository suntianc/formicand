/**
 * Web link chips and reply sources share one queue and in-flight requests.
 * The backend reads each page and caches its title and icon on disk.
 *
 * Markdown rendering asks `linkPreview(url)` synchronously, so a chip that was
 * read once renders complete on every later pass. `hydrateLinkPreviews(roots)`
 * fills visible chips in place as their previews arrive.
 */

const previews = new Map();
const pending = new Map();
const waiting = [];
let reader;
let active = 0;
const CONCURRENCY = 4;
const PREVIEW_TTL = 7 * 24 * 60 * 60 * 1000;
const ICON_MISS_TTL = 5 * 60 * 1000;
const MAX_PREVIEWS = 256;

function remember(url, preview) {
  const ttl = preview.icon ? PREVIEW_TTL : ICON_MISS_TTL;
  previews.set(url, { preview, expires: Date.now() + ttl });
  if (previews.size > MAX_PREVIEWS) previews.delete(previews.keys().next().value);
}

/** What was read for `url`, or undefined while it is unknown. */
export function linkPreview(url) {
  const entry = previews.get(url);
  if (!entry) return;
  if (entry.expires > Date.now()) return entry.preview;
  previews.delete(url);
}

/** Installs the function that reads one preview: `(url) => Promise<{ title, icon }>`. */
export function configureLinkPreviews(read) {
  reader = read;
}

function apply(chip, preview) {
  chip.dataset.previewState = "done";
  if (preview.icon) {
    const mark = chip.querySelector(".link-chip-mark");
    if (mark && !mark.querySelector("img")) {
      const image = document.createElement("img");
      image.className = "link-chip-favicon";
      image.alt = "";
      image.width = 14;
      image.height = 14;
      image.decoding = "async";
      image.src = preview.icon;
      mark.replaceChildren(image);
    }
  }
  if (chip.hasAttribute("data-link-bare") && preview.title) {
    const title = chip.querySelector(".link-chip-title");
    if (title) title.textContent = preview.title;
    if (!chip.querySelector(".link-chip-host")) {
      const host = document.createElement("span");
      host.className = "link-chip-host";
      host.textContent = new URL(chip.dataset.linkPreview).hostname.replace(/^www\./, "");
      title?.after(host);
    }
  }
}

// A server may label a broken file as an image. Keep the placeholder in place
// until we know the browser can display the icon, including on cached renders.
async function readPreview(url) {
  const preview = await reader(url);
  const title = preview?.title || "";
  const icon = preview?.icon;
  if (!icon?.startsWith("data:image/")) return { title, icon: "" };
  const image = new Image();
  image.src = icon;
  try {
    await image.decode();
  } catch (error) {
    if (error.name !== "EncodingError") throw error;
    return { title, icon: "" };
  }
  return { title, icon };
}

function requestPreview(url, fallback) {
  const known = linkPreview(url);
  if (known && known !== fallback) return Promise.resolve(known);
  if (pending.has(url)) return pending.get(url);
  const { promise, resolve } = Promise.withResolvers();
  pending.set(url, promise);
  waiting.push({ url, resolve, fallback });
  pump();
  return promise;
}

function pump() {
  while (active < CONCURRENCY && waiting.length) {
    const { url, resolve, fallback } = waiting.shift();
    active += 1;
    readPreview(url)
      .catch((error) => {
        // Do not log the page URL, which may include private paths or query parameters.
        console.debug("Link preview unavailable", error.status ?? error.name);
        return { title: "", icon: "" };
      })
      .then((preview) => {
        active -= 1;
        pending.delete(url);
        if (fallback) {
          preview.title ||= fallback.title;
          preview.icon ||= fallback.icon;
        }
        remember(url, preview);
        resolve(preview);
        pump();
      });
  }
}

/** A successful visit supplies the page title. Only send the origin for its icon. */
export function prefetchSourceIcon(url, title) {
  if (!reader || linkPreview(url) || pending.has(url)) return;
  const root = new URL(url).origin + "/";
  const site = requestPreview(root);
  if (url === root) return;
  // Inline links arriving while the answer streams share the request as well.
  pending.set(
    url,
    site.then(({ icon }) => {
      const preview = { title, icon, fromSite: true };
      remember(url, preview);
      pending.delete(url);
      return preview;
    })
  );
}

export function cachedSourceIcon(url) {
  return linkPreview(url)?.icon || linkPreview(new URL(url).origin + "/")?.icon;
}

/** Reuse an inline link when available. A source alone only requests the site root. */
export async function sourceIcon(url) {
  if (!reader) return "";
  const page = await (linkPreview(url) ?? pending.get(url));
  if (page?.icon) return page.icon;
  const site = await requestPreview(new URL(url).origin + "/");
  if (site.icon) return site.icon;
  // An inline chip may have started a page request while we waited for the site.
  const inline = await (pending.get(url) ?? linkPreview(url));
  return inline?.icon || "";
}

async function queueChip(chip) {
  const url = chip.dataset.linkPreview;
  const current = () => chip.isConnected && chip.dataset.linkPreview === url;
  chip.dataset.previewState = "loading";
  const preview = linkPreview(url) ?? (await requestPreview(url));
  if (!current()) return;
  // Only an actual inline link can ask for the page itself. It may declare an
  // icon missing from the homepage, or supply a missing title for a bare link.
  if (preview.fromSite && (!preview.icon || (!preview.title && chip.hasAttribute("data-link-bare")))) {
    const page = await requestPreview(url, preview);
    if (current()) apply(chip, page);
  } else apply(chip, preview);
}

/** Long files defer uncached links until they approach the reader viewport. */
export function hydrateLinkPreviews(roots, viewport) {
  if (!reader) return;
  let observer;
  if (viewport) {
    observer = new IntersectionObserver(
      (entries, watch) => {
        for (const { target, isIntersecting } of entries) {
          if (!isIntersecting || !target.isConnected) continue;
          watch.unobserve(target);
          queueChip(target);
        }
      },
      { root: viewport, rootMargin: "160px 0px" }
    );
  }
  for (const root of roots) {
    if (!root?.querySelectorAll) continue;
    for (const chip of root.querySelectorAll("a.link-chip[data-link-preview]:not([data-preview-state])")) {
      if (observer && !linkPreview(chip.dataset.linkPreview)) observer.observe(chip);
      else queueChip(chip);
    }
  }
  return observer;
}
