import { activityLabels } from "./tool-labels.js";

export const $ = (id) => document.getElementById(id);
export const t = (key, ...args) => chrome.i18n.getMessage(key, args.map(String)) || key;
export function node(tag, className = "", text = "") {
  const el = document.createElement(tag);
  el.className = className;
  if (text) el.textContent = text;
  return el;
}
// Used both at runtime and to collect the standalone extension sprite.
export const sidebarIcons = {
  ...Object.fromEntries(Object.values(activityLabels("en")).map(({ icon }) => [icon, icon])),
  activity: "activity",
  down: "chevron-down",
  next: "chevron-right",
  back: "chevron-left",
  reset: "rotate-ccw",
  history: "history",
  edit: "square-pen",
  more: "more",
  summary: "text",
  todos: "list-checks",
  tabs: "browser-tabs",
  fill: "arrow-up-right",
  external: "arrow-up-right",
  x: "close",
  plus: "plus",
  check: "check",
  select: "text-select",
  send: "arrow-up",
  stop: "stop",
  locate: "locate",
  search: "search",
  copy: "copy",
  book: "book-open",
  file: "file-text"
};
function symbol(id) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS(svg.namespaceURI, "use");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  use.setAttribute("href", "#" + id);
  svg.append(use);
  return svg;
}
export function icon(name) {
  const svg = symbol("i-" + sidebarIcons[name]);
  if (name === "fill") svg.firstElementChild.setAttribute("transform", "translate(24 0) scale(-1 1)");
  return svg;
}
export function fileIcon(name) {
  const suffix = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  const type = suffix && document.querySelector(`symbol[data-extensions~="${suffix}"]`);
  return symbol(type?.id || "i-type-file");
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
