import { $, favicon, node, notify, report, t } from "./sidebar-ui.js";
import { capturePage, pageOf, readable } from "./sidebar-pages.js";

export function createPageContext(windowId) {
  let pages = [],
    following = true,
    selection,
    available = [],
    choice,
    active,
    loading,
    revision = 0;
  const picker = $("picker");
  async function current() {
    const [tab] = await chrome.tabs.query({ active: true, windowId });
    return tab?.url && readable(tab.url) && !tab.incognito ? pageOf(tab) : undefined;
  }
  function paint() {
    $("context").hidden = !pages.length;
    $("select").classList.toggle("selected", Boolean(selection));
    $("select").setAttribute("aria-pressed", String(Boolean(selection)));
    $("pick").querySelector(".favicon")?.remove();
    $("pick").querySelector(":scope>svg")?.remove();
    if (!pages.length) {
      $("page-title").textContent = "";
      $("pick").title = "";
      return;
    }
    $("pick").prepend(favicon(pages[0].url));
    $("page-title").textContent = selection
      ? t("selection") + " · " + selection.text.slice(0, 45)
      : pages.length === 1
        ? pages[0].title
        : t("selected_count", pages.length);
    $("pick").title = pages.map((page) => page.title).join("\n");
  }
  function set(next, follow = false, excerpt) {
    revision++;
    loading = undefined;
    pages = next;
    following = follow;
    selection = excerpt;
    paint();
  }
  async function follow() {
    const request = ++revision;
    const query = (loading = current());
    try {
      const tab = await query;
      if (request === revision) set(tab ? [tab] : [], true);
    } finally {
      if (query === loading) loading = undefined;
    }
  }
  chrome.tabs.onActivated.addListener((info) => {
    if (following && info.windowId === windowId) follow().catch(report);
  });
  chrome.tabs.onUpdated.addListener((_, change, tab) => {
    if (
      following &&
      tab.active &&
      tab.windowId === windowId &&
      (change.url || change.title || change.status === "complete")
    )
      follow().catch(report);
  });
  $("remove").onclick = () => set([]);
  $("select").onclick = async () => {
    if (selection) return follow().catch(report);
    const started = revision;
    try {
      const tab = await current();
      if (!tab) throw Error(t("page_unavailable"));
      const excerpt = await capturePage(tab, true, 24000);
      if (started !== revision) throw Error(t("updated_page"));
      set([tab], false, excerpt);
      $("prompt").focus();
    } catch (error) {
      report(error);
    }
  };
  function updateCount() {
    $("count").textContent = t("selected_count", choice.size);
  }
  function renderTabs() {
    const query = $("search").value.toLowerCase().trim();
    const tabs = available.filter((tab) => (tab.title + " " + tab.url).toLowerCase().includes(query));
    $("tabs").replaceChildren(
      ...tabs.map((tab) => {
        const row = node("label", tab.tabId === active ? "current" : "");
        const text = node("div", "tab-text");
        const head = node("div");
        head.append(node("span", "truncate", tab.title));
        if (tab.tabId === active) head.append(node("small", "", t("active_tab")));
        text.append(head, node("small", "truncate", new URL(tab.url).hostname));
        const input = node("input");
        input.type = "checkbox";
        input.checked = choice.has(tab.tabId);
        input.onchange = () => {
          if (input.checked && choice.size >= 5) {
            input.checked = false;
            notify(t("tab_limit"));
            return;
          }
          if (input.checked) choice.set(tab.tabId, tab);
          else choice.delete(tab.tabId);
          updateCount();
        };
        row.append(favicon(tab.url), text, input);
        return row;
      })
    );
    if (!tabs.length) $("tabs").append(node("p", "empty", t("no_tabs")));
    updateCount();
  }
  function close() {
    picker.hidden = true;
    $("pick").setAttribute("aria-expanded", "false");
  }
  async function open() {
    if (!picker.hidden) return close();
    const started = revision;
    const tabs = await chrome.tabs.query({ windowId });
    if (started !== revision) return;
    active = tabs.find((tab) => tab.active)?.id;
    available = tabs
      .filter((tab) => !tab.incognito && readable(tab.url))
      .map(pageOf)
      .sort((a, b) => Number(b.tabId === active) - Number(a.tabId === active));
    choice = new Map(
      available
        .filter((tab) => pages.some((p) => p.tabId === tab.tabId && p.url === tab.url))
        .map((p) => [p.tabId, p])
    );
    $("search").value = "";
    picker.hidden = false;
    $("pick").setAttribute("aria-expanded", "true");
    renderTabs();
    $("search").focus();
  }
  $("pick").onclick = () => open().catch(report);
  $("search").oninput = renderTabs;
  $("dismiss").onclick = close;
  $("done").onclick = () => {
    set([...choice.values()]);
    close();
    $("prompt").focus();
  };
  document.addEventListener("pointerdown", (e) => {
    if (!picker.hidden && !picker.contains(e.target) && !$("pick").contains(e.target)) close();
  });
  document.addEventListener("keydown", (e) => {
    if (!picker.hidden && e.key === "Escape") {
      close();
      $("prompt").focus();
    }
  });
  return {
    follow,
    open,
    close,
    snapshot: () => (following ? undefined : { pages, selection }),
    restore(saved) {
      close();
      if (saved) return set(saved.pages, false, saved.selection);
      // Drop the previous chat's selection even if the next tab query fails.
      set([], true);
      void follow().catch(report);
    },
    get count() {
      return pages.length;
    },
    get following() {
      return following;
    },
    async capture() {
      if (loading) {
        await loading;
        if (loading) throw Error(t("updated_page"));
      }
      if (selection) return [selection];
      const chosen = pages;
      const limit = Math.min(24000, Math.floor(60000 / Math.max(1, chosen.length)));
      const captured = await Promise.all(chosen.map((page) => capturePage(page, false, limit)));
      if (
        chosen !== pages &&
        (chosen.length !== pages.length ||
          chosen.some((p, i) => p.url !== pages[i]?.url || p.tabId !== pages[i]?.tabId))
      )
        throw Error(t("updated_page"));
      return captured;
    }
  };
}
