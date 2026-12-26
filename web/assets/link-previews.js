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

const SAMPLE = 32;

export function iconPixels(image) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = SAMPLE;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.drawImage(image, 0, 0, SAMPLE, SAMPLE);
  return context.getImageData(0, 0, SAMPLE, SAMPLE).data;
}

/**
 * How an icon sits on the page, read from its pixels:
 * - "plate": much of it is dark with nothing of its own behind, so a dark page needs a light plate.
 * - "fill": it brings a background that covers a whole round mark, which a plate would only frame.
 * - "inlay": a dark background with its drawing cut out, so light belongs in the holes alone.
 * - "": anything else, such as a bright mark without a background.
 */
function iconFit(image) {
  // An SVG may change with the theme. Marks show its version for light pages, but outside the
  // document a canvas gets the one for the system's theme, so it is in the page while drawn.
  if (image.src.startsWith("data:image/svg")) {
    image.style.cssText = "color-scheme: light; position: fixed; visibility: hidden";
    document.body.append(image);
    getComputedStyle(image).getPropertyValue("color-scheme");
  }
  const data = iconPixels(image);
  image.remove();
  const linear = (value) => (value / 255) ** 2.2;
  const seen = [];
  let dark = 0;
  for (let index = 0; index < data.length; index += 4) {
    if (data[index + 3] < 128) continue;
    seen.push([(index / 4) % SAMPLE, Math.floor(index / 4 / SAMPLE)]);
    const light =
      0.2126 * linear(data[index]) + 0.7152 * linear(data[index + 1]) + 0.0722 * linear(data[index + 2]);
    // Less than twice the contrast of the dark page itself.
    if (light < 0.07) dark += 1;
  }
  if (!seen.length) return "";
  const span = (axis) => {
    const values = seen.map((point) => point[axis]);
    const start = Math.min(...values);
    return { start, size: Math.max(...values) - start + 1 };
  };
  const [x, y] = [span(0), span(1)];
  // A background, square or round, covers the circle its own box holds, at least along the rim.
  const inner = 0.8;
  const reach = ([left, top]) =>
    Math.hypot(((left + 0.5 - x.start) / x.size) * 2 - 1, ((top + 0.5 - y.start) / y.size) * 2 - 1);
  const area = (Math.PI / 4) * x.size * y.size;
  const reached = seen.map(reach).filter((distance) => distance <= 1);
  const covered = reached.length / area;
  const rim = reached.filter((distance) => distance > inner).length / (area * (1 - inner ** 2));
  const whole = Math.min(x.size, y.size) >= SAMPLE * 0.9;
  const drawn = seen.length - dark >= seen.length * 0.05;
  // GitHub's mark covers 54% of its circle and 85% of the rim. A thin ring covers far less.
  if (dark >= seen.length * 0.25 && !(covered >= 0.95 && drawn))
    return whole && rim >= 0.8 && covered >= 0.45 && covered < 0.95 ? "inlay" : "plate";
  return whole && covered >= 0.95 ? "fill" : "";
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
      image.dataset.fit = preview.fit;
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
  return { title, icon, fit: iconFit(image) };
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
          if (!preview.icon) {
            preview.icon = fallback.icon;
            preview.fit = fallback.fit;
          }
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
    site.then(({ icon, fit }) => {
      const preview = { title, icon, fit, fromSite: true };
      remember(url, preview);
      pending.delete(url);
      return preview;
    })
  );
}

/** The preview whose icon stands for this source, if one was read already. */
export function cachedSourceIcon(url) {
  return [linkPreview(url), linkPreview(new URL(url).origin + "/")].find((preview) => preview?.icon);
}

/** Reuse an inline link when available. A source alone only requests the site root. */
export async function sourceIcon(url) {
  if (!reader) return;
  const page = await (linkPreview(url) ?? pending.get(url));
  if (page?.icon) return page;
  const site = await requestPreview(new URL(url).origin + "/");
  if (site.icon) return site;
  // An inline chip may have started a page request while we waited for the site.
  const inline = await (pending.get(url) ?? linkPreview(url));
  return inline?.icon ? inline : undefined;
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
