import { browserMark, validPage } from "../ui/browser-session.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";
import { icon } from "../ui/icons.js";
import { reconcileMarkup } from "../ui/reconcile.js";

export function createBrowserSessions({ $, state, local, showToast }) {
  const context = $("#browser-context");
  const resume = $("#browser-continue");
  const restore = $("#browser-restore");
  const choices = new Map();
  let pages = [],
    selected,
    task,
    previous;
  const key = (entry) => entry.taskId + ":" + entry.browserSession.profile;

  async function navigate(entry, action, source, button) {
    if (!entry?.browserSession || button?.disabled) return;
    if (button) button.disabled = true;
    const fallback = button?.closest(".browser-excerpt")?.querySelector(".browser-fallback");
    try {
      const desktop = window.formicandDesktop;
      const result =
        local() && desktop?.browserNavigate
          ? await desktop.browserNavigate({
              action,
              profile: entry.browserSession.profile,
              taskId: entry.taskId,
              ...(source && validPage(source)
                ? { source: { url: source.url, tabId: source.tabId, quote: source.quote } }
                : {})
            })
          : "unavailable";
      if (fallback) fallback.hidden = result === "located";
      if (result === "panelClosed") showToast(ui("点击浏览器工具栏的 Formicand 图标继续"));
      if (result === "changed") showToast(ui("未找到唯一匹配的原文，已保留摘录"), { tone: "warn" });
      if (result === "unavailable")
        showToast(local() ? ui("请打开原浏览器并连接 Formicand 扩展") : ui("请在发起会话的电脑上定位原文"), {
          tone: "warn"
        });
    } catch (error) {
      if (fallback) fallback.hidden = false;
      showToast(error.message, { tone: "warn" });
    } finally {
      if (button) button.disabled = false;
    }
  }
  function paint(entry) {
    task =
      entry?.browserSession && entry.taskId === state.selected && !state.personalAgentOpen
        ? entry
        : undefined;
    $("#topbar-browser").hidden = !task?.temporaryWorkspaceRoot;
    resume.hidden = !task || !local();
    if (!task) {
      context.hidden = true;
      restore.hidden = true;
      pages = [];
      previous = undefined;
      selected = undefined;
      return;
    }
    const history = state.detail?.task?.taskId === task.taskId ? (state.detail?.messages ?? []) : [];
    const choice = choices.get(key(task));
    if (previous?.history === history && previous.task === task && previous.choice === choice) return;
    previous = { history, task, choice };
    pages = [];
    const urls = new Set();
    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i].role !== "user") continue;
      for (const page of history[i].browserSources ?? []) {
        if (!validPage(page) || urls.has(page.url)) continue;
        urls.add(page.url);
        pages.push(page);
      }
    }
    selected = choice?.removed ? undefined : (pages.find((page) => page.url === choice?.url) ?? pages[0]);
    restore.hidden = Boolean(selected) || !pages.length;
    context.hidden = !selected;
    if (!selected) return;
    const original = task.browserSession.page;
    const title = selected.title || URL.parse(selected.url).hostname;
    const switcher =
      pages.length > 1
        ? `${icon("chevron-down")}<select aria-label="${esc(ui("选择引用网页"))}">${pages
            .map(
              (page, i) =>
                `<option value="${i}"${selected === page ? " selected" : ""}>${esc(page.title || page.url)}</option>`
            )
            .join("")}</select>`
        : "";
    const remove = esc(ui("移除网页引用"));
    const mark = browserMark(original?.url === selected.url ? original : selected);
    const markup = `<div class="browser-page-label">${mark}<strong>${esc(title)}</strong>${switcher}</div>
      <a href="${esc(selected.url)}" title="${esc(ui("打开原网页"))}" target="_blank" rel="noopener noreferrer">${esc(URL.parse(selected.url).hostname)}</a>
      <button type="button" aria-label="${remove}" title="${remove}">${icon("close")}</button>`;
    reconcileMarkup(context, markup);
    if (pages.length > 1) context.querySelector("select").value = String(pages.indexOf(selected));
  }
  context.addEventListener("change", (event) => {
    if (!task) return;
    const page = pages[Number(event.target.value)];
    if (!page) return;
    choices.set(key(task), { url: page.url });
    paint(task);
  });
  context.addEventListener("click", (event) => {
    if (!task || !event.target.closest("button")) return;
    choices.set(key(task), { url: selected?.url, removed: true });
    paint(task);
  });
  restore.addEventListener("click", () => {
    if (!task) return;
    const id = key(task);
    choices.set(id, { url: choices.get(id)?.url });
    paint(task);
    $("#composer-input").focus();
  });
  resume.addEventListener(
    "click",
    () => void navigate(task, "continue", selected ?? pages[0] ?? task?.browserSession.page, resume)
  );
  $("#conversation").addEventListener("click", (event) => {
    if (!task) return;
    const button = event.target.closest("[data-browser-locate]");
    if (button) {
      const card = button.closest(".browser-excerpt");
      const source = {
        tabId: Number(card.dataset.browserTab),
        url: card.querySelector("a").href,
        quote: card.querySelector("blockquote").textContent
      };
      void navigate(task, "locate", source, button);
    }
    const cite = event.target.closest("[data-browser-citation]");
    if (cite) {
      const article = cite.closest("article");
      const index = cite.dataset.browserCitation;
      for (const btn of article.querySelectorAll("[data-browser-citation]"))
        btn.setAttribute("aria-pressed", String(btn.dataset.browserCitation === index));
      for (const quote of article.querySelectorAll("[data-browser-quote]")) {
        quote.hidden = quote.dataset.browserQuote !== index;
        if (!quote.hidden) quote.scrollIntoView({ block: "nearest" });
      }
    }
  });
  return {
    paint,
    reference: (id) => (id && task?.taskId === id ? selected?.reference : undefined),
    begin: (entry) => navigate(entry, "new")
  };
}
