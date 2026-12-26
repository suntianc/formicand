// A scene is a page with a timeline. Opened in a browser it plays; ../motion.mjs calls seek() for each frame.
const query = new URLSearchParams(location.search);
export const zh = query.get("lang") !== "en";
export const dark = query.get("scheme") === "dark";
export const t = (chinese, english) => (zh ? chinese : english);
export const $ = (selector) => document.querySelector(selector);
document.documentElement.lang = t("zh-CN", "en");
document.documentElement.dataset.scheme = dark ? "dark" : "light";

const animations = [];
const painters = [];
let length = 0;
let waiting = [];

export const EASE = "cubic-bezier(.2,.8,.24,1)";
export const SMOOTH = "cubic-bezier(.6,0,.3,1)";

/** Milliseconds in one loop, and the moment shown first: viewers without animation see only that. */
export function scene(duration, poster) {
  length = duration;
  window.scene = { duration, poster };
}

/** Keyframes for one element: [ms, properties, easing on the way there]. */
export function track(target, keys) {
  const element = typeof target === "string" ? $(target) : target;
  const frames = keys.map(([at, properties], index) => ({
    offset: Math.min(1, at / length),
    easing: keys[index + 1]?.[2] ?? EASE,
    ...properties
  }));
  if (frames[0].offset > 0) frames.unshift({ ...frames[0], offset: 0, easing: "linear" });
  if (frames.at(-1).offset < 1) frames.push({ ...frames.at(-1), offset: 1 });
  const animation = element.animate(frames, { duration: length, fill: "both" });
  animation.pause();
  animations.push(animation);
}

/** Rises into place at `from` and leaves at `to`. */
export function show(target, from, to, { y = 14, scale = 1, enter = 420, leave = 300 } = {}) {
  const away = { opacity: 0, translate: `0 ${y}px`, scale };
  const here = { opacity: 1, translate: "0 0", scale: 1 };
  track(target, [
    [from, away],
    [from + enter, here],
    [to, here],
    [to + leave, { opacity: 0, translate: "0 0", scale: 1 }, "ease-in"]
  ]);
}

/** Called with the time of every frame. */
export const paint = (painter) => painters.push(painter);

export const clamp = (value, low = 0, high = 1) => Math.max(low, Math.min(high, value));
export const mix = (from, to, share) => from + (to - from) * share;
/** Progress between two moments, eased at both ends. */
export const between = (now, from, to) => {
  const share = clamp((now - from) / (to - from));
  return share * share * (3 - 2 * share);
};

/** Types text into an element. */
export function type(target, text, from, to) {
  const element = typeof target === "string" ? $(target) : target;
  const letters = [...text];
  paint((now) => {
    const share = clamp((now - from) / (to - from));
    element.textContent = letters.slice(0, Math.round(share * letters.length)).join("");
  });
}

/** Path of the drawn arrow pointer: [ms, x, y, pressed?, easing on the way there?]. */
export function pointer(stops, from, to) {
  const cursor = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  cursor.setAttribute("viewBox", "0 0 24 24");
  cursor.classList.add("cursor");
  cursor.innerHTML =
    '<path d="M4 2.5v17l4.6-4.3 2.9 6.6 3.2-1.4-2.9-6.5h6.4Z" fill="#111" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/>';
  $(".stage").append(cursor);
  track(
    cursor,
    stops.map(([at, x, y, , ease = SMOOTH]) => [at, { translate: `${x}px ${y}px` }, ease])
  );
  track(cursor, [
    [from, { opacity: 0 }],
    [from + 200, { opacity: 1 }],
    [to, { opacity: 1 }],
    [to + 200, { opacity: 0 }]
  ]);
  const presses = stops.filter((stop) => stop[3]).map(([at]) => at);
  if (presses.length)
    track(
      cursor,
      presses.flatMap((at) => [
        [at - 90, { scale: 1 }],
        [at, { scale: 0.82 }],
        [at + 160, { scale: 1 }]
      ])
    );
}

/** Replaces <i data-icon="name"> with the app's own glyphs; file-type names start with "type-". */
export async function icons() {
  const holders = [...document.querySelectorAll("[data-icon]")];
  const [shell, files] = await Promise.all(
    ["/web/index.html", "/web/assets/file-icons.svg"].map(async (url) =>
      new DOMParser().parseFromString(await (await fetch(url)).text(), "text/html")
    )
  );
  const store = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  store.setAttribute("width", "0");
  store.setAttribute("height", "0");
  store.style.position = "absolute";
  store.append(...shell.querySelectorAll("symbol"), ...files.querySelector("svg").children);
  document.body.append(store);
  for (const holder of holders) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.classList.add("icon", ...holder.classList);
    svg.innerHTML = `<use href="#i-${holder.dataset.icon}"/>`;
    if (holder.id) svg.id = holder.id;
    svg.style.cssText = holder.style.cssText;
    holder.replaceWith(svg);
  }
}

/** Holds the first frame back until something else has loaded. */
export const until = (promise) => waiting.push(promise);

function seek(now) {
  for (const animation of animations) animation.currentTime = now;
  for (const painter of painters) painter(now);
}
window.seek = seek;
window.ready = async () => {
  await Promise.all(waiting);
  seek(window.scene.poster);
  await Promise.all(Array.from(document.images, (image) => image.decode()));
  await document.fonts.ready;
};
if (!query.has("render"))
  addEventListener("load", async () => {
    await window.ready();
    const tick = (now) => {
      seek(now % length);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
