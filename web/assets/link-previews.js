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

/** What was read for `url`, or undefined while it is unknown. */
export function linkPreview(url) {
  return previews.get(url);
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

function requestPreview(url) {
  if (previews.has(url)) return Promise.resolve(previews.get(url));
  if (pending.has(url)) return pending.get(url);
  const { promise, resolve } = Promise.withResolvers();
  pending.set(url, promise);
  waiting.push({ url, resolve });
  pump();
  return promise;
}

function pump() {
  while (active < CONCURRENCY && waiting.length) {
    const { url, resolve } = waiting.shift();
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
        previews.set(url, preview);
        resolve(preview);
        pump();
      });
  }
}

/** Reuse an inline link when available. A source alone only requests the site root. */
export async function sourceIcon(url) {
  if (!reader) return "";
  const page = await (previews.get(url) ?? pending.get(url));
  if (page?.icon) return page.icon;
  const site = await requestPreview(new URL(url).origin + "/");
  return site.icon;
}

function queueChip(chip) {
  const url = chip.dataset.linkPreview;
  const known = previews.get(url);
  if (known) return apply(chip, known);
  chip.dataset.previewState = "loading";
  requestPreview(url).then((preview) => {
    if (chip.isConnected && chip.dataset.linkPreview === url) apply(chip, preview);
  });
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
      if (observer && !previews.has(chip.dataset.linkPreview)) observer.observe(chip);
      else queueChip(chip);
    }
  }
  return observer;
}
