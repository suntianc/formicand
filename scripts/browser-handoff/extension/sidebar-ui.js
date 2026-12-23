export const $ = (id) => document.getElementById(id);
export const t = (key, ...args) => chrome.i18n.getMessage(key, args.map(String)) || key;
export function node(tag, className = "", text = "") {
  const el = document.createElement(tag);
  el.className = className;
  if (text) el.textContent = text;
  return el;
}
const paths = {
  down: "m6 9 6 6 6-6",
  next: "m9 6 6 6-6 6",
  history: "M3 4v6h6 M3.7 10A9 9 0 1 1 3 14m9-7v5l3 2",
  edit: "M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7M17 3l4 4m-13 9 1-4L18.5 2.5a2.1 2.1 0 0 1 3 3L12 15z",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  summary: "M4 5h16M4 12h12M4 19h14",
  todos: "m3 6 2 2 3-4m-5 13 2 2 3-4M12 6h9M12 17h9",
  tabs: "M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2M3 9h18M9 9v12",
  fill: "M18 18 6 6m0 10V6h10",
  external: "M5 19 19 5M6 5h13v13",
  x: "M6 6l12 12M18 6 6 18",
  plus: "M5 12h14M12 5v14",
  check: "m4 12 5 5L20 6",
  select: "M7 3H5q-2 0-2 2v2m14-4h2q2 0 2 2v2M3 17v2q0 2 2 2h2m10 0h2q2 0 2-2v-2",
  send: "M12 21V4m-8 8 8-8 8 8",
  stop: "M5 5h14v14H5z",
  locate: "M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0M12 1v3m0 16v3M1 12h3m16 0h3",
  search: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0m-2 5.5 5 5",
  copy: "M8 9q0-2 2-2h9q2 0 2 2v11q0 2-2 2h-9q-2 0-2-2zM14 3H5Q3 3 3 5v11",
  book: "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14",
  file: "M5 3h10l4 4v14H5zM14 3v5h5M9 12h6m-6 4h6"
};
export function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const path = document.createElementNS(svg.namespaceURI, "path");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  path.setAttribute("d", paths[name]);
  if (name === "more") path.setAttribute("stroke-width", "3.7");
  if (name === "stop") path.setAttribute("fill", "currentColor");
  svg.append(path);
  return svg;
}
export function label(el, title) {
  el.title = title;
  el.setAttribute("aria-label", title);
}
export function button(title, action, image) {
  const el = node("button");
  el.type = "button";
  if (image) el.append(icon(image));
  else el.textContent = title;
  label(el, title);
  el.onclick = action;
  return el;
}
function faviconUrl(url) {
  const address = new URL(chrome.runtime.getURL("/_favicon/"));
  address.searchParams.set("pageUrl", url);
  address.searchParams.set("size", "32");
  return address.href;
}
// Carry a local icon with the task so the desktop never visits a private URL
// just to draw a sidebar row. The image is never included in a model prompt.
export async function savedIcon(url) {
  try {
    const response = await fetch(faviconUrl(url));
    if (!response.ok) return;
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > 6000 || bytes[0] !== 137 || bytes[1] !== 80) return;
    return "data:image/png;base64," + btoa(String.fromCharCode(...bytes));
  } catch {
    return undefined;
  }
}
export function favicon(url) {
  const img = node("img", "favicon");
  img.alt = "";
  img.src = faviconUrl(url);
  img.onerror = () => img.replaceWith(icon("file"));
  return img;
}
export function setup() {
  document.documentElement.lang = t("popup_language");
  for (const el of document.querySelectorAll("[data-icon]")) el.append(icon(el.dataset.icon));
  for (const el of document.querySelectorAll("[data-label]")) label(el, t(el.dataset.label));
  for (const el of document.querySelectorAll("[data-text]")) el.textContent = t(el.dataset.text);
  for (const el of document.querySelectorAll("[data-placeholder]")) {
    el.placeholder = t(el.dataset.placeholder);
    el.setAttribute("aria-label", el.placeholder);
  }
}
let noticeTimer;
export function notify(text = "") {
  clearTimeout(noticeTimer);
  $("notice").textContent = text;
  $("notice").hidden = !text;
  if (text) noticeTimer = setTimeout(() => notify(), 6000);
}
export function report(error) {
  notify(error?.message || t("request_error"));
}
export function when(value, clockOnly = false) {
  const day = new Date(value),
    today = new Date();
  if (!value || isNaN(day.getTime())) return "";
  const locale = document.documentElement.lang;
  if (clockOnly || day.toDateString() === today.toDateString())
    return day.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hour12: false });
  today.setDate(today.getDate() - 1);
  if (day.toDateString() === today.toDateString()) return t("yesterday");
  return day.toLocaleDateString(
    locale,
    Date.now() - day < 6 * 86400000 ? { weekday: "short" } : { month: "numeric", day: "numeric" }
  );
}
